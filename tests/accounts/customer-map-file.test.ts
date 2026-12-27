/**
 * Reading the customer map file, and reloading it when it changes: a changed
 * map is applied (a customer removed or frozen drops out); a map that fails
 * its check, or a file that cannot be read, leaves the last good map in force
 * and is logged once, without the file's location or content.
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
import {
  loadCustomerMap,
  readCustomerMapFile,
  watchCustomerMap,
  type CustomerMapWatcher,
} from "../../src/accounts/customer-map-file.js";
import { CustomerMapError } from "../../src/accounts/customer-map.js";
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

describe("reading the map file", () => {
  it("reads and checks the map at start-up", async () => {
    writeFileSync(file, mapText([mapEntry(A)]));
    const { map, text } = await loadCustomerMap(testSettings({ mapFile: file }));
    expect(map.customers.map((c) => c.id)).toEqual([A.id]);
    expect(text).toBe(mapText([mapEntry(A)]));
  });

  it("refuses a missing file without naming it", async () => {
    const missing = join(dir, "missing.json");
    const err = await readCustomerMapFile(missing, 1024).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CustomerMapError);
    expect((err as Error).message).not.toContain(MARK);
    expect((err as Error).message).toContain("KD_CUSTOMER_MAP_FILE cannot be read");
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
    await expect(loadCustomerMap(testSettings({ mapFile: file }))).rejects.toThrow(CustomerMapError);
  });
});

describe("reloading the map", () => {
  it("applies a changed map: a removed customer's key opens nothing", async () => {
    writeFileSync(file, mapText([mapEntry(A), mapEntry(B)]));
    const registry = registryFor();
    const initial = await loadCustomerMap(testSettings({ mapFile: file }));
    await registry.applyMap(initial.map);
    watcher = watchCustomerMap(testSettings({ mapFile: file }), registry, initial);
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
    const initial = await loadCustomerMap(testSettings({ mapFile: file }));
    await registry.applyMap(initial.map);
    watcher = watchCustomerMap(testSettings({ mapFile: file }), registry, initial);

    writeFileSync(file, mapText([mapEntry(A, { state: "frozen" })], 2));
    await watcher.check();
    expect(registry.match(A.apiKey)).toBeNull();
  });

  it("applies a new customer added to the map", async () => {
    writeFileSync(file, mapText([mapEntry(A)]));
    const registry = registryFor();
    const initial = await loadCustomerMap(testSettings({ mapFile: file }));
    await registry.applyMap(initial.map);
    watcher = watchCustomerMap(testSettings({ mapFile: file }), registry, initial);
    expect(registry.match(B.apiKey)).toBeNull();

    writeFileSync(file, mapText([mapEntry(A), mapEntry(B)], 2));
    await watcher.check();
    expect(registry.match(B.apiKey)?.customerId).toBe(B.id);
  });

  it("leaves an unchanged map alone", async () => {
    writeFileSync(file, mapText([mapEntry(A)]));
    const registry = registryFor();
    const apply = vi.spyOn(registry, "applyMap");
    const initial = await loadCustomerMap(testSettings({ mapFile: file }));
    await registry.applyMap(initial.map);
    watcher = watchCustomerMap(testSettings({ mapFile: file }), registry, initial);
    await watcher.check();
    await watcher.check();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("keeps the last good map when the new one fails its check, and logs it once", async () => {
    writeFileSync(file, mapText([mapEntry(A)]));
    const registry = registryFor();
    const initial = await loadCustomerMap(testSettings({ mapFile: file }));
    await registry.applyMap(initial.map);
    watcher = watchCustomerMap(testSettings({ mapFile: file }), registry, initial);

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
    const initial = await loadCustomerMap(testSettings({ mapFile: file }));
    await registry.applyMap(initial.map);
    watcher = watchCustomerMap(testSettings({ mapFile: file }), registry, initial);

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
      const initial = await loadCustomerMap(settings);
      await registry.applyMap(initial.map);
      const check = vi.spyOn(registry, "refreshDue");
      watcher = watchCustomerMap(settings, registry, initial);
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
    const initial = await loadCustomerMap(testSettings({ mapFile: file }));
    await registry.applyMap(initial.map);
    watcher = watchCustomerMap(testSettings({ mapFile: file }), registry, initial);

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
    const initial = await loadCustomerMap(settings);
    void registry.applyMap(initial.map);
    watcher = watchCustomerMap(settings, registry, initial);
    await vi.waitFor(() => expect(registry.match(A.apiKey)?.customerId).toBe(A.id));

    // A's secrets come due; B's first read is still hanging.
    now += settings.secretCacheMs - settings.reloadIntervalMs;
    const before = reader.calls.filter((c) => c.vault === A.vault).length;
    void watcher.check();
    await vi.waitFor(() => expect(reader.calls.filter((c) => c.vault === A.vault).length).toBeGreaterThan(before));
    hang.resolve();
  });
});
