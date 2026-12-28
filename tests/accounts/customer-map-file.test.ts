/**
 * Reading the customer map file, and reloading it when it changes: a changed
 * map is applied (a customer removed or frozen drops out); a map that fails
 * its check, or a file that cannot be read, leaves the last good map in force
 * and is logged once, without the file's location or content. With public
 * keys set, the file's signature beside it (`<file>.jws`) is required and
 * checked, and its serial must rise; without them the signature file is not
 * read, as in v1.6.0.
 */

const logCalls: unknown[][] = [];
vi.mock("../../src/utils/otel-logger.js", () => {
  const record = (...args: unknown[]) => { logCalls.push(args); };
  return { debug: vi.fn(record), info: vi.fn(record), warn: vi.fn(record), error: vi.fn(record) };
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileMapSource, readCustomerMapFile } from "../../src/accounts/customer-map-file.js";
import { CustomerMapError } from "../../src/accounts/customer-map.js";
import { CustomerMapPull, watchCustomerMap, type CustomerMapWatcher } from "../../src/accounts/customer-map-pull.js";
import { CustomerMapRefused, trustRulesFor } from "../../src/accounts/customer-map-trust.js";
import type { CustomerSettings } from "../../src/accounts/customer-settings.js";
import { CustomerRegistry } from "../../src/accounts/customer-registry.js";
import { getStorageConfig } from "../../src/config.js";
import {
  A,
  B,
  SERVER_KEY,
  deferred,
  fakeReader,
  mapEntry,
  mapText,
  standardVaults,
  testSettings,
} from "../helpers/customer-fixtures.js";
import { TEST_CELL, keysOf, makeSigner, signMap } from "../helpers/map-signing.js";

const MARK = "synthmapdir4K9";
let dir: string;
let file: string;
let watcher: CustomerMapWatcher | null = null;

beforeEach(() => {
  logCalls.length = 0;
  dir = mkdtempSync(join(tmpdir(), `${MARK}-`));
  file = join(dir, "map.json");
});

afterEach(() => {
  watcher?.stop();
  watcher = null;
  rmSync(dir, { recursive: true, force: true });
  // The file's location never reaches a log.
  expect(JSON.stringify(logCalls)).not.toContain(MARK);
});

function registryFor() {
  return new CustomerRegistry({
    settings: testSettings({ mapFile: file }),
    reader: fakeReader(standardVaults()),
    baseConfig: getStorageConfig,
    serverKey: () => SERVER_KEY,
  });
}

/** A pull of the map file, as startCustomerMode makes it, applying to `registry`. */
function filePull(registry: CustomerRegistry, settings: CustomerSettings = testSettings({ mapFile: file })) {
  return new CustomerMapPull({
    source: fileMapSource(settings, settings.publicKeys !== null),
    rules: trustRulesFor(settings, getStorageConfig().accountName),
    serials: settings.publicKeys !== null ? "rise" : "warn",
    floor: null,
    apply: (map) => registry.applyMap(map),
  });
}

/** Take the map at start-up, wait for its vault reads, and start the reload loop. */
async function start(registry: CustomerRegistry, settings: CustomerSettings = testSettings({ mapFile: file })) {
  const pull = filePull(registry, settings);
  await (await pull.first()).applying;
  watcher = watchCustomerMap(settings, registry, pull);
  return { pull, watcher };
}

describe("reading the map file", () => {
  it("reads and checks the map at start-up", async () => {
    writeFileSync(file, mapText([mapEntry(A)]));
    const pull = filePull(registryFor());
    await pull.first();
    expect(pull.current?.map.customers.map((c) => c.id)).toEqual([A.id]);
    expect(pull.current?.kid).toBeNull();
  });

  it("refuses a missing file without naming it", async () => {
    const missing = join(dir, "missing.json");
    const err = await readCustomerMapFile(missing, 1024).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CustomerMapError);
    expect((err as Error).message).not.toContain(MARK);
    expect((err as Error).message).toContain("CUSTOMER_MAP_FILE cannot be read");
  });

  it("refuses a directory", async () => {
    const sub = join(dir, "a-directory");
    mkdirSync(sub);
    await expect(readCustomerMapFile(sub, 1024)).rejects.toThrow(/not a regular file/);
  });

  it.skipIf(process.platform === "win32")("refuses a FIFO without opening it (which would block)", async () => {
    const fifo = join(dir, "a-fifo");
    execFileSync("mkfifo", [fifo]);
    await expect(readCustomerMapFile(fifo, 1024)).rejects.toThrow(/not a regular file/);
  });

  it("refuses a file larger than CUSTOMER_MAP_MAX_BYTES", async () => {
    writeFileSync(file, "x".repeat(2048));
    await expect(readCustomerMapFile(file, 1024)).rejects.toThrow(/CUSTOMER_MAP_MAX_BYTES/);
  });

  it("reads a file larger than one read chunk, up to the limit", async () => {
    const big = mapText([mapEntry(A)]).padEnd(200_000, " ");
    writeFileSync(file, big);
    expect(await readCustomerMapFile(file, 300_000)).toBe(big);
    await expect(readCustomerMapFile(file, 150_000)).rejects.toThrow(/CUSTOMER_MAP_MAX_BYTES/);
  });

  it("refuses a map that fails its check at start-up", async () => {
    writeFileSync(file, "{}");
    await expect(filePull(registryFor()).first()).rejects.toThrow(CustomerMapError);
  });

  it("refuses a missing file at start-up as unreadable, without naming it", async () => {
    const err = await filePull(registryFor()).first().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CustomerMapRefused);
    expect((err as CustomerMapRefused).code).toBe("unreadable");
    expect((err as Error).message).toContain("CUSTOMER_MAP_FILE cannot be read");
    expect((err as Error).message).not.toContain(MARK);
  });
});

