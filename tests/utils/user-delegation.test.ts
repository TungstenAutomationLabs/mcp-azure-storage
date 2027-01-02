/**
 * Unit tests for src/utils/user-delegation.ts: one user delegation key a
 * refresh period for each account, valid for the period plus the SAS
 * ceiling, fetched with the server's one identity credential. The blob SDK's
 * service client is a stand-in (a fake clock, no network).
 */

const sdk = vi.hoisted(() => ({
  constructed: [] as Array<{ url: string; credential: unknown }>,
  fetches: [] as Array<{ url: string; startsOn: Date; expiresOn: Date }>,
  /** What the next fetch does. */
  next: null as null | ((startsOn: Date, expiresOn: Date) => Promise<unknown>),
}));

vi.mock("@azure/storage-blob", async (importOriginal) => {
  const original = await importOriginal<typeof import("@azure/storage-blob")>();
  class BlobServiceClient {
    constructor(readonly url: string, credential: unknown) {
      sdk.constructed.push({ url, credential });
    }
    getUserDelegationKey(startsOn: Date, expiresOn: Date) {
      sdk.fetches.push({ url: this.url, startsOn, expiresOn });
      return sdk.next ? sdk.next(startsOn, expiresOn) : Promise.resolve(delegationKey(startsOn, expiresOn));
    }
  }
  return { ...original, BlobServiceClient };
});

function delegationKey(startsOn: Date, expiresOn: Date) {
  return {
    signedObjectId: "11111111-1111-1111-1111-111111111111",
    signedTenantId: "22222222-2222-2222-2222-222222222222",
    signedStartsOn: startsOn,
    signedExpiresOn: expiresOn,
    signedService: "b",
    signedVersion: "2025-11-05",
    value: Buffer.from("synthetic user delegation key value").toString("base64"),
  };
}

import { getStorageConfig, type StorageConfig } from "../../src/config.js";
import { storageIdentityCredential } from "../../src/utils/identity-credential.js";
import {
  DelegationKeyUnavailableError,
  _resetUserDelegationKeysForTesting,
  classifyDelegationKeyError,
  userDelegationKeyFor,
  userDelegationKeyLifetimeMs,
} from "../../src/utils/user-delegation.js";

const T0 = new Date("2027-01-04T09:00:00.000Z");

function identityConfig(overrides: Partial<StorageConfig> = {}): StorageConfig {
  return {
    ...getStorageConfig(),
    accountName: "kddevuksdata",
    accountKey: "",
    useManagedIdentity: true,
    sasSigning: "user-delegation",
    sasMaxExpiryMinutes: 60,
    userDelegationKeyRefreshSeconds: 300,
    blobServiceUrl: undefined,
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  sdk.constructed.length = 0;
  sdk.fetches.length = 0;
  sdk.next = null;
  _resetUserDelegationKeysForTesting();
});

afterEach(() => {
  vi.useRealTimers();
  _resetUserDelegationKeysForTesting();
});

