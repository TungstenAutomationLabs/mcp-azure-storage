/**
 * A blob that is not there is an answer, not a fault, in the telemetry.
 *
 * The real blob tools, behind the real error wrapper, with Azure's SDK mocked:
 * a missing blob answers the caller word for word as v1.7.0 did (KD reads
 * `code: "not_found"`, and Azure's words as a fallback), and its span records
 * no exception and no error, only the outcome and a count. Any other storage
 * error is still a fault, recorded by its codes and status, never with
 * Azure's message, its request id or the blob's name.
 */

import { metrics, trace, SpanStatusCode } from "@opentelemetry/api";

const mockDownload = vi.fn();
const mockGetProperties = vi.fn();
const mockDelete = vi.fn();

vi.mock("@azure/storage-blob", () => {
  const blobClient = () => ({
    download: mockDownload,
    getProperties: mockGetProperties,
    delete: mockDelete,
    withVersion: vi.fn().mockImplementation(() => blobClient()),
  });
  return {
    StorageSharedKeyCredential: vi.fn().mockImplementation(function () { return {}; }),
    BlobServiceClient: vi.fn().mockImplementation(function () {
      return {
        getContainerClient: vi.fn().mockImplementation(function () {
          return {
            getBlobClient: vi.fn().mockImplementation(() => blobClient()),
            getBlockBlobClient: vi.fn().mockImplementation(() => blobClient()),
          };
        }),
      };
    }),
    generateBlobSASQueryParameters: vi.fn().mockReturnValue({ toString: () => "sv=2023-01-01&sig=fakesig" }),
    BlobSASPermissions: { parse: vi.fn().mockReturnValue({}) },
    ContainerSASPermissions: { parse: vi.fn().mockReturnValue({}) },
    SASProtocol: { HttpsAndHttp: "https,http", Https: "https" },
  };
});

import { createTestApp, mcpPost, toolCallRequest, extractJsonRpcResponse } from "../helpers/mcp-test-harness.js";
import { wrapToolErrorHandler } from "../../src/utils/errors.js";
import { registerBlobTools } from "../../src/tools/blob-tools.js";
import { _resetConfigForTesting, getStorageConfig } from "../../src/config.js";
import { _resetForTesting } from "../../src/utils/metrics.js";

/** A blob name that would be personal data in telemetry. */
const BLOB_NAME = "patients/jane-doe-passport.pdf";
const REQUEST_ID = "6f1e2d3c-401e-0042-7a3b-1c2d3e000000";

