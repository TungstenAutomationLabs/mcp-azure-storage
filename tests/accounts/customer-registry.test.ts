/**
 * The customer registry: each customer's own key opens its own account and
 * nothing else; an unknown key opens nothing; a customer removed or frozen is
 * dropped at once; a failed vault read refuses the customer (never another
 * account); secrets expire; no two keys may be equal; and no key, account key
 * or vault address reaches a log.
 */

const logCalls: unknown[][] = [];
vi.mock("../../src/utils/otel-logger.js", () => {
  const record = (...args: unknown[]) => { logCalls.push(args); };
  return { debug: vi.fn(record), info: vi.fn(record), warn: vi.fn(record), error: vi.fn(record) };
});

import { CustomerRegistry } from "../../src/accounts/customer-registry.js";
import { parseCustomerMap } from "../../src/accounts/customer-map.js";
import { VaultReadError } from "../../src/accounts/vault-secrets.js";
import { getStorageConfig } from "../../src/config.js";
import {
  A,
  B,
  ACCOUNT_KEY_SECRET,
  API_KEY_SECRET,
  SERVER_KEY,
  deferred,
  fakeReader,
  mapEntry,
  mapText,
  standardVaults,
  testSettings,
  type VaultContents,
} from "../helpers/customer-fixtures.js";

/** A registry over stand-in vaults with a clock the test moves. */
function setup(contents: VaultContents = standardVaults(), settings = testSettings()) {
  let now = 1_000_000;
  const reader = fakeReader(contents);
  const registry = new CustomerRegistry({
    settings,
    reader,
    baseConfig: getStorageConfig,
    serverKey: () => SERVER_KEY,
    now: () => now,
  });
  return {
    registry,
    reader,
    contents,
    advance: (ms: number) => { now += ms; },
  };
}

function map(entries: Record<string, unknown>[], serial = 1) {
  return parseCustomerMap(mapText(entries, serial), 50, "kdc");
}

/** Every string any log call carried, flattened. */
function loggedText(): string {
  return JSON.stringify(logCalls);
}

beforeEach(() => {
  logCalls.length = 0;
});

afterEach(() => {
  // No secret ever reaches a log, whatever the test did.
  const text = loggedText();
  for (const secret of [A.apiKey, B.apiKey, A.accountKey, B.accountKey, SERVER_KEY, A.vault, B.vault]) {
    expect(text).not.toContain(secret);
  }
});

