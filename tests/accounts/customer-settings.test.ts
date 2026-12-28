/**
 * The customer map settings: off without a map, defaults for every limit, a
 * clear refusal (naming the setting, never its value) for a value that breaks
 * its rule, the set-storage source's own requirements, and the settings
 * renamed in v1.7.0 still read under their old KD_ names.
 */

import {
  CUSTOMER_SETTING_DEFAULTS,
  CustomerSettingError,
  getCustomerSettings,
} from "../../src/accounts/customer-settings.js";
import { RENAMED_SETTINGS } from "../../src/accounts/setting-names.js";
import { TEST_CELL, jwksOf, makeSigner } from "../helpers/map-signing.js";

const MAP = { CUSTOMER_MAP_FILE: "/etc/customer-map/map.json" };
const signer = makeSigner();
const SET_STORAGE = {
  CUSTOMER_MAP_SOURCE: "set-storage",
  CUSTOMER_MAP_PUBLIC_KEYS: jwksOf(signer),
  CUSTOMER_MAP_CELL_ID: TEST_CELL,
};

/** The refusal's message, or "" when the settings are accepted. */
function refusal(env: NodeJS.ProcessEnv): string {
  try {
    getCustomerSettings(env);
    return "";
  } catch (err) {
    expect(err).toBeInstanceOf(CustomerSettingError);
    return (err as Error).message;
  }
}

