/**
 * Keeping the map current with no restart: a customer added is served and one
 * removed or frozen is dropped at the next read; a forged map, a map signed
 * with an unknown key, another set's map, a falling serial and a reused one
 * are refused while the map in force stays in force; refusals are logged once,
 * with codes and serials and never a customer's id, vault or account.
 */

const logCalls: unknown[][] = [];
vi.mock("../../src/utils/otel-logger.js", () => {
  const record = (level: string) => (...args: unknown[]) => { logCalls.push([level, ...args]); };
  return { debug: vi.fn(record("debug")), info: vi.fn(record("info")), warn: vi.fn(record("warn")), error: vi.fn(record("error")) };
});

import { SET_STORAGE_NAMES, setStorageFloor, setStorageMapSource } from "../../src/accounts/customer-map-blob.js";
import { CustomerMapPull, watchCustomerMap, type CustomerMapSource } from "../../src/accounts/customer-map-pull.js";
import { CustomerMapRefused, customerMapDigest, trustRulesFor } from "../../src/accounts/customer-map-trust.js";
import { CustomerRegistry } from "../../src/accounts/customer-registry.js";
import { getStorageConfig } from "../../src/config.js";
import {
  A,
  B,
  SERVER_KEY,
  fakeBlobs,
  fakeReader,
  mapEntry,
  mapText,
  standardVaults,
  testSettings,
} from "../helpers/customer-fixtures.js";
import { TEST_CELL, keysOf, makeSigner, signMap } from "../helpers/map-signing.js";

const signer = makeSigner();
const stranger = makeSigner();
const { container, map: MAP, signature: SIG, seenContainer } = SET_STORAGE_NAMES;

/** A set-storage pull over in-memory blobs, applying to a registry over stand-in vaults. */
function setup(options: { keep?: string | Error } = {}) {
  const settings = testSettings({ source: "set-storage", publicKeys: keysOf(signer), cellId: TEST_CELL });
  const blobs = fakeBlobs({ [container]: {}, [seenContainer]: {} });
  if (options.keep !== undefined) blobs.contents[seenContainer][`${TEST_CELL}.json`] = options.keep;
  const reader = fakeReader(standardVaults());
  const registry = new CustomerRegistry({ settings, reader, baseConfig: getStorageConfig, serverKey: () => SERVER_KEY });
  const pull = new CustomerMapPull({
    source: setStorageMapSource(blobs),
    rules: trustRulesFor(settings, getStorageConfig().accountName),
    serials: "rise",
    floor: setStorageFloor(blobs, TEST_CELL),
    apply: (m) => registry.applyMap(m),
  });
  /** Put a map (and by default its good signature) in the set's storage. */
  const publish = (text: string, signature: string | null = signMap(text, signer)) => {
    blobs.contents[container][MAP] = text;
    if (signature === null) delete blobs.contents[container][SIG];
    else blobs.contents[container][SIG] = signature;
  };
  /** One read, waiting for the vault reads it started. */
  const reread = async () => {
    const result = await pull.check();
    await result.applying;
    return result.outcome;
  };
  return { settings, blobs, reader, registry, pull, publish, reread };
}

/** The log lines at `level` whose message starts with `prefix`. */
function logged(level: string, prefix: string): unknown[][] {
  return logCalls.filter((c) => c[0] === level && String(c[1]).startsWith(prefix));
}

/** Nothing naming a customer, its vault or its account reached the log. */
function expectNoCustomerInLog(): void {
  const all = JSON.stringify(logCalls.filter((c) => !String(c[1]).startsWith("Customer secrets") && !String(c[1]).startsWith("Customer dropped")));
  for (const value of [A.id, B.id, A.vault, B.vault, A.account, B.account, A.apiKey, B.apiKey]) {
    expect(all).not.toContain(value);
  }
}

beforeEach(() => {
  logCalls.length = 0;
});