describe("CustomerRegistry: a key opens its own customer's account", () => {
  it("opens each customer's own account, with its own name and key", async () => {
    const { registry } = setup();
    await registry.applyMap(map([mapEntry(A), mapEntry(B)]));

    const a = registry.match(A.apiKey)!;
    const b = registry.match(B.apiKey)!;
    expect(a.customerId).toBe(A.id);
    expect(a.config.accountName).toBe(A.account);
    expect(a.config.accountKey).toBe(A.accountKey);
    expect(b.customerId).toBe(B.id);
    expect(b.config.accountName).toBe(B.account);
    expect(b.config.accountKey).toBe(B.accountKey);
  });

  it("gives a customer's account no endpoint override and no managed identity", async () => {
    const { registry } = setup();
    await registry.applyMap(map([mapEntry(A)]));
    const a = registry.match(A.apiKey)!;
    expect(a.config.useManagedIdentity).toBe(false);
    expect(a.config.blobServiceUrl).toBeUndefined();
    expect(a.config.queueServiceUrl).toBeUndefined();
    expect(a.config.tableServiceUrl).toBeUndefined();
    expect(a.config.fileServiceUrl).toBeUndefined();
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.config)).toBe(true);
  });

  it("shares only the server's SAS settings with a customer's account", async () => {
    const { registry } = setup();
    await registry.applyMap(map([mapEntry(A)]));
    const base = getStorageConfig();
    const a = registry.match(A.apiKey)!.config;
    expect(a.sasMaxExpiryMinutes).toBe(base.sasMaxExpiryMinutes);
    expect(a.sasProtocol).toBe(base.sasProtocol);
    expect(a.accountName).not.toBe(base.accountName);
    expect(a.accountKey).not.toBe(base.accountKey);
  });

  it("opens nothing for an unknown key, the server's key, or a near miss", async () => {
    const { registry } = setup();
    await registry.applyMap(map([mapEntry(A), mapEntry(B)]));
    expect(registry.match("not-a-key-of-anyone-at-all-0000000000")).toBeNull();
    expect(registry.match(SERVER_KEY)).toBeNull();
    expect(registry.match(A.apiKey.slice(0, -1))).toBeNull();
    expect(registry.match(`${A.apiKey} `)).toBeNull();
    expect(registry.match(A.apiKey.toUpperCase())).toBeNull();
    expect(await registry.resolve("not-a-key-of-anyone-at-all-0000000000")).toBeNull();
  });

  it("reads both secrets from the customer's own vault alone", async () => {
    const { registry, reader } = setup();
    await registry.applyMap(map([mapEntry(A), mapEntry(B)]));
    const byVault = (v: string) => reader.calls.filter((c) => c.vault === v).map((c) => c.name).sort();
    expect(byVault(A.vault)).toEqual([API_KEY_SECRET, ACCOUNT_KEY_SECRET].sort());
    expect(byVault(B.vault)).toEqual([API_KEY_SECRET, ACCOUNT_KEY_SECRET].sort());
    expect(reader.calls).toHaveLength(4);
  });

  it("reads the key secret the map names", async () => {
    const contents = standardVaults();
    contents[A.vault]["other-key-name"] = A.apiKey;
    delete contents[A.vault][API_KEY_SECRET];
    const { registry } = setup(contents);
    await registry.applyMap(map([mapEntry(A, { secrets: { storageServerKey: "other-key-name" } })]));
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);
  });

  it("does not serve a frozen customer or one without storage", async () => {
    const { registry, reader } = setup();
    const noStorage = mapEntry(B);
    (noStorage.secrets as Record<string, unknown>).storageServerKey = undefined;
    await registry.applyMap(map([mapEntry(A, { state: "frozen" }), noStorage]));
    expect(registry.customerCount).toBe(0);
    expect(registry.match(A.apiKey)).toBeNull();
    expect(registry.match(B.apiKey)).toBeNull();
    // The frozen customer's key alone is read, to compare it; never its account key.
    expect(reader.calls).toEqual([{ vault: A.vault, name: API_KEY_SECRET }]);
  });
});

describe("CustomerRegistry: customers leaving the map", () => {
  it("drops a removed customer at once, keeping the others", async () => {
    const { registry, reader } = setup();
    await registry.applyMap(map([mapEntry(A), mapEntry(B)]));
    const pending = registry.applyMap(map([mapEntry(B)], 2));
    // Dropped before any read completes.
    expect(registry.match(A.apiKey)).toBeNull();
    expect(registry.match(B.apiKey)?.customerId).toBe(B.id);
    await pending;
    expect(reader.forgotten).toEqual([A.vault]);
    expect(loggedText()).toContain('"reason":"removed"');
  });

  it("drops a customer frozen in the map at once", async () => {
    const { registry } = setup();
    await registry.applyMap(map([mapEntry(A), mapEntry(B)]));
    void registry.applyMap(map([mapEntry(A, { state: "frozen" }), mapEntry(B)], 2));
    expect(registry.match(A.apiKey)).toBeNull();
    expect(registry.match(B.apiKey)?.customerId).toBe(B.id);
    expect(loggedText()).toContain('"reason":"frozen"');
  });

  it("serves a customer again once it is unfrozen and its secrets are read", async () => {
    const { registry } = setup();
    await registry.applyMap(map([mapEntry(A, { state: "frozen" })]));
    expect(registry.match(A.apiKey)).toBeNull();
    await registry.applyMap(map([mapEntry(A)], 2));
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);
  });

  it("drops what a read returns for a customer removed while its vault was being read", async () => {
    const { registry, reader } = setup();
    const gate = deferred();
    reader.gate = gate.promise;
    const loading = registry.applyMap(map([mapEntry(A)]));
    void registry.applyMap(map([mapEntry(B)], 2));
    gate.resolve();
    await loading;
    await registry.refreshDue();
    expect(registry.match(A.apiKey)).toBeNull();
    expect(registry.match(B.apiKey)?.customerId).toBe(B.id);
  });

  it("reads a customer's secrets again from its new vault when the map moves it", async () => {
    const contents = standardVaults();
    const moved = "https://kv-customer-a-2.vault.azure.net";
    const rotatedKey = `synthetic-customer-a-new-key-${"9".repeat(32)}`;
    contents[moved] = { [API_KEY_SECRET]: rotatedKey, [ACCOUNT_KEY_SECRET]: A.accountKey };
    const { registry, reader } = setup(contents);
    await registry.applyMap(map([mapEntry(A)]));
    await registry.applyMap(map([mapEntry({ id: A.id, vault: moved })], 2));
    expect(reader.forgotten).toContain(A.vault);
    expect(registry.match(A.apiKey)).toBeNull();
    expect(registry.match(rotatedKey)?.customerId).toBe(A.id);
  });
});

