/**
 * MCP Azure Storage Server -- main entry point.
 *
 * This Express application exposes a single `/mcp` endpoint that speaks
 * JSON-RPC 2.0 via the Model Context Protocol (MCP) Streamable HTTP transport.
 *
 * **Stateless mode** -- every request is self-contained. A fresh McpServer and
 * StreamableHTTPServerTransport are created per request, with no session state
 * surviving across requests or replicas. This eliminates "session not found"
 * errors when Azure Container Apps scales to multiple replicas.
 *
 * Security layers applied (in order):
 *  1. Helmet -- sets security-related HTTP headers
 *  2. Rate limiter -- per-identity request throttling (server key, customer, or IP)
 *  3. API key auth -- validates X-API-Key or Bearer token and chooses the
 *     request's storage account (the server's own, or with a customer map
 *     the presenting customer's own account alone)
 *
 * @see {@link https://modelcontextprotocol.io/} MCP specification
 */

import "dotenv/config"; // Load .env file into process.env (local dev only; ignored in production)
import { createRequire } from "module";
import https from "node:https";
import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { createApiKeyAuth } from "./middleware/api-key.js";
import { getStorageConfig, storageAuthMode } from "./config.js";
import { identitySettingsFromEnv } from "./utils/identity-credential.js";
import { getCustomerSettings } from "./accounts/customer-settings.js";
import { startCustomerMode, type CustomerMode } from "./accounts/customer-mode.js";
import { signatureRequiredBy } from "./accounts/customer-map-trust.js";
import { createMcpPostHandler } from "./mcp-server.js";
import { createUploadHandler, createUploadSizeGuard } from "./upload-route.js";
import { parseDisabledTools, splitDisabledTools } from "./utils/disabled-tools.js";
import { buildStartupBanner, toSafeInteger } from "./utils/startup-banner.js";
import { getRateLimitKey } from "./utils/rate-limit-key.js";
import { warn, error as logError } from "./utils/otel-logger.js";
import {
  getTlsConfig,
  createTlsOptions,
  watchCertificates,
  type TlsConfig,
  type CertificateWatcher,
} from "./utils/tls.js";
import { recordServerStart } from "./utils/metrics.js";

// Read version from package.json to avoid hardcoded version strings.
const _require = createRequire(import.meta.url);
const APP_VERSION: string = _require("../package.json").version;

// Re-export for backward compatibility (tests, external consumers)
export { parseDisabledTools, buildDisabledToolError } from "./utils/disabled-tools.js";

// -- Storage configuration (fail fast) ------------------------------------------
// The server's own account must be configured before anything else: a missing
// AZURE_STORAGE_ACCOUNT_NAME or credential stops the server here.
getStorageConfig();

// -- Disabled tools -----------------------------------------------------------
// DISABLED_TOOLS env var: comma-separated tool names (case-insensitive) to
// exclude from registration and reject on invocation. Empty/undefined = no
// tools disabled.

/** Canonical set of disabled tool names (lowercase) parsed once at startup. */
export const disabledToolNames = parseDisabledTools(process.env.DISABLED_TOOLS);

// -- TLS configuration (read early, before Express is configured) -------------
// Returns null for plain HTTP mode (no TLS_CERT_FILE / TLS_KEY_FILE set).
// Throws if only one of the pair is set, or if TLS_MIN_VERSION is invalid.
const tlsConfig: TlsConfig | null = getTlsConfig();

// -- Customer map (optional) ----------------------------------------------------
// With a customer map (CUSTOMER_MAP_FILE, or CUSTOMER_MAP_SOURCE=set-storage),
// the server also serves each customer's own storage account, to requests
// presenting that customer's own key (see accounts/). The map is read and
// checked here, before the server listens: a map file that fails stops the
// server; a map in the set's storage that fails leaves no customer served
// until a good one is read. Without a map the server serves its own account
// alone.
const customerSettings = getCustomerSettings();
const customerMode: CustomerMode | null = customerSettings ? await startCustomerMode(customerSettings) : null;
const customerKeys = customerMode ? customerMode.registry : null;

// -- Express application ------------------------------------------------------
const app = express();

