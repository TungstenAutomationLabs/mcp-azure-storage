/**
 * The customers this server serves, each with the secrets read from its own
 * vault, and the account each customer's key opens.
 *
 * - **A key decides its account.** A presented key's SHA-256 digest is looked
 *   up among the served customers' key digests; the one it equals gives that
 *   customer's own account. A key that matches none is refused by the caller.
 *   The keys themselves are not kept, only their digests. (The lookup is by
 *   digest, so its timing can say nothing useful about any key.)
 * - **Cached with an expiry.** Each customer's two secrets (its key to this
 *   server and its storage account key) are read together and used until
 *   `CUSTOMER_SECRET_CACHE_SECONDS` after the read, never longer: an expired
 *   entry matches nothing. They are read again on a reload tick while one
 *   reload interval and two vault timeouts remain (one for a read in progress
 *   to free its place, one for the read), so a read that succeeds lands before
 *   the old secrets expire. A read that fails keeps the entry until its own
 *   expiry; then the customer is refused until a read succeeds.
 * - **One queue, one cap.** At most `CUSTOMER_VAULT_CONCURRENCY` customers'
 *   vaults are read at once across the whole process. Customers whose secrets
 *   are held come first, soonest to expire first; customers whose reads fail,
 *   or have never succeeded, come last, so a vault that cannot be reached never
 *   holds back another customer's refresh.
 * - **Dropped at once** when the customer leaves the map, is frozen in it, or
 *   no longer names its key: its account key and served digest are removed in
 *   the same step as the map is applied.
 * - **No two keys equal.** A frozen customer's key is still read (its key
 *   alone, never its account key) so it can be compared, but never served. A
 *   key held by two customers, or equal to the server's own key, is refused
 *   (`duplicate_key`), and stays refused for the life of the process even if
 *   one holder is later frozen or removed: every holder must get a new key.
 *   The server's own key keeps opening the server's own account, so a
 *   customer holding it must be given a new one, and `MCP_API_KEY` rotated.
 * - **Refusals are bounded codes** logged with the customer's id; a key, an
 *   account key, a vault address or the map file is never logged.
 *
 * @module accounts/customer-registry
 */

import crypto from "node:crypto";
import { customerStorageConfig, type StorageConfig } from "../config.js";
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

/** What was read for a customer: its key's digest, never the key. */
interface LoadedSecrets {
  readonly digest: string;
  /** The account its key opens; null for a frozen customer, whose key is read only to compare it. */
  readonly account: RequestAccount | null;
  readonly expiresAt: number;
}

/** One customer that names its key in the map. */
interface Entry {
  readonly customer: MappedCustomer & { readonly apiKeySecret: string };
  /** Active: served. Frozen: its key is read only to compare it with the others. */
  readonly served: boolean;
  readonly accountName: string;
  secrets: LoadedSecrets | null;
  failure: CustomerRefusal | null;
  loading: boolean;
  /** Whether a read has been tried at all (a first read is waited for, a retry is not). */
  attempted: boolean;
}

