# Agent Rules Standard (AGENTS.md)

> This file contains coding rules and project context for AI agents working
> on the MCP Azure Storage Server. Read this before making any changes.

---

## Golden Rules for Code

- Small files: refactor into core logic and helper functions. No file should be doing everything.
- Shared functions and components: never duplicate logic. Extract to a shared module.
- No hard-coded limits: every cap is a setting with a default that configuration can override via env settings.
- Unit tests: write tests for every new feature or changed behaviour.
- Latest packages: use the latest stable versions. Flag and upgrade any packages with known vulnerabilities.
- Permissive open source licences only, none that restrict commercial use.
- ASCII only in scripts: no em-dashes, smart quotes, or non-ASCII characters in any script or config file.
- Run tests before finishing: the tests that cover the change, in the tiers under "What to run, and when"; CI runs the full suite on the PR.
- Code review every cycle: run a full review of all modified files at the end of each implementation cycle.
- British spellings: use British language, not American.
- Never hardcode or commit secrets: for api keys, passwords, connection strings, or credentials always create variables in the .env for these values.
- Design for production from day one: even in prototype mode, account for future production requirements (scalability, security, deployment complexity). Prefer consistent, minimal architecture over premature infrastructure; document trade-offs in ADRs when making pragmatic simplifications.

---

## Project Overview

This is an MCP (Model Context Protocol) server exposing **43 tools** and **12 resources** for Azure Storage (Blob, Queue, Table, File Share) over HTTP. It is built with:

- **Runtime:** Node.js 26+ (ESM), TypeScript 7.x
- **Framework:** Express 5.x with MCP SDK (`@modelcontextprotocol/sdk`)
- **Azure SDK:** `@azure/storage-blob`, `@azure/storage-queue`, `@azure/data-tables`, `@azure/storage-file-share`
- **Observability:** OpenTelemetry v3 (api 1.10+, sdk-node 0.303+), optional OTel Collector sidecar
- **Testing:** Vitest 5.x with `vi.mock` for Azure SDKs, supertest for HTTP, Azurite for integration
- **Deployment:** Azure Container Apps via Bicep IaC + `azd` CLI

---

## Architecture

```
Client (Claude/RooCode/Copilot/Postman)
   |
   POST /mcp  (JSON-RPC over Streamable HTTP)
   POST /upload (multipart file upload)
   |
Express.js + Helmet + Rate Limiting + API Key Auth
   |   (the presented key chooses the request's storage account:
   |    the server's own, or with a customer map a customer's own)
   |
McpServer (stateless per-request, registered for that account alone)
   |
   +-- tools/blob-tools.ts      (14 tools)
   +-- tools/queue-tools.ts     ( 8 tools)
   +-- tools/table-tools.ts     ( 5 tools)
   +-- tools/fileshare-tools.ts ( 8 tools)
   +-- tools/utility-tools.ts   ( 8 tools)
   +-- resources/ (12 URI-addressable resources)
   |
Azure Storage SDK
```

---

## Key Directories

| Path | Purpose |
|------|---------|
| `src/tools/` | Tool implementations -- one file per storage service + utilities |
| `src/utils/` | Shared helpers (errors, formatting, security, metrics, TLS, PII scrubbing) |
| `src/resources/` | MCP resources (read-only, URI-addressed data) |
| `src/middleware/` | Express middleware (API key auth, which chooses the request's account) |
| `src/accounts/` | Several customers' accounts: customer map (from a file or the set's storage), its ML-DSA-87 signature, Key Vault reads, the request's account |
| `src/config.ts` | Singleton storage config from env vars, per-account helpers |
| `src/mcp-server.ts` | Per-request MCP server and the POST /mcp handler |
| `src/upload-route.ts` | POST /upload streaming route |
| `src/server.ts` | Express app composition, rate limits, startup, shutdown |
| `src/instrumentation.cjs` | OTel SDK bootstrap (loaded via `--require`) |
| `tests/` | Unit tests (vi.mock Azure SDKs) + integration (Azurite) |
| `infra/` | Bicep IaC for Azure Container Apps |

