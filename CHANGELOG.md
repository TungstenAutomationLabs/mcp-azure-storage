# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.9.0] -- 2027-01-02

### Added

- **Links signed with a user delegation key** (`SAS_SIGNING`) -- every signing path (`blob-get-sas-url`, `blob-read` with `returnUrl`, `blob-get-container-sas`, `util-refresh-blob-sas`, `util-refresh-container-sas`, and the direct upload link of a too-large `/upload`) now signs through one module ([`sas-signing.ts`](src/utils/sas-signing.ts)), with the account key or with a user delegation key fetched with the managed identity ([`user-delegation.ts`](src/utils/user-delegation.ts)). With v1.8.0's identity for every client, a server with `AZURE_USE_MANAGED_IDENTITY=true` and no account key now serves every tool, links included. See the README section "Signed links with a user delegation key".
  - **`SAS_SIGNING`**: `auto` (the default: the key when one is set, as before, else a user delegation key), `user-delegation` (never the key, even when one is set; needs managed identity) or `account-key` (`key` is read the same; needs the key). A customer's own account is always signed with that customer's own key.
  - **One key a refresh period for each account**, reused for `USER_DELEGATION_KEY_REFRESH_SECONDS` (default 300) and asked to be valid for that period plus `SAS_MAX_EXPIRY_MINUTES`, so a link signed just before a refresh keeps its whole life; concurrent links share one fetch. The server refuses to start when the two add up to more than seven days (Azure's limit), when links may be delegated.
  - **A key that cannot be fetched** is the new structured error `delegation_key_unavailable`, with Azure's status and a fixed reason (never Azure's message); retryable when Azure was busy, timed out or failed; not kept, so the next link tries again; and under `user-delegation` never falls back to the key.
  - **`store-info`** adds `sas.signing` (`account-key` or `user-delegation`).
- **`UPLOAD_LINK_EXPIRY_MINUTES`** (default 60) -- the life of a too-large upload's direct link, never longer than `SAS_MAX_EXPIRY_MINUTES`.
- **`infra/main.bicep`: `useManagedIdentity`** (default false; `AZURE_USE_MANAGED_IDENTITY` in `azd`) -- true deploys the server with `AZURE_USE_MANAGED_IDENTITY=true`, `AZURE_CLIENT_ID` (its user-assigned identity) and `SAS_SIGNING=user-delegation`, and passes no account key, as a setting or a secret.
- **Tests** -- [`delegation-signing.test.ts`](tests/delegation-signing.test.ts) through the real middleware, handler and size guard: every signing path gives a delegated link (`skoid`, `sktid`, `skt`, `ske`, `sks`, `skv`) and makes no key credential, under `user-delegation` with and without a key and `auto` without one; one key for many links, valid for the period plus the ceiling, each link ending before its key; `contentDisposition` signed in; a failed fetch answered `delegation_key_unavailable` with no fallback; the key mode unchanged; the narrowed upload link. [`user-delegation.test.ts`](tests/utils/user-delegation.test.ts) (a fake clock) and [`sas-signing-settings.test.ts`](tests/utils/sas-signing-settings.test.ts) cover the refresh, the lifetime, the accounts kept apart, the failures and each refused start. [`delegation-integration.test.ts`](tests/integration/delegation-integration.test.ts) runs against Azurite in its OAuth mode when `TEST_AZURITE_OAUTH_BLOB_URL` is set: a delegated link opens its blob, one with an altered signature is refused, and a too-large upload's direct link writes its blob.

### Changed

- **The direct upload link of a too-large `/upload` is narrowed** -- for its one blob (`sr=b`), write only (`sp=w`), with `SAS_PROTOCOL`, for `UPLOAD_LINK_EXPIRY_MINUTES` within the ceiling, at the account's own blob address (`AZURE_BLOB_SERVICE_URL` when set); given only for a container name Azure accepts and a single blob name of at most 1,024 characters with no control character or backslash; the answer adds `expiresOn`. Until now it was signed for the whole container (`rwl`), on HTTPS and HTTP, for an hour, at `https://<account>.blob.core.windows.net`, whatever the settings said. This applies whichever way links are signed.
- **The comment at the top of [`config.ts`](src/config.ts)** says what the code does: it said the SAS tools "will attempt User Delegation SAS", which no code did before this release.

- **A server on managed identity with no key now hands out links** -- under `SAS_SIGNING=auto` (the default) it signs them with a user delegation key, where v1.8.0 answered the link tools with an error; this includes a too-large upload's direct link, which `DISABLED_TOOLS` does not turn off.
- **Logs** -- a delegated link's `skoid` and `sktid` (the signing identity's object id and its tenant) are redacted in logs, as `sig` is; a direct upload link that cannot be signed is logged at debug by a closed-set code and reason, never the error's text.

### Unchanged without the new settings

- With the account key and `SAS_SIGNING` unset or `account-key`, links are signed with the key, as in v1.8.0 (the direct upload link aside, above).

## [1.8.0] -- 2027-01-02

### Added

- **One managed identity credential for every client, and no key needed to serve** (`AZURE_USE_MANAGED_IDENTITY=true`) -- every storage client the server makes, for blobs, queues, tables and file shares, in the tools, the resources, the `/upload` route and the customer map reader, now signs in with the server's managed identity. Until now only the blob tools, the upload route and the map reader did; the queue and file share clients always signed with the account key, and the table tools and resources built a key credential on every request, which throws without a key, so with identity and no key every `/mcp` request failed. Now `AZURE_STORAGE_ACCOUNT_KEY` may be left unset: every tool registers and every request is served without it. See [`identity-credential.ts`](src/utils/identity-credential.ts) and the README section "Signing in with a managed identity".
  - **One credential a process**, made once and shared by every client and request, so the fresh MCP server each request builds asks the token endpoint for nothing new (the credential keeps its token). Until now each blob client built a new `DefaultAzureCredential`, so each request fetched a new token.
  - **The managed identity alone in production**: with `NODE_ENV=production` (the image's default) the credential is a `ManagedIdentityCredential` for the user-assigned identity `AZURE_CLIENT_ID` names, else the system-assigned identity, as the customer vault reader has used since v1.6.0; no other credential source is tried. Elsewhere (a developer's machine) it is a `DefaultAzureCredential`, so an Azure CLI sign-in works. `@azure/identity` is loaded on the first token request, so a server that signs in with its key never loads it.
  - **File shares over a token** declare the backup intent (`x-ms-file-request-intent: backup`) that Azure Files requires over REST ([`fileshare-client.ts`](src/utils/fileshare-client.ts)); share-level operations are not served over a token and answer Azure's error.
  - **Signed links still need the key in this release**: with identity and no key, `blob-get-sas-url`, `blob-read` with `returnUrl`, `blob-get-container-sas`, `util-refresh-blob-sas` and `util-refresh-container-sas` answer a structured error (`backend`, `status: null`, naming `AZURE_STORAGE_ACCOUNT_KEY`) and every other tool is unaffected; a too-large upload's answer carries no direct upload link. With the key also set (`dual`), data goes through the identity and links are signed with the key, as before.
- **Startup banner** -- a `Storage auth` line: `ACCOUNT KEY`, or `MANAGED IDENTITY (user-assigned; no account key)` (or `system-assigned`, or `account key kept to sign links`). It never prints the client id.
- **Tests** -- [`identity-mode.test.ts`](tests/identity-mode.test.ts) sends requests through the real middleware, `/mcp` handler and `/upload` route with identity on and no key: `tools/list` lists all 43 tools; blob, queue, table and file share calls, six resources and an upload are served, each client built with the one identity credential and no key credential ever made; the credential is one object across many requests and made once; each signing tool answers the structured error and the next call is served; with the key also set, data uses the identity and links the key. [`identity-credential.test.ts`](tests/utils/identity-credential.test.ts) covers which credential is made (production or not, user- or system-assigned), one load for concurrent first requests, and a failed load tried again. Every shared key test passes unchanged.

### Changed

