/**
 * Managed identity mode (AZURE_USE_MANAGED_IDENTITY=true) with no account key.
 *
 * The requests go through the real API key middleware, the real POST /mcp
 * handler (a fresh MCP server per request) and the real /upload route. The
 * Azure SDK's service clients are replaced by recorders that see the address
 * and credential each client is built with, and ask that credential for a
 * token as the SDK's pipeline does; `@azure/identity` is a stand-in, so no
 * token endpoint is called. Checked: every tool registers and is listed with
 * no key; blob, queue, table and file share calls and every resource are
 * served with the server's one managed identity credential; no key
 * credential is ever made; one credential serves every request; a tool that
 * signs a link answers a structured error and nothing else is affected.
 */

const env = vi.hoisted(() => {
  const names = ["AZURE_USE_MANAGED_IDENTITY", "AZURE_STORAGE_ACCOUNT_KEY", "AZURE_CLIENT_ID", "NODE_ENV"] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]])) as Record<(typeof names)[number], string | undefined>;
  // Set before any module reads the configuration.
  process.env.AZURE_USE_MANAGED_IDENTITY = "true";
  delete process.env.AZURE_STORAGE_ACCOUNT_KEY;
  process.env.AZURE_CLIENT_ID = "00000000-0000-0000-0000-00000000c1d0";
  process.env.NODE_ENV = "production";
  return { names, saved };
});