describe("CustomerRegistry: a failed vault read refuses the customer, never another account", () => {
  it.each([
    ["the key secret is missing", { [ACCOUNT_KEY_SECRET]: A.accountKey }, "secret_missing"],
    ["the vault refuses the identity", { [API_KEY_SECRET]: new VaultReadError("forbidden"), [ACCOUNT_KEY_SECRET]: A.accountKey }, "forbidden"],
    ["the account key read times out", { [API_KEY_SECRET]: A.apiKey, [ACCOUNT_KEY_SECRET]: new VaultReadError("timeout") }, "timeout"],
    ["an unexpected error", { [API_KEY_SECRET]: new Error(`boom ${A.vault} ${A.apiKey}`), [ACCOUNT_KEY_SECRET]: A.accountKey }, "vault_error"],
  ])("refuses the customer when %s", async (_label, aSecrets, reason) => {
    const contents = standardVaults();
    contents[A.vault] = aSecrets as Record<string, string | Error>;
    const { registry } = setup(contents);
    await registry.applyMap(map([mapEntry(A), mapEntry(B)]));
    expect(registry.match(A.apiKey)).toBeNull();
    expect(await registry.resolve(A.apiKey)).toBeNull();
    // The other customer is unaffected, and A's key opens nothing of B's.
    expect(registry.match(B.apiKey)?.customerId).toBe(B.id);
    expect(loggedText()).toContain(`"reason":"${reason}"`);
    expect(loggedText()).toContain(A.id);
  });

  it("refuses a key shorter than CUSTOMER_API_KEY_MIN_LENGTH", async () => {
    const contents = standardVaults();
    contents[A.vault][API_KEY_SECRET] = "short-key";
    const { registry } = setup(contents);
    await registry.applyMap(map([mapEntry(A)]));
    expect(registry.match("short-key")).toBeNull();
    expect(loggedText()).toContain('"reason":"weak_key"');
  });

  it("refuses an account key that is not base64", async () => {
    const contents = standardVaults();
    contents[A.vault][ACCOUNT_KEY_SECRET] = "not base64 at all!";
    const { registry } = setup(contents);
    await registry.applyMap(map([mapEntry(A)]));
    expect(registry.match(A.apiKey)).toBeNull();
    expect(loggedText()).toContain('"reason":"invalid_account_key"');
  });

  it("serves the customer once a later read succeeds", async () => {
    const contents = standardVaults();
    contents[A.vault][API_KEY_SECRET] = new VaultReadError("forbidden");
    const { registry } = setup(contents);
    await registry.applyMap(map([mapEntry(A)]));
    expect(registry.match(A.apiKey)).toBeNull();
    contents[A.vault][API_KEY_SECRET] = A.apiKey;
    await registry.refreshDue();
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);
  });

  it("logs a repeated failure once, not on every tick", async () => {
    const contents = standardVaults();
    contents[A.vault][API_KEY_SECRET] = new VaultReadError("forbidden");
    const { registry } = setup(contents);
    await registry.applyMap(map([mapEntry(A)]));
    await registry.refreshDue();
    await registry.refreshDue();
    const failures = logCalls.filter((c) => String(c[0]).startsWith("Customer secrets not read"));
    expect(failures).toHaveLength(1);
  });
});