- **One client factory for tables and file shares** -- the table tools and resources share [`table-clients.ts`](src/utils/table-clients.ts), and the file share tools and resources share [`fileshare-client.ts`](src/utils/fileshare-client.ts), instead of each building its own clients; the table client cache (100 tables, oldest dropped first) is unchanged.
- **`getCredential(config)`** in [`config.ts`](src/config.ts) is synchronous, and `accountCredential(config, makeKeyCredential)` gives any package's clients the identity or that package's key credential. `storageAuthMode(config)` is shared by `store-info` and the banner.
- **Identity errors by kind** -- when the managed identity cannot get a token, a tool answers `backend` with the error's kind alone (for example `CredentialUnavailableError`), a resource read and `/upload` answer the same sentence, and the log carries `identityError` with that kind (a literal of the code, never text from the error). The error's own message, which can name the identity's client id and the token endpoint, is never passed on or logged.
- **Resource reads answer a caller-safe message** -- a resource read that fails now answers the structured error's message ([`errors.ts`](src/utils/errors.ts), `wrapResourceErrorHandler`), with SAS parameters and blob paths removed from an Azure error's message, instead of the thrown error's own message.
- **`/upload` failures answered by code** -- a failed upload answers the structured error's `code` and a fixed sentence for it (for example `{"code": "not_found", "error": "The container does not exist."}`), and a form that cannot be parsed answers `{"code": "invalid", "error": "The multipart form could not be parsed."}`, instead of Azure's or the parser's own message (Azure's carries its request id and time). The status codes are unchanged; the log records the cause by its codes, as in v1.7.0's fix.
- **Startup banner** -- with managed identity outside `NODE_ENV=production`, the `Storage auth` line adds `DefaultAzureCredential, as NODE_ENV is not production`, so a misspelt `NODE_ENV` is visible.
- **Dependencies**: `tsx` 4.23.16 to 4.23.18 (development only). Every other package is at its latest stable version within its range; Vite stays on 7.x (Vite 8 brings `lightningcss`, MPL-2.0).
- **The image's files stay owned by root** -- the runtime image no longer runs `chown -R appuser:appgroup /app` after installing the dependencies. The server still runs as `appuser`, and its code and `node_modules` stay owned by root and readable by everyone, so the process cannot change its own code (it writes no file). The step copied every file of `node_modules` into a second layer, doubling it, and took 1,815 seconds of a 33-minute build on a busy host on Dec 30, 2026.

### Fixed

