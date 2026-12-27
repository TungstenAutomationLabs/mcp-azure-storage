/**
 * Unit tests for src/vault-span-filter.cjs: requests to Azure Key Vault get no
 * telemetry span (a vault's host may name a customer); every other request is
 * traced as before.
 */

import { createRequire } from "module";

const require = createRequire(import.meta.url);
const {
  isKeyVaultHost,
  ignoreKeyVaultRequest,
  ignoreKeyVaultUndiciRequest,
} = require("../src/vault-span-filter.cjs");

describe("isKeyVaultHost", () => {
  it.each([
    "kv-customer-a.vault.azure.net",
    "KV-Customer-A.Vault.Azure.Net",
    "kv-customer-a.vault.azure.net:443",
    "kv-customer-a.vault.azure.net.",
  ])("is true for %s", (host) => {
    expect(isKeyVaultHost(host)).toBe(true);
  });

  it.each([
    "acct.blob.core.windows.net",
    "vault.azure.net.example.com",
    "example.com",
    "169.254.169.254",
    "",
    undefined,
    42,
  ])("is false for %j", (host) => {
    expect(isKeyVaultHost(host)).toBe(false);
  });
});

describe("ignoreKeyVaultRequest (http)", () => {
  it("ignores a request to a vault by hostname or host", () => {
    expect(ignoreKeyVaultRequest({ hostname: "kv-a.vault.azure.net" })).toBe(true);
    expect(ignoreKeyVaultRequest({ host: "kv-a.vault.azure.net:443" })).toBe(true);
  });

  it("traces every other request", () => {
    expect(ignoreKeyVaultRequest({ hostname: "acct.blob.core.windows.net" })).toBe(false);
    expect(ignoreKeyVaultRequest({})).toBe(false);
    expect(ignoreKeyVaultRequest(undefined)).toBe(false);
  });
});

describe("ignoreKeyVaultUndiciRequest (fetch)", () => {
  it("ignores a request to a vault", () => {
    expect(ignoreKeyVaultUndiciRequest({ origin: "https://kv-a.vault.azure.net" })).toBe(true);
  });

  it("traces every other request, and copes with an odd origin", () => {
    expect(ignoreKeyVaultUndiciRequest({ origin: "https://example.com" })).toBe(false);
    expect(ignoreKeyVaultUndiciRequest({ origin: "not a url" })).toBe(false);
    expect(ignoreKeyVaultUndiciRequest({})).toBe(false);
    expect(ignoreKeyVaultUndiciRequest(undefined)).toBe(false);
  });
});
