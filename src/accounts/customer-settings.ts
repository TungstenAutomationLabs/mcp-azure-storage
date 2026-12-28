/**
 * Settings for serving several customers' storage accounts from one server.
 *
 * The feature is on when `CUSTOMER_MAP_FILE` names a customer map file, or
 * `CUSTOMER_MAP_SOURCE=set-storage` reads the map from the server's own
 * storage account; otherwise `getCustomerSettings()` returns null and the
 * server serves its own account alone, exactly as before. Every limit,
 * interval and name below is a setting with a default. A value that breaks
 * its rule stops the server at start-up with a message naming the setting,
 * never the value.
 *
 * The settings that began with `KD_` are read under their new names first and
 * their old names as a fallback (accounts/setting-names).
 *
 * @module accounts/customer-settings
 */

import { CUSTOMER_STORAGE_PREFIX_PATTERN } from "./customer-account-name.js";
import {
  CELL_ID_PATTERN,
  CustomerMapSignatureError,
  parseCustomerMapKeys,
  type CustomerMapKeys,
} from "./customer-map-signature.js";
import { RenamedSettingReader, type OldSettingName } from "./setting-names.js";

/** A Key Vault secret's name: letters, digits and hyphens, 1 to 127 (Azure's rule). */
export const SECRET_NAME_PATTERN = /^[0-9A-Za-z-]{1,127}$/;

/** Where the customer map is read from. */
export type CustomerMapSourceKind = "file" | "set-storage";

/** The settings of the customer map feature. */
export interface CustomerSettings {
  /** Where the map is read from (`CUSTOMER_MAP_SOURCE`): a mounted file, or the server's own storage account. */
  readonly source: CustomerMapSourceKind;
  /** The customer map file (`CUSTOMER_MAP_FILE`); empty with the set-storage source. Never logged. */
  readonly mapFile: string;
  /** The customer storage account name prefix (`CUSTOMER_STORAGE_PREFIX`). */
  readonly storagePrefix: string;
  /** The most customers one map may name (`CUSTOMER_MAP_MAX_CUSTOMERS`). */
  readonly maxCustomers: number;
  /** The largest map, signature or serial record read, in bytes (`CUSTOMER_MAP_MAX_BYTES`). */
  readonly mapMaxBytes: number;
  /** How often a map file is checked for a change and due secrets are read again, in ms. */
  readonly reloadIntervalMs: number;
  /** How often the map is read again from the set's storage, in ms (`CUSTOMER_MAP_REREAD_SECONDS`). */
  readonly rereadIntervalMs: number;
  /** The longest one read from the set's storage may take, in ms (`CUSTOMER_MAP_READ_TIMEOUT_MS`). */
  readonly mapReadTimeoutMs: number;
  /** The keys a signed map is checked with (`CUSTOMER_MAP_PUBLIC_KEYS`); null when none is set. */
  readonly publicKeys: CustomerMapKeys | null;
  /** This set's id (`CUSTOMER_MAP_CELL_ID`): a signed map must name it. */
  readonly cellId: string | null;
  /** The oldest a map's signature may be, in days (`CUSTOMER_MAP_MAX_AGE_DAYS`); 0 for no bound. */
  readonly maxAgeDays: number;
  /** Whether the set-storage source may take an unsigned map (`CUSTOMER_MAP_ALLOW_UNSIGNED`; never in production). */
  readonly allowUnsigned: boolean;
  /** How long secrets read from a customer's vault are used before they are read again, in ms. */
  readonly secretCacheMs: number;
  /** The longest one Key Vault read may take, in ms. */
  readonly vaultTimeoutMs: number;
  /** How many customers' vaults are read at once. */
  readonly vaultConcurrency: number;
  /** The name of the vault item (secret) holding each customer's storage account key. */
  readonly accountItemName: string;
  /** The shortest key a customer may present; a shorter one is refused. */
  readonly apiKeyMinLength: number;
  /** The client id of the server's user-assigned managed identity, when it has one. */
  readonly managedIdentityClientId: string | undefined;
  /** Settings read under their old `KD_` name, or set under both names (logged once at start-up). */
  readonly oldSettingNames: readonly OldSettingName[];
}

/** Defaults, each overridable by the setting of the same meaning. */
export const CUSTOMER_SETTING_DEFAULTS = Object.freeze({
  source: "file" as CustomerMapSourceKind,
  storagePrefix: "kdc",
  maxCustomers: 50,
  mapMaxBytes: 1_048_576,
  reloadSeconds: 30,
  rereadSeconds: 60,
  mapReadTimeoutMs: 10_000,
  maxAgeDays: 0,
  secretCacheSeconds: 300,
  vaultTimeoutMs: 10_000,
  vaultConcurrency: 4,
  accountItemName: "storage-account-key",
  apiKeyMinLength: 32,
});

