/**
 * Keeping the customer map current: read, checked and applied while the
 * server runs, with no restart.
 *
 * - **On each read** a map whose text has not changed is left as it is (a
 *   signature made again over the same text changes nothing it says). A
 *   changed map is taken only if it passes every rule
 *   (accounts/customer-map-trust) and its serial may be taken: higher than
 *   the highest taken, or the same serial with the same text. The highest is
 *   this process's own, and with the set-storage source also the one the
 *   host application keeps for the set (read again before a changed map is
 *   taken), so a restart cannot put an older map back. The same serial with
 *   other text is refused, so a map cannot be swapped for another of its
 *   number.
 * - **Applied at once**: a customer added is read from its vault and served
 *   from its first request; one removed, frozen or changed has its key
 *   refused in the same step (accounts/customer-registry).
 * - **Fail closed**: a map refused, or one that cannot be read, changes
 *   nothing. The map in force stays in force (with none in force, no
 *   customer is served), and the refusal is logged once for each refused
 *   text: its code, the problem's rule or field, and serials. Never a
 *   customer's name, id or address, the map's text or where it is kept.
 * - **An unsigned map file** keeps v1.6.0's serial rule: a map whose serial
 *   went down is applied, with a warning. Every signed map, and every map
 *   read from the set's storage, must have its serial rise.
 *
 * @module accounts/customer-map-pull
 */

import { error as logError, info, warn } from "../utils/otel-logger.js";
import type { CustomerMap } from "./customer-map.js";
import type { CustomerRegistry } from "./customer-registry.js";
import type { CustomerSettings } from "./customer-settings.js";
import {
  CustomerMapRefused,
  customerMapDigest,
  takeCustomerMap,
  type CustomerMapRefusal,
  type MapRead,
  type TakenMap,
  type TrustRules,
} from "./customer-map-trust.js";

/** Where a map is read from. */
export interface CustomerMapSource {
  /** Which source, for the log: never a path or an address. */
  readonly kind: "file" | "set-storage";
  /** The map's text and its signature's. @throws {CustomerMapRefused} (`unreadable`) When the map cannot be read. */
  read(): Promise<MapRead>;
}

/** The highest map a set has taken: its serial and its text's digest. */
export interface SeenMap {
  readonly serial: number;
  readonly digest: string;
}

/** Where the set keeps the highest serial it has taken, read only here. */
export interface SerialFloor {
  /** The highest kept, or null when none is. @throws {CustomerMapRefused} (`unreadable`) When it cannot be read. */
  read(): Promise<SeenMap | null>;
}

/** What one read did, and the vault reads applying a new map started (settled when they end). */
export interface PullResult {
  readonly outcome: "unchanged" | "applied" | "refused";
  readonly applying: Promise<void>;
}

/** What the pull needs. */
export interface CustomerMapPullDeps {
  readonly source: CustomerMapSource;
  readonly rules: TrustRules;
  /** `rise`: a falling or reused serial is refused. `warn`: a falling one is applied with a warning (an unsigned file). */
  readonly serials: "rise" | "warn";
  /** The set's own record of the highest serial taken, or null when there is none to read. */
  readonly floor: SerialFloor | null;
  /** Apply a taken map; returns once the vault reads it started have ended. */
  readonly apply: (map: CustomerMap) => Promise<void>;
}

/** Refusals that mean the map's trust failed (logged as errors); the rest are warnings. */
const TRUST_FAILURES: ReadonlySet<CustomerMapRefusal> = new Set<CustomerMapRefusal>([
  "unsigned", "no_keys", "malformed_signature", "unknown_key", "bad_signature", "wrong_cell", "set_account",
  "serial_fell", "serial_reused",
]);

const DONE: Promise<void> = Promise.resolve();

/** The higher of two kept maps, or null. */
function higherOf(a: SeenMap | null, b: SeenMap | null): SeenMap | null {
  if (!a) return b;
  if (!b) return a;
  return a.serial >= b.serial ? a : b;
}

export class CustomerMapPull {
  private inForce: TakenMap | null = null;
  /** The highest map taken here: the serial and digest a new map is held to. */
  private highest: SeenMap | null = null;
  /** The last refusal logged (its code, problem and the read's digest), so a refused text is logged once. */
  private lastRefused: string | null = null;
  private running: Promise<PullResult> | null = null;

  constructor(private readonly deps: CustomerMapPullDeps) {}

  /** The map in force, once one is taken. */
  get current(): TakenMap | null {
    return this.inForce;
  }

  /**
   * The first map, read and checked before the server listens, then applied.
   *
   * @throws {CustomerMapRefused} When it cannot be read or is refused: nothing is applied.
   */
  async first(): Promise<PullResult> {
    const read = await this.deps.source.read();
    const taken = takeCustomerMap(read, this.deps.rules);
    await this.checkSerial(taken);
    return this.take(taken);
  }