describe("CustomerRegistry: secrets are cached with an expiry", () => {
  it("does not read again while secrets are fresh", async () => {
    const { registry, reader, advance } = setup();
    await registry.applyMap(map([mapEntry(A)]));
    advance(60_000);
    await registry.refreshDue();
    expect(reader.calls).toHaveLength(2);
  });

  it("reads again on the tick before the secrets expire, taking a rotated key", async () => {
    const { registry, reader, contents, advance } = setup();
    await registry.applyMap(map([mapEntry(A)]));
    const rotated = `synthetic-customer-a-rotated-${"7".repeat(32)}`;
    contents[A.vault][API_KEY_SECRET] = rotated;
    advance(300_000 - 30_000); // within one reload interval of expiry
    await registry.refreshDue();
    expect(reader.calls).toHaveLength(4);
    expect(registry.match(A.apiKey)).toBeNull();
    expect(registry.match(rotated)?.customerId).toBe(A.id);
  });

  it("never uses secrets past their expiry, even when the vault cannot be read", async () => {
    const { registry, contents, advance } = setup();
    await registry.applyMap(map([mapEntry(A)]));
    contents[A.vault][API_KEY_SECRET] = new VaultReadError("forbidden");
    advance(300_000 - 30_000);
    await registry.refreshDue();
    // The read failed, but what was read before is still within its expiry.
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);
    advance(30_000);
    expect(registry.match(A.apiKey)).toBeNull();
  });

  it("never lets a customer's key lapse between reads when reads take time", async () => {
    // A clock the reads move forward, as a slow vault would, and a tick every
    // reload interval. Mid-read, the key must still open its account.
    let now = 0;
    const settings = testSettings({ reloadIntervalMs: 30_000, secretCacheMs: 300_000, vaultTimeoutMs: 2_000 });
    const contents = standardVaults();
    const lapses: number[] = [];
    let registry: CustomerRegistry;
    const latencies = [100, 1_900, 50, 1_500, 1_999, 10, 1_000];
    let call = 0;
    const reader = {
      async read(vault: string, name: string) {
        now += latencies[call++ % latencies.length] / 2; // two secrets read together
        if (registry && call > 2 && !registry.match(A.apiKey)) lapses.push(now);
        return contents[vault][name] as string;
      },
      forget() {},
    };
    registry = new CustomerRegistry({ settings, reader, baseConfig: getStorageConfig, serverKey: () => SERVER_KEY, now: () => now });
    await registry.applyMap(map([mapEntry(A)]));
    for (let tick = 1; tick <= 60; tick++) {
      now = Math.max(now, tick * settings.reloadIntervalMs);
      expect(registry.match(A.apiKey)?.customerId, `at tick ${tick}`).toBe(A.id);
      await registry.refreshDue();
    }
    expect(lapses).toEqual([]);
  });

  it("expires secrets even if no tick runs", async () => {
    const { registry, advance } = setup();
    await registry.applyMap(map([mapEntry(A)]));
    advance(300_000);
    expect(registry.match(A.apiKey)).toBeNull();
  });
});

