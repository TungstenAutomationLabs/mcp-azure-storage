/**
 * The real server (src/server.ts in its own process) with a customer map.
 *
 * No Azure service is contacted: the managed identity endpoint and any proxy
 * point at a closed local port, so every customer vault read fails at once.
 * That is the case under test: a customer whose secrets cannot be read is
 * refused (401), never served another account, while the server's own key
 * keeps working. Start-up refuses a bad map or setting without printing the
 * map's location, and nothing secret reaches the output.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, postMcp, runServerToExit, startServerProcess } from "./helpers/server-process.js";
import { A, B, mapEntry, mapText } from "./helpers/customer-fixtures.js";

const SERVER_KEY = "synth-server-key-for-map-tests-6Hq2";
const MARK = "synthmapdir7P3x";

let dir: string;
let mapFile: string;
let deadPort: number;

/** Environment for a server with the map and no reachable identity or vault. */
function env(extra: Record<string, string> = {}): Record<string, string> {
  const dead = `http://127.0.0.1:${deadPort}`;
  return {
    MCP_API_KEY: SERVER_KEY,
    KD_CUSTOMER_MAP_FILE: mapFile,
    CUSTOMER_VAULT_TIMEOUT_MS: "1500",
    IDENTITY_ENDPOINT: dead,
    IDENTITY_HEADER: "synthetic",
    MSI_ENDPOINT: dead,
    HTTPS_PROXY: dead,
    HTTP_PROXY: dead,
    https_proxy: dead,
    http_proxy: dead,
    ...extra,
  };
}

function expectNothingSecret(output: string): void {
  for (const s of [SERVER_KEY, A.apiKey, B.apiKey, MARK, A.vault, B.vault]) {
    expect(output, `output must not contain ${s}`).not.toContain(s);
  }
}

beforeAll(async () => {
  deadPort = await freePort();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), `${MARK}-`));
  mapFile = join(dir, "map.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("server with a customer map", () => {
  it("starts, keeps the server's own key, and refuses a customer whose vault cannot be read", async () => {
    writeFileSync(mapFile, mapText([mapEntry(A), mapEntry(B, { state: "frozen" })]));
    const s = await startServerProcess(env());
    try {
      expect(s.output()).toContain("Customers    : ENABLED (customer map, 2 customers; each key opens its own account)");
      expect(await postMcp(s.baseUrl, { "x-api-key": SERVER_KEY })).toBe(200);
      expect(await postMcp(s.baseUrl, { "x-api-key": A.apiKey })).toBe(401);
      expect(await postMcp(s.baseUrl, { "x-api-key": B.apiKey })).toBe(401);
      expect(await postMcp(s.baseUrl, { "x-api-key": "an-unknown-key-long-enough-0000000000" })).toBe(401);
      expect(await postMcp(s.baseUrl)).toBe(401);

      // The refusal is logged with the customer's id and a bounded reason.
      await new Promise((r) => setTimeout(r, 500));
      const out = s.output();
      expect(out).toContain("Customer secrets not read");
      expect(out).toContain(A.id);
      expectNothingSecret(out);
    } finally {
      await s.stop();
    }
  }, 40_000);

  it("refuses to start with a map that fails its check, without printing its location", async () => {
    writeFileSync(mapFile, JSON.stringify({ version: 1, serial: 1, customers: [mapEntry(A, { state: "deleted" })] }));
    const r = await runServerToExit(env());
    expect(r.exited).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.output).toContain("The customer map is refused: customers.0.state");
    expectNothingSecret(r.output);
  }, 40_000);

  it("refuses to start when the map file is missing, without printing its location", async () => {
    const r = await runServerToExit(env({ KD_CUSTOMER_MAP_FILE: join(dir, "missing.json") }));
    expect(r.exited).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.output).toContain("KD_CUSTOMER_MAP_FILE cannot be read");
    expectNothingSecret(r.output);
  }, 40_000);

  it("refuses to start with a setting that breaks its rule, naming the setting", async () => {
    writeFileSync(mapFile, mapText([mapEntry(A)]));
    const r = await runServerToExit(env({ KD_CUSTOMER_STORAGE_PREFIX: `Bad${MARK}` }));
    expect(r.exited).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.output).toContain("KD_CUSTOMER_STORAGE_PREFIX is not valid");
    expectNothingSecret(r.output);
  }, 40_000);
});

describe("server without a customer map (as v1.5.1)", () => {
  it("prints no customer line and refuses a wrong key with 403", async () => {
    const s = await startServerProcess({ MCP_API_KEY: SERVER_KEY });
    try {
      expect(s.output()).not.toContain("Customers");
      expect(await postMcp(s.baseUrl, { "x-api-key": SERVER_KEY })).toBe(200);
      expect(await postMcp(s.baseUrl, { "x-api-key": A.apiKey })).toBe(403);
    } finally {
      await s.stop();
    }
  }, 40_000);
});
