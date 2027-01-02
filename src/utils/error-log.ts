/**
 * Log attributes for a failure, by bounded values where Azure answered.
 *
 * An Azure error is logged by its structured code, Azure code and HTTP status,
 * never by Azure's own message, which carries its request id and time (stdout
 * is shipped to Log Analytics, and log records to the telemetry backend). Any
 * other error (a stream, busboy or Node error) is logged by its message, as
 * before.
 *
 * @module utils/error-log
 */

import { identityErrorKind, isRestError, mapRestError } from "./errors.js";
import { boundedCode } from "./error-telemetry.js";

/**
 * The attributes a log record carries for `err`.
 *
 * @param err - The caught error (any type).
 * @returns `{ errorCode, azureCode?, status? }` for an Azure error,
 *   `{ errorCode, identityError }` for a managed identity that could not get a
 *   token (by its kind, a literal, never its message, which can name the
 *   identity), else `{ error: <message> }`.
 */
export function errorLogAttributes(err: unknown): Record<string, string | number> {
  const identityKind = identityErrorKind(err);
  if (identityKind) {
    return { errorCode: "backend", identityError: identityKind };
  }
  if (isRestError(err)) {
    const structured = mapRestError(err);
    const azureCode = boundedCode(structured.azureCode);
    return {
      errorCode: structured.code,
      ...(azureCode ? { azureCode } : {}),
      ...(structured.status !== null ? { status: structured.status } : {}),
    };
  }
  return { error: err instanceof Error ? err.message : String(err) };
}
