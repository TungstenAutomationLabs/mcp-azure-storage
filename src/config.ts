/**
 * Azure Storage configuration singleton with dual-mode authentication.
 *
 * Supports two credential modes:
 *
 *  1. **Shared Key** (default): uses `AZURE_STORAGE_ACCOUNT_KEY`, and each client
 *     signs its requests with the account key. Used for local development,
 *     Azurite, and signed links (SAS).
 *
 *  2. **Managed Identity**, with `AZURE_USE_MANAGED_IDENTITY=true`: every client
 *     (blob, queue, table and file share; the tools, the resources, the upload
 *     route and the customer map reader) signs in with the server's one
 *     managed identity credential (utils/identity-credential): the
 *     user-assigned identity `AZURE_CLIENT_ID` names, else the system-assigned
 *     identity. No key is needed to register a tool or to serve a request.
 *     The identity needs a data role on the account for each service it uses
 *     (Storage Blob Data Contributor, Storage Queue Data Contributor, Storage
 *     Table Data Contributor, Storage File Data Privileged Contributor);
 *     `infra/main.bicep` grants the first three on an account it makes.
 *
 * When managed identity is enabled:
 *  - Data operations (read, write, list, delete) use the identity, whether or
 *    not `AZURE_STORAGE_ACCOUNT_KEY` is also set.
 *  - Signed links (SAS) are signed as `SAS_SIGNING` says
 *    (utils/sas-signing-settings): with `auto` (the default), with the key
 *    when it is set, else with a user delegation key fetched with the
 *    identity (utils/user-delegation); with `user-delegation`, always with a
 *    user delegation key, never the key. A user delegation key needs
 *    `Microsoft.Storage/storageAccounts/blobServices/generateUserDelegationKey/action`,
 *    which Storage Blob Data Contributor includes, and a link it signs grants
 *    no more than the identity's own role allows.
 *
 * Required environment variables:
 *  - `AZURE_STORAGE_ACCOUNT_NAME` — the storage account name (e.g. "mystorageaccount")
 *  - `AZURE_STORAGE_ACCOUNT_KEY`  — required unless `AZURE_USE_MANAGED_IDENTITY=true`
 *
 * Optional environment variables:
 *  - `AZURE_USE_MANAGED_IDENTITY` -- set to "true" to sign in with the managed identity
 *  - `AZURE_CLIENT_ID`            -- the user-assigned identity's client id (else the system-assigned identity)
 *  - `SAS_EXPIRY_HOURS`           — default SAS token lifetime in hours (default: 24)
 *  - `SAS_DEFAULT_PERMISSIONS`    — default SAS permission string (default: "rl")
 *  - `SAS_MAX_EXPIRY_MINUTES`     — ceiling for SAS token lifetime in minutes (default: 1440 = 24h)
 *  - `SAS_PROTOCOL`               — SAS protocol: "https" (default) or "https,http" (for Azurite)
 *  - `SAS_SIGNING`                -- auto (default), user-delegation or account-key
 *  - `USER_DELEGATION_KEY_REFRESH_SECONDS` -- how long one user delegation key is used (default: 300)
 *  - `UPLOAD_LINK_EXPIRY_MINUTES` -- life of a too-large upload's direct link (default: 60)
 *  - `AZURE_BLOB_SERVICE_URL`     — override Blob service URL (for Azurite or emulator)
 *  - `AZURE_QUEUE_SERVICE_URL`    — override Queue service URL (for Azurite or emulator)
 *  - `AZURE_TABLE_SERVICE_URL`    — override Table service URL (for Azurite or emulator)
 *  - `AZURE_FILE_SERVICE_URL`     — override File Share service URL (for Azurite or emulator)
 *
 * @module config
 */

import {
  StorageSharedKeyCredential,
  BlobSASPermissions,
  ContainerSASPermissions,
  SASProtocol,
} from "@azure/storage-blob";
import type { TokenCredential } from "@azure/identity";
import { describeEndpoint } from "./utils/safe-url.js";
import { storageIdentityCredential } from "./utils/identity-credential.js";
import {
  readSasSigningSettings,
  type SasSigningMode,
  type SasSigningSetting,
} from "./utils/sas-signing-settings.js";

/** Allowed SAS protocol values (normalised to lowercase). */
export type SasProtocolValue = "https" | "https,http";