describe("reloading the map", () => {
  it("applies a changed map: a removed customer's key opens nothing", async () => {
    writeFileSync(file, mapText([mapEntry(A), mapEntry(B)]));
    const registry = registryFor();
    await start(registry);
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);

    writeFileSync(file, mapText([mapEntry(B)], 2));
    await watcher.check();
    expect(registry.match(A.apiKey)).toBeNull();
    expect(registry.match(B.apiKey)?.customerId).toBe(B.id);
    expect(JSON.stringify(logCalls)).toContain("Customer map changed");
  });

  it("applies a changed map: a frozen customer's key opens nothing", async () => {
    writeFileSync(file, mapText([mapEntry(A)]));
    const registry = registryFor();
    await start(registry);

    writeFileSync(file, mapText([mapEntry(A, { state: "frozen" })], 2));
    await watcher.check();
    expect(registry.match(A.apiKey)).toBeNull();
  });

  it("applies a new customer added to the map", async () => {
    writeFileSync(file, mapText([mapEntry(A)]));
    const registry = registryFor();
    await start(registry);
    expect(registry.match(B.apiKey)).toBeNull();

    writeFileSync(file, mapText([mapEntry(A), mapEntry(B)], 2));
    await watcher.check();
    expect(registry.match(B.apiKey)?.customerId).toBe(B.id);
  });

  it("leaves an unchanged map alone", async () => {
    writeFileSync(file, mapText([mapEntry(A)]));
    const registry = registryFor();
    const apply = vi.spyOn(registry, "applyMap");
    await start(registry);
    await watcher.check();
    await watcher.check();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("keeps the last good map when the new one fails its check, and logs it once", async () => {
    writeFileSync(file, mapText([mapEntry(A)]));
    const registry = registryFor();
    await start(registry);

    writeFileSync(file, JSON.stringify({ version: 1, serial: 2, customers: [mapEntry(A, { state: "secret-state-value" })] }));
    await watcher.check();
    await watcher.check();
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);
    const refusals = logCalls.filter((c) => String(c[0]).startsWith("Customer map not reloaded"));
    expect(refusals).toHaveLength(1);
    expect(JSON.stringify(refusals)).toContain("customers.0.state");
    expect(JSON.stringify(logCalls)).not.toContain("secret-state-value");
  });

  it("keeps the last good map when the file disappears, and applies it again when it returns", async () => {
    writeFileSync(file, mapText([mapEntry(A)]));
    const registry = registryFor();
    await start(registry);

    rmSync(file);
    await watcher.check();
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);

    writeFileSync(file, mapText([mapEntry(B)], 3));
    await watcher.check();
    expect(registry.match(A.apiKey)).toBeNull();
    expect(registry.match(B.apiKey)?.customerId).toBe(B.id);
  });

  it("reloads on its own every CUSTOMER_MAP_RELOAD_SECONDS", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      writeFileSync(file, mapText([mapEntry(A)]));
      const registry = registryFor();
      const settings = testSettings({ mapFile: file, reloadIntervalMs: 1000 });
      const check = vi.spyOn(registry, "refreshDue");
      await start(registry, settings);
      check.mockClear();
      vi.advanceTimersByTime(1000);
      await vi.waitFor(() => expect(check).toHaveBeenCalled());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reloading the map: serials and slow vaults", () => {
  it("applies a map whose serial went down, with a warning", async () => {
    writeFileSync(file, mapText([mapEntry(A), mapEntry(B)], 5));
    const registry = registryFor();
    await start(registry);

    writeFileSync(file, mapText([mapEntry(B)], 3));
    await watcher.check();
    expect(registry.match(A.apiKey)).toBeNull();
    expect(JSON.stringify(logCalls)).toContain("Customer map serial went down");
    expect(JSON.stringify(logCalls)).toContain('"previousSerial":5');
  });

  it("does not let one vault that never answers hold back the next tick", async () => {
    let now = 1_000_000;
    const contents = standardVaults();
    const reader = fakeReader(contents);
    const hang = deferred();
    const read = reader.read.bind(reader);
    // Customer B's vault never answers; customer A's answers at once.
    reader.read = async (vault, name, signal) => {
      if (vault === B.vault) await hang.promise;
      return read(vault, name, signal);
    };
    const settings = testSettings({ mapFile: file });
    const registry = new CustomerRegistry({
      settings,
      reader,
      baseConfig: getStorageConfig,
      serverKey: () => SERVER_KEY,
      now: () => now,
    });
    writeFileSync(file, mapText([mapEntry(A), mapEntry(B)]));
    const pull = filePull(registry, settings);
    void (await pull.first()).applying;
    watcher = watchCustomerMap(settings, registry, pull);
    await vi.waitFor(() => expect(registry.match(A.apiKey)?.customerId).toBe(A.id));

    // A's secrets come due; B's first read is still hanging.
    now += settings.secretCacheMs - settings.reloadIntervalMs;
    const before = reader.calls.filter((c) => c.vault === A.vault).length;
    void watcher.check();
    await vi.waitFor(() => expect(reader.calls.filter((c) => c.vault === A.vault).length).toBeGreaterThan(before));
    hang.resolve();
  });
});

