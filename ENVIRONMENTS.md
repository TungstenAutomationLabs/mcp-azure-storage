# Multi-Environment Deployment Guide

This project uses the [Azure Developer CLI (`azd`)](https://learn.microsoft.com/en-us/azure/developer/azure-developer-cli/) which has **built-in multi-environment support**. Each environment is a named configuration stored in `.azure/<env-name>/.env` — containing the subscription, region, API keys, and all Bicep parameters for that deployment. You can create as many environments as you need (dev, test, staging, prod) and switch between them with a single command.

---

## Table of Contents

- [How azd Environments Work](#how-azd-environments-work)
- [Single .env File Deployment](#single-env-file-deployment)
- [Quick Start: Create Dev and Test Environments](#quick-start-create-dev-and-test-environments)
- [Switching Between Environments](#switching-between-environments)
- [Deploy to a Specific Environment](#deploy-to-a-specific-environment)
- [Using Different Azure Subscriptions](#using-different-azure-subscriptions)
- [Bring Your Own Storage Account (BYOSA) per Environment](#bring-your-own-storage-account-byosa-per-environment)
- [Serving Several Customers from One Environment](#serving-several-customers-from-one-environment)
- [Environment Variable Reference](#environment-variable-reference)
- [Convenience Scripts](#convenience-scripts)
- [Viewing and Comparing Environments](#viewing-and-comparing-environments)
- [Tearing Down an Environment](#tearing-down-an-environment)
- [CI/CD with Multiple Environments](#cicd-with-multiple-environments)
- [Directory Structure](#directory-structure)
- [Monitoring and Telemetry](#monitoring-and-telemetry)
- [Troubleshooting](#troubleshooting)

---

## How azd Environments Work

Each `azd` environment is a named directory under `.azure/` containing an `.env` file:

```
.azure/
├── mcp-storage-dev/
│   └── .env          ← dev subscription, region, secrets
├── mcp-storage-test/
│   └── .env          ← test subscription, region, secrets
└── config.json       ← tracks which environment is currently active
```

The active environment determines which `.env` file is read when you run `azd provision`, `azd deploy`, or `azd up`. All `azd env set` commands write to the **currently selected** environment.

> **Key principle:** The same Bicep infrastructure code ([`infra/main.bicep`](infra/main.bicep)) and application code are deployed to every environment — only the **parameters** (subscription, region, secrets, storage account) differ.

---

## Single .env File Deployment

Instead of running multiple `azd env set` commands, you can put **all** Azure deployment configuration in the project-root `.env` file. The [`deploy_to_azure.ps1`](deploy_to_azure.ps1) script reads these variables and syncs them to `azd` automatically before provisioning.

Add the following to your `.env` (all are optional — omit any you have already configured via `azd env set`):

```ini
# Azure Deployment
AZURE_ENV_NAME=mcp-storage-dev
AZURE_SUBSCRIPTION_ID=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee
AZURE_LOCATION=uksouth
AZURE_RESOURCE_GROUP=my-custom-rg     # optional override; default is rg-<AZURE_ENV_NAME>
```

**How it works:**

| `.env` variable | What the script does |
|---|---|
| `AZURE_ENV_NAME` | Creates the azd environment if it does not exist, or selects it if it does. If omitted, the currently active azd environment is used. |
| `AZURE_SUBSCRIPTION_ID` | Synced via `azd env set AZURE_SUBSCRIPTION_ID <value>` |
| `AZURE_LOCATION` | Synced via `azd env set AZURE_LOCATION <value>` |
| `AZURE_RESOURCE_GROUP` | Synced via `azd env set AZURE_RESOURCE_GROUP <value>`. Overrides the default `rg-<env-name>` naming. |

Variables that are empty or absent in `.env` are left untouched in azd, so existing configuration is never overwritten unintentionally. This means the script is fully backwards-compatible — if none of these variables appear in `.env`, it behaves exactly as before.

> **Tip:** See [`.env.example`](.env.example) for the full list of available variables.

---

## Quick Start: Create Dev and Test Environments

### Step 1 — Login to Azure

```bash
az login
azd auth login
```

### Step 2 — Create the `dev` environment

```bash
# Create and select the dev environment
azd env new mcp-storage-dev

# Configure subscription and region
azd env set AZURE_SUBSCRIPTION_ID "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
azd env set AZURE_LOCATION "uksouth"

# Set required secrets: a random key of 32 bytes (256 bits)
azd env set MCP_API_KEY "$(openssl rand -base64 32)"
```

### Step 3 — Create the `test` environment

```bash
# Create and select the test environment (switches active environment)
azd env new mcp-storage-test

# Use a DIFFERENT subscription and/or region
azd env set AZURE_SUBSCRIPTION_ID "ffffffff-1111-2222-3333-444444444444"
azd env set AZURE_LOCATION "northeurope"

# Set different secrets for test: another random key of 32 bytes
azd env set MCP_API_KEY "$(openssl rand -base64 32)"
```

### Step 4 — Deploy to dev

```bash
azd env select mcp-storage-dev
azd up
```
Or
```bash
azd up --environment mcp-storage-dev
```

### Step 5 — Deploy to test

```bash
azd env select mcp-storage-test
azd up
```
Or
```bash
azd up --environment mcp-storage-test
```

That's it — two fully independent deployments, each in its own subscription and resource group, managed by the same codebase.

---

## Switching Between Environments

```bash
# See which environment is currently active
azd env list

# Switch to the dev environment
azd env select mcp-storage-dev

# Switch to the test environment
azd env select mcp-storage-test
```

After `azd env select`, all subsequent `azd` commands (provision, deploy, up, down, env set, env get-values) operate on the selected environment.

---

## Deploy to a Specific Environment

### Option A — Select then deploy (recommended)

```bash
azd env select mcp-storage-dev
azd up
```

### Option B — One-liner with `--environment` flag

Every `azd` command accepts `--environment` (or `-e`) to target a specific environment without changing the default selection:

```bash
# Deploy to dev without switching the active environment
azd up --environment mcp-storage-dev

# Deploy to test without switching the active environment
azd up --environment mcp-storage-test
```

### Option C — Deploy only (skip provision)

If infrastructure hasn't changed, skip provisioning and just redeploy the application:

```bash
azd deploy --environment mcp-storage-dev
```

---

## Using Different Azure Subscriptions

Each environment can target a **completely different** Azure subscription. This is the standard way to isolate dev from test:

```bash
# Dev environment → Dev subscription
azd env select mcp-storage-dev
azd env set AZURE_SUBSCRIPTION_ID "dev-subscription-id-here"

# Test environment → Test subscription
azd env select mcp-storage-test
azd env set AZURE_SUBSCRIPTION_ID "test-subscription-id-here"
```

> **Tip:** List your available subscriptions with:
> ```bash
> az account list --query "[].{name:name, id:id, isDefault:isDefault}" -o table
> ```

If the subscriptions belong to different tenants, you may also need to log in to each tenant:

```bash
az login --tenant <tenant-id>
azd auth login --tenant-id <tenant-id>
```

---

## Bring Your Own Storage Account (BYOSA) per Environment

You can connect each environment to a different existing storage account — useful when dev and test data live in separate accounts:

```bash
# Dev → uses a dev storage account
azd env select mcp-storage-dev
azd env set AZURE_STORAGE_ACCOUNT_NAME "devstorageaccount"
azd env set AZURE_STORAGE_ACCOUNT_KEY "$(az storage account keys list --account-name devstorageaccount --query '[0].value' -o tsv)"

# Test → uses a test storage account
azd env select mcp-storage-test
azd env set AZURE_STORAGE_ACCOUNT_NAME "teststorageaccount"
azd env set AZURE_STORAGE_ACCOUNT_KEY "$(az storage account keys list --account-name teststorageaccount --query '[0].value' -o tsv)"
```

Leave both `AZURE_STORAGE_ACCOUNT_NAME` and `AZURE_STORAGE_ACCOUNT_KEY` **unset** if you want Bicep to provision a new storage account automatically for that environment.

---

## Serving Several Customers from One Environment

One deployment can serve many customers, each from its own storage account, instead of one deployment per customer: give it a customer map and each customer's own key opens that customer's account alone (the README's [Serving several customers](README.md#serving-several-customers-customer-map) section has the details). Adding, freezing or removing a customer is a change to the map, with no deploy. The map is a mounted file (`CUSTOMER_MAP_FILE`), or it is read from the server's own storage account (`CUSTOMER_MAP_SOURCE=set-storage`), signed, and taken with no restart.

The bundled `infra/main.bicep` does not set this up: it deploys a server for one account. A deployment that serves several customers provides, in its own infrastructure:

1. **The map**, either:
   - **a map file**, mounted into the container (for example from a secret volume), with `CUSTOMER_MAP_FILE` set to its path. The server reloads it when it changes. To require its signature too, mount `map.json.jws` beside it and set `CUSTOMER_MAP_PUBLIC_KEYS` and `CUSTOMER_MAP_CELL_ID`; or
   - **the set's storage**: `CUSTOMER_MAP_SOURCE=set-storage`, `CUSTOMER_MAP_PUBLIC_KEYS` (the host application's ML-DSA-87 public keys, a JWKS) and `CUSTOMER_MAP_CELL_ID` (the set's id). The host application writes `map.json` and `map.json.jws` into the container `kd-customer-map` of the server's own storage account, and keeps the highest serial it has taken in `kd-customer-map-seen/<cell id>.json`. The server reads both with its own account's key (or managed identity); it needs no new grant. Anyone with write access to the account, and every holder of `MCP_API_KEY`, can write `kd-customer-map` and `kd-customer-map-seen`: the signature stops them changing what the map says, and `CUSTOMER_MAP_MAX_AGE_DAYS` bounds how old a replayed signed map can be.
2. **The server's managed identity** with read (`get`) on exactly two secrets in each customer's own Key Vault (frozen customers included: a frozen customer's key is still read, to compare it with the others): the customer's key to the server (the name the map gives in `secrets.storageServerKey`) and its storage account key (`storage-account-key`, or `CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET`). Set `AZURE_CLIENT_ID` to the identity's client id when it is user-assigned.
3. **Each customer's storage account**, named by the rule the map's ids follow: `CUSTOMER_STORAGE_PREFIX` (default `kdc`), then the end of the customer's id.
4. **The server's own account and key** (`AZURE_STORAGE_ACCOUNT_NAME`, `AZURE_STORAGE_ACCOUNT_KEY`, `MCP_API_KEY`) as for any deployment, for the host application's own data such as a shared work queue and, with the set-storage source, the map.

**Upgrading from v1.6.0.** Nothing needs to change: a deployment that sets `KD_CUSTOMER_MAP_FILE`, `KD_CUSTOMER_STORAGE_PREFIX` and `AZURE_CLIENT_ID` keeps working, with one warning at start-up for each `KD_` name. Rename those settings (drop the `KD_` prefix) when the deployment's templates next change. To move a set from the map file to the set's storage, write the signed map into `kd-customer-map` first, then set the three set-storage settings above (and remove the map file's mount): until a good map is read, the server serves its own account and no customer.

Different environments (dev, test, prod) each have their own map, vaults and accounts; nothing is shared between them.

---

## Environment Variable Reference

Each environment's `.azure/<env-name>/.env` file can contain:

| Variable | Required | Set by | Description |
|----------|----------|--------|-------------|
| `AZURE_ENV_NAME` | Yes | `azd env new` | Environment name (used as prefix for all resource names) |
| `AZURE_SUBSCRIPTION_ID` | Yes | `azd init` or `azd env set` | Target Azure subscription |
| `AZURE_LOCATION` | Yes | `azd init` or `azd env set` | Azure region (e.g. `uksouth`, `northeurope`) |
| `MCP_API_KEY` | **Yes** | `azd env set` | API key for client authentication. Generate 32 random bytes (256 bits); see the README's "Post-quantum review". |
| `AZURE_STORAGE_ACCOUNT_NAME` | No | `azd env set` | Existing storage account name (BYOSA) |
| `AZURE_STORAGE_ACCOUNT_KEY` | No | `azd env set` | Existing storage account key (BYOSA). Not needed with `AZURE_USE_MANAGED_IDENTITY=true`, except to sign links. |
| `AZURE_USE_MANAGED_IDENTITY` | No | Container settings | `true`: every storage client signs in with the server's managed identity and no account key is needed to serve a request (v1.8.0), nor to sign links (v1.9.0). The identity needs a data role on the account for each service used; see the README's "Signing in with a managed identity". |
| `CORS_ENABLED` | No | `azd env set` | Enable CORS (`true`/`false`, default: `true`) |
| `TLS_CERT_FILE` | No | `azd env set` | Path to PEM TLS certificate. Enables HTTPS when set with `TLS_KEY_FILE`. |
| `TLS_KEY_FILE` | No | `azd env set` | Path to PEM TLS private key. Must be set with `TLS_CERT_FILE`. |
| `TLS_MIN_VERSION` | No | `azd env set` | Minimum TLS version: `TLSv1.2` or `TLSv1.3` (default). Keep `TLSv1.3`: TLS 1.2 cannot carry hybrid post-quantum key exchange. |
| `TRUST_PROXY_HOPS` | No | `azd env set` | Trusted proxy hops. Default: `0` with TLS, `1` without. Set `2` for CDN + Container Apps. |
| `OTEL_SCRUB_HMAC_KEY` | No | `azd env set` | HMAC key for resource name correlation in telemetry (replaces names with deterministic hashes). Use a key of 32 random bytes. |
| `CUSTOMER_MAP_SOURCE` | No | Container settings | Where the map is read from: `file` (default) or `set-storage` (the server's own storage account, signed). Old name `KD_CUSTOMER_MAP_SOURCE`. |
| `CUSTOMER_MAP_FILE` | No | Container settings | The customer map file; set it to serve several customers, each from its own account. Unset (default, with the file source): the server serves its own account alone. Old name `KD_CUSTOMER_MAP_FILE`. |
| `CUSTOMER_MAP_PUBLIC_KEYS` | With `set-storage` | Container settings | The ML-DSA-87 public keys (a JWKS) a map's signature is checked with. With a map file, setting it requires `<file>.jws`. Old name `KD_CUSTOMER_MAP_PUBLIC_KEYS`. |
| `CUSTOMER_MAP_CELL_ID` | With `set-storage` or public keys | Container settings | The set's id a signed map must name. Old name `KD_CELL_ID`. |
| `CUSTOMER_MAP_REREAD_SECONDS` | No | Container settings | How often the map is read again from the set's storage (default `60`). Old name `KD_CUSTOMER_MAP_REREAD_SECONDS`. |
| `CUSTOMER_MAP_READ_TIMEOUT_MS` | No | Container settings | The longest one read from the set's storage may take (default `10000`). |
| `CUSTOMER_MAP_MAX_AGE_DAYS` | No | Container settings | The oldest a map's signature may be, in days (default `0`, off). Old name `KD_CUSTOMER_MAP_MAX_AGE_DAYS`. |
| `CUSTOMER_MAP_ALLOW_UNSIGNED` | No | Container settings | `true` lets the set-storage source take an unsigned map, for local development (default `false`; refused when `NODE_ENV=production`). |
| `CUSTOMER_STORAGE_PREFIX` | No | Container settings | Prefix of each customer's storage account name (default `kdc`). Old name `KD_CUSTOMER_STORAGE_PREFIX`. |
| `CUSTOMER_MAP_MAX_CUSTOMERS` | No | Container settings | The most customers one map may name (default `50`). Old name `KD_CUSTOMER_MAP_MAX_CUSTOMERS`. |
| `CUSTOMER_MAP_MAX_BYTES` | No | Container settings | The largest map, signature or serial record read (default `1048576`; at least `8192` when maps are signed). |
| `CUSTOMER_MAP_RELOAD_SECONDS` | No | Container settings | How often a map file is checked for a change, and due secrets are read again (default `30`). |
| `CUSTOMER_SECRET_CACHE_SECONDS` | No | Container settings | How long customers' secrets are used before they are read again (default `300`; longer than the reload interval plus twice the vault timeout). |
| `CUSTOMER_VAULT_TIMEOUT_MS` | No | Container settings | The longest one Key Vault read may take (default `10000`). |
| `CUSTOMER_VAULT_CONCURRENCY` | No | Container settings | How many customers' vaults are read at once (default `4`). |
| `CUSTOMER_STORAGE_ACCOUNT_KEY_SECRET` | No | Container settings | The secret in each customer's vault holding its account key (default `storage-account-key`). |
| `CUSTOMER_API_KEY_MIN_LENGTH` | No | Container settings | The shortest key a customer may present (default `32`). Checks length only: issue keys of 32 random bytes. |
| `AZURE_CLIENT_ID` | No | Container settings | Client id of the server's user-assigned managed identity, for its storage account (with `AZURE_USE_MANAGED_IDENTITY=true`) and for reading customers' vaults. Unset: the system-assigned identity. |
| `SAS_SIGNING` | No | Container settings | How links are signed: `auto` (default: the key when set, else a user delegation key), `user-delegation` (never the key; needs managed identity) or `account-key` (v1.9.0). |
| `USER_DELEGATION_KEY_REFRESH_SECONDS` | No | Container settings | How long one user delegation key is used (default `300`; with `SAS_MAX_EXPIRY_MINUTES`, at most seven days). |
| `UPLOAD_LINK_EXPIRY_MINUTES` | No | Container settings | Life of a too-large upload's direct link (default `60`, within `SAS_MAX_EXPIRY_MINUTES`). |
| `AZURE_USE_MANAGED_IDENTITY` (azd) | No | `azd env set` | Passed to the template's `useManagedIdentity`: `true` deploys the server with its identity, `SAS_SIGNING=user-delegation` and no account key. |
| `AZURE_CONTAINER_REGISTRY_ENDPOINT` | — | Bicep output | Auto-populated after `azd provision` |
| `mcpEndpoint` | — | Bicep output | Auto-populated after `azd provision` |
| `storageAccountName` | — | Bicep output | Auto-populated after `azd provision` |
| `SERVICE_MCP_SERVER_IMAGE_NAME` | — | `azd deploy` | Auto-populated after `azd deploy` |

---

## Convenience Scripts

The project includes npm scripts that wrap common multi-environment workflows. These use the `--environment` flag so you don't need to manually switch:

```bash
# Deploy to dev
npm run azd:dev

# Deploy to test
npm run azd:test

# Provision-only (no app deploy)
npm run azd:dev:provision
npm run azd:test:provision

# Deploy-only (skip provisioning)
npm run azd:dev:deploy
npm run azd:test:deploy
```

> **Note:** These scripts assume environments named `mcp-storage-dev` and `mcp-storage-test`. Edit `package.json` if you used different names.

---

## Viewing and Comparing Environments

### List all environments

```bash
azd env list
```

Output shows each environment, its subscription, and which is currently selected:

```
NAME                 DEFAULT  SUBSCRIPTION
mcp-storage-dev      true     Dev Subscription (aaaa...)
mcp-storage-test     false    Test Subscription (ffff...)
```

### View settings for the active environment

```bash
azd env get-values
```

### View settings for a specific environment

```bash
azd env get-values --environment mcp-storage-test
```

### Compare two environments side-by-side (PowerShell)

```powershell
# Quick diff of environment configs
diff (azd env get-values -e mcp-storage-dev) (azd env get-values -e mcp-storage-test)
```

### Compare two environments side-by-side (bash)

```bash
diff <(azd env get-values -e mcp-storage-dev) <(azd env get-values -e mcp-storage-test)
```

---

## Tearing Down an Environment

Remove all Azure resources for a specific environment without affecting others:

```bash
# Tear down test (keeps dev intact)
azd down --environment mcp-storage-test

# Tear down and purge soft-deleted resources
azd down --environment mcp-storage-test --purge
```

To also delete the local environment configuration:

```bash
# Remove the local .azure/mcp-storage-test/ directory
azd env delete mcp-storage-test
```

> **Warning:** `azd down` is destructive. All resources and data in the target environment's resource group will be permanently deleted. Other environments are not affected.

---

## CI/CD with Multiple Environments

### GitHub Actions Example

Use the `--environment` flag in your CI/CD workflow to deploy to specific environments:

```yaml
# .github/workflows/deploy.yml
name: Deploy

on:
  push:
    branches:
      - main        # → deploy to dev
      - release/**  # → deploy to test

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Install azd
        uses: Azure/setup-azd@v2

      - name: Azure Login
        uses: azure/login@v2
        with:
          creds: ${{ secrets.AZURE_CREDENTIALS }}

      - name: Set target environment
        id: env
        run: |
          if [[ "${{ github.ref }}" == "refs/heads/main" ]]; then
            echo "name=mcp-storage-dev" >> $GITHUB_OUTPUT
          else
            echo "name=mcp-storage-test" >> $GITHUB_OUTPUT
          fi

      - name: Deploy
        run: azd up --environment ${{ steps.env.outputs.name }} --no-prompt
        env:
          AZURE_ENV_NAME: ${{ steps.env.outputs.name }}
          AZURE_SUBSCRIPTION_ID: ${{ secrets.AZURE_SUBSCRIPTION_ID }}
          AZURE_LOCATION: ${{ vars.AZURE_LOCATION }}
          MCP_API_KEY: ${{ secrets.MCP_API_KEY }}
```

### Storing Environment Configs in CI

For CI/CD, you typically **don't** check in `.azure/` directories. Instead, set environment variables via:
- **GitHub Secrets** — for sensitive values (`MCP_API_KEY`, `AZURE_STORAGE_ACCOUNT_KEY`)
- **GitHub Variables** — for non-sensitive values (`AZURE_LOCATION`)
- **`azd env set`** in the workflow — to configure the environment before deploy

---

## Monitoring and Telemetry

### OpenTelemetry (OTel) Requirement

> **Important:** The Azure Monitor workbooks and alert rules deployed by `setup-monitoring.ps1` (or via `infra/main.bicep` with `enableOtel=true`) **require OpenTelemetry to be enabled** for data to appear. Without the OTel Collector sidecar, there is no telemetry pipeline and the workbook dashboards will be empty.

To enable OTel when deploying:

```powershell
# Via the deploy script
.\deploy_to_azure.ps1 -EnableOTel

# Or via azd directly
azd env set ENABLE_OTEL true
azd up
```

When OTel is **not** enabled:
- `OTEL_EXPORTER_OTLP_ENDPOINT` is empty, so the Node.js instrumentation exits immediately (zero overhead).
- No OTel Collector sidecar is deployed alongside the MCP server.
- The workbook resource exists but displays no data.
- Alert rules exist but never fire (no telemetry to evaluate).

This is by design -- OTel adds a sidecar container that consumes resources. Enable it only when you need observability.

### Connection String Security

The Application Insights connection string contains an ingestion key and is treated as a credential. It is:
- **Not** printed to the console by `setup-monitoring.ps1` (redacted).
- **Not** exposed as a Bicep deployment output (removed from `infra/main.bicep` outputs).
- Passed to the Container App as a **secret** environment variable via `allSecrets`.

To retrieve the connection string when needed:

```bash
az monitor app-insights component show \
  --app <app-insights-name> \
  --resource-group <resource-group> \
  --query connectionString -o tsv
```

---

## Directory Structure

After creating both environments, your `.azure/` directory looks like:

```
.azure/
├── config.json                    ← {"defaultEnvironment": "mcp-storage-dev"}
├── mcp-storage-dev/
│   └── .env                       ← AZURE_SUBSCRIPTION_ID, AZURE_LOCATION, MCP_API_KEY, ...
└── mcp-storage-test/
    └── .env                       ← different subscription, region, secrets
```

The `.azure/` directory is gitignored (it contains secrets). Each developer creates their own environments locally.

---

## Troubleshooting

### "Environment not found"

```bash
# List available environments
azd env list

# Create the missing environment
azd env new mcp-storage-dev
```

### Wrong subscription targeted

```bash
# Check which subscription the active environment uses
azd env get-values | findstr AZURE_SUBSCRIPTION_ID

# Fix it
azd env set AZURE_SUBSCRIPTION_ID "correct-subscription-id"
```

### Resource name conflicts between environments

All Azure resource names are derived from `AZURE_ENV_NAME` (set during `azd env new`). As long as your environment names are unique, resources won't conflict:

| Environment | Resource Group | Container App | Storage Account | ACR |
|---|---|---|---|---|
| `mcp-storage-dev` | `rg-mcp-storage-dev` | `mcp-storage-dev-mcp` | `mcpstoragedevstor` | `mcpstoragedevacr` |
| `mcp-storage-test` | `rg-mcp-storage-test` | `mcp-storage-test-mcp` | `mcpstorageteststor` | `mcpstoragetestacr` |

### Stale image after `azd down --purge` + re-provision

If you tear down and re-create an environment, the cached `SERVICE_MCP_SERVER_IMAGE_NAME` in `.azure/<env>/.env` may reference a deleted ACR image. The Bicep template handles this by always using a [placeholder image](infra/main.bicep:76) during provisioning — the real image is pushed during `azd deploy`.

If you still hit issues, delete the stale value:

```bash
azd env set SERVICE_MCP_SERVER_IMAGE_NAME ""
azd up
```

### Multiple Azure tenants

If your dev and test subscriptions are in different Azure AD tenants, log in to the correct tenant before deploying:

```bash
az login --tenant <tenant-id>
azd auth login --tenant-id <tenant-id>
azd env select mcp-storage-test
azd up
```