describe("CustomerRegistry: no two keys equal", () => {
  it("refuses both customers when they share a key; neither account is opened", async () => {
    const contents = standardVaults();
    contents[B.vault][API_KEY_SECRET] = A.apiKey;
    const { registry } = setup(contents);
    await registry.applyMap(map([mapEntry(A), mapEntry(B)]));
    expect(registry.match(A.apiKey)).toBeNull();
    expect(loggedText()).toContain('"reason":"duplicate_key"');
    expect(loggedText()).toContain(A.id);
    expect(loggedText()).toContain(B.id);
  });

  it("refuses a customer whose key is the server's own key", async () => {
    const contents = standardVaults();
    contents[A.vault][API_KEY_SECRET] = SERVER_KEY;
    const { registry } = setup(contents, testSettings({ apiKeyMinLength: 16 }));
    await registry.applyMap(map([mapEntry(A), mapEntry(B)]));
    // The server's key never opens customer A's account (the API key
    // middleware keeps opening the server's own account with it).
    expect(registry.match(SERVER_KEY)).toBeNull();
    expect(registry.match(B.apiKey)?.customerId).toBe(B.id);
    expect(loggedText()).toContain('"reason":"duplicate_key"');
    expect(loggedText()).toContain("rotate MCP_API_KEY");
  });

  it("keeps a shared key refused until every holder has a new key", async () => {
    const contents = standardVaults();
    contents[B.vault][API_KEY_SECRET] = A.apiKey;
    const { registry, advance } = setup(contents);
    await registry.applyMap(map([mapEntry(A), mapEntry(B)]));

    // B gets a new key: B is served; the shared key still opens nothing.
    contents[B.vault][API_KEY_SECRET] = B.apiKey;
    advance(300_000 - 30_000);
    await registry.refreshDue();
    expect(registry.match(B.apiKey)?.customerId).toBe(B.id);
    expect(registry.match(A.apiKey)).toBeNull();

    // A gets a new key too: A is served again.
    const fresh = `synthetic-customer-a-fresh-${"5".repeat(32)}`;
    contents[A.vault][API_KEY_SECRET] = fresh;
    advance(300_000 - 30_000);
    await registry.refreshDue();
    expect(registry.match(fresh)?.customerId).toBe(A.id);
  });

  it.each([
    ["frozen", (m: Record<string, unknown>) => ({ ...m, state: "frozen" })],
    ["removed", null],
  ])("a shared key does not open the other customer once one holder is %s", async (_label, change) => {
    const contents = standardVaults();
    contents[B.vault][API_KEY_SECRET] = A.apiKey;
    const { registry } = setup(contents);
    await registry.applyMap(map([mapEntry(A), mapEntry(B)]));
    expect(registry.match(A.apiKey)).toBeNull();

    const entries = change ? [change(mapEntry(A)), mapEntry(B)] : [mapEntry(B)];
    await registry.applyMap(map(entries, 2));
    await registry.refreshDue();
    // B's key is the shared one: it must open nothing, B's account included.
    expect(registry.match(A.apiKey)).toBeNull();
  });

  it("compares a frozen customer's key at start-up: a key it shares opens nothing", async () => {
    const contents = standardVaults();
    contents[B.vault][API_KEY_SECRET] = A.apiKey;
    const { registry } = setup(contents);
    await registry.applyMap(map([mapEntry(A, { state: "frozen" }), mapEntry(B)]));
    expect(registry.match(A.apiKey)).toBeNull();
    expect(loggedText()).toContain('"reason":"duplicate_key"');
  });
});

