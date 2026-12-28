/**
 * Reading the customer map from a file the deployment mounts (the file
 * source, `CUSTOMER_MAP_FILE`, the default).
 *
 * The file must be a regular file (checked before it is opened, so a FIFO is
 * never opened) and is read asynchronously through one handle, at most
 * `CUSTOMER_MAP_MAX_BYTES` (a file that grows while it is read is refused,
 * never read whole). When signed maps are required of the file
 * (`CUSTOMER_MAP_PUBLIC_KEYS` set), its signature is read from the file
 * beside it, `<file>.jws`, by the same rules; without public keys the
 * signature file is not read, and the map is trusted as the deployment that
 * mounts it is (as in v1.6.0). The map is read again every
 * `CUSTOMER_MAP_RELOAD_SECONDS` (accounts/customer-map-pull). Messages name
 * the setting and the rule, never the file's location or content.
 *
 * @module accounts/customer-map-file
 */

import { open, stat, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import { CustomerMapError } from "./customer-map.js";
import type { CustomerMapSource } from "./customer-map-pull.js";
import { CustomerMapRefused, type MapRead } from "./customer-map-trust.js";
import type { CustomerSettings } from "./customer-settings.js";

const UNREADABLE = "CUSTOMER_MAP_FILE cannot be read: it is not there, or not a regular file";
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

/**
 * The map file and, when `withSignature`, its signature in `<file>.jws`. A
 * signature file that is not there (or not a regular file) gives no
 * signature, which the trust check then refuses as unsigned; one larger than
 * `CUSTOMER_MAP_MAX_BYTES` is refused as unreadable.
 *
 * @param settings      - The customer map settings (the file and the byte limit).
 * @param withSignature - Whether to read the signature beside the map.
 */
export function fileMapSource(settings: CustomerSettings, withSignature: boolean): CustomerMapSource {
  return {
    kind: "file",
    async read(): Promise<MapRead> {
      try {
        const map = await readCustomerMapFile(settings.mapFile, settings.mapMaxBytes);
        let signature: string | null = null;
        if (withSignature) {
          try {
            signature = await readCustomerMapFile(`${settings.mapFile}.jws`, settings.mapMaxBytes);
          } catch (err: unknown) {
            if (!(err instanceof CustomerMapError) || err.problem !== UNREADABLE) throw err;
          }
        }
        return { map, signature };
      } catch (err: unknown) {
        throw new CustomerMapRefused("unreadable", err instanceof CustomerMapError ? err.problem : UNREADABLE);
      }
    },
  };
}