describe("userDelegationKeyFor", () => {
  it("fetches with the server's one identity credential, at the account's blob address", async () => {
    await userDelegationKeyFor(identityConfig());
    expect(sdk.constructed).toHaveLength(1);
    expect(sdk.constructed[0].url).toBe("https://kddevuksdata.blob.core.windows.net");
    expect(sdk.constructed[0].credential).toBe(storageIdentityCredential());
  });

  it("asks for a key valid from now for the refresh period plus the SAS ceiling", async () => {
    const config = identityConfig();
    const key = await userDelegationKeyFor(config);
    expect(sdk.fetches[0].startsOn.toISOString()).toBe(T0.toISOString());
    expect(sdk.fetches[0].expiresOn.getTime() - T0.getTime()).toBe((300 + 60 * 60) * 1000);
    expect(userDelegationKeyLifetimeMs(config)).toBe((300 + 3600) * 1000);
    expect(key.signedExpiresOn.getTime()).toBe(T0.getTime() + 3_900_000);
  });

  it("fetches one key a refresh period for each account", async () => {
    const config = identityConfig();
    await userDelegationKeyFor(config);
    vi.setSystemTime(T0.getTime() + 299_999);
    await userDelegationKeyFor(config);
    expect(sdk.fetches).toHaveLength(1);

    vi.setSystemTime(T0.getTime() + 300_000);
    await userDelegationKeyFor(config);
    expect(sdk.fetches).toHaveLength(2);
    expect(sdk.fetches[1].startsOn.getTime()).toBe(T0.getTime() + 300_000);
  });

  it("a link signed just before the refresh, for the longest life allowed, ends before its key", async () => {
    const config = identityConfig();
    const key = await userDelegationKeyFor(config);
    const lastUse = T0.getTime() + 300_000 - 1;
    const longestLinkEnds = lastUse + config.sasMaxExpiryMinutes * 60_000;
    expect(key.signedExpiresOn.getTime()).toBeGreaterThanOrEqual(longestLinkEnds);
  });

  it("keeps one key for each account apart", async () => {
    const a = identityConfig();
    const b = identityConfig({ accountName: "kddemouksdata" });
    await userDelegationKeyFor(a);
    await userDelegationKeyFor(b);
    await userDelegationKeyFor(a);
    expect(sdk.fetches.map((f) => f.url)).toEqual([
      "https://kddevuksdata.blob.core.windows.net",
      "https://kddemouksdata.blob.core.windows.net",
    ]);
  });

  it("shares one fetch among concurrent requests", async () => {
    let release!: () => void;
    sdk.next = (s, e) => new Promise((resolve) => { release = () => resolve(delegationKey(s, e)); });
    const config = identityConfig();
    const pending = Array.from({ length: 10 }, () => userDelegationKeyFor(config));
    release();
    const keys = await Promise.all(pending);
    expect(sdk.fetches).toHaveLength(1);
    expect(new Set(keys).size).toBe(1);
  });

  it("a failed fetch is a bounded error, is not kept, and the next link tries again", async () => {
    const config = identityConfig();
    const refusal = Object.assign(new Error("AuthorizationPermissionMismatch RequestId:synthetic-request-id"), {
      name: "RestError", statusCode: 403, code: "AuthorizationPermissionMismatch",
    });
    sdk.next = () => Promise.reject(refusal);
    const err = await userDelegationKeyFor(config).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DelegationKeyUnavailableError);
    expect((err as DelegationKeyUnavailableError).reason).toBe("forbidden");
    expect((err as DelegationKeyUnavailableError).status).toBe(403);
    expect((err as Error).message).not.toContain("synthetic-request-id");

    sdk.next = null;
    await expect(userDelegationKeyFor(config)).resolves.toBeDefined();
    expect(sdk.fetches).toHaveLength(2);
  });
});

describe("classifyDelegationKeyError", () => {
  it.each([
    [{ name: "RestError", statusCode: 403 }, "forbidden", 403],
    [{ name: "RestError", statusCode: 401 }, "forbidden", 401],
    [{ name: "RestError", statusCode: 429 }, "throttled", 429],
    [{ name: "RestError", statusCode: 503 }, "throttled", 503],
    [{ name: "RestError", statusCode: 500 }, "backend", 500],
    [{ name: "AbortError" }, "timeout", null],
  ])("%o is %s", (shape, reason, status) => {
    expect(classifyDelegationKeyError(Object.assign(new Error("x"), shape))).toEqual({ reason, status });
  });

  it("an identity that could not get a token is identity", () => {
    const err = new Error("synthetic");
    err.name = "CredentialUnavailableError";
    expect(classifyDelegationKeyError(err)).toEqual({ reason: "identity", status: null });
  });

  it("only throttling, timeouts and server faults are retryable", () => {
    expect(new DelegationKeyUnavailableError("throttled", 429).retryable).toBe(true);
    expect(new DelegationKeyUnavailableError("timeout", null).retryable).toBe(true);
    expect(new DelegationKeyUnavailableError("backend", 500).retryable).toBe(true);
    expect(new DelegationKeyUnavailableError("forbidden", 403).retryable).toBe(false);
    expect(new DelegationKeyUnavailableError("identity", null).retryable).toBe(false);
  });
});
