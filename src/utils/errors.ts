/**
 * Structured error mapping for MCP tool responses.
 *
 * Every tool handler is wrapped by the error interceptor applied via
 * {@link wrapToolErrorHandler}. When a handler throws, the error is
 * converted to a {@link StructuredError} and re-thrown as
 * `new Error(JSON.stringify({ error: <payload> }))` so the MCP SDK
 * surfaces it as `isError: true` with a single text content item
 * containing the JSON string.
 *
 * Consumers parse the text to get a machine-readable error with a fixed
 * `code` discriminator, HTTP status, retryability flag, and optional
 * context-specific fields.
 *
 * @module utils/errors
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { trace, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { maybeScrubBlobName, maybeScrubContainerName, REDACTED_PLACEHOLDER } from "./pii-scrubber.js";
import { recordToolFailure } from "./error-telemetry.js";
import { DelegationKeyUnavailableError, delegationKeyMessage } from "./delegation-key-error.js";

// ── Structured error shape ───────────────────────────────────────────────────

/**
 * Fixed set of error codes returned by all tools.
 *
 * Each code maps to a specific category of failure with well-defined
 * semantics for retry, resolution, and extra fields.
 */
export type ErrorCode =
  | "not_found"
  | "already_exists"
  | "lease_lost"
  | "immutable"
  | "archived"
  | "too_large"
  | "rate_limited"
  | "invalid"
  | "forbidden"
  | "delegation_key_unavailable"
  | "backend";

/**
 * The structured error payload embedded in every `isError: true` response.
 */
export interface StructuredError {
  /** Fixed discriminator from the {@link ErrorCode} union. */
  code: ErrorCode;
  /** HTTP status code from the Azure REST response, or `null` for non-HTTP errors. */
  status: number | null;
  /** The Azure-specific error code string (e.g. "BlobNotFound"), when available. */
  azureCode?: string;
  /** Human-readable message. Starts with the Azure code when known. */
  message: string;
  /** Whether the caller should retry the same request. */
  retryable: boolean;
  /** ISO 8601 timestamp when the immutability policy expires (immutable errors only). */
  immutableUntil?: string;
  /** Current rehydration status (archived errors only). */
  archiveStatus?: string;
  /** Maximum allowed size in bytes (too_large errors only). */
  maxBytes?: number;
  /** Seconds to wait before retrying (rate_limited errors only). */
  retryAfterSeconds?: number;
  /** The invalid parameter/field name (invalid errors only). */
  field?: string;
  /** Any additional context not covered by the typed fields. */
  additional?: Record<string, unknown>;
}

// ── SAS / secret sanitisation ────────────────────────────────────────────────

/**
 * Sensitive query parameter names found in Azure SAS tokens.
 * Values are replaced with `<redacted>` in error messages.
 */
const SENSITIVE_PARAMS = ["sig", "se", "sp", "sr", "sk"];

/**
 * Pattern matching Azure Storage URLs in error messages.
 * Captures URLs like https://account.blob.core.windows.net/container/blob/path?query
 * and Azurite URLs like http://127.0.0.1:10000/devstoreaccount1/container/blob/path?query.
 *
 * Uses `[^\s]+` to consume the entire URL including entity key parentheses
 * and quotes (e.g. `MyTable(PartitionKey='x',RowKey='y')`) up to the next
 * whitespace character.
 */
const AZURE_URL_PATTERN =
  /https?:\/\/[^\s]+\.(blob|queue|table|file)\.core\.windows\.net\/[^\s]*/gi;
const AZURITE_URL_PATTERN =
  /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/[^\s]*/gi;

/**
 * Scrub an Azure Storage URL found in an error message.
 * Keeps scheme + host + resource name, removes everything after.
 */
function scrubUrlInMessage(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/").filter((s) => s.length > 0);

    // Azurite: first segment is account name, second is resource
    const hostname = parsed.hostname.toLowerCase();
    const isAzurite =
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "[::1]" ||
      hostname.startsWith("127.");

    if (isAzurite) {
      if (segments.length < 2) return url;
      return `${parsed.protocol}//${parsed.host}/${segments[0]}/${segments[1]}`;
    }

    // Production Azure: first segment is resource name
    if (segments.length < 1) return url;
    // Strip entity keys from table names
    let resourceName = segments[0];
    const parenIdx = resourceName.indexOf("(");
    if (parenIdx > 0) resourceName = resourceName.slice(0, parenIdx);
    return `${parsed.protocol}//${parsed.host}/${resourceName}`;
  } catch {
    return url;
  }
}

