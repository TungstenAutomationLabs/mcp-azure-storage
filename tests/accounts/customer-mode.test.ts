/**
 * Starting the customer map feature: the map is read and checked before the
 * server listens, each customer's secrets are read in the background, and a
 * map that fails stops start-up.
 */

vi.mock("../../src/utils/otel-logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCustomerMode } from "../../src/accounts/customer-mode.js";
import { CustomerMapError } from "../../src/accounts/customer-map.js";
import { A, B, fakeReader, mapEntry, mapText, standardVaults, testSettings } from "../helpers/customer-fixtures.js";

let dir: string;
let file: string;

beforeEach(() => {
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