describe("CustomerRegistry: reads in flight", () => {
  it("resolve() waits for secrets being read, then opens the account", async () => {
    const { registry, reader } = setup();
    const gate = deferred();
    reader.gate = gate.promise;
    void registry.applyMap(map([mapEntry(A)]));
    expect(registry.match(A.apiKey)).toBeNull();
    const resolving = registry.resolve(A.apiKey);
    gate.resolve();
    expect((await resolving)?.customerId).toBe(A.id);
  });

  it("resolve() does not wait for a routine read of secrets already held", async () => {
    const { registry, reader, advance } = setup();
    await registry.applyMap(map([mapEntry(A)]));
    reader.gate = new Promise(() => { /* the refresh never settles */ });
    advance(300_000 - 30_000);
    void registry.refreshDue();
    const started = Date.now();
    expect(await registry.resolve("an-unknown-key-long-enough-00000000000")).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
    // The held secrets still open A's account meanwhile.
    expect((await registry.resolve(A.apiKey))?.customerId).toBe(A.id);
  });

  it("resolve() does not wait for a retry of a customer whose reads have failed", async () => {
    const contents = standardVaults();
    contents[A.vault][API_KEY_SECRET] = new VaultReadError("forbidden");
    const { registry, reader } = setup(contents);
    await registry.applyMap(map([mapEntry(A)]));
    reader.gate = new Promise(() => { /* the retry never settles */ });
    void registry.refreshDue();
    const started = Date.now();
    expect(await registry.resolve("an-unknown-key-long-enough-00000000000")).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("resolve() waits at most one vault timeout", async () => {
    const { registry, reader } = setup(standardVaults(), testSettings({ vaultTimeoutMs: 50 }));
    reader.gate = new Promise(() => { /* never settles */ });
    void registry.applyMap(map([mapEntry(A)]));
    const started = Date.now();
    expect(await registry.resolve(A.apiKey)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("reads customers whose secrets are held before customers whose reads fail", async () => {
    // Twelve vaults that fail slowly sit ahead of A in the map. When A comes
    // due, its read must start first, not after all of theirs.
    let now = 1_000_000;
    const contents: VaultContents = { [A.vault]: standardVaults()[A.vault] };
    const entries: Record<string, unknown>[] = [];
    const dead = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const id = `t_01${String.fromCharCode(99 + i).repeat(24)}`;
      const vault = `https://kv-dead-${i}.vault.azure.net`;
      dead.add(vault);
      entries.push(mapEntry({ id, vault }));
    }
    entries.push(mapEntry(A));
    const calls: string[] = [];
    const reader = {
      async read(vault: string, name: string) {
        calls.push(vault);
        if (dead.has(vault)) {
          await new Promise((r) => setTimeout(r, 5));
          throw new VaultReadError("timeout");
        }
        return contents[vault][name] as string;
      },
      forget() {},
    };
    const settings = testSettings({ vaultConcurrency: 4, reloadIntervalMs: 30_000, vaultTimeoutMs: 2_000 });
    const registry = new CustomerRegistry({ settings, reader, baseConfig: getStorageConfig, serverKey: () => SERVER_KEY, now: () => now });
    await registry.applyMap(map(entries));
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);

    now += settings.secretCacheMs - settings.reloadIntervalMs - 2 * settings.vaultTimeoutMs;
    calls.length = 0;
    const run = registry.refreshDue();
    expect(calls[0]).toBe(A.vault);
    await run;
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);
  });

  it("keeps CUSTOMER_VAULT_CONCURRENCY as one cap across overlapping runs", async () => {
    const contents: VaultContents = {};
    const entries: Record<string, unknown>[] = [];
    for (let i = 0; i < 6; i++) {
      const id = `t_02${String(i).repeat(24)}`;
      const vault = `https://kv-cap-${i}.vault.azure.net`;
      contents[vault] = { [API_KEY_SECRET]: `synthetic-cap-key-${i}-${"k".repeat(32)}`, [ACCOUNT_KEY_SECRET]: A.accountKey };
      entries.push(mapEntry({ id, vault }));
    }
    const inFlight = new Set<string>();
    let peak = 0;
    const reader = {
      async read(vault: string, name: string) {
        inFlight.add(vault);
        peak = Math.max(peak, inFlight.size);
        await new Promise((r) => setTimeout(r, 5));
        inFlight.delete(vault);
        return contents[vault][name] as string;
      },
      forget() {},
    };
    const registry = new CustomerRegistry({
      settings: testSettings({ vaultConcurrency: 2 }),
      reader,
      baseConfig: getStorageConfig,
      serverKey: () => SERVER_KEY,
    });
    // Two runs that overlap: the first map's customers, then three more.
    const first = registry.applyMap(map(entries.slice(0, 3)));
    const second = registry.applyMap(map(entries, 2));
    await Promise.all([first, second, registry.refreshDue()]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(registry.customerCount).toBe(6);
  });

  it("reads at most CUSTOMER_VAULT_CONCURRENCY customers at once", async () => {
    const contents: VaultContents = {};
    const entries: Record<string, unknown>[] = [];
    for (let i = 0; i < 6; i++) {
      const id = `t_01${String(i).repeat(24)}`;
      const vault = `https://kv-customer-${i}.vault.azure.net`;
      contents[vault] = { [API_KEY_SECRET]: `synthetic-key-${i}-${"k".repeat(32)}`, [ACCOUNT_KEY_SECRET]: A.accountKey };
      entries.push(mapEntry({ id, vault }));
    }
    let active = 0;
    let peak = 0;
    const reader = {
      async read(vault: string, name: string) {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return contents[vault][name] as string;
      },
      forget() {},
    };
    const registry = new CustomerRegistry({
      settings: testSettings({ vaultConcurrency: 2 }),
      reader,
      baseConfig: getStorageConfig,
      serverKey: () => SERVER_KEY,
    });
    await registry.applyMap(map(entries));
    // Two customers at once, each with its two secrets read together.
    expect(peak).toBeLessThanOrEqual(4);
    expect(registry.customerCount).toBe(6);
  });
});