/**
 * Strip SAS signatures, sensitive query parameters, and Azure Storage
 * blob paths from a message.
 *
 * Matches `param=value` patterns in query strings and replaces the value
 * portion with `<redacted>`. Also scrubs Azure Storage URLs to remove
 * blob paths, file paths, entity keys, and query strings.
 *
 * @param message - Raw error message that may contain SAS URLs or blob paths.
 * @returns Sanitised message with sensitive values removed.
 */
export function sanitizeMessage(message: string): string {
  let result = message;

  // Scrub Azure Storage URLs (remove paths beyond resource name)
  result = result.replace(AZURE_URL_PATTERN, scrubUrlInMessage);
  result = result.replace(AZURITE_URL_PATTERN, scrubUrlInMessage);

  // Strip SAS token parameters
  for (const param of SENSITIVE_PARAMS) {
    // Match the param name (case-insensitive) followed by = and its value
    // Value ends at & (next param), space, quote, end of string, or closing paren
    const pattern = new RegExp(
      `(${param})=([^&\\s"'\\)]+)`,
      "gi"
    );
    result = result.replace(pattern, `$1=<redacted>`);
  }
  return result;
}

// ── Azure error code → StructuredError mapping ───────────────────────────────

/** Azure error codes that map to "not_found". */
const NOT_FOUND_CODES = new Set([
  "BlobNotFound",
  "ContainerNotFound",
  "QueueNotFound",
  "TableNotFound",
  "ShareNotFound",
  "ResourceNotFound",
  "ParentNotFound",
  "ShareBeingDeleted",
]);

/** Azure error codes that map to "already_exists". */
const ALREADY_EXISTS_CODES = new Set([
  "ContainerAlreadyExists",
  "QueueAlreadyExists",
  "TableAlreadyExists",
  "BlobAlreadyExists",
  "ShareAlreadyExists",
  "ResourceAlreadyExists",
]);

/** Azure error codes that map to "lease_lost". */
const LEASE_LOST_CODES = new Set([
  "MessageNotFound",
  "PopReceiptMismatch",
  "LeaseIdMissing",
  "LeaseIdMismatch",
  "LeaseAlreadyPresent",
]);

/** Azure error codes that map to "immutable". */
const IMMUTABLE_CODES = new Set([
  "BlobImmutableDueToPolicy",
  "BlobImmutableDueToLegalHold",
]);

/** Azure error codes that map to "archived". */
const ARCHIVED_CODES = new Set([
  "BlobArchived",
  "BlobBeingRehydrated",
]);

/**
 * `@azure/identity`'s errors, by name: the managed identity could not get a
 * token (no identity, no role to ask for one, or the token endpoint failed).
 * Matched by name, so this module never loads the package. The values are
 * this module's own literals, so what is answered or logged is never text
 * taken from the error.
 */
const IDENTITY_ERROR_KINDS: ReadonlyMap<string, string> = new Map([
  ["CredentialUnavailableError", "CredentialUnavailableError"],
  ["AuthenticationError", "AuthenticationError"],
  ["AggregateAuthenticationError", "AggregateAuthenticationError"],
  ["AuthenticationRequiredError", "AuthenticationRequiredError"],
]);

/**
 * The kind of `@azure/identity` error `err` is (a literal of this module),
 * or null when it is not one. Its message can name the identity's client id
 * and the token endpoint, so it is never passed on or logged; callers use
 * the kind and {@link identityErrorMessage}.
 */
export function identityErrorKind(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  return IDENTITY_ERROR_KINDS.get(err.name) ?? null;
}

/** The caller-safe message for an identity error of `kind` (from {@link identityErrorKind}). */
export function identityErrorMessage(kind: string): string {
  return `The server's managed identity could not get a token for Azure Storage (${kind}).`;
}

/**
 * Type guard for Azure SDK RestError instances.
 *
 * We duck-type rather than importing RestError to avoid pulling in the
 * Azure SDK at the utils level. RestError always has `statusCode` and `code`.
 */