- **A missing blob is an answer, not a fault, in the telemetry** -- a tool call for a blob that is not there (Azure's `BlobNotFound`, HTTP 404) recorded an exception with Azure's raw message and request id on every call: about 390 a day on one deployment, Dec 23 to 29, 2026. The caller's answer is unchanged, word for word (the structured `not_found` error); the telemetry now counts it in `mcp.tool.not_found` (by tool and Azure code) and marks the tool span `mcp.tool.outcome = not_found`, with no exception and no error status. A missing container or queue is still a fault. See [`error-telemetry.ts`](src/utils/error-telemetry.ts) and the README section "Failed Tool Calls".
- **Faults recorded by their codes, never Azure's words** -- every other failed tool call still sets the span's status to ERROR and records one exception, now described by its structured code, Azure code and HTTP status (for example `backend OperationTimedOut (HTTP 500)`), with the stack's frames: never Azure's message, its request id or time, the error's message or a blob's name. The tool span carries `mcp.tool.outcome` (`ok`, `not_found` or `error`), `mcp.tool.error_code`, `mcp.tool.azure_code` and `mcp.tool.status`. `POST /upload` logs an Azure error by `errorCode`, `azureCode` and `status` instead of its message ([`error-log.ts`](src/utils/error-log.ts)); its answer to the client is unchanged.
- **Tests** -- a missing blob read, inspected or deleted answers as v1.7.0 did and records no exception; a server error, a refusal and a missing container each still record a fault by their codes; an upload's Azure error is logged by its codes.

### Unchanged without the new behaviour

- **`AZURE_USE_MANAGED_IDENTITY=false`** (the default): every client signs with the account key, as in v1.7.0. A customer's own account (customer map) is still reached with that customer's own key, whatever the server's own mode.

### Security

- **npm audit** -- 0 vulnerabilities. Every installed package is licensed MIT, Apache-2.0, ISC, BSD-2-Clause, BSD-3-Clause or 0BSD (`tslib`, through the Azure SDKs).

## [1.7.0] -- 2026-12-28

### Added

- **The customer map read from the set's own storage, signed** (optional; `CUSTOMER_MAP_SOURCE=set-storage`) -- the server reads `map.json` and its signature `map.json.jws` from the container `kd-customer-map` of its own storage account (`AZURE_STORAGE_ACCOUNT_NAME`), with its own key or managed identity and at its own address, every `CUSTOMER_MAP_REREAD_SECONDS` (default 60), so the host application adds, freezes or removes a customer with no deploy and no restart. See [`customer-map-blob.ts`](src/accounts/customer-map-blob.ts) and the README section "Where the map is read from".
  - **Every read is bounded**: only `CUSTOMER_MAP_MAX_BYTES` and one more byte are asked for (a longer blob is refused, never read whole), and each read stops after `CUSTOMER_MAP_READ_TIMEOUT_MS` (default 10000).
  - **At start-up** the map is read before the server listens; one that cannot be read or is refused does not stop the server: its own account stays served (the host application writes the map through it), no customer is served, and the map is read again until a good one is taken.
- **Signed customer maps (ML-DSA-87, FIPS 204)** -- [`customer-map-signature.ts`](src/accounts/customer-map-signature.ts) checks the map's detached compact JWS against `CUSTOMER_MAP_PUBLIC_KEYS` (a JWKS of ML-DSA-87 public keys, as the host application publishes it), by the rules the host application's own API applies to the same map ([`customer-map-trust.ts`](src/accounts/customer-map-trust.ts)): the algorithm pinned to `ML-DSA-87` and the type to `kd-customer-map+jws`; the `kid` the SHA-256 thumbprint (RFC 7638) of a listed key (two may be listed while a key is rotated); the signature over the header and the map's exact bytes; the header's `cell` equal to `CUSTOMER_MAP_CELL_ID`, so another set's map is refused. Checked with Node.js's own `node:crypto` (OpenSSL 3.5): no new package. A signature is required of every map from the set's storage, and of a map file once `CUSTOMER_MAP_PUBLIC_KEYS` is set (from `<file>.jws` beside it); `CUSTOMER_MAP_ALLOW_UNSIGNED=true` allows an unsigned map from the set's storage for local development and stops the server when `NODE_ENV=production`.
- **Serials that never fall** -- a signed map, or a map from the set's storage, is taken only when its serial is higher than the highest taken, or the same serial with the same text (a map signed again); the same serial with other text is refused (`serial_reused`). With the set-storage source the highest also comes from the host application's record for the set, `kd-customer-map-seen/<cell id>.json`, read (never written) before a changed map is taken, so a restart cannot put back a map older than the record; a record that cannot be read, or is not the host application's, refuses the map. On a tie the process's own highest wins, so a record naming another text of that serial lets nothing in. The record is unsigned and in the server's own account: a process that takes its first map with no record logs a warning, as it would then take any older map signed for the set.
- **`CUSTOMER_MAP_MAX_AGE_DAYS`** (old name `KD_CUSTOMER_MAP_MAX_AGE_DAYS`; default 0, off) -- refuses a signed map whose signature is older than the bound (`too_old`), as the host application's own API does, bounding how old a replayed map can be.
- **Fail closed, logged once** -- [`customer-map-pull.ts`](src/accounts/customer-map-pull.ts): a map that is refused or cannot be read changes nothing, the map in force stays in force, and each refused text is logged once with a reason code (`unreadable`, `unsigned`, `no_keys`, `malformed_signature`, `unknown_key`, `bad_signature`, `wrong_cell`, `too_old`, `bad_entry`, `set_account`, `serial_fell`, `serial_reused`), the rule or field that failed and the serial in force: never a customer's id, a vault, an account, an address or the map's text. A map with no signature, or one that does not verify (`unsigned`, `bad_signature`), is read again at once, as the host application writes the map and then its signature; if still refused it is logged as a warning, and as an error when the next check is refused the same way too, whatever the pair. A customer added is served from its first request; one removed, frozen or changed has its key refused and its account key dropped when the map is taken (its vault client too when it is removed or its vault changes).
- **Startup banner** -- the customer line says whether the map is signed and read from the set's storage, for example `Customers    : ENABLED (signed customer map from set storage, 3 customers; each key opens its own account)`; for an unsigned map file it is unchanged.
- **Post-quantum note** -- the README's "Post-quantum review" gains a row and a note for the map's signature: ML-DSA-87 alone, no classical fallback, sizes measured on Node.js 26.12.1, cited to FIPS 204.
- **Settings**, each with a default: `CUSTOMER_MAP_SOURCE` (`file`), `CUSTOMER_MAP_PUBLIC_KEYS`, `CUSTOMER_MAP_CELL_ID` (both required with `set-storage`), `CUSTOMER_MAP_REREAD_SECONDS` (60), `CUSTOMER_MAP_READ_TIMEOUT_MS` (10000), `CUSTOMER_MAP_MAX_AGE_DAYS` (0, off) and `CUSTOMER_MAP_ALLOW_UNSIGNED` (`false`; it affects the set-storage source only).
- **Tests** -- the signature check, including a map signed by the host application's own signing code ([`signed-customer-map.json`](tests/fixtures/signed-customer-map.json), a synthetic vector whose private key was discarded); a forged map, an unknown key, another set's map, an unsigned map, a falling and a reused serial, each refused with the map in force kept; a customer added, one removed and one frozen with no restart; the set's kept serial; bounded and timed reads; the settings and the old names; the real server process with the set-storage source; and an Azurite integration test of the real SDK path. The isolation test across all 43 tools and 12 resources passes unchanged.

### Changed

- **Settings renamed: the `KD_` prefix dropped** -- `CUSTOMER_MAP_FILE`, `CUSTOMER_STORAGE_PREFIX` and `CUSTOMER_MAP_MAX_CUSTOMERS` (were `KD_CUSTOMER_MAP_FILE`, `KD_CUSTOMER_STORAGE_PREFIX`, `KD_CUSTOMER_MAP_MAX_CUSTOMERS`); the new settings are also read under the host application's names `KD_CUSTOMER_MAP_SOURCE`, `KD_CUSTOMER_MAP_REREAD_SECONDS`, `KD_CUSTOMER_MAP_PUBLIC_KEYS`, `KD_CUSTOMER_MAP_MAX_AGE_DAYS` and `KD_CELL_ID`. **The old names still work**, so existing templates need no change: a setting is read under its new name first and its old name only when the new one is unset, and each old name read is logged once at start-up as a deprecation warning naming both names, never the value ([`setting-names.ts`](src/accounts/setting-names.ts)). Set under both names, the new name wins. A setting that breaks its rule is named as it was set (old or new name); other messages name the new settings (for example `CUSTOMER_MAP_FILE cannot be read`).
- **The map's reading moved** from `customer-map-file.ts` (now the file source alone) to [`customer-map-pull.ts`](src/accounts/customer-map-pull.ts), shared by both sources; a map's text is now told apart by its SHA-512 digest (as the host application keeps it) instead of SHA-256.
- **`CUSTOMER_MAP_MAX_BYTES`** also bounds the map's signature and the serial record, and must be at least 8192 when maps are signed (an ML-DSA-87 signature is about 6.4 KB); an unsigned map file keeps the least value of 1024.
- **Dependencies**: `systeminformation` (through the OpenTelemetry instrumentations) 5.33.43 to 5.33.44. Every other package is at its latest stable version within its range; Vite stays on 7.x (Vite 8 brings `lightningcss`, MPL-2.0).

### Unchanged without the new settings

- A map file without `CUSTOMER_MAP_PUBLIC_KEYS` is read as in v1.6.0: its signature file is not read, a map whose serial goes down is applied with a warning, and a map that fails at start-up stops the server. Without a map the server behaves as v1.5.1.

### Security

- **No customer's account may be the server's own** -- a map naming a customer whose derived account name is `AZURE_STORAGE_ACCOUNT_NAME` is refused (`set_account`), with either source, so a customer's key can never open the account holding the server's own data and the map.
- **npm audit** -- 0 vulnerabilities. Every installed package is licensed MIT, Apache-2.0, ISC, BSD-2-Clause, BSD-3-Clause or 0BSD (`tslib`, through the Azure SDKs).

## [1.6.0] -- 2026-12-27

### Added

- **Several customers' storage accounts from one server** (optional; on only when `KD_CUSTOMER_MAP_FILE` is set) -- one server serves every customer named in a customer map file, each from its own storage account, so adding a customer needs no deploy. A request is served against the account its key opens, and nothing else can choose it: the server's own key (`MCP_API_KEY`) opens the server's own account (`AZURE_STORAGE_ACCOUNT_NAME`), as before (for the host application's own data, such as a shared work queue); a customer's own key opens that customer's account alone, for every tool, resource, signed link (SAS), queue call and upload. A key that opens no account is refused with HTTP 401. `store-info` (`auth.accountName`) answers the account the presented key opens. See [`src/accounts/`](src/accounts/) and the README section "Serving several customers (customer map)".
  - **The customer map** ([`customer-map.ts`](src/accounts/customer-map.ts), [`customer-map-file.ts`](src/accounts/customer-map-file.ts)) is read and checked whole at start-up (a map that fails stops the server), then checked for a change every `CUSTOMER_MAP_RELOAD_SECONDS` and applied when it changes. A customer removed from the map, frozen in it, or no longer naming its key is dropped at once. A changed map that fails its check, or a file that cannot be read, leaves the last good map in force and is logged once. No two customers may share an id, a vault or a derived account name. The file is checked to be a regular file before it is opened, and read asynchronously through one handle, at most `CUSTOMER_MAP_MAX_BYTES`. The map is unsigned for now, and a map whose serial goes down is applied with a warning; a later release signs it, requires serials to rise and adds its public key as a setting.
  - **Each customer's account name** is derived from its id by the map's own rule ([`customer-account-name.ts`](src/accounts/customer-account-name.ts)): the prefix (`KD_CUSTOMER_STORAGE_PREFIX`, default `kdc`), then the id's last (24 - prefix length) characters after its `t_`.
  - **Each customer's secrets** (its key to this server, named by the map, and its storage account key, `CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET`) are read from its own Key Vault with the server's managed identity (`AZURE_CLIENT_ID`, else the system-assigned identity; no other credential source is tried) ([`vault-secrets.ts`](src/accounts/vault-secrets.ts)). They are cached for `CUSTOMER_SECRET_CACHE_SECONDS`, read again on the tick that still leaves one reload interval and two vault timeouts (so a read always lands before they expire), and never used past it; only a SHA-256 digest of a customer's key is held. At most `CUSTOMER_VAULT_CONCURRENCY` vaults are read at once across the server, customers whose secrets are held first and customers whose reads fail last, so an unreachable vault never holds back another customer's refresh. A read that fails (missing secret, refused identity, throttling, timeout), a key shorter than `CUSTOMER_API_KEY_MIN_LENGTH` or an account key that is not base64 refuses that customer, never another account ([`customer-registry.ts`](src/accounts/customer-registry.ts)).
  - **No two keys equal** -- a frozen customer's key (never its account key) is still read, only to compare it; one that cannot be read is logged as an error. A key held by two customers opens neither (`duplicate_key`), and stays refused for the life of the process even if one holder is later frozen or removed, so every holder must be given a new key. A customer whose key equals `MCP_API_KEY` is refused (give it a new key and rotate `MCP_API_KEY`, which keeps opening the server's own account).
  - **Rate limiting** -- a request with a customer's own key is counted in that customer's own bucket (named by its id), so one customer cannot use up another's budget or the server's own.
  - **Logs and telemetry** carry a customer's id and bounded reason codes at most, never a key, an account key, a vault address, the map file's location or its content. Requests to Key Vault get no telemetry span, as a vault's host name may name its customer ([`vault-span-filter.cjs`](src/vault-span-filter.cjs), copied to `dist/` by the build and the Dockerfile). The startup banner adds one line, `Customers : ENABLED (customer map, N customers; ...)`, only when a map is set.
  - **Settings**, each with a default: `KD_CUSTOMER_MAP_FILE`, `KD_CUSTOMER_STORAGE_PREFIX` (`kdc`), `KD_CUSTOMER_MAP_MAX_CUSTOMERS` (50), `CUSTOMER_MAP_MAX_BYTES` (1048576), `CUSTOMER_MAP_RELOAD_SECONDS` (30), `CUSTOMER_SECRET_CACHE_SECONDS` (300; longer than the reload interval plus twice the vault timeout), `CUSTOMER_VAULT_TIMEOUT_MS` (10000), `CUSTOMER_VAULT_CONCURRENCY` (4), `CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET` (`storage-account-key`), `CUSTOMER_API_KEY_MIN_LENGTH` (32) and `AZURE_CLIENT_ID`. A value that breaks its rule stops the server, naming the setting and never the value.
