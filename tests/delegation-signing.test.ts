/**
 * Links signed with a user delegation key (SAS_SIGNING), through the real
 * API key middleware, POST /mcp handler and /upload size guard.
 *
 * The blob SDK's service client is a stand-in whose Get User Delegation Key
 * answers a synthetic key; the SAS itself is signed by the real SDK, so each
 * link's fields are the real ones. `@azure/identity` is a stand-in: no token
 * endpoint is called. Checked: every signing path gives a delegated link
 * (skoid, sktid, skt, ske, sks, skv) and makes no key credential; a
 * Content-Disposition is signed into it; the direct upload link is for its
 * one blob, with SAS_PROTOCOL and the ceiling; a failed key fetch is the
 * structured error `delegation_key_unavailable` and never falls back to the
 * key; `store-info` reports `sas.signing`.
 */

const env = vi.hoisted(() => {
  const names = [
    "AZURE_USE_MANAGED_IDENTITY", "AZURE_STORAGE_ACCOUNT_KEY", "AZURE_CLIENT_ID", "NODE_ENV",
    "SAS_SIGNING", "SAS_MAX_EXPIRY_MINUTES", "SAS_PROTOCOL", "USER_DELEGATION_KEY_REFRESH_SECONDS",
    "UPLOAD_LINK_EXPIRY_MINUTES", "AZURE_BLOB_SERVICE_URL",
  ] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]])) as Record<(typeof names)[number], string | undefined>;
  return { names, saved };
});

const rec = vi.hoisted(() => {
  const keyCredentials: string[] = [];
  const delegationFetches: Array<{ startsOn: Date; expiresOn: Date }> = [];
  const state = { failNext: null as null | Error };
  const identity = {
    getToken: vi.fn(async () => ({ token: "synthetic-token", expiresOnTimestamp: Date.now() + 3_600_000 })),
    ManagedIdentityCredential: vi.fn(),
    DefaultAzureCredential: vi.fn(),
  };
  identity.ManagedIdentityCredential.mockImplementation(function () { return { getToken: identity.getToken }; });
  return { keyCredentials, delegationFetches, state, identity };
});

