/**
 * Reading the map from the set's own storage: the server's own account, its
 * own address and credential; every read bounded in bytes and time; a blob
 * that is not there told apart from one that cannot be read; and the set's
 * record of the highest serial taken, read and checked.
 */

import { PassThrough, Readable } from "node:stream";

const sdk = vi.hoisted(() => ({
  constructed: [] as Array<{ url: string; credential: unknown }>,
  downloads: [] as Array<{ container: string; blob: string; offset: number; count: number; signal: unknown }>,
  /** What the next download does: a body's text, a stream, or an error with a status. */
  next: null as null | ((container: string, blob: string) => Promise<{ readableStreamBody?: NodeJS.ReadableStream }>),
}));

vi.mock("@azure/storage-blob", async (importOriginal) => {
  const original = await importOriginal<typeof import("@azure/storage-blob")>();
  class BlobServiceClient {
    constructor(url: string, credential: unknown) {
      sdk.constructed.push({ url, credential });
    }
    getContainerClient(container: string) {
      return {
        getBlobClient: (blob: string) => ({
          download: (offset: number, count: number, options: { abortSignal?: unknown }) => {
            sdk.downloads.push({ container, blob, offset, count, signal: options?.abortSignal });
            return sdk.next!(container, blob);
          },
        }),
      };
    }
  }
  return { ...original, BlobServiceClient };
});

import {
  BlobTooLargeError,
  SET_STORAGE_NAMES,
  boundedText,
  serverAccountBlobReader,
  setStorageFloor,
  setStorageMapSource,
} from "../../src/accounts/customer-map-blob.js";
import { CustomerMapRefused, customerMapDigest } from "../../src/accounts/customer-map-trust.js";
import { getStorageConfig, type StorageConfig } from "../../src/config.js";
import { fakeBlobs } from "../helpers/customer-fixtures.js";
import { storageIdentityCredential } from "../../src/utils/identity-credential.js";

const config: StorageConfig = {
  ...getStorageConfig(),
  accountName: "setaccount1",
  blobServiceUrl: "http://127.0.0.1:10000/setaccount1",
};

const body = (text: string) => async () => ({ readableStreamBody: Readable.from([Buffer.from(text, "utf8")]) });
const status = (code: number) => async () => {
  throw Object.assign(new Error(`status ${code} from https://setaccount1.blob.core.windows.net/kd-customer-map`), { statusCode: code });
};

beforeEach(() => {
  sdk.constructed.length = 0;
  sdk.downloads.length = 0;
  sdk.next = null;
});

