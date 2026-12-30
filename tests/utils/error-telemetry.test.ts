/**
 * Tests for src/utils/error-telemetry.ts.
 *
 * A blob that is not there is an answer: counted, never an exception. Any
 * other failure is a fault, recorded by its codes and status alone, never
 * with Azure's message, its request id or a blob's name.
 */

import { metrics, SpanStatusCode } from "@opentelemetry/api";
import {
  boundedCode,
  describeFailure,
  faultException,
  isNotFoundAnswer,
  recordToolFailure,
} from "../../src/utils/error-telemetry.js";
import { mapRestError } from "../../src/utils/errors.js";
import { _resetForTesting } from "../../src/utils/metrics.js";

/** Azure's own words for a missing blob, with its request id and time. */
const RAW_NOT_FOUND =
  "The specified blob does not exist.\nRequestId:6f1e2d3c-401e-0042-7a3b-1c2d3e000000\nTime:2026-12-29T10:00:00.0000000Z";

/** A RestError as @azure/core-client throws it. */
function restError(message: string, statusCode: number, code: string): Error & Record<string, unknown> {
  const err = new Error(message) as Error & Record<string, unknown>;
  err.name = "RestError";
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/** A span that records what is done to it. */
function fakeSpan() {
  return {
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    recordException: vi.fn(),
    end: vi.fn(),
  };
}

let counterAdd: ReturnType<typeof vi.fn>;

beforeEach(() => {
  _resetForTesting();
  counterAdd = vi.fn();
  vi.spyOn(metrics, "getMeter").mockReturnValue({
    createCounter: vi.fn(() => ({ add: counterAdd })),
  } as any);
});

afterEach(() => {
  _resetForTesting();
  vi.restoreAllMocks();
});

describe("boundedCode", () => {
  it("keeps one short word", () => {
    expect(boundedCode("BlobNotFound")).toBe("BlobNotFound");
    expect(boundedCode("REQUEST_SEND_ERROR")).toBe("REQUEST_SEND_ERROR");
  });

  it('gives "other" for anything else, and nothing for none', () => {
    expect(boundedCode("a code with spaces")).toBe("other");
    expect(boundedCode("x".repeat(65))).toBe("other");
    expect(boundedCode("")).toBeUndefined();
    expect(boundedCode(undefined)).toBeUndefined();
  });
});

describe("isNotFoundAnswer", () => {
  it("is true for BlobNotFound with HTTP 404", () => {
    expect(isNotFoundAnswer(mapRestError(restError(RAW_NOT_FOUND, 404, "BlobNotFound")))).toBe(true);
  });

  it("is false for any other failure, a missing container included", () => {
    expect(isNotFoundAnswer(mapRestError(restError("The specified container does not exist.", 404, "ContainerNotFound")))).toBe(false);
    expect(isNotFoundAnswer(mapRestError(restError("Server failed", 500, "InternalError")))).toBe(false);
    expect(isNotFoundAnswer(mapRestError(new Error("boom")))).toBe(false);
  });
});

describe("describeFailure", () => {
  it("names the structured code, the Azure code and the status alone", () => {
    expect(describeFailure(mapRestError(restError("Server failed\nRequestId:abc", 500, "InternalError")))).toBe(
      "backend InternalError (HTTP 500)",
    );
    expect(describeFailure(mapRestError(new Error("reports/q1/jane-doe.pdf is broken")))).toBe("backend");
  });
});

describe("faultException", () => {
  it("carries the Azure code as its type and no raw message, request id or name", () => {
    const err = restError("Server failed for reports/q1/jane-doe.pdf\nRequestId:6f1e2d3c\nTime:now", 500, "InternalError");
    const exception = faultException(err, mapRestError(err));

    expect(exception.name).toBe("InternalError");
    expect(exception.message).toBe("backend InternalError (HTTP 500)");
    const recorded = JSON.stringify(exception);
    expect(recorded).not.toContain("RequestId");
    expect(recorded).not.toContain("jane-doe");
    expect(recorded).not.toContain("Server failed");
  });

  it("keeps the stack's frames, so a fault can still be found in the code", () => {
    const err = restError("Server failed\nRequestId:6f1e2d3c", 500, "InternalError");
    const exception = faultException(err, mapRestError(err));

    expect(exception.stack?.startsWith("InternalError: backend InternalError (HTTP 500)\n    at ")).toBe(true);
    expect(exception.stack).toContain("error-telemetry.test.ts");
  });

  it("takes the error's name as its type when Azure gave no code", () => {
    const err = new TypeError("Cannot read properties of undefined (reading 'x')");
    expect(faultException(err, mapRestError(err)).name).toBe("TypeError");
    expect(faultException("thrown text", mapRestError("thrown text")).name).toBe("Error");
  });
});

describe("recordToolFailure", () => {
  it("counts a missing blob as an answer and records no exception", () => {
    const span = fakeSpan();
    const err = restError(RAW_NOT_FOUND, 404, "BlobNotFound");

    recordToolFailure(span as any, "blob-read", err, mapRestError(err));

    expect(span.recordException).not.toHaveBeenCalled();
    expect(span.setStatus).not.toHaveBeenCalled();
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.outcome", "not_found");
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.azure_code", "BlobNotFound");
    expect(counterAdd).toHaveBeenCalledWith(1, { tool: "blob-read", azure_code: "BlobNotFound" });
    expect(JSON.stringify(span.setAttribute.mock.calls)).not.toContain("RequestId");
  });

  it("records any other failure as a fault, by its codes and status", () => {
    const span = fakeSpan();
    const err = restError("Server failed\nRequestId:6f1e2d3c", 503, "ServerBusy");

    recordToolFailure(span as any, "blob-read", err, mapRestError(err));

    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: "backend ServerBusy (HTTP 503)" });
    expect(span.recordException).toHaveBeenCalledTimes(1);
    expect(span.recordException.mock.calls[0][0]).toMatchObject({ name: "ServerBusy", message: "backend ServerBusy (HTTP 503)" });
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.outcome", "error");
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.error_code", "backend");
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.azure_code", "ServerBusy");
    expect(span.setAttribute).toHaveBeenCalledWith("mcp.tool.status", 503);
    expect(counterAdd).not.toHaveBeenCalled();
    const recorded = JSON.stringify([span.setStatus.mock.calls, span.recordException.mock.calls, span.setAttribute.mock.calls]);
    expect(recorded).not.toContain("RequestId");
    expect(recorded).not.toContain("Server failed");
  });

  it("never throws when the span does", () => {
    const span = fakeSpan();
    span.setAttribute.mockImplementation(() => {
      throw new Error("span ended");
    });
    const err = restError("Server failed", 500, "InternalError");

    expect(() => recordToolFailure(span as any, "blob-read", err, mapRestError(err))).not.toThrow();
  });
});
