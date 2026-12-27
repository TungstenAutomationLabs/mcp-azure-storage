/**
 * One customer's key never reaches another account, by any tool, resource,
 * signed link (SAS), queue call or upload.
 *
 * The requests go through the real API key middleware, the real POST /mcp
 * handler (a fresh MCP server per request) and the real /upload route. The
 * Azure SDK's service clients are replaced by recorders, so every client a
 * request builds is seen with the address it would call and the credential
 * it would sign with; SAS signing is the real SDK's, observed on the way. For
 * every one of the server's 43 tools and its 12 resources, and for each of two
 * customers and the server's own key, every client and every signature of the
 * request must be the presenting account's, and no other account's name may
 * appear in the answer.
 */

import crypto from "node:crypto";

const rec = vi.hoisted(() => {
  /** What a request built: the service, its address, and whose credential. */
  const built: Array<{ service: string; url: string; account: string; keyCheck: string }> = [];
  /** Every SAS signature made, and whose key made it. */
  const signed: Array<{ account: string; keyCheck: string }> = [];

  /** An account name and a proof of the key (an HMAC of a fixed text) for a credential. */
  function whose(credential: unknown): { account: string; keyCheck: string } {
    const c = credential as {
      accountName?: string;
      computeHMACSHA256?: (s: string) => string;
      name?: string;
      key?: string;
    };
    if (c && typeof c.computeHMACSHA256 === "function") {
      return { account: String(c.accountName), keyCheck: c.computeHMACSHA256("probe") };
    }
    if (c && typeof c.name === "string" && typeof c.key === "string") {
      // AzureNamedKeyCredential (tables)
      const nodeCrypto = require("node:crypto") as typeof import("node:crypto");
      const keyCheck = nodeCrypto.createHmac("sha256", Buffer.from(c.key, "base64")).update("probe", "utf8").digest("base64");
      return { account: c.name, keyCheck };
    }
    return { account: "<not a shared key credential>", keyCheck: "" };
  }

  /**
   * A stand-in for any SDK object: every property is a callable stand-in, it
   * iterates as empty, and a stream's "error" listener is called, so a tool
   * runs to its end (or to an error) without touching a network.
   */
  function fake(): any {
    const target = function () { /* stand-in */ };
    const proxy: any = new Proxy(target, {
      get(_t, prop) {
        if (prop === "then") return undefined;
        if (prop === Symbol.asyncIterator) return async function* () { /* empty */ };
        if (prop === Symbol.toPrimitive) return () => "stand-in";
        if (prop === "url") return "https://stand-in.invalid/x";
        if (prop === "on" || prop === "once") {
          return (event: string, cb: (err: Error) => void) => {
            if (event === "error" && typeof cb === "function") setImmediate(() => cb(new Error("stand-in stream")));
            return proxy;
          };
        }
        return fake();
      },
      apply() {
        return fake();
      },
    });
    return proxy;
  }

  function recorder(service: string) {
    return function (url: string, ...rest: unknown[]) {
      // TableClient(url, tableName, credential, options); the others (url, credential).
      const credential = service === "table-entity" ? rest[1] : rest[0];
      built.push({ service, url, ...whose(credential) });
      return fake();
    };
  }

  return { built, signed, whose, fake, recorder };
});

