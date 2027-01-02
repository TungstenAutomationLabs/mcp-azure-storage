/**
 * How signed links (SAS) are signed: the settings, their defaults and their
 * rules, read once at start-up with the rest of the storage configuration.
 *
 * - `SAS_SIGNING`: `auto` (the default: the account key when one is set, as
 *   before, else a user delegation key fetched with the managed identity),
 *   `user-delegation` (never the key, even if one is set) or `account-key`
 *   (`key` is read as the same).
 * - `USER_DELEGATION_KEY_REFRESH_SECONDS` (default 300): how long one user
 *   delegation key is used before the next is fetched. Each key is valid for
 *   this period plus `SAS_MAX_EXPIRY_MINUTES`, so a link signed just before a
 *   refresh keeps its whole life.
 * - `UPLOAD_LINK_EXPIRY_MINUTES` (default 60): the life of the direct upload
 *   link a too-large `/upload` is given, never longer than
 *   `SAS_MAX_EXPIRY_MINUTES`.
 *
 * A value that breaks its rule stops the server, naming the setting.
 *
 * @module utils/sas-signing-settings
 */

/** `SAS_SIGNING` as configured. */
export type SasSigningSetting = "auto" | "account-key" | "user-delegation";

/** How one account's links are signed. */
export type SasSigningMode = "account-key" | "user-delegation";

/** The longest a user delegation key may be valid: seven days (Azure's limit). */
export const USER_DELEGATION_KEY_MAX_SECONDS = 7 * 24 * 60 * 60;

/** The defaults, and the bounds a value must keep. */
export const SAS_SIGNING_DEFAULTS = Object.freeze({
  sasSigning: "auto" as SasSigningSetting,
  userDelegationKeyRefreshSeconds: 300,
  refreshMinSeconds: 60,
  refreshMaxSeconds: 86_400,
  uploadLinkExpiryMinutes: 60,
});

/** The signing settings read from the environment. */
export interface SasSigningSettings {
  readonly sasSigning: SasSigningSetting;
  readonly userDelegationKeyRefreshSeconds: number;
  readonly uploadLinkExpiryMinutes: number;
}

/** What the rules depend on in the rest of the configuration. */
export interface SasSigningContext {
  readonly useManagedIdentity: boolean;
  readonly hasAccountKey: boolean;
  readonly sasMaxExpiryMinutes: number;
}

/** A setting that breaks its rule: names the setting, never its value. */
export class SasSigningSettingError extends Error {
  constructor(readonly setting: string, rule: string) {
    super(`${setting}: ${rule}`);
    this.name = "SasSigningSettingError";
  }
}

const SIGNING_VALUES: ReadonlyMap<string, SasSigningSetting> = new Map([
  ["auto", "auto"],
  ["account-key", "account-key"],
  ["key", "account-key"],
  ["user-delegation", "user-delegation"],
]);

function signingSetting(raw: string | undefined): SasSigningSetting {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "") return SAS_SIGNING_DEFAULTS.sasSigning;
  const known = SIGNING_VALUES.get(value);
  if (!known) throw new SasSigningSettingError("SAS_SIGNING", "must be auto, user-delegation or account-key");
  return known;
}

function intSetting(raw: string | undefined, name: string, fallback: number, min: number, max: number): number {
  const value = (raw ?? "").trim();
  if (value === "") return fallback;
  if (!/^\d{1,9}$/.test(value)) throw new SasSigningSettingError(name, `must be a whole number from ${min} to ${max}`);
  const n = Number.parseInt(value, 10);
  if (n < min || n > max) throw new SasSigningSettingError(name, `must be a whole number from ${min} to ${max}`);
  return n;
}

/**
 * The signing settings, checked against the rest of the configuration.
 *
 * @throws {SasSigningSettingError} When a value breaks its rule: an unknown
 *   `SAS_SIGNING`; `user-delegation` without managed identity; `account-key`
 *   without a key; or, when links may be signed by user delegation, a refresh
 *   period plus `SAS_MAX_EXPIRY_MINUTES` longer than seven days.
 */
export function readSasSigningSettings(env: NodeJS.ProcessEnv, context: SasSigningContext): SasSigningSettings {
  const sasSigning = signingSetting(env.SAS_SIGNING);
  const userDelegationKeyRefreshSeconds = intSetting(
    env.USER_DELEGATION_KEY_REFRESH_SECONDS,
    "USER_DELEGATION_KEY_REFRESH_SECONDS",
    SAS_SIGNING_DEFAULTS.userDelegationKeyRefreshSeconds,
    SAS_SIGNING_DEFAULTS.refreshMinSeconds,
    SAS_SIGNING_DEFAULTS.refreshMaxSeconds,
  );
  const uploadLinkExpiryMinutes = intSetting(
    env.UPLOAD_LINK_EXPIRY_MINUTES,
    "UPLOAD_LINK_EXPIRY_MINUTES",
    SAS_SIGNING_DEFAULTS.uploadLinkExpiryMinutes,
    1,
    USER_DELEGATION_KEY_MAX_SECONDS / 60,
  );

  if (sasSigning === "user-delegation" && !context.useManagedIdentity) {
    throw new SasSigningSettingError(
      "SAS_SIGNING",
      "user-delegation needs AZURE_USE_MANAGED_IDENTITY=true: the user delegation key is fetched with the managed identity",
    );
  }
  if (sasSigning === "account-key" && !context.hasAccountKey) {
    throw new SasSigningSettingError("SAS_SIGNING", "account-key needs AZURE_STORAGE_ACCOUNT_KEY");
  }
  const mayDelegate = sasSigning === "user-delegation"
    || (sasSigning === "auto" && context.useManagedIdentity && !context.hasAccountKey);
  if (mayDelegate && userDelegationKeyRefreshSeconds + context.sasMaxExpiryMinutes * 60 > USER_DELEGATION_KEY_MAX_SECONDS) {
    throw new SasSigningSettingError(
      "USER_DELEGATION_KEY_REFRESH_SECONDS",
      "plus SAS_MAX_EXPIRY_MINUTES must not pass seven days, the longest a user delegation key is valid",
    );
  }
  return { sasSigning, userDelegationKeyRefreshSeconds, uploadLinkExpiryMinutes };
}
