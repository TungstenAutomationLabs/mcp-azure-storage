/**
 * Reading a customer's secrets from its own Key Vault.
 *
 * The server signs in to each customer's vault as its own managed identity
 * (`AZURE_CLIENT_ID` names a user-assigned identity; without it the
 * system-assigned identity is used). No other credential source is tried, so
 * a stray environment credential or a developer sign-in cannot stand in for
 * it. The deployment grants that identity read on exactly the two secrets
 * the server needs in each vault.
 *
 * The Azure SDK packages are loaded on first use, so a server without a
 * customer map never loads them.
 *
 * @module accounts/vault-secrets
 */

import type { TokenCredential } from "@azure/identity";
import type { SecretClient } from "@azure/keyvault-secrets";

/** Why a secret could not be read: bounded codes for logs, never a value or an address. */
export type VaultFailure =
  | "secret_missing"
  | "forbidden"
  | "throttled"
  | "timeout"
  | "empty_secret"
  | "vault_error";

/** A failed read, with its bounded reason. */
export class VaultReadError extends Error {
  constructor(readonly reason: VaultFailure) {
    super(`A customer secret could not be read (${reason})`);
    this.name = "VaultReadError";
  }
}

/** Reads one secret's current value. */
export interface SecretReader {
  /**
   * The current value of `secretName` in the vault at `vaultUrl`.
   *
   * @throws {VaultReadError} When it cannot be read.
   */
  read(vaultUrl: string, secretName: string, signal: AbortSignal): Promise<string>;
  /** Forget anything held for a vault no longer in the map. */
  forget(vaultUrl: string): void;
}

/** The bounded reason for an error from the Key Vault client. */
export function classifyVaultError(err: unknown): VaultFailure {
  if (err instanceof VaultReadError) return err.reason;
  const e = err as { name?: unknown; statusCode?: unknown } | null;
  if (e && (e.name === "AbortError" || e.name === "TimeoutError")) return "timeout";
  const status = typeof e?.statusCode === "number" ? e.statusCode : undefined;
  if (status === 404) return "secret_missing";
  if (status === 401 || status === 403) return "forbidden";
  if (status === 429) return "throttled";
  return "vault_error";
}

/**
 * A reader that uses `@azure/keyvault-secrets` with the server's managed
 * identity. One client per vault is kept until the vault is forgotten.
 *
 * @param clientId - The user-assigned identity's client id, or undefined for
 *   the system-assigned identity.
 */
export function createKeyVaultSecretReader(clientId: string | undefined): SecretReader {
  let credential: TokenCredential | null = null;
  const clients = new Map<string, SecretClient>();

  async function clientFor(vaultUrl: string): Promise<SecretClient> {
    const known = clients.get(vaultUrl);
    if (known) return known;
    if (!credential) {
      const { ManagedIdentityCredential } = await import("@azure/identity");
      credential = clientId ? new ManagedIdentityCredential({ clientId }) : new ManagedIdentityCredential();
    }
    const { SecretClient: Client } = await import("@azure/keyvault-secrets");
    const client = new Client(vaultUrl, credential);
    clients.set(vaultUrl, client);
    return client;
  }

  return {
    async read(vaultUrl, secretName, signal) {
      try {
        const client = await clientFor(vaultUrl);
        const secret = await client.getSecret(secretName, { abortSignal: signal });
        if (typeof secret.value !== "string" || secret.value.length === 0) {
          throw new VaultReadError("empty_secret");
        }
        return secret.value;
      } catch (err: unknown) {
        // The SDK's message can name the vault or the secret: only the bounded
        // reason leaves this function.
        throw err instanceof VaultReadError ? err : new VaultReadError(classifyVaultError(err));
      }
    },
    forget(vaultUrl) {
      clients.delete(vaultUrl);
    },
  };
}