// Trust the reverse proxy (Azure Container Apps / Azure Front Door).
// Required so that:
//  1. express-rate-limit uses the real client IP from X-Forwarded-For
//     (without this, all requests appear to come from the proxy IP)
//  2. req.ip / req.protocol reflect the original client connection
// Safe because Container Apps always terminates TLS and sets forwarded headers.
// TRUST_PROXY_HOPS controls how many proxy hops to trust. Default 1 is correct
// for a single reverse proxy (e.g. Azure Container Apps ingress). Set to 2 if
// there is an additional proxy layer (e.g. Azure Front Door + Container Apps).
//
// When TLS is served directly (TLS_CERT_FILE + TLS_KEY_FILE set), the default
// changes to 0 because there is no proxy in front. This prevents a client from
// spoofing X-Forwarded-For to choose its own rate-limit key. An explicit
// TRUST_PROXY_HOPS value always wins regardless of TLS mode.
const trustProxyDefault = tlsConfig ? 0 : 1;
app.set("trust proxy", Number(process.env.TRUST_PROXY_HOPS || trustProxyDefault));

// CORS -- required for browser-based MCP clients (MCP Inspector, web chat, etc.)
// Enabled by default (dev-friendly). Set CORS_ENABLED=false in production if the
// server is only consumed by non-browser clients behind a reverse proxy.
const CORS_ENABLED = (process.env.CORS_ENABLED ?? "true").toLowerCase() !== "false";

if (CORS_ENABLED) {
  app.use(
    cors({
      origin: true, // reflect request origin (allow any)
      methods: ["GET", "POST", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "Accept",
        "Authorization",
        "X-API-Key",
        "Mcp-Session-Id",
      ],
      exposedHeaders: ["Mcp-Session-Id"],
      credentials: true,
      maxAge: 86400, // cache preflight for 24h
    })
  );
}

// Security headers (HSTS, X-Content-Type-Options, X-Frame-Options, etc.)
app.use(helmet());

// -- Rate limiting ------------------------------------------------------------
// Separate budgets for /mcp (MCP JSON-RPC) and /upload (multipart REST).
// New env vars override the legacy RATE_LIMIT_WINDOW_MINUTES / RATE_LIMIT_MAX_REQUESTS.

// Legacy fallback values (backward-compatible)
const legacyWindowSeconds = parseInt(process.env.RATE_LIMIT_WINDOW_MINUTES || "15", 10) * 60;
const legacyMax = parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || "300", 10);

// New-style env vars with defaults; fall back to legacy when unset
const RATE_LIMIT_WINDOW_SECONDS = process.env.RATE_LIMIT_WINDOW_SECONDS
  ? parseInt(process.env.RATE_LIMIT_WINDOW_SECONDS, 10)
  : legacyWindowSeconds;
const RATE_LIMIT_MCP_MAX = process.env.RATE_LIMIT_MCP_MAX
  ? parseInt(process.env.RATE_LIMIT_MCP_MAX, 10)
  : (process.env.RATE_LIMIT_MAX_REQUESTS ? legacyMax : 3000);
const RATE_LIMIT_UPLOAD_MAX = process.env.RATE_LIMIT_UPLOAD_MAX
  ? parseInt(process.env.RATE_LIMIT_UPLOAD_MAX, 10)
  : (process.env.RATE_LIMIT_MAX_REQUESTS ? legacyMax : 600);

// Rate-limit identity: see utils/rate-limit-key.ts. Re-exported for
// backward compatibility with consumers that imported it from server.ts.
export { getRateLimitKey } from "./utils/rate-limit-key.js";

// -- MCP rate limiter (/mcp JSON-RPC) -----------------------------------------
const mcpLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_SECONDS * 1000,
  max: RATE_LIMIT_MCP_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => getRateLimitKey(req, process.env.MCP_API_KEY, customerKeys).key,
  handler: (req: Request, res: Response) => {
    const retryAfterSeconds = RATE_LIMIT_WINDOW_SECONDS;
    res.set("Retry-After", String(retryAfterSeconds));
    res.status(429).json({
      jsonrpc: "2.0",
      id: req.body?.id ?? null,
      error: {
        code: -32005,
        message: "Too many requests, please try again later.",
        data: { reason: "rate_limited", retryAfterSeconds },
      },
    });
  },
});