describe("a customer added, removed or frozen with no restart", () => {
  it("serves a customer added to the map at the next read", async () => {
    const s = setup();
    s.publish(mapText([mapEntry(A)], 1));
    expect(await s.reread()).toBe("applied");
    expect(s.registry.match(A.apiKey)?.config.accountName).toBe(A.account);
    expect(s.registry.match(B.apiKey)).toBeNull();

    s.publish(mapText([mapEntry(A), mapEntry(B)], 2));
    expect(await s.reread()).toBe("applied");
    expect(s.registry.match(B.apiKey)?.config.accountName).toBe(B.account);
    expect(s.registry.match(A.apiKey)?.config.accountName).toBe(A.account);
  });

  it("drops a customer removed from the map at the next read: its key opens nothing and its vault client is forgotten", async () => {
    const s = setup();
    s.publish(mapText([mapEntry(A), mapEntry(B)], 1));
    await s.reread();
    expect(s.registry.match(A.apiKey)).not.toBeNull();

    s.publish(mapText([mapEntry(B)], 2));
    expect(await s.reread()).toBe("applied");
    expect(s.registry.match(A.apiKey)).toBeNull();
    expect(s.reader.forgotten).toContain(A.vault);
    expect(s.registry.match(B.apiKey)?.config.accountName).toBe(B.account);
  });

  it("drops a customer frozen in the map at the next read", async () => {
    const s = setup();
    s.publish(mapText([mapEntry(A), mapEntry(B)], 1));
    await s.reread();

    s.publish(mapText([mapEntry(A, { state: "frozen" }), mapEntry(B)], 2));
    expect(await s.reread()).toBe("applied");
    expect(s.registry.match(A.apiKey)).toBeNull();
    expect(s.registry.customerCount).toBe(1);
    expect(JSON.stringify(logCalls)).toContain('"reason":"frozen"');
  });

  it("leaves an unchanged map alone, also when it is signed again", async () => {
    const s = setup();
    const text = mapText([mapEntry(A)], 1);
    s.publish(text);
    await s.reread();
    const apply = vi.spyOn(s.registry, "applyMap");
    s.publish(text, signMap(text, signer, { issuedAt: 1_900_000_000 }));
    expect(await s.reread()).toBe("unchanged");
    expect(apply).not.toHaveBeenCalled();
  });

  it("logs the map taken with its serial, source and key, and no customer", async () => {
    const s = setup();
    s.publish(mapText([mapEntry(A), mapEntry(B)], 5));
    await s.reread();
    const taken = logged("info", "Customer map taken");
    expect(taken).toHaveLength(1);
    expect(taken[0][2]).toMatchObject({ serial: 5, source: "set-storage", signed: true, kid: signer.kid });
    expectNoCustomerInLog();
  });
});

