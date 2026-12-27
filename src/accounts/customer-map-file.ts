/**
 * Reading the customer map file, and reloading it when it changes.
 *
 * The file is read whole, at most `CUSTOMER_MAP_MAX_BYTES`, and must be a
 * regular file. It is checked for a change every `CUSTOMER_MAP_RELOAD_SECONDS`
 * by comparing a digest of its content, which also catches a mounted volume
 * whose file is swapped by a link change. A changed map is checked whole
 * before it is applied; a map that fails the check, or a file that cannot be
 * read, leaves the last good map in force and is logged once (the problem's
 * field and rule, never the file's location or content). Each tick also reads
 * again the customer secrets that are about to expire.
 *
 * @module accounts/customer-map-file
 */

import crypto from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { info, warn } from "../utils/otel-logger.js";
import { CustomerMapError, parseCustomerMap, type CustomerMap } from "./customer-map.js";
import type { CustomerRegistry } from "./customer-registry.js";
import type { CustomerSettings } from "./customer-settings.js";

const UNREADABLE = "KD_CUSTOMER_MAP_FILE cannot be read: it is not there, or not a regular file";
const TOO_LARGE = "the file is larger than CUSTOMER_MAP_MAX_BYTES";

/** Read the map file's text at start-up. */
export function readCustomerMapFileSync(file: string, maxBytes: number): string {
  const path = resolve(file);
  let text: Buffer;
  try {
    const st = statSync(path);
    if (!st.isFile()) throw new Error("not a file");
    if (st.size > maxBytes) throw new CustomerMapError(TOO_LARGE);
    text = readFileSync(path);
  } catch (err: unknown) {
    throw err instanceof CustomerMapError ? err : new CustomerMapError(UNREADABLE);
  }
  if (text.length > maxBytes) throw new CustomerMapError(TOO_LARGE);
  return text.toString("utf8");
}

/** Read the map file's text on a reload tick. */
export async function readCustomerMapFile(file: string, maxBytes: number): Promise<string> {
  const path = resolve(file);
  let text: Buffer;
  try {
    const st = await stat(path);
    if (!st.isFile()) throw new Error("not a file");
    if (st.size > maxBytes) throw new CustomerMapError(TOO_LARGE);
    text = await readFile(path);
  } catch (err: unknown) {
    throw err instanceof CustomerMapError ? err : new CustomerMapError(UNREADABLE);
  }
  if (text.length > maxBytes) throw new CustomerMapError(TOO_LARGE);
  return text.toString("utf8");
}

/** Read and check the map at start-up; throws `CustomerMapError` so the server does not start. */
export function loadCustomerMap(settings: CustomerSettings): { map: CustomerMap; text: string } {
  const text = readCustomerMapFileSync(settings.mapFile, settings.mapMaxBytes);
  return { map: parseCustomerMap(text, settings.maxCustomers), text };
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
 * @param initialText - The text of the map applied at start-up.
 */
export function watchCustomerMap(
  settings: CustomerSettings,
  registry: CustomerRegistry,
  initialText: string,
): CustomerMapWatcher {
  let applied = digestOf(initialText);
  let refused: string | null = null;
  let lastProblem: string | null = null;
  let running = false;

  function report(problem: string): void {
    if (problem === lastProblem) return;
    lastProblem = problem;
    warn("Customer map not reloaded: the last good map stays in force", { problem });
  }

  async function reload(): Promise<void> {
    let text: string;
    try {
      text = await readCustomerMapFile(settings.mapFile, settings.mapMaxBytes);
    } catch (err: unknown) {
      report(problemOf(err));
      return;
    }
    const digest = digestOf(text);
    if (digest === applied) {
      lastProblem = null;
      return;
    }
    if (digest === refused) return;
    let map: CustomerMap;
    try {
      map = parseCustomerMap(text, settings.maxCustomers);
    } catch (err: unknown) {
      refused = digest;
      report(problemOf(err));
      return;
    }
    applied = digest;
    refused = null;
    lastProblem = null;
    info("Customer map changed: applying it", { serial: map.serial });
    await registry.applyMap(map);
  }

  async function check(): Promise<void> {
    if (running) return;
    running = true;
    try {
      await reload();
      await registry.refreshDue();
    } finally {
      running = false;
    }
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