---

## Key Patterns

### Tool Registration

Tools are registered via `server.tool(name, description, zodSchema, handler)`. Each handler receives validated parameters and returns `formatResponse(data, format, label)`.

### The Request's Account

Every `register*Tools(server, config)` and `register*Resources(server, config)` receives the request's account configuration, chosen by the API key middleware from the presented key (`src/accounts/request-account.ts`). Build every SDK client, credential and signed link from that `config`; never read `getStorageConfig()` in a tool, resource or route, or a customer's request could reach the server's own account. `tests/accounts/account-isolation.test.ts` checks every tool and resource for this.

### Structured Errors

All errors are machine-parseable JSON with `isError: true`, a fixed code set (`not_found`, `already_exists`, `lease_lost`, `immutable`, `archived`, `too_large`, `rate_limited`, `invalid`, `forbidden`, `backend`), HTTP status, and Azure error code. See `src/utils/errors.ts`.

### Response Format

Every tool accepts an optional `format` parameter: `"json"` (default), `"html"`, or `"md"`. The `formatResponse()` function in `src/utils/format.ts` handles all three.

### Configuration

All limits and caps are environment variables with defaults in `src/config.ts`. See `.env.example` for the full reference. Never add a hard-coded limit without an env var override.

### SAS URL Generation

SAS tokens use `generateBlobSASQueryParameters` from `@azure/storage-blob`. The `contentDisposition` parameter controls browser download behaviour via the `rscd` SAS response header override. Protocol, expiry ceiling, and permissions are all configurable.

---

## Testing

### What to Run, and When

| Change scope | Command | When |
|-------------|---------|------|
| A single util/helper | `npx vitest run tests/utils/<file>.test.ts` | During development |
| A tool file | `npx vitest run tests/tools/<file>.test.ts` | During development |
| All unit tests | `npm test` | Before committing |
| Integration (Azurite) | `npm run test:integration` | After unit tests pass, before PR |
| Full suite + coverage | `npm run test:coverage` | Before release |

### Test Conventions

- Tests use `vi.mock("@azure/storage-blob", ...)` at module scope to mock Azure SDK calls.
- The `createTestApp()` helper from `tests/helpers/mcp-test-harness.ts` wires an Express app with MCP server for HTTP-level testing.
- `mcpPost(app, method, params)` sends JSON-RPC requests and returns parsed MCP results.
- Never call real Azure services in unit tests; integration tests run against Azurite only.

---

## Security Checklist

Before completing any PR:

- [ ] No secrets in code, logs, or error messages (see `src/utils/log-redaction.ts`)
- [ ] New env vars documented in `.env.example` and `ENVIRONMENTS.md`
- [ ] `npm audit` returns 0 vulnerabilities
- [ ] SAS tokens never logged (redacted by `log-redaction.ts`)
- [ ] New tool parameters are validated via Zod schemas
- [ ] Error responses sanitise Azure SDK error messages (see `errors.ts`)

---

## Release Process

1. Bump version in `package.json`
2. Add entry to `CHANGELOG.md` (follow Keep a Changelog format)
3. Update `README.md` file trees and tool descriptions if changed
4. Run `npm test` -- all tests must pass
5. Run `npm run build` -- TypeScript must compile cleanly
6. Run `npm audit` -- must report 0 vulnerabilities
7. Commit, tag (`git tag vX.Y.Z`), push with tags
8. Deploy via `deploy_to_azure.ps1` or `azd up`

---

## Files to Read First

When starting work on this project, read these in order:

1. This file (`AGENTS.md`) -- coding rules and project overview
2. `README.md` -- full documentation, architecture, tool reference
3. `CHANGELOG.md` -- recent changes and version history
4. `package.json` -- dependencies and scripts
5. `.env.example` -- all configuration options with defaults
6. `src/config.ts` -- how env vars map to runtime config
7. The specific `src/tools/*.ts` file for the area you are working on