vi.mock("@azure/identity", () => ({
  ManagedIdentityCredential: rec.identity.ManagedIdentityCredential,
  DefaultAzureCredential: rec.identity.DefaultAzureCredential,
}));
vi.mock("@azure/storage-blob", async (importOriginal) => {
  const real = await importOriginal<typeof import("@azure/storage-blob")>();
  return {
    ...real,
    StorageSharedKeyCredential: vi.fn(function (name: string, key: string) {
      rec.keyCredentials.push(name);
      return new real.StorageSharedKeyCredential(name, key);
    }),
    BlobServiceClient: vi.fn(function (_url: string, credential: { getToken?: (s: string) => Promise<unknown> }) {
      return {
        async getUserDelegationKey(startsOn: Date, expiresOn: Date) {
          await credential.getToken?.("https://storage.azure.com/.default");
          rec.delegationFetches.push({ startsOn, expiresOn });
          if (rec.state.failNext) {
            const err = rec.state.failNext;
            rec.state.failNext = null;
            throw err;
          }
          return {
            signedObjectId: "11111111-1111-1111-1111-111111111111",
            signedTenantId: "22222222-2222-2222-2222-222222222222",
            signedStartsOn: startsOn,
            signedExpiresOn: expiresOn,
            signedService: "b",
            signedVersion: "2025-11-05",
            value: Buffer.from("synthetic user delegation key value").toString("base64"),
          };
        },
        getContainerClient: () => ({ getBlobClient: () => ({}) }),
      };
    }),
  };
});
vi.mock("../src/utils/otel-logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

import express from "express";
import request from "supertest";
import { createApiKeyAuth } from "../src/middleware/api-key.js";
import { createMcpPostHandler } from "../src/mcp-server.js";
import { createUploadHandler, createUploadSizeGuard } from "../src/upload-route.js";
import { _resetConfigForTesting } from "../src/config.js";
import { _resetIdentityCredentialForTesting } from "../src/utils/identity-credential.js";
import { _resetUserDelegationKeysForTesting } from "../src/utils/user-delegation.js";
import { extractJsonRpcResponse } from "./helpers/mcp-test-harness.js";

const SERVER_KEY = process.env.MCP_API_KEY as string;
const SYNTHETIC_ACCOUNT_KEY = Buffer.from("synthetic server account key").toString("base64");
const DELEGATION_FIELDS = ["skoid", "sktid", "skt", "ske", "sks", "skv"];

let app: express.Express;

/** Set the server's mode and build the app as server.ts mounts it (rate limiters and Helmet aside). */
function start(settings: Record<string, string | undefined>): void {
  for (const name of env.names) delete process.env[name];
  process.env.NODE_ENV = "production";
  process.env.AZURE_CLIENT_ID = "00000000-0000-0000-0000-00000000c1d0";
  for (const [name, value] of Object.entries(settings)) {
    if (value !== undefined) process.env[name] = value;
  }
  _resetConfigForTesting();
  _resetIdentityCredentialForTesting();
  _resetUserDelegationKeysForTesting();
  app = express();
  app.use(express.json({ limit: "10mb" }));
  const auth = createApiKeyAuth();
  app.use("/mcp", auth);
  app.post("/mcp", createMcpPostHandler({ version: "test", disabledToolNames: new Set() }));
  app.post("/upload", auth, createUploadSizeGuard(1024), createUploadHandler(1024));
}

afterAll(() => {
  for (const name of env.names) {
    const value = env.saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  _resetConfigForTesting();
  _resetIdentityCredentialForTesting();
  _resetUserDelegationKeysForTesting();
});

beforeEach(() => {
  rec.keyCredentials.length = 0;
  rec.delegationFetches.length = 0;
  rec.state.failNext = null;
});

async function callTool(name: string, args: Record<string, unknown>) {
  const res = await request(app)
    .post("/mcp")
    .set("Content-Type", "application/json")
    .set("Accept", "application/json, text/event-stream")
    .set("X-API-Key", SERVER_KEY)
    .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  expect(res.status).toBe(200);
  return extractJsonRpcResponse(res).result as { isError?: boolean; content: Array<{ text: string }> };
}

/** The SAS parameters of a link's URL, or of a bare token. */
function sasOf(urlOrToken: string): URLSearchParams {
  const query = urlOrToken.includes("?") ? urlOrToken.slice(urlOrToken.indexOf("?") + 1) : urlOrToken;
  return new URLSearchParams(query);
}

function expectDelegated(sas: URLSearchParams): void {
  for (const field of DELEGATION_FIELDS) expect(sas.get(field), field).toBeTruthy();
  expect(sas.get("skoid")).toBe("11111111-1111-1111-1111-111111111111");
  expect(sas.get("sig")).toBeTruthy();
}

/** Every signing tool, its arguments, and where its link or token is in the answer. */
const SIGNING_PATHS: Array<[string, Record<string, unknown>, (data: any) => string]> = [
  ["blob-get-sas-url", { containerName: "docs", blobName: "a.txt", expiryHours: 1 }, (d) => d.url],
  ["blob-read", { containerName: "docs", blobName: "a.txt", returnUrl: true, sasExpiryHours: 1 }, (d) => d.url],
  ["blob-get-container-sas", { containerName: "docs", expiryHours: 1 }, (d) => d.sasToken],
  ["util-refresh-blob-sas", { containerName: "docs", blobName: "a.txt", expiryHours: 1 }, (d) => d.url],
  ["util-refresh-container-sas", { containerName: "docs", expiryHours: 1 }, (d) => d.sasToken],
];

describe.each([
  ["SAS_SIGNING=user-delegation, no key", { SAS_SIGNING: "user-delegation" }],
  ["SAS_SIGNING unset (auto), no key", {}],
  ["SAS_SIGNING=user-delegation, a key also set", { SAS_SIGNING: "user-delegation", AZURE_STORAGE_ACCOUNT_KEY: SYNTHETIC_ACCOUNT_KEY }],
])("managed identity, %s", (_label, settings) => {
  beforeAll(() => start({ AZURE_USE_MANAGED_IDENTITY: "true", SAS_MAX_EXPIRY_MINUTES: "60", ...settings }));

  it.each(SIGNING_PATHS)("%s signs with a user delegation key and no key", async (tool, args, linkOf) => {
    const result = await callTool(tool, args);
    expect(result.isError, result.content[0].text).toBeFalsy();
    expectDelegated(sasOf(linkOf(JSON.parse(result.content[0].text))));
    expect(rec.keyCredentials).toEqual([]);
  });

  it("the direct upload link of a too-large upload is delegated, for its one blob", async () => {
    const res = await request(app)
      .post("/upload?containerName=docs&blobName=big/file.bin")
      .set("X-API-Key", SERVER_KEY)
      .set("Content-Length", "2048")
      .send(Buffer.alloc(2048));
    expect(res.status).toBe(413);
    expectDelegated(sasOf(res.body.directUploadUrl));
    expect(rec.keyCredentials).toEqual([]);
  });

  it("store-info reports the links signed by user delegation", async () => {
    const result = await callTool("store-info", { format: "json" });
    expect(JSON.parse(result.content[0].text).sas.signing).toBe("user-delegation");
  });
});

describe("one delegation key a refresh period, and its life", () => {
  beforeAll(() => start({
    AZURE_USE_MANAGED_IDENTITY: "true", SAS_SIGNING: "user-delegation", SAS_MAX_EXPIRY_MINUTES: "60",
    USER_DELEGATION_KEY_REFRESH_SECONDS: "300",
  }));

  it("signs many links with one key, valid for the refresh period plus the ceiling", async () => {
    for (let i = 0; i < 5; i++) await callTool("blob-get-sas-url", { containerName: "docs", blobName: `a${i}.txt`, expiryMinutes: 10 });
    expect(rec.delegationFetches).toHaveLength(1);
    const { startsOn, expiresOn } = rec.delegationFetches[0];
    expect(expiresOn.getTime() - startsOn.getTime()).toBe((300 + 60 * 60) * 1000);
  });

  it("a link's skt and ske are its key's start and end", async () => {
    const result = await callTool("blob-get-sas-url", { containerName: "docs", blobName: "b.txt", expiryMinutes: 60 });
    const sas = sasOf(JSON.parse(result.content[0].text).url);
    const skt = new Date(sas.get("skt")!).getTime();
    const ske = new Date(sas.get("ske")!).getTime();
    expect(ske - skt).toBe(3_900_000);
    // The link ends no later than its key.
    expect(new Date(sas.get("se")!).getTime()).toBeLessThanOrEqual(ske);
  });

  it("signs a Content-Disposition into a delegated link", async () => {
    const result = await callTool("blob-get-sas-url", {
      containerName: "docs", blobName: "reports/q1.pdf", contentDisposition: "attachment", expiryMinutes: 5,
    });
    const sas = sasOf(JSON.parse(result.content[0].text).url);
    expectDelegated(sas);
    expect(sas.get("rscd")).toContain("attachment");
    expect(sas.get("rscd")).toContain("q1.pdf");
  });
});

describe("a failed Get User Delegation Key", () => {
  function refusal(): Error {
    return Object.assign(new Error("This request is not authorized. RequestId:synthetic-request-id"), {
      name: "RestError", statusCode: 403, code: "AuthorizationPermissionMismatch",
    });
  }

  it("answers delegation_key_unavailable and never falls back to the key under user-delegation", async () => {
    start({
      AZURE_USE_MANAGED_IDENTITY: "true", SAS_SIGNING: "user-delegation", AZURE_STORAGE_ACCOUNT_KEY: SYNTHETIC_ACCOUNT_KEY,
    });
    rec.state.failNext = refusal();
    const result = await callTool("blob-get-sas-url", { containerName: "docs", blobName: "a.txt", expiryMinutes: 5 });
    expect(result.isError).toBe(true);
    const error = JSON.parse(result.content[0].text).error;
    expect(error).toMatchObject({ code: "delegation_key_unavailable", status: 403, retryable: false });
    expect(error.message).not.toContain("synthetic-request-id");
    expect(rec.keyCredentials).toEqual([]);

    // Not kept: the next link fetches a key and is signed.
    const next = await callTool("blob-get-sas-url", { containerName: "docs", blobName: "a.txt", expiryMinutes: 5 });
    expect(next.isError).toBeFalsy();
  });

  it("gives a too-large upload no link, and the 413 as before", async () => {
    start({ AZURE_USE_MANAGED_IDENTITY: "true", SAS_SIGNING: "user-delegation" });
    rec.state.failNext = refusal();
    const res = await request(app)
      .post("/upload?containerName=docs&blobName=big.bin")
      .set("X-API-Key", SERVER_KEY)
      .set("Content-Length", "2048")
      .send(Buffer.alloc(2048));
    expect(res.status).toBe(413);
    expect(res.body.code).toBe("too_large");
    expect(res.body.directUploadUrl).toBeUndefined();
  });
});

describe("the account key (SAS_SIGNING=account-key, or auto with a key)", () => {
  it.each([["account-key"], [undefined]])("SAS_SIGNING=%s signs with the key, as before", async (signing) => {
    start({ AZURE_STORAGE_ACCOUNT_KEY: SYNTHETIC_ACCOUNT_KEY, SAS_SIGNING: signing });
    const result = await callTool("blob-get-sas-url", { containerName: "docs", blobName: "a.txt", expiryMinutes: 5 });
    const sas = sasOf(JSON.parse(result.content[0].text).url);
    expect(sas.get("skoid")).toBeNull();
    expect(sas.get("sig")).toBeTruthy();
    expect(rec.keyCredentials.length).toBeGreaterThan(0);
    expect(rec.delegationFetches).toHaveLength(0);
    const info = await callTool("store-info", { format: "json" });
    expect(JSON.parse(info.content[0].text).sas.signing).toBe("account-key");
  });
});

describe("the direct upload link is narrowed to one blob", () => {
  it("signs its one blob, write only, with SAS_PROTOCOL, for UPLOAD_LINK_EXPIRY_MINUTES within the ceiling", async () => {
    start({ AZURE_STORAGE_ACCOUNT_KEY: SYNTHETIC_ACCOUNT_KEY, SAS_MAX_EXPIRY_MINUTES: "30", UPLOAD_LINK_EXPIRY_MINUTES: "60" });
    const res = await request(app)
      .post("/upload?containerName=docs&blobName=big/file.bin")
      .set("X-API-Key", SERVER_KEY)
      .set("Content-Length", "2048")
      .send(Buffer.alloc(2048));
    expect(res.status).toBe(413);
    const url = new URL(res.body.directUploadUrl);
    expect(url.pathname).toBe("/docs/big/file.bin");
    const sas = url.searchParams;
    expect(sas.get("sr")).toBe("b");
    expect(sas.get("sp")).toBe("w");
    expect(sas.get("spr")).toBe("https");
    const life = new Date(sas.get("se")!).getTime() - new Date(sas.get("st")!).getTime();
    expect(life).toBeLessThanOrEqual(30 * 60_000 + 1000);
    expect(life).toBeGreaterThan(29 * 60_000);
    expect(res.body.expiresInHours).toBe(0.5);
    expect(res.body.directUploadMethod).toBe("PUT");
  });

  it("is signed at the account's own blob address (AZURE_BLOB_SERVICE_URL when set)", async () => {
    start({
      AZURE_STORAGE_ACCOUNT_KEY: SYNTHETIC_ACCOUNT_KEY, SAS_PROTOCOL: "https,http",
      AZURE_BLOB_SERVICE_URL: "http://127.0.0.1:10000/devstoreaccount1",
    });
    const res = await request(app)
      .post("/upload?containerName=docs&blobName=big.bin")
      .set("X-API-Key", SERVER_KEY)
      .set("Content-Length", "2048")
      .send(Buffer.alloc(2048));
    expect(res.body.directUploadUrl.startsWith("http://127.0.0.1:10000/devstoreaccount1/docs/big.bin?")).toBe(true);
    expect(new URL(res.body.directUploadUrl).searchParams.get("spr")).toBe("https,http");
  });

  it.each([
    ["a container name Azure refuses", "containerName=Bad_Name&blobName=a.bin"],
    ["a repeated container name", "containerName=docs&containerName=other&blobName=a.bin"],
    ["no blob name", "containerName=docs"],
    ["a blob name with a control character", "containerName=docs&blobName=a%0Ab.bin"],
    ["a blob name with a backslash", "containerName=docs&blobName=a%5Cb.bin"],
  ])("gives no link for %s", async (_label, query) => {
    start({ AZURE_STORAGE_ACCOUNT_KEY: SYNTHETIC_ACCOUNT_KEY });
    const res = await request(app)
      .post(`/upload?${query}`)
      .set("X-API-Key", SERVER_KEY)
      .set("Content-Length", "2048")
      .send(Buffer.alloc(2048));
    expect(res.status).toBe(413);
    expect(res.body.directUploadUrl).toBeUndefined();
  });
});
