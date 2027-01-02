/**
 * The server's one managed identity credential for Azure Storage.
 *
 * With `AZURE_USE_MANAGED_IDENTITY=true` every storage client the server
 * makes (blob, queue, table and file share, the tools, the resources, the
 * upload route and the customer map reader) signs in with this one
 * credential, made once a process and reused by every request, so each
 * request's fresh MCP server asks for no new token: the credential keeps the
 * token it has until shortly before it expires.
 *
 * - With `NODE_ENV=production` (the image's default): a
 *   `ManagedIdentityCredential`, for the user-assigned identity that
 *   `AZURE_CLIENT_ID` names, else the system-assigned identity. No other
 *   credential source is tried, so a stray environment credential or a
 *   developer's sign-in cannot stand in for the identity.
 * - Otherwise (a developer's machine): a `DefaultAzureCredential`, so an
 *   Azure CLI sign-in works, still preferring `AZURE_CLIENT_ID` for a managed
 *   identity.
 *
 * The credential is made synchronously, so every client can be built when
 * its tools are registered, and `@azure/identity` is loaded on the first
 * token request alone: a server that signs in with its key never loads it.
 *
 * @module utils/identity-credential
 */

import type { AccessToken, GetTokenOptions, TokenCredential } from "@azure/identity";

/** What the credential is made from. */
export interface IdentitySettings {
  /** The user-assigned identity's client id (`AZURE_CLIENT_ID`), or undefined for the system-assigned identity. */
  readonly clientId: string | undefined;
  /** `NODE_ENV=production`: the managed identity alone, never a developer's sign-in. */
  readonly production: boolean;
}

/** The identity settings from the environment. */
export function identitySettingsFromEnv(env: NodeJS.ProcessEnv = process.env): IdentitySettings {
  const clientId = (env.AZURE_CLIENT_ID ?? "").trim();
  return {
    clientId: clientId || undefined,
    production: (env.NODE_ENV ?? "").trim().toLowerCase() === "production",
  };
}

/**
 * A `ManagedIdentityCredential` for the user-assigned identity `clientId`
 * names, else the system-assigned identity. Shared with the customer vault
 * reader (accounts/vault-secrets), which always uses the managed identity.
 */
export async function loadManagedIdentityCredential(clientId: string | undefined): Promise<TokenCredential> {
  const { ManagedIdentityCredential } = await import("@azure/identity");
  return clientId ? new ManagedIdentityCredential({ clientId }) : new ManagedIdentityCredential();
}

/** The real credential for `settings`, loading `@azure/identity`. */
async function loadCredential(settings: IdentitySettings): Promise<TokenCredential> {
  if (settings.production) return loadManagedIdentityCredential(settings.clientId);
  const { DefaultAzureCredential } = await import("@azure/identity");
  return new DefaultAzureCredential(settings.clientId ? { managedIdentityClientId: settings.clientId } : {});
}

/**
 * A credential for `settings` that loads the real one on its first token
 * request and hands every request to it. Concurrent first requests share one
 * load; a load that fails is not kept, so the next request tries again.
 */
export function createIdentityCredential(settings: IdentitySettings): TokenCredential {
  let real: Promise<TokenCredential> | null = null;

  function load(): Promise<TokenCredential> {
    if (!real) {
      const loading = loadCredential(settings);
      real = loading;
      loading.catch(() => {
        if (real === loading) real = null;
      });
    }
    return real;
  }

  return {
    async getToken(scopes: string | string[], options?: GetTokenOptions): Promise<AccessToken | null> {
      return (await load()).getToken(scopes, options);
    },
  };
}

/** The process's one credential, made on first use. */
let shared: TokenCredential | null = null;

/**
 * The server's managed identity credential for Azure Storage: one object for
 * the life of the process, whichever account, request or client asks.
 */
export function storageIdentityCredential(): TokenCredential {
  shared ??= createIdentityCredential(identitySettingsFromEnv());
  return shared;
}

/**
 * Forget the process's credential, so the next call reads the environment
 * again. **Only for use in tests.**
 * @internal
 */
export function _resetIdentityCredentialForTesting(): void {
  shared = null;
}
