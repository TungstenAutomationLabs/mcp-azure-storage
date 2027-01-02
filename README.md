# MCP Azure Storage Server

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) server that exposes **43 tools** and **12 resources** for managing Azure Storage — Blob, Queue, Table, and File Share — over a single HTTP endpoint. Designed for use with AI assistants (Claude, RooCode, Copilot), Postman, MCP Inspector, and any MCP-compatible client.

Deploys to **Azure Container Apps** with automatic HTTPS, user-assigned managed identity, and Bicep infrastructure-as-code.

---

## Features

- **43 MCP tools** across 5 categories (Blob, Queue, Table, File Share, Utilities)
- **12 MCP resources** — read-only, URI-addressable data for LLM context (listings, content reads, properties)
- **Direct file upload** — `POST /upload` endpoint streams multipart form-data to Azure via busboy (no temp files, no full-file buffering)
- **URL-based upload** — `blob-upload-from-url` tool fetches files server-side (no base64 through LLM context)
- **Dual-mode transport** — stateful sessions for MCP clients + stateless one-shot for HTTP testing
- **API key authentication** with constant-time comparison (X-API-Key header or Bearer token)
- **Several customers from one server** (optional) -- with a customer map, each customer's own key opens that customer's own storage account alone, its secrets read from its own Key Vault; adding a customer needs no deploy. The map is a mounted file, or is read from the server's own storage account and checked with a post-quantum signature (ML-DSA-87, FIPS 204), so adding a customer needs no restart either (see [Serving several customers](#serving-several-customers-customer-map))
- **Rate limiting** — per-endpoint budgets with API-key-aware identity; configurable window and max requests
- **Security headers** via Helmet
- **Session TTL** — automatic cleanup of idle sessions (30 min)
- **SAS token generation** — blob and container-level shared access signatures with expiry ceiling and protocol control
- **Tool gating** — `DISABLED_TOOLS` env var to disable specific tools at runtime (omitted from listings; forbidden on invocation)
- **Server introspection** — `store-info` tool exposes limits, auth mode, endpoints, and disabled tools (no secrets)
- **Base64 content encoding** — upload/download binary files through JSON
- **Docker** — multi-stage build, non-root container user
- **Azure Container Apps** — Bicep IaC, user-assigned managed identity, auto-HTTPS, auto-scaling (1–5 replicas)

---

## Architecture Overview

```
┌─────────────────────┐      HTTPS / JSON-RPC 2.0
│  MCP Client         │──────────────────────────────┐
│  (Claude, RooCode,  │                              │
│   Postman, etc.)    │                              ▼
└─────────────────────┘               ┌──────────────────────────┐
                                      │  Express.js Server       │
                                      │  ├─ Helmet (headers)     │
                                      │  ├─ Rate Limiter         │
                                      │  ├─ API Key Auth         │
                                      │  └─ MCP Transport        │
                                      │     ├─ Stateful (session)│
                                      │     └─ Stateless (1-shot)│
                                      └──────────┬───────────────┘
                                                  │
                      ┌───────────────────────────┬┴──────────────────────────┐
                      │      43 Tools (actions)   │    12 Resources (reads)   │
                      ├───────────────────────────┼───────────────────────────┤
                      │ Blob (14) │ Queue (8)     │ Blob (4)  │ Queue (2)    │
                      │ Table (5) │ FileShare (8) │ Table (2) │ FileShare (4)│
                      │ Utility (8)               │                          │
                      └───────────┬───────────────┴──────────┬───────────────┘
                                  │                          │
                                  └──────────┬───────────────┘
                                             │
                                  ┌──────────▼──────────┐
                                  │  Azure Storage      │
                                  │  (SharedKey auth)   │
                                  └─────────────────────┘

  Optional: OpenTelemetry observability (enabled via OTEL_EXPORTER_OTLP_ENDPOINT)

  Express.js Server  ···OTLP/HTTP···>  OTel Collector   ──Azure Monitor──>  Application Insights
  (traces, metrics,     :4318          (sidecar)          Exporter           (Log Analytics
   structured logs)                                                          Workspace)
```

---

## Repository Guide

```
mcp-azure-storage/
├── src/
│   ├── server.ts                  # Express app: middleware, rate limits, routes, startup, shutdown
│   ├── mcp-server.ts              # Per-request MCP server for the request's account + POST /mcp handler
│   ├── upload-route.ts            # POST /upload streaming route (for the request's account)
│   ├── config.ts                  # Storage config from env vars (singleton), per-account helpers
│   ├── instrumentation.cjs        # OpenTelemetry SDK bootstrap (loaded via --require before app starts)
│   ├── session-attributes.cjs     # Extracts mcp-session-id header for OTel trace correlation
│   ├── vault-span-filter.cjs      # No telemetry span for Key Vault requests (customer map)
│   ├── accounts/                  # Several customers' accounts (customer map, optional)
│   │   ├── request-account.ts     # The account a request is served against, chosen by its key
│   │   ├── customer-settings.ts   # Customer map settings and their defaults
│   │   ├── setting-names.ts       # Settings renamed in v1.7.0, read under their old KD_ names too
│   │   ├── customer-account-name.ts # A customer's storage account name, derived from its id
│   │   ├── customer-map.ts        # Customer map check (the fields the server reads)
│   │   ├── customer-map-signature.ts # ML-DSA-87 detached JWS check (post-quantum, FIPS 204)
│   │   ├── customer-map-trust.ts  # Whether a map is taken: signature, set, entries, server's account
│   │   ├── customer-map-file.ts   # The file source: the map file and its signature beside it
│   │   ├── customer-map-blob.ts   # The set-storage source: map, signature and kept serial, bounded reads
│   │   ├── customer-map-pull.ts   # Reading the map again, serials, fail closed, the reading loop
│   │   ├── customer-registry.ts   # Customers' secrets, expiry, key matching, refusals
│   │   ├── customer-mode.ts       # Start-up wiring for the customer map
│   │   └── vault-secrets.ts       # Key Vault reads with the server's managed identity
│   ├── middleware/
│   │   └── api-key.ts             # API key auth (X-API-Key / Bearer); chooses the request's account
│   ├── tools/
│   │   ├── blob-tools.ts          # 14 tools -- container + blob CRUD, head, set-tier, SAS, metadata, batch delete, URL upload
│   │   ├── queue-tools.ts         #  8 tools -- queue CRUD + message operations + lease renewal
│   │   ├── table-tools.ts         #  5 tools -- table CRUD + entity operations
│   │   ├── fileshare-tools.ts     #  8 tools -- share/directory/file operations
│   │   └── utility-tools.ts       #  8 tools -- base64, SAS refresh, MIME lookup, upload info, store-info
│   ├── utils/
│   │   ├── content-disposition.ts # RFC 6266/8187 Content-Disposition header builder for SAS URLs
│   │   ├── delegation-key-error.ts # The error when no user delegation key can be fetched
│   │   ├── credentials.ts         # Constant-time API key comparison (SHA-256 + timingSafeEqual)
│   │   ├── disabled-tools.ts      # Parses DISABLED_TOOLS env var and builds forbidden error responses
│   │   ├── errors.ts              # Structured error mapping + server.tool() wrapper
│   │   ├── error-log.ts           # Log attributes for a failure: an Azure error by its codes and status
│   │   ├── error-telemetry.ts     # A missing blob counted as an answer; any other failure a fault, by its codes
│   │   ├── fileshare-client.ts    # The file share client for an account: identity (backup intent) or key
│   │   ├── format.ts              # Response formatting (JSON/HTML/MD) utility
│   │   ├── identity-credential.ts # The server's one managed identity credential, made once a process
│   │   ├── log-redaction.ts       # Credential/secret redaction for log attributes and messages
│   │   ├── metrics.ts             # OTel counters (requests, errors, stale sessions, starts, not-found answers)
│   │   ├── otel-logger.ts         # Structured logger with dual console + OTel log record output
│   │   ├── pii-scrubber.ts        # SHA-256 hashing of blob/container names in telemetry
│   │   ├── rate-limit-key.ts      # API-key-aware rate limit identity builder
│   │   ├── safe-url.ts            # Strip secrets from URLs for safe display
│   │   ├── sas-signing.ts         # Every signed link: the account key or a user delegation key (SAS_SIGNING)
│   │   ├── sas-signing-settings.ts # SAS_SIGNING and its settings, defaults and rules
│   │   ├── startup-banner.ts      # Server startup banner (state words only, no secrets)
│   │   ├── table-clients.ts       # The table clients for an account: identity or named key
│   │   ├── tls.ts                 # TLS certificate loading, validation, hot-reload watcher
│   │   └── user-delegation.ts     # One user delegation key a refresh period for each account
│   ├── types/
│   │   └── busboy.d.ts            # Type declarations for busboy streaming parser
│   └── resources/
│       ├── blob-resources.ts      #  4 resources -- containers, blobs, properties
│       ├── fileshare-resources.ts #  4 resources -- shares, files, properties
│       ├── queue-resources.ts     #  2 resources -- queues, queue properties
│       └── table-resources.ts     #  2 resources -- tables, entity lookup
├── otel/
│   ├── Dockerfile                     # OTel Collector sidecar container image
│   ├── otel-collector-config.azure.yaml # Collector pipeline config (OTLP receiver, Azure Monitor exporter)
│   ├── workbook.bicep                 # Azure Monitor Workbook Bicep template
│   └── workbook.json                  # Workbook definition (KQL dashboards for MCP tool usage, latency, errors)
├── scripts/
│   ├── setup-monitoring.ps1       # Provisions Azure Monitor resources (Log Analytics, App Insights, Workbook)
│   ├── otel-verify.ps1            # End-to-end telemetry verification (20 MCP tool calls with pass/fail reporting)
│   ├── push-to-acr.ps1            # Builds and pushes container images to Azure Container Registry
│   ├── setup-acr.ps1              # Provisions Azure Container Registry
│   ├── teardown.ps1               # Tears down Azure resources
│   └── helpers/
│       └── common.ps1             # Shared PowerShell helper functions
├── tests/
│   ├── setup.ts                   # Test env bootstrap (dummy credentials)
│   ├── config.test.ts             # Config module tests
│   ├── identity-mode.test.ts      # Managed identity with no key: every tool, resource and upload, one credential
│   ├── delegation-signing.test.ts # Every signing path by user delegation; the narrowed upload link; no fallback to the key
│   ├── instrumentation.test.ts    # OTel instrumentation bootstrap tests
│   ├── server-security.test.ts    # CWE-312/798 regression (banner, rate-limit, auth)
│   ├── server-customer-map.test.ts # Real server with a customer map (start-up, refusals, no secrets in output)
│   ├── session-attributes.test.ts # Session attribute extraction tests
│   ├── vault-span-filter.test.ts  # Key Vault requests get no telemetry span
│   ├── stateless-transport.test.ts # Stateless HTTP transport contract tests
│   ├── tls-server.test.ts         # TLS termination, key exchange (hybrid post-quantum) and certificate hot-reload
│   ├── upload.test.ts             # Multipart upload endpoint tests
│   ├── upload-error-log.test.ts   # An upload's Azure error logged by its codes, never Azure's message
│   ├── fixtures/
│   │   └── signed-customer-map.json # A map signed by the host application's own code (synthetic)
│   ├── helpers/
│   │   ├── customer-fixtures.ts   # Synthetic customers, maps, an in-memory vault and blob store
│   │   ├── map-signing.ts         # Signs test maps as the host application does (ML-DSA-87)
│   │   ├── mcp-test-harness.ts    # Stateless MCP endpoint + SSE-aware helpers
│   │   ├── server-process.ts      # Child-process server launcher for security tests
│   │   └── tls-cert-helper.ts     # Self-signed certificate generator for TLS tests
│   ├── accounts/
│   │   ├── account-isolation.test.ts    # Every tool, resource, SAS and upload reaches the key's own account alone
│   │   ├── customer-account-name.test.ts # Account name rule
│   │   ├── customer-map.test.ts         # Map check and refusals
│   │   ├── customer-map-signature.test.ts # Signature check, the host application's own signed map, key lists
│   │   ├── customer-map-trust.test.ts   # Unsigned, forged, unknown key, another set's map, server's account
│   │   ├── customer-map-file.test.ts    # Map file reading and reload, signed map files
│   │   ├── customer-map-blob.test.ts    # Set-storage reads: bounded, missing, unreadable, kept serial
│   │   ├── customer-map-pull.test.ts    # Added, removed, frozen with no restart; serials; fail closed
│   │   ├── customer-mode.test.ts        # Start-up: file and set-storage sources, old setting names
│   │   ├── customer-registry.test.ts    # Secrets, expiry, removal, freezing, failed reads, repeated keys
│   │   ├── customer-settings.test.ts    # Settings, defaults, set-storage rules, renamed settings
│   │   └── vault-secrets.test.ts        # Key Vault reader (identity, time limit, bounded failures)
│   ├── middleware/
│   │   ├── api-key.test.ts        # API key auth tests (503/401/403/pass-through)
│   │   ├── api-key-customers.test.ts # API key auth with a customer map (account choice, 401)
│   │   ├── disabled-tools.test.ts # Disabled-tool gating tests
│   │   └── rate-limit.test.ts     # Rate limiting tests
│   ├── tools/
│   │   ├── blob-tools.test.ts           # Mock Azure Blob SDK + SSRF + lifecycle + SAS
│   │   ├── queue-tools.test.ts          # Mock Azure Queue SDK + lease renewal
│   │   ├── table-tools.test.ts          # Mock Azure Tables SDK
│   │   ├── fileshare-tools.test.ts      # Mock Azure File Share SDK
│   │   ├── utility-tools.test.ts        # base64, MIME, container name, SAS refresh, store-info
│   │   ├── structured-errors.test.ts    # Error mapping, SAS sanitisation, MCP integration
│   │   └── not-found-telemetry.test.ts  # A missing blob answered as before, counted, no exception
│   ├── resources/
│   │   ├── blob-resources.test.ts       # List cap, download guard
│   │   ├── queue-resources.test.ts      # List cap, properties
│   │   ├── table-resources.test.ts      # List cap, entity lookup
│   │   └── fileshare-resources.test.ts  # List cap, size guard
│   ├── utils/
│   │   ├── content-disposition.test.ts  # RFC 6266/8187 Content-Disposition builder
│   │   ├── error-log.test.ts           # Azure errors logged by their codes and status
│   │   ├── error-telemetry.test.ts     # Answers and faults on the tool span, bounded values only
│   │   ├── format.test.ts              # JSON/HTML/MD formatting
│   │   ├── identity-credential.test.ts # The one managed identity credential: which credential, made once
│   │   ├── sas-signing-settings.test.ts # SAS_SIGNING, its defaults and the refused starts
│   │   ├── user-delegation.test.ts     # One delegation key a refresh period, its life, failures (a fake clock)
│   │   ├── log-redaction.test.ts       # Credential redaction in log attributes/messages
│   │   ├── metrics.test.ts             # OTel counter utilities and tool-name sanitisation
│   │   ├── otel-logger.test.ts         # OTel logger dual-output tests
│   │   ├── pii-scrubber.test.ts        # Blob/container/URL scrubbing for telemetry
│   │   ├── rate-limit-key.test.ts      # Rate limit identity builder tests
│   │   ├── safe-url.test.ts            # URL secret stripping tests
│   │   ├── startup-banner.test.ts      # Startup banner state-word safety tests
│   │   ├── telemetry-scrub.test.ts     # HTTP/undici span scrubbing tests
│   │   ├── tls-fixtures.test.ts        # TLS certificate fixture generation tests
│   │   ├── tls-logging.test.ts         # TLS watcher log-path redaction tests
│   │   └── tls.test.ts                 # TLS option creation and validation tests
│   └── integration/
│       ├── blob-integration.test.ts               # Azurite blob CRUD smoke test
│       ├── customer-map-blob-integration.test.ts  # Azurite: the map from set storage, signed, bounded reads
│       ├── delegation-integration.test.ts         # Azurite OAuth: links signed by user delegation key, opened and refused
│       ├── queue-integration.test.ts              # Azurite queue CRUD smoke test
│       ├── routes-integration.test.ts             # Azurite: the /mcp and /upload routes as mounted
│       ├── table-integration.test.ts              # Azurite table CRUD smoke test
│       ├── telemetry-scrub-integration.test.ts    # OTel span scrubbing with real undici
│       └── upload-integration.test.ts             # Streaming upload integration tests
├── infra/
│   ├── main.bicep                 # Full Azure infrastructure (Container Apps, Storage, OTel sidecar, alerts)
│   └── main.parameters.json       # Bicep parameter defaults
├── img/
│   ├── ApplicationInsights-Overview.png  # Azure Monitor dashboard screenshot
│   └── ApplicationInsights-Tools.png     # Per-tool breakdown screenshot
├── deploy_to_azure.ps1            # One-command deploy script (reads .env, syncs to azd, deploys)
├── .github/workflows/
│   └── ci.yml                     # GitHub Actions -- unit + integration tests
├── docker-compose.azurite.yml     # Azurite emulator for local integration tests
├── vitest.config.ts               # Unit test config (coverage, thresholds)
├── vitest.integration.config.ts   # Integration test config (Azurite)
├── .env.test                      # Azurite well-known credentials for tests
├── Dockerfile                     # Multi-stage build, non-root user
├── .dockerignore                  # Excludes .env, docs, infra from image
├── azure.yaml                     # Azure Developer CLI project definition
├── ENVIRONMENTS.md                # Multi-environment deployment guide (dev, test, prod)
├── CHANGELOG.md                   # Version history (Keep a Changelog)
├── release-notes/                 # Release notes, one file per version
├── THIRD-PARTY-LICENSES.md        # Licences of the libraries used
├── .azure.env.example             # Template for azd deployment environment variables
├── .env.example                   # Template for local environment variables
├── .gitignore                     # Ignores .env, dist, node_modules, docs
├── tsconfig.json                  # TypeScript configuration
├── package.json                   # Dependencies and scripts
└── LICENSE                        # Project licence
```