// -- Upload rate limiter (/upload REST) ---------------------------------------
const uploadLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_SECONDS * 1000,
  max: RATE_LIMIT_UPLOAD_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => getRateLimitKey(req, process.env.MCP_API_KEY, customerKeys).key,
  handler: (_req: Request, res: Response) => {
    const retryAfterSeconds = RATE_LIMIT_WINDOW_SECONDS;
    res.set("Retry-After", String(retryAfterSeconds));
    res.status(429).json({
      error: "Too many requests, please try again later.",
      code: "rate_limited",
      retryAfterSeconds,
    });
  },
});

// -- Body size limits ---------------------------------------------------------
// MAX_UPLOAD_BYTES -- hard byte limit for streaming multipart uploads via /upload.
//   Default: 5 GiB (5368709120). Files beyond this should use a write SAS URL.
// MAX_JSON_BODY_BYTES -- hard byte limit for JSON bodies on /mcp (base64 payloads).
//   Default: 50 MiB (52428800). Controls express.json({ limit }).
export const MAX_UPLOAD_BYTES = parseInt(
  process.env.MAX_UPLOAD_BYTES || String(5 * 1024 * 1024 * 1024), 10
);
export const MAX_JSON_BODY_BYTES = parseInt(
  process.env.MAX_JSON_BODY_BYTES || String(50 * 1024 * 1024), 10
);

// Accept large JSON payloads (base64-encoded files can be tens of MB).
// Files beyond this limit should use the multipart /upload endpoint instead.
app.use(express.json({ limit: MAX_JSON_BODY_BYTES }));

// -- JSON body parser error handler -------------------------------------------
// When express.json() rejects a request (e.g. PayloadTooLargeError), Express
// emits a bare 500. This middleware intercepts those errors and returns
// structured JSON with the correct HTTP status so callers can choose an
// alternative path (multipart upload, SAS URL, etc.) instead of discovering
// the limit by failing.
app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (err.type === "entity.too.large") {
    res.status(413).json({
      code: "too_large",
      error: `Request body too large: ${err.message}`,
      suggestion: "For large files, use the multipart POST /upload endpoint instead of base64 encoding. " +
        "For files beyond the upload limit, use 'blob-get-sas-url' to get a direct write URL.",
      maxJsonBodyBytes: MAX_JSON_BODY_BYTES,
    });
    return;
  }
  // Pass other errors through
  next(err);
});

// -- Startup validation: warn on unknown disabled tool names ------------------
// Uses a static list of all registered tool names (maintained alongside tool
// registration modules) instead of probing SDK internals which may change
// between versions. Unknown names are logged as warnings but do not prevent
// server startup.
let _disabledToolsValidated = false;

/** Canonical set of all tool names registered by the tool modules. */
export const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set([
  // blob-tools.ts (14 tools)
  "blob-container-create",
  "blob-container-delete",
  "blob-container-exists",
  "blob-list",
  "blob-create",
  "blob-head",
  "blob-read",
  "blob-delete",
  "blob-delete-batch",
  "blob-set-metadata",
  "blob-set-tier",
  "blob-get-sas-url",
  "blob-get-container-sas",
  "blob-upload-from-url",
  // fileshare-tools.ts (8 tools)
  "fileshare-list-shares",
  "fileshare-create-share",
  "fileshare-delete-share",
  "fileshare-create-directory",
  "fileshare-delete-directory",
  "fileshare-upload-file",
  "fileshare-read-file",
  "fileshare-delete-file",
  // queue-tools.ts (8 tools)
  "queue-create",
  "queue-delete",
  "queue-send-message",
  "queue-peek-messages",
  "queue-receive-messages",
  "queue-delete-message",
  "queue-update-message",
  "queue-renew-lease",
  // table-tools.ts (5 tools)
  "table-create",
  "table-delete",
  "table-entity-upsert",
  "table-entity-query",
  "table-entity-delete",
  // utility-tools.ts (8 tools)
  "util-to-base64",
  "util-from-base64",
  "util-refresh-blob-sas",
  "util-refresh-container-sas",
  "util-get-content-type",
  "util-to-container-name",
  "util-get-upload-url",
  "store-info",
]);

