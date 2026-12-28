/**
 * Reading the customer map from the set's own storage (the set-storage
 * source, `CUSTOMER_MAP_SOURCE=set-storage`).
 *
 * The host application keeps the map, and its signature beside it, in the
 * server's own storage account (`AZURE_STORAGE_ACCOUNT_NAME`, the set's
 * account): `map.json` and `map.json.jws` in the container `kd-customer-map`.
 * Whoever may write that container changes the map with no deploy and no
 * restart, which is why a map read from it must be signed. The server reads
 * both with its own account's credential (its shared key, or its managed
 * identity with `AZURE_USE_MANAGED_IDENTITY=true`), as it reaches that account
 * for any tool, and at the address it uses for it (`AZURE_BLOB_SERVICE_URL`
 * when set).
 *
 * The host application also keeps the highest serial the set has taken, in
 * the container `kd-customer-map-seen` (`<cell id>.json`: the serial, the
 * map's SHA-512 digest and the key that signed it; no customer's id or
 * name). The server reads it, never writes it, so the serial it takes never
 * falls below the set's record, whatever it did before a restart. The record
 * is unsigned and only as safe as the account: whoever can write the account
 * can delete it (see accounts/customer-map-pull).
 *
 * Every read is bounded at `CUSTOMER_MAP_MAX_BYTES` (only that many bytes and
 * one more are asked for; a longer answer is refused) and at
 * `CUSTOMER_MAP_READ_TIMEOUT_MS`. Messages name the container and the blob
 * (fixed names), never the account, an address or what was read.
 *
 * @module accounts/customer-map-blob
 */

import type { Readable } from "node:stream";
import { BlobServiceClient } from "@azure/storage-blob";
import { getCredential, getServiceUrl, type StorageConfig } from "../config.js";
import type { CustomerMapSource, SeenMap, SerialFloor } from "./customer-map-pull.js";
import { CustomerMapRefused, type MapRead } from "./customer-map-trust.js";

/** Where the set keeps its map and the highest serial it has taken: the names the host application writes. */
export const SET_STORAGE_NAMES = Object.freeze({
  container: "kd-customer-map",
  map: "map.json",
  signature: "map.json.jws",
  seenContainer: "kd-customer-map-seen",
});

/** The names a set-storage source reads (`SET_STORAGE_NAMES`; tests may read others). */
export type SetStorageNames = typeof SET_STORAGE_NAMES;

/** Reads one blob's text from the server's own account. */
export interface BlobTextReader {
  /**
   * The blob's text, or null when the blob or its container is not there.
   *
   * @throws {BlobTooLargeError} When it is longer than the byte limit.
   * @throws {Error} When it cannot be read.
   */
  read(container: string, blob: string): Promise<string | null>;
}

/** A blob longer than `CUSTOMER_MAP_MAX_BYTES`. */
export class BlobTooLargeError extends Error {
  constructor() {
    super("The blob is larger than CUSTOMER_MAP_MAX_BYTES");
    this.name = "BlobTooLargeError";
  }
}

/** A stream's bytes as UTF-8 text, refused once it passes `maxBytes`, and stopped when `signal` aborts. */
export async function boundedText(body: Readable, maxBytes: number, signal: AbortSignal): Promise<string> {
  const stop = () => body.destroy(new Error("The read took longer than CUSTOMER_MAP_READ_TIMEOUT_MS"));
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of body) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += bytes.length;
      if (total > maxBytes) {
        body.destroy();
        throw new BlobTooLargeError();
      }
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** The HTTP status of an Azure SDK error, if it has one. */
function statusOf(err: unknown): number | undefined {
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" ? status : undefined;
}

/**
 * A reader of the server's own account: its blob address and credential, as
 * the tools reach it. The client is made on first use.
 *
 * @param config    - The server's own account (never a customer's).
 * @param maxBytes  - The most bytes one blob may hold (`CUSTOMER_MAP_MAX_BYTES`).
 * @param timeoutMs - The longest one read may take (`CUSTOMER_MAP_READ_TIMEOUT_MS`).
 */