describe("refused maps: the map in force stays in force", () => {
  async function withMapInForce() {
    const s = setup();
    s.publish(mapText([mapEntry(A)], 5));
    await s.reread();
    expect(s.registry.match(A.apiKey)).not.toBeNull();
    logCalls.length = 0;
    return s;
  }

  it("refuses a forged map (text changed after signing): a warning first, an error once it is still there", async () => {
    const s = await withMapInForce();
    const good = mapText([mapEntry(A), mapEntry(B)], 6);
    s.publish(good.replace(A.vault, "https://kv-attacker.vault.azure.net"), signMap(good, signer));
    expect(await s.reread()).toBe("refused");
    expect(s.registry.match(A.apiKey)?.config.accountName).toBe(A.account);
    expect(s.registry.match(B.apiKey)).toBeNull();
    expect(logged("warn", "Customer map not reloaded")[0][2]).toMatchObject({ reason: "bad_signature", serial: 5 });
    expect(logged("error", "Customer map not reloaded")).toHaveLength(0);
    expect(await s.reread()).toBe("refused");
    expect(logged("error", "Customer map not reloaded")[0][2]).toMatchObject({ reason: "bad_signature", serial: 5 });
    expect(await s.reread()).toBe("refused");
    expect(logged("error", "Customer map not reloaded")).toHaveLength(1);
    expect(logged("warn", "Customer map not reloaded")).toHaveLength(1);
    expectNoCustomerInLog();
  });

  it("reads the map and its signature once more at once when they do not verify, taking a pair written meanwhile", async () => {
    const s = await withMapInForce();
    const next = mapText([mapEntry(A), mapEntry(B)], 6);
    const stale = signMap(mapText([mapEntry(A)], 5), signer);
    s.publish(next, stale);
    // The signature arrives between the first read and the second.
    const read = s.blobs.read.bind(s.blobs);
    let reads = 0;
    s.blobs.read = async (container: string, blob: string) => {
      const text = await read(container, blob);
      if (blob === SIG && ++reads === 1) s.blobs.contents[container][SIG] = signMap(next, signer);
      return text;
    };
    expect(await s.reread()).toBe("applied");
    expect(s.registry.match(B.apiKey)).not.toBeNull();
    expect(logged("warn", "Customer map not reloaded")).toHaveLength(0);
    expect(logged("error", "Customer map not reloaded")).toHaveLength(0);
  });

  it("refuses a map signed with an unknown key", async () => {
    const s = await withMapInForce();
    const text = mapText([mapEntry(B)], 6);
    s.publish(text, signMap(text, stranger));
    expect(await s.reread()).toBe("refused");
    expect(s.registry.match(A.apiKey)).not.toBeNull();
    expect(logged("error", "Customer map not reloaded")[0][2]).toMatchObject({ reason: "unknown_key" });
  });

  it("refuses another set's map, signed by a trusted key", async () => {
    const s = await withMapInForce();
    const text = mapText([mapEntry(B)], 6);
    s.publish(text, signMap(text, signer, { cell: "c_another_set" }));
    expect(await s.reread()).toBe("refused");
    expect(s.registry.match(A.apiKey)).not.toBeNull();
    expect(s.registry.match(B.apiKey)).toBeNull();
    expect(logged("error", "Customer map not reloaded")[0][2]).toMatchObject({ reason: "wrong_cell" });
  });

  it("refuses an unsigned map: a warning first (it may be a map whose signature is not written yet), an error once it stays", async () => {
    const s = await withMapInForce();
    s.publish(mapText([mapEntry(B)], 6), null);
    expect(await s.reread()).toBe("refused");
    expect(logged("warn", "Customer map not reloaded")[0][2]).toMatchObject({ reason: "unsigned", serial: 5 });
    expect(logged("error", "Customer map not reloaded")).toHaveLength(0);
    expect(await s.reread()).toBe("refused");
    expect(logged("error", "Customer map not reloaded")[0][2]).toMatchObject({ reason: "unsigned" });
    expect(await s.reread()).toBe("refused");
    expect(logged("error", "Customer map not reloaded")).toHaveLength(1);
    expect(s.registry.match(B.apiKey)).toBeNull();
  });

  it("reads once more at once when the signature is not there yet, taking the pair once it is written", async () => {
    const s = await withMapInForce();
    const next = mapText([mapEntry(A), mapEntry(B)], 6);
    s.publish(next, null);
    // The signature is written between the first read and the second.
    const read = s.blobs.read.bind(s.blobs);
    let reads = 0;
    s.blobs.read = async (container: string, blob: string) => {
      const text = await read(container, blob);
      if (blob === SIG && ++reads === 1) s.blobs.contents[container][SIG] = signMap(next, signer);
      return text;
    };
    expect(await s.reread()).toBe("applied");
    expect(s.registry.match(B.apiKey)).not.toBeNull();
    expect(logged("warn", "Customer map not reloaded")).toHaveLength(0);
    expect(logged("error", "Customer map not reloaded")).toHaveLength(0);
  });

  it("logs an error at the second bad signature in a row even when the pair changes before every read", async () => {
    const s = await withMapInForce();
    const forge = (serial: number) => {
      const text = mapText([mapEntry(A), mapEntry(B)], serial);
      s.publish(text, signMap(mapText([mapEntry(A)], serial), signer));
    };
    forge(6);
    expect(await s.reread()).toBe("refused");
    expect(logged("warn", "Customer map not reloaded")).toHaveLength(1);
    expect(logged("error", "Customer map not reloaded")).toHaveLength(0);
    forge(7);
    expect(await s.reread()).toBe("refused");
    expect(logged("error", "Customer map not reloaded")).toHaveLength(1);
    forge(8);
    expect(await s.reread()).toBe("refused");
    expect(logged("error", "Customer map not reloaded")).toHaveLength(2);
    expect(logged("warn", "Customer map not reloaded")).toHaveLength(1);
    expect(s.registry.match(B.apiKey)).toBeNull();
  });

  it("starts counting again after a check that is not a bad signature", async () => {
    const s = await withMapInForce();
    const text = mapText([mapEntry(B)], 6);
    s.publish(text, signMap(mapText([mapEntry(A)], 6), signer));
    await s.reread();
    s.publish(mapText([mapEntry(A)], 5));
    expect(await s.reread()).toBe("unchanged");
    s.publish(text, signMap(mapText([mapEntry(A)], 6), signer));
    await s.reread();
    expect(logged("error", "Customer map not reloaded")).toHaveLength(0);
    expect(logged("warn", "Customer map not reloaded")).toHaveLength(2);
  });

  it("refuses a well signed map whose serial fell, naming the serials", async () => {
    const s = await withMapInForce();
    s.publish(mapText([mapEntry(B)], 4));
    expect(await s.reread()).toBe("refused");
    expect(s.registry.match(A.apiKey)).not.toBeNull();
    expect(s.registry.match(B.apiKey)).toBeNull();
    const line = logged("error", "Customer map not reloaded")[0][2] as Record<string, unknown>;
    expect(line).toMatchObject({ reason: "serial_fell", serial: 5 });
    expect(String(line.problem)).toContain("(5)");
  });

  it("refuses the same serial with other text, and takes it again with the same text", async () => {
    const s = await withMapInForce();
    s.publish(mapText([mapEntry(A), mapEntry(B)], 5));
    expect(await s.reread()).toBe("refused");
    expect(logged("error", "Customer map not reloaded")[0][2]).toMatchObject({ reason: "serial_reused" });
    s.publish(mapText([mapEntry(A)], 5));
    expect(await s.reread()).toBe("unchanged");
  });

  it("keeps the map in force when the set's storage cannot be read or holds no map", async () => {
    const s = await withMapInForce();
    s.blobs.contents[container][MAP] = new Error("network down: https://example.invalid/kd-customer-map");
    expect(await s.reread()).toBe("refused");
    delete s.blobs.contents[container][MAP];
    expect(await s.reread()).toBe("refused");
    expect(s.registry.match(A.apiKey)).not.toBeNull();
    const lines = logged("warn", "Customer map not reloaded");
    expect(lines.map((l) => (l[2] as Record<string, unknown>).reason)).toEqual(["unreadable", "unreadable"]);
    expect(JSON.stringify(logCalls)).not.toContain("example.invalid");
  });

  it("logs a refused text once, however often it is read, and again once it changes", async () => {
    const s = await withMapInForce();
    const text = mapText([mapEntry(B)], 6);
    s.publish(text, signMap(text, stranger));
    await s.reread();
    await s.reread();
    await s.reread();
    expect(logged("error", "Customer map not reloaded")).toHaveLength(1);
    const other = mapText([mapEntry(B)], 7);
    s.publish(other, signMap(other, stranger));
    await s.reread();
    expect(logged("error", "Customer map not reloaded")).toHaveLength(2);
  });

  it("checks a map that was refused for a signature mismatch again once its signature arrives, with no error logged", async () => {
    const s = await withMapInForce();
    const next = mapText([mapEntry(A), mapEntry(B)], 6);
    // The map is written before its signature is: read in between, the pair does not verify.
    s.publish(next, signMap(mapText([mapEntry(A)], 5), signer));
    expect(await s.reread()).toBe("refused");
    s.publish(next);
    expect(await s.reread()).toBe("applied");
    expect(s.registry.match(B.apiKey)).not.toBeNull();
    expect(logged("error", "Customer map not reloaded")).toHaveLength(0);
  });
});

