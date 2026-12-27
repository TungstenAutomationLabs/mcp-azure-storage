/**
 * Integration tests for the request path as server.ts mounts it, against
 * Azurite, without a customer map: the API key middleware, the POST /mcp
 * handler and the POST /upload route reach the server's own account, as in
 * v1.5.1.
 *
 * Prerequisites: Azurite running and the CI environment (see ci.yml);
 * run with `npm run test:integration`.
 */

import express from "express";
import request from "supertest";
import { BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { apiKeyAuth } from "../../src/middleware/api-key.js";
import { createMcpPostHandler } from "../../src/mcp-server.js";
import { createUploadHandler, createUploadSizeGuard } from "../../src/upload-route.js";
import { extractToolJson } from "../helpers/mcp-test-harness.js";

const SKIP = !process.env.TEST_INTEGRATION;

describe.skipIf(SKIP)("request routes integration (Azurite, no customer map)", () => {
  const containerName = `test-routes-${Date.now()}`;
  let app: express.Express;
  let blobServiceClient: BlobServiceClient;
  const key = () => process.env.MCP_API_KEY!;

  beforeAll(async () => {
    const credential = new StorageSharedKeyCredential(
      process.env.AZURE_STORAGE_ACCOUNT_NAME!,
      process.env.AZURE_STORAGE_ACCOUNT_KEY!,
    );
    blobServiceClient = new BlobServiceClient(process.env.AZURE_BLOB_SERVICE_URL!, credential);
    await blobServiceClient.getContainerClient(containerName).createIfNotExists();

    app = express();
    app.use(express.json({ limit: "10mb" }));
    app.use("/mcp", apiKeyAuth);
    app.post("/mcp", createMcpPostHandler({ version: "test", disabledToolNames: new Set() }));
    app.post("/upload", apiKeyAuth, createUploadSizeGuard(10 * 1024 * 1024), createUploadHandler(10 * 1024 * 1024));
  });

  afterAll(async () => {
    try {
      await blobServiceClient.getContainerClient(containerName).deleteIfExists();
    } catch {
      /* best-effort cleanup */
    }
  });

  it("POST /upload streams a file into the server's own account", async () => {
    const res = await request(app)
      .post("/upload")
      .set("X-API-Key", key())
      .field("containerName", containerName)
      .field("blobName", "routes/hello.txt")
      .attach("file", Buffer.from("hello from the upload route"), "hello.txt");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, containerName, blobName: "routes/hello.txt" });

    const download = await blobServiceClient.getContainerClient(containerName).getBlobClient("routes/hello.txt").downloadToBuffer();
    expect(download.toString("utf8")).toBe("hello from the upload route");
  });

  it("POST /mcp reads the uploaded blob back through blob-read", async () => {
    const res = await request(app)
      .post("/mcp")
      .set("Content-Type", "application/json")
      .set("Accept", "application/json, text/event-stream")
      .set("X-API-Key", key())
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "blob-read", arguments: { containerName, blobName: "routes/hello.txt" } },
      });
    expect(res.status).toBe(200);
    const data = extractToolJson(res);
    expect(Buffer.from(data.contentBase64, "base64").toString("utf8")).toBe("hello from the upload route");
  });

  it("store-info answers the server's own account", async () => {
    const res = await request(app)
      .post("/mcp")
      .set("Content-Type", "application/json")
      .set("Accept", "application/json, text/event-stream")
      .set("X-API-Key", key())
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "store-info", arguments: {} } });
    expect(extractToolJson(res).auth.accountName).toBe(process.env.AZURE_STORAGE_ACCOUNT_NAME);
  });

  it("refuses a wrong key with 403 (no customer map)", async () => {
    const res = await request(app).post("/upload").set("X-API-Key", "wrong").attach("file", Buffer.from("x"), "x.txt");
    expect(res.status).toBe(403);
  });
});