  /** One read now. One at a time: a call while one runs gets that one's result. */
  check(): Promise<PullResult> {
    this.running ??= this.checkNow().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async checkNow(): Promise<PullResult> {
    let read: MapRead;
    try {
      read = await this.deps.source.read();
    } catch (err: unknown) {
      return this.refused(err, null);
    }
    if (this.inForce && customerMapDigest(read.map) === this.inForce.digest) {
      this.lastRefused = null;
      return { outcome: "unchanged", applying: DONE };
    }
    let taken: TakenMap;
    try {
      taken = takeCustomerMap(read, this.deps.rules);
      await this.checkSerial(taken);
    } catch (err: unknown) {
      return this.refused(err, read);
    }
    return this.take(taken);
  }

  /** Refuse a serial below the highest taken, or the same serial with other text (warn for an unsigned file). */
  private async checkSerial(taken: TakenMap): Promise<void> {
    const kept = this.deps.floor ? await this.deps.floor.read() : null;
    const highest = higherOf(kept, this.highest);
    if (!highest) return;
    const { serial } = taken.map;
    if (serial < highest.serial) {
      if (this.deps.serials === "warn") {
        warn("Customer map serial went down: applied all the same, as an unsigned map file is", {
          serial,
          previousSerial: highest.serial,
        });
        return;
      }
      throw new CustomerMapRefused("serial_fell", `its serial is lower than the highest taken (${highest.serial})`);
    }
    if (this.deps.serials === "rise" && serial === highest.serial && taken.digest !== highest.digest) {
      throw new CustomerMapRefused("serial_reused", `its serial is the one already taken (${highest.serial}), with other text`);
    }
  }

  /** Put a taken map in force and apply it: customers dropped at once, new ones read from their vaults. */
  private take(taken: TakenMap): PullResult {
    const previous = this.inForce?.map.serial;
    this.inForce = taken;
    this.highest = { serial: taken.map.serial, digest: taken.digest };
    this.lastRefused = null;
    info(previous === undefined ? "Customer map taken" : "Customer map changed: applying it", {
      serial: taken.map.serial,
      ...(previous === undefined ? {} : { previousSerial: previous }),
      source: this.deps.source.kind,
      signed: taken.kid !== null,
      ...(taken.kid ? { kid: taken.kid } : {}),
    });
    return { outcome: "applied", applying: this.deps.apply(taken.map) };
  }

  /** A refusal: the map in force is kept, and the refusal logged once for each refused text. */
  private refused(err: unknown, read: MapRead | null): PullResult {
    const refusal = err instanceof CustomerMapRefused
      ? err
      : new CustomerMapRefused("unreadable", "the map could not be read");
    const seen = `${refusal.code}:${refusal.problem}:${read ? customerMapDigest(`${read.map}\n${read.signature ?? ""}`) : ""}`;
    if (seen !== this.lastRefused) {
      this.lastRefused = seen;
      const log = TRUST_FAILURES.has(refusal.code) ? logError : warn;
      log(
        this.inForce
          ? "Customer map not reloaded: the last good map stays in force"
          : "Customer map not taken: no customer is served until a good map is read",
        {
          reason: refusal.code,
          problem: refusal.problem,
          source: this.deps.source.kind,
          ...(this.inForce ? { serial: this.inForce.map.serial } : {}),
        },
      );
    }
    return { outcome: "refused", applying: DONE };
  }
}

/** The map reading loop's handle. */
export interface CustomerMapWatcher {
  /** Run one round now: read the map (and apply it if it changed), then read due secrets. */
  check(): Promise<void>;
  /** Stop the loop. */
  stop(): void;
}

/**
 * Read the map, and read customers' due secrets, on their intervals.
 *
 * A map file is checked on the registry's tick (`CUSTOMER_MAP_RELOAD_SECONDS`),
 * as in v1.6.0. A map in the set's storage is read every
 * `CUSTOMER_MAP_REREAD_SECONDS`, and due secrets on the registry's tick.
 * Vault reads are not waited for before the next tick: the registry's one
 * queue reads each customer once at a time, healthy customers first.
 */
export function watchCustomerMap(
  settings: CustomerSettings,
  registry: CustomerRegistry,
  pull: CustomerMapPull,
): CustomerMapWatcher {
  async function readMap(): Promise<void> {
    const { applying } = await pull.check();
    await applying;
  }

  async function check(): Promise<void> {
    const { applying } = await pull.check();
    await Promise.all([applying, registry.refreshDue()]);
  }

  const timers: NodeJS.Timeout[] = [];
  if (settings.source === "file") {
    timers.push(setInterval(() => void check(), settings.reloadIntervalMs));
  } else {
    timers.push(setInterval(() => void readMap(), settings.rereadIntervalMs));
    timers.push(setInterval(() => void registry.refreshDue(), settings.reloadIntervalMs));
  }
  for (const timer of timers) timer.unref();

  return {
    check,
    stop: () => {
      for (const timer of timers) clearInterval(timer);
    },
  };
}