/** Shape of the cached storage configuration. */
export interface StorageConfig {
  /** Azure Storage account name (e.g. "mystorageaccount"). */
  accountName: string;
  /**
   * Base64-encoded shared key for the storage account.
   * May be empty string when using managed identity without a fallback key.
   */
  accountKey: string;
  /** Whether managed identity authentication is enabled. */
  useManagedIdentity: boolean;
  /** Default SAS token expiry in hours (from env or 24). */
  sasExpiryHours: number;
  /** Default SAS permission string (from env or "rl"). */
  sasDefaultPermissions: string;
  /** Maximum allowed SAS token lifetime in minutes (from env or 1440). */
  sasMaxExpiryMinutes: number;
  /** SAS protocol selection: "https" or "https,http" (from env or "https"). */
  sasProtocol: SasProtocolValue;
  /** How links are signed (`SAS_SIGNING`; see {@link sasSigningMode}). */
  sasSigning: SasSigningSetting;
  /** How long one user delegation key is used (`USER_DELEGATION_KEY_REFRESH_SECONDS`). */
  userDelegationKeyRefreshSeconds: number;
  /** Life of a too-large upload's direct link, before the SAS ceiling (`UPLOAD_LINK_EXPIRY_MINUTES`). */
  uploadLinkExpiryMinutes: number;
  /**
   * Optional endpoint URL overrides for local emulators (Azurite).
   * When set, SDK clients use these URLs instead of constructing from accountName.
   */
  blobServiceUrl?: string;
  queueServiceUrl?: string;
  tableServiceUrl?: string;
  fileServiceUrl?: string;
}

/** The storage services the server reaches, each with its own endpoint. */
export type StorageService = "blob" | "queue" | "table" | "file";

/** Cached singleton — populated on first call to getStorageConfig(). */
let _config: StorageConfig | null = null;

/**
 * Return the storage configuration, reading from environment variables on
 * first call. Throws immediately if required variables are missing (fail-fast).
 *
 * In managed identity mode, `AZURE_STORAGE_ACCOUNT_KEY` is optional: every
 * client signs in with the managed identity instead. The key, when set, is
 * still used to sign links (SAS).
 *
 * @returns The cached StorageConfig singleton.
 * @throws {Error} If AZURE_STORAGE_ACCOUNT_NAME is not set, or if neither
 *   AZURE_STORAGE_ACCOUNT_KEY nor AZURE_USE_MANAGED_IDENTITY is configured.
 */
export function getStorageConfig(): StorageConfig {
  if (_config) return _config;

  const accountName = process.env.AZURE_STORAGE_ACCOUNT_NAME;
  const accountKey = process.env.AZURE_STORAGE_ACCOUNT_KEY || "";
  const useManagedIdentity =
    (process.env.AZURE_USE_MANAGED_IDENTITY ?? "").toLowerCase() === "true";

  if (!accountName) {
    throw new Error(
      "Missing required environment variable: AZURE_STORAGE_ACCOUNT_NAME"
    );
  }

  // At least one authentication method must be configured
  if (!accountKey && !useManagedIdentity) {
    throw new Error(
      "No credentials configured. Set AZURE_STORAGE_ACCOUNT_KEY for shared key auth, " +
      "or set AZURE_USE_MANAGED_IDENTITY=true for managed identity auth."
    );
  }

  // Parse SAS_MAX_EXPIRY_MINUTES (default 1440 = 24h, minimum 1)
  const rawMaxExpiry = parseInt(process.env.SAS_MAX_EXPIRY_MINUTES || "1440", 10);
  const sasMaxExpiryMinutes = isNaN(rawMaxExpiry) || rawMaxExpiry < 1 ? 1440 : rawMaxExpiry;

  // Parse SAS_PROTOCOL (default "https"; allow "https,http" for Azurite)
  const rawProtocol = (process.env.SAS_PROTOCOL || "https").toLowerCase().trim();
  const sasProtocol: SasProtocolValue =
    rawProtocol === "https,http" || rawProtocol === "http,https"
      ? "https,http"
      : "https";

  const signing = readSasSigningSettings(process.env, {
    useManagedIdentity,
    hasAccountKey: accountKey.length > 0,
    sasMaxExpiryMinutes,
  });

  _config = {
    accountName,
    accountKey,
    useManagedIdentity,
    sasExpiryHours: parseInt(process.env.SAS_EXPIRY_HOURS || "24", 10),
    sasDefaultPermissions: process.env.SAS_DEFAULT_PERMISSIONS || "rl",
    sasMaxExpiryMinutes,
    sasProtocol,
    sasSigning: signing.sasSigning,
    userDelegationKeyRefreshSeconds: signing.userDelegationKeyRefreshSeconds,
    uploadLinkExpiryMinutes: signing.uploadLinkExpiryMinutes,
    blobServiceUrl: process.env.AZURE_BLOB_SERVICE_URL || undefined,
    queueServiceUrl: process.env.AZURE_QUEUE_SERVICE_URL || undefined,
    tableServiceUrl: process.env.AZURE_TABLE_SERVICE_URL || undefined,
    fileServiceUrl: process.env.AZURE_FILE_SERVICE_URL || undefined,
  };

  // -- BYOSA HTTPS validation --
  // When using custom service URLs (bring-your-own storage or Azurite),
  // warn if any URL uses plain HTTP and is not targeting localhost/127.0.0.1.
  // Localhost HTTP is expected for Azurite; remote HTTP is a security risk.
  const serviceUrls: Array<{ name: string; url: string | undefined }> = [
    { name: "Blob", url: _config.blobServiceUrl },
    { name: "Queue", url: _config.queueServiceUrl },
    { name: "Table", url: _config.tableServiceUrl },
    { name: "File", url: _config.fileServiceUrl },
  ];

  for (const { name, url } of serviceUrls) {
    if (url && url.startsWith("http://")) {
      const isLocalhost =
        url.startsWith("http://localhost") ||
        url.startsWith("http://127.0.0.1") ||
        url.startsWith("http://[::1]");
      if (!isLocalhost) {
        console.warn(
          `[SECURITY WARNING] ${name} service URL uses plain HTTP (${describeEndpoint(url)}). ` +
          `Data in transit will NOT be encrypted. Use HTTPS unless targeting a local emulator.`
        );
      }
    }
  }

  return _config;
}

