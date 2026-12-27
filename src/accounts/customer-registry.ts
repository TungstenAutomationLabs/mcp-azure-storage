/**
 * The customers this server serves, each with the secrets read from its own
 * vault, and the account each customer's key opens.
 *
 * - **A key decides its account.** A presented key is matched against every
 *   served customer's key (SHA-256 digests compared in constant time, every
 *   entry checked); the one it equals gives the customer's own account. A key
 *   that matches none is refused by the caller. The keys themselves are not
 *   kept: only their digests.
 * - **Cached with an expiry.** Each customer's two secrets (its key to this
 *   server and its storage account key) are read together and used until
 *   `CUSTOMER_SECRET_CACHE_SECONDS` after the read, never longer: an expired
 *   entry matches nothing. They are read again on the reload tick before they
 *   expire; a read that fails keeps the entry until its own expiry, then the
 *   customer is refused until a read succeeds.
 * - **Dropped at once** when the customer leaves the map, is frozen in it, or
 *   no longer names its key: its digest and account key are removed in the
 *   same step as the map is applied.
 * - **No two keys equal.** A customer whose key equals another customer's, or
 *   the server's own key, is refused (`duplicate_key`): the key opens neither
 *   customer. The server's own key keeps opening the server's own account.
 * - **Refusals are bounded codes** logged with the customer's id; a key, an
 *   account key, a vault address or the map file is never logged.
 *
 * @module accounts/customer-registry
 */

import crypto from "node:crypto";
import { customerStorageConfig, type StorageConfig } from "../config.js";
import { forEachWithLimit } from "../utils/concurrency.js";
import { debug, info, warn, error as logError } from "../utils/otel-logger.js";
import { customerStorageAccountName } from "./customer-account-name.js";
import type { CustomerMap, MappedCustomer } from "./customer-map.js";
import type { CustomerSettings } from "./customer-settings.js";
import type { CustomerKeyResolver, RequestAccount } from "./request-account.js";
import { classifyVaultError, type SecretReader, type VaultFailure } from "./vault-secrets.js";

/** Why a customer's key opens nothing: bounded codes for logs. */
export type CustomerRefusal = VaultFailure | "weak_key" | "invalid_account_key" | "duplicate_key";

/** Why a customer left service when a map was applied. */
type DropReason = "removed" | "frozen" | "no_storage" | "changed";

/** A customer's secrets as held: the key's digest, never the key. */
interface LoadedSecrets {
  readonly apiKeyDigest: Buffer;
  readonly account: RequestAccount;
  readonly expiresAt: number;
}

/** One served customer. */
interface Entry {
  readonly customer: MappedCustomer & { readonly apiKeySecret: string };
  readonly accountName: string;
  secrets: LoadedSecrets | null;
  failure: CustomerRefusal | null;
  loading: boolean;
}

/** A key that opens an account, while it has not expired. */
interface ServedKey {
  readonly digest: Buffer;
  readonly account: RequestAccount;
  readonly expiresAt: number;
}

/** What the registry needs from the server. */
export interface CustomerRegistryDeps {
  readonly settings: CustomerSettings;
  readonly reader: SecretReader;
  /** The server's own configuration, for the SAS settings customers share. */
  readonly baseConfig: () => StorageConfig;
  /** The server's own key (MCP_API_KEY): no customer may share it. */
  readonly serverKey: () => string | undefined;
  /** The clock, in ms (tests pass their own). */
  readonly now?: () => number;
}

/** A storage account key: base64, as Azure gives it. */
const ACCOUNT_KEY_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/** SHA-256 of a key, the only form in which a customer's key is held. */
function digestOf(key: string): Buffer {
  return crypto.createHash("sha256").update(key, "utf8").digest();
}

/** Whether a value can be a storage account key. */
function isAccountKey(value: string): boolean {
  return value.length % 4 === 0 && ACCOUNT_KEY_PATTERN.test(value);
}

