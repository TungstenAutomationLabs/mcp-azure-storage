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
 *   taken), so a restart cannot put back a map older than that record (on a
 *   tie this process's own wins). The record is unsigned, in the server's own
 *   account: taking a first map with no record is logged as a warning. The
 *   same serial with other text is refused, so a map cannot be swapped for
 *   another of its number.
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
  "unsigned", "no_keys", "malformed_signature", "unknown_key", "bad_signature", "wrong_cell", "too_old",
  "set_account", "serial_fell", "serial_reused",
]);

/**
 * Refusals a read between the host application's two writes can show (the
 * map is written, then its signature): no signature yet (`unsigned`, which is
 * only ever a refusal when one is required), or the old one (`bad_signature`).
 * Each is read again at once, then logged as a warning, and as an error once
 * a second check in a row ends the same way, whatever the pair.
 */
const WRITE_RACE: ReadonlySet<CustomerMapRefusal> = new Set<CustomerMapRefusal>(["unsigned", "bad_signature"]);

const DONE: Promise<void> = Promise.resolve();

/**
 * The highest of the set's kept record and this process's own highest, or
 * null. On a tie the process's own wins: what it took is what it holds the
 * next map to, so a record naming another text of that serial cannot let one in.
 */
function higherOf(kept: SeenMap | null, own: SeenMap | null): SeenMap | null {
  if (!kept) return own;
  if (!own) return kept;
  return kept.serial > own.serial ? kept : own;
}

/** A refusal, whatever was thrown. */
function refusalOf(err: unknown): CustomerMapRefused {
  return err instanceof CustomerMapRefused ? err : new CustomerMapRefused("unreadable", "the map could not be read");
}

/** What one read and check found. */
type Attempt =
  | { readonly kind: "unchanged" }
  | { readonly kind: "taken"; readonly taken: TakenMap; readonly kept: SeenMap | null }
  | { readonly kind: "refused"; readonly refusal: CustomerMapRefused; readonly read: MapRead | null };