/**
 * The configuration of one customer's own storage account, for the requests
 * that present that customer's key (src/accounts/). Only the server-wide SAS
 * settings are taken from `base`; the account, its key and its endpoints are
 * the customer's alone. The server's endpoint overrides (AZURE_*_SERVICE_URL)
 * name the server's own account, so they are never carried over, and a
 * customer's account is always reached, and its links signed, with its own
 * shared key, whatever `SAS_SIGNING` says for the server's own account.
 *
 * @param base        - The server's own configuration (for the SAS settings).
 * @param accountName - The customer's storage account name.
 * @param accountKey  - The customer's storage account key.
 * @returns A frozen StorageConfig for that account alone.
 */
export function customerStorageConfig(
  base: StorageConfig,
  accountName: string,
  accountKey: string,
): StorageConfig {
  return Object.freeze({
    accountName,
    accountKey,
    useManagedIdentity: false,
    sasExpiryHours: base.sasExpiryHours,
    sasDefaultPermissions: base.sasDefaultPermissions,
    sasMaxExpiryMinutes: base.sasMaxExpiryMinutes,
    sasProtocol: base.sasProtocol,
    sasSigning: "account-key",
    userDelegationKeyRefreshSeconds: base.userDelegationKeyRefreshSeconds,
    uploadLinkExpiryMinutes: base.uploadLinkExpiryMinutes,
  });
}

/**
 * The service URL of `service` for the account `config` names: the
 * configured override (AZURE_<SERVICE>_SERVICE_URL, for Azurite or a custom
 * domain) when there is one, else `https://<account>.<service>.core.windows.net`.
 *
 * @param config  - The account's configuration.
 * @param service - Which storage service.
 * @returns The service URL, exactly as configured or derived.
 */
export function getServiceUrl(config: StorageConfig, service: StorageService): string {
  const overrides: Record<StorageService, string | undefined> = {
    blob: config.blobServiceUrl,
    queue: config.queueServiceUrl,
    table: config.tableServiceUrl,
    file: config.fileServiceUrl,
  };
  return overrides[service] || `https://${config.accountName}.${service}.core.windows.net`;
}

/**
 * Check whether a shared key is available for SAS token generation.
 *
 * SAS tokens are signed with a `StorageSharedKeyCredential`. When running in
 * managed-identity-only mode (no key), a tool that signs a link answers a
 * structured error.
 *
 * @param config - The account's configuration (the request's account).
 * @returns `true` if the account has a non-empty shared key.
 */
export function hasSharedKey(config: StorageConfig): boolean {
  return config.accountKey.length > 0;
}

