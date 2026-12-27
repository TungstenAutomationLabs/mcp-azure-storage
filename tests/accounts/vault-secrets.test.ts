/**
 * Reading a customer's secrets from its own Key Vault with the server's
 * managed identity: the identity used, one client per vault, the time limit
 * passed down, and bounded failure reasons whose messages carry no vault
 * address, secret name or value.
 */

const managedIdentityCalls: unknown[][] = [];
const secretClientCalls: Array<{ vaultUrl: string; credential: unknown }> = [];
const getSecretCalls: Array<{ vaultUrl: string; name: string; options: { abortSignal?: AbortSignal } }> = [];
let getSecretImpl: (vaultUrl: string, name: string) => Promise<{ value?: string }> = async () => ({ value: "v" });

vi.mock("@azure/identity", () => ({
  ManagedIdentityCredential: vi.fn(function (this: Record<string, unknown>, ...args: unknown[]) {
    managedIdentityCalls.push(args);
    this.kind = "managed-identity";
  }),
  DefaultAzureCredential: vi.fn(function () {
    throw new Error("DefaultAzureCredential must not be used for customer vaults");
  }),
}));

vi.mock("@azure/keyvault-secrets", () => ({
  SecretClient: vi.fn(function (this: Record<string, unknown>, vaultUrl: string, credential: unknown) {
    secretClientCalls.push({ vaultUrl, credential });
    this.getSecret = (name: string, options: { abortSignal?: AbortSignal }) => {
      getSecretCalls.push({ vaultUrl, name, options });
      return getSecretImpl(vaultUrl, name);
    };
  }),
}));

import {
  VaultReadError,
  classifyVaultError,
  createKeyVaultSecretReader,
} from "../../src/accounts/vault-secrets.js";

const VAULT_A = "https://kv-customer-a.vault.azure.net";
const VAULT_B = "https://kv-customer-b.vault.azure.net";

beforeEach(() => {
  managedIdentityCalls.length = 0;
  secretClientCalls.length = 0;
  getSecretCalls.length = 0;
  getSecretImpl = async (vaultUrl, name) => ({ value: `${vaultUrl}|${name}` });
});

describe("createKeyVaultSecretReader", () => {
  it("signs in as the user-assigned identity AZURE_CLIENT_ID names", async () => {
    const reader = createKeyVaultSecretReader("00000000-0000-0000-0000-000000000001");
    await reader.read(VAULT_A, "mcp-api-key", AbortSignal.timeout(1000));
    expect(managedIdentityCalls).toEqual([[{ clientId: "00000000-0000-0000-0000-000000000001" }]]);
  });

  it("signs in as the system-assigned identity without AZURE_CLIENT_ID", async () => {
    const reader = createKeyVaultSecretReader(undefined);
    await reader.read(VAULT_A, "mcp-api-key", AbortSignal.timeout(1000));
    expect(managedIdentityCalls).toEqual([[]]);
  });

  it("reads the named secret from the named vault, with the time limit", async () => {
    const reader = createKeyVaultSecretReader(undefined);
    const signal = AbortSignal.timeout(1000);
    expect(await reader.read(VAULT_A, "storage-account-key", signal)).toBe(`${VAULT_A}|storage-account-key`);
    expect(getSecretCalls).toEqual([{ vaultUrl: VAULT_A, name: "storage-account-key", options: { abortSignal: signal } }]);
  });

  it("keeps one client per vault and one credential in all", async () => {
    const reader = createKeyVaultSecretReader(undefined);
    const s = () => AbortSignal.timeout(1000);
    await reader.read(VAULT_A, "mcp-api-key", s());
    await reader.read(VAULT_A, "storage-account-key", s());
    await reader.read(VAULT_B, "mcp-api-key", s());
    expect(secretClientCalls.map((c) => c.vaultUrl)).toEqual([VAULT_A, VAULT_B]);
    expect(managedIdentityCalls).toHaveLength(1);
    expect(secretClientCalls[0].credential).toBe(secretClientCalls[1].credential);
  });

  it("builds a new client for a vault it was told to forget", async () => {
    const reader = createKeyVaultSecretReader(undefined);
    await reader.read(VAULT_A, "mcp-api-key", AbortSignal.timeout(1000));
    reader.forget(VAULT_A);
    await reader.read(VAULT_A, "mcp-api-key", AbortSignal.timeout(1000));
    expect(secretClientCalls).toHaveLength(2);
  });

  it.each([
    [{ statusCode: 404, message: `SecretNotFound mcp-api-key in ${VAULT_A}` }, "secret_missing"],
    [{ statusCode: 403, message: `Forbidden for ${VAULT_A}` }, "forbidden"],
    [{ statusCode: 401, message: "Unauthorized" }, "forbidden"],
    [{ statusCode: 429, message: "Too many requests" }, "throttled"],
    [{ name: "AbortError", message: "The operation was aborted." }, "timeout"],
    [{ statusCode: 500, message: `internal ${VAULT_A}` }, "vault_error"],
  ])("refuses a failed read with a bounded reason (%j)", async (thrown, reason) => {
    getSecretImpl = async () => { throw Object.assign(new Error(thrown.message), thrown); };
    const reader = createKeyVaultSecretReader(undefined);
    let err: unknown;
    try {
      await reader.read(VAULT_A, "mcp-api-key", AbortSignal.timeout(1000));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(VaultReadError);
    expect((err as VaultReadError).reason).toBe(reason);
    expect((err as Error).message).not.toContain(VAULT_A);
    expect((err as Error).message).not.toContain("mcp-api-key");
  });

  it("refuses an empty secret", async () => {
    getSecretImpl = async () => ({ value: "" });
    const reader = createKeyVaultSecretReader(undefined);
    await expect(reader.read(VAULT_A, "mcp-api-key", AbortSignal.timeout(1000))).rejects.toMatchObject({
      reason: "empty_secret",
    });
    getSecretImpl = async () => ({});
    await expect(reader.read(VAULT_A, "mcp-api-key", AbortSignal.timeout(1000))).rejects.toMatchObject({
      reason: "empty_secret",
    });
  });
});

describe("classifyVaultError", () => {
  it("passes a VaultReadError's reason through", () => {
    expect(classifyVaultError(new VaultReadError("throttled"))).toBe("throttled");
  });

  it("treats a timeout signal's error as a timeout", () => {
    expect(classifyVaultError(Object.assign(new Error("t"), { name: "TimeoutError" }))).toBe("timeout");
  });

  it("treats anything else as a vault error", () => {
    expect(classifyVaultError("odd")).toBe("vault_error");
    expect(classifyVaultError(null)).toBe("vault_error");
  });
});