describe("getCustomerSettings", () => {
  it("is off (null) without a map file or the set-storage source", () => {
    expect(getCustomerSettings({})).toBeNull();
    expect(getCustomerSettings({ CUSTOMER_MAP_FILE: "   " })).toBeNull();
    expect(getCustomerSettings({ CUSTOMER_MAP_SOURCE: "file" })).toBeNull();
  });

  it("is off without a map file even when other customer settings are wrong", () => {
    expect(getCustomerSettings({ CUSTOMER_STORAGE_PREFIX: "BAD!", CUSTOMER_MAP_RELOAD_SECONDS: "x" })).toBeNull();
  });

  it("uses a default for every setting", () => {
    const s = getCustomerSettings(MAP)!;
    expect(s.source).toBe("file");
    expect(s.mapFile).toBe(MAP.CUSTOMER_MAP_FILE);
    expect(s.rereadIntervalMs).toBe(60_000);
    expect(s.mapReadTimeoutMs).toBe(10_000);
    expect(s.publicKeys).toBeNull();
    expect(s.cellId).toBeNull();
    expect(s.maxAgeDays).toBe(0);
    expect(s.allowUnsigned).toBe(false);
    expect(s.oldSettingNames).toEqual([]);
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
      CUSTOMER_STORAGE_PREFIX: "acme",
      CUSTOMER_MAP_MAX_CUSTOMERS: "120",
      CUSTOMER_MAP_REREAD_SECONDS: "90",
      CUSTOMER_MAP_READ_TIMEOUT_MS: "2500",
      CUSTOMER_MAP_PUBLIC_KEYS: jwksOf(signer),
      CUSTOMER_MAP_CELL_ID: TEST_CELL,
      CUSTOMER_MAP_MAX_AGE_DAYS: "30",
      CUSTOMER_MAP_MAX_BYTES: "9000",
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
      mapMaxBytes: 9000,
      reloadIntervalMs: 10_000,
      secretCacheMs: 60_000,
      vaultTimeoutMs: 1500,
      vaultConcurrency: 8,
      accountItemName: "account-key-2",
      apiKeyMinLength: 40,
      managedIdentityClientId: "00000000-0000-0000-0000-000000000001",
      rereadIntervalMs: 90_000,
      mapReadTimeoutMs: 2500,
      cellId: TEST_CELL,
      maxAgeDays: 30,
    });
    expect([...s.publicKeys!.keys()]).toEqual([signer.kid]);
  });

  it.each([
    ["CUSTOMER_STORAGE_PREFIX", "SecretPrefixValue"],
    ["CUSTOMER_MAP_MAX_CUSTOMERS", "-9"],
    ["CUSTOMER_MAP_MAX_CUSTOMERS", "many"],
    ["CUSTOMER_MAP_REREAD_SECONDS", "-7"],
    ["CUSTOMER_MAP_READ_TIMEOUT_MS", "5"],
    ["CUSTOMER_MAP_SOURCE", "SecretSourceValue"],
    ["CUSTOMER_MAP_CELL_ID", "SecretCellValue"],
    ["CUSTOMER_MAP_PUBLIC_KEYS", "SecretKeysValue"],
    ["CUSTOMER_MAP_ALLOW_UNSIGNED", "SecretYesValue"],
    ["CUSTOMER_MAP_MAX_AGE_DAYS", "-4"],
    ["CUSTOMER_MAP_MAX_AGE_DAYS", "99999"],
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

describe("the set-storage source", () => {
  it("reads the map from the set's storage with its keys and its set's id", () => {
    const s = getCustomerSettings(SET_STORAGE)!;
    expect(s.source).toBe("set-storage");
    expect(s.mapFile).toBe("");
    expect(s.cellId).toBe(TEST_CELL);
    expect([...s.publicKeys!.keys()]).toEqual([signer.kid]);
  });

  it("does not look at a map file", () => {
    const s = getCustomerSettings({ ...SET_STORAGE, KD_CUSTOMER_MAP_FILE: "/etc/customer-map/map.json" })!;
    expect(s.mapFile).toBe("");
    expect(s.oldSettingNames).toEqual([]);
  });

  it("requires the public keys, unless unsigned maps are allowed outside production", () => {
    const { CUSTOMER_MAP_PUBLIC_KEYS: _keys, ...withoutKeys } = SET_STORAGE;
    expect(refusal(withoutKeys)).toContain("CUSTOMER_MAP_PUBLIC_KEYS is not valid: required with CUSTOMER_MAP_SOURCE=set-storage");
    const s = getCustomerSettings({ ...withoutKeys, CUSTOMER_MAP_ALLOW_UNSIGNED: "true", NODE_ENV: "development" })!;
    expect(s.allowUnsigned).toBe(true);
    expect(s.publicKeys).toBeNull();
  });

  it("never allows unsigned maps in production", () => {
    expect(refusal({ ...SET_STORAGE, CUSTOMER_MAP_ALLOW_UNSIGNED: "true", NODE_ENV: "production" }))
      .toContain("CUSTOMER_MAP_ALLOW_UNSIGNED is not valid: never true in production");
    expect(getCustomerSettings({ ...SET_STORAGE, CUSTOMER_MAP_ALLOW_UNSIGNED: "false", NODE_ENV: "production" })!.allowUnsigned)
      .toBe(false);
  });

  it("requires the set's id, with set-storage or with public keys", () => {
    const { CUSTOMER_MAP_CELL_ID: _cell, ...withoutCell } = SET_STORAGE;
    expect(refusal(withoutCell)).toContain("CUSTOMER_MAP_CELL_ID is not valid: required");
    expect(refusal({ ...MAP, CUSTOMER_MAP_PUBLIC_KEYS: jwksOf(signer) })).toContain("CUSTOMER_MAP_CELL_ID is not valid: required");
  });

  it("refuses a key list that breaks its rule, naming the rule and not the list", () => {
    const bad = JSON.stringify({ keys: [{ kty: "AKP", alg: "ML-DSA-87", pub: "c2VjcmV0LWlzaA" }] });
    const message = refusal({ ...SET_STORAGE, CUSTOMER_MAP_PUBLIC_KEYS: bad });
    expect(message).toContain("CUSTOMER_MAP_PUBLIC_KEYS is not valid");
    expect(message).toContain("2592 bytes");
    expect(message).not.toContain("c2VjcmV0LWlzaA");
  });

  it("needs CUSTOMER_MAP_MAX_BYTES large enough to read a signature when maps are signed", () => {
    expect(refusal({ ...SET_STORAGE, CUSTOMER_MAP_MAX_BYTES: "4096" }))
      .toContain("CUSTOMER_MAP_MAX_BYTES is not valid: at least 8192 when maps are signed");
    expect(refusal({ ...MAP, CUSTOMER_MAP_PUBLIC_KEYS: jwksOf(signer), CUSTOMER_MAP_CELL_ID: TEST_CELL, CUSTOMER_MAP_MAX_BYTES: "4096" }))
      .toContain("at least 8192");
    expect(getCustomerSettings({ ...SET_STORAGE, CUSTOMER_MAP_MAX_BYTES: "8192" })!.mapMaxBytes).toBe(8192);
    // An unsigned map file keeps v1.6.0's least value.
    expect(getCustomerSettings({ ...MAP, CUSTOMER_MAP_MAX_BYTES: "1024" })!.mapMaxBytes).toBe(1024);
  });

  it("accepts the source in any case", () => {
    expect(getCustomerSettings({ ...SET_STORAGE, CUSTOMER_MAP_SOURCE: " Set-Storage " })!.source).toBe("set-storage");
  });
});

describe("settings renamed in v1.7.0 (the KD_ prefix dropped)", () => {
  it("lists each new name with its old one", () => {
    expect(RENAMED_SETTINGS).toEqual({
      CUSTOMER_MAP_FILE: "KD_CUSTOMER_MAP_FILE",
      CUSTOMER_MAP_SOURCE: "KD_CUSTOMER_MAP_SOURCE",
      CUSTOMER_STORAGE_PREFIX: "KD_CUSTOMER_STORAGE_PREFIX",
      CUSTOMER_MAP_MAX_CUSTOMERS: "KD_CUSTOMER_MAP_MAX_CUSTOMERS",
      CUSTOMER_MAP_REREAD_SECONDS: "KD_CUSTOMER_MAP_REREAD_SECONDS",
      CUSTOMER_MAP_PUBLIC_KEYS: "KD_CUSTOMER_MAP_PUBLIC_KEYS",
      CUSTOMER_MAP_CELL_ID: "KD_CELL_ID",
      CUSTOMER_MAP_MAX_AGE_DAYS: "KD_CUSTOMER_MAP_MAX_AGE_DAYS",
    });
  });

  it("reads v1.6.0's settings under their old names, and records each one", () => {
    const s = getCustomerSettings({
      KD_CUSTOMER_MAP_FILE: "/etc/customer-map/map.json",
      KD_CUSTOMER_STORAGE_PREFIX: "acme",
      KD_CUSTOMER_MAP_MAX_CUSTOMERS: "7",
    })!;
    expect(s).toMatchObject({ source: "file", mapFile: "/etc/customer-map/map.json", storagePrefix: "acme", maxCustomers: 7 });
    expect(s.oldSettingNames).toEqual([
      { oldName: "KD_CUSTOMER_MAP_FILE", newName: "CUSTOMER_MAP_FILE", ignored: false },
      { oldName: "KD_CUSTOMER_STORAGE_PREFIX", newName: "CUSTOMER_STORAGE_PREFIX", ignored: false },
      { oldName: "KD_CUSTOMER_MAP_MAX_CUSTOMERS", newName: "CUSTOMER_MAP_MAX_CUSTOMERS", ignored: false },
    ]);
  });

  it("reads the host application's names for the set-storage source", () => {
    const s = getCustomerSettings({
      KD_CUSTOMER_MAP_SOURCE: "set-storage",
      KD_CUSTOMER_MAP_REREAD_SECONDS: "45",
      KD_CUSTOMER_MAP_PUBLIC_KEYS: jwksOf(signer),
      KD_CELL_ID: TEST_CELL,
      KD_CUSTOMER_MAP_MAX_AGE_DAYS: "14",
    })!;
    expect(s).toMatchObject({ source: "set-storage", rereadIntervalMs: 45_000, cellId: TEST_CELL, maxAgeDays: 14 });
    expect(s.oldSettingNames.map((o) => o.oldName).sort()).toEqual([
      "KD_CELL_ID", "KD_CUSTOMER_MAP_MAX_AGE_DAYS", "KD_CUSTOMER_MAP_PUBLIC_KEYS", "KD_CUSTOMER_MAP_REREAD_SECONDS",
      "KD_CUSTOMER_MAP_SOURCE",
    ]);
  });

  it("uses the new name's value when both are set, and records the old one as ignored", () => {
    const s = getCustomerSettings({ ...MAP, CUSTOMER_STORAGE_PREFIX: "new", KD_CUSTOMER_STORAGE_PREFIX: "old" })!;
    expect(s.storagePrefix).toBe("new");
    expect(s.oldSettingNames).toEqual([
      { oldName: "KD_CUSTOMER_STORAGE_PREFIX", newName: "CUSTOMER_STORAGE_PREFIX", ignored: true },
    ]);
  });

  it("treats a blank new name as unset", () => {
    expect(getCustomerSettings({ ...MAP, CUSTOMER_STORAGE_PREFIX: " ", KD_CUSTOMER_STORAGE_PREFIX: "old" })!.storagePrefix)
      .toBe("old");
  });

  it("names the old setting when its value breaks the rule", () => {
    const message = refusal({ ...MAP, KD_CUSTOMER_STORAGE_PREFIX: "SecretPrefixValue" });
    expect(message).toContain("KD_CUSTOMER_STORAGE_PREFIX is not valid");
    expect(message).not.toContain("SecretPrefixValue");
  });
});