export function isRestError(err: unknown): err is {
  name: string;
  message: string;
  statusCode?: number;
  code?: string;
  details?: { code?: string; message?: string };
  response?: {
    headers?: { get?(name: string): string | undefined };
    parsedBody?: Record<string, unknown>;
  };
} {
  if (err == null || typeof err !== "object") return false;
  const e = err as Record<string, unknown>;
  return e.name === "RestError" || (typeof e.statusCode === "number" && typeof e.code === "string");
}

/**
 * Extract the Azure error code from a RestError.
 *
 * Azure SDKs put the specific code in various places depending on the
 * service. This function checks common locations in priority order.
 */
function extractAzureCode(err: {
  code?: string;
  details?: { code?: string };
  response?: { parsedBody?: Record<string, unknown> };
}): string | undefined {
  // Prefer the nested details code (more specific), then top-level code
  const detailCode = err.details?.code;
  if (detailCode) return detailCode;

  // Some Azure errors put the specific code in response.parsedBody
  const bodyCode =
    err.response?.parsedBody?.Code ??
    err.response?.parsedBody?.code;
  if (typeof bodyCode === "string") return bodyCode;

  // Fall back to top-level code (may be generic like "REQUEST_SEND_ERROR")
  return err.code;
}

/**
 * Build the `message` field: "{AzureCode}: {Azure message}" when possible.
 */
function buildMessage(azureCode: string | undefined, rawMessage: string): string {
  const sanitised = sanitizeMessage(rawMessage);
  if (azureCode && !sanitised.startsWith(azureCode)) {
    return `${azureCode}: ${sanitised}`;
  }
  return sanitised;
}

/**
 * Map any thrown error to a {@link StructuredError}.
 *
 * Handles Azure SDK RestError instances with specific code/status mapping,
 * custom application error types (TooLargeError, InvalidArgumentError),
 * and generic exceptions.
 *
 * @param err - The caught exception (any type).
 * @returns A structured error payload ready for JSON serialisation.
 */