vi.mock("@azure/storage-blob", async (importOriginal) => {
  const real = await importOriginal<typeof import("@azure/storage-blob")>();
  return {
    ...real,
    BlobServiceClient: vi.fn(rec.recorder("blob")),
    generateBlobSASQueryParameters: vi.fn((values: unknown, credential: unknown) => {
      rec.signed.push(rec.whose(credential));
      return (real.generateBlobSASQueryParameters as (...a: unknown[]) => unknown)(values, credential);
    }),
  };
});
vi.mock("@azure/storage-queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@azure/storage-queue")>()),
  QueueServiceClient: vi.fn(rec.recorder("queue")),
}));
vi.mock("@azure/storage-file-share", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@azure/storage-file-share")>()),
  ShareServiceClient: vi.fn(rec.recorder("file")),
}));
vi.mock("@azure/data-tables", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@azure/data-tables")>()),
  TableServiceClient: vi.fn(rec.recorder("table")),
  TableClient: vi.fn(rec.recorder("table-entity")),
}));
vi.mock("../../src/utils/otel-logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

import express from "express";
import request from "supertest";
import { createApiKeyAuth } from "../../src/middleware/api-key.js";
import { createMcpPostHandler } from "../../src/mcp-server.js";
import { createUploadHandler, createUploadSizeGuard } from "../../src/upload-route.js";
import { CustomerRegistry } from "../../src/accounts/customer-registry.js";
import { parseCustomerMap } from "../../src/accounts/customer-map.js";
import { getStorageConfig } from "../../src/config.js";
import { KNOWN_TOOLS } from "../../src/utils/metrics.js";
import { A, B, SERVER_KEY, fakeReader, mapEntry, mapText, standardVaults, testSettings } from "../helpers/customer-fixtures.js";
import { extractJsonRpcResponse } from "../helpers/mcp-test-harness.js";

/** The proof of a key that `whose()` gives for a credential holding it. */
function keyCheckOf(accountKey: string): string {
  return crypto.createHmac("sha256", Buffer.from(accountKey, "base64")).update("probe", "utf8").digest("base64");
}

const SERVER = {
  name: "server's own key",
  key: SERVER_KEY,
  account: getStorageConfig().accountName,
  keyCheck: keyCheckOf(getStorageConfig().accountKey),
};
const CUSTOMER_A = { name: "customer A's key", key: A.apiKey, account: A.account, keyCheck: keyCheckOf(A.accountKey) };
const CUSTOMER_B = { name: "customer B's key", key: B.apiKey, account: B.account, keyCheck: keyCheckOf(B.accountKey) };
const ALL = [SERVER, CUSTOMER_A, CUSTOMER_B];
type Presenter = typeof SERVER;

/** Arguments that pass each tool's schema. */
const TOOL_ARGS: Record<string, Record<string, unknown>> = {
  "blob-container-create": { containerName: "docs" },
  "blob-container-delete": { containerName: "docs" },
  "blob-container-exists": { containerName: "docs" },
  "blob-list": { containerName: "docs" },
  "blob-create": { containerName: "docs", blobName: "a.txt", contentBase64: "aGk=" },
  "blob-head": { containerName: "docs", blobName: "a.txt" },
  "blob-read": { containerName: "docs", blobName: "a.txt", returnUrl: true },
  "blob-delete": { containerName: "docs", blobName: "a.txt" },
  "blob-delete-batch": { containerName: "docs", blobNames: ["a.txt", "b.txt"] },
  "blob-set-metadata": { containerName: "docs", blobName: "a.txt", metadata: { k: "v" } },
  "blob-set-tier": { containerName: "docs", blobName: "a.txt", tier: "Cool" },
  "blob-get-sas-url": { containerName: "docs", blobName: "a.txt", permissions: "rw" },
  "blob-get-container-sas": { containerName: "docs" },
  "blob-upload-from-url": { containerName: "docs", blobName: "a.txt", sourceUrl: "https://example.com/a.txt" },
  "queue-create": { queueName: "jobs" },
  "queue-delete": { queueName: "jobs" },
  "queue-send-message": { queueName: "jobs", message: "hello" },
  "queue-peek-messages": { queueName: "jobs" },
  "queue-receive-messages": { queueName: "jobs" },
  "queue-delete-message": { queueName: "jobs", messageId: "m1", popReceipt: "p1" },
  "queue-update-message": { queueName: "jobs", messageId: "m1", popReceipt: "p1" },
  "queue-renew-lease": { queueName: "jobs", messageId: "m1", popReceipt: "p1", leaseSeconds: 30 },
  "table-create": { tableName: "tbl" },
  "table-delete": { tableName: "tbl" },
  "table-entity-upsert": { tableName: "tbl", partitionKey: "p", rowKey: "r", entity: { v: 1 } },
  "table-entity-query": { tableName: "tbl" },
  "table-entity-delete": { tableName: "tbl", partitionKey: "p", rowKey: "r" },
  "fileshare-list-shares": {},
  "fileshare-create-share": { shareName: "share" },
  "fileshare-delete-share": { shareName: "share" },
  "fileshare-create-directory": { shareName: "share", directoryPath: "dir" },
  "fileshare-delete-directory": { shareName: "share", directoryPath: "dir" },
  "fileshare-upload-file": { shareName: "share", directoryPath: "dir", fileName: "f.txt", contentBase64: "aGk=" },
  "fileshare-read-file": { shareName: "share", directoryPath: "dir", fileName: "f.txt" },
  "fileshare-delete-file": { shareName: "share", directoryPath: "dir", fileName: "f.txt" },
  "util-to-base64": { text: "hi" },
  "util-from-base64": { base64: "aGk=" },
  "util-refresh-blob-sas": { containerName: "docs", blobName: "a.txt" },
  "util-refresh-container-sas": { containerName: "docs" },
  "util-get-content-type": { fileName: "a.pdf" },
  "util-to-container-name": { input: "My Docs" },
  "util-get-upload-url": {},
  "store-info": { format: "json" },
};

/** The tools that must reach blob storage (a client or a signature) when called. */
const BLOB_TOOLS = Object.keys(TOOL_ARGS).filter((t) => t.startsWith("blob-") || t.startsWith("util-refresh-"));

const RESOURCES = [
  "azure-blob:///containers",
  "azure-blob:///containers/docs/properties",
  "azure-blob:///containers/docs/blobs",
  "azure-blob:///containers/docs/blobs/a.txt",
  "azure-fileshare:///shares",
  "azure-fileshare:///shares/share/files/dir",
  "azure-fileshare:///shares/share/file/dir/f.txt",
  "azure-fileshare:///shares/share/properties/dir/f.txt",
  "azure-queue:///queues",
  "azure-queue:///queues/jobs/properties",
  "azure-table:///tables",
  "azure-table:///tables/tbl/entities/p/r",
];

let registry: CustomerRegistry;
let app: express.Express;

beforeAll(async () => {
  registry = new CustomerRegistry({
    settings: testSettings(),
    reader: fakeReader(standardVaults()),
    baseConfig: getStorageConfig,
    serverKey: () => SERVER_KEY,
  });
  await registry.applyMap(parseCustomerMap(mapText([mapEntry(A), mapEntry(B)]), 50, "kdc"));

  // As server.ts mounts them (rate limiters and Helmet aside).
  app = express();
  app.use(express.json({ limit: "10mb" }));
  const auth = createApiKeyAuth({ customers: registry });
  app.use("/mcp", auth);
  app.post("/mcp", createMcpPostHandler({ version: "test", disabledToolNames: new Set() }));
  app.post("/upload", auth, createUploadSizeGuard(1024), createUploadHandler(1024));

  vi.stubGlobal("fetch", vi.fn(async () => new Response("hello", { headers: { "content-type": "text/plain" } })));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  rec.built.length = 0;
  rec.signed.length = 0;
});

function mcp(key: string, body: Record<string, unknown>) {
  return request(app)
    .post("/mcp")
    .set("Content-Type", "application/json")
    .set("Accept", "application/json, text/event-stream")
    .set("X-API-Key", key)
    .send({ jsonrpc: "2.0", id: 1, ...body });
}

/** Every storage account named by a storage host in `text`. */
function accountsNamedIn(text: string): string[] {
  return [...text.matchAll(/([a-z0-9]{3,24})\.(?:blob|queue|table|file)\.core\.windows\.net/g)].map((m) => m[1]);
}

/** Everything the request built or signed was the presenter's own account, and its answer names no other. */
function expectOnly(presenter: Presenter, answer: string): void {
  for (const b of rec.built) {
    expect(new URL(b.url).hostname.split(".")[0], `${b.service} client address`).toBe(presenter.account);
    expect(b.account, `${b.service} client credential`).toBe(presenter.account);
    expect(b.keyCheck, `${b.service} client key`).toBe(presenter.keyCheck);
  }
  for (const s of rec.signed) {
    expect(s.account, "SAS signed for").toBe(presenter.account);
    expect(s.keyCheck, "SAS signed with").toBe(presenter.keyCheck);
  }
  for (const named of accountsNamedIn(answer)) expect(named).toBe(presenter.account);
  for (const other of ALL.filter((p) => p !== presenter)) {
    expect(answer).not.toContain(other.account);
  }
}

describe("every tool reaches the presenting key's account alone", () => {
  it("covers every tool the server has", () => {
    expect(new Set(Object.keys(TOOL_ARGS))).toEqual(new Set(KNOWN_TOOLS));
  });

  for (const presenter of ALL) {
    describe(presenter.name, () => {
      it.each(Object.keys(TOOL_ARGS))("%s", async (tool) => {
        const res = await mcp(presenter.key, { method: "tools/call", params: { name: tool, arguments: TOOL_ARGS[tool] } });
        expect(res.status).toBe(200);
        const rpc = extractJsonRpcResponse(res);
        // The arguments passed the tool's schema, so the tool ran. What it
        // made of a stand-in's answer (a tool error, or a result the SDK will
        // not return) does not matter here.
        expect(JSON.stringify(rpc), "arguments passed the schema").not.toMatch(/Invalid arguments for tool/);
        if (BLOB_TOOLS.includes(tool)) {
          expect(rec.built.some((b) => b.service === "blob") || rec.signed.length > 0, "reached blob storage").toBe(true);
        }
        expectOnly(presenter, JSON.stringify(rpc));
      });

      it.each(RESOURCES)("resource %s", async (uri) => {
        const res = await mcp(presenter.key, { method: "resources/read", params: { uri } });
        expect(res.status).toBe(200);
        expect(rec.built.length).toBeGreaterThan(0);
        expectOnly(presenter, JSON.stringify(extractJsonRpcResponse(res)));
      });
    });
  }
});

describe("signed links and store-info name the presenting key's account", () => {
  for (const presenter of ALL) {
    it(`${presenter.name}: blob-get-sas-url points at and is signed for its own account`, async () => {
      const res = await mcp(presenter.key, {
        method: "tools/call",
        params: { name: "blob-get-sas-url", arguments: { containerName: "docs", blobName: "a.txt" } },
      });
      const data = JSON.parse(extractJsonRpcResponse(res).result.content[0].text);
      expect(new URL(data.url).hostname).toBe(`${presenter.account}.blob.core.windows.net`);
      expect(rec.signed).toHaveLength(1);
      expect(rec.signed[0]).toEqual({ account: presenter.account, keyCheck: presenter.keyCheck });
    });

    it(`${presenter.name}: store-info answers the account the key opens`, async () => {
      const res = await mcp(presenter.key, { method: "tools/call", params: { name: "store-info", arguments: { format: "json" } } });
      const data = JSON.parse(extractJsonRpcResponse(res).result.content[0].text);
      expect(data.auth.accountName).toBe(presenter.account);
      expect(new URL(data.endpoints.blobServiceUrl).hostname).toBe(`${presenter.account}.blob.core.windows.net`);
      expect(JSON.stringify(data)).not.toContain(presenter.key);
    });
  }

  it("a customer's store-info reports shared-key auth", async () => {
    const res = await mcp(A.apiKey, { method: "tools/call", params: { name: "store-info", arguments: {} } });
    expect(JSON.parse(extractJsonRpcResponse(res).result.content[0].text).auth.mode).toBe("shared_key");
  });
});

describe("uploads reach the presenting key's account alone", () => {
  for (const presenter of ALL) {
    it(`${presenter.name}: POST /upload streams to its own account`, async () => {
      const res = await request(app)
        .post("/upload")
        .set("X-API-Key", presenter.key)
        .field("containerName", "docs")
        .field("blobName", "u.txt")
        .attach("file", Buffer.from("hi"), "u.txt");
      expect(res.status).toBe(200);
      expect(rec.built.filter((b) => b.service === "blob").length).toBeGreaterThan(0);
      expectOnly(presenter, res.text);
    });

    it(`${presenter.name}: a too-large upload's direct link is its own account's`, async () => {
      const res = await request(app)
        .post("/upload?containerName=docs&blobName=big.bin")
        .set("X-API-Key", presenter.key)
        .set("Content-Type", "multipart/form-data; boundary=x")
        .set("Content-Length", "4096")
        .send("x".repeat(4096));
      expect(res.status).toBe(413);
      expect(new URL(res.body.directUploadUrl).hostname).toBe(`${presenter.account}.blob.core.windows.net`);
      expect(rec.signed).toEqual([{ account: presenter.account, keyCheck: presenter.keyCheck }]);
      expectOnly(presenter, res.text);
    });
  }
});

describe("upload clients", () => {
  function upload(key: string) {
    return request(app)
      .post("/upload")
      .set("X-API-Key", key)
      .field("containerName", "docs")
      .field("blobName", "r.txt")
      .attach("file", Buffer.from("hi"), "r.txt");
  }

  it("builds one client per account and reuses it for that account's later uploads", async () => {
    await upload(A.apiKey);
    await upload(B.apiKey);
    await upload(SERVER_KEY);
    rec.built.length = 0;
    for (const key of [A.apiKey, B.apiKey, SERVER_KEY, A.apiKey]) {
      expect((await upload(key)).status).toBe(200);
    }
    expect(rec.built.filter((b) => b.service === "blob")).toHaveLength(0);
  });
});

describe("a key that opens no account reaches nothing", () => {
  it.each([
    ["an unknown key", "an-unknown-key-that-is-long-enough-000000"],
    ["a customer key with one character changed", `${A.apiKey.slice(0, -1)}X`],
  ])("%s gets 401 and builds no client", async (_label, key) => {
    const res = await mcp(key, { method: "tools/call", params: { name: "blob-list", arguments: { containerName: "docs" } } });
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe("Invalid API key");
    expect(rec.built).toHaveLength(0);
    expect(rec.signed).toHaveLength(0);

    const up = await request(app).post("/upload").set("X-API-Key", key).attach("file", Buffer.from("hi"), "u.txt");
    expect(up.status).toBe(401);
    expect(rec.built).toHaveLength(0);
  });

  it("a frozen customer's key gets 401 once the map is applied, and the other customer is unaffected", async () => {
    await registry.applyMap(parseCustomerMap(mapText([mapEntry(A, { state: "frozen" }), mapEntry(B)], 2), 50, "kdc"));
    try {
      const frozen = await mcp(A.apiKey, { method: "tools/call", params: { name: "store-info", arguments: {} } });
      expect(frozen.status).toBe(401);
      expect(rec.built).toHaveLength(0);
      const other = await mcp(B.apiKey, { method: "tools/call", params: { name: "store-info", arguments: {} } });
      expect(JSON.parse(extractJsonRpcResponse(other).result.content[0].text).auth.accountName).toBe(B.account);
    } finally {
      await registry.applyMap(parseCustomerMap(mapText([mapEntry(A), mapEntry(B)], 3), 50, "kdc"));
    }
  });

  it("a removed customer's key gets 401", async () => {
    await registry.applyMap(parseCustomerMap(mapText([mapEntry(B)], 4), 50, "kdc"));
    try {
      const res = await mcp(A.apiKey, { method: "tools/call", params: { name: "store-info", arguments: {} } });
      expect(res.status).toBe(401);
      expect(rec.built).toHaveLength(0);
    } finally {
      await registry.applyMap(parseCustomerMap(mapText([mapEntry(A), mapEntry(B)], 5), 50, "kdc"));
    }
  });
});