export class CustomerMapPull {
  private inForce: TakenMap | null = null;
  /** The highest map taken here: the serial and digest a new map is held to. */
  private highest: SeenMap | null = null;
  /** The last refusal logged (its code, problem and the read's digest), so a refused text is logged once. */
  private lastRefused: string | null = null;
  /** How many checks in a row have ended in a write-race refusal (`WRITE_RACE`). */
  private raceRefusals = 0;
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
    const kept = await this.checkSerial(taken);
    return this.take(taken, kept);
  }

  /** One read now. One at a time: a call while one runs gets that one's result. */
  check(): Promise<PullResult> {
    this.running ??= this.checkNow().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async checkNow(): Promise<PullResult> {
    let attempt = await this.attempt();
    // The host application writes the map and its signature one after the
    // other: a read between the two finds no signature, or the old one. Both
    // are read once more at once before the pair is refused.
    if (attempt.kind === "refused" && WRITE_RACE.has(attempt.refusal.code)) attempt = await this.attempt();
    if (attempt.kind === "unchanged") {
      this.lastRefused = null;
      this.raceRefusals = 0;
      return { outcome: "unchanged", applying: DONE };
    }
    if (attempt.kind === "refused") return this.refused(attempt.refusal, attempt.read);
    return this.take(attempt.taken, attempt.kept);
  }

  /** Read the map and check it, without applying it or logging a refusal. */
  private async attempt(): Promise<Attempt> {
    let read: MapRead;
    try {
      read = await this.deps.source.read();
    } catch (err: unknown) {
      return { kind: "refused", refusal: refusalOf(err), read: null };
    }
    if (this.inForce && customerMapDigest(read.map) === this.inForce.digest) return { kind: "unchanged" };
    try {
      const taken = takeCustomerMap(read, this.deps.rules);
      const kept = await this.checkSerial(taken);
      return { kind: "taken", taken, kept };
    } catch (err: unknown) {
      return { kind: "refused", refusal: refusalOf(err), read };
    }
  }

  /**
   * Refuse a serial below the highest taken, or the same serial with other
   * text (warn for an unsigned file). Returns the set's kept record, if any.
   */
  private async checkSerial(taken: TakenMap): Promise<SeenMap | null> {
    const kept = this.deps.floor ? await this.deps.floor.read() : null;
    const highest = higherOf(kept, this.highest);
    if (!highest) return kept;
    const { serial } = taken.map;
    if (serial < highest.serial) {
      if (this.deps.serials === "warn") {
        warn("Customer map serial went down: applied all the same, as an unsigned map file is", {
          serial,
          previousSerial: highest.serial,
        });
        return kept;
      }
      throw new CustomerMapRefused("serial_fell", `its serial is lower than the highest taken (${highest.serial})`);
    }
    if (this.deps.serials === "rise" && serial === highest.serial && taken.digest !== highest.digest) {
      throw new CustomerMapRefused("serial_reused", `its serial is the one already taken (${highest.serial}), with other text`);
    }
    return kept;
  }

  /** Put a taken map in force and apply it: customers dropped at once, new ones read from their vaults. */
  private take(taken: TakenMap, kept: SeenMap | null): PullResult {
    const previous = this.inForce?.map.serial;
    this.inForce = taken;
    this.highest = { serial: taken.map.serial, digest: taken.digest };
    this.lastRefused = null;
    this.raceRefusals = 0;
    info(previous === undefined ? "Customer map taken" : "Customer map changed: applying it", {
      serial: taken.map.serial,
      ...(previous === undefined ? {} : { previousSerial: previous }),
      source: this.deps.source.kind,
      signed: taken.kid !== null,
      ...(taken.kid ? { kid: taken.kid } : {}),
    });
    if (previous === undefined && this.deps.floor && kept === null) {
      warn("Customer map taken with no record of the highest serial the set has taken: until the host application keeps one, a restart could take an older signed map", {
        serial: taken.map.serial,
        source: this.deps.source.kind,
      });
    }
    return { outcome: "applied", applying: this.deps.apply(taken.map) };
  }

  /**
   * A refusal: the map in force is kept, and the refusal logged once for each
   * refused text. A write-race refusal (no signature, or one that does not
   * verify) is logged as a warning the first time, since it may be a map read
   * between its two writes, and as an error once a second check in a row ends
   * the same way, whatever the pair: a writer who changes the pair before
   * every read cannot keep it a warning.
   */
  private refused(refusal: CustomerMapRefused, read: MapRead | null): PullResult {
    const seen = `${refusal.code}:${refusal.problem}:${read ? customerMapDigest(`${read.map}\n${read.signature ?? ""}`) : ""}`;
    const race = WRITE_RACE.has(refusal.code);
    this.raceRefusals = race ? this.raceRefusals + 1 : 0;
    const asError = race ? this.raceRefusals >= 2 : TRUST_FAILURES.has(refusal.code);
    // The same text is logged once; a write-race refusal once more, when it becomes an error.
    if (seen === this.lastRefused && !(race && this.raceRefusals === 2)) return { outcome: "refused", applying: DONE };
    this.lastRefused = seen;
    (asError ? logError : warn)(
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

  // None of these rejects; the catch makes sure a rejection can never escape a timer.
  const ignore = () => undefined;
  const timers: NodeJS.Timeout[] = [];
  if (settings.source === "file") {
    timers.push(setInterval(() => void check().catch(ignore), settings.reloadIntervalMs));
  } else {
    timers.push(setInterval(() => void readMap().catch(ignore), settings.rereadIntervalMs));
    timers.push(setInterval(() => void registry.refreshDue().catch(ignore), settings.reloadIntervalMs));
  }
  for (const timer of timers) timer.unref();

  return {
    check,
    stop: () => {
      for (const timer of timers) clearInterval(timer);
    },
  };
}