export function mapRestError(err: unknown): StructuredError {
  // ── Custom application errors ──────────────────────────────────────────

  // TooLargeError (future Items 3/6 — detect by name or symbol)
  if (err != null && typeof err === "object") {
    const e = err as Record<string, unknown>;
    const TOO_LARGE_SYM = Symbol.for("too_large");
    if (
      e.name === "TooLargeError" ||
      (e as unknown as Record<symbol, unknown>)[TOO_LARGE_SYM] === true
    ) {
      return {
        code: "too_large",
        status: null,
        message: sanitizeMessage(String(e.message || "Payload too large")),
        retryable: false,
        ...(typeof e.maxBytes === "number" ? { maxBytes: e.maxBytes } : {}),
      };
    }

    // InvalidArgumentError (our own validation failures)
    if (
      e.name === "InvalidArgumentError" ||
      e.code === "ERR_INVALID_ARG"
    ) {
      return {
        code: "invalid",
        status: null,
        message: sanitizeMessage(String(e.message || "Invalid argument")),
        retryable: false,
        ...(typeof e.field === "string" ? { field: e.field } : {}),
      };
    }
  }

  // ── No user delegation key to sign a link with ─────────────────────────

  if (err instanceof DelegationKeyUnavailableError) {
    return {
      code: "delegation_key_unavailable",
      status: err.status,
      message: delegationKeyMessage(err.reason),
      retryable: err.retryable,
    };
  }

  // ── Managed identity could not get a token ─────────────────────────────

  const identityKind = identityErrorKind(err);
  if (identityKind) {
    return {
      code: "backend",
      status: null,
      message: identityErrorMessage(identityKind),
      retryable: false,
    };
  }

  // ── Azure RestError ────────────────────────────────────────────────────

  if (isRestError(err)) {
    const statusCode = err.statusCode ?? null;
    const azureCode = extractAzureCode(err);
    const message = buildMessage(azureCode, err.message);

    // not_found: 404 with a known "not found" azure code
    if (statusCode === 404 && azureCode && NOT_FOUND_CODES.has(azureCode)) {
      return {
        code: "not_found",
        status: statusCode,
        azureCode,
        message,
        retryable: false,
      };
    }
    // Also map 404 without a specific code to not_found
    if (statusCode === 404) {
      return {
        code: "not_found",
        status: statusCode,
        ...(azureCode ? { azureCode } : {}),
        message,
        retryable: false,
      };
    }

    // already_exists: 409 with a code ending in AlreadyExists
    if (statusCode === 409 && azureCode && ALREADY_EXISTS_CODES.has(azureCode)) {
      return {
        code: "already_exists",
        status: statusCode,
        azureCode,
        message,
        retryable: false,
      };
    }
    // Also catch any 409 code ending with "AlreadyExists"
    if (statusCode === 409 && azureCode?.endsWith("AlreadyExists")) {
      return {
        code: "already_exists",
        status: statusCode,
        azureCode,
        message,
        retryable: false,
      };
    }

    // lease_lost: specific codes regardless of status
    if (azureCode && LEASE_LOST_CODES.has(azureCode)) {
      return {
        code: "lease_lost",
        status: statusCode,
        azureCode,
        message,
        retryable: false,
      };
    }

    // immutable: immutability policy / legal hold codes
    if (azureCode && IMMUTABLE_CODES.has(azureCode)) {
      const result: StructuredError = {
        code: "immutable",
        status: statusCode,
        azureCode,
        message,
        retryable: false,
      };
      // Best effort: extract immutableUntil from response if available
      const parsedBody = err.response?.parsedBody;
      if (parsedBody && typeof parsedBody.ImmutabilityPolicyExpiresOn === "string") {
        result.immutableUntil = parsedBody.ImmutabilityPolicyExpiresOn;
      }
      return result;
    }

    // archived: blob archived / rehydrating
    if (azureCode && ARCHIVED_CODES.has(azureCode)) {
      const result: StructuredError = {
        code: "archived",
        status: statusCode,
        azureCode,
        message,
        retryable: false,
      };
      // Best effort: extract archive status from response
      const parsedBody = err.response?.parsedBody;
      if (parsedBody && typeof parsedBody.ArchiveStatus === "string") {
        result.archiveStatus = parsedBody.ArchiveStatus;
      }
      return result;
    }

    // rate_limited: 429
    if (statusCode === 429) {
      const result: StructuredError = {
        code: "rate_limited",
        status: statusCode,
        ...(azureCode ? { azureCode } : {}),
        message,
        retryable: true,
      };
      // Extract Retry-After header
      const retryAfter = err.response?.headers?.get?.("retry-after") ??
        err.response?.headers?.get?.("Retry-After");
      if (retryAfter) {
        const seconds = parseInt(retryAfter, 10);
        if (!isNaN(seconds) && seconds > 0) {
          result.retryAfterSeconds = seconds;
        }
      }
      return result;
    }

    // forbidden: 403
    if (statusCode === 403) {
      return {
        code: "forbidden",
        status: statusCode,
        ...(azureCode ? { azureCode } : {}),
        message,
        retryable: false,
      };
    }

    // invalid: 400 with client-error azure code
    if (statusCode === 400) {
      return {
        code: "invalid",
        status: statusCode,
        ...(azureCode ? { azureCode } : {}),
        message,
        retryable: false,
      };
    }

    // backend: everything else
    const is5xx = statusCode !== null && statusCode >= 500 && statusCode < 600;
    return {
      code: "backend",
      status: statusCode,
      ...(azureCode ? { azureCode } : {}),
      message,
      retryable: is5xx,
    };
  }

  // ── Generic / unknown errors ───────────────────────────────────────────

  const rawMessage = err instanceof Error ? err.message : String(err);
  return {
    code: "backend",
    status: null,
    message: sanitizeMessage(rawMessage),
    retryable: false,
  };
}

// ── server.tool() wrapper ────────────────────────────────────────────────────

/**
 * Monkey-patch `server.tool()` so every registered handler is wrapped
 * in a try/catch that converts exceptions to structured error JSON.
 *
 * Must be called **before** any tool registrations (registerBlobTools, etc.).
 *
 * The wrapper preserves full signature parity with all `server.tool()`
 * overloads — it simply intercepts the last argument (always the handler
 * callback) and wraps it.
 *
 * @param server - The McpServer instance to patch.
 */