describe("the set's own record of the highest serial taken", () => {
  const keep = (serial: number, text: string) =>
    JSON.stringify({ serial, digest: customerMapDigest(text), kid: signer.kid });

  it("refuses a map below the set's kept serial, even as the first map after a restart", async () => {
    const s = setup({ keep: keep(9, mapText([mapEntry(A)], 9)) });
    s.publish(mapText([mapEntry(A), mapEntry(B)], 8));
    expect(await s.reread()).toBe("refused");
    expect(s.pull.current).toBeNull();
    expect(s.registry.match(A.apiKey)).toBeNull();
    expect(logged("error", "Customer map not taken")[0][2]).toMatchObject({ reason: "serial_fell" });
  });

  it("refuses the kept serial with other text, and takes it with the same text", async () => {
    const text = mapText([mapEntry(A)], 9);
    const s = setup({ keep: keep(9, text) });
    s.publish(mapText([mapEntry(B)], 9));
    expect(await s.reread()).toBe("refused");
    s.publish(text);
    expect(await s.reread()).toBe("applied");
    expect(s.registry.match(A.apiKey)).not.toBeNull();
  });

  it("is read again before a changed map is taken: a serial another process took since is respected", async () => {
    const s = setup();
    s.publish(mapText([mapEntry(A)], 5));
    await s.reread();
    s.blobs.contents[seenContainer][`${TEST_CELL}.json`] = keep(7, mapText([mapEntry(B)], 7));
    s.publish(mapText([mapEntry(A), mapEntry(B)], 6));
    expect(await s.reread()).toBe("refused");
    s.publish(mapText([mapEntry(B)], 7));
    expect(await s.reread()).toBe("applied");
  });

  it("refuses a map when the record cannot be read, or is not one the host application writes", async () => {
    for (const record of [new Error("unreachable"), "{\"serial\":\"nine\"}", "not json"]) {
      logCalls.length = 0;
      const s = setup({ keep: record });
      s.publish(mapText([mapEntry(A)], 1));
      expect(await s.reread()).toBe("refused");
      expect(logged("warn", "Customer map not taken")[0][2]).toMatchObject({ reason: "unreadable" });
    }
  });

  it("lets this process's own highest win a tie: a record naming another text of that serial lets nothing in", async () => {
    const s = setup();
    const own = mapText([mapEntry(A)], 8);
    s.publish(own);
    await s.reread();
    const other = mapText([mapEntry(A), mapEntry(B)], 8);
    s.blobs.contents[seenContainer][`${TEST_CELL}.json`] = keep(8, other);
    s.publish(other);
    expect(await s.reread()).toBe("refused");
    expect(s.registry.match(B.apiKey)).toBeNull();
    expect(logged("error", "Customer map not reloaded")[0][2]).toMatchObject({ reason: "serial_reused" });
  });

  it("warns when the first map is taken with no record kept, and not when there is one", async () => {
    const without = setup();
    without.publish(mapText([mapEntry(A)], 1));
    await without.reread();
    const lines = logged("warn", "Customer map taken with no record");
    expect(lines).toHaveLength(1);
    expect(lines[0][2]).toMatchObject({ serial: 1, source: "set-storage" });
    without.publish(mapText([mapEntry(A), mapEntry(B)], 2));
    await without.reread();
    expect(logged("warn", "Customer map taken with no record")).toHaveLength(1);

    logCalls.length = 0;
    const withRecord = setup({ keep: keep(1, mapText([mapEntry(A)], 1)) });
    withRecord.publish(mapText([mapEntry(A)], 2));
    await withRecord.reread();
    expect(logged("warn", "Customer map taken with no record")).toHaveLength(0);
  });

  it("is only read, never written", async () => {
    const s = setup();
    s.publish(mapText([mapEntry(A)], 1));
    await s.reread();
    expect(s.blobs.contents[seenContainer]).toEqual({});
  });
});