describe("serverAccountBlobReader", () => {
  it("reads with the server's own address and credential, asking for the limit and one byte more", async () => {
    sdk.next = body('{"version":1}');
    const reader = serverAccountBlobReader(config, 1024, 5000);
    expect(await reader.read("kd-customer-map", "map.json")).toBe('{"version":1}');
    expect(sdk.constructed).toHaveLength(1);
    expect(sdk.constructed[0].url).toBe("http://127.0.0.1:10000/setaccount1");
    expect((sdk.constructed[0].credential as { accountName: string }).accountName).toBe("setaccount1");
    expect(sdk.downloads[0]).toMatchObject({ container: "kd-customer-map", blob: "map.json", offset: 0, count: 1025 });
    expect(sdk.downloads[0].signal).toBeInstanceOf(AbortSignal);
  });

  it("stops a download that does not answer after CUSTOMER_MAP_READ_TIMEOUT_MS", async () => {
    sdk.next = () => new Promise((_resolve, reject) => {
      const signal = sdk.downloads[sdk.downloads.length - 1].signal as AbortSignal;
      signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
    const reader = serverAccountBlobReader(config, 1024, 50);
    const started = Date.now();
    await expect(reader.read("a", "b")).rejects.toThrow(/aborted/);
    expect(Date.now() - started).toBeLessThan(2000);
    expect((sdk.downloads[0].signal as AbortSignal).aborted).toBe(true);
  });

  it("with managed identity and no key, reads with the server's one identity credential", async () => {
    sdk.next = body('{"version":1}');
    const identityConfig: StorageConfig = { ...config, accountKey: "", useManagedIdentity: true };
    const reader = serverAccountBlobReader(identityConfig, 1024, 5000);
    expect(await reader.read("kd-customer-map", "map.json")).toBe('{"version":1}');
    expect(sdk.constructed).toHaveLength(1);
    expect(sdk.constructed[0].credential).toBe(storageIdentityCredential());
  });

  it("makes its client once", async () => {
    sdk.next = body("x");
    const reader = serverAccountBlobReader(config, 1024, 5000);
    await reader.read("a", "b");
    await reader.read("a", "c");
    expect(sdk.constructed).toHaveLength(1);
  });

  it("gives null for a blob or container that is not there, and an empty text for an empty blob", async () => {
    const reader = serverAccountBlobReader(config, 1024, 5000);
    sdk.next = status(404);
    expect(await reader.read("a", "b")).toBeNull();
    sdk.next = status(416);
    expect(await reader.read("a", "b")).toBe("");
  });

  it("passes on any other failure", async () => {
    const reader = serverAccountBlobReader(config, 1024, 5000);
    sdk.next = status(403);
    await expect(reader.read("a", "b")).rejects.toThrow(/403/);
  });

  it("refuses a blob longer than the limit without reading it whole", async () => {
    const reader = serverAccountBlobReader(config, 10, 5000);
    sdk.next = body("x".repeat(11));
    await expect(reader.read("a", "b")).rejects.toBeInstanceOf(BlobTooLargeError);
    sdk.next = body("x".repeat(10));
    expect(await reader.read("a", "b")).toBe("x".repeat(10));
  });
});

describe("boundedText", () => {
  it("stops a body that does not end within the time allowed", async () => {
    const stalled = new PassThrough();
    stalled.write("partial");
    await expect(boundedText(stalled, 1024, AbortSignal.timeout(50))).rejects.toThrow(/CUSTOMER_MAP_READ_TIMEOUT_MS/);
  });

  it("joins chunks as UTF-8 text, a character split across two chunks included", async () => {
    const chunks = [Buffer.from([0x63, 0x61, 0x66, 0xc3]), Buffer.from([0xa9])];
    const text = await boundedText(Readable.from(chunks), 1024, AbortSignal.timeout(5000));
    expect(text).toBe("caf\u00e9");
  });
});

describe("setStorageMapSource", () => {
  const { container, map, signature } = SET_STORAGE_NAMES;

  it("reads kd-customer-map/map.json and map.json.jws", async () => {
    const blobs = fakeBlobs({ [container]: { [map]: "MAP", [signature]: "SIG" } });
    expect(await setStorageMapSource(blobs).read()).toEqual({ map: "MAP", signature: "SIG" });
    expect(blobs.reads).toEqual([{ container, blob: map }, { container, blob: signature }]);
    expect(setStorageMapSource(blobs).kind).toBe("set-storage");
  });

  it("gives no signature when there is none beside the map", async () => {
    const blobs = fakeBlobs({ [container]: { [map]: "MAP" } });
    expect(await setStorageMapSource(blobs).read()).toEqual({ map: "MAP", signature: null });
  });

  it("refuses as unreadable when there is no map, without reading a signature", async () => {
    const blobs = fakeBlobs({});
    const err = await setStorageMapSource(blobs).read().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CustomerMapRefused);
    expect((err as CustomerMapRefused).code).toBe("unreadable");
    expect((err as Error).message).toContain("holds no map (kd-customer-map/map.json)");
    expect(blobs.reads).toHaveLength(1);
  });

  it("refuses as unreadable when a read fails, without the failure's text", async () => {
    const blobs = fakeBlobs({ [container]: { [map]: "MAP", [signature]: new Error("https://setaccount1.blob.core.windows.net/x") } });
    const err = (await setStorageMapSource(blobs).read().catch((e: unknown) => e)) as CustomerMapRefused;
    expect(err.code).toBe("unreadable");
    expect(err.message).not.toContain("setaccount1");
  });

  it("refuses as unreadable a map or signature larger than CUSTOMER_MAP_MAX_BYTES", async () => {
    const blobs = fakeBlobs({ [container]: { [map]: new BlobTooLargeError() } });
    const err = (await setStorageMapSource(blobs).read().catch((e: unknown) => e)) as CustomerMapRefused;
    expect(err.code).toBe("unreadable");
    expect(err.message).toContain("CUSTOMER_MAP_MAX_BYTES");
  });
});

describe("setStorageFloor", () => {
  const { seenContainer } = SET_STORAGE_NAMES;
  const digest = customerMapDigest("a map");
  const kid = "k".repeat(43);

  it("reads kd-customer-map-seen/<cell id>.json: its serial and digest", async () => {
    const blobs = fakeBlobs({ [seenContainer]: { "c_test_set.json": JSON.stringify({ serial: 9, digest, kid }) } });
    expect(await setStorageFloor(blobs, "c_test_set").read()).toEqual({ serial: 9, digest });
    expect(blobs.reads).toEqual([{ container: seenContainer, blob: "c_test_set.json" }]);
  });

  it("accepts the record of an unsigned map (kid null)", async () => {
    const blobs = fakeBlobs({ [seenContainer]: { "c_test_set.json": JSON.stringify({ serial: 2, digest, kid: null }) } });
    expect(await setStorageFloor(blobs, "c_test_set").read()).toEqual({ serial: 2, digest });
  });

  it("gives no floor when none is kept", async () => {
    expect(await setStorageFloor(fakeBlobs({}), "c_test_set").read()).toBeNull();
  });

  it.each([
    ["not JSON", "nope"],
    ["null", "null"],
    ["no serial", JSON.stringify({ digest, kid })],
    ["a serial of 0", JSON.stringify({ serial: 0, digest, kid })],
    ["a fractional serial", JSON.stringify({ serial: 1.5, digest, kid })],
    ["a short digest", JSON.stringify({ serial: 1, digest: "abc", kid })],
    ["a bad kid", JSON.stringify({ serial: 1, digest, kid: "../x" })],
  ])("refuses a record that is %s", async (_why, text) => {
    const blobs = fakeBlobs({ [seenContainer]: { "c_test_set.json": text } });
    const err = (await setStorageFloor(blobs, "c_test_set").read().catch((e: unknown) => e)) as CustomerMapRefused;
    expect(err).toBeInstanceOf(CustomerMapRefused);
    expect(err.code).toBe("unreadable");
  });

  it("refuses when the record cannot be read", async () => {
    const blobs = fakeBlobs({ [seenContainer]: { "c_test_set.json": new Error("down") } });
    const err = (await setStorageFloor(blobs, "c_test_set").read().catch((e: unknown) => e)) as CustomerMapRefused;
    expect(err.code).toBe("unreadable");
  });
});