/**
 * How `config`'s links are signed: `user-delegation` with
 * `SAS_SIGNING=user-delegation`, or with `auto` when the account has no key
 * and the server signs in with its managed identity; otherwise
 * `account-key`. Never falls back from one to the other at run time.
 *
 * @param config - The account's configuration (the request's account).
 */
export function sasSigningMode(config: StorageConfig): SasSigningMode {
  if (config.sasSigning === "user-delegation") return "user-delegation";
  if (config.sasSigning === "account-key") return "account-key";
  return !hasSharedKey(config) && config.useManagedIdentity ? "user-delegation" : "account-key";
}

/** How an account is signed in to: its key, its managed identity, or the identity with the key for links. */
export type StorageAuthMode = "managed_identity" | "shared_key" | "dual";

/**
 * How `config`'s account is signed in to: `managed_identity` (the identity
 * alone), `dual` (the identity, with the key kept to sign links) or
 * `shared_key` (the key alone).
 *
 * @param config - The account's configuration (the request's account).
 */
export function storageAuthMode(config: StorageConfig): StorageAuthMode {
  if (!config.useManagedIdentity) return "shared_key";
  return hasSharedKey(config) ? "dual" : "managed_identity";
}

/**
 * Return a `StorageSharedKeyCredential` for operations that require it
 * (SAS token generation, Azurite connections, etc.).
 *
 * @param config - The account's configuration (the request's account).
 * @throws {Error} If no shared key is available (managed-identity-only mode).
 */
export function getSharedKeyCredential(config: StorageConfig): StorageSharedKeyCredential {
  if (!config.accountKey) {
    throw new Error(
      "Signed links need the storage account key with SAS_SIGNING=account-key, and none is set."
    );
  }
  return new StorageSharedKeyCredential(config.accountName, config.accountKey);
}

/**
 * The credential every client of `config`'s account signs in with.
 *
 * - With managed identity (`useManagedIdentity`): the server's one managed
 *   identity credential, the same object for every client and request
 *   (utils/identity-credential). No key credential is made, so none is
 *   needed.
 * - Otherwise: a shared key credential for the account, made by
 *   `keyCredential` (each storage package has its own class: the blob, queue
 *   and file share `StorageSharedKeyCredential`, the table
 *   `AzureNamedKeyCredential`).
 *
 * @param config        - The account's configuration (the request's account).
 * @param keyCredential - Makes the package's shared key credential.
 * @returns A credential the package's clients accept.
 */
export function accountCredential<K>(
  config: StorageConfig,
  keyCredential: (accountName: string, accountKey: string) => K,
): K | TokenCredential {
  if (config.useManagedIdentity) return storageIdentityCredential();
  return keyCredential(config.accountName, config.accountKey);
}

/**
 * The credential for blob operations (read, write, list, delete) on
 * `config`'s account: the managed identity with `useManagedIdentity`, else
 * the account's shared key (see {@link accountCredential}).
 *
 * @param config - The account's configuration (the request's account).
 * @returns A credential object accepted by Azure Storage SDK clients.
 */
export function getCredential(
  config: StorageConfig,
): StorageSharedKeyCredential | TokenCredential {
  return accountCredential(config, (name, key) => new StorageSharedKeyCredential(name, key));
}

// ══════════════════════════════════════════════════════════════════════════════
// SAS HELPERS — shared logic for expiry, protocol, permissions, and URL building
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Result of resolving SAS expiry from expiryMinutes / expiryHours inputs.
 */
export interface ResolvedSasExpiry {
  /** Resolved expiry duration in minutes. */
  minutes: number;
  /** Absolute Date when the SAS token expires. */
  expiresOn: Date;
}

/**
 * Resolve the effective SAS expiry in minutes from optional expiryMinutes
 * and expiryHours inputs, enforcing the configured ceiling.
 *
 * Priority: expiryMinutes > expiryHours > config.sasExpiryHours (as minutes).
 *
 * Throws an InvalidArgumentError if the resolved value exceeds
 * `SAS_MAX_EXPIRY_MINUTES` or is less than 1.
 *
 * @param config        - The request's account configuration (its SAS settings).
 * @param expiryMinutes - Optional expiry in minutes (takes precedence).
 * @param expiryHours   - Optional expiry in hours (fallback).
 * @returns Resolved minutes and absolute expiry Date.
 * @throws {Error} (name: InvalidArgumentError) if out of bounds.
 */
