/**
 * Reading the customer map file, and reloading it when it changes.
 *
 * The file must be a regular file (checked before it is opened, so a FIFO is
 * never opened) and is read asynchronously through one handle, at most
 * `CUSTOMER_MAP_MAX_BYTES` (a file that grows while it is read is refused,
 * never read whole). It is checked for a change every
 * `CUSTOMER_MAP_RELOAD_SECONDS` by comparing a digest of its content, which
 * also catches a mounted volume whose file is swapped by a link change. A
 * changed map is checked whole before it is applied; a map that fails the
 * check, or a file that cannot be read, leaves the last good map in force and
 * is logged once (the problem's field and rule, never the file's location or
 * content). Each tick also reads again the customer secrets that are due.
 *
 * A map whose serial is lower than the one applied is applied, with a
 * warning: this release does not yet require serials to rise (a later
 * release, which signs the map, does).
 *
 * @module accounts/customer-map-file
 */

import crypto from "node:crypto";
import { open, stat, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import { info, warn } from "../utils/otel-logger.js";
import { CustomerMapError, parseCustomerMap, type CustomerMap } from "./customer-map.js";
import type { CustomerRegistry } from "./customer-registry.js";
import type { CustomerSettings } from "./customer-settings.js";

const UNREADABLE = "KD_CUSTOMER_MAP_FILE cannot be read: it is not there, or not a regular file";
const TOO_LARGE = "the file is larger than CUSTOMER_MAP_MAX_BYTES";

/** The size of each read from the map file. */
const READ_CHUNK_BYTES = 65_536;

/**
 * Read the map file's text, at most `maxBytes`, without blocking the event
 * loop. The path is checked to be a regular file before it is opened (a FIFO
 * or a device is refused, never opened), then read through one handle.
 *
 * @throws {CustomerMapError} When it is missing, not a regular file, or larger than `maxBytes`.
 */
export async function readCustomerMapFile(file: string, maxBytes: number): Promise<string> {
  const path = resolve(file);
  let handle: FileHandle;
  try {
    const before = await stat(path);
    if (!before.isFile()) throw new CustomerMapError(UNREADABLE);
    if (before.size > maxBytes) throw new CustomerMapError(TOO_LARGE);
    handle = await open(path, "r");
  } catch (err: unknown) {
    throw err instanceof CustomerMapError ? err : new CustomerMapError(UNREADABLE);
  }
  try {
    let regular: boolean;
    let size: number;
    try {
      const st = await handle.stat();
      regular = st.isFile();
      size = st.size;
    } catch {
      throw new CustomerMapError(UNREADABLE);
    }
    if (!regular) throw new CustomerMapError(UNREADABLE);
    if (size > maxBytes) throw new CustomerMapError(TOO_LARGE);

    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(READ_CHUNK_BYTES);
      let n: number;
      try {
        ({ bytesRead: n } = await handle.read(chunk, 0, chunk.length, null));
      } catch {
        throw new CustomerMapError(UNREADABLE);
      }
      if (n === 0) break;
      total += n;
      if (total > maxBytes) throw new CustomerMapError(TOO_LARGE);
      chunks.push(chunk.subarray(0, n));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** Read and check the map at start-up; rejects with `CustomerMapError` so the server does not start. */
export async function loadCustomerMap(settings: CustomerSettings): Promise<{ map: CustomerMap; text: string }> {
  const text = await readCustomerMapFile(settings.mapFile, settings.mapMaxBytes);
  return { map: parseCustomerMap(text, settings.maxCustomers, settings.storagePrefix), text };
}

/** The reload loop's handle. */
export interface CustomerMapWatcher {
  /** Run one tick now: reload the map if it changed, then read due secrets. */
  check(): Promise<void>;
  /** Stop the loop. */
  stop(): void;
}

/** SHA-256 of a map's text, to tell when it changes. */
function digestOf(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/** The message of a map problem, safe to log (it names fields and rules only). */
function problemOf(err: unknown): string {
  return err instanceof CustomerMapError ? err.message : "The customer map is refused: it could not be checked";
}

/**
 * Check the map every reload interval and apply it when it changes.
 *
 * @param settings    - The customer map settings.
 * @param registry    - The registry to apply maps to.
 * @param initial     - The map applied at start-up, and its text.
 */
export function watchCustomerMap(
  settings: CustomerSettings,
  registry: CustomerRegistry,
  initial: { map: CustomerMap; text: string },
): CustomerMapWatcher {
  let applied = digestOf(initial.text);
  let appliedSerial = initial.map.serial;
  let refused: string | null = null;
  let lastProblem: string | null = null;
  let reading = false;

  function report(problem: string): void {
    if (problem === lastProblem) return;
    lastProblem = problem;
    warn("Customer map not reloaded: the last good map stays in force", { problem });
  }

  /**
   * Reload the map if it changed. Returns the reads that applying it started,
   * if any, without waiting for them (wrapped, so awaiting this does not).
   * One reload at a time: a tick that finds one running skips the file.
   */
  async function reload(): Promise<{ applying: Promise<void> } | null> {
    if (reading) return null;
    reading = true;
    try {
      let text: string;
      try {
        text = await readCustomerMapFile(settings.mapFile, settings.mapMaxBytes);
      } catch (err: unknown) {
        report(problemOf(err));
        return null;
      }
      const digest = digestOf(text);
      if (digest === applied) {
        lastProblem = null;
        return null;
      }
      if (digest === refused) return null;
      let map: CustomerMap;
      try {
        map = parseCustomerMap(text, settings.maxCustomers, settings.storagePrefix);
      } catch (err: unknown) {
        refused = digest;
        report(problemOf(err));
        return null;
      }
      if (map.serial < appliedSerial) {
        warn("Customer map serial went down: applied all the same in this release", {
          serial: map.serial,
          previousSerial: appliedSerial,
        });
      }
      applied = digest;
      appliedSerial = map.serial;
      refused = null;
      lastProblem = null;
      info("Customer map changed: applying it", { serial: map.serial });
      // Applying drops customers at once; it does not wait for the vault reads.
      return { applying: registry.applyMap(map) };
    } finally {
      reading = false;
    }
  }

  async function check(): Promise<void> {
    // Vault reads are not waited for before the next tick: the registry's one
    // queue reads each customer once at a time, healthy customers first.
    const reloaded = await reload();
    await Promise.all([reloaded?.applying, registry.refreshDue()]);
  }

  const timer = setInterval(() => {
    void check();
  }, settings.reloadIntervalMs);
  timer.unref();

  return {
    check,
    stop: () => clearInterval(timer),
  };
}