- **`@azure/keyvault-secrets` 4.12.0** (MIT) -- reads customers' secrets; loaded only when a customer map is set. Recorded in [`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md).
- **Tests** -- unit tests for the account name rule, the settings, the map check and reload, the Key Vault reader, the registry (expiry, removal, freezing, failed reads, repeated keys, reads in flight), the middleware and the rate-limit identity; an isolation test that sends every one of the 43 tools and 12 resources, signed links and uploads through the real middleware and handlers with two customers' keys and the server's own, and checks that every client and signature is the presenting account's alone; a test of the real server process with a map whose vaults cannot be reached; and an Azurite integration test of the moved `/mcp` and `/upload` routes.
- **Post-quantum review** -- a new README section, "Post-quantum review", covers every place the server uses cryptography (TLS to clients and to Azure, API key digests, signed links, Entra ID and managed identity tokens, Key Vault, telemetry pseudonyms), what each relies on, what a quantum computer would change, what is in the server's control and what is Microsoft's, and what to do, with each fact cited to Microsoft's, Node.js's, OpenSSL's or NIST's documentation as read on Dec 27, 2026. It found nothing in the server that needed a code change: TLS 1.3 is the default minimum, the server pins no key exchange groups, so on Node.js 26 (OpenSSL 3.5) it offers and accepts the hybrid group `X25519MLKEM768`, and it signs nothing with RSA or ECDSA.
- **TLS key exchange tests** -- [`tls-server.test.ts`](tests/tls-server.test.ts) now checks that the TLS options the server starts with agree `X25519MLKEM768` with a default client, and still serve a client that offers only a classical group (skipped where Node.js is linked to an OpenSSL older than 3.5).

### Changed