function validateDisabledToolNames(): void {
  if (_disabledToolsValidated || disabledToolNames.size === 0) return;
  _disabledToolsValidated = true;

  // Report how many entries match no tool, never the entries themselves:
  // DISABLED_TOOLS is free text from the environment, and a value pasted
  // into the wrong variable must not be copied into the logs.
  const { unknownCount } = splitDisabledTools(disabledToolNames, KNOWN_TOOL_NAMES);
  if (unknownCount > 0) {
    warn("DISABLED_TOOLS contains entries that match no tool; check them against the tool list", {
      unknownCount,
    });
  }
}

// -- Rate limiting and API key auth on /mcp -----------------------------------
// The limiter runs BEFORE auth so that every request is counted, including
// ones with a missing or wrong key: those are counted per client address,
// which throttles key guessing. A request with the configured key is counted
// in the authenticated bucket, and one with a customer's own key in that
// customer's bucket (utils/rate-limit-key.ts). Then all /mcp routes require a
// valid API key, which also chooses the request's account (middleware/api-key.ts).
const apiKeyAuth = createApiKeyAuth({ customers: customerKeys });
app.use("/mcp", mcpLimiter);
app.use("/mcp", apiKeyAuth);

// =============================================================================
// POST /mcp -- Main MCP request handler (fully stateless), in mcp-server.ts.
// Every request gets a fresh McpServer registered for the request's account.
// =============================================================================
app.post("/mcp", createMcpPostHandler({ version: APP_VERSION, disabledToolNames }));

// =============================================================================
// GET /mcp -- Not supported in stateless mode
//
// Server-Sent Events for server-initiated notifications require session state.
// In stateless mode, return a clear error directing the client to use POST.
// =============================================================================
app.get("/mcp", (_req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Server operates in stateless mode. SSE streams are not supported. Use POST /mcp for all requests.",
    },
  });
});

// =============================================================================
// DELETE /mcp -- Not supported in stateless mode
//
// Session termination is not needed when there are no sessions.
// Return a clear error so clients do not hang.
// =============================================================================
app.delete("/mcp", (_req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Server operates in stateless mode. There are no sessions to terminate.",
    },
  });
});

// -- Health check (no auth required) ------------------------------------------
// Used by Container Apps liveness/readiness probes (see infra/main.bicep).
//
// When TLS is enabled, the health check is served over HTTPS. To probe it
// from inside the Docker image without curl, use:
//
//   NODE_EXTRA_CA_CERTS=/path/to/ca.pem \
//     node -e "fetch('https://localhost:3000/health').then(r=>{process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"
//
// For self-signed certificates, set NODE_TLS_REJECT_UNAUTHORIZED=0 (dev only):
//
//   NODE_TLS_REJECT_UNAUTHORIZED=0 \
//     node -e "fetch('https://localhost:3000/health').then(r=>{process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"
//
app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({ status: "healthy" });
});

// =============================================================================
// POST /upload -- Direct file upload via multipart form-data (streaming), in
// upload-route.ts. Protected by the same API key middleware as /mcp, and made
// for the request's account alone.
// =============================================================================
app.post(
  "/upload",
  uploadLimiter,
  apiKeyAuth,
  createUploadSizeGuard(MAX_UPLOAD_BYTES),
  createUploadHandler(MAX_UPLOAD_BYTES),
);

// -- Start server (HTTP or HTTPS) ---------------------------------------------
const PORT = parseInt(process.env.PORT || "3000", 10);
// Record server start metric (once per process)
recordServerStart();

// Certificate watcher handle -- set when TLS is active, cleaned up on shutdown.
let certWatcher: CertificateWatcher | null = null;

const protocol = tlsConfig ? "https" : "http";

/**
 * Create the appropriate server based on TLS configuration.
 *
 * - When TLS is configured: creates an https.Server with validated cert/key.
 * - Otherwise: uses app.listen() for plain HTTP (backwards compatible).
 */