/**
 * The least `CUSTOMER_MAP_MAX_BYTES` may be when a map can be signed: the
 * signature is read under the same bound, and an ML-DSA-87 detached JWS is
 * about 6.4 KB (a 4,627-byte signature as 6,170 base64url characters, and its
 * header). A protocol size, not a limit an operator tunes.
 */
export const SIGNED_MAP_MIN_BYTES = 8192;

/** A setting that breaks its rule: names the setting and the rule, never the value. */
export class CustomerSettingError extends Error {
  constructor(setting: string, rule: string) {
    super(`${setting} is not valid: ${rule}`);
    this.name = "CustomerSettingError";
  }
}

/** A whole number setting within [min, max], or its default when unset. */
function intSetting(raw: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d{1,15}$/.test(raw.trim())) {
    throw new CustomerSettingError(name, `a whole number from ${min} to ${max}`);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (n < min || n > max) {
    throw new CustomerSettingError(name, `a whole number from ${min} to ${max}`);
  }
  return n;
}

/** Where the map is read from, or an error naming the setting. */
function sourceSetting(raw: string | undefined, name: string): CustomerMapSourceKind {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "") return CUSTOMER_SETTING_DEFAULTS.source;
  if (value === "file" || value === "set-storage") return value;
  throw new CustomerSettingError(name, "file or set-storage");
}

/** The public keys, parsed, or null when unset; an error naming the setting and the rule broken. */
function keysSetting(raw: string | undefined, name: string): CustomerMapKeys | null {
  if (raw === undefined) return null;
  try {
    return parseCustomerMapKeys(raw);
  } catch (err: unknown) {
    const rule = err instanceof CustomerMapSignatureError ? err.message : "it could not be read";
    throw new CustomerSettingError(name, `a JWKS of ML-DSA-87 public keys (${rule})`);
  }
}

/** Whether unsigned maps are allowed: never in production. */
function allowUnsignedSetting(env: NodeJS.ProcessEnv): boolean {
  const name = "CUSTOMER_MAP_ALLOW_UNSIGNED";
  const value = (env[name] ?? "").trim().toLowerCase();
  if (value === "" || value === "false") return false;
  if (value !== "true") throw new CustomerSettingError(name, "true or false");
  if ((env.NODE_ENV ?? "").trim().toLowerCase() === "production") {
    throw new CustomerSettingError(name, "never true in production (NODE_ENV=production): a map must be signed there");
  }
  return true;
}

/**
 * Read the customer map settings from `env`.
 *
 * @param env - The environment (process.env by default).
 * @returns The settings, or null when no map is named: neither a map file nor the set-storage source.
 * @throws {CustomerSettingError} When a setting breaks its rule.
 */