/** A key that opens an account, while it has not expired. */
interface ServedKey {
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

/** SHA-256 of a key, hex: the only form in which a customer's key is held. */
function digestOf(key: string): string {
  return crypto.createHash("sha256").update(key, "utf8").digest("hex");
}

/** Whether a value can be a storage account key. */
function isAccountKey(value: string): boolean {
  return value.length % 4 === 0 && ACCOUNT_KEY_PATTERN.test(value);
}

/** Whether two entries name the same customer the same way (so what was read for one holds for the other). */
function sameEntry(a: Entry["customer"], served: boolean, b: Entry): boolean {
  return a.vault === b.customer.vault && a.apiKeySecret === b.customer.apiKeySecret && served === b.served;
}

/** Queue order: customers whose secrets are held first, soonest to expire first; failing ones last. */
function queueOrder(a: Entry, b: Entry): number {
  const failingA = a.secrets === null || a.failure !== null ? 1 : 0;
  const failingB = b.secrets === null || b.failure !== null ? 1 : 0;
  if (failingA !== failingB) return failingA - failingB;
  return (a.secrets?.expiresAt ?? Infinity) - (b.secrets?.expiresAt ?? Infinity);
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
  private served = new Map<string, ServedKey>();
  /** Digests seen held by two holders: refused for the life of the process. */
  private readonly burnt = new Set<string>();
  /** Customers refused because their key is burnt (to log each change once). */
  private refusedDuplicates = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  /** Customers waiting for their vault to be read, and how to tell their run they are done. */
  private readonly queue: Array<{ entry: Entry; done: () => void }> = [];
  /** How many customers' vaults are being read now. */
  private active = 0;
  private readonly now: () => number;

  constructor(private readonly deps: CustomerRegistryDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** How many customers the applied map has this server serve (active, with a key named). */
  get customerCount(): number {
    let n = 0;
    for (const entry of this.entries.values()) if (entry.served) n++;
    return n;
  }

  /**
   * Apply a checked map. Customers removed, frozen or without a key named stop
   * being served before this returns; new customers' secrets are then read.
   *
   * @returns A promise that settles once the reads this started have finished.
   */
  applyMap(map: CustomerMap): Promise<void> {
    const named = new Map(map.customers.map((c) => [c.id, c]));
    const wanted = new Map<string, { customer: Entry["customer"]; served: boolean }>();
    for (const c of map.customers) {
      if (c.apiKeySecret) wanted.set(c.id, { customer: { ...c, apiKeySecret: c.apiKeySecret }, served: c.state === "active" });
    }

    for (const [id, entry] of this.entries) {
      const next = wanted.get(id);
      if (next && sameEntry(next.customer, next.served, entry)) continue;
      this.entries.delete(id);
      if (!next || next.customer.vault !== entry.customer.vault) this.deps.reader.forget(entry.customer.vault);
      if (!entry.served) continue;
      const mapped = named.get(id);
      const reason: DropReason = !mapped
        ? "removed"
        : mapped.state === "frozen"
          ? "frozen"
          : !mapped.apiKeySecret ? "no_storage" : "changed";
      info("Customer dropped from service: its key opens nothing", { customerId: id, reason });
    }

    for (const [id, { customer, served }] of wanted) {
      if (this.entries.has(id)) continue;
      this.entries.set(id, {
        customer,
        served,
        accountName: customerStorageAccountName(this.deps.settings.storagePrefix, id),
        secrets: null,
        failure: null,
        loading: false,
        attempted: false,
      });
    }

    this.rebuild();
    info("Customer map applied", {
      serial: map.serial,
      customers: map.customers.length,
      served: this.customerCount,
    });
    return this.refreshDue();
  }

  /**
   * Queue every customer whose secrets are missing or expire within one reload
   * interval and two vault timeouts. Called on each tick.
   *
   * @returns A promise that settles once these customers have been read.
   */
  refreshDue(): Promise<void> {
    const { reloadIntervalMs, vaultTimeoutMs } = this.deps.settings;
    const horizon = this.now() + reloadIntervalMs + 2 * vaultTimeoutMs;
    const due = [...this.entries.values()].filter(
      (e) => !e.loading && (!e.secrets || e.secrets.expiresAt <= horizon),
    );
    if (due.length === 0) return Promise.resolve();
    const reads = due.map((entry) => {
      entry.loading = true;
      return new Promise<void>((done) => this.queue.push({ entry, done }));
    });
    this.pump();
    const run = Promise.all(reads).then(() => undefined);
    this.inFlight.add(run);
    void run.finally(() => this.inFlight.delete(run));
    return run;
  }

  /** Start reading queued customers, in queue order, up to the cap. */
  private pump(): void {
    while (this.active < this.deps.settings.vaultConcurrency && this.queue.length > 0) {
      this.queue.sort((a, b) => queueOrder(a.entry, b.entry));
      const next = this.queue.shift()!;
      // Removed, frozen or changed while it waited: nothing to read.
      if (this.entries.get(next.entry.customer.id) !== next.entry) {
        next.entry.loading = false;
        next.done();
        continue;
      }
      this.active++;
      const finish = () => {
        this.active--;
        next.done();
        this.pump();
      };
      this.load(next.entry).then(finish, finish);
    }
  }

  /**
   * The account `presented` opens, from what is held now, or null. Never reads
   * a vault (the rate limiter calls it before authentication).
   */
  match(presented: string): RequestAccount | null {
    const key = this.served.get(digestOf(presented));
    return key && key.expiresAt > this.now() ? key.account : null;
  }

  /**
   * The account `presented` opens, or null. When it matches nothing while a
   * customer's first read is in progress (at start-up, or for a customer just
   * added), waits for the reads, at most one vault timeout, and matches once
   * more. A retry, or a routine read of secrets already held, is not waited for.
   */
  async resolve(presented: string): Promise<RequestAccount | null> {
    const found = this.match(presented);
    if (found || !this.firstReadsInFlight()) return found;
    await waitAtMost(Promise.allSettled([...this.inFlight]), this.deps.settings.vaultTimeoutMs);
    return this.match(presented);
  }

  /** Whether any served customer's first read is in progress. */
  private firstReadsInFlight(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.served && entry.loading && !entry.attempted) return true;
    }
    return false;
  }