export function serverAccountBlobReader(config: StorageConfig, maxBytes: number, timeoutMs: number): BlobTextReader {
  let service: BlobServiceClient | null = null;

  async function client(): Promise<BlobServiceClient> {
    service ??= new BlobServiceClient(getServiceUrl(config, "blob"), await getCredential(config));
    return service;
  }

  return {
    async read(container, blob) {
      const signal = AbortSignal.timeout(timeoutMs);
      const blobClient = (await client()).getContainerClient(container).getBlobClient(blob);
      let body: NodeJS.ReadableStream | undefined;
      try {
        // Only the limit and one byte more are asked for: a longer blob is never read whole.
        ({ readableStreamBody: body } = await blobClient.download(0, maxBytes + 1, { abortSignal: signal }));
      } catch (err: unknown) {
        const status = statusOf(err);
        if (status === 404) return null;
        // An empty blob has no first byte to start a range at.
        if (status === 416) return "";
        throw err;
      }
      return body ? boundedText(body as Readable, maxBytes, signal) : "";
    },
  };
}

/** The map and its signature from the set's own storage. */
export function setStorageMapSource(blobs: BlobTextReader, names: SetStorageNames = SET_STORAGE_NAMES): CustomerMapSource {
  const where = `${names.container}/${names.map}`;
  return {
    kind: "set-storage",
    async read(): Promise<MapRead> {
      let map: string | null;
      let signature: string | null;
      try {
        map = await blobs.read(names.container, names.map);
        signature = map === null ? null : await blobs.read(names.container, names.signature);
      } catch (err: unknown) {
        throw new CustomerMapRefused(
          "unreadable",
          err instanceof BlobTooLargeError
            ? `the map or its signature is larger than CUSTOMER_MAP_MAX_BYTES (${names.container})`
            : `the server's own account did not give the map (${where})`,
        );
      }
      if (map === null) throw new CustomerMapRefused("unreadable", `the server's own account holds no map (${where})`);
      return { map, signature };
    },
  };
}

/** A kept record, checked: null when it is not one the host application writes. */
function seenOf(text: string): SeenMap | null {
  try {
    const value = JSON.parse(text) as { serial?: unknown; digest?: unknown; kid?: unknown } | null;
    if (!value || typeof value !== "object") return null;
    if (typeof value.serial !== "number" || !Number.isInteger(value.serial) || value.serial < 1) return null;
    if (typeof value.digest !== "string" || !/^[0-9a-f]{128}$/.test(value.digest)) return null;
    if (value.kid !== null && (typeof value.kid !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.kid))) return null;
    return { serial: value.serial, digest: value.digest };
  } catch {
    return null;
  }
}

/**
 * The highest serial the set has taken, as the host application keeps it
 * (`kd-customer-map-seen/<cell id>.json`), read only. None kept yet gives no
 * floor; one that cannot be read, or that is not the host application's
 * record, refuses the map (no map is taken against a serial that cannot be
 * seen, and none can be put back by spoiling the record).
 */
export function setStorageFloor(
  blobs: BlobTextReader,
  cellId: string,
  names: SetStorageNames = SET_STORAGE_NAMES,
): SerialFloor {
  return {
    async read(): Promise<SeenMap | null> {
      let text: string | null;
      try {
        text = await blobs.read(names.seenContainer, `${cellId}.json`);
      } catch {
        throw new CustomerMapRefused(
          "unreadable",
          `the highest serial the set has taken cannot be read (${names.seenContainer})`,
        );
      }
      if (text === null) return null;
      const seen = seenOf(text);
      if (!seen) {
        throw new CustomerMapRefused(
          "unreadable",
          `the record of the highest serial the set has taken is not one the host application writes (${names.seenContainer})`,
        );
      }
      return seen;
    },
  };
}
