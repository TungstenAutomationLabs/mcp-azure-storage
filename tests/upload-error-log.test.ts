/**
 * POST /upload logs an Azure error by its codes and status, never by Azure's
 * own message (its request id and time), and answers the client by the
 * structured code and a fixed sentence for it.
 */

import express from "express";
import supertest from "supertest";

const mockUploadStream = vi.fn();

vi.mock("@azure/storage-blob", () => ({
  BlobServiceClient: vi.fn().mockImplementation(function () {
    return {
      getContainerClient: vi.fn().mockReturnValue({
        getBlockBlobClient: vi.fn().mockReturnValue({ uploadStream: mockUploadStream, setMetadata: vi.fn() }),
      }),
    };
  }),
  StorageSharedKeyCredential: vi.fn().mockImplementation(function () { return {}; }),
  generateBlobSASQueryParameters: vi.fn().mockReturnValue({ toString: () => "sv=2023-01-01&sig=fakesas" }),
  BlobSASPermissions: { parse: vi.fn().mockReturnValue({}) },
  ContainerSASPermissions: { parse: vi.fn().mockReturnValue({}) },
  SASProtocol: { HttpsAndHttp: "https,http", Https: "https" },
}));

const mockLogError = vi.fn();
vi.mock("../src/utils/otel-logger.js", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: (...args: unknown[]) => mockLogError(...args),
}));

import { createUploadHandler } from "../src/upload-route.js";
import { serverAccount, setRequestAccount } from "../src/accounts/request-account.js";
import { _resetConfigForTesting } from "../src/config.js";

const REQUEST_ID = "6f1e2d3c-401e-0042-7a3b-1c2d3e000000";
const AZURE_MESSAGE = `The specified container does not exist.\nRequestId:${REQUEST_ID}\nTime:2026-12-29T10:00:00.0000000Z`;

function createApp(): express.Express {
  const app = express();
  app.post(
    "/upload",
    (_req, res, next) => {
      setRequestAccount(res, serverAccount());
      next();
    },
    createUploadHandler(1024 * 1024),
  );
  return app;
}

beforeEach(() => {
  _resetConfigForTesting();
  mockLogError.mockReset();
  mockUploadStream.mockReset();
  const err = new Error(AZURE_MESSAGE) as Error & Record<string, unknown>;
  err.name = "RestError";
  err.statusCode = 404;
  err.code = "ContainerNotFound";
  mockUploadStream.mockRejectedValue(err);
});

describe("POST /upload with an Azure error", () => {
  it("logs it by its codes and status, never Azure's message", async () => {
    const res = await supertest(createApp())
      .post("/upload")
      .field("containerName", "kd-missing")
      .field("blobName", "patients/jane-doe.pdf")
      .attach("file", Buffer.from("hi"), "jane-doe.pdf");

    expect(res.status).toBe(500);
    expect(mockLogError).toHaveBeenCalled();
    for (const [message, attributes] of mockLogError.mock.calls) {
      expect(message).toMatch(/^Upload (stream )?error/);
      expect(attributes).toMatchObject({ errorCode: "not_found", azureCode: "ContainerNotFound", status: 404 });
      expect(attributes).not.toHaveProperty("error");
      expect(JSON.stringify(attributes)).not.toContain(REQUEST_ID);
    }
  });

  it("answers the client by the structured code and a fixed sentence, never Azure's message", async () => {
    const res = await supertest(createApp())
      .post("/upload")
      .field("containerName", "kd-missing")
      .field("blobName", "a.txt")
      .attach("file", Buffer.from("hi"), "a.txt");

    expect(res.status).toBe(500);
    expect(res.body.code).toBe("not_found");
    expect(res.body.error).toBe("The container does not exist.");
    expect(JSON.stringify(res.body)).not.toContain(REQUEST_ID);
  });

  it("answers a managed identity that could not get a token by its kind alone", async () => {
    const err = new Error("ManagedIdentityCredential: synthetic failure for client 00000000-0000-0000-0000-00000000c1d0");
    err.name = "CredentialUnavailableError";
    mockUploadStream.mockRejectedValue(err);
    const res = await supertest(createApp())
      .post("/upload")
      .field("containerName", "docs")
      .field("blobName", "a.txt")
      .attach("file", Buffer.from("hi"), "a.txt");

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      code: "backend",
      error: "The server's managed identity could not get a token for Azure Storage (CredentialUnavailableError).",
    });
    expect(JSON.stringify(res.body)).not.toContain("00000000");
    for (const [, attributes] of mockLogError.mock.calls) {
      expect(attributes).toMatchObject({ errorCode: "backend", identityError: "CredentialUnavailableError" });
      expect(JSON.stringify(attributes)).not.toContain("00000000");
    }
  });
});
