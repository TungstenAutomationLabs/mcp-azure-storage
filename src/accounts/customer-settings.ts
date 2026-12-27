/**
 * Settings for serving several customers' storage accounts from one server.
 *
 * The feature is on only when `KD_CUSTOMER_MAP_FILE` names a customer map;
 * without it `getCustomerSettings()` returns null and the server serves its
 * own account alone, exactly as before. Every limit, interval and name below
 * is a setting with a default. A value that breaks its rule stops the server
 * at start-up with a message naming the setting, never the value.
 *
 * @module accounts/customer-settings
 */

import { CUSTOMER_STORAGE_PREFIX_PATTERN } from "./customer-account-name.js";

/** A Key Vault secret's name: letters, digits and hyphens, 1 to 127 (Azure's rule). */
export const SECRET_NAME_PATTERN = /^[0-9A-Za-z-]{1,127}$/;

/** The settings of the customer map feature. */
export interface CustomerSettings {
  /** The customer map file (`KD_CUSTOMER_MAP_FILE`). Never logged. */
  readonly mapFile: string;
  /** The customer storage account name prefix (`KD_CUSTOMER_STORAGE_PREFIX`). */
  readonly storagePrefix: string;
  /** The most customers one map may name (`KD_CUSTOMER_MAP_MAX_CUSTOMERS`). */
  readonly maxCustomers: number;
  /** The largest map file read, in bytes (`CUSTOMER_MAP_MAX_BYTES`). */
  readonly mapMaxBytes: number;
  /** How often the map is checked for a change and due secrets are read again, in ms. */
  readonly reloadIntervalMs: number;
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
}

/** Defaults, each overridable by the setting of the same meaning. */
export const CUSTOMER_SETTING_DEFAULTS = Object.freeze({
  storagePrefix: "kdc",
  maxCustomers: 50,
  mapMaxBytes: 1_048_576,
  reloadSeconds: 30,
  secretCacheSeconds: 300,
  vaultTimeoutMs: 10_000,
  vaultConcurrency: 4,
  accountItemName: "storage-account-key",
  apiKeyMinLength: 32,
});

/** A setting that breaks its rule: names the setting and the rule, never the value. */
export class CustomerSettingError extends Error {
  constructor(setting: string, rule: string) {
    super(`${setting} is not valid: ${rule}`);
    this.name = "CustomerSettingError";
  }
}

/** A whole number setting within [min, max], or its default when unset. */
function intSetting(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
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

/**
 * Read the customer map settings from `env`.
 *
 * @param env - The environment (process.env by default).
 * @returns The settings, or null when `KD_CUSTOMER_MAP_FILE` is unset or empty.
 * @throws {CustomerSettingError} When a setting breaks its rule.
 */
export function getCustomerSettings(env: NodeJS.ProcessEnv = process.env): CustomerSettings | null {
  const mapFile = (env.KD_CUSTOMER_MAP_FILE ?? "").trim();
  if (!mapFile) return null;

  const storagePrefix = (env.KD_CUSTOMER_STORAGE_PREFIX ?? "").trim() || CUSTOMER_SETTING_DEFAULTS.storagePrefix;
  if (!CUSTOMER_STORAGE_PREFIX_PATTERN.test(storagePrefix)) {
    throw new CustomerSettingError("KD_CUSTOMER_STORAGE_PREFIX", "1 to 8 lower-case letters and digits");
  }

  const accountItemName =
    (env.CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET ?? "").trim() || CUSTOMER_SETTING_DEFAULTS.accountItemName;
  if (!SECRET_NAME_PATTERN.test(accountItemName)) {
    throw new CustomerSettingError(
      "CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET",
      "a Key Vault secret name (letters, digits and hyphens, 1 to 127)",
    );
  }

  const reloadSeconds = intSetting(env, "CUSTOMER_MAP_RELOAD_SECONDS", CUSTOMER_SETTING_DEFAULTS.reloadSeconds, 1, 3600);
  const secretCacheSeconds = intSetting(
    env, "CUSTOMER_SECRET_CACHE_SECONDS", CUSTOMER_SETTING_DEFAULTS.secretCacheSeconds, 2, 86_400,
  );
  const vaultTimeoutMs = intSetting(
    env, "CUSTOMER_VAULT_TIMEOUT_MS", CUSTOMER_SETTING_DEFAULTS.vaultTimeoutMs, 100, 300_000,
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

  const clientId = (env.AZURE_CLIENT_ID ?? "").trim();

  return Object.freeze({
    mapFile,
    storagePrefix,
    maxCustomers: intSetting(env, "KD_CUSTOMER_MAP_MAX_CUSTOMERS", CUSTOMER_SETTING_DEFAULTS.maxCustomers, 1, 10_000),
    mapMaxBytes: intSetting(env, "CUSTOMER_MAP_MAX_BYTES", CUSTOMER_SETTING_DEFAULTS.mapMaxBytes, 1024, 104_857_600),
    reloadIntervalMs: reloadSeconds * 1000,
    secretCacheMs: secretCacheSeconds * 1000,
    vaultTimeoutMs,
    vaultConcurrency: intSetting(env, "CUSTOMER_VAULT_CONCURRENCY", CUSTOMER_SETTING_DEFAULTS.vaultConcurrency, 1, 64),
    accountItemName,
    apiKeyMinLength: intSetting(env, "CUSTOMER_API_KEY_MIN_LENGTH", CUSTOMER_SETTING_DEFAULTS.apiKeyMinLength, 16, 4096),
    managedIdentityClientId: clientId || undefined,
  });
}
