/**
 * Unit tests for src/utils/sas-signing-settings.ts and sasSigningMode in
 * src/config.ts: how links are signed, the settings' defaults and the rules
 * that stop the server.
 */

import {
  SAS_SIGNING_DEFAULTS,
  SasSigningSettingError,
  USER_DELEGATION_KEY_MAX_SECONDS,
  readSasSigningSettings,
} from "../../src/utils/sas-signing-settings.js";
import { customerStorageConfig, getStorageConfig, sasSigningMode, type StorageConfig } from "../../src/config.js";

const IDENTITY_NO_KEY = { useManagedIdentity: true, hasAccountKey: false, sasMaxExpiryMinutes: 60 };
const KEY_ONLY = { useManagedIdentity: false, hasAccountKey: true, sasMaxExpiryMinutes: 1440 };

function refusal(fn: () => unknown): SasSigningSettingError {
  try {
    fn();
  } catch (err: unknown) {
    if (err instanceof SasSigningSettingError) return err;
    throw err;
  }
  throw new Error("expected a refusal");
}

describe("readSasSigningSettings", () => {
  it("defaults: auto, a key refreshed every 300 seconds, a 60-minute upload link", () => {
    expect(readSasSigningSettings({}, KEY_ONLY)).toEqual({
      sasSigning: "auto",
      userDelegationKeyRefreshSeconds: 300,
      uploadLinkExpiryMinutes: 60,
    });
    expect(SAS_SIGNING_DEFAULTS.userDelegationKeyRefreshSeconds).toBe(300);
  });

  it.each([
    ["auto", "auto"],
    ["user-delegation", "user-delegation"],
    [" User-Delegation ", "user-delegation"],
    ["account-key", "account-key"],
    ["key", "account-key"],
  ])("reads SAS_SIGNING=%s as %s", (raw, expected) => {
    const context = { useManagedIdentity: true, hasAccountKey: true, sasMaxExpiryMinutes: 60 };
    expect(readSasSigningSettings({ SAS_SIGNING: raw }, context).sasSigning).toBe(expected);
  });

  it("refuses an unknown SAS_SIGNING, naming the setting and not the value", () => {
    const err = refusal(() => readSasSigningSettings({ SAS_SIGNING: "sometimes-secret-text" }, KEY_ONLY));
    expect(err.setting).toBe("SAS_SIGNING");
    expect(err.message).not.toContain("sometimes-secret-text");
  });

  it("refuses user-delegation without managed identity", () => {
    const err = refusal(() => readSasSigningSettings({ SAS_SIGNING: "user-delegation" }, KEY_ONLY));
    expect(err.message).toMatch(/AZURE_USE_MANAGED_IDENTITY=true/);
  });

  it("refuses account-key without a key", () => {
    const err = refusal(() => readSasSigningSettings({ SAS_SIGNING: "account-key" }, IDENTITY_NO_KEY));
    expect(err.message).toMatch(/AZURE_STORAGE_ACCOUNT_KEY/);
  });

  it("refuses a refresh period plus ceiling longer than seven days when links may be delegated", () => {
    const ceiling = USER_DELEGATION_KEY_MAX_SECONDS / 60; // exactly seven days
    const context = { ...IDENTITY_NO_KEY, sasMaxExpiryMinutes: ceiling };
    const err = refusal(() => readSasSigningSettings({ USER_DELEGATION_KEY_REFRESH_SECONDS: "60" }, context));
    expect(err.setting).toBe("USER_DELEGATION_KEY_REFRESH_SECONDS");
    expect(err.message).toMatch(/seven days/);
    // At the limit exactly, it starts.
    const fits = { ...IDENTITY_NO_KEY, sasMaxExpiryMinutes: ceiling - 1 };
    expect(readSasSigningSettings({ USER_DELEGATION_KEY_REFRESH_SECONDS: "60" }, fits).userDelegationKeyRefreshSeconds).toBe(60);
  });

  it("does not apply the seven-day rule when links are signed with the key", () => {
    const context = { ...KEY_ONLY, sasMaxExpiryMinutes: USER_DELEGATION_KEY_MAX_SECONDS / 60 + 1 };
    expect(() => readSasSigningSettings({}, context)).not.toThrow();
    expect(() => readSasSigningSettings({ SAS_SIGNING: "account-key" }, { ...context, useManagedIdentity: true })).not.toThrow();
  });

  it.each([["59"], ["86401"], ["five"], ["-1"], ["1.5"]])("refuses USER_DELEGATION_KEY_REFRESH_SECONDS=%s", (raw) => {
    const err = refusal(() => readSasSigningSettings({ USER_DELEGATION_KEY_REFRESH_SECONDS: raw }, IDENTITY_NO_KEY));
    expect(err.setting).toBe("USER_DELEGATION_KEY_REFRESH_SECONDS");
  });

  it.each([["0"], ["abc"]])("refuses UPLOAD_LINK_EXPIRY_MINUTES=%s", (raw) => {
    const err = refusal(() => readSasSigningSettings({ UPLOAD_LINK_EXPIRY_MINUTES: raw }, KEY_ONLY));
    expect(err.setting).toBe("UPLOAD_LINK_EXPIRY_MINUTES");
  });
});

describe("sasSigningMode", () => {
  const base = (overrides: Partial<StorageConfig>): StorageConfig => ({ ...getStorageConfig(), ...overrides });

  it("auto: the key when one is set, else user delegation with the identity", () => {
    expect(sasSigningMode(base({ sasSigning: "auto", accountKey: "a2V5", useManagedIdentity: false }))).toBe("account-key");
    expect(sasSigningMode(base({ sasSigning: "auto", accountKey: "a2V5", useManagedIdentity: true }))).toBe("account-key");
    expect(sasSigningMode(base({ sasSigning: "auto", accountKey: "", useManagedIdentity: true }))).toBe("user-delegation");
  });

  it("user-delegation never uses the key, even when one is set", () => {
    expect(sasSigningMode(base({ sasSigning: "user-delegation", accountKey: "a2V5", useManagedIdentity: true }))).toBe("user-delegation");
  });

  it("a customer's account always signs with its own key", () => {
    const server = base({ sasSigning: "user-delegation", accountKey: "", useManagedIdentity: true });
    const customer = customerStorageConfig(server, "kdccustomer", Buffer.from("synthetic").toString("base64"));
    expect(customer.sasSigning).toBe("account-key");
    expect(sasSigningMode(customer)).toBe("account-key");
  });
});