- **Dependencies updated to their latest stable versions** (each one's release notes read for breaking changes; none needed a code change except the import below):
  - `helmet` 8.3.0 to 9.0.0 (Node.js 22 or later; stricter checks on options this server does not set; the same default headers).
  - `dotenv` 17.4.2 to 18.0.10 (`import "dotenv/config"` still loads `.env` and is quiet by default).
  - `@opentelemetry/sdk-node` and the OTLP exporters 0.302.0 to 0.303.0; `@opentelemetry/resources`, `sdk-logs` and `sdk-metrics` 3.1.2 to 3.2.0; `@opentelemetry/auto-instrumentations-node` 0.83.1 to 0.85.0; `@opentelemetry/instrumentation-undici` 0.35.1 to 0.37.0 (development); `@modelcontextprotocol/sdk` 1.32.2 to 1.32.3; `express-rate-limit` 8.7.5 to 8.7.6.
  - Development tools: `typescript` 6.0.3 to 7.1.2 (the native compiler; the `tsc` command and `tsconfig.json` are unchanged, and the emitted JavaScript is identical to 6.0.3's; only the order of union members in one declaration file differs), `vite` 6.4.6 to 7.3.8, `@types/node` 25 to 26.6.12, `tsx` 4.23.15 to 4.23.16.
  - **Vite stays on 7.x**: Vite 8 depends on `lightningcss`, licensed under MPL-2.0, which this project's permissive-only licence rule does not allow. Vite is a development dependency of the test runner and is not in the production image.
- **`express-rate-limit` named import** -- [`server.ts`](src/server.ts) imports `{ rateLimit }`, as 8.7.6 deprecates the default export.
- **`package.json` licence field** -- now `Apache-2.0`, matching [`LICENSE`](LICENSE); it said `ISC`.
- **[`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md)** regenerated from the installed tree: every package, direct and transitive, is MIT, Apache-2.0, ISC, BSD-2-Clause, BSD-3-Clause or 0BSD.
- **Every tool, resource, the `/upload` route and every signed link are built for the request's account**, passed down explicitly from authentication ([`src/accounts/request-account.ts`](src/accounts/request-account.ts)); no handler reads the server's account for itself. The `register*Tools` and `register*Resources` functions take the account's configuration as a second argument, and `getCredential`, `getSharedKeyCredential`, `hasSharedKey`, `getBlobServiceBaseUrl`, `resolveSasExpiry` and `getSasProtocol` in [`config.ts`](src/config.ts) take it as an argument. The resource modules no longer build their SDK clients at import time; the server's own configuration is still checked at start-up, so a missing setting stops the server as before.
- **`createMcpServer` and the POST /mcp handler moved to [`src/mcp-server.ts`](src/mcp-server.ts), and the POST /upload route to [`src/upload-route.ts`](src/upload-route.ts)**, unchanged in behaviour, so the request path can be tested as it runs (`server.ts` starts listening when imported).

### Unchanged without a customer map

- With `KD_CUSTOMER_MAP_FILE` unset the server behaves as v1.5.1: one account, one key, a wrong key refused with HTTP 403, the same startup banner, and none of the new settings read.

### Fixed

- **Integration test on OpenTelemetry v3** -- [`telemetry-scrub-integration.test.ts`](tests/integration/telemetry-scrub-integration.test.ts) built `SimpleSpanProcessor` with an exporter argument and called `TracerProvider.register()`, neither of which exists in v3; the CI integration job had failed on `main` since v1.5.0. It now passes `{ exporter }` and sets the provider through `trace.setGlobalTracerProvider()`.

### Security

- **npm audit** -- `hono` (a dependency of the MCP SDK) updated to 4.13.28 for GHSA-fchq-xxfc-3c5m (low). `npm audit` reports 0 vulnerabilities after the dependency updates above.
- **API key examples** -- the deployment examples in the README, [`ENVIRONMENTS.md`](ENVIRONMENTS.md) and [`.azure.env.example`](.azure.env.example) now generate keys of 32 random bytes (256 bits). They made 24-byte keys, and the PowerShell example used `Get-Random`, which is not cryptographically secure; it now uses `System.Security.Cryptography.RandomNumberGenerator`. The settings reference recommends 32 random bytes for `MCP_API_KEY`, customers' keys and `OTEL_SCRUB_HMAC_KEY`, and keeping `TLS_MIN_VERSION=TLSv1.3`.
- **[`.env.example`](.env.example) corrected** -- it said an unset `MCP_API_KEY` turns authentication off (the server refuses every request with HTTP 503), and that PII scrubbing hashes names with SHA-256 (it removes paths, file names and query strings, and replaces resource names with an HMAC-SHA256 digest only when `OTEL_SCRUB_HMAC_KEY` is set, now listed there).

## [1.5.1] -- 2026-12-03

### Fixed

- **CI integration test failure** -- the telemetry scrubbing integration test ([`telemetry-scrub-integration.test.ts`](tests/integration/telemetry-scrub-integration.test.ts:24)) imported from `@opentelemetry/sdk-trace-node` and `@opentelemetry/sdk-trace-base`, which were merged into `@opentelemetry/sdk-trace` in OTel v3. `NodeTracerProvider` replaced with `TracerProvider`; all trace imports consolidated to `@opentelemetry/sdk-trace`. Added `@opentelemetry/instrumentation-undici` as a direct devDependency (previously only transitively available via `auto-instrumentations-node`).

### Added

- **Local Veracode security scanning** ([`scripts/veracode-scan.ps1`](scripts/veracode-scan.ps1)) -- PowerShell script to run the Veracode Pipeline Scanner locally. Downloads the scanner JAR on first run, packages `src/` + `dist/` into a ZIP, and reports SAST findings to `.veracode/results.json`. Reads `VERACODE_API_ID` and `VERACODE_API_KEY` from `.env`, environment variables, or `-ApiId`/`-ApiKey` parameters. Requires Java 8+. Run via `npm run veracode:scan`. Results stay local -- intentionally not published to GitHub artefacts on a public repository.
- **`veracode:scan` npm script** -- shortcut for local Veracode scanning.
- **Veracode credentials in `.env.example`** -- documented `VERACODE_API_ID` and `VERACODE_API_KEY` in the env reference file.

## [1.5.0] -- 2026-12-02

### Added

- **`contentDisposition` parameter on SAS URL tools** -- `blob-get-sas-url`, `blob-read` (when `returnUrl=true`), and `util-refresh-blob-sas` now accept an optional `contentDisposition` parameter (`"attachment"` or `"inline"`). When set to `"attachment"`, the generated SAS URL includes a `rscd` (response content-disposition) override header built to RFC 6266/8187 with proper UTF-8 `filename*` encoding for non-ASCII filenames. When set to `"inline"`, the browser displays the file directly. When omitted (default), behaviour is unchanged.
- **`content-disposition.ts` utility** (`src/utils/content-disposition.ts`) -- new helper module with `buildContentDisposition(blobName)` that extracts the filename from a virtual directory path, creates an ASCII-safe `filename` fallback and a percent-encoded `filename*=UTF-8''...` parameter per RFC 8187. Handles edge cases: nested paths, no extension, multiple dots, non-ASCII characters (CJK, accented), quotes, backslashes, trailing slashes, and empty strings.
- **26 new unit tests** -- 16 tests in `tests/utils/content-disposition.test.ts` for the helper module, 6 tests in `tests/tools/blob-tools.test.ts` (4 for `blob-get-sas-url`, 2 for `blob-read`), and 4 tests in `tests/tools/utility-tools.test.ts` for `util-refresh-blob-sas`. Total test count increases from 572 to **598** across 33 test files.

### Changed

- **OpenTelemetry v3 migration** -- all `@opentelemetry/*` packages upgraded from v2 to v3. The separate `@opentelemetry/api-logs` package was merged into `@opentelemetry/api` in v1.10.0; imports in [`otel-logger.ts`](src/utils/otel-logger.ts) and [`log-redaction.test.ts`](tests/utils/log-redaction.test.ts) updated accordingly. Package versions: `@opentelemetry/api` 1.10.0, `@opentelemetry/sdk-node` 0.302.0, `@opentelemetry/resources` 3.1.2, `@opentelemetry/sdk-metrics` 3.1.2, `@opentelemetry/sdk-logs` 3.1.2, `@opentelemetry/auto-instrumentations-node` 0.83.1, exporters 0.302.0, `@opentelemetry/semantic-conventions` 1.45.0.

### Security

- **npm audit** -- resolved all vulnerabilities. Zero `npm audit` findings. The previous moderate `@opentelemetry/instrumentation-http` vulnerability (GHSA-3v2p-hm54-8qcq) is fixed by the OTel v3 migration above.
- **Dependency updates** -- `@azure/identity`, `@modelcontextprotocol/sdk`, `express`, `express-rate-limit`, `supertest`, `vitest`, `@vitest/coverage-v8`, `glob`, and `minimatch` updated to latest stable versions.

## [1.4.2] -- 2026-11-12

### Security

- **Credential redaction in logs** (Veracode CWE-312, flaw 383) -- the structured logger (`src/utils/otel-logger.ts`) now passes every record through `src/utils/log-redaction.ts` before writing it to stdout or the OTel log exporter. Attributes named like credentials (password, secret, token, API key, authorization, cookie, SAS, account key, connection string, private key) are replaced with `[redacted]`, and `AccountKey=`, `SharedAccessSignature=`, `SharedAccessKey=`, SAS `sig=` values and bearer tokens are removed from messages and string attributes. Error messages from the Azure SDK, Node and busboy reach both sinks, and previously did so verbatim.
- **Startup banner reports state, not raw environment values** (Veracode CWE-312, flaws 377, 378, 379, 380) -- the banner no longer prints the TLS certificate and private key file locations, prints the trust-proxy value Express is using (or `invalid`) instead of the raw `TRUST_PROXY_HOPS` text, and lists disabled tools from the server's tool catalogue with a count of unknown entries instead of echoing `DISABLED_TOOLS`. The banner text is built by `src/utils/startup-banner.ts`.

- **Failed authentication is rate limited** (Veracode CWE-798 flaw 382 area) -- the `/mcp` and `/upload` limiters now run before API key authentication. Previously a request with a missing or wrong key was rejected before it was counted, so key guessing was never throttled, and with `MCP_API_KEY` unset every presented key opened its own budget. Requests with the configured key share the authenticated budget; all others are counted per client address (IPv6 grouped by /56). The limiter bucket no longer holds a digest of the API key (`src/utils/rate-limit-key.ts`).
- **API key comparison never throws** -- the key is compared as SHA-256 digests with `crypto.timingSafeEqual` (`src/utils/credentials.ts`), shared by authentication and rate limiting. A same-length key with multi-byte characters previously reached `timingSafeEqual` with unequal buffers and threw.
- **Startup banner contract** (Veracode CWE-312 flaw 384) -- the banner accepts only state words, allowlisted constants, safe integers and tool-catalogue names; `TLS_MIN_VERSION` is returned as the allowlisted constant; the unknown `DISABLED_TOOLS` warning reports a count instead of echoing the entries; an invalid `TLS_MIN_VERSION` error no longer echoes the value.
- **TLS logs without paths** (Veracode CWE-312 flaw 383) -- certificate reload and watcher records no longer include the certificate or key file locations.
- **Service URLs shown without secrets** -- the plain-HTTP warning for an `AZURE_*_SERVICE_URL` and the `store-info` tool's `endpoints.blobServiceUrl` show scheme, host, port and path only (`src/utils/safe-url.ts`), so a SAS token, credentials or fragment in a configured URL are not printed or returned to MCP clients. URLs without them are unchanged.
- **Recursive log redaction** -- the redaction boundary now handles nested objects, arrays, errors and stack traces, URL credentials and secret query parameters, cuts circular references, and withholds a record if redaction fails.

### Fixed

- **TLS test certificates on OpenSSL older than 3.4** -- the test helper built its expired and not-yet-valid certificates with `openssl x509 -not_before/-not_after`, which exists only from OpenSSL 3.4; on older versions it silently produced a currently valid certificate (the not-yet-valid test failed) or a zero-day one (the expired test passed by timing). It now uses `openssl ca -selfsign -startdate/-enddate` (OpenSSL 1.1.1 and all 3.x) with dates relative to the current time, CA:FALSE, serverAuth and a SAN, and checks the generated dates, failing loudly instead of returning the wrong certificate. Test-only; no runtime change.

### Changed

- **Auth debug log attribute** -- the `/mcp` auth middleware's DEBUG record replaces the `xApiKey` and `authorization` attributes (`present`/`missing`) with one attribute, `authHeaders`, listing which credential headers were present (`x-api-key`, `authorization`, both, or `none`). The old names now fall under credential redaction.

## [1.4.1] -- 2026-11-09

### Fixed

- **Undici/fetch span scrubbing** -- `blob-upload-from-url` calls `fetch(sourceUrl)` which is traced by the undici instrumentation. Previously, source URLs (including SAS tokens, file names, and query strings) leaked into telemetry because only the HTTP instrumentation hook was scrubbing spans. The undici instrumentation now has a `responseHook` that applies the same scrubbing: storage URLs keep scheme + host + resource name only; non-storage URLs are stripped to scheme + host only; query strings are always removed.
- **Custom storage host detection** -- Azurite behind a Docker service name (e.g. `http://azurite:10000/...`) and custom domains from `AZURE_*_SERVICE_URL` env vars are now recognised as storage endpoints for PII scrubbing. Previously only standard Azure hostnames and `localhost`/`127.x`/`[::1]` were treated as storage.
- **`TRUST_PROXY_HOPS` default corrected in README** -- the Configuration Reference table previously showed `1` as the default; corrected to `0` (TLS) / `1` (no TLS), matching the actual server.ts behaviour since v1.4.0.

### Added

- **`scrubOutboundUrl()` function** -- new exported function in `src/utils/pii-scrubber.ts` for scrubbing any outbound URL. Storage endpoints delegate to `scrubUrl()`; non-storage endpoints are stripped to scheme + host only.
- **`isStorageHost()` function** -- new exported function in `src/utils/pii-scrubber.ts` that checks whether a hostname is any known storage endpoint (Azure, Azurite, or custom from `AZURE_*_SERVICE_URL`).
- **`scrubSpanUrlAttributes()` in instrumentation.cjs** -- shared function for both HTTP and undici span scrubbing, replacing the inline HTTP-only implementation.
- **Telemetry scrubbing integration test** -- `tests/integration/telemetry-scrub-integration.test.ts` wires real undici instrumentation to in-memory span exporters, performs fetch operations against Azurite, and asserts no blob paths, filenames, or query strings appear in exported spans.
- **17 new unit tests** in `tests/utils/telemetry-scrub.test.ts` covering `scrubOutboundUrl`, `isStorageHost`, and Docker/custom host scrubbing.
- **Stronger `blob-delete-batch` 257 assertion** -- the existing test now asserts the error message references "256".
- **5 improved `TRUST_PROXY_HOPS` tests** -- rewritten to mirror the exact server.ts expression including `TRUST_PROXY_HOPS=0` edge case.

### Changed

- **Documentation** -- `TLS_CERT_FILE`, `TLS_KEY_FILE`, `TLS_MIN_VERSION` added to README Configuration Reference and ENVIRONMENTS.md. `OTEL_SCRUB_PII` and `OTEL_SCRUB_HMAC_KEY` added to README Observability table. Health check under TLS guidance added to Quick Start section.

## [1.4.0] -- 2026-11-09

### Added

- **`blob-delete-batch` tool** -- delete up to 256 blobs in a single request using the Azure Blob Batch API. Each blob receives an individual status (`deleted`, `not_found`, or `failed`) so callers can handle partial failures. Blobs that do not exist are reported as `not_found` (safe for retries). Per-blob transient errors (e.g. 429, 503) are surfaced individually in the results array rather than thrown.
- **Unit tests** -- 5 new tests in `tests/tools/blob-tools.test.ts` covering result shape, per-blob failures, >256 rejection, empty list rejection, and KNOWN_TOOLS membership.
- **Integration tests** -- 3 new tests in `tests/integration/blob-integration.test.ts` covering batch delete of multiple blobs, missing-blob handling, and single-blob edge case.
- `blob-delete-batch` added to `KNOWN_TOOLS` set in `src/utils/metrics.ts` (43 total) and `KNOWN_TOOL_NAMES` in `src/server.ts`.

### Changed

- Total tool count increases from 42 to **43** (new: `blob-delete-batch`).
- Blob tool count increases from 13 to **14**.
- README, repo guide, architecture diagram, and test coverage descriptions updated to reflect new counts.

## [1.3.0] -- 2026-11-06

### Breaking

- **Stateless Streamable HTTP transport** -- sessions removed entirely. Every request creates a fresh `McpServer` + `StreamableHTTPServerTransport` with no session state surviving across requests or replicas. This eliminates "session not found" 404 errors when Azure Container Apps scales to multiple replicas. Clients that relied on `Mcp-Session-Id` for server-side state must switch to self-contained requests. Stale session headers are ignored gracefully (logged + counted, but no 404).
- **GET /mcp** now returns 405 (SSE streams are not supported in stateless mode).
- **DELETE /mcp** now returns 405 (no sessions to terminate).

### Changed

- **Auth middleware logging** -- replaced raw `console.log` in `src/middleware/api-key.ts` with OTel `debug()` / `warn()` / `error()` loggers. Request logs now emit structured attributes (`component: "auth"`, `xApiKey: "present"/"missing"`) via `src/utils/otel-logger.js`. No API key values or tokens appear in any log output.

### Added

- **OTel metrics** (`src/utils/metrics.ts`) -- four new counters:
  - `mcp.requests.total` -- request count by JSON-RPC method and tool name
  - `mcp.requests.errors` -- error count by method
  - `mcp.stale_sessions.received` -- requests carrying a stale `Mcp-Session-Id` header
  - `mcp.server.starts` -- server process start events
- **Tool-name sanitisation** -- `sanitiseToolName()` validates tool names against the `KNOWN_TOOLS` set before recording as metric labels; unknown values are replaced with `"unknown"` to prevent high-cardinality label explosions.
- **Replica name resource attribute** -- `CONTAINER_APP_REPLICA_NAME` (or `"local"`) is set as the `container_app.replica.name` OTel resource attribute in `src/instrumentation.cjs`, enabling per-replica dashboards.
- **Stale session logging** -- when a client sends an `Mcp-Session-Id` header in stateless mode, the first 8 characters of the session ID and the replica name are logged at `warn` level.
- **Tests** -- `tests/stateless-transport.test.ts` (12 tests), `tests/middleware/api-key.test.ts` (12 tests), `tests/utils/metrics.test.ts` (20 tests) covering stateless transport, auth logging, and metrics utilities.

## [1.2.4] -- 2026-10-27

### Security
- **npm audit** -- resolved all 5 vulnerabilities (body-parser high, fast-uri moderate x4, zod high, @azure/msal-node high x2) via `npm audit fix` and `overrides` in `package.json` forcing `@azure/msal-node>=7.1.1`
- **Encryption at rest** -- added explicit SSE (Storage Service Encryption) block to storage account in `infra/main.bicep` covering blob, file, queue, and table services with Microsoft-managed keys
- **BYOSA HTTPS validation** -- `src/config.ts` now logs a `[SECURITY WARNING]` when custom service URLs use plain HTTP (excludes localhost for Azurite compatibility)

### Changed
- **OTel Collector architecture** -- moved from sidecar container to a separate Container App with internal-only ingress and Container Apps-managed TLS (`allowInsecure: false`). The MCP server now sends telemetry to the collector's HTTPS FQDN instead of `http://localhost:4318`, achieving end-to-end encryption in transit as mandated by security policy.

### Added
- **PII scrubbing for OTel telemetry** -- new 3-layer defence-in-depth to prevent sensitive file names leaking into traces:
  1. **Application layer** (`src/utils/pii-scrubber.ts`) -- SHA-256 hashed segments for blob names, container names, and URLs; preserves directory structure and file extensions; controlled by `OTEL_SCRUB_PII` env var (default: `true`)
  2. **HTTP instrumentation hook** (`src/instrumentation.cjs`) -- `applyCustomAttributesOnSpan` scrubs `url.full`, `http.url`, and `http.target` span attributes on outbound HTTP spans
  3. **OTel Collector processor** (`otel/otel-collector-config.azure.yaml`) -- `transform/scrub_pii` processor with OTTL statements for defence-in-depth scrubbing of trace and log pipelines
- **`OTEL_SCRUB_PII` env var** -- configurable via `.env`, Bicep (`infra/main.bicep`), parameters (`infra/main.parameters.json`), and deploy script (`deploy_to_azure.ps1`); defaults to `true`
- **Unit tests** (`tests/utils/pii-scrubber.test.ts`) -- 30 tests covering `hashSegment`, `scrubBlobName`, `scrubContainerName`, `scrubUrl`, `isPiiScrubEnabled`, and conditional scrubbing functions

### Changed
- `src/utils/errors.ts` -- span attribute enrichment now uses `maybeScrubBlobName()` and `maybeScrubContainerName()` for `blob.name` and `blob.container_name` attributes

## [1.2.3] -- 2026-10-22

### Changed
- **Node.js runtime** -- migrated from Node.js 20 to Node.js 26.12.1
  - `engines` field in `package.json` updated to `>=26.0.0`
  - Dockerfile base images updated from `node:20-alpine` to `node:26-alpine`
  - CI matrix updated from `[20, 22]` to `[26]`
  - README prerequisites updated to require Node.js 26+
- **Vitest** upgraded from 4.1.11 to 5.0.5 (resolves 3 moderate security advisories: GHSA-qxg6-89mg-rqv8, GHSA-xp26-3454-mjgp)
- **ip-address** transitive dependency updated to resolve ReDoS advisory (GHSA-rxp7-6hxx-x8q5)
- Zero npm audit vulnerabilities

### Breaking Changes

- **Node.js 20/22 no longer supported** -- the minimum required version is now Node.js 26.0.0.
  Update your local development environment and CI/CD runners before upgrading.

## [1.2.2] -- 2026-10-15

### Fixed
- Hardcoded version string (1.2.0) in MCP server constructor and startup banner now reads dynamically from package.json
- Console log output now respects `OTEL_LOG_MIN_SEVERITY` threshold -- debug lines no longer emitted in production
- Default telemetry level changed from `detailed` to `basic` to match documented behaviour (10% trace sampling, WARN+ logs, 60s metrics interval)

## [1.2.1] -- 2026-10-11

### Fixed

- **Deploy script** (`deploy_to_azure.ps1`)
  - PowerShell 5.1 `ConvertFrom-Json` array enumeration bug -- wrap pipeline output
    with `@()` to guarantee array semantics regardless of PS version
  - ACR login-server detection false-positive -- use exact-match parsing instead of
    substring match that could collide with similarly-named registries
  - ACR build ordering -- defer OTel Collector image build until after the main
    application image, preventing race conditions during first-time deployments

- **Bicep template** (`infra/main.bicep`)
  - Chicken-and-egg OTel sidecar -- make the OTel Collector sidecar container
    conditional so the Container App can deploy successfully before the collector
    image exists in ACR

- **Streaming upload false abort** (`src/server.ts`)
  - Streaming uploads falsely aborted when the request body completes before the
    Azure upload finishes. Changed guard from `req.close` to `req.complete` so
    the PassThrough stream stays open until Azure confirms the upload.

- **Server crash on client disconnect** (`src/server.ts`)
  - Client disconnect during upload crashes the server process. Added missing
    `error` listener on the PassThrough stream to catch and handle pipe errors
    gracefully instead of propagating an uncaught exception.
  - Deep fix: added `.catch()` on the `uploadPromise` so rejected Azure SDK
    promises cannot surface as unhandled rejections. Added process-level
    `uncaughtException` and `unhandledRejection` safety nets that log and
    exit cleanly instead of crashing silently.

- **File-before-fields hang** (`src/server.ts`)
  - File part sent before form fields (container, blobName) hangs the request
    indefinitely because the upload starts without a valid blob client. Now
    returns HTTP 400 with `code: "invalid_field_order"` immediately.

- **DISABLED_TOOLS false warnings** (`src/utils/disabled-tools.ts`, `src/tools/utility-tools.ts`)
  - `DISABLED_TOOLS` validation warns on every valid tool name because SDK
    introspection returned an empty tool set at startup. Replaced SDK
    introspection with a static tool name registry for reliable validation.

- **DISABLED_TOOLS pipeline fix** (`deploy_to_azure.ps1`)
  - `DISABLED_TOOLS` env var was not included in the `$syncKeys` array, so
    changes to the disabled-tools list were silently dropped during
    re-deployment. Added `DISABLED_TOOLS` to `$syncKeys` to ensure it is
    synced to the Container App environment.

- **Monitoring connection string leak** (`scripts/setup-monitoring.ps1`, `infra/main.bicep`)
  - `setup-monitoring.ps1` printed the full Application Insights connection
    string (which contains an ingestion key) to the console. Now redacted
    with a message directing users to the Azure Portal or Key Vault.
  - Removed the `appInsightsConnectionString` Bicep deployment output from
    `infra/main.bicep`. The connection string is passed to the Container App
    as a secret env var only.

- **Workbook name and GUID alignment** (`otel/workbook.bicep`, `infra/main.bicep`)
  - The workbook display name and deterministic GUID seed differed between
    `otel/workbook.bicep` (script path) and `infra/main.bicep` (azd path),
    causing duplicate workbook resources on re-deployment. Both now use the
    same display name (`MCP Azure Storage Monitoring`) and GUID seed
    (`resourceGroup().id, 'mcp-storage-monitoring'`).

- **OTel requirement warning** (`scripts/setup-monitoring.ps1`)
  - Added a post-deploy warning that the workbook requires OTel to be enabled
    (`-EnableOTel` flag on `deploy_to_azure.ps1`) for telemetry data to appear.

### Changed

- **Upload field ordering documentation** (`src/tools/utility-tools.ts`)
  - `util-get-upload-url` tool response now documents the required field
    ordering: `containerName` and `blobName` must appear before the `file`
    part in the multipart form. Includes `fieldOrder` warning and updated
    field descriptions.

- **Monitoring documentation** (`ENVIRONMENTS.md`)
  - Added "Monitoring and Telemetry" section covering OTel enablement,
    connection string security, and the requirement for the OTel Collector
    sidecar to populate workbook dashboards.

## [1.2.0] -- 2026-10-09

### Added

- **OpenTelemetry monitoring** -- Opt-in observability via OTel Collector sidecar
  - Traces, metrics, and logs exported to Azure Monitor / Application Insights
  - Activation guard: zero overhead when `OTEL_EXPORTER_OTLP_ENDPOINT` is not set
  - Telemetry level control (`OTEL_TELEMETRY_LEVEL`): `off`, `basic` (default), `detailed`, `full`
  - Fine-grained cost controls: trace sampling ratio, metrics interval, log severity threshold
  - Session ID (`mcp-session-id` header) propagated to server spans for dashboard slicing
  - Tool span enrichment: `mcp.tool.name`, `peer.service`, blob operation attributes
  - Structured OTel logger with trace-to-log correlation

- **OTel Collector configuration** (`otel/`)
  - Azure Monitor-only config (`otel-collector-config.azure.yaml`)
  - Custom collector Dockerfile for ACA sidecar deployment
  - Addresses 20 traps from the observability-test spike project

- **Azure infrastructure** (`infra/main.bicep`)
  - Application Insights resource (conditional on `enableOtel`)
  - OTel Collector sidecar container in Container App
  - Configurable log retention (`logRetentionDays`, 30-730 days)
  - Azure Workbook with 4 tabs: Overview, Tools, Data Volume, Logs
  - Alert rules: high error rate and latency degradation (warning-only)

- **Deploy script** (`deploy_to_azure.ps1`)
  - `-EnableOTel` switch: provisions App Insights + builds/pushes collector image
  - `-LogRetentionDays` parameter (default 30)

- **Monitoring setup script** (`scripts/setup-monitoring.ps1`)
  - Standalone provisioning of App Insights and Log Analytics workspace
  - KQL verification queries for all five App Insights tables
  - `-VerifyOnly` mode for post-deployment validation

### Breaking Changes

None -- all changes are additive. OTel is disabled by default.

### Migration Notes

- **New environment variables** (all optional):

  | Variable | Default | Description |
  |----------|---------|-------------|
  | `OTEL_EXPORTER_OTLP_ENDPOINT` | _(unset)_ | Activates OTel when set |
  | `OTEL_TELEMETRY_LEVEL` | `basic` | Controls data volume: off/basic/detailed/full |
  | `OTEL_SERVICE_NAME` | `mcp-azure-storage` | Service name in traces |
  | `OTEL_TRACES_SAMPLER_ARG` | `0.1` | Trace sampling ratio (0.0-1.0) |
  | `OTEL_METRICS_EXPORT_INTERVAL_MS` | `60000` | Metric export interval |
  | `OTEL_LOG_MIN_SEVERITY` | `WARN` | Minimum log severity for export |

- **New deploy script parameters**:
  - `-EnableOTel` -- Provisions OTel infrastructure
  - `-LogRetentionDays` -- Data retention period (30-730 days)

- Test count increases from 285 to **312** (27 new OTel-related tests).

## [1.1.0] — 2026-10-07

### Added

- **Item 1 — Structured error model** (`34e4072`)
  - All tools return machine-parseable JSON errors with `isError: true`, a fixed
    `code` set (`not_found`, `already_exists`, `lease_lost`, `immutable`,
    `archived`, `too_large`, `rate_limited`, `invalid`, `forbidden`, `backend`),
    HTTP status, Azure error code, retryable flag, and extra context fields.
  - Automatic sanitisation of SAS signatures and sensitive query parameters from
    error messages before they reach the client.

- **Item 2 — Rate limiting per endpoint** (`7dd5441`)
  - Separate rate-limit budgets for `/mcp` (JSON-RPC) and `/upload` (multipart):
    `RATE_LIMIT_MCP_MAX` (default 3000) and `RATE_LIMIT_UPLOAD_MAX` (default 600).
  - API-key-aware identity: requests with a valid `X-API-Key` are keyed by
    SHA-256(key) instead of IP, so authenticated clients get their own budget.
  - `TRUST_PROXY_HOPS` (default 1) for correct `X-Forwarded-For` resolution
    behind Azure Container Apps or CDN layers.
  - `RATE_LIMIT_WINDOW_SECONDS` replaces the legacy `RATE_LIMIT_WINDOW_MINUTES`;
    legacy vars still work as fallback.

- **Item 3 — Streaming uploads via busboy** (`e44c5cd`)
  - `POST /upload` streams multipart files directly to Azure Blob Storage
    through busboy + `BlockBlobClient.uploadStream` — no temp files, no
    full-file buffering.
  - `MAX_UPLOAD_BYTES` (default 5 GiB) hard byte limit; oversized files
    rejected with HTTP 413 and structured `code: "too_large"` body.
  - `MAX_JSON_BODY_BYTES` (default 50 MiB) for `/mcp` JSON payloads; oversized
    bodies rejected with HTTP 413 and a suggestion to use multipart upload.
  - Abort-safe: client disconnect or stream error destroys the PassThrough
    before `commitBlockList`, so no partial blobs are visible.

- **Item 4 — Queue work-queue lease renewal** (`55c8983`)
  - `queue-update-message` tool: update a JSON message body with additive
    fields (`state`, `progress`, `attempt`, `owner`, `details`) and optionally
    renew the visibility timeout (lease).
  - `queue-renew-lease` tool: renew a message's visibility timeout without
    changing the body. Requires `messageText` from the receive response.
  - `MAX_QUEUE_VISIBILITY_SECONDS` (default 3600) server-side cap on lease
    duration to prevent accidentally locking messages for days.

- **Item 5 — DISABLED_TOOLS gating**
  - `DISABLED_TOOLS` env var: comma-separated, case-insensitive list of tool
    names to disable at runtime.
  - Disabled tools are silently omitted from `tools/list` responses.
  - Invoking a disabled tool via `tools/call` returns a structured `"forbidden"`
    error with `data.reason: "disabled_tool"` and HTTP 403.
  - Unknown names in `DISABLED_TOOLS` log a startup warning but do not prevent
    the server from starting.

- **Item 6 — Lifecycle-supporting blob tools** (`7489ca4`)
  - `blob-head` tool: get blob properties (metadata, content type, size, tier,
    immutability, legal hold) without downloading content. Supports
    version-specific lookups via `versionId`.
  - `blob-set-tier` tool: change a blob's access tier (Hot, Cool, Archive) with
    optional `rehydratePriority` (High/Standard) and `versionId`.
  - `blob-list` enhancements: `prefix` filtering, `includeVersions` for version
    entries with `versionId`/`isCurrentVersion`, `pageSize` control.
  - `blob-read` enhancements: `versionId` for version-specific reads, `maxBytes`
    for partial reads with `truncated: true` indicator.
  - `blob-delete` enhancements: `versionId` for version-specific deletion;
    structured `immutable` error with `immutableUntil` for policy-protected blobs.

- **Item 7 — SAS improvements**
  - `expiryMinutes` parameter on SAS tools with `SAS_MAX_EXPIRY_MINUTES` ceiling
    (default 1440). Exceeding the ceiling returns a structured `"invalid"` error.
  - `SAS_PROTOCOL` env var: `"https"` (default) or `"https,http"` (required for
    Azurite). Controls the `spr` field in generated SAS tokens.
  - Permission validation via Azure SDK `BlobSASPermissions.parse()` /
    `ContainerSASPermissions.parse()` — invalid characters produce structured
    `"invalid"` errors with `field: "permissions"`.
  - `getBlobServiceBaseUrl()` helper: honours `AZURE_BLOB_SERVICE_URL` override
    for Azurite, otherwise constructs `https://<account>.blob.core.windows.net`.

- **Item 8 — `store-info` tool** (`7c5e7c9`)
  - Read-only snapshot of server runtime configuration: limits (`maxUploadBytes`,
    `maxJsonBodyBytes`, `sasMaxExpiryMinutes`), SAS protocol, disabled tools,
    auth mode, account name, blob service endpoint, and capabilities.
  - No secrets, keys, or connection strings are included in the output.
  - Accepts the standard `format` parameter (`json`, `html`, `md`).

### Breaking Changes

None — all changes are additive. Existing tool inputs and outputs are unchanged.

### Migration Notes

- **New environment variables** (all optional, with sensible defaults):

  | Variable | Default | Description |
  |----------|---------|-------------|
  | `MAX_UPLOAD_BYTES` | `5368709120` (5 GiB) | Hard byte limit for streaming multipart uploads |
  | `MAX_JSON_BODY_BYTES` | `52428800` (50 MiB) | Hard byte limit for JSON request bodies |
  | `MAX_QUEUE_VISIBILITY_SECONDS` | `3600` (1 hour) | Maximum visibility timeout for queue lease operations |
  | `DISABLED_TOOLS` | _(empty)_ | Comma-separated tool names to disable at runtime |
  | `SAS_MAX_EXPIRY_MINUTES` | `1440` (24 hours) | Ceiling for SAS token lifetime |
  | `SAS_PROTOCOL` | `https` | SAS protocol: `"https"` or `"https,http"` (for Azurite) |
  | `RATE_LIMIT_WINDOW_SECONDS` | `900` | Rate limit window in seconds |
  | `RATE_LIMIT_MCP_MAX` | `3000` | Max requests per window for `/mcp` |
  | `RATE_LIMIT_UPLOAD_MAX` | `600` | Max requests per window for `/upload` |
  | `TRUST_PROXY_HOPS` | `1` | Number of trusted reverse proxy hops |

- The total tool count increases from 39 to **42** (new: `blob-head`,
  `blob-set-tier`, `queue-update-message`, `queue-renew-lease`, `store-info`;
  existing utility tools now counted correctly at 8).
- No existing API calls need to change; new parameters are optional with
  backward-compatible defaults.

## [1.0.2] — 2026-06-01

- Dependency updates and container registry push scripts.

## [1.0.1] — 2026-05-15

- Bug fixes and stabilisation.

## [1.0.0] — 2026-04-01

- Initial release: 39 MCP tools, 12 resources, Blob/Queue/Table/File Share
  support, API key auth, Docker + Azure Container Apps deployment.