const rec = vi.hoisted(() => {
  /** Every client a request built: its service, address, credential and options. */
  const built: Array<{ service: string; url: string; credential: unknown; options: unknown }> = [];
  /** Every shared key credential made, by package. */
  const keyCredentials: string[] = [];
  const SCOPE = "https://storage.azure.com/.default";

  /** Sign in as the SDK's pipeline does: a token credential is asked for a token. */
  async function signIn(credential: unknown): Promise<void> {
    const c = credential as { getToken?: (s: string) => Promise<unknown> } | null;
    if (!c || typeof c.getToken !== "function") throw new Error("not a token credential");
    await c.getToken(SCOPE);
  }

  /** A stand-in for any SDK object (as in account-isolation.test.ts), with some members given. */
  function fake(given: Record<string, unknown> = {}): any {
    const target = function () { /* stand-in */ };
    const proxy: any = new Proxy(target, {
      get(_t, prop) {
        if (typeof prop === "string" && prop in given) return given[prop];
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

  /** A service client stand-in that records itself; `members` answer some calls, signed in. */
  function recorder(service: string, members: (credential: unknown) => Record<string, unknown> = () => ({})) {
    return function (url: string, ...rest: unknown[]) {
      // TableClient(url, tableName, credential, options); the others (url, credential, options).
      const [credential, options] = service === "table-entity" ? [rest[1], rest[2]] : [rest[0], rest[1]];
      built.push({ service, url, credential, options });
      return fake(members(credential));
    };
  }

  function keyCredential(pkg: string, Real: new (a: string, b: string) => unknown) {
    return function (name: string, key: string) {
      keyCredentials.push(pkg);
      return new Real(name, key);
    };
  }

  const identity = {
    getToken: vi.fn(async () => ({ token: "synthetic-token", expiresOnTimestamp: Date.now() + 3_600_000 })),
    ManagedIdentityCredential: vi.fn(),
    DefaultAzureCredential: vi.fn(),
  };
  identity.ManagedIdentityCredential.mockImplementation(function () { return { getToken: identity.getToken }; });

  return { built, keyCredentials, signIn, fake, recorder, keyCredential, identity };
});

vi.mock("@azure/identity", () => ({
  ManagedIdentityCredential: rec.identity.ManagedIdentityCredential,
  DefaultAzureCredential: rec.identity.DefaultAzureCredential,
}));
vi.mock("@azure/storage-blob", async (importOriginal) => {
  const real = await importOriginal<typeof import("@azure/storage-blob")>();
  return {
    ...real,
    StorageSharedKeyCredential: vi.fn(rec.keyCredential("blob", real.StorageSharedKeyCredential)),
    BlobServiceClient: vi.fn(rec.recorder("blob", (credential) => ({
      getUserDelegationKey: async (startsOn: Date, expiresOn: Date) => {
        await rec.signIn(credential);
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
      listContainers: () => ({
        async *[Symbol.asyncIterator]() {
          await rec.signIn(credential);
          yield { name: "docs" };
        },
      }),
      getContainerClient: () => rec.fake({
        exists: async () => { await rec.signIn(credential); return true; },
        getBlockBlobClient: () => rec.fake({
          uploadStream: async (stream: NodeJS.ReadableStream) => {
            await rec.signIn(credential);
            for await (const _chunk of stream as AsyncIterable<unknown>) { /* drain */ }
            return {};
          },
        }),
      }),
    }))),
  };
});
vi.mock("@azure/storage-queue", async (importOriginal) => {
  const real = await importOriginal<typeof import("@azure/storage-queue")>();
  return {
    ...real,
    StorageSharedKeyCredential: vi.fn(rec.keyCredential("queue", real.StorageSharedKeyCredential)),
    QueueServiceClient: vi.fn(rec.recorder("queue", (credential) => ({
      getQueueClient: () => rec.fake({
        sendMessage: async () => {
          await rec.signIn(credential);
          return { messageId: "m1", expiresOn: new Date(0), insertedOn: new Date(0), nextVisibleOn: new Date(0), popReceipt: "p1" };
        },
      }),
    }))),
  };
});
vi.mock("@azure/storage-file-share", async (importOriginal) => {
  const real = await importOriginal<typeof import("@azure/storage-file-share")>();
  return {
    ...real,
    StorageSharedKeyCredential: vi.fn(rec.keyCredential("file", real.StorageSharedKeyCredential)),
    ShareServiceClient: vi.fn(rec.recorder("file")),
  };
});
vi.mock("@azure/data-tables", async (importOriginal) => {
  const real = await importOriginal<typeof import("@azure/data-tables")>();
  return {
    ...real,
    AzureNamedKeyCredential: vi.fn(rec.keyCredential("table", real.AzureNamedKeyCredential)),
    TableServiceClient: vi.fn(rec.recorder("table")),
    TableClient: vi.fn(rec.recorder("table-entity")),
  };
});
vi.mock("../src/utils/otel-logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

import express from "express";
import request from "supertest";
import { createApiKeyAuth } from "../src/middleware/api-key.js";
import { createMcpPostHandler } from "../src/mcp-server.js";
import { createUploadHandler, createUploadSizeGuard } from "../src/upload-route.js";
import { _resetConfigForTesting, getStorageConfig } from "../src/config.js";
import { _resetIdentityCredentialForTesting, storageIdentityCredential } from "../src/utils/identity-credential.js";
import { KNOWN_TOOLS } from "../src/utils/metrics.js";
import { extractJsonRpcResponse } from "./helpers/mcp-test-harness.js";

const SERVER_KEY = process.env.MCP_API_KEY as string;

/** The tools that sign a link: with no key, signed with a user delegation key (SAS_SIGNING=auto). */
const SIGNING_TOOLS = ["blob-get-sas-url", "blob-get-container-sas", "util-refresh-blob-sas", "util-refresh-container-sas"];

const RESOURCES = [
  "azure-blob:///containers",
  "azure-fileshare:///shares",
  "azure-queue:///queues",
  "azure-queue:///queues/jobs/properties",
  "azure-table:///tables",
  "azure-table:///tables/tbl/entities/p/r",
];

let app: express.Express;

function buildApp(): express.Express {
  const built = express();
  built.use(express.json({ limit: "10mb" }));
  const auth = createApiKeyAuth();
  built.use("/mcp", auth);
  built.post("/mcp", createMcpPostHandler({ version: "test", disabledToolNames: new Set() }));
  built.post("/upload", auth, createUploadSizeGuard(1024 * 1024), createUploadHandler(1024 * 1024));
  return built;
}

beforeAll(() => {
  _resetConfigForTesting();
  _resetIdentityCredentialForTesting();
  app = buildApp();
});

afterAll(() => {
  for (const name of env.names) {
    const value = env.saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  _resetConfigForTesting();
  _resetIdentityCredentialForTesting();
});

beforeEach(() => {
  rec.built.length = 0;
});

function mcp(body: Record<string, unknown>) {
  return request(app)
    .post("/mcp")
    .set("Content-Type", "application/json")
    .set("Accept", "application/json, text/event-stream")
    .set("X-API-Key", SERVER_KEY)
    .send({ jsonrpc: "2.0", id: 1, ...body });
}

async function callTool(name: string, args: Record<string, unknown>) {
  const res = await mcp({ method: "tools/call", params: { name, arguments: args } });
  expect(res.status).toBe(200);
  return extractJsonRpcResponse(res).result as { isError?: boolean; content: Array<{ text: string }> };
}

/** Every client built so far signed in with the server's one managed identity credential. */
function expectIdentityOnly(): void {
  expect(rec.built.length).toBeGreaterThan(0);
  for (const b of rec.built) {
    expect(b.credential, `${b.service} client credential`).toBe(storageIdentityCredential());
  }
  expect(rec.keyCredentials, "no shared key credential made").toEqual([]);
}

describe("managed identity with no account key", () => {
  it("starts: the configuration has no key and uses the identity", () => {
    const config = getStorageConfig();
    expect(config.useManagedIdentity).toBe(true);
    expect(config.accountKey).toBe("");
  });

  it("lists every tool: registration needs no key", async () => {
    const res = await mcp({ method: "tools/list", params: {} });
    expect(res.status).toBe(200);
    const names = extractJsonRpcResponse(res).result.tools.map((t: { name: string }) => t.name);
    expect(new Set(names)).toEqual(new Set(KNOWN_TOOLS));
    // The queue, table and file share clients are built at registration (the
    // blob client on a blob tool's first call), each with the identity.
    const services = new Set(rec.built.map((b) => b.service));
    for (const s of ["queue", "table", "file"]) expect(services.has(s), `${s} client built`).toBe(true);
    expectIdentityOnly();
    // Nothing signed in yet: registration asks for no token.
    expect(rec.identity.ManagedIdentityCredential).not.toHaveBeenCalled();
  });

  it("serves a blob call with the identity: the user-assigned identity AZURE_CLIENT_ID names, alone", async () => {
    const result = await callTool("blob-container-exists", { containerName: "docs" });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual({ exists: true });
    expect(rec.built.some((b) => b.service === "blob")).toBe(true);
    expectIdentityOnly();
    // The process's first token request made the real credential (NODE_ENV=production).
    expect(rec.identity.ManagedIdentityCredential).toHaveBeenCalledTimes(1);
    expect(rec.identity.ManagedIdentityCredential).toHaveBeenCalledWith({ clientId: "00000000-0000-0000-0000-00000000c1d0" });
    expect(rec.identity.DefaultAzureCredential).not.toHaveBeenCalled();
  });

  it("serves a queue call with the identity", async () => {
    const result = await callTool("queue-send-message", { queueName: "jobs", message: "hello" });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text).messageId).toBe("m1");
    expectIdentityOnly();
  });

  it("builds table clients with the identity", async () => {
    await callTool("table-entity-query", { tableName: "tbl" });
    expect(rec.built.some((b) => b.service === "table-entity")).toBe(true);
    expectIdentityOnly();
  });

  it("builds file share clients with the identity and the backup intent Azure Files requires", async () => {
    await callTool("fileshare-read-file", { shareName: "share", directoryPath: "dir", fileName: "f.txt" });
    const files = rec.built.filter((b) => b.service === "file");
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(f.options).toEqual({ fileRequestIntent: "backup" });
    expectIdentityOnly();
  });

  it.each(RESOURCES)("serves resource %s with the identity", async (uri) => {
    const res = await mcp({ method: "resources/read", params: { uri } });
    expect(res.status).toBe(200);
    expectIdentityOnly();
  });

  it("streams an upload with the identity", async () => {
    const res = await request(app)
      .post("/upload")
      .set("X-API-Key", SERVER_KEY)
      .field("containerName", "docs")
      .field("blobName", "a.txt")
      .attach("file", Buffer.from("hello"), "a.txt");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expectIdentityOnly();
  });

  it.each(SIGNING_TOOLS)("%s signs with a user delegation key, fetched with the identity, and no key", async (tool) => {
    const args = tool.includes("container")
      ? { containerName: "docs", expiryHours: 1 }
      : { containerName: "docs", blobName: "a.txt", expiryHours: 1 };
    const result = await callTool(tool, args);
    expect(result.isError, result.content[0].text).toBeFalsy();
    const data = JSON.parse(result.content[0].text);
    const sas = new URLSearchParams(data.sasToken);
    expect(sas.get("skoid")).toBe("11111111-1111-1111-1111-111111111111");
    expect(sas.get("sig")).toBeTruthy();
    expect(rec.keyCredentials).toEqual([]);
  });

  it("blob-read with returnUrl signs the same way", async () => {
    const result = await callTool("blob-read", { containerName: "docs", blobName: "a.txt", returnUrl: true, sasExpiryHours: 1 });
    expect(result.isError, result.content[0].text).toBeFalsy();
    expect(new URL(JSON.parse(result.content[0].text).url).searchParams.get("skoid")).toBeTruthy();
    expect(rec.keyCredentials).toEqual([]);
  });

  describe("when the identity cannot get a token", () => {
    const CLIENT_ID = "00000000-0000-0000-0000-00000000c1d0";
    function refusal(): Error {
      const err = new Error(`ManagedIdentityCredential: synthetic failure for client ${CLIENT_ID} at http://169.254.169.254`);
      err.name = "CredentialUnavailableError";
      return err;
    }
    const SAFE = "The server's managed identity could not get a token for Azure Storage (CredentialUnavailableError).";

    it("a tool answers backend with the error's kind alone", async () => {
      rec.identity.getToken.mockRejectedValueOnce(refusal());
      const result = await callTool("blob-container-exists", { containerName: "docs" });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).error).toEqual({ code: "backend", status: null, message: SAFE, retryable: false });
      expect(result.content[0].text).not.toContain(CLIENT_ID);
    });

    it("a resource read answers the same caller-safe message, never the error's own", async () => {
      rec.identity.getToken.mockRejectedValueOnce(refusal());
      const res = await mcp({ method: "resources/read", params: { uri: "azure-blob:///containers" } });
      const rpc = extractJsonRpcResponse(res);
      expect(rpc.error.message).toContain(SAFE);
      expect(JSON.stringify(rpc)).not.toContain(CLIENT_ID);
      expect(JSON.stringify(rpc)).not.toContain("169.254");
    });

    it("the next request signs in and is served", async () => {
      const res = await mcp({ method: "resources/read", params: { uri: "azure-blob:///containers" } });
      expect(JSON.parse(extractJsonRpcResponse(res).result.contents[0].text)).toEqual([{ name: "docs", index: 1 }]);
    });
  });

  it("store-info reports managed identity", async () => {
    const result = await callTool("store-info", { format: "json" });
    expect(JSON.parse(result.content[0].text).auth.mode).toBe("managed_identity");
  });

  it("uses one credential, made once, for every request", async () => {
    rec.identity.ManagedIdentityCredential.mockClear();
    rec.identity.getToken.mockClear();
    const before = storageIdentityCredential();
    for (let i = 0; i < 5; i++) {
      await callTool("blob-container-exists", { containerName: "docs" });
      await callTool("queue-send-message", { queueName: "jobs", message: `m${i}` });
    }
    expect(storageIdentityCredential()).toBe(before);
    for (const b of rec.built) expect(b.credential).toBe(before);
    // The real credential was made on the first token request of the process,
    // before this test; every request since reused it (it keeps its token).
    expect(rec.identity.ManagedIdentityCredential).not.toHaveBeenCalled();
    expect(rec.identity.getToken).toHaveBeenCalledTimes(10);
  });

});

describe("managed identity and a key both set", () => {
  beforeAll(() => {
    process.env.AZURE_STORAGE_ACCOUNT_KEY = Buffer.from("synthetic server account key").toString("base64");
    _resetConfigForTesting();
    app = buildApp();
  });

  afterAll(() => {
    delete process.env.AZURE_STORAGE_ACCOUNT_KEY;
    _resetConfigForTesting();
  });

  it("reaches storage with the identity and signs links with the key", async () => {
    rec.keyCredentials.length = 0;
    const exists = await callTool("blob-container-exists", { containerName: "docs" });
    expect(exists.isError).toBeFalsy();
    for (const b of rec.built) expect(b.credential).toBe(storageIdentityCredential());
    expect(rec.keyCredentials).toEqual([]);

    const link = await callTool("blob-get-sas-url", { containerName: "docs", blobName: "a.txt" });
    expect(link.isError).toBeFalsy();
    expect(new URL(JSON.parse(link.content[0].text).url).searchParams.get("sig")).toBeTruthy();
    expect(rec.keyCredentials).toEqual(["blob"]);

    const info = await callTool("store-info", { format: "json" });
    expect(JSON.parse(info.content[0].text).auth.mode).toBe("dual");
  });
});