---

## Response Format Option

All 43 tools accept an optional `format` parameter that controls how structured data is returned:

| Value | Description |
|-------|-------------|
| `json` | **(default)** Standard JSON — best for programmatic consumption and MCP tool chaining. |
| `html` | Minimal HTML fragment (`<table>`, `<dl>`, `<pre>`) — designed for embedding in Teams Adaptive Cards, web chat, or Claude artifacts. No `<html>`/`<body>` wrappers. Elements carry CSS classes (`mcp-table`, `mcp-detail`, `mcp-raw`) for easy inline styling. |
| `md` | GitHub-Flavoured Markdown — GFM tables for arrays, bold key–value lists for objects. Ideal for chat UIs that render Markdown natively. |

**Example — request blob list as Markdown:**
```json
{
  "jsonrpc": "2.0",
  "method": "tools/call",
  "params": {
    "name": "blob-list",
    "arguments": { "containerName": "my-data", "format": "md" }
  },
  "id": 3
}
```

**HTML output classes** (for CSS targeting):
- `.mcp-title` — `<h3>` section heading
- `.mcp-table` — `<table>` for array-of-objects
- `.mcp-detail` — `<dl>` for single-object key–value
- `.mcp-nested` — `<pre>` for nested JSON inside a detail list
- `.mcp-raw` — `<pre>` for primitives or non-object data

---

## Structured Error Model

All 43 tools return **structured error JSON** when an operation fails. Instead of plain-text error messages, every error response uses `isError: true` with a single text content item containing a JSON object. This makes errors machine-parseable for automated retry logic, error routing, and client-side handling.

### Error Response Shape

When a tool call fails, the MCP response looks like:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "isError": true,
    "content": [
      {
        "type": "text",
        "text": "{\"error\":{\"code\":\"not_found\",\"status\":404,\"azureCode\":\"BlobNotFound\",\"message\":\"BlobNotFound: The specified blob does not exist.\",\"retryable\":false}}"
      }
    ]
  }
}
```

Parse the `text` field as JSON to access the structured payload:

```json
{
  "error": {
    "code": "not_found",
    "status": 404,
    "azureCode": "BlobNotFound",
    "message": "BlobNotFound: The specified blob does not exist.",
    "retryable": false
  }
}
```

### Error Codes

Every error includes a `code` field from this fixed set:

| Code | HTTP Status | Description | Extra Fields |
|------|-------------|-------------|--------------|
| `not_found` | 404 | The requested resource (blob, container, queue, table, share) does not exist. | — |
| `already_exists` | 409 | The resource already exists (container, queue, table, share). | — |
| `lease_lost` | varies | A lease or pop receipt is invalid, missing, or mismatched. Retry after re-acquiring. | — |
| `immutable` | 409 | The blob is protected by an immutability policy or legal hold. | `immutableUntil` (ISO 8601, when available) |
| `archived` | 409 | The blob is in the Archive tier and must be rehydrated before access. | `archiveStatus` (e.g. `"rehydrate-pending-to-hot"`) |
| `too_large` | — | The payload exceeds the maximum allowed size. | `maxBytes` |
| `rate_limited` | 429 | Too many requests — back off and retry. | `retryAfterSeconds` |
| `invalid` | 400 | A parameter or request value is invalid. | `field` (the invalid parameter name) |
| `forbidden` | 403 | The request is not authorised for this operation. | — |
| `delegation_key_unavailable` | Azure's status, or null | No user delegation key could be fetched to sign a link ([Signed links with a user delegation key](#signed-links-with-a-user-delegation-key)). The message gives a fixed reason, never Azure's words. Retryable when Azure was busy, timed out or failed. | `status` |
| `backend` | 5xx / null | An unexpected server-side or network error. | `azureCode`, `status` |

### Common Fields

| Field | Type | Description |
|-------|------|-------------|
| `code` | `string` | Error category from the fixed set above. |
| `status` | `number \| null` | HTTP status code from the Azure REST API, or `null` for non-HTTP errors. |
| `azureCode` | `string?` | The Azure-specific error code (e.g. `"ContainerNotFound"`, `"PopReceiptMismatch"`). |
| `message` | `string` | Human-readable message. Starts with the Azure code when known (e.g. `"BlobNotFound: ..."`). SAS signatures and sensitive parameters are automatically redacted. |
| `retryable` | `boolean` | `true` for `rate_limited` and `backend` with 5xx status. `false` for all other codes. |

### Handling Errors

```typescript
const response = await callTool("blob-read", { containerName: "docs", blobName: "missing.txt" });

if (response.isError) {
  const { error } = JSON.parse(response.content[0].text);

  switch (error.code) {
    case "not_found":
      console.log(`Resource not found: ${error.message}`);
      break;
    case "rate_limited":
      console.log(`Throttled — retry after ${error.retryAfterSeconds}s`);
      break;
    case "backend":
      if (error.retryable) {
        console.log("Transient failure — safe to retry");
      }
      break;
    default:
      console.log(`Error [${error.code}]: ${error.message}`);
  }
}
```

---

## Available Tools

### Blob Storage (14 tools)

| Tool | Description |
|------|-------------|
| `blob-container-create` | Create a blob container (idempotent). Use before uploading blobs to a new container. Use `util-to-container-name` to sanitise free-form text into a valid name. |
| `blob-container-delete` | **Destructive** — permanently delete a container and ALL blobs inside it. Verify with `blob-container-exists` first. |
| `blob-container-exists` | Check whether a container exists. Returns `{ exists: true/false }`. |
| `blob-list` | List blobs in a container, optionally filtered by virtual directory prefix or name prefix. Returns name, size, content type, etag, dates, and optional metadata. Set `includeVersions=true` to include blob version entries with `versionId` and `isCurrentVersion` fields. Use `pageSize` to control iterator page size. |
| `blob-create` | Upload or overwrite a blob (base64 content). MIME type is auto-detected from extension. Use `util-to-base64` to encode text first. Best for small/text files. |
| `blob-upload-from-url` | Upload a file by URL — the server fetches it server-side. **Ideal for large/binary files** (PDFs, images) that exceed LLM context limits. No base64 encoding needed. |
| `blob-head` | Get blob properties (metadata, content type, size, tier, immutability, legal hold) without downloading content. Supports version-specific lookups via `versionId`. Use to inspect a blob's state before reading, deleting, or changing its tier. |
| `blob-read` | Download blob content as base64, or set `returnUrl=true` to get a time-limited SAS URL instead. Use `util-from-base64` to decode text. Supports version-specific reads via `versionId`, partial reads via `maxBytes` (returns `truncated: true` when the blob is larger), and `contentDisposition` (`"attachment"` or `"inline"`) to control browser download behaviour when using SAS URLs. |
| `blob-delete` | **Destructive** — permanently delete a blob and its snapshots. Supports version-specific deletion via `versionId`. Returns a structured `immutable` error if the blob has an immutability policy or legal hold. |
| `blob-delete-batch` | **Destructive** — delete up to 256 blobs in a single request using the Azure Blob Batch API. Blobs that do not exist are reported as `not_found` (safe for retries). Per-blob errors (e.g. 429, 503) are reported individually in the results array, not thrown. Use instead of `blob-delete` when removing several blobs efficiently. |
| `blob-set-metadata` | Replace all custom metadata on a blob. Include existing keys you want to keep — this is a full replacement. |
| `blob-set-tier` | Change a blob's access tier (Hot, Cool, or Archive). Use for lifecycle cost optimisation. Moving to Archive is **potentially destructive** — archived blobs must be rehydrated before reading, which can take hours. Supports version-specific tier changes via `versionId` and `rehydratePriority` (High or Standard). |
| `blob-get-sas-url` | Generate a time-limited SAS URL for a specific blob. Use to grant temporary access without exposing account keys. Set `contentDisposition` to `"attachment"` to force file download, or `"inline"` to display in the browser. |
| `blob-get-container-sas` | Generate a time-limited SAS token for an entire container. Returns both the token and a ready-to-use connection string. |

### Queue Storage (8 tools)

| Tool | Description |
|------|-------------|
| `queue-create` | Create a queue (idempotent). Use before sending messages to a new queue. |
| `queue-delete` | **Destructive** — permanently delete a queue and ALL pending messages. Check queue properties via the `azure-queue:///queues/{queueName}/properties` resource first. |
| `queue-send-message` | Send a text message to a queue with optional TTL. For structured data, serialise as JSON string. |
| `queue-peek-messages` | Preview messages at the front of a queue WITHOUT removing them. Messages stay visible to other receivers. |
| `queue-receive-messages` | Receive and hide messages for processing. Call `queue-delete-message` after processing to permanently remove each message. |
| `queue-delete-message` | Permanently remove a processed message. Requires `messageId` + `popReceipt` from `queue-receive-messages`. |
| `queue-update-message` | Update a JSON message body with additive fields (state, progress, attempt, owner, details) and optionally renew the lease. Requires `messageId` + `popReceipt`. Message body must be a JSON object (max 64 KiB). |
| `queue-renew-lease` | Renew a message's visibility timeout (lease) without changing the body. Pass `messageText` from the receive response to preserve the body content. Requires `messageId` + `popReceipt`. |

### Table Storage (5 tools)

| Tool | Description |
|------|-------------|
| `table-create` | Create a table (idempotent). Use before upserting entities to a new table. |
| `table-delete` | **Destructive** — permanently delete a table and ALL entities. |
| `table-entity-upsert` | Insert or merge-update an entity. Pass `partitionKey`, `rowKey`, and a flat `entity` JSON object (`{"name": "Alice", "score": 95}`). Merge preserves existing properties not in the request. |
| `table-entity-query` | Query entities with an OData filter (e.g. `PartitionKey eq 'sales'`). Omit the filter to return all rows up to the limit. |
| `table-entity-delete` | **Destructive** — permanently delete a single entity by partition key + row key. |

### File Share (8 tools)

| Tool | Description |
|------|-------------|
| `fileshare-list-shares` | List all file shares with names and properties (quota, last modified). |
| `fileshare-create-share` | Create a file share (idempotent). Use before uploading files to a new share. |
| `fileshare-delete-share` | **Destructive** — permanently delete a share and ALL files/directories inside it. |
| `fileshare-create-directory` | Create a directory and any missing parents (idempotent). Or let `fileshare-upload-file` auto-create directories. |
| `fileshare-delete-directory` | Delete a directory (must be empty — remove all contents first). Use the `azure-fileshare:///shares/{shareName}/files` resource to check. |
| `fileshare-upload-file` | Upload a file (base64 content). Auto-creates parent directories. Use `util-to-base64` to encode text first. |
| `fileshare-read-file` | Download file content as base64. Use `util-from-base64` to decode text. |
| `fileshare-delete-file` | **Destructive** — permanently delete a file from a share. |

### Utilities (8 tools)

| Tool | Description |
|------|-------------|
| `util-to-base64` | Encode text to base64. Use BEFORE `blob-create` or `fileshare-upload-file` for text content. |
| `util-from-base64` | Decode base64 to text. Use AFTER `blob-read` or `fileshare-read-file` for text content. Not suitable for binary files. |
| `util-refresh-blob-sas` | Generate a fresh SAS URL for a specific blob. Use to replace an expired SAS URL. Set `contentDisposition` to `"attachment"` to force file download, or `"inline"` to display in the browser. |
| `util-refresh-container-sas` | Generate a fresh SAS token + connection string for a container. Use to replace an expired container SAS. |
| `util-get-content-type` | MIME type lookup by file name or extension. Returns `application/octet-stream` for unrecognised types. |
| `util-to-container-name` | Sanitise arbitrary text (email, URL, display name) into a valid Azure container name. Use BEFORE `blob-container-create`. |
| `util-get-upload-url` | Get the direct file upload endpoint URL, required fields, and usage examples. Use when uploading large or binary files that exceed base64/JSON-RPC limits. |
| `store-info` | Read-only snapshot of server runtime configuration, limits, disabled tools, auth mode, endpoints, and capabilities. Use to discover upload/body size limits and self-calibrate client behaviour. No secrets included. |

#### `store-info` — Server Configuration Discovery

The `store-info` tool returns a read-only snapshot of the server's runtime configuration and capabilities. It is intended for MCP clients to self-calibrate limits (e.g. max upload size, SAS expiry ceiling) and discover which tools are available without trial-and-error probing.

**Inputs:** `{ format?: "json" | "html" | "md" }` (default `"json"`)

**Output schema:**

```json
{
  "ok": true,
  "limits": {
    "maxUploadBytes": 5368709120,
    "maxJsonBodyBytes": 52428800,
    "sasMaxExpiryMinutes": 1440
  },
  "sas": {
    "protocol": "https",
    "signing": "account-key"
  },
  "disabledTools": [],
  "auth": {
    "mode": "shared_key",
    "accountName": "mystorageaccount"
  },
  "endpoints": {
    "blobServiceUrl": "https://mystorageaccount.blob.core.windows.net"
  },
  "capabilities": {
    "versions": null,
    "archiveTier": null,
    "maxContainerConcurrency": 4
  }
}
```

| Field | Description |
|-------|-------------|
| `limits.maxUploadBytes` | Maximum file size for `POST /upload` (env: `MAX_UPLOAD_BYTES`, default 5 GiB). |
| `limits.maxJsonBodyBytes` | Maximum JSON body size for `/mcp` (env: `MAX_JSON_BODY_BYTES`, default 50 MiB). |
| `limits.sasMaxExpiryMinutes` | Ceiling for SAS token lifetime (env: `SAS_MAX_EXPIRY_MINUTES`, default 1440). |
| `sas.protocol` | SAS protocol: `"https"` or `"https,http"` (env: `SAS_PROTOCOL`). |
| `sas.signing` | How the presenting account's links are signed: `"account-key"` or `"user-delegation"` (env: `SAS_SIGNING`; a customer's account always `"account-key"`). |
| `disabledTools` | Canonical (lowercase) list of tools disabled via `DISABLED_TOOLS`. |
| `auth.mode` | Authentication mode: `"shared_key"`, `"managed_identity"`, or `"dual"`. |
| `auth.accountName` | The storage account the presented key opens: the server's own account (`AZURE_STORAGE_ACCOUNT_NAME`), or with a customer map, the presenting customer's own account. |
| `endpoints.blobServiceUrl` | Base URL for blob service operations (respects Azurite overrides). |
| `capabilities.versions` | `null` (unknown); `true`/`false` if blob versioning support is detected. |
| `capabilities.archiveTier` | `null` (unknown); `true`/`false` if Archive tier operations are permitted. |
| `capabilities.maxContainerConcurrency` | Indicative concurrency for upload streaming (default 4). Not a strict guarantee. |