function startServer(): import("node:http").Server | import("node:https").Server {
  if (tlsConfig) {
    // Build and validate TLS options (reads files, checks match + validity)
    const tlsOptions = createTlsOptions(
      tlsConfig.certPath,
      tlsConfig.keyPath,
      tlsConfig.minVersion,
    );

    const server = https.createServer(tlsOptions, app);
    server.listen(PORT, () => {
      printStartupBanner();

      // Set up certificate hot-reload after server is listening
      certWatcher = watchCertificates(
        server,
        tlsConfig!.certPath,
        tlsConfig!.keyPath,
        tlsConfig!.minVersion,
      );
    });
    return server;
  }

  // Plain HTTP mode (default, backwards compatible)
  const server = app.listen(PORT, () => {
    printStartupBanner();
  });
  return server;
}

/** Print the startup banner to stdout (effective state only, see utils/startup-banner). */
function printStartupBanner(): void {
  const disabled = splitDisabledTools(disabledToolNames, KNOWN_TOOL_NAMES);
  const lines = buildStartupBanner({
    version: APP_VERSION,
    protocol,
    port: PORT,
    tlsMinVersion: tlsConfig ? tlsConfig.minVersion : null,
    trustProxyHops: toSafeInteger(app.get("trust proxy")),
    trustProxyDefault,
    apiKeyAuth: process.env.MCP_API_KEY ? "ENABLED" : "DISABLED",
    cors: CORS_ENABLED ? "ENABLED" : "DISABLED",
    rateLimitMcpMax: RATE_LIMIT_MCP_MAX,
    rateLimitUploadMax: RATE_LIMIT_UPLOAD_MAX,
    rateLimitWindowSeconds: RATE_LIMIT_WINDOW_SECONDS,
    maxJsonBodyBytes: MAX_JSON_BODY_BYTES,
    maxUploadBytes: MAX_UPLOAD_BYTES,
    disabledKnownTools: disabled.known,
    disabledUnknownCount: disabled.unknownCount,
    customerMapCustomers: customerMode ? customerMode.mappedCustomers : null,
    customerMapSource: customerSettings?.source,
    // Signed: every map taken must carry a signature that verifies.
    customerMapSigned: customerSettings ? signatureRequiredBy(customerSettings) : undefined,
    storageAuth: storageAuthMode(getStorageConfig()),
    storageIdentity: identitySettingsFromEnv().clientId ? "user-assigned" : "system-assigned",
    storageIdentityOnly: identitySettingsFromEnv().production,
  });
  for (const line of lines) {
    console.log(line);
  }

  // Validate DISABLED_TOOLS names against known tools (logs warnings for unknowns)
  validateDisabledToolNames();
}

const httpServer = startServer();

// -- Graceful shutdown --------------------------------------------------------
// Container Apps sends SIGTERM during scale-down or redeployment.
// In stateless mode there are no sessions to drain, so we just stop accepting
// new connections and force-exit after 10 seconds if they don't close cleanly.

function shutdown(signal: string) {
  console.log(`\n${signal} received -- shutting down gracefully`);

  // Stop certificate file watcher if active
  if (certWatcher) {
    certWatcher.close();
    certWatcher = null;
  }

  // Stop reading the customer map if active
  customerMode?.stop();

  httpServer.close(() => {
    console.log(`${tlsConfig ? "HTTPS" : "HTTP"} server closed.`);
    process.exit(0);
  });

  // Force exit after 10s if connections don't drain
  setTimeout(() => {
    console.error("Forced shutdown after timeout.");
    process.exit(1);
  }, 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// -- Process-level safety nets ------------------------------------------------
// These handlers catch any error that slips through all other defences.
// They log the error and let the process continue so that parallel requests
// and health checks remain unaffected.
// In production (Container Apps), a crash here would restart the container,
// causing 502/503 for several seconds.
process.on("uncaughtException", (err: Error) => {
  logError("Uncaught exception (process safety net)", {
    error: err.message,
    ...(err.stack ? { stack: err.stack } : {}),
  });
  // Do NOT call process.exit() -- keep serving
});

process.on("unhandledRejection", (reason: unknown) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  const stack = reason instanceof Error ? reason.stack : undefined;
  logError("Unhandled rejection (process safety net)", {
    error: msg,
    ...(stack ? { stack } : {}),
  });
  // Do NOT call process.exit() -- keep serving
});