export function wrapToolErrorHandler(server: McpServer): void {
  const origTool = server.tool.bind(server);

  (server as any).tool = function patchedTool(...args: unknown[]) {
    // The first argument is always the tool name string.
    const toolName = typeof args[0] === "string" ? args[0] : undefined;

    // The last argument is always the handler callback.
    const handler = args[args.length - 1];
    if (typeof handler === "function") {
      const wrappedHandler = async (...handlerArgs: unknown[]) => {
        // Create a new INTERNAL child span for each tool call.
        // The MCP SDK's JSON-RPC dispatch breaks AsyncLocalStorage context,
        // so trace.getActiveSpan() returns undefined inside tool handlers.
        // By creating our own span we ensure mcp.tool.name always appears
        // in the dependencies table in Azure Monitor.
        // When no OTel SDK is loaded, trace.getTracer() returns a no-op
        // tracer that creates no-op spans -- this is safe.
        const tracer = trace.getTracer("mcp-azure-storage");
        const spanName = toolName ? `tool:${toolName}` : "tool:unknown";

        return tracer.startActiveSpan(spanName, { kind: SpanKind.INTERNAL }, async (span) => {
          try {
            // Set tool metadata on the new span.
            if (toolName) {
              span.setAttribute("mcp.tool.name", toolName);
              span.setAttribute("peer.service", "azure-storage");
            }

            const result = await (handler as Function).apply(null, handlerArgs);

            // Blob-specific span enrichment: set container, blob name, and
            // content length (when known) from the handler parameters.
            // PII scrubbing: blob names and container names are passed through
            // the PII scrubber before being set as span attributes, since they
            // may contain personally identifiable information (e.g. file names
            // like "john-doe-passport.pdf"). Controlled by OTEL_SCRUB_PII env
            // var (default: true).
            if (toolName?.startsWith("blob-")) {
              const params = handlerArgs[0] as Record<string, unknown> | undefined;
              if (params && typeof params === "object") {
                if (typeof params.containerName === "string") {
                  span.setAttribute(
                    "blob.container_name",
                    maybeScrubContainerName(params.containerName),
                  );
                }
                if (typeof params.blobName === "string") {
                  span.setAttribute(
                    "blob.name",
                    maybeScrubBlobName(params.blobName),
                  );
                }
                // Estimate content length from base64 payload (blob-create).
                if (typeof params.contentBase64 === "string") {
                  const b64Len = params.contentBase64.length;
                  // Base64 encodes 3 bytes into 4 chars; approximate decoded size.
                  const approxBytes = Math.floor((b64Len * 3) / 4);
                  span.setAttribute("blob.content_length", approxBytes);
                }
              }
            }

            span.setAttribute("mcp.tool.outcome", "ok");
            span.setStatus({ code: SpanStatusCode.OK });
            return result;
          } catch (err: unknown) {
            const structured = mapRestError(err);
            // The telemetry records a blob that is not there as an answer, and
            // any other failure as a fault, by its codes and status alone:
            // never Azure's message, its request id or a blob's name
            // (utils/error-telemetry). The caller's answer is unchanged.
            recordToolFailure(span, toolName, err, structured);
            throw new Error(JSON.stringify({ error: structured }));
          } finally {
            span.end();
          }
        });
      };
      args[args.length - 1] = wrappedHandler;
    }
    return (origTool as Function).apply(server, args);
  };
}

// ── server.resource() wrapper ────────────────────────────────────────────────

/**
 * Patch `server.resource()` so a resource read that fails answers a
 * caller-safe message: the structured error's message ({@link mapRestError}),
 * in which an identity error is named by its kind alone and an Azure error's
 * SAS parameters and blob paths are removed. Without it the MCP SDK answers
 * the thrown error's own message.
 *
 * Must be called **before** any resource registrations.
 *
 * @param server - The McpServer instance to patch.
 */
export function wrapResourceErrorHandler(server: McpServer): void {
  const origResource = server.resource.bind(server);

  (server as any).resource = function patchedResource(...args: unknown[]) {
    // The last argument is always the read callback.
    const handler = args[args.length - 1];
    if (typeof handler === "function") {
      args[args.length - 1] = async (...handlerArgs: unknown[]) => {
        try {
          return await (handler as Function).apply(null, handlerArgs);
        } catch (err: unknown) {
          throw new Error(mapRestError(err).message);
        }
      };
    }
    return (origResource as Function).apply(server, args);
  };
}