  /** Read one customer's secrets, and hold them if they pass. */
  private async load(entry: Entry): Promise<void> {
    const { id, vault, apiKeySecret } = entry.customer;
    const { accountItemName, vaultTimeoutMs, apiKeyMinLength, secretCacheMs } = this.deps.settings;
    const read = (name: string) => this.deps.reader.read(vault, name, AbortSignal.timeout(vaultTimeoutMs));
    try {
      // A frozen customer's key is read only to compare it: never its account key.
      const [apiKey, accountKey] = await Promise.all([
        read(apiKeySecret),
        entry.served ? read(accountItemName) : Promise.resolve(null),
      ]);
      // Removed, frozen or changed while its vault was read: what was read is dropped.
      if (this.entries.get(id) !== entry) return;
      if (apiKey.length < apiKeyMinLength) {
        this.fail(entry, "weak_key");
        return;
      }
      if (accountKey !== null && !isAccountKey(accountKey)) {
        this.fail(entry, "invalid_account_key");
        return;
      }
      const first = entry.secrets === null || entry.failure !== null;
      entry.secrets = {
        digest: digestOf(apiKey),
        account: accountKey === null
          ? null
          : Object.freeze({
            config: customerStorageConfig(this.deps.baseConfig(), entry.accountName, accountKey),
            customerId: id,
          }),
        expiresAt: this.now() + secretCacheMs,
      };
      entry.failure = null;
      if (entry.served) {
        (first ? info : debug)("Customer secrets read: its own account is served", { customerId: id });
      }
    } catch (err: unknown) {
      if (this.entries.get(id) !== entry) return;
      this.fail(entry, classifyVaultError(err));
    } finally {
      entry.loading = false;
      entry.attempted = true;
      if (this.entries.get(id) === entry) this.rebuild();
    }
  }

  /** Record a failed read; logged when the reason changes, not on every tick. */
  private fail(entry: Entry, reason: CustomerRefusal): void {
    if (entry.failure !== reason) {
      if (entry.served) {
        warn("Customer secrets not read: the customer is refused once any secrets held expire", {
          customerId: entry.customer.id,
          reason,
        });
      } else {
        // A frozen key that cannot be read cannot be compared: were it shared
        // with an active customer, that customer's key would not be caught.
        logError("Frozen customer's key not read: it cannot be compared with the other customers' keys", {
          customerId: entry.customer.id,
          reason,
        });
      }
    }
    entry.failure = reason;
  }

  /** Rebuild the keys that open accounts, leaving out every key two holders share. */
  private rebuild(): void {
    const serverKey = this.deps.serverKey();
    const serverDigest = serverKey ? digestOf(serverKey) : null;

    const holders = new Map<string, number>();
    for (const entry of this.entries.values()) {
      if (!entry.secrets) continue;
      holders.set(entry.secrets.digest, (holders.get(entry.secrets.digest) ?? 0) + 1);
    }
    for (const [digest, count] of holders) {
      if (count > 1 || digest === serverDigest) this.burnt.add(digest);
    }

    const served = new Map<string, ServedKey>();
    const refused = new Set<string>();
    for (const [id, entry] of this.entries) {
      if (!entry.secrets) continue;
      if (this.burnt.has(entry.secrets.digest)) {
        refused.add(id);
        continue;
      }
      if (entry.served && entry.secrets.account) {
        served.set(entry.secrets.digest, { account: entry.secrets.account, expiresAt: entry.secrets.expiresAt });
      }
    }

    for (const id of refused) {
      if (this.refusedDuplicates.has(id)) continue;
      const shared = this.entries.get(id)?.secrets?.digest === serverDigest;
      logError(
        shared
          ? "Customer key equals the server's own key: the customer is refused; give it a new key and rotate MCP_API_KEY"
          : "Customer key is held by another customer too: refused for every holder until each has a new key",
        { customerId: id, reason: "duplicate_key" },
      );
    }
    for (const id of this.refusedDuplicates) {
      const entry = this.entries.get(id);
      if (!refused.has(id) && entry?.served) {
        info("Customer has a new key no one else holds: its own account is served again", { customerId: id });
      }
    }
    this.refusedDuplicates = refused;
    this.served = served;
  }
}
