/**
 * User delegation keys: the keys that sign links (SAS) without the account
 * key, fetched from Azure with the server's managed identity.
 *
 * One key is held for each account and reused for
 * `USER_DELEGATION_KEY_REFRESH_SECONDS`; the next link after that fetches a
 * new one. Each key is asked to be valid from the moment it is fetched for
 * that period plus `SAS_MAX_EXPIRY_MINUTES`, so a link signed with it just
 * before the refresh, for the longest life allowed, still ends before the key
 * does. Concurrent requests share one fetch; a fetch that fails is not kept,
 * so the next link tries again, and never falls back to the account key.
 *
 * A link signed with a user delegation key grants no more than both its own
 * permissions and the identity's role on the account allow, checked by Azure
 * each time it is used, and every link signed with a key stops working when
 * the account's user delegation keys are revoked. After a revocation, links
 * signed from the held key fail until the next refresh.
 *
 * @module utils/user-delegation
 */

import { BlobServiceClient, type UserDelegationKey } from "@azure/storage-blob";
import { type StorageConfig, getBlobServiceBaseUrl, getServiceUrl } from "../config.js";
import { storageIdentityCredential } from "./identity-credential.js";
import { identityErrorKind } from "./errors.js";
import { type DelegationKeyFailure, DelegationKeyUnavailableError } from "./delegation-key-error.js";

export { DelegationKeyUnavailableError, type DelegationKeyFailure } from "./delegation-key-error.js";

/** The bounded reason and HTTP status for a failed fetch. */
export function classifyDelegationKeyError(err: unknown): { reason: DelegationKeyFailure; status: number | null } {
  if (identityErrorKind(err)) return { reason: "identity", status: null };
  const e = err as { name?: unknown; statusCode?: unknown } | null;
  const status = typeof e?.statusCode === "number" ? e.statusCode : null;
  if (e && (e.name === "AbortError" || e.name === "TimeoutError")) return { reason: "timeout", status };
  if (status === 401 || status === 403) return { reason: "forbidden", status };
  if (status === 429 || status === 503) return { reason: "throttled", status };
  return { reason: "backend", status };
}

interface HeldKey {
  readonly key: UserDelegationKey;
  readonly fetchedAt: number;
}

/** The key held for each account, by its blob address. */
const held = new Map<string, HeldKey>();
/** The fetch in flight for each account, shared by concurrent requests. */
const fetching = new Map<string, Promise<UserDelegationKey>>();

/** How long, in milliseconds, one key is asked to be valid for `config`. */
export function userDelegationKeyLifetimeMs(config: StorageConfig): number {
  return (config.userDelegationKeyRefreshSeconds + config.sasMaxExpiryMinutes * 60) * 1000;
}

async function fetchKey(config: StorageConfig, now: number): Promise<UserDelegationKey> {
  const service = new BlobServiceClient(getServiceUrl(config, "blob"), storageIdentityCredential());
  try {
    return await service.getUserDelegationKey(new Date(now), new Date(now + userDelegationKeyLifetimeMs(config)));
  } catch (err: unknown) {
    // Azure's message and the identity's are never passed on: the bounded reason alone.
    const { reason, status } = classifyDelegationKeyError(err);
    throw new DelegationKeyUnavailableError(reason, status);
  }
}

/**
 * The user delegation key to sign `config`'s links with now: the one held,
 * while it is younger than the refresh period, else a new one.
 *
 * @throws {DelegationKeyUnavailableError} When a new key cannot be fetched.
 */
export async function userDelegationKeyFor(config: StorageConfig): Promise<UserDelegationKey> {
  const account = getBlobServiceBaseUrl(config);
  const now = Date.now();
  const known = held.get(account);
  if (known && now - known.fetchedAt < config.userDelegationKeyRefreshSeconds * 1000) return known.key;

  let pending = fetching.get(account);
  if (!pending) {
    pending = fetchKey(config, now).then(
      (key) => {
        held.set(account, { key, fetchedAt: now });
        return key;
      },
    ).finally(() => {
      fetching.delete(account);
    });
    fetching.set(account, pending);
  }
  return pending;
}

/**
 * Forget every held key. **Only for use in tests.**
 * @internal
 */
export function _resetUserDelegationKeysForTesting(): void {
  held.clear();
  fetching.clear();
}
