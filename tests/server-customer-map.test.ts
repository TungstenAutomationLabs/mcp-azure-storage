/**
 * The real server (src/server.ts in its own process) with a customer map.
 *
 * No Azure service is contacted: the managed identity endpoint and any proxy
 * point at a closed local port, so every customer vault read fails at once.
 * That is the case under test: a customer whose secrets cannot be read is
 * refused (401), never served another account, while the server's own key
 * keeps working. Start-up refuses a bad map file or setting without printing
 * the map's location, and nothing secret reaches the output. With the
 * set-storage source and storage that cannot be reached, the server starts,
 * serves its own account and no customer. Settings under their old KD_ names
 * still work, with a warning naming both names.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, postMcp, runServerToExit, startServerProcess } from "./helpers/server-process.js";
import { A, B, mapEntry, mapText } from "./helpers/customer-fixtures.js";
import { TEST_CELL, jwksOf, makeSigner } from "./helpers/map-signing.js";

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
    CUSTOMER_MAP_FILE: mapFile,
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
    const r = await runServerToExit(env({ CUSTOMER_MAP_FILE: join(dir, "missing.json") }));
    expect(r.exited).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.output).toContain("CUSTOMER_MAP_FILE cannot be read");
    expectNothingSecret(r.output);
  }, 40_000);

  it("refuses to start with a setting that breaks its rule, naming the setting", async () => {
    writeFileSync(mapFile, mapText([mapEntry(A)]));
    const r = await runServerToExit(env({ CUSTOMER_STORAGE_PREFIX: `Bad${MARK}` }));
    expect(r.exited).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.output).toContain("CUSTOMER_STORAGE_PREFIX is not valid");
    expectNothingSecret(r.output);
  }, 40_000);

  it("still reads v1.6.0's KD_ setting names, warning once with both names", async () => {
    writeFileSync(mapFile, mapText([mapEntry(A)]));
    const { CUSTOMER_MAP_FILE: _file, ...rest } = env();
    const s = await startServerProcess({ ...rest, KD_CUSTOMER_MAP_FILE: mapFile, KD_CUSTOMER_STORAGE_PREFIX: "kdc" });
    try {
      expect(s.output()).toContain("Customers    : ENABLED (customer map, 1 customers; each key opens its own account)");
      expect(s.output()).toContain("Setting read under its old name, which is deprecated");
      expect(s.output()).toContain("KD_CUSTOMER_MAP_FILE");
      expect(s.output()).toContain("KD_CUSTOMER_STORAGE_PREFIX");
      expect(await postMcp(s.baseUrl, { "x-api-key": SERVER_KEY })).toBe(200);
      expectNothingSecret(s.output());
    } finally {
      await s.stop();
    }
  }, 40_000);
});

describe("server with the customer map in the set's storage", () => {
  const signer = makeSigner();

  /** The set-storage source, its storage at a closed local port. */
  function setStorageEnv(extra: Record<string, string> = {}): Record<string, string> {
    const { CUSTOMER_MAP_FILE: _file, ...rest } = env();
    return {
      ...rest,
      CUSTOMER_MAP_SOURCE: "set-storage",
      CUSTOMER_MAP_PUBLIC_KEYS: jwksOf(signer),
      CUSTOMER_MAP_CELL_ID: TEST_CELL,
      CUSTOMER_MAP_READ_TIMEOUT_MS: "1500",
      AZURE_BLOB_SERVICE_URL: `http://127.0.0.1:${deadPort}/devstoreaccount1`,
      ...extra,
    };
  }

  it("starts when its storage cannot be read: its own key works, no customer is served", async () => {
    const s = await startServerProcess(setStorageEnv());
    try {
      expect(s.output()).toContain(
        "Customers    : ENABLED (signed customer map from set storage, 0 customers; each key opens its own account)",
      );
      expect(s.output()).toContain("Customer map not taken: no customer is served until a good map is read");
      expect(s.output()).toContain("unreadable");
      expect(await postMcp(s.baseUrl, { "x-api-key": SERVER_KEY })).toBe(200);
      expect(await postMcp(s.baseUrl, { "x-api-key": A.apiKey })).toBe(401);
      expectNothingSecret(s.output());
      expect(s.output()).not.toContain(String(deadPort));
    } finally {
      await s.stop();
    }
  }, 40_000);

  it("refuses to start without public keys, naming the setting", async () => {
    const { CUSTOMER_MAP_PUBLIC_KEYS: _keys, ...withoutKeys } = setStorageEnv();
    const r = await runServerToExit(withoutKeys);
    expect(r.exited).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.output).toContain("CUSTOMER_MAP_PUBLIC_KEYS is not valid: required with CUSTOMER_MAP_SOURCE=set-storage");
  }, 40_000);

  it("refuses to start taking unsigned maps in production", async () => {
    const r = await runServerToExit(setStorageEnv({ CUSTOMER_MAP_ALLOW_UNSIGNED: "true", NODE_ENV: "production" }));
    expect(r.exited).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.output).toContain("CUSTOMER_MAP_ALLOW_UNSIGNED is not valid: never true in production");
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
