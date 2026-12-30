/**
 * What the telemetry records of a failed call: an answer or a fault, each by
 * bounded values alone.
 *
 * A blob that is not there (Azure's `BlobNotFound`, HTTP 404) is an answer:
 * a caller reading an optional file, or checking whether one is there, is
 * told "not found". The caller still gets the structured `not_found` error,
 * word for word as before (utils/errors). The telemetry counts it
 * (`mcp.tool.not_found`, by tool and Azure code) and marks the tool span with
 * its outcome; it records no exception and leaves the span's status unset.
 *
 * Every other failure is a fault: the span's status is ERROR and an exception
 * is recorded, described by its structured code, Azure code and HTTP status.
 * What cloud services see is codes, counts and bounded values: never Azure's
 * own message (which carries its request id and time), the error's message,
 * or a blob's name or path. The stack keeps its frames, without its first
 * line, which repeats the message. The server has no switch for full error
 * text in telemetry, so none is offered here; the caller's answer keeps the
 * full message.
 *
 * @module utils/error-telemetry
 */

import { SpanStatusCode, type Exception, type Span } from "@opentelemetry/api";
import type { StructuredError } from "./errors.js";
import { recordToolNotFound } from "./metrics.js";

/** Azure codes whose 404 is an answer, not a fault. */
const ANSWER_AZURE_CODES: ReadonlySet<string> = new Set(["BlobNotFound"]);

/** An Azure or Node error code as telemetry may carry it: one short word. */
const CODE_SHAPE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** A stack frame as V8 writes it: four spaces and "at". */
const STACK_FRAME = /^ {4}at /;

/** The code as telemetry may carry it: itself when it is one short word, else "other". */
export function boundedCode(code: string | undefined): string | undefined {
  if (code === undefined || code === "") return undefined;
  return CODE_SHAPE.test(code) ? code : "other";
}

/** Whether a failure is the answer "not found" (a blob that is not there), not a fault. */
export function isNotFoundAnswer(structured: StructuredError): boolean {
  return (
    structured.code === "not_found" &&
    structured.status === 404 &&
    structured.azureCode !== undefined &&
    ANSWER_AZURE_CODES.has(structured.azureCode)
  );
}

/**
 * A failure described by bounded values alone: its structured code, then its
 * Azure code and HTTP status where known, e.g. `backend InternalError (HTTP 500)`.
 */
export function describeFailure(structured: StructuredError): string {
  const azureCode = boundedCode(structured.azureCode);
  const status = structured.status !== null ? ` (HTTP ${structured.status})` : "";
  return `${structured.code}${azureCode ? ` ${azureCode}` : ""}${status}`;
}

/** The stack's frames alone, without the first line, which repeats the message. */
function stackFrames(err: unknown): string {
  if (!(err instanceof Error) || typeof err.stack !== "string") return "";
  return err.stack
    .split("\n")
    .filter((line) => STACK_FRAME.test(line))
    .join("\n");
}

/**
 * The exception a fault records: its type the Azure code (else the error's
 * name), its message the bounded description, and the stack's frames.
 */
export function faultException(err: unknown, structured: StructuredError): Exception {
  const name = err instanceof Error ? err.name : undefined;
  const type = boundedCode(structured.azureCode) ?? boundedCode(name) ?? "Error";
  const message = describeFailure(structured);
  const frames = stackFrames(err);
  return { name: type, message, stack: frames ? `${type}: ${message}\n${frames}` : `${type}: ${message}` };
}

/**
 * Record a failed tool call on its span: the answer "not found" counted, a
 * fault as an error with a bounded exception. Never throws.
 *
 * @param span - The tool call's span.
 * @param toolName - The tool's registered name.
 * @param err - What the handler threw.
 * @param structured - The structured error the caller is answered with.
 */
export function recordToolFailure(
  span: Span,
  toolName: string | undefined,
  err: unknown,
  structured: StructuredError,
): void {
  try {
    const azureCode = boundedCode(structured.azureCode);
    if (isNotFoundAnswer(structured)) {
      span.setAttribute("mcp.tool.outcome", "not_found");
      if (azureCode) span.setAttribute("mcp.tool.azure_code", azureCode);
      recordToolNotFound(toolName, azureCode ?? "other");
      return;
    }
    span.setAttribute("mcp.tool.outcome", "error");
    span.setAttribute("mcp.tool.error_code", structured.code);
    if (azureCode) span.setAttribute("mcp.tool.azure_code", azureCode);
    if (structured.status !== null) span.setAttribute("mcp.tool.status", structured.status);
    span.setStatus({ code: SpanStatusCode.ERROR, message: describeFailure(structured) });
    span.recordException(faultException(err, structured));
  } catch {
    // Never break the tool's answer for telemetry.
  }
}