/** Resolve after `promise` settles or `ms` pass, whichever is first. */
async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const elapsed = new Promise<void>((done) => {
    timer = setTimeout(done, ms);
    timer.unref();
  });
  try {
    await Promise.race([promise.then(() => undefined, () => undefined), elapsed]);
  } finally {
    clearTimeout(timer);
  }
}

export class CustomerRegistry implements CustomerKeyResolver {
  private readonly entries = new Map<string, Entry>();
  private served: readonly ServedKey[] = [];
  private duplicates = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly now: () => number;

  constructor(private readonly deps: CustomerRegistryDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** How many customers the applied map has this server serve (active, with a key named). */
  get customerCount(): number {
    return this.entries.size;
  }

  /**
   * Apply a checked map. Customers removed, frozen or without a key named are
   * dropped before this returns; new customers' secrets are then read.
   *
   * @returns A promise that settles once the reads this started have finished.
   */
  applyMap(map: CustomerMap): Promise<void> {
    const named = new Map(map.customers.map((c) => [c.id, c]));
    const wanted = new Map<string, Entry["customer"]>();
    for (const c of map.customers) {
      if (c.state === "active" && c.apiKeySecret) wanted.set(c.id, { ...c, apiKeySecret: c.apiKeySecret });
    }

    for (const [id, entry] of this.entries) {
      const next = wanted.get(id);
      if (next && next.vault === entry.customer.vault && next.apiKeySecret === entry.customer.apiKeySecret) continue;
      this.entries.delete(id);
      if (!next || next.vault !== entry.customer.vault) this.deps.reader.forget(entry.customer.vault);
      const mapped = named.get(id);
      const reason: DropReason = !mapped
        ? "removed"
        : mapped.state === "frozen"
          ? "frozen"
          : !mapped.apiKeySecret ? "no_storage" : "changed";
      info("Customer dropped from service: its key opens nothing", { customerId: id, reason });
    }

    for (const [id, customer] of wanted) {
      if (this.entries.has(id)) continue;
      this.entries.set(id, {
        customer,
        accountName: customerStorageAccountName(this.deps.settings.storagePrefix, id),
        secrets: null,
        failure: null,
        loading: false,
      });
    }

    this.rebuild();
    info("Customer map applied", {
      serial: map.serial,
      customers: map.customers.length,
      served: this.entries.size,
    });
    return this.refreshDue();
  }

  /**
   * Read the secrets of every customer whose secrets are missing or expire
   * within one reload interval. Called on each reload tick.
   *
   * @returns A promise that settles once these reads have finished.
   */
  refreshDue(): Promise<void> {
    const horizon = this.now() + this.deps.settings.reloadIntervalMs;
    const due = [...this.entries.values()].filter(
      (e) => !e.loading && (!e.secrets || e.secrets.expiresAt <= horizon),
    );
    if (due.length === 0) return Promise.resolve();
    for (const entry of due) entry.loading = true;
    const run = forEachWithLimit(due, this.deps.settings.vaultConcurrency, (entry) => this.load(entry));
    this.inFlight.add(run);
    void run.finally(() => this.inFlight.delete(run));
    return run;
  }

  /**
   * The account `presented` opens, from what is held now, or null. Never reads
   * a vault (the rate limiter calls it before authentication).
   */
  match(presented: string): RequestAccount | null {
    const digest = digestOf(presented);
    const now = this.now();
    let found: RequestAccount | null = null;
    // Every entry is compared, so the time taken does not say which matched.
    for (const key of this.served) {
      if (crypto.timingSafeEqual(digest, key.digest) && key.expiresAt > now) found = key.account;
    }
    return found;
  }

  /**
   * The account `presented` opens, or null. When it matches nothing while a
   * customer's first secrets are being read (at start-up, or for a customer
   * just added), waits for those reads, at most one vault timeout, and matches
   * once more. A routine read of secrets already held is not waited for.
   */
  async resolve(presented: string): Promise<RequestAccount | null> {
    const found = this.match(presented);
    if (found || !this.firstReadsInFlight()) return found;
    await waitAtMost(Promise.allSettled([...this.inFlight]), this.deps.settings.vaultTimeoutMs);
    return this.match(presented);
  }

  /** Whether any customer's secrets are being read for the first time. */
  private firstReadsInFlight(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.loading && entry.secrets === null) return true;
    }
    return false;
  }

  /** Read one customer's two secrets, and hold them if they pass. */
  private async load(entry: Entry): Promise<void> {
    const { id, vault, apiKeySecret } = entry.customer;
    const { accountKeySecret, vaultTimeoutMs, apiKeyMinLength, secretCacheMs } = this.deps.settings;
    try {
      const [apiKey, accountKey] = await Promise.all([
        this.deps.reader.read(vault, apiKeySecret, AbortSignal.timeout(vaultTimeoutMs)),
        this.deps.reader.read(vault, accountKeySecret, AbortSignal.timeout(vaultTimeoutMs)),
      ]);
      // Removed, frozen or changed while its vault was read: what was read is dropped.
      if (this.entries.get(id) !== entry) return;
      if (apiKey.length < apiKeyMinLength) {
        this.fail(entry, "weak_key");
        return;
      }
      if (!isAccountKey(accountKey)) {
        this.fail(entry, "invalid_account_key");
        return;
      }
      const first = entry.secrets === null || entry.failure !== null;
      entry.secrets = {
        apiKeyDigest: digestOf(apiKey),
        account: Object.freeze({
          config: customerStorageConfig(this.deps.baseConfig(), entry.accountName, accountKey),
          customerId: id,
        }),
        expiresAt: this.now() + secretCacheMs,
      };
      entry.failure = null;
      (first ? info : debug)("Customer secrets read: its own account is served", { customerId: id });
    } catch (err: unknown) {
      if (this.entries.get(id) !== entry) return;
      this.fail(entry, classifyVaultError(err));
    } finally {
      entry.loading = false;
      if (this.entries.get(id) === entry) this.rebuild();
    }
  }

  /** Record a failed read; logged when the reason changes, not on every tick. */
  private fail(entry: Entry, reason: CustomerRefusal): void {
    if (entry.failure !== reason) {
      warn("Customer secrets not read: the customer is refused once any secrets held expire", {
        customerId: entry.customer.id,
        reason,
      });
    }
    entry.failure = reason;
  }

  /** Rebuild the keys that open accounts, leaving out every key two accounts share. */
  private rebuild(): void {
    const serverKey = this.deps.serverKey();
    const serverDigest = serverKey ? digestOf(serverKey).toString("hex") : null;
    const counts = new Map<string, number>();
    for (const entry of this.entries.values()) {
      if (!entry.secrets) continue;
      const hex = entry.secrets.apiKeyDigest.toString("hex");
      counts.set(hex, (counts.get(hex) ?? 0) + 1);
    }

    const served: ServedKey[] = [];
    const duplicates = new Set<string>();
    for (const [id, entry] of this.entries) {
      if (!entry.secrets) continue;
      const hex = entry.secrets.apiKeyDigest.toString("hex");
      if ((counts.get(hex) ?? 0) > 1 || hex === serverDigest) {
        duplicates.add(id);
        continue;
      }
      served.push({ digest: entry.secrets.apiKeyDigest, account: entry.secrets.account, expiresAt: entry.secrets.expiresAt });
    }

    for (const id of duplicates) {
      if (!this.duplicates.has(id)) {
        logError("Customer key equals another account's key: refused, the key opens neither customer", {
          customerId: id,
          reason: "duplicate_key",
        });
      }
    }
    for (const id of this.duplicates) {
      if (!duplicates.has(id) && this.entries.has(id)) {
        info("Customer key no longer shared: its own account is served again", { customerId: id });
      }
    }
    this.duplicates = duplicates;
    this.served = Object.freeze(served);
  }
}