/** A RestError as @azure/core-client throws it, with Azure's own message. */
function restError(message: string, statusCode: number, code: string): Error & Record<string, unknown> {
  const err = new Error(`${message}\nRequestId:${REQUEST_ID}\nTime:2026-12-29T10:00:00.0000000Z`) as Error &
    Record<string, unknown>;
  err.name = "RestError";
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

const blobNotFound = () => restError("The specified blob does not exist.", 404, "BlobNotFound");

/** The answer v1.7.0 gave for a missing blob, as KD's adapters read it. */
const V170_NOT_FOUND_ANSWER = JSON.stringify({
  error: {
    code: "not_found",
    status: 404,
    azureCode: "BlobNotFound",
    message: `BlobNotFound: The specified blob does not exist.\nRequestId:${REQUEST_ID}\nTime:2026-12-29T10:00:00.0000000Z`,
    retryable: false,
  },
});

interface FakeSpan {
  name: string;
  setAttribute: ReturnType<typeof vi.fn>;
  setStatus: ReturnType<typeof vi.fn>;
  recordException: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
}

let spans: FakeSpan[];
let counterAdd: ReturnType<typeof vi.fn>;

function createApp() {
  return createTestApp((server) => {
    wrapToolErrorHandler(server);
    registerBlobTools(server, getStorageConfig());
  });
}

/** Call a tool and give its error text (the call must fail). */
async function failedCallText(tool: string, args: Record<string, unknown>): Promise<string> {
  const res = await mcpPost(createApp(), toolCallRequest(tool, args));
  const body = extractJsonRpcResponse(res);
  expect(body.result.isError).toBe(true);
  expect(body.result.content).toHaveLength(1);
  return body.result.content[0].text as string;
}

/** Everything the tool's span was given, as text. */
function spanText(span: FakeSpan): string {
  return JSON.stringify([span.setAttribute.mock.calls, span.setStatus.mock.calls, span.recordException.mock.calls]);
}

beforeEach(() => {
  _resetConfigForTesting();
  _resetForTesting();
  mockDownload.mockReset();
  mockGetProperties.mockReset();
  mockDelete.mockReset();
  spans = [];
  vi.spyOn(trace, "getTracer").mockReturnValue({
    startActiveSpan: (name: string, _options: unknown, fn: (span: FakeSpan) => unknown) => {
      const span: FakeSpan = { name, setAttribute: vi.fn(), setStatus: vi.fn(), recordException: vi.fn(), end: vi.fn() };
      spans.push(span);
      return fn(span);
    },
  } as any);
  counterAdd = vi.fn();
  vi.spyOn(metrics, "getMeter").mockReturnValue({ createCounter: vi.fn(() => ({ add: counterAdd })) } as any);
});

afterEach(() => {
  _resetForTesting();
  vi.restoreAllMocks();
});

describe("a blob that is not there is an answer", () => {
  const cases: Array<[string, () => void, Record<string, unknown>]> = [
    ["blob-read", () => mockDownload.mockRejectedValue(blobNotFound()), { containerName: "kd-pages", blobName: BLOB_NAME }],
    ["blob-head", () => mockGetProperties.mockRejectedValue(blobNotFound()), { containerName: "kd-pages", blobName: BLOB_NAME }],
    ["blob-delete", () => mockDelete.mockRejectedValue(blobNotFound()), { containerName: "kd-pages", blobName: BLOB_NAME }],
  ];

  it.each(cases)("%s answers word for word as v1.7.0 did", async (tool, fail, args) => {
    fail();
    expect(await failedCallText(tool, args)).toBe(V170_NOT_FOUND_ANSWER);
  });

  it.each(cases)("%s records no exception and no error, only the outcome and a count", async (tool, fail, args) => {
    fail();
    await failedCallText(tool, args);

    expect(spans).toHaveLength(1);
    const [span] = spans;
    expect(span.name).toBe(`tool:${tool}`);
    expect(span.recordException).not.toHaveBeenCalled();
    expect(span.setStatus).not.toHaveBeenCalledWith(expect.objectContaining({ code: SpanStatusCode.ERROR }));
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.outcome", "not_found");
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.azure_code", "BlobNotFound");
    expect(span.end).toHaveBeenCalledTimes(1);
    expect(counterAdd).toHaveBeenCalledWith(1, { tool, azure_code: "BlobNotFound" });

    const recorded = spanText(span);
    expect(recorded).not.toContain(REQUEST_ID);
    expect(recorded).not.toContain("does not exist");
    expect(recorded).not.toContain("jane-doe");
  });
});

describe("any other storage error is still a fault, by its code", () => {
  const faults: Array<[string, Error, string, number]> = [
    ["a server error", restError("Operation could not be completed within the specified time.", 500, "OperationTimedOut"), "backend", 500],
    ["a refusal", restError("This request is not authorized to perform this operation.", 403, "AuthorizationFailure"), "forbidden", 403],
    ["a missing container", restError("The specified container does not exist.", 404, "ContainerNotFound"), "not_found", 404],
  ];

  it.each(faults)("%s answers the caller as before", async (_what, err, code, status) => {
    mockDownload.mockRejectedValue(err);
    const answer = JSON.parse(await failedCallText("blob-read", { containerName: "kd-pages", blobName: BLOB_NAME }));

    expect(answer.error.code).toBe(code);
    expect(answer.error.status).toBe(status);
    expect(answer.error.azureCode).toBe(err.code);
    expect(answer.error.message).toContain(REQUEST_ID);
  });

  it.each(faults)("%s records an error and an exception named by its codes and status alone", async (_what, err, code, status) => {
    mockDownload.mockRejectedValue(err);
    await failedCallText("blob-read", { containerName: "kd-pages", blobName: BLOB_NAME });

    const [span] = spans;
    const description = `${code} ${String(err.code)} (HTTP ${status})`;
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: description });
    expect(span.recordException).toHaveBeenCalledTimes(1);
    expect(span.recordException.mock.calls[0][0]).toMatchObject({ name: err.code, message: description });
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.outcome", "error");
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.error_code", code);
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.azure_code", err.code);
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.status", status);
    expect(counterAdd).not.toHaveBeenCalled();

    const recorded = spanText(span);
    expect(recorded).not.toContain(REQUEST_ID);
    expect(recorded).not.toContain("specified");
    expect(recorded).not.toContain("jane-doe");
  });
});

describe("a call that succeeds", () => {
  it("marks its span ok", async () => {
    mockGetProperties.mockResolvedValue({ contentLength: 3, contentType: "text/plain", etag: "x", metadata: {} });
    const res = await mcpPost(createApp(), toolCallRequest("blob-head", { containerName: "kd-pages", blobName: "a.txt" }));

    expect(extractJsonRpcResponse(res).result.isError).toBeUndefined();
    const [span] = spans;
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.outcome", "ok");
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.recordException).not.toHaveBeenCalled();
  });
});