describe("no map in force yet", () => {
  it("serves no customer until a good map is read, then serves it", async () => {
    const s = setup();
    expect(await s.reread()).toBe("refused");
    expect(logged("warn", "Customer map not taken")[0][2]).toMatchObject({ reason: "unreadable", source: "set-storage" });
    expect(s.registry.match(A.apiKey)).toBeNull();

    const text = mapText([mapEntry(A)], 1);
    s.publish(text, signMap(text, stranger));
    expect(await s.reread()).toBe("refused");
    expect(s.registry.match(A.apiKey)).toBeNull();

    s.publish(text);
    expect(await s.reread()).toBe("applied");
    expect(s.registry.match(A.apiKey)?.config.accountName).toBe(A.account);
  });

  it("first() throws the refusal and applies nothing", async () => {
    const s = setup();
    const text = mapText([mapEntry(A)], 1);
    s.publish(text, signMap(text, stranger));
    const apply = vi.spyOn(s.registry, "applyMap");
    await expect(s.pull.first()).rejects.toBeInstanceOf(CustomerMapRefused);
    expect(apply).not.toHaveBeenCalled();
  });
});

describe("one read at a time", () => {
  it("gives a call made while a read runs that read's result", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let reads = 0;
    const text = mapText([mapEntry(A)], 1);
    const source: CustomerMapSource = {
      kind: "set-storage",
      read: async () => {
        reads++;
        await gate;
        return { map: text, signature: signMap(text, signer) };
      },
    };
    const settings = testSettings({ source: "set-storage", publicKeys: keysOf(signer), cellId: TEST_CELL });
    const pull = new CustomerMapPull({
      source,
      rules: trustRulesFor(settings, "devstoreaccount1"),
      serials: "rise",
      floor: null,
      apply: async () => undefined,
    });
    const first = pull.check();
    const second = pull.check();
    release();
    expect((await first).outcome).toBe("applied");
    expect((await second).outcome).toBe("applied");
    expect(reads).toBe(1);
  });
});

describe("watchCustomerMap with the set-storage source", () => {
  it("reads the map every CUSTOMER_MAP_REREAD_SECONDS and due secrets every CUSTOMER_MAP_RELOAD_SECONDS", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const s = setup();
      const settings = { ...s.settings, rereadIntervalMs: 5000, reloadIntervalMs: 1000 };
      const check = vi.spyOn(s.pull, "check");
      const refresh = vi.spyOn(s.registry, "refreshDue");
      const watcher = watchCustomerMap(settings, s.registry, s.pull);
      vi.advanceTimersByTime(1000);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(check).not.toHaveBeenCalled();
      vi.advanceTimersByTime(4000);
      expect(check).toHaveBeenCalledTimes(1);
      watcher.stop();
      vi.advanceTimersByTime(10_000);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