export function resolveSasExpiry(
  config: StorageConfig,
  expiryMinutes?: number,
  expiryHours?: number,
): ResolvedSasExpiry {
  const ceiling = config.sasMaxExpiryMinutes;

  let minutes: number;
  let source: string;
  if (expiryMinutes != null) {
    minutes = expiryMinutes;
    source = "expiryMinutes";
  } else if (expiryHours != null) {
    minutes = expiryHours * 60;
    source = "expiryHours";
  } else {
    minutes = config.sasExpiryHours * 60;
    source = "SAS_EXPIRY_HOURS default";
  }

  if (minutes < 1) {
    const err = new Error(
      `${source} must be at least 1 minute (got ${minutes}).`
    ) as Error & { name: string; code: string; field: string };
    err.name = "InvalidArgumentError";
    err.code = "ERR_INVALID_ARG";
    err.field = expiryMinutes != null ? "expiryMinutes" : "expiryHours";
    throw err;
  }

  if (minutes > ceiling) {
    const err = new Error(
      `${source} exceeds maximum allowed SAS expiry of ${ceiling} minutes (got ${minutes}).`
    ) as Error & { name: string; code: string; field: string };
    err.name = "InvalidArgumentError";
    err.code = "ERR_INVALID_ARG";
    err.field = expiryMinutes != null ? "expiryMinutes" : "expiryHours";
    throw err;
  }

  const expiresOn = new Date();
  expiresOn.setMinutes(expiresOn.getMinutes() + minutes);
  return { minutes, expiresOn };
}

/**
 * Map the configured SAS protocol to the Azure SDK `SASProtocol` enum.
 *
 * @param config - The request's account configuration (its SAS settings).
 * @returns `SASProtocol.Https` or `SASProtocol.HttpsAndHttp`.
 */
export function getSasProtocol(config: StorageConfig): SASProtocol {
  return config.sasProtocol === "https,http"
    ? SASProtocol.HttpsAndHttp
    : SASProtocol.Https;
}

/**
 * Validate a SAS permissions string for blob-level operations using the
 * Azure SDK `BlobSASPermissions.parse()`. Throws a structured invalid error
 * if the string is malformed or contains unsupported characters.
 *
 * @param permissions - The raw permissions string (e.g. "r", "rwd").
 * @returns The parsed `BlobSASPermissions` object.
 * @throws {Error} (name: InvalidArgumentError) if parsing fails.
 */
export function validateBlobPermissions(permissions: string): BlobSASPermissions {
  try {
    return BlobSASPermissions.parse(permissions);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    const err = new Error(
      `Invalid blob SAS permissions "${permissions}": ${msg}`
    ) as Error & { name: string; code: string; field: string };
    err.name = "InvalidArgumentError";
    err.code = "ERR_INVALID_ARG";
    err.field = "permissions";
    throw err;
  }
}

/**
 * Validate a SAS permissions string for container-level operations using the
 * Azure SDK `ContainerSASPermissions.parse()`. Throws a structured invalid error
 * if the string is malformed or contains unsupported characters.
 *
 * @param permissions - The raw permissions string (e.g. "rl", "rwdl").
 * @returns The parsed `ContainerSASPermissions` object.
 * @throws {Error} (name: InvalidArgumentError) if parsing fails.
 */
export function validateContainerPermissions(permissions: string): ContainerSASPermissions {
  try {
    return ContainerSASPermissions.parse(permissions);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    const err = new Error(
      `Invalid container SAS permissions "${permissions}": ${msg}`
    ) as Error & { name: string; code: string; field: string };
    err.name = "InvalidArgumentError";
    err.code = "ERR_INVALID_ARG";
    err.field = "permissions";
    throw err;
  }
}

/**
 * Build the base blob service URL, honouring configured endpoint overrides.
 *
 * When `AZURE_BLOB_SERVICE_URL` is set (e.g. for Azurite), returns that URL.
 * Otherwise constructs the standard `https://<accountName>.blob.core.windows.net`.
 *
 * @param config - The account's configuration (the request's account).
 * @returns The blob service base URL (no trailing slash).
 */
export function getBlobServiceBaseUrl(config: StorageConfig): string {
  // Remove trailing slash if present for consistent URL composition
  return getServiceUrl(config, "blob").replace(/\/+$/, "");
}

/**
 * Reset the cached config singleton.
 * **Only for use in tests** — allows re-reading env vars between test cases.
 * @internal
 */
export function _resetConfigForTesting(): void {
  _config = null;
}