describe("a signed map file (CUSTOMER_MAP_PUBLIC_KEYS set)", () => {
  const signer = makeSigner();
  const stranger = makeSigner();
  const signedSettings = () => testSettings({ mapFile: file, publicKeys: keysOf(signer), cellId: TEST_CELL });
  const write = (text: string, signature: string | null = signMap(text, signer)) => {
    writeFileSync(file, text);
    if (signature === null) rmSync(`${file}.jws`, { force: true });
    else writeFileSync(`${file}.jws`, signature);
  };

  it("takes the map when its signature beside it verifies", async () => {
    write(mapText([mapEntry(A)], 2));
    const registry = registryFor();
    const { pull } = await start(registry, signedSettings());
    expect(pull.current?.kid).toBe(signer.kid);
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);
  });

  it("refuses at start-up a map with no signature beside it, or one by an unknown key", async () => {
    write(mapText([mapEntry(A)], 2), null);
    const unsigned = await filePull(registryFor(), signedSettings()).first().catch((e: unknown) => e);
    expect((unsigned as CustomerMapRefused).code).toBe("unsigned");
    write(mapText([mapEntry(A)], 2), signMap(mapText([mapEntry(A)], 2), stranger));
    const unknown = await filePull(registryFor(), signedSettings()).first().catch((e: unknown) => e);
    expect((unknown as CustomerMapRefused).code).toBe("unknown_key");
  });

  it("refuses at reload a forged map and a falling serial, keeping the last good map", async () => {
    write(mapText([mapEntry(A)], 5));
    const registry = registryFor();
    await start(registry, signedSettings());

    write(mapText([mapEntry(B)], 6), signMap(mapText([mapEntry(A)], 6), signer));
    await watcher!.check();
    write(mapText([mapEntry(B)], 4));
    await watcher!.check();
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);
    expect(registry.match(B.apiKey)).toBeNull();
    const reasons = logCalls
      .filter((c) => String(c[0]).startsWith("Customer map not reloaded"))
      .map((c) => (c[1] as Record<string, unknown>).reason);
    expect(reasons).toEqual(["bad_signature", "serial_fell"]);

    write(mapText([mapEntry(B)], 7));
    await watcher!.check();
    expect(registry.match(B.apiKey)?.customerId).toBe(B.id);
    expect(registry.match(A.apiKey)).toBeNull();
  });

  it("refuses a signature file larger than CUSTOMER_MAP_MAX_BYTES", async () => {
    write(mapText([mapEntry(A)], 2), "x".repeat(4096));
    const err = await filePull(registryFor(), { ...signedSettings(), mapMaxBytes: 2048 }).first().catch((e: unknown) => e);
    expect((err as CustomerMapRefused).code).toBe("unreadable");
    expect((err as Error).message).toContain("CUSTOMER_MAP_MAX_BYTES");
  });

  it("does not read the signature file without public keys (v1.6.0)", async () => {
    write(mapText([mapEntry(A)], 2), "not a signature at all");
    const registry = registryFor();
    const { pull } = await start(registry);
    expect(pull.current?.kid).toBeNull();
    expect(registry.match(A.apiKey)?.customerId).toBe(A.id);
  });
});