> **Security:** No secrets, keys, SAS tokens, or connection strings are included in the output.

### MCP Resources (12 resources)

Resources provide **read-only, URI-addressable** access to storage data. Unlike tools (which are actions), resources allow agents to directly attach storage data as LLM context without invoking a tool call. Resources complement the tools above — use resources for reading/browsing and tools for mutations.

#### Blob Storage Resources (4)

| Resource URI | Description |
|---|---|
| `azure-blob:///containers` | List all blob containers. Starting point to discover containers before reading blobs. Returns JSON with name and index. |
| `azure-blob:///containers/{containerName}/properties` | Container properties and metadata (lease status, immutability policy, legal hold). |
| `azure-blob:///containers/{containerName}/blobs` | List all blobs in a container with name, size, content type, and last-modified date. |
| `azure-blob:///containers/{containerName}/blobs/{blobName}` | Read blob content. Text blobs returned as UTF-8 text; binary blobs as base64. |

#### File Share Resources (4)

| Resource URI | Description |
|---|---|
| `azure-fileshare:///shares` | List all file shares. Starting point to discover shares before browsing directories. Returns JSON with name and index. |
| `azure-fileshare:///shares/{shareName}/files/{directoryPath}` | List files and subdirectories in a directory. Use empty directoryPath for root. Returns name, type, size. |
| `azure-fileshare:///shares/{shareName}/file/{directoryPath}/{fileName}` | Read file content. Text files returned as UTF-8 text; binary files as base64. |
| `azure-fileshare:///shares/{shareName}/properties/{directoryPath}/{fileName}` | File properties (size, content type, timestamps, metadata) without downloading content. |

#### Queue Storage Resources (2)

| Resource URI | Description |
|---|---|
| `azure-queue:///queues` | List all queues. Messages are accessed via tools (not resources) because receiving has side effects. |
| `azure-queue:///queues/{queueName}/properties` | Queue properties including approximate message count and metadata. |

#### Table Storage Resources (2)

| Resource URI | Description |
|---|---|
| `azure-table:///tables` | List all tables. Use before querying or upserting entities via tools. |
| `azure-table:///tables/{tableName}/entities/{partitionKey}/{rowKey}` | Get a single entity by composite key. Faster than a query when you know the exact key. |

---

## Uploading Large / Binary Files

MCP uses JSON-RPC, so all tool parameters are JSON strings. For small files, `blob-create` works well with base64 encoding. But for large or binary files (PDFs, images, videos), base64 encoding is impractical — especially when the LLM context window can't hold a multi-MB encoded string.

Three approaches solve this:

### Option 1 — `blob-upload-from-url` MCP tool (recommended for AI agents)

Give the server a URL; it fetches and uploads server-side. No base64 needed — the LLM only passes a short URL string:

```json
{
  "jsonrpc": "2.0",
  "method": "tools/call",
  "params": {
    "name": "blob-upload-from-url",
    "arguments": {
      "containerName": "documents",
      "blobName": "reports/annual-report.pdf",
      "sourceUrl": "https://example.com/files/annual-report.pdf"
    }
  },
  "id": 1
}
```

The URL must be publicly accessible or include authentication (e.g. a SAS URL from another storage account). The server detects the MIME type from the HTTP response headers.

### Option 2 — `POST /upload` REST endpoint (recommended for scripts / CI / clients)

Upload files directly via standard multipart form-data — the same format used by HTML file inputs and `curl`. No MCP or JSON-RPC involved:

```bash
# Upload a PDF
curl -X POST https://<your-app>.azurecontainerapps.io/upload \
  -H "X-API-Key: <your-api-key>" \
  -F "file=@./annual-report.pdf" \
  -F "containerName=documents" \
  -F "blobName=reports/annual-report.pdf"

# Upload with metadata
curl -X POST https://<your-app>.azurecontainerapps.io/upload \
  -H "X-API-Key: <your-api-key>" \
  -F "file=@./photo.jpg" \
  -F "containerName=images" \
  -F "blobName=photos/vacation.jpg" \
  -F 'metadata={"photographer":"Alice","location":"Paris"}'
```

**Python example:**
```python
import requests

response = requests.post(
    "https://<your-app>.azurecontainerapps.io/upload",
    headers={"X-API-Key": "<your-api-key>"},
    files={"file": open("report.pdf", "rb")},
    data={
        "containerName": "documents",
        "blobName": "reports/report.pdf",
    },
)
print(response.json())
# → {"success": true, "blobName": "reports/report.pdf", "contentType": "application/pdf", "size": 2048576, ...}
```

| Field | Required | Description |
|-------|----------|-------------|
| `file` | **Yes** | The file to upload (multipart form field) |
| `containerName` | **Yes** | Target blob container |
| `blobName` | No | Blob name (defaults to the uploaded filename) |
| `metadata` | No | JSON string of key-value metadata |

**When an upload fails** after the form is read, the answer is HTTP 500 (or 504 for a timeout) with the structured error's `code` (see [Error Codes](#error-codes)) and a fixed sentence for it, for example `{"code": "not_found", "error": "The container does not exist.", "suggestion": "..."}`. Azure's own message is never sent (it carries its request id and time); the log records the cause by its codes. A form that cannot be parsed answers HTTP 400 with `{"code": "invalid", "error": "The multipart form could not be parsed."}`.

**Streaming:** The `/upload` endpoint streams files directly to Azure Blob Storage without buffering the entire file in memory or on disk. This keeps server memory bounded even for multi-GB uploads. Oversized files (exceeding `MAX_UPLOAD_BYTES`, default 5 GiB) are rejected with HTTP 413 and a structured JSON body containing `code: "too_large"` and `maxBytes`.

**Limits:** Default 5 GiB per upload (configurable via `MAX_UPLOAD_BYTES`). For larger files, use Option 3 below.

### Option 3 — SAS URL direct upload (for very large files)

Use `blob-get-container-sas` to generate a write-enabled SAS URL, then upload directly to Azure Storage from any HTTP client — bypassing the MCP server entirely:

```json
{
  "jsonrpc": "2.0",
  "method": "tools/call",
  "params": {
    "name": "blob-get-container-sas",
    "arguments": {
      "containerName": "documents",
      "permissions": "rwl",
      "expiryHours": 1
    }
  },
  "id": 1
}
```

Then upload directly to Azure Blob Storage using the SAS token from the response, with no size limit from the MCP server.

