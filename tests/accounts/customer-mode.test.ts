/**
 * Starting the customer map feature: the map is read and checked before the
 * server listens, and each customer's secrets are read in the background. A
 * map file that fails stops start-up; a map in the set's storage that fails
 * does not (no customer is served until a good one is read). Settings read
 * under their old names are logged once, by name.
 */

const logCalls: unknown[][] = [];
vi.mock("../../src/utils/otel-logger.js", () => {
  const record = (level: string) => (...args: unknown[]) => { logCalls.push([level, ...args]); };
  return { debug: vi.fn(record("debug")), info: vi.fn(record("info")), warn: vi.fn(record("warn")), error: vi.fn(record("error")) };
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SET_STORAGE_NAMES } from "../../src/accounts/customer-map-blob.js";
import { startCustomerMode, warnOldSettingNames } from "../../src/accounts/customer-mode.js";
import { CustomerMapError } from "../../src/accounts/customer-map.js";
import { getCustomerSettings } from "../../src/accounts/customer-settings.js";
import {
  A,
  B,
  fakeBlobs,
  fakeReader,
  mapEntry,
  mapText,
  standardVaults,
  testSettings,
} from "../helpers/customer-fixtures.js";
import { TEST_CELL, keysOf, makeSigner, signMap } from "../helpers/map-signing.js";

let dir: string;
let file: string;

beforeEach(() => {
  logCalls.length = 0;
  dir = mkdtempSync(join(tmpdir(), "customer-mode-"));
  file = join(dir, "map.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("startCustomerMode", () => {
  it("reads the map, then serves each customer once its secrets are read", async () => {
    writeFileSync(file, mapText([mapEntry(A), mapEntry(B, { state: "frozen" })]));
    const mode = await startCustomerMode(testSettings({ mapFile: file }), fakeReader(standardVaults()));
    try {
      expect(mode.mappedCustomers).toBe(2);
      expect(mode.registry.customerCount).toBe(1);
      expect((await mode.registry.resolve(A.apiKey))?.config.accountName).toBe(A.account);
      expect(await mode.registry.resolve(B.apiKey)).toBeNull();
    } finally {
      mode.stop();
    }
  });

  it("stops start-up when the map fails its check", async () => {
    writeFileSync(file, JSON.stringify({ version: 1, serial: 1, customers: [] }));
    await expect(startCustomerMode(testSettings({ mapFile: file }), fakeReader(standardVaults()))).rejects.toThrow(
      CustomerMapError,
    );
  });

  it("stops start-up when the map file is missing", async () => {
    await expect(startCustomerMode(testSettings({ mapFile: join(dir, "none.json") }), fakeReader({}))).rejects.toThrow(
      CustomerMapError,
    );
  });
});

describe("startCustomerMode with the set-storage source", () => {
  const signer = makeSigner();
  const { container, map, signature } = SET_STORAGE_NAMES;
  const settings = () => testSettings({ source: "set-storage", mapFile: "", publicKeys: keysOf(signer), cellId: TEST_CELL });

  it("reads the signed map from the set's storage, then serves each customer once its secrets are read", async () => {
    const text = mapText([mapEntry(A), mapEntry(B, { state: "frozen" })], 3);
    const blobs = fakeBlobs({ [container]: { [map]: text, [signature]: signMap(text, signer) } });
    const mode = await startCustomerMode(settings(), fakeReader(standardVaults()), blobs);
    try {
      expect(mode.mappedCustomers).toBe(2);
      expect(mode.pull.current?.kid).toBe(signer.kid);
      expect((await mode.registry.resolve(A.apiKey))?.config.accountName).toBe(A.account);
      expect(await mode.registry.resolve(B.apiKey)).toBeNull();
      expect(blobs.reads).toContainEqual({ container: SET_STORAGE_NAMES.seenContainer, blob: `${TEST_CELL}.json` });
    } finally {
      mode.stop();
    }
  });

  it("starts with no customer served when the map is refused, and serves it once a good one is read", async () => {
    const text = mapText([mapEntry(A)], 1);
    const blobs = fakeBlobs({ [container]: { [map]: text } });
    const mode = await startCustomerMode(settings(), fakeReader(standardVaults()), blobs);
    try {
      expect(mode.mappedCustomers).toBe(0);
      expect(mode.pull.current).toBeNull();
      expect(await mode.registry.resolve(A.apiKey)).toBeNull();
      expect(JSON.stringify(logCalls)).toContain('"reason":"unsigned"');

      blobs.contents[container][signature] = signMap(text, signer);
      await mode.watcher.check();
      expect(mode.registry.match(A.apiKey)?.config.accountName).toBe(A.account);
    } finally {
      mode.stop();
    }
  });

  it("starts when the set's storage cannot be read at all", async () => {
    const blobs = fakeBlobs({ [container]: { [map]: new Error("unreachable") } });
    const mode = await startCustomerMode(settings(), fakeReader(standardVaults()), blobs);
    try {
      expect(mode.mappedCustomers).toBe(0);
      expect(JSON.stringify(logCalls)).toContain('"reason":"unreadable"');
    } finally {
      mode.stop();
    }
  });
});

describe("settings read under their old names", () => {
  it("are each logged once at start-up, naming both names and never a value", async () => {
    writeFileSync(file, mapText([mapEntry(A)]));
    const s = getCustomerSettings({ KD_CUSTOMER_MAP_FILE: file, KD_CUSTOMER_STORAGE_PREFIX: "kdc", CUSTOMER_STORAGE_PREFIX: "kdc" })!;
    const mode = await startCustomerMode(s, fakeReader(standardVaults()));
    try {
      const lines = logCalls.filter((c) => c[0] === "warn" && String(c[1]).startsWith("Setting "));
      expect(lines.map((l) => l[2])).toEqual([
        { setting: "KD_CUSTOMER_MAP_FILE", replacement: "CUSTOMER_MAP_FILE" },
        { setting: "KD_CUSTOMER_STORAGE_PREFIX", replacement: "CUSTOMER_STORAGE_PREFIX" },
      ]);
      expect(String(lines[0][1])).toContain("deprecated");
      expect(String(lines[1][1])).toContain("the old one ignored");
      expect(JSON.stringify(logCalls)).not.toContain(dir);
    } finally {
      mode.stop();
    }
  });

  it("log nothing when every setting has its new name", () => {
    warnOldSettingNames([]);
    expect(logCalls).toEqual([]);
  });
});