export function getCustomerSettings(env: NodeJS.ProcessEnv = process.env): CustomerSettings | null {
  const names = new RenamedSettingReader(env);
  const sourceRead = names.read("CUSTOMER_MAP_SOURCE");
  const source = sourceSetting(sourceRead.value, sourceRead.name);
  // The file is read only by the file source: with set-storage it is not looked at.
  const mapFile = source === "file" ? names.read("CUSTOMER_MAP_FILE").value ?? "" : "";
  if (source === "file" && !mapFile) return null;

  const prefixRead = names.read("CUSTOMER_STORAGE_PREFIX");
  const storagePrefix = prefixRead.value ?? CUSTOMER_SETTING_DEFAULTS.storagePrefix;
  if (!CUSTOMER_STORAGE_PREFIX_PATTERN.test(storagePrefix)) {
    throw new CustomerSettingError(prefixRead.name, "1 to 8 lower-case letters and digits");
  }

  const accountItemName =
    (env.CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET ?? "").trim() || CUSTOMER_SETTING_DEFAULTS.accountItemName;
  if (!SECRET_NAME_PATTERN.test(accountItemName)) {
    throw new CustomerSettingError(
      "CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET",
      "a Key Vault secret name (letters, digits and hyphens, 1 to 127)",
    );
  }

  const reloadSeconds = intSetting(
    env.CUSTOMER_MAP_RELOAD_SECONDS, "CUSTOMER_MAP_RELOAD_SECONDS", CUSTOMER_SETTING_DEFAULTS.reloadSeconds, 1, 3600,
  );
  const secretCacheSeconds = intSetting(
    env.CUSTOMER_SECRET_CACHE_SECONDS, "CUSTOMER_SECRET_CACHE_SECONDS", CUSTOMER_SETTING_DEFAULTS.secretCacheSeconds,
    2, 86_400,
  );
  const vaultTimeoutMs = intSetting(
    env.CUSTOMER_VAULT_TIMEOUT_MS, "CUSTOMER_VAULT_TIMEOUT_MS", CUSTOMER_SETTING_DEFAULTS.vaultTimeoutMs, 100, 300_000,
  );
  // Secrets are read again on the tick that still leaves one reload interval
  // and two vault timeouts before they expire (one for a read in progress to
  // free its place, one for the read), so a read always lands in time. A cache
  // no longer than that would have every customer read on every tick.
  if (secretCacheSeconds * 1000 <= reloadSeconds * 1000 + 2 * vaultTimeoutMs) {
    throw new CustomerSettingError(
      "CUSTOMER_SECRET_CACHE_SECONDS",
      "longer than CUSTOMER_MAP_RELOAD_SECONDS plus twice CUSTOMER_VAULT_TIMEOUT_MS, so secrets are read again before they expire",
    );
  }

  const rereadRead = names.read("CUSTOMER_MAP_REREAD_SECONDS");
  const rereadSeconds = intSetting(rereadRead.value, rereadRead.name, CUSTOMER_SETTING_DEFAULTS.rereadSeconds, 1, 3600);
  const maxCustomersRead = names.read("CUSTOMER_MAP_MAX_CUSTOMERS");

  const keysRead = names.read("CUSTOMER_MAP_PUBLIC_KEYS");
  const publicKeys = keysSetting(keysRead.value, keysRead.name);
  const cellRead = names.read("CUSTOMER_MAP_CELL_ID");
  const cellId = cellRead.value ?? null;
  if (cellId !== null && !CELL_ID_PATTERN.test(cellId)) {
    throw new CustomerSettingError(cellRead.name, "c_ and 2 to 60 lower-case letters, digits and underscores");
  }
  if (cellId === null && (source === "set-storage" || publicKeys !== null)) {
    throw new CustomerSettingError(
      cellRead.name,
      "required with CUSTOMER_MAP_SOURCE=set-storage or CUSTOMER_MAP_PUBLIC_KEYS: the id of the set a map must be signed for",
    );
  }
  const allowUnsigned = allowUnsignedSetting(env);
  if (source === "set-storage" && publicKeys === null && !allowUnsigned) {
    throw new CustomerSettingError(
      keysRead.name,
      "required with CUSTOMER_MAP_SOURCE=set-storage: the keys the map's signature is checked with",
    );
  }

  const maxAgeRead = names.read("CUSTOMER_MAP_MAX_AGE_DAYS");
  const maxAgeDays = intSetting(maxAgeRead.value, maxAgeRead.name, CUSTOMER_SETTING_DEFAULTS.maxAgeDays, 0, 3650);
  const mapMaxBytes = intSetting(
    env.CUSTOMER_MAP_MAX_BYTES, "CUSTOMER_MAP_MAX_BYTES", CUSTOMER_SETTING_DEFAULTS.mapMaxBytes, 1024, 104_857_600,
  );
  if ((source === "set-storage" || publicKeys !== null) && mapMaxBytes < SIGNED_MAP_MIN_BYTES) {
    throw new CustomerSettingError(
      "CUSTOMER_MAP_MAX_BYTES",
      `at least ${SIGNED_MAP_MIN_BYTES} when maps are signed, so the map's ML-DSA-87 signature can be read`,
    );
  }

  const clientId = (env.AZURE_CLIENT_ID ?? "").trim();

  return Object.freeze({
    source,
    mapFile,
    storagePrefix,
    maxCustomers: intSetting(
      maxCustomersRead.value, maxCustomersRead.name, CUSTOMER_SETTING_DEFAULTS.maxCustomers, 1, 10_000,
    ),
    mapMaxBytes,
    reloadIntervalMs: reloadSeconds * 1000,
    rereadIntervalMs: rereadSeconds * 1000,
    mapReadTimeoutMs: intSetting(
      env.CUSTOMER_MAP_READ_TIMEOUT_MS, "CUSTOMER_MAP_READ_TIMEOUT_MS", CUSTOMER_SETTING_DEFAULTS.mapReadTimeoutMs,
      100, 300_000,
    ),
    publicKeys,
    cellId,
    maxAgeDays,
    allowUnsigned,
    secretCacheMs: secretCacheSeconds * 1000,
    vaultTimeoutMs,
    vaultConcurrency: intSetting(
      env.CUSTOMER_VAULT_CONCURRENCY, "CUSTOMER_VAULT_CONCURRENCY", CUSTOMER_SETTING_DEFAULTS.vaultConcurrency, 1, 64,
    ),
    accountItemName,
    apiKeyMinLength: intSetting(
      env.CUSTOMER_API_KEY_MIN_LENGTH, "CUSTOMER_API_KEY_MIN_LENGTH", CUSTOMER_SETTING_DEFAULTS.apiKeyMinLength, 16, 4096,
    ),
    managedIdentityClientId: clientId || undefined,
    oldSettingNames: names.oldNames(),
  });
}
