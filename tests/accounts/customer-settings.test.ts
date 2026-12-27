/**
 * The customer map settings: off without KD_CUSTOMER_MAP_FILE, defaults for
 * every limit, and a clear refusal (naming the setting, never its value) for
 * a value that breaks its rule.
 */

import {
  CUSTOMER_SETTING_DEFAULTS,
  CustomerSettingError,
  getCustomerSettings,
} from "../../src/accounts/customer-settings.js";

const MAP = { KD_CUSTOMER_MAP_FILE: "/etc/customer-map/map.json" };

describe("getCustomerSettings", () => {
  it("is off (null) without KD_CUSTOMER_MAP_FILE", () => {
    expect(getCustomerSettings({})).toBeNull();
    expect(getCustomerSettings({ KD_CUSTOMER_MAP_FILE: "   " })).toBeNull();
  });

  it("is off without KD_CUSTOMER_MAP_FILE even when other customer settings are wrong", () => {
    expect(getCustomerSettings({ KD_CUSTOMER_STORAGE_PREFIX: "BAD!", CUSTOMER_MAP_RELOAD_SECONDS: "x" })).toBeNull();
  });

  it("uses a default for every setting", () => {
    const s = getCustomerSettings(MAP)!;
    expect(s.mapFile).toBe(MAP.KD_CUSTOMER_MAP_FILE);
    expect(s.storagePrefix).toBe("kdc");
    expect(s.maxCustomers).toBe(50);
    expect(s.mapMaxBytes).toBe(1_048_576);
    expect(s.reloadIntervalMs).toBe(30_000);
    expect(s.secretCacheMs).toBe(300_000);
    expect(s.vaultTimeoutMs).toBe(10_000);
    expect(s.vaultConcurrency).toBe(4);
    expect(s.accountItemName).toBe("storage-account-key");
    expect(s.apiKeyMinLength).toBe(32);
    expect(s.managedIdentityClientId).toBeUndefined();
    expect(CUSTOMER_SETTING_DEFAULTS.storagePrefix).toBe("kdc");
  });

  it("reads every setting from the environment", () => {
    const s = getCustomerSettings({
      ...MAP,
      KD_CUSTOMER_STORAGE_PREFIX: "acme",
      KD_CUSTOMER_MAP_MAX_CUSTOMERS: "120",
      CUSTOMER_MAP_MAX_BYTES: "2048",
      CUSTOMER_MAP_RELOAD_SECONDS: "10",
      CUSTOMER_SECRET_CACHE_SECONDS: "60",
      CUSTOMER_VAULT_TIMEOUT_MS: "1500",
      CUSTOMER_VAULT_CONCURRENCY: "8",
      CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET: "account-key-2",
      CUSTOMER_API_KEY_MIN_LENGTH: "40",
      AZURE_CLIENT_ID: "00000000-0000-0000-0000-000000000001",
    })!;
    expect(s).toMatchObject({
      storagePrefix: "acme",
      maxCustomers: 120,
      mapMaxBytes: 2048,
      reloadIntervalMs: 10_000,
      secretCacheMs: 60_000,
      vaultTimeoutMs: 1500,
      vaultConcurrency: 8,
      accountItemName: "account-key-2",
      apiKeyMinLength: 40,
      managedIdentityClientId: "00000000-0000-0000-0000-000000000001",
    });
  });

  it.each([
    ["KD_CUSTOMER_STORAGE_PREFIX", "SecretPrefixValue"],
    ["KD_CUSTOMER_MAP_MAX_CUSTOMERS", "-9"],
    ["KD_CUSTOMER_MAP_MAX_CUSTOMERS", "many"],
    ["CUSTOMER_MAP_MAX_BYTES", "12"],
    ["CUSTOMER_MAP_RELOAD_SECONDS", "-5"],
    ["CUSTOMER_SECRET_CACHE_SECONDS", "1.5"],
    ["CUSTOMER_VAULT_TIMEOUT_MS", "999999999"],
    ["CUSTOMER_VAULT_CONCURRENCY", "-2"],
    ["CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET", "bad_name!"],
    ["CUSTOMER_API_KEY_MIN_LENGTH", "8"],
  ])("refuses %s=%j, naming the setting and not the value", (name, value) => {
    let err: unknown;
    try {
      getCustomerSettings({ ...MAP, [name]: value });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CustomerSettingError);
    expect((err as Error).message).toContain(name);
    expect((err as Error).message).not.toContain(value);
  });

  it("refuses a secret cache no longer than the reload interval plus twice the vault timeout", () => {
    expect(() =>
      getCustomerSettings({ ...MAP, CUSTOMER_MAP_RELOAD_SECONDS: "60", CUSTOMER_SECRET_CACHE_SECONDS: "60" }),
    ).toThrow(/CUSTOMER_SECRET_CACHE_SECONDS/);
    expect(() =>
      getCustomerSettings({
        ...MAP,
        CUSTOMER_MAP_RELOAD_SECONDS: "60",
        CUSTOMER_VAULT_TIMEOUT_MS: "10000",
        CUSTOMER_SECRET_CACHE_SECONDS: "80",
      }),
    ).toThrow(/CUSTOMER_MAP_RELOAD_SECONDS plus twice CUSTOMER_VAULT_TIMEOUT_MS/);
    expect(
      getCustomerSettings({
        ...MAP,
        CUSTOMER_MAP_RELOAD_SECONDS: "60",
        CUSTOMER_VAULT_TIMEOUT_MS: "10000",
        CUSTOMER_SECRET_CACHE_SECONDS: "81",
      })?.secretCacheMs,
    ).toBe(81_000);
  });

  it("returns frozen settings", () => {
    expect(Object.isFrozen(getCustomerSettings(MAP))).toBe(true);
  });
});