A too-large `POST /upload` that names `containerName` and `blobName` in its query string is also answered (HTTP 413) with `directUploadUrl`: a write-only link for that one blob, signed with `SAS_PROTOCOL`, valid for `UPLOAD_LINK_EXPIRY_MINUTES` within `SAS_MAX_EXPIRY_MINUTES` (see [Signed links with a user delegation key](#signed-links-with-a-user-delegation-key)).

---

## Serving several customers (customer map)

By default the server serves one storage account with one key. With a **customer map**, one server also serves every customer the map names, each from its **own storage account**, with its secrets kept in its **own Key Vault**. Shared processing, separate data: a customer is added, frozen or removed by changing the map, with no deploy. The map is a file the deployment mounts (`CUSTOMER_MAP_FILE`), or it is read from the server's own storage account (`CUSTOMER_MAP_SOURCE=set-storage`), where a new signed map is taken with no restart either. Without a map nothing below applies and the server behaves exactly as before (v1.5.1).

### Which account a request reaches

The key a request presents decides its account, and nothing else can:

| Key presented | Account served | Notes |
|---|---|---|
| `MCP_API_KEY` | The server's own account (`AZURE_STORAGE_ACCOUNT_NAME`) | Unchanged: for the host application's own data, such as a shared work queue (and, with `CUSTOMER_MAP_SOURCE=set-storage`, the customer map). |
| A customer's own key | That customer's own account alone | Every tool, resource, signed link (SAS), queue call and `POST /upload`. |
| Any other key | None: HTTP 401 | Also a customer that is frozen, removed, or whose secrets cannot be read. |

`store-info` (`auth.accountName`) answers the account the presented key opens, so a client can check it is talking to the right account before it calls anything else. Each customer has its own rate-limit budget.

### The customer map

JSON. The server reads these fields of each customer and ignores the rest:

```json
{
  "version": 1,
  "serial": 7,
  "customers": [
    {
      "id": "t_01jfz8a7k3m9q2w4e6r8t0y2u4",
      "state": "active",
      "vault": "https://<customer-vault-name>.vault.azure.net",
      "secrets": { "storageServerKey": "mcp-api-key" }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `id` | The customer's id: `t_` and 26 lower-case letters and digits. Its storage account name is derived from it: `CUSTOMER_STORAGE_PREFIX`, then the id's last (24 - prefix length) characters (with `kdc`, the example above is `kdc8a7k3m9q2w4e6r8t0y2u4`). |
| `state` | `active` or `frozen`. A frozen customer is not served. |
| `vault` | The customer's own Key Vault. No two customers may share one, nor derive the same account name. |
| `secrets.storageServerKey` | The name of the secret in that vault holding the customer's own key to this server. A customer without it has no storage and is not served. |

The map is checked whole: one wrong entry refuses the whole map. No customer's derived account may be the server's own account (`AZURE_STORAGE_ACCOUNT_NAME`), so a customer's key can never open the account that holds the server's own data.

### Where the map is read from

| `CUSTOMER_MAP_SOURCE` | Where | Read again | At start-up, a map that cannot be read or is refused |
|---|---|---|---|
| `file` (the default) | `CUSTOMER_MAP_FILE`, usually a mounted volume; with `CUSTOMER_MAP_PUBLIC_KEYS` set, its signature in `<file>.jws` beside it | Checked for a change every `CUSTOMER_MAP_RELOAD_SECONDS` | Stops the server, as a missing account setting does |
| `set-storage` | `map.json` and its signature `map.json.jws` in the container `kd-customer-map` of the server's own storage account, read with the server's own key (or its managed identity with `AZURE_USE_MANAGED_IDENTITY=true`) at its own address (`AZURE_BLOB_SERVICE_URL` when set) | Every `CUSTOMER_MAP_REREAD_SECONDS` | The server starts and serves its own account; no customer is served until a good map is read |

With `set-storage`, whoever may write the container `kd-customer-map` changes the map with no deploy and no restart, so the map read from it must be signed (below). That is more than the identity that publishes the map: anyone with write access to the account, and every holder of `MCP_API_KEY` (the server's own blob tools reach its own account), can write it too. The signature is what stops them changing what the map says, so keep `MCP_API_KEY` to the host application's own processes, as before. The server only reads the container: it needs nothing beyond the access it already has to its own account. Every read (the map, its signature and the serial record below) is bounded at `CUSTOMER_MAP_MAX_BYTES` (only that many bytes and one more are asked for) and at `CUSTOMER_MAP_READ_TIMEOUT_MS`.

### Signed maps

The host application signs the map's exact bytes with **ML-DSA-87** (FIPS 204) and keeps the signature beside it as a detached compact JWS (`<header>..<signature>`, RFC 7515 appendix F). The server checks it offline against the public keys in `CUSTOMER_MAP_PUBLIC_KEYS`: a JWKS, as the host application publishes it, `{"keys":[{"kty":"AKP","alg":"ML-DSA-87","pub":"<base64url>","kid":"<thumbprint>","use":"sig"}]}`. A map is taken only when all of these hold:

- the header names the algorithm `ML-DSA-87` (pinned: no other algorithm is ever tried) and the type `kd-customer-map+jws`;
- its `kid` is the SHA-256 thumbprint (RFC 7638, over `alg`, `kty` and `pub`) of a listed key, and the signature verifies over the header and the map's exact text. List two keys while a key is rotated: the current one and the one before;
- its `cell` is this set's id, `CUSTOMER_MAP_CELL_ID`, so a map signed for another set is refused;
- its `serial` is higher than the highest taken, or the same serial with the same text (a map signed again). The highest is the server's own and, with `set-storage`, also the one the host application keeps for the set in `kd-customer-map-seen/<cell id>.json`. The server reads that record (it never writes it) before it takes a changed map, so a restart cannot put back a map older than the record; a record it cannot read, or that is not the host application's, refuses the map;
- when `CUSTOMER_MAP_MAX_AGE_DAYS` sets a bound (off by default), its signature's issue time (`iat`) is within it;
- the map passes its own check, above.

**What the serial record protects, and what it does not.** The record is unsigned and sits in the server's own account, so whoever can write that account (see above) can delete it, or raise it. With no record, a server process that has not yet taken a map (after a restart, or a new replica) takes any older map validly signed for this set; the server logs a warning when it takes its first map with no record (`Customer map taken with no record of the highest serial the set has taken`). A record with a serial higher than any real map makes every new map refused (`serial_fell`) until it is corrected: the server fails closed. To bound how old a replayed map can be, set `CUSTOMER_MAP_MAX_AGE_DAYS`, and have the host application sign the map again within that time.

A signature is required of every map read from the set's storage (`CUSTOMER_MAP_PUBLIC_KEYS` and `CUSTOMER_MAP_CELL_ID` are then required settings), and of a map file once `CUSTOMER_MAP_PUBLIC_KEYS` is set. A signature that is there is always checked. Without public keys a map file is trusted as the deployment that mounts it is, as in v1.6.0: its signature file is not read, and a map whose serial goes down is applied with a warning. For local development only, `CUSTOMER_MAP_ALLOW_UNSIGNED=true` lets the set-storage source take an unsigned map; the server refuses to start with it when `NODE_ENV=production`, which the Docker image sets.

**Fail closed.** A map that is refused, or cannot be read, changes nothing: the map in force stays in force (with none in force, no customer is served). The refusal is logged once for each refused text, with its reason code (`unreadable`, `unsigned`, `no_keys`, `malformed_signature`, `unknown_key`, `bad_signature`, `wrong_cell`, `too_old`, `bad_entry`, `set_account`, `serial_fell` or `serial_reused`), the rule or field that failed (for `unknown_key`, the untrusted key's public thumbprint; for a read that failed, the fixed container and blob names) and the serial in force: never a customer's id, a vault, an account, an address or the map's text. Integrity failures are logged as errors, with one allowance: the host application writes the map and then its signature, so a read between the two finds no signature (`unsigned`) or the old one (`bad_signature`). Either is read again at once; if it is still refused it is logged as a warning, and as an error when the next check is refused the same way too, whatever the pair (so a writer who changes the pair before every read cannot keep it a warning). A map taken is logged with its serial, its source and the key that signed it.

**On change**, a customer added is read from its vault and served from its first request; a customer removed, frozen or whose entry changes has its key refused and its account key dropped in the same step as the map is taken. A customer removed, or whose vault changes, also has its vault client dropped; a frozen customer's key is still read, only to compare it with the others (below).

Why ML-DSA-87: see [Post-quantum review](#post-quantum-review).

### Each customer's secrets

From each customer's own vault the server reads two secrets with its **managed identity** (`AZURE_CLIENT_ID` for a user-assigned identity, otherwise the system-assigned one; no other credential source is tried):

- the secret the map names in `secrets.storageServerKey`: the customer's own key to this server;
- `CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET` (default `storage-account-key`): the customer's storage account key.

Grant the server's identity read (`get`) on exactly these two secrets in each customer's vault, and nothing else. Clients that call the server on a customer's behalf need the customer's key, never its account key. A frozen customer is not served, but its key (never its account key) is still read so that no other customer can be given the same key. Keep the server's read on a frozen customer's key: a frozen key that cannot be read cannot be compared, and is logged as an error until it can.

The secrets are kept for `CUSTOMER_SECRET_CACHE_SECONDS`, read again on the tick that still leaves one reload interval and two vault timeouts before they expire (so a read always lands in time), and never used past it; only a SHA-256 digest of each customer's key is held in memory. At most `CUSTOMER_VAULT_CONCURRENCY` vaults are read at once across the server; customers whose secrets are held are read first (soonest to expire first) and customers whose reads fail last, so an unreachable vault never holds back another customer's refresh. So:

- a key rotated in a vault is taken within `CUSTOMER_SECRET_CACHE_SECONDS` (the old key stops working then too);
- to stop serving a customer at once, freeze or remove it in the map (within `CUSTOMER_MAP_RELOAD_SECONDS` for a map file, `CUSTOMER_MAP_REREAD_SECONDS` for a map in the set's storage);
- a read that fails refuses that customer once what was read before expires, and is retried on every tick. It never falls back to any other account.

**Refusals**, each logged once with the customer's id and a reason code: `secret_missing`, `forbidden`, `throttled`, `timeout`, `empty_secret`, `vault_error`, `weak_key` (shorter than `CUSTOMER_API_KEY_MIN_LENGTH`), `invalid_account_key` (not base64), and `duplicate_key`. No two keys may be equal: a key held by two customers (frozen ones included) opens neither, and stays refused for as long as the server runs even if one holder is later frozen or removed, so every holder must be given a new key. A customer whose key equals `MCP_API_KEY` is refused; give it a new key and rotate `MCP_API_KEY`, which keeps opening the server's own account.

Logs and telemetry carry a customer's id and these reason codes at most: never a key, an account key, a vault address, the map's location or its content. Requests to Key Vault are not traced at all (a vault's host name may name its customer); their outcome is in the log.

### Renamed settings (v1.7.0)

The customer map settings that began with `KD_` (the host application's prefix) have new names without it. The old names still work, so existing deployment templates need no change: each setting is read under its new name first, and under its old name only when the new one is unset or empty. A setting read under its old name is logged once at start-up as a warning naming both names (never the value); one set under both names uses the new name's value, and the warning says the old one is ignored.

| New name | Old name (deprecated) |
|---|---|
| `CUSTOMER_MAP_FILE` | `KD_CUSTOMER_MAP_FILE` |
| `CUSTOMER_MAP_SOURCE` | `KD_CUSTOMER_MAP_SOURCE` |
| `CUSTOMER_STORAGE_PREFIX` | `KD_CUSTOMER_STORAGE_PREFIX` |
| `CUSTOMER_MAP_MAX_CUSTOMERS` | `KD_CUSTOMER_MAP_MAX_CUSTOMERS` |
| `CUSTOMER_MAP_REREAD_SECONDS` | `KD_CUSTOMER_MAP_REREAD_SECONDS` |
| `CUSTOMER_MAP_PUBLIC_KEYS` | `KD_CUSTOMER_MAP_PUBLIC_KEYS` |
| `CUSTOMER_MAP_CELL_ID` | `KD_CELL_ID` |
| `CUSTOMER_MAP_MAX_AGE_DAYS` | `KD_CUSTOMER_MAP_MAX_AGE_DAYS` |

---

## Signing in with a managed identity

With `AZURE_USE_MANAGED_IDENTITY=true` the server signs in to its storage account with its managed identity, and `AZURE_STORAGE_ACCOUNT_KEY` may be left unset (v1.8.0 and later). A rotation of the account's keys then changes nothing the server does with data.

| Setting | Value | What it does |
|---|---|---|
| `AZURE_USE_MANAGED_IDENTITY` | `true` | Every client signs in with the managed identity. |
| `AZURE_CLIENT_ID` | the user-assigned identity's client id | Which identity. Unset: the system-assigned identity. Set it whenever the app has only a user-assigned identity, as the template in `infra/` gives it. |
| `AZURE_STORAGE_ACCOUNT_KEY` | unset, or the key | Not needed to register a tool or to serve a request. When set, it is used only to sign links (SAS). |

**One credential for everything.** Every client the server makes, for blobs, queues, tables and file shares, in the tools, the resources, the `/upload` route and the customer map reader, signs in with one credential made once a process ([`identity-credential.ts`](src/utils/identity-credential.ts)). Each request builds a fresh MCP server, but they all share that credential, which keeps its token until shortly before it expires, so a request asks the token endpoint for nothing new. `@azure/identity` is loaded on the first token request, so a server that signs in with its key never loads it.

- With `NODE_ENV=production` (the image's default) the credential is a `ManagedIdentityCredential` and nothing else: a stray environment credential or a developer's sign-in cannot stand in for the identity.
- Otherwise (a developer's machine) it is a `DefaultAzureCredential`, so an Azure CLI sign-in works.

**Roles the identity needs**, on the storage account (or narrower, where the service allows it), for the services the server is used for:

| Service | Role | Needed for |
|---|---|---|
| Blob | Storage Blob Data Contributor | The blob tools and resources, `/upload`, and the customer map reader (Storage Blob Data Reader on `kd-customer-map` is enough for the reader alone) |
| Queue | Storage Queue Data Contributor | The queue tools and resources |
| Table | Storage Table Data Contributor | The table tools and resources |
| File share | Storage File Data Privileged Contributor (`infra/main.bicep` does not grant it) | The file share tools and resources. Azure Files takes a token over REST only with the backup intent, which the server sends; share-level operations (listing, creating and deleting shares) are not served over a token, and answer Azure's error |

A role can take a few minutes to apply after it is granted. Grant the roles before the server is switched to the identity. Disable the tools for a service the identity has no role on (`DISABLED_TOOLS`); a call to one answers Azure's refusal (`forbidden`).

**Signed links.** From v1.9.0, with the identity and no key, links are signed with a user delegation key (`SAS_SIGNING=auto`, the default, or `user-delegation`); see [Signed links with a user delegation key](#signed-links-with-a-user-delegation-key). With the key also set and `SAS_SIGNING=auto`, links are signed with the key, as before. (In v1.8.0 alone, without the key, the link tools answered a structured error.)

**When the identity cannot get a token** (no identity, or the token endpoint failed), a tool answers `backend` with the error's kind alone (for example `CredentialUnavailableError`), a resource read and `/upload` answer the same sentence, and the log carries the same kind: never the error's message, which can name the identity and the token endpoint. The startup banner says `DefaultAzureCredential, as NODE_ENV is not production` when the developer credential chain is in use.

**Unchanged with `AZURE_USE_MANAGED_IDENTITY=false`** (the default): every client signs with the account key, as in v1.7.0. A customer's own account (see [Serving several customers](#serving-several-customers-customer-map)) is still reached with that customer's own key.

---

## Signed links with a user delegation key

From v1.9.0 a link (SAS) can be signed with a **user delegation key**, which the server fetches from Azure with its managed identity, instead of the account key. With the identity and no key, the server then needs no key at all, and the account can refuse key sign-in (`allowSharedKeyAccess: false`), which still allows user delegation links.

| Setting | Default | What it does |
|---|---|---|
| `SAS_SIGNING` | `auto` | `auto`: the account key when one is set (as before), else a user delegation key. `user-delegation`: always a user delegation key, never the key, even when one is set (needs `AZURE_USE_MANAGED_IDENTITY=true`). `account-key` (or `key`): always the key (needs `AZURE_STORAGE_ACCOUNT_KEY`). |
| `USER_DELEGATION_KEY_REFRESH_SECONDS` | `300` | How long one user delegation key is used before the next is fetched (60 to 86400). |
| `UPLOAD_LINK_EXPIRY_MINUTES` | `60` | The life of the direct upload link a too-large `/upload` is given, never longer than `SAS_MAX_EXPIRY_MINUTES`. |

**Every signing path** signs the same way ([`sas-signing.ts`](src/utils/sas-signing.ts)): `blob-get-sas-url`, `blob-read` with `returnUrl`, `blob-get-container-sas`, `util-refresh-blob-sas`, `util-refresh-container-sas`, and the direct upload link of a too-large `/upload`. (`util-get-upload-url` signs nothing: it describes `POST /upload`.) A delegated link carries the fields `skoid`, `sktid`, `skt`, `ske`, `sks` and `skv`, and a requested `contentDisposition` is signed into it as with the key.

**One key a refresh period** ([`user-delegation.ts`](src/utils/user-delegation.ts)). One key is held for each account and reused for `USER_DELEGATION_KEY_REFRESH_SECONDS`; the first link after that fetches the next. Each key is asked to be valid from the moment it is fetched for the refresh period plus `SAS_MAX_EXPIRY_MINUTES`, so a link signed just before the refresh, for the longest life allowed, still ends before its key. Azure allows a key at most seven days, so the server refuses to start when the two settings add up to more (only when links may be signed by user delegation).

**What a delegated link can do.** Azure checks each use against both the link's own permissions and the identity's role on the account: a link never grants more than the identity has. Revoking the account's user delegation keys (`revokeUserDelegationKeys`) ends every link signed with them at once; the server signs with a new key within `USER_DELEGATION_KEY_REFRESH_SECONDS`, and until then new links fail in the same way.

**The role.** Get User Delegation Key needs `Microsoft.Storage/storageAccounts/blobServices/generateUserDelegationKey/action` at the account, which Storage Blob Data Contributor includes (Storage Blob Delegator grants it alone).

**When a key cannot be fetched**, the tool answers the structured error `delegation_key_unavailable`, with Azure's HTTP status and a fixed reason (`the identity may not ask for one`, `Azure Storage is busy`, `the managed identity could not get a token`, `the request timed out`, `Azure Storage could not answer`); it is retryable for the last three kinds. Under `user-delegation` it never falls back to the key. A too-large upload is refused as before, with no link in its answer.

**The direct upload link** of a too-large `/upload` (with `containerName` and `blobName` in the query) is signed for its one blob, write only (`sp=w`, `sr=b`), with `SAS_PROTOCOL`, at the account's own blob address (`AZURE_BLOB_SERVICE_URL` when set), for `UPLOAD_LINK_EXPIRY_MINUTES` within the ceiling. Until v1.8.0 it was signed for the whole container (`rwl`), on HTTPS and HTTP, for an hour, whatever the settings said. A container name Azure would refuse, a blob name longer than 1,024 characters or holding a control character or backslash, or a repeated parameter, gets no link.

**A delegated link names its signer**: `skoid` and `sktid` are the identity's object id and its tenant, as Azure builds such links. The server's logs redact both, as they do `sig`.

**A customer's own account** (customer map) is still reached, and its links signed, with that customer's own key, whatever `SAS_SIGNING` says for the server's own account.

---

## Prerequisites

- [Node.js](https://nodejs.org/) 26+
- An **Azure Storage Account** with access keys
- [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/) + [Azure Developer CLI (`azd`)](https://learn.microsoft.com/en-us/azure/developer/azure-developer-cli/) for deployment

---

## Quick Start (Local Development)

### 1. Clone and install

```bash
git clone https://github.com/<your-username>/mcp-azure-storage.git
cd mcp-azure-storage
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env` with your values:

```env
PORT=3000
MCP_API_KEY=your-secret-api-key-here

AZURE_STORAGE_ACCOUNT_NAME=yourstorageaccount
AZURE_STORAGE_ACCOUNT_KEY=youraccountkey
```

> **Finding your storage account key:**
> Azure Portal → Storage Account → **Access keys**, or via CLI:
> ```bash
> az storage account keys list --account-name yourstorageaccount --query "[0].value" -o tsv
> ```

### 3. Run the dev server

```bash
npm run dev
```

You should see:

```
  MCP Azure Storage Server v1.4.0
   MCP endpoint : http://localhost:3000/mcp
   Upload       : http://localhost:3000/upload
   Health check : http://localhost:3000/health
   Mode         : Stateless (per-request, multi-replica safe)
   TLS          : DISABLED (plain HTTP)
   API key auth : ENABLED
   CORS         : ENABLED
   Rate limit   : MCP 3000 / Upload 600 per 900s (API-key-aware)
   JSON limit   : 50mb
   Upload limit : 5120mb (streaming to Azure)
```

### 4. Verify

```bash
curl http://localhost:3000/health
# → {"status":"healthy"}
```

> **Health check under TLS:** When running with `TLS_CERT_FILE` and `TLS_KEY_FILE`,
> the server listens on HTTPS. If your certificate is self-signed (common in dev),
> `curl` will reject it. Use `--insecure` (or `-k`) to skip verification:
>
> ```bash
> curl -k https://localhost:3000/health
> # → {"status":"healthy"}
> ```
>
> In containers where `curl` is not installed, you can use Node.js directly:
>
> ```bash
> node -e "const https=require('https');https.get('https://localhost:3000/health',{rejectUnauthorized:false},r=>{let d='';r.on('data',c=>d+=c);r.on('end',()=>{console.log(d);process.exit(r.statusCode===200?0:1)})})"
> ```

---

## Testing with Postman

All requests go to `POST http://localhost:3000/mcp` with headers:

```
Content-Type: application/json
Accept: application/json, text/event-stream
X-API-Key: <your-api-key>
```

> **Important:** The MCP SDK requires `Accept: application/json, text/event-stream` exactly — `*/*` will not work.

### Stateless mode (recommended for HTTP testing)

Skip `initialize` entirely — send tool calls directly:

**List tools:**
```json
{
  "jsonrpc": "2.0",
  "method": "tools/list",
  "params": {},
  "id": 1
}
```

**Call a tool:**
```json
{
  "jsonrpc": "2.0",
  "method": "tools/call",
  "params": {
    "name": "blob-list",
    "arguments": { "containerName": "my-container" }
  },
  "id": 2
}
```

**List resources:**
```json
{
  "jsonrpc": "2.0",
  "method": "resources/list",
  "params": {},
  "id": 3
}
```

**Read a resource:**
```json
{
  "jsonrpc": "2.0",
  "method": "resources/read",
  "params": {
    "uri": "azure-blob:///containers"
  },
  "id": 4
}
```

### Stateful mode (for MCP clients)

Send `initialize` first — the response includes a `Mcp-Session-Id` header. Pass it on all subsequent requests:

```
Mcp-Session-Id: <session-id-from-init-response>
```

---

## Testing with MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

Set transport to **Streamable HTTP**, URL to `http://localhost:3000/mcp`, and add header `X-API-Key: <your-key>`.

---

## Connecting to AI Assistants

### RooCode (VS Code)

RooCode supports Streamable HTTP transport natively. Add to your VS Code MCP settings (`.vscode/mcp.json` or global settings):

**Local dev server:**
```json
{
  "mcpServers": {
    "azure-storage": {
      "url": "http://localhost:3000/mcp",
      "transport": "streamable-http",
      "headers": {
        "X-API-Key": "<your-api-key>"
      }
    }
  }
}
```

**Remote (Azure-deployed) server:**
```json
{
  "mcpServers": {
    "azure-storage": {
      "url": "https://<your-app>.azurecontainerapps.io/mcp",
      "transport": "streamable-http",
      "headers": {
        "X-API-Key": "<your-production-api-key>"
      }
    }
  }
}
```

### Claude Desktop

Claude Desktop does not natively support remote HTTP MCP servers — it only connects to local stdio processes. To bridge the gap, use [`mcp-remote`](https://www.npmjs.com/package/mcp-remote), which acts as a local stdio-to-HTTP proxy.

**Prerequisites:** [Node.js](https://nodejs.org/) 26+ must be installed.

**Setup:**

1. Open Claude Desktop → **Settings** → **Developer** → **Local MCP Servers** → **Edit Config**
2. Add the following to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mcp-azure-storage": {
      "command": "C:\\PROGRA~1\\nodejs\\npx.cmd",
      "args": [
        "-y",
        "mcp-remote",
        "https://<your-app>.azurecontainerapps.io/mcp",
        "--header",
        "X-API-Key: <your-production-api-key>",
        "--transport",
        "http-first"
      ]
    }
  }
}
```

> **macOS / Linux** — replace `"command"` with `"npx"` (assuming Node.js is on your PATH):
> ```json
> {
>   "mcpServers": {
>     "mcp-azure-storage": {
>       "command": "npx",
>       "args": [
>         "-y",
>         "mcp-remote",
>         "https://<your-app>.azurecontainerapps.io/mcp",
>         "--header",
>         "X-API-Key: <your-production-api-key>",
>         "--transport",
>         "http-first"
>       ]
>     }
>   }
> }
> ```

3. Restart Claude Desktop. The MCP server should appear in the tools list.

**How it works:** `mcp-remote` runs as a local stdio process that Claude Desktop spawns. It forwards all MCP JSON-RPC messages over HTTP to your remote Azure endpoint, passing the `X-API-Key` header for authentication. The `--transport http-first` flag tells it to prefer Streamable HTTP transport (matching this server's transport).

**For local development**, point at `http://localhost:3000/mcp` instead of the Azure URL:

```json
{
  "mcpServers": {
    "mcp-azure-storage": {
      "command": "C:\\PROGRA~1\\nodejs\\npx.cmd",
      "args": [
        "-y",
        "mcp-remote",
        "http://localhost:3000/mcp",
        "--header",
        "X-API-Key: <your-local-api-key>",
        "--transport",
        "http-first"
      ]
    }
  }
}
```

---

## Deploy to Azure

### Quick Deploy (Recommended)

The [`deploy_to_azure.ps1`](deploy_to_azure.ps1) script automates the entire deployment process. It reads your `.env` file, syncs the relevant variables into the azd environment, and runs `azd up` — so you only need to maintain **one `.env` file** for both local development and Azure deployment.

```powershell
# Full provision + deploy (reads .env, syncs to azd, runs azd up)
.\deploy_to_azure.ps1

# Code-only redeploy — faster, skips Bicep infrastructure provisioning
.\deploy_to_azure.ps1 -SkipProvision

# Use a different env file
.\deploy_to_azure.ps1 -EnvFile ".env.production"

# Enable one-way lifecycle policy (Cold after 15d, Archive after 90d)
.\deploy_to_azure.ps1 -LifecyclePolicy one-way

# Enable smart lifecycle policy (Cool after 30d inactivity, auto-reheat on access)
.\deploy_to_azure.ps1 -LifecyclePolicy smart
```

| Flag | Description |
|------|-------------|
| `-EnvFile <path>` | Path to the `.env` file. Defaults to `.env` in the script directory. |
| `-SkipProvision` | Runs `azd deploy` instead of `azd up` (skips Bicep provisioning). Use when only code has changed. |
| `-LifecyclePolicy <mode>` | Controls automatic blob access-tier transitions on new storage accounts. Values: `none` (default), `one-way`, `smart`. See below. |

**What the script does:**
1. Parses your `.env` file for uncommented `KEY=VALUE` lines
2. Syncs `AZURE_STORAGE_ACCOUNT_NAME`, `AZURE_STORAGE_ACCOUNT_KEY`, and `MCP_API_KEY` into the active azd environment
3. Sets optional infrastructure flags (e.g. lifecycle policy)
4. Shows a deployment summary with confirmation prompt
5. Runs `azd up` (or `azd deploy` with `-SkipProvision`)
6. Displays the MCP endpoint URL on success

#### Storage Lifecycle Policy

The `-LifecyclePolicy` parameter controls automatic blob access-tier transitions that reduce storage costs without any application changes. Three modes are available:

| Mode | Description |
|------|-------------|
| `none` | **(default)** No lifecycle rules. All blobs stay in Hot tier. |
| `one-way` | Blobs move to cheaper tiers based on modification date and never automatically return. Cold after 15 days, Archive after 90 days. Archived blobs must be manually rehydrated (via the `blob-set-tier` tool) before they can be read. |
| `smart` | Blobs move to Cool tier after 30 days of inactivity (no reads), then automatically promote back to Hot when accessed. Enables access-time tracking on the storage account. Does **not** use Archive tier (Azure cannot auto-rehydrate archived blobs). |

##### Mode details

**`one-way` mode rules:**

| Rule | Scope | Action |
|------|-------|--------|
| `cold-after-15-days` | All block blobs | Move to **Cold** tier after 15 days of no modification |
| `archive-after-90-days` | All block blobs | Move to **Archive** tier after 90 days of no modification |

**`smart` mode rules:**

| Rule | Scope | Action |
|------|-------|--------|
| `cool-after-30-days-inactive` | All block blobs | Move to **Cool** tier after 30 days with no access |
| _(automatic)_ | Cool blobs | Auto-promote back to **Hot** when accessed (`enableAutoTierToHotFromCool`) |

> **Why no Archive in smart mode?** Azure lifecycle management can automatically move blobs *into* Archive tier, but it cannot automatically rehydrate them when accessed. Rehydration is a manual, asynchronous operation that takes up to 15 hours (Standard priority) or under 1 hour (High priority). Smart mode uses only Hot/Cool tiers where automatic promotion is supported.

**Notes:**
- **Off by default** (`none`) -- no lifecycle rules are provisioned
- **Only applies to new storage accounts** provisioned by Bicep -- has no effect when using BYOSA (bring-your-own storage account)
- To change modes, pass the new `-LifecyclePolicy` value and run `azd provision`; the next deployment will replace the lifecycle policy
- Day thresholds can be customised by editing [`infra/main.bicep`](infra/main.bicep)

> **Prerequisites:** You must have run `az login`, `azd auth login`, and `azd init` at least once before using the script. See the manual steps below if this is your first deployment.

---

### Manual Deployment

#### 1. Login

```bash
az login
azd auth login
```

#### 2. Initialize (first time only)

```bash
azd init
```

This prompts you for an **environment name** (e.g. `mcp-azure-storage-dev`), **Azure subscription**, and **location**. It creates a `.azure/<env-name>/.env` file to store configuration for subsequent commands.

#### 3. Set deployment variables

azd stores environment variables in `.azure/<env-name>/.env`. Some are set automatically by `azd init`; others need to be set manually. See [`.azure.env.example`](.azure.env.example) for the full template with descriptions.

**Required — set before first deploy:**

```bash
azd env set MCP_API_KEY "your-strong-secret-key-here"
```

Or generate a random key of 32 bytes (256 bits; see [Post-quantum review](#post-quantum-review)):

**macOS / Linux:**
```bash
azd env set MCP_API_KEY "$(openssl rand -base64 32)"
```

**Windows (PowerShell 5.1 or 7):**
```powershell
$bytes = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
azd env set MCP_API_KEY ([Convert]::ToBase64String($bytes))
```

Do not use `Get-Random` for a key: Microsoft's documentation says it "doesn't ensure cryptographically secure randomness".

**Optional — use an existing Storage Account (BYOSA):**

By default, `azd provision` creates a **new empty** Storage Account. To connect to an **existing** storage account (e.g. one that already contains your data), set both variables before deploying:

```bash
azd env set AZURE_STORAGE_ACCOUNT_NAME "yourstorageaccount"
azd env set AZURE_STORAGE_ACCOUNT_KEY "youraccountkey"
```

> **Finding your storage account key:**
> ```bash
> az storage account keys list --account-name yourstorageaccount --query "[0].value" -o tsv
> ```

When both are set:
- No new Storage Account is created by Bicep
- Storage RBAC role assignments are skipped
- The Container App connects directly using the provided credentials
- The existing account can be in any subscription, resource group, or region

Leave them **unset** to have Bicep provision a new storage account automatically.

**Auto-populated after `azd init`** (no action needed):

| Variable | Description |
|----------|-------------|
| `AZURE_ENV_NAME` | Environment name chosen during `azd init` |
| `AZURE_LOCATION` | Azure region chosen during `azd init` |
| `AZURE_SUBSCRIPTION_ID` | Azure subscription chosen during `azd init` |

**Auto-populated after `azd provision`** (no action needed):

| Variable | Description |
|----------|-------------|
| `AZURE_CONTAINER_REGISTRY_ENDPOINT` | ACR login server (Bicep output) |
| `mcpEndpoint` | Full MCP endpoint URL (Bicep output) |
| `storageAccountName` | Provisioned storage account name (Bicep output) |

**Auto-populated after `azd deploy`** (no action needed):

| Variable | Description |
|----------|-------------|
| `SERVICE_MCP_SERVER_IMAGE_NAME` | Docker image pushed to ACR |
| `SERVICE_MCP_SERVER_RESOURCE_EXISTS` | Whether the Container App resource exists |

> **Tip:** View all current environment values with `azd env get-values`. To start fresh after a teardown, delete the `.azure/<env-name>/` directory or run `azd env new <new-name>`.

> **Multiple environments (dev, test, prod):** `azd` supports named environments out of the box — each with its own subscription, region, and secrets. See the **[Multi-Environment Deployment Guide](ENVIRONMENTS.md)** for step-by-step instructions on creating, switching, and deploying to separate dev and test environments.

#### 4. Deploy

##### Option A — Single command

```bash
azd up
```

##### Option B — Step-by-step (provision then deploy separately)

If `azd up` fails, times out, or you need more control, run the two phases individually:

```bash
# Step 1: Provision infrastructure (Bicep → Resource Group, ACR, Storage, Container App, RBAC)
azd provision

# Step 2: Build Docker image, push to ACR, and update the Container App
azd deploy
```

> **Tip:** If only infrastructure changed (edited `infra/main.bicep`), run `azd provision` alone. If only application code changed, run `azd deploy` alone. Running both in sequence is equivalent to `azd up`.

Both options provision via Bicep:
- **Resource Group** with Container Apps Environment
- **Azure Container Registry** (Basic SKU, admin-user disabled)
- **User-Assigned Managed Identity** — created before the Container App to break the ACR pull circular dependency
- **Azure Storage Account** (Standard_LRS, TLS 1.2)
- **Azure Container App** with auto-HTTPS on `*.azurecontainerapps.io`, sticky sessions, placeholder image on first provision
- **RBAC** — AcrPull + Blob, Queue, and Table Data Contributor roles (all assigned before the Container App is created)
- **Secrets** — MCP_API_KEY and Storage Account Key injected securely

#### 5. Test the deployed endpoint

```bash
curl -X POST https://<your-app>.azurecontainerapps.io/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "X-API-Key: <your-production-key>" \
  -d '{"jsonrpc":"2.0","method":"tools/list","params":{},"id":1}'
```

#### 6. Check deployment status

Use `azd show` to view the current state of all provisioned resources and service endpoints:

```bash
azd show
```

To see detailed provisioning output or diagnose issues, review the last deployment operation:

```bash
azd provision --preview
```

You can also check the Container App's live status directly via the Azure CLI:

```bash
az containerapp show \
  --name <your-app-name> \
  --resource-group <your-resource-group> \
  --query "{status:properties.runningStatus, fqdn:properties.configuration.ingress.fqdn}" \
  -o table
```

#### 7. Redeploy after code changes

After modifying source code, rebuild and redeploy the container with:

```bash
azd deploy
```

This rebuilds the Docker image, pushes it to the Azure Container Registry, and updates the Container App — without re-provisioning infrastructure.

If you have also changed the Bicep infrastructure files (e.g. `infra/main.bicep`), run the full provision-and-deploy cycle instead:

```bash
azd up
```

#### 8. Tear down the deployment

To delete **all** Azure resources created by `azd up` (Resource Group, Container App, Storage Account, Container Registry, etc.):

```bash
azd down
```

Add the `--purge` flag to also purge any soft-deleted resources (e.g. Key Vault) so the names can be reused immediately:

```bash
azd down --purge
```

> **Warning:** `azd down` is destructive. All data in the provisioned Storage Account will be permanently lost.

---

## OpenTelemetry Monitoring

Version 1.2 adds opt-in OpenTelemetry observability with a three-tier architecture:

1. **Application layer** -- the MCP server emits traces, metrics, and structured logs via the OpenTelemetry SDK (bootstrapped by [`src/instrumentation.cjs`](src/instrumentation.cjs) via `--require` before the app starts).
2. **Collector layer** -- an OTel Collector sidecar receives all signals via OTLP/HTTP on port 4318, applies batch processing and severity filtering, and exports to Azure Monitor.
3. **Monitoring layer** -- Application Insights provides dashboards, alerting, and KQL query access through a Log Analytics Workspace.

**Default behaviour is unchanged** -- OTel activates only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Without it, the server runs exactly as before with zero overhead.

### Zero-overhead Guard

When `OTEL_EXPORTER_OTLP_ENDPOINT` is not set, the instrumentation module ([`src/instrumentation.cjs`](src/instrumentation.cjs)) exits immediately -- no SDK initialisation, no span processors, no performance impact. This means production deployments without observability pay absolutely no cost for having the instrumentation code present.

### Architecture

```
MCP Server  --OTLP/HTTP-->  OTel Collector  --azure_monitor-->  Application Insights
(Express)      :4318         (sidecar)         exporter          (Log Analytics Workspace)
```

All three signals (traces, metrics, logs) land in a single Application Insights resource, correlated by `operation_Id`.

### Enabling on Azure

```powershell
.\deploy_to_azure.ps1 -EnableOTel
```

This provisions Application Insights, builds the OTel Collector sidecar image, and deploys both containers to Azure Container Apps. The Bicep parameter `ENABLE_OTEL` (default `false`) controls whether the sidecar and Application Insights resources are deployed.

### Telemetry Levels

Control data volume and cost via `OTEL_TELEMETRY_LEVEL`:

| Level | Trace Sampling | Log Severity | Metrics Interval | Use Case |
|-------|---------------|-------------|-----------------|----------|
| `off` | Disabled | Disabled | Disabled | No telemetry overhead |
| `basic` (default) | 10% | WARN+ | 60s | Production |
| `detailed` | 100% | INFO+ | 15s | Staging / troubleshooting |
| `full` | 100% (always_on) | All | 5s | Development / debugging |

Cost depends on request volume. The first 5 GB/month of Application Insights data ingestion is free. Estimated costs: `basic` ~$1-4/mo, `detailed` ~$5-20/mo, `full` ~$20-100+/mo.

### Session Correlation

The `mcp-session-id` HTTP header is extracted by [`src/session-attributes.cjs`](src/session-attributes.cjs) and attached to spans as a `session.id` attribute. This enables per-session trace filtering in Application Insights -- you can query all operations belonging to a single MCP client session using `customDimensions.session.id` in KQL.

### Structured Logging

The [`otel-logger`](src/utils/otel-logger.ts) provides `debug()`, `info()`, `warn()`, and `error()` functions that emit to both:

- **Console** -- filtered by `OTEL_LOG_MIN_SEVERITY` (e.g. `WARN` suppresses `info` and `debug` output)
- **OpenTelemetry log records** -- with automatic trace correlation (`trace_id`, `span_id`) so logs appear alongside their parent spans in Application Insights

### Failed Tool Calls

A blob that is not there (Azure's `BlobNotFound`, HTTP 404) is an answer, not a fault: callers read optional files and check whether a file is there, and are told "not found". The caller's answer is the structured `not_found` error, unchanged. The telemetry counts it in `mcp.tool.not_found` (by `tool` and `azure_code`) and marks the tool span with `mcp.tool.outcome = not_found` and `mcp.tool.azure_code`; it records no exception and leaves the span's status unset, so the span counts as a success. A missing container or queue is still a fault.

Every other failure is a fault: the tool span's status is ERROR and one exception is recorded, its type the Azure code (else the error's name), its message the structured code, Azure code and HTTP status (for example `backend OperationTimedOut (HTTP 500)`), and its stack the frames alone. The span carries `mcp.tool.outcome = error`, `mcp.tool.error_code`, `mcp.tool.azure_code` and `mcp.tool.status`; a call that succeeds carries `mcp.tool.outcome = ok`. Azure's own message (with its request id and time), the error's message and a blob's name never reach the telemetry; the caller's answer keeps the full message. `POST /upload` logs an Azure error the same way, by `errorCode`, `azureCode` and `status`.

### Dashboard

When OTel is enabled, an Azure Workbook is deployed with four tabs:

- **Overview** -- Request rate, error rate, latency percentiles (P50/P90/P99)
- **Tools** -- Per-tool call distribution, latency breakdown, error rates
- **Data Volume** -- Blob payload sizes, daily data transfer, request counts by tool
- **Logs** -- Severity distribution, correlated log stream

The workbook definition lives in [`otel/workbook.json`](otel/workbook.json) and is deployed via the Bicep template [`otel/workbook.bicep`](otel/workbook.bicep). It provides pre-built KQL dashboards for MCP tool usage, latency percentiles, error rates, and dependency health.

#### Application Insights Overview

![Application Insights Overview](img/ApplicationInsights-Overview.png)

*The Overview tab showing request volume tiles, request rate over time, and latency percentile charts (P50/P90/P99).*

#### Tools Breakdown

![Application Insights Tools](img/ApplicationInsights-Tools.png)

*The Tools tab showing per-tool call distribution, latency table, and error rate over time.*

### Alert Rules

Two pre-configured alert rules are created in [`infra/main.bicep`](infra/main.bicep) (no notifications by default):

- **High Error Rate** -- Fires when more than 10% of requests return 5xx errors in a 5-minute window
- **Latency Degradation** -- Fires when P95 response time exceeds 5 seconds over a 5-minute window

### Monitoring Setup

```powershell
# Provision Azure Monitor resources (Log Analytics, App Insights, Workbook)
.\scripts\setup-monitoring.ps1 -ResourceGroup "my-rg" -AppInsightsName "my-appi"

# Verify telemetry is flowing (end-to-end check)
.\scripts\otel-verify.ps1
```

The [`scripts/setup-monitoring.ps1`](scripts/setup-monitoring.ps1) script is idempotent and supports a `-VerifyOnly` mode to check that telemetry is arriving without provisioning anything:

```powershell
.\scripts\setup-monitoring.ps1 -ResourceGroup "my-rg" -AppInsightsName "my-appi" -VerifyOnly
```

The [`scripts/otel-verify.ps1`](scripts/otel-verify.ps1) script exercises 20 MCP tool calls across all categories (blob, queue, table, utility) and reports pass/fail for each, providing confidence that the full telemetry pipeline is working.

### Local Development

For local OTel testing, run a collector container and set the endpoint:

```bash
# Start collector (requires otel-collector-config.azure.yaml and a connection string)
docker run -d --name otel-collector \
  -p 4318:4318 \
  -e APPLICATIONINSIGHTS_CONNECTION_STRING="your-connection-string" \
  -e OTEL_LOG_MIN_SEVERITY=13 \
  -e OTEL_DEPLOYMENT_ENV=dev \
  -v $(pwd)/otel/otel-collector-config.azure.yaml:/etc/otelcol-contrib/config.yaml:ro \
  otel/opentelemetry-collector-contrib:0.127.0

# Set the endpoint in .env
echo "OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318" >> .env
```

---

## Configuration Reference

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `3000` | Server listen port |
| `MCP_API_KEY` | **Yes** | *(none)* | API key for client authentication. Generate 32 random bytes (256 bits), for example `openssl rand -base64 32`. |
| `AZURE_STORAGE_ACCOUNT_NAME` | **Yes** | *(none)* | Azure Storage account name |
| `AZURE_STORAGE_ACCOUNT_KEY` | **Yes**, unless `AZURE_USE_MANAGED_IDENTITY=true` | *(none)* | Azure Storage account key. With managed identity it is used only to sign links (SAS); see [Signing in with a managed identity](#signing-in-with-a-managed-identity). |
| `CORS_ENABLED` | No | `true` | Enable CORS headers for browser-based clients (MCP Inspector, web chat). Set `false` in production if only non-browser clients connect. |
| `SAS_EXPIRY_HOURS` | No | `24` | Default SAS token expiry (hours) |
| `SAS_DEFAULT_PERMISSIONS` | No | `rl` | Default SAS permissions |
| `SAS_MAX_EXPIRY_MINUTES` | No | `1440` | Maximum allowed SAS token lifetime in minutes (ceiling). Requests for `expiryMinutes` (or `expiryHours` converted to minutes) exceeding this value receive a structured `"invalid"` error with `field: "expiryMinutes"` or `field: "expiryHours"`. Default: 1440 (24 hours). Set lower (e.g. `60`) for tighter security. |
| `SAS_SIGNING` | No | `auto` | How links (SAS) are signed: `auto` (the key when set, else a user delegation key with managed identity), `user-delegation` (never the key; needs `AZURE_USE_MANAGED_IDENTITY=true`) or `account-key` (`key` also accepted; needs the key). See [Signed links with a user delegation key](#signed-links-with-a-user-delegation-key). |
| `USER_DELEGATION_KEY_REFRESH_SECONDS` | No | `300` | How long one user delegation key is used before the next is fetched (60 to 86400). With `SAS_MAX_EXPIRY_MINUTES` it must not pass seven days when links may be delegated. |
| `UPLOAD_LINK_EXPIRY_MINUTES` | No | `60` | Life of the direct upload link a too-large `/upload` is given, never longer than `SAS_MAX_EXPIRY_MINUTES`. |
| `SAS_PROTOCOL` | No | `https` | Controls the `spr` (signed protocol) in generated SAS tokens. `"https"` (default) — HTTPS-only, recommended for production. `"https,http"` — allow both; required for **Azurite** / local emulator which serves over plain HTTP. Case-insensitive; `"http,https"` is also accepted. |
| `RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Rate limit window in seconds (overrides `RATE_LIMIT_WINDOW_MINUTES` when set) |
| `RATE_LIMIT_MCP_MAX` | No | `3000` | Max requests per window for `/mcp` (JSON-RPC) per identity |
| `RATE_LIMIT_UPLOAD_MAX` | No | `600` | Max requests per window for `/upload` (multipart) per identity |
| `RATE_LIMIT_WINDOW_MINUTES` | No | `15` | Legacy rate limit window (minutes). Used when `RATE_LIMIT_WINDOW_SECONDS` is unset |
| `RATE_LIMIT_MAX_REQUESTS` | No | `300` | Legacy max requests per window. Used for both endpoints when specific `*_MAX` vars are unset |
| `TRUST_PROXY_HOPS` | No | `0` (TLS) / `1` (no TLS) | Number of trusted reverse proxy hops for X-Forwarded-For resolution. Default is `0` when TLS is served directly (no proxy in front), `1` when behind a reverse proxy. Set `2` if behind both a CDN and Container Apps. |
| `TLS_CERT_FILE` | No | *(unset)* | Path to a PEM-encoded TLS certificate file. When set together with `TLS_KEY_FILE`, the server starts HTTPS directly instead of plain HTTP. Supports certificate hot-reload (SIGHUP or file-watch). |
| `TLS_KEY_FILE` | No | *(unset)* | Path to a PEM-encoded TLS private key file. Must be set together with `TLS_CERT_FILE`. |
| `TLS_MIN_VERSION` | No | `TLSv1.3` | Minimum TLS protocol version. Accepts `TLSv1.2` or `TLSv1.3`. Keep `TLSv1.3`: TLS 1.2 cannot carry hybrid post-quantum key exchange (see [Post-quantum review](#post-quantum-review)). |
| `MAX_SESSIONS` | No | `100` | Maximum concurrent stateful MCP sessions (returns 503 when full) |
| `SESSION_RETRY_AFTER_SECONDS` | No | `30` | Retry hint (seconds) returned in 503 session-capacity errors |
| `SSE_KEEPALIVE_INTERVAL_MS` | No | `30000` | Interval (ms) between SSE keepalive heartbeats. Prevents Azure reverse proxy from killing idle SSE connections (~240s timeout). |
| `MAX_UPLOAD_BYTES` | No | `5368709120` | Hard byte limit for streaming multipart uploads via `/upload`. Default: 5 GiB. Files exceeding this are rejected with HTTP 413 (`code: "too_large"`). |
| `MAX_JSON_BODY_BYTES` | No | `52428800` | Hard byte limit for JSON request bodies on `/mcp`. Default: 50 MiB. Controls `express.json({ limit })`. Oversized JSON bodies return HTTP 413. |
| `MAX_QUEUE_VISIBILITY_SECONDS` | No | `3600` | Maximum allowed visibility timeout (lease duration) for `queue-update-message` and `queue-renew-lease`. Default: 3600 (1 hour). Azure Queue Storage supports up to 7 days, but this server-side cap prevents accidentally setting very long leases. |
| `DISABLED_TOOLS` | No | _(empty)_ | Comma-separated list of tool names to disable at runtime. Disabled tools are **omitted from `tools/list`** and return a structured `"forbidden"` error (code `"forbidden"`, `data.reason: "disabled_tool"`) when invoked via `tools/call`. Values are **case-insensitive** and whitespace is trimmed. Unknown names trigger a startup warning but do not prevent the server from starting. Example: `DISABLED_TOOLS=blob-delete,fileshare-delete-share,table-delete,queue-delete`. |
| `AZURE_USE_MANAGED_IDENTITY` | No | `false` | `true`: every client (blob, queue, table and file share) signs in with the server's managed identity, with one credential for the process, and no account key is needed to serve a request. See [Signing in with a managed identity](#signing-in-with-a-managed-identity). |
| `AZURE_CLIENT_ID` | No | *(unset)* | Client id of the server's user-assigned managed identity, for its storage account (with `AZURE_USE_MANAGED_IDENTITY=true`) and for customers' vaults. Unset: the system-assigned identity. |

### Observability

| Variable | Default | Description |
|----------|---------|-------------|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | *(unset)* | OTLP endpoint URL (e.g. `http://localhost:4318`). OTel is completely disabled when unset -- zero overhead. |
| `OTEL_TELEMETRY_LEVEL` | `basic` | Telemetry preset: `off`, `basic` (10% sampling, WARN+ logs, 60s metrics), `detailed` (100%, INFO+, 15s), `full` (always-on, 5s, all logs). |
| `OTEL_SERVICE_NAME` | `mcp-azure-storage` | Service name reported in traces and metrics. |
| `OTEL_LOG_MIN_SEVERITY` | *(per preset)* | Minimum severity for both console and OTel log output (e.g. `WARN`, `INFO`, `ERROR`). |
| `OTEL_TRACES_SAMPLER_ARG` | *(per preset)* | Trace sampling ratio (`0.0` to `1.0`). Overrides the preset value. |
| `OTEL_METRICS_EXPORT_INTERVAL_MS` | *(per preset)* | Metrics export interval in milliseconds. Overrides the preset value. |
| `OTEL_SCRUB_PII` | `true` | Enable PII scrubbing on outbound spans. When `true`, blob paths, file names, SAS tokens, and query strings are stripped from telemetry. Set `false` to see full URLs in traces (not recommended for production). |
| `OTEL_SCRUB_HMAC_KEY` | *(unset)* | When set, resource names (container, queue, table, share) in scrubbed telemetry are replaced with a deterministic 16-character HMAC hex digest. This preserves correlation across spans without revealing the actual names to the telemetry backend. Use a key of 32 random bytes. |
| `ENABLE_OTEL` | `false` | Bicep parameter to deploy the OTel Collector sidecar and Application Insights. |

> **Note:** The Azure deployment uses `minReplicas: 1` to keep at least one replica always running, ensuring consistent response times and no cold-start connection drops. The Container App auto-scales up to 5 replicas under load (HTTP concurrency threshold: 20 requests). If you want to reduce costs in a non-production environment, you can set `minReplicas: 0` in [`infra/main.bicep`](infra/main.bicep:342), but be aware that scale-to-zero causes 10-30 second cold starts that may time out HTTP clients like Postman.

### Several customers (customer map)

Read only when a map is named: `CUSTOMER_MAP_FILE`, or `CUSTOMER_MAP_SOURCE=set-storage` (see [Serving several customers](#serving-several-customers-customer-map)). A value that breaks its rule stops the server at start-up, naming the setting and never the value. Each setting renamed in v1.7.0 is still read under its old `KD_` name (see [Renamed settings](#renamed-settings-v170)).

| Variable | Default | Description |
|----------|---------|-------------|
| `CUSTOMER_MAP_SOURCE` | `file` | Where the map is read from: `file` (`CUSTOMER_MAP_FILE`) or `set-storage` (`kd-customer-map/map.json` in the server's own storage account, signed). Old name `KD_CUSTOMER_MAP_SOURCE`. |
| `CUSTOMER_MAP_FILE` | *(unset: off)* | The customer map file, for the file source. Set it to serve each customer in the map from its own account. Old name `KD_CUSTOMER_MAP_FILE`. |
| `CUSTOMER_MAP_PUBLIC_KEYS` | *(unset)* | The keys a map's signature is checked with: a JWKS of ML-DSA-87 public keys, as the host application publishes it. Required with `set-storage`; with a map file, set it to require the file's signature (`<file>.jws`). Old name `KD_CUSTOMER_MAP_PUBLIC_KEYS`. |
| `CUSTOMER_MAP_CELL_ID` | *(unset)* | This set's id (`c_` and 2 to 60 lower-case letters, digits and underscores): a signed map must be signed for it, and it names the set's record of the highest serial taken. Required with `set-storage` or `CUSTOMER_MAP_PUBLIC_KEYS`. Old name `KD_CELL_ID`. |
| `CUSTOMER_MAP_REREAD_SECONDS` | `60` | How often the map is read again from the set's storage. Old name `KD_CUSTOMER_MAP_REREAD_SECONDS`. |
| `CUSTOMER_MAP_READ_TIMEOUT_MS` | `10000` | The longest one read from the set's storage (the map, its signature or the serial record) may take. |
| `CUSTOMER_MAP_MAX_AGE_DAYS` | `0` (off) | The oldest a map's signature may be, in days (0 to 3650); an older signed map is refused (`too_old`). Off by default, so a server restarted while the host application is away still starts on the map it holds. Old name `KD_CUSTOMER_MAP_MAX_AGE_DAYS`. |
| `CUSTOMER_MAP_ALLOW_UNSIGNED` | `false` | `true` lets the set-storage source take an unsigned map, for local development. Refused at start-up when `NODE_ENV=production`. |
| `CUSTOMER_STORAGE_PREFIX` | `kdc` | Prefix of each customer's storage account name (1 to 8 lower-case letters and digits). Old name `KD_CUSTOMER_STORAGE_PREFIX`. |
| `CUSTOMER_MAP_MAX_CUSTOMERS` | `50` | The most customers one map may name; a larger map is refused. Old name `KD_CUSTOMER_MAP_MAX_CUSTOMERS`. |
| `CUSTOMER_MAP_MAX_BYTES` | `1048576` | The largest map, signature or serial record read (1 MiB). At least `1024`; at least `8192` when maps are signed, so an ML-DSA-87 signature (about 6.4 KB) can be read. |
| `CUSTOMER_MAP_RELOAD_SECONDS` | `30` | How often a map file is checked for a change, and due secrets are read again (with either source). |
| `CUSTOMER_SECRET_CACHE_SECONDS` | `300` | How long secrets read from a customer's vault are used. Must be longer than `CUSTOMER_MAP_RELOAD_SECONDS` plus twice `CUSTOMER_VAULT_TIMEOUT_MS`. |
| `CUSTOMER_VAULT_TIMEOUT_MS` | `10000` | The longest one Key Vault read may take. |
| `CUSTOMER_VAULT_CONCURRENCY` | `4` | How many customers' vaults are read at once, across the whole server. |
| `CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET` | `storage-account-key` | The secret in each customer's vault holding its storage account key. |
| `CUSTOMER_API_KEY_MIN_LENGTH` | `32` | The shortest key a customer may present; a customer with a shorter key is refused. This checks length only: issue each customer's key from a cryptographic random source, 32 bytes (256 bits). |
| `AZURE_CLIENT_ID` | *(unset)* | Client id of the server's user-assigned managed identity, used to read customers' vaults (and for the server's own account with `AZURE_USE_MANAGED_IDENTITY=true`; see the table above). Unset: the system-assigned identity. |

### Connection Stability (Azure Container Apps)

The deployment includes three mechanisms to ensure reliable connections:

1. **Sticky sessions** — The Bicep ingress configures `stickySessions.affinity: 'sticky'` with `activeRevisionsMode: 'Single'` (required by Azure for sticky session support) so all requests from the same client are routed to the same replica. Without this, stateful MCP sessions (stored in-memory) would break when the load balancer routes a request to a different replica.

2. **SSE keepalive heartbeats** — Azure Container Apps has a ~240 second idle timeout on ingress connections. SSE streams (used by stateful MCP sessions for server-initiated notifications) that go idle would be silently killed by the reverse proxy. The server sends periodic SSE comments (`: keepalive`) every 30 seconds to keep the connection alive. Configure via `SSE_KEEPALIVE_INTERVAL_MS`.

3. **Stale session detection** — If a client sends a `Mcp-Session-Id` that no longer exists (e.g. after server restart, scale event, or TTL expiry), the server returns a clear `404` error instead of silently falling through to stateless mode. Clients should handle this by sending a new `initialize` request.

---

## Security

- **Fail-closed authentication** -- the server returns 503 if `MCP_API_KEY` is not set in the environment; no requests are processed until a key is configured
- **API key authentication** -- accepts `X-API-Key` header or `Authorization: Bearer` token; validated with `crypto.timingSafeEqual` for constant-time comparison to prevent timing attacks
- **No query-param auth** -- API keys are only accepted via headers (not URLs that leak to logs)
- **One key, one account** -- authentication chooses the request's storage account from the presented key and passes it to every tool, resource, signed link and upload; with a customer map, a customer's own key opens that customer's account alone and a key that opens no account gets 401. Customers' secrets are read from their own vaults with the server's managed identity, cached with an expiry, and only a digest of each customer's key is held
- **Signed customer map** -- a map read from the server's own storage is taken only with an ML-DSA-87 signature (FIPS 204, post-quantum) by a trusted key, for this set, with a serial that does not fall below the highest taken (and, optionally, signed within `CUSTOMER_MAP_MAX_AGE_DAYS`); a map that fails any check changes nothing, and no customer's account may be the server's own
- **Disabled tools** -- the `DISABLED_TOOLS` env var restricts tool access at runtime; disabled tools are omitted from `tools/list` and return structured `"forbidden"` errors (with `data.reason: "disabled_tool"`) when invoked via `tools/call`
- **SSRF protection** -- `blob-upload-from-url` validates URLs before fetching: blocks loopback, link-local (Azure IMDS 169.254.169.254), private RFC 1918 ranges, non-HTTP schemes, and open redirects (`redirect: "error"`)
- **Streaming uploads** -- `POST /upload` streams directly to Azure Blob Storage via busboy + `uploadStream` (no temp files, no full-file buffering). Capped at `MAX_UPLOAD_BYTES` (default 5 GiB); oversized files return 413 with `code: "too_large"`. Rate-limited by the same per-identity limiter as `/mcp`
- **Helmet** -- sets security headers (HSTS, X-Content-Type-Options, X-Frame-Options, etc.)
- **Rate limiting** -- request throttling on both `/mcp` and `/upload`, applied before authentication so failed attempts are counted: requests with the configured API key share the authenticated budget; requests with no key, a wrong key, or any key while `MCP_API_KEY` is unset are counted per client address (IPv6 grouped by /56, `X-Forwarded-For` believed only for `TRUST_PROXY_HOPS` hops), so rotating keys does not open new budgets
- **Log redaction** -- every log record passes a redaction boundary before stdout and OpenTelemetry: credential-named fields (at any depth), Azure account keys and connection-string secrets, SAS signatures and other secret query parameters, URL credentials and bearer tokens are replaced with `[redacted]`. The startup banner prints only state words, allowlisted constants, integers and tool names, never paths, URLs or environment text
- **Session TTL** -- idle sessions are automatically evicted after 30 minutes
- **Non-root Docker** -- container runs as unprivileged `appuser`
- **User-assigned managed identity** -- ACR pull + Storage RBAC with no circular dependency
- **No key needed to serve** -- with `AZURE_USE_MANAGED_IDENTITY=true` every storage client signs in with one managed identity credential (`ManagedIdentityCredential` alone in production), so a rotation of the account keys does not stop the server; an identity that cannot get a token is answered and logged by the error's name, never its message
- **Secrets in Bicep** -- storage keys and API keys are injected as Container App secrets via `@secure()` parameters
- **Connection string handling** -- Application Insights connection string is stored as a Container Apps secret and redacted from script output
- **`.env` gitignored** -- credentials never enter version control

### Post-quantum review

Reviewed on Dec 27, 2026, for v1.6.0, on Node.js 26.12.1 with its bundled OpenSSL 3.5.9; the customer map's signature, new in v1.7.0, was added on Dec 28, 2026 (its row below, and [the note after the table](#the-customer-maps-signature-ml-dsa-87)). Every fact below comes from the vendor's own documentation, read on Dec 27, 2026 (see [Sources](#post-quantum-review-sources)), or from a measurement made that day and labelled as one. Review it again when Microsoft publishes the roadmap update it promises for late January 2027 [S12], and when the server moves to a new Node.js major.

**What a quantum computer would change.** A large enough quantum computer running Shor's algorithm would break the asymmetric cryptography behind RSA and elliptic curves, which TLS uses for key exchange and for certificates and signatures [S1]. Grover's algorithm only speeds up brute-force search, with "quadratically fewer steps" than a classical search [S17]: searching 2^256 possibilities still takes about 2^128 steps, and NIST expects AES-256 to "still be safe for a very long time" [S17]. So 256-bit symmetric keys, HMAC-SHA256 keyed with them and SHA-256 digests of them stay sound. Microsoft describes two threats [S1]: traffic recorded now and decrypted once key exchange can be broken ("harvest now, decrypt later"), which hybrid key exchange (a classical group and ML-KEM together, such as `X25519MLKEM768`) prevents; and signatures forged in real time, which needs post-quantum certificates and signing keys.

**Where the server uses cryptography**

| Where | What it relies on | Effect of a quantum computer | In whose control | What to do |
|-------|-------------------|------------------------------|------------------|------------|
| Clients to the server, when it serves TLS itself (`TLS_CERT_FILE`, `TLS_KEY_FILE`) | TLS 1.3 as the minimum by default (`TLS_MIN_VERSION`). Key exchange left to Node's default, `ecdhCurve: 'auto'` [S2], under which OpenSSL 3.5 offers and prefers `X25519MLKEM768` [S3]. The certificate's RSA or ECDSA key proves the server's identity. | A client that offers the hybrid group agrees it, so recorded traffic stays protected; a test in [`tls-server.test.ts`](tests/tls-server.test.ts) checks this for the TLS options the server starts with. A client offering only classical groups, and any TLS 1.2 connection, gets classical key exchange [S1]. A real-time forger could still impersonate the server through its certificate. | The server (version, groups); the certificate's issuer (key type) | Keep `TLS_MIN_VERSION=TLSv1.3`, the default: TLS 1.2 cannot carry post-quantum key exchange [S1]. Never pin classical groups. Move to a post-quantum certificate once certificate authorities and clients support one. |
| Clients to Azure Container Apps ingress (the Bicep deployment) | TLS 1.2 or 1.3, terminated by the platform [S4]. The container then receives plain HTTP from the ingress (`transport: 'http'` in [`infra/main.bicep`](infra/main.bicep)). | Container Apps ingress is not among the services Microsoft lists with hybrid key exchange [S1]. | Microsoft | Nothing in the server. For hybrid key exchange on the client-facing hop now, put Azure Front Door in front of the app (hybrid by default) [S1]. Letting the server's own TLS reach clients would need TCP ingress instead of HTTP ingress, which Container Apps supports externally only in an environment with a virtual network [S4]. |
| The server to Azure Storage and Key Vault, and to Microsoft Entra ID when it signs in without a managed identity (for example in local development) | Node's TLS client with its default groups, which offer `X25519MLKEM768` first [S3]. Azure Storage accepts TLS 1.2 and 1.3 and cannot yet require 1.3 [S5]; Key Vault accepts TLS 1.2 and 1.3 [S6]. | Measured on Dec 27, 2026 from Node 26.12.1: handshakes with a public Blob Storage endpoint and with Entra ID (`login.microsoftonline.com`) agreed TLS 1.3 with a classical group (`secp384r1`), not the hybrid group. Key Vault was not measured. Data, bearer tokens and the secrets read from Key Vault (customers' storage account keys and API keys) therefore cross these hops with classical key exchange today. | Microsoft: the server already offers the hybrid group | Nothing to change: the server agrees hybrid key exchange as soon as each endpoint offers it. Until then, rotate long-lived secrets (storage account keys, customers' keys) on a schedule, which limits what recorded traffic could reveal later. |
| Signed links (SAS) and Shared Key requests to Azure Storage | HMAC-SHA256 over the request or link, keyed with the 512-bit storage account key [S7] [S8] [S9]. The key itself is never sent, only the signature [S8]. | Sound (symmetric). | Microsoft (algorithm); the server (expiry) | Nothing. Keep `SAS_MAX_EXPIRY_MINUTES` short: a link still travels over the TLS hops above. |
| Microsoft Entra ID and managed identity tokens | Tokens signed by Entra ID with RS256 (RSA) [S10]. The server fetches them from the platform's local identity endpoint [S11] and presents them; it never signs or checks one. | A large quantum computer could forge RS256 tokens. | Microsoft, which now targets hybrid cryptography in critical products by the end of 2027 [S12] | Nothing in the server. |
| Key Vault | Secrets encrypted at rest under a key hierarchy protected by FIPS-validated modules [S13]. Key Vault offers RSA, EC and AES keys, no post-quantum key type; Microsoft calls 256-bit AES keys quantum-resistant [S14]. | At rest: Microsoft's. In transit: the row above. | Microsoft | Nothing in the server. |
| API keys (`MCP_API_KEY`, customers' keys) | `MCP_API_KEY` is compared with the presented key as SHA-256 digests, in constant time. A customer's key is matched by its SHA-256 digest; only that digest is held, in memory. No key is stored or logged. | Guessing a key happens online, against the rate limits, where Grover does not help. Anyone holding a digest could search offline; a key with 256 bits of entropy keeps that out of reach. | The operator (key strength) | Generate keys of 32 random bytes (256 bits), as the deployment examples now do. The earlier examples made 24-byte keys, and the PowerShell one used `Get-Random`, which "doesn't ensure cryptographically secure randomness" [S15]. `CUSTOMER_API_KEY_MIN_LENGTH` checks length, not randomness: issue customers' keys from a cryptographic random source, 32 bytes each. |
| Telemetry pseudonyms (`OTEL_SCRUB_HMAC_KEY`) | HMAC-SHA256, shortened to 16 hex characters, keyed with the operator's key. | Sound if the key is strong. | The operator | Use a key of 32 random bytes. |
| Customer map signature (v1.7.0) | ML-DSA-87 [S18], checked with `node:crypto`'s own ML-DSA (Node.js 24.6.0 or later [S16]), over the map's exact bytes; the algorithm is pinned, keys are named by their SHA-256 thumbprint, and the map's text is told apart by its SHA-512 digest. The host application signs; the server only checks. | None known: ML-DSA "is believed to be secure, even against adversaries in possession of a large-scale quantum computer" [S18]. No classical signature is accepted beside it, so there is no RSA or elliptic-curve fallback to forge. | The host application (its signing key); the server (the check) | Keep the signing key out of reach of anyone who may write the map's container, and list only the current key and the one before it in `CUSTOMER_MAP_PUBLIC_KEYS`. |
| Anything the server signs | Nothing: the server signs nothing with RSA or ECDSA and issues no certificates or tokens. | Nothing to migrate. | The server | Keep it so. |

**Findings**

- Nothing in the server's control needed a code change. TLS 1.3 is the default minimum; the server sets no key exchange groups, so on Node.js 26 it offers and accepts `X25519MLKEM768` both as a server and as a client; it signs nothing with RSA or ECDSA; every symmetric use is SHA-256 or HMAC-SHA256.
- A test now fails if a change to the TLS options the server starts with (`createTlsOptions`) stops it agreeing `X25519MLKEM768` with a default client, or stops it serving a client that offers only a classical group.
- The deployment examples now generate 256-bit keys from a cryptographic random source.
- Microsoft's side is not hybrid yet: Microsoft documents hybrid key exchange for Azure Front Door, App Service and Functions, and Windows [S1], not for Storage, Key Vault, Entra ID or Container Apps ingress; the handshakes measured above were classical. Authentication by RSA and elliptic-curve certificates, and Entra ID's RS256 tokens, stay classical until Microsoft and certificate authorities move.
- v1.7.0: the customer map, once it can change at run time in the server's own storage account, is checked with a post-quantum signature, as the review recommended.

<a id="the-customer-maps-signature-ml-dsa-87"></a>**The customer map's signature (ML-DSA-87).** ML-DSA is the module-lattice-based digital signature standard NIST published as FIPS 204 on Aug 13, 2024 [S18]; ML-DSA-87 is the largest of the three parameter sets it defines (ML-DSA-44, ML-DSA-65 and ML-DSA-87). The map's signature uses it alone, with no classical signature beside it: the host application both signs and the server checks, so no other party needs a classical algorithm. On Node.js 26.12.1 (OpenSSL 3.5.9), measured on Dec 28, 2026, a public key is 2,592 bytes and a signature 4,627 bytes, and the server refuses any other length before it checks. The check needs no package beyond Node.js itself: `node:crypto` reads the raw public key and verifies the signature. A large quantum computer would not let anyone forge a map; what protects the map is the host application's signing key, kept apart from whoever may write the container the map is read from.

<a id="post-quantum-review-sources"></a>**Sources** (each read on Dec 27, 2026 unless it says otherwise; "updated" is the date the page shows)

- [S1] Microsoft Learn, [Implement TLS 1.3 with hybrid post-quantum key exchange](https://learn.microsoft.com/en-us/security/saf/foundations/tls-1-3), updated Dec 18, 2026
- [S2] Node.js v26 documentation, [TLS](https://nodejs.org/docs/latest-v26.x/api/tls.html): `ecdhCurve`, `tls.DEFAULT_ECDH_CURVE` (`'auto'`), `tls.DEFAULT_MIN_VERSION`
- [S3] OpenSSL, [OpenSSL 3.5 release notes](https://openssl-library.org/news/openssl-3.5-notes/): "The default TLS supported groups list has been changed to include and prefer hybrid PQC KEM groups"; Node.js 26 releases bundle OpenSSL 3.5 ([release index](https://nodejs.org/dist/index.json))
- [S4] Microsoft Learn, [Ingress in Azure Container Apps](https://learn.microsoft.com/en-us/azure/container-apps/ingress-overview), updated Dec 1, 2026
- [S5] Microsoft Learn, [Enforce a minimum required version of TLS for Azure Storage](https://learn.microsoft.com/en-us/azure/storage/common/transport-layer-security-configure-minimum-version), updated Oct 26, 2026
- [S6] Microsoft Learn, [Secure your Azure Key Vault](https://learn.microsoft.com/en-us/azure/key-vault/general/secure-key-vault), updated Oct 6, 2026
- [S7] Microsoft Learn, [Create a service SAS](https://learn.microsoft.com/en-us/rest/api/storageservices/create-service-sas)
- [S8] Microsoft Learn, [Authorize with Shared Key](https://learn.microsoft.com/en-us/rest/api/storageservices/authorize-with-shared-key), updated Dec 17, 2026
- [S9] Microsoft Learn, [Manage storage account access keys](https://learn.microsoft.com/en-us/azure/storage/common/storage-account-keys-manage), updated Aug 15, 2026: "two 512-bit storage account access keys"
- [S10] Microsoft Learn, [Access tokens in the Microsoft identity platform](https://learn.microsoft.com/en-us/entra/identity-platform/access-tokens), updated Dec 17, 2026
- [S11] Microsoft Learn, [Managed identities in Azure Container Apps](https://learn.microsoft.com/en-us/azure/container-apps/managed-identity)
- [S12] Microsoft Trust Center, [AI-accelerated cryptographic risk](https://www.microsoft.com/en-us/trust-center/security/ai-accelerated-cryptographic-risk) (no date shown)
- [S13] Microsoft Learn, [About Azure Key Vault secrets](https://learn.microsoft.com/en-us/azure/key-vault/secrets/about-secrets)
- [S14] Microsoft Learn, [About keys](https://learn.microsoft.com/en-us/azure/key-vault/keys/about-keys), updated Nov 17, 2026
- [S15] Microsoft Learn, [Get-Random](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.utility/get-random), updated Jun 16, 2026
- [S16] Node.js v26 documentation, [Crypto](https://nodejs.org/docs/latest-v26.x/api/crypto.html): "Add support for ML-DSA keys" in v24.6.0, "Add support for ML-KEM keys" in v24.7.0
- [S17] NIST, [Post-Quantum Cryptography FAQs](https://csrc.nist.gov/projects/post-quantum-cryptography/faqs)
- [S18] NIST, [FIPS 204, Module-Lattice-Based Digital Signature Standard](https://csrc.nist.gov/pubs/fips/204/final), published Aug 13, 2024 (read on Dec 28, 2026)

---

## Scripts

### npm Scripts

| Script | Command | Description |
|--------|---------|-------------|
| `dev` | `npm run dev` | Start dev server with hot reload (`tsx watch`) |
| `build` | `npm run build` | Compile TypeScript to `dist/` |
| `start` | `npm run start` | Run compiled production build |
| `test` | `npm test` | Run unit tests (no Azure needed) |
| `test:watch` | `npm run test:watch` | Run tests in watch mode |
| `test:coverage` | `npm run test:coverage` | Run tests with v8 coverage report |
| `test:integration` | `npm run test:integration` | Run Azurite integration tests |
| `azd:dev` | `npm run azd:dev` | Provision + deploy to dev environment |
| `azd:dev:provision` | `npm run azd:dev:provision` | Provision dev infrastructure only |
| `azd:dev:deploy` | `npm run azd:dev:deploy` | Deploy app to dev only (skip provision) |
| `azd:test` | `npm run azd:test` | Provision + deploy to test environment |
| `azd:test:provision` | `npm run azd:test:provision` | Provision test infrastructure only |
| `azd:test:deploy` | `npm run azd:test:deploy` | Deploy app to test only (skip provision) |

### PowerShell Scripts

| Script | Purpose |
|--------|---------|
| [`deploy_to_azure.ps1`](deploy_to_azure.ps1) | Full deployment automation with `-EnableOTel`, `-LifecyclePolicy`, `-LogRetentionDays` switches |
| [`scripts/setup-monitoring.ps1`](scripts/setup-monitoring.ps1) | Idempotent Azure Monitor provisioning and verification (`-VerifyOnly` mode) |
| [`scripts/otel-verify.ps1`](scripts/otel-verify.ps1) | End-to-end telemetry verification with 20 MCP tool calls |
| [`scripts/push-to-acr.ps1`](scripts/push-to-acr.ps1) | Build and push container images to ACR |
| [`scripts/setup-acr.ps1`](scripts/setup-acr.ps1) | Provision Azure Container Registry |
| [`scripts/teardown.ps1`](scripts/teardown.ps1) | Tear down Azure resources |

---

## Testing

### Unit Tests (no Azure required)

Unit tests mock all Azure SDK modules and test through a stateless MCP HTTP endpoint using supertest. No Azure credentials or network access needed.

```bash
# Run all unit tests
npm test

# Watch mode
npm run test:watch

# With coverage report
npm run test:coverage
```

**Test coverage:** Config, the customer map (account names, settings, map check and reload, Key Vault reads, secret expiry, refusals, and the isolation of each key's account across every tool, resource, signed link and upload), API key middleware, rate limiting, disabled-tool gating, structured errors, all 43 tools across 5 modules, all 12 resources across 4 modules, format utility (JSON/HTML/MD), OTel instrumentation bootstrap, session attribute extraction, multipart upload endpoint, OTel logger dual-output, TLS termination, PII scrubbing, and metrics utilities.

### Integration Tests (Azurite)

Integration tests run against [Azurite](https://learn.microsoft.com/en-us/azure/storage/common/storage-use-azurite), the official Azure Storage emulator. They perform real CRUD operations against Blob, Queue, and Table services.

#### 1. Start Azurite

```bash
docker compose -f docker-compose.azurite.yml up -d
```

#### 2. Run integration tests

```bash
npm run test:integration
```

This sets `TEST_INTEGRATION=1` and uses the Azurite well-known credentials from `.env.test`.

#### 3. Stop Azurite

```bash
docker compose -f docker-compose.azurite.yml down
```

#### Links signed with a user delegation key (Azurite OAuth, optional)

`tests/integration/delegation-integration.test.ts` runs only with `TEST_AZURITE_OAUTH_BLOB_URL` set: an Azurite blob service started in its OAuth mode (`--oauth basic`), which needs HTTPS, so a certificate the test process trusts through `NODE_EXTRA_CA_CERTS`. It fetches a user delegation key with a stand-in identity, opens a delegated link, checks that one with an altered signature is refused, and writes through a too-large upload's direct link. The commands are at the top of the test file. CI does not start this Azurite.

### Running Integration Tests — Advanced Gating

Integration tests use environment-variable gates to control which test suites run. This keeps default CI fast while still allowing heavy or live-Azure tests on demand.

| Gate variable | Default | Effect |
|---------------|---------|--------|
| `TEST_INTEGRATION` | `0` (off) | Master gate — set to `1` to enable any integration test. `npm run test:integration` sets this automatically. |
| `TEST_UPLOAD_LARGE` | `0` (off) | Set to `1` to enable 150+ MiB streaming upload tests. Skipped by default to keep CI under 60 s. |
| `TEST_AZURE_LIVE` | `0` (off) | Set to `1` to enable tests that require a live Azure Storage account (not Azurite). Also implicitly enables large upload tests. |
| `TEST_UPLOAD_MB` | `150` | Size in MiB for the large upload test payload. Only used when `TEST_UPLOAD_LARGE=1` or `TEST_AZURE_LIVE=1`. |

**Azurite SAS protocol:** Azurite serves over plain HTTP, so SAS tokens generated with the default `SAS_PROTOCOL=https` will fail validation. Set `SAS_PROTOCOL=https,http` in your `.env.test` or test environment when running SAS-related integration tests against Azurite.

**Endpoint overrides:** Azurite uses non-standard URLs (`http://127.0.0.1:10000/<account>`). The integration test environment configures these via:

```env
AZURE_BLOB_SERVICE_URL=http://127.0.0.1:10000/devstoreaccount1
AZURE_QUEUE_SERVICE_URL=http://127.0.0.1:10001/devstoreaccount1
AZURE_TABLE_SERVICE_URL=http://127.0.0.1:10002/devstoreaccount1
```

These are already set in [`.env.test`](.env.test). For live Azure tests, unset these overrides so SDK clients connect to the real service endpoints.

**Example — run large upload tests locally:**

```bash
docker compose -f docker-compose.azurite.yml up -d
set TEST_INTEGRATION=1&& set TEST_UPLOAD_LARGE=1&& vitest run --config vitest.integration.config.ts
```

### CI / GitHub Actions

The [`.github/workflows/ci.yml`](.github/workflows/ci.yml) workflow runs on every push and PR to `main`:

1. **Unit tests** -- Node 26, with coverage upload
2. **Integration tests** -- Azurite service container, Node 26, blob/queue/table CRUD

### Veracode Security Scanning (Local)

The [`scripts/veracode-scan.ps1`](scripts/veracode-scan.ps1) script runs the Veracode Pipeline Scanner locally for SAST (static analysis). Results are saved to `.veracode/results.json` and never published to GitHub -- this is intentional for a public repository where artefacts would expose specific vulnerability details.

**Prerequisites:** Java 8+ on PATH, Veracode API credentials.

**Credentials** are read in this priority order:
1. `-ApiId` / `-ApiKey` parameters
2. `VERACODE_API_ID` / `VERACODE_API_KEY` environment variables
3. `VERACODE_API_ID` / `VERACODE_API_KEY` in `.env`

```powershell
# Option 1: Add credentials to .env (recommended)
# VERACODE_API_ID=your-api-id
# VERACODE_API_KEY=your-api-key
npm run veracode:scan

# Option 2: Pass as parameters
pwsh ./scripts/veracode-scan.ps1 -ApiId "your-id" -ApiKey "your-key"

# Option 3: Skip build if already compiled
pwsh ./scripts/veracode-scan.ps1 -SkipBuild
```

The script downloads the Veracode pipeline scanner JAR on first run (cached in `.veracode/`), packages `src/` + `dist/` + `package.json` into a ZIP, and reports findings with CWE details.

### Test Architecture

```
tests/
├── setup.ts                       # Test env bootstrap (dummy credentials)
├── fixtures/
│   └── signed-customer-map.json   # A map signed by the host application's own code (synthetic)
├── helpers/
│   ├── customer-fixtures.ts       # Synthetic customers, maps, an in-memory vault and blob store
│   ├── map-signing.ts             # Signs test maps as the host application does (ML-DSA-87)
│   ├── mcp-test-harness.ts        # createTestApp(), mcpPost(), SSE parsers
│   ├── server-process.ts          # Child-process server launcher for security tests
│   └── tls-cert-helper.ts         # Self-signed certificate generator for TLS tests
├── config.test.ts                 # getStorageConfig singleton + env vars
├── identity-mode.test.ts          # Managed identity with no key: every tool, resource and upload, one credential
├── delegation-signing.test.ts     # Every signing path by user delegation; the narrowed upload link; no fallback to the key
├── instrumentation.test.ts        # OTel instrumentation bootstrap tests
├── server-security.test.ts        # CWE-312/798 regression (banner, rate-limit, auth)
├── server-customer-map.test.ts    # Real server with a customer map (start-up, refusals, output)
├── session-attributes.test.ts     # Session attribute extraction tests
├── stateless-transport.test.ts    # Stateless HTTP transport contract tests
├── tls-server.test.ts             # TLS termination, key exchange (hybrid post-quantum) and certificate hot-reload
├── upload.test.ts                 # Multipart upload endpoint tests
├── upload-error-log.test.ts       # An upload's Azure error logged by its codes, never Azure's message
├── accounts/                      # Customer map: names, settings, signature, sources, reading again, vault reads, registry
│   └── account-isolation.test.ts  # Each key reaches its own account alone (all tools, resources, SAS, upload)
├── middleware/
│   ├── api-key.test.ts            # Auth middleware (503/401/403/pass-through)
│   ├── api-key-customers.test.ts  # Auth middleware with a customer map (account choice, 401)
│   ├── disabled-tools.test.ts     # Disabled-tool gating tests
│   └── rate-limit.test.ts         # Rate limiting tests
├── tools/                         # vi.mock Azure SDKs -> test via MCP endpoint
│   ├── blob-tools.test.ts
│   ├── queue-tools.test.ts
│   ├── table-tools.test.ts
│   ├── fileshare-tools.test.ts
│   ├── utility-tools.test.ts
│   ├── structured-errors.test.ts  # Error mapping, SAS sanitisation, MCP integration
│   └── not-found-telemetry.test.ts # A missing blob answered as before, counted, no exception
├── resources/                     # vi.hoisted + vi.mock for the SDK clients
│   ├── blob-resources.test.ts
│   ├── queue-resources.test.ts
│   ├── table-resources.test.ts
│   └── fileshare-resources.test.ts
├── utils/
│   ├── content-disposition.test.ts  # RFC 6266/8187 Content-Disposition builder
│   ├── error-log.test.ts            # Azure errors logged by their codes and status
│   ├── error-telemetry.test.ts      # Answers and faults on the tool span, bounded values only
│   ├── format.test.ts               # JSON/HTML/MD formatting
│   ├── identity-credential.test.ts  # The one managed identity credential: which credential, made once
│   ├── sas-signing-settings.test.ts # SAS_SIGNING, its defaults and the refused starts
│   ├── user-delegation.test.ts      # One delegation key a refresh period, its life, failures (a fake clock)
│   ├── log-redaction.test.ts        # Credential redaction tests
│   ├── metrics.test.ts              # OTel counter and tool-name sanitisation tests
│   ├── otel-logger.test.ts          # OTel logger dual-output tests
│   ├── pii-scrubber.test.ts         # Blob/container/URL scrubbing tests
│   ├── rate-limit-key.test.ts       # Rate limit identity builder tests
│   ├── safe-url.test.ts             # URL secret stripping tests
│   ├── startup-banner.test.ts       # Startup banner state-word safety tests
│   ├── telemetry-scrub.test.ts      # HTTP/undici span scrubbing tests
│   ├── tls-fixtures.test.ts         # TLS certificate fixture generation tests
│   ├── tls-logging.test.ts          # TLS watcher log-path redaction tests
│   └── tls.test.ts                  # TLS option creation and validation tests
└── integration/                   # Real CRUD against Azurite (gated by TEST_INTEGRATION)
    ├── blob-integration.test.ts               # Blob CRUD + head + set-tier + versioned reads
    ├── customer-map-blob-integration.test.ts  # The map from set storage: real SDK reads, signed map, kept serial
    ├── delegation-integration.test.ts         # Azurite OAuth: a delegated link opens, a tampered one is refused (gated)
    ├── queue-integration.test.ts              # Queue CRUD + update-message + renew-lease
    ├── routes-integration.test.ts             # The /mcp and /upload routes as mounted (no map)
    ├── table-integration.test.ts              # Table CRUD smoke test
    ├── telemetry-scrub-integration.test.ts    # OTel span scrubbing with real undici
    └── upload-integration.test.ts             # Streaming upload via POST /upload (large tests gated)
```

---

## Docker

### Build locally

```bash
docker build -t mcp-azure-storage .
```

### Run locally

```bash
docker run -p 3000:3000 \
  -e MCP_API_KEY="your-key" \
  -e AZURE_STORAGE_ACCOUNT_NAME="youraccount" \
  -e AZURE_STORAGE_ACCOUNT_KEY="yourkey" \
  mcp-azure-storage
```

### Container Registry (ACR)

Push the Docker image directly to Azure Container Registry using the included scripts.

#### Prerequisites

- [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/install-azure-cli) (`az`)
- [Docker](https://docs.docker.com/get-docker/)
- [Trivy](https://aquasecurity.github.io/trivy/) (optional — for vulnerability scanning)
- PowerShell 7+ (`pwsh`)

#### Setup

1. Set `ACR_NAME` in your `.env` file:
   ```
   ACR_NAME=your-acr-name
   ```

2. Create the registry (one-time):
   ```bash
   npm run acr:setup -- -ResourceGroup rg-mcp-storage
   ```
   Optional parameters: `-Location` (default: `uksouth`), `-Sku` (default: `Basic`)

#### Push Image

```bash
# Build, scan, and push with 'latest' tag
npm run acr:push

# Push with a specific tag
npm run acr:push:tag -- v1.0.0

# Skip Trivy scan
npm run acr:push -- -SkipScan

# Reuse existing local image (skip build)
npm run acr:push -- -SkipBuild
```

The push script will:
1. Login to ACR via Azure CLI
2. Build the Docker image (multi-stage, `production` target)
3. Run a Trivy vulnerability scan (CRITICAL severity — aborts on findings)
4. Push the image to `<acr-name>.azurecr.io/mcp-azure-storage:<tag>`

---

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/my-feature`)
3. Commit your changes (`git commit -am 'Add my feature'`)
4. Push to the branch (`git push origin feature/my-feature`)
5. Open a Pull Request

---

## License

See [LICENSE](LICENSE) for details.

For a complete list of third-party open-source libraries and their licences,
see [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).
