/**
 * Integration test of the set-storage source against Azurite: the real Azure
 * SDK reads the map and its signature from the server's own account, bounded
 * in bytes; a signed map is taken and applied, a customer added and one
 * removed with no restart, and the set's record of the highest serial taken
 * is respected. The containers are this run's own (the source takes its names
 * as a parameter) and are deleted afterwards.
 *
 * Prerequisites: Azurite running and the CI environment (see ci.yml);
 * run with `npm run test:integration`.
 */

import { BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import {
  BlobTooLargeError,
  serverAccountBlobReader,
  setStorageFloor,
  setStorageMapSource,
  type SetStorageNames,
} from "../../src/accounts/customer-map-blob.js";
import { CustomerMapPull } from "../../src/accounts/customer-map-pull.js";
import { customerMapDigest, trustRulesFor } from "../../src/accounts/customer-map-trust.js";
import { CustomerRegistry } from "../../src/accounts/customer-registry.js";
import { getStorageConfig } from "../../src/config.js";
import { A, B, SERVER_KEY, fakeReader, mapEntry, mapText, standardVaults, testSettings } from "../helpers/customer-fixtures.js";
import { TEST_CELL, keysOf, makeSigner, signMap } from "../helpers/map-signing.js";

const SKIP = !process.env.TEST_INTEGRATION;

describe.skipIf(SKIP)("customer map from the set's storage (Azurite)", () => {
  const run = Date.now();
  const names: SetStorageNames = {
    container: `test-kdmap-${run}`,
    map: "map.json",
    signature: "map.json.jws",
    seenContainer: `test-kdseen-${run}`,
  };
  const signer = makeSigner();
  let service: BlobServiceClient;

  const put = async (container: string, blob: string, text: string) => {
    const body = Buffer.from(text, "utf8");
    await service.getContainerClient(container).getBlockBlobClient(blob).upload(body, body.length);
  };

  beforeAll(async () => {
    const credential = new StorageSharedKeyCredential(
      process.env.AZURE_STORAGE_ACCOUNT_NAME!,
      process.env.AZURE_STORAGE_ACCOUNT_KEY!,
    );
    service = new BlobServiceClient(process.env.AZURE_BLOB_SERVICE_URL!, credential);
    await service.getContainerClient(names.container).createIfNotExists();
    await service.getContainerClient(names.seenContainer).createIfNotExists();
  });

  afterAll(async () => {
    for (const container of [names.container, names.seenContainer]) {
      try {
        await service.getContainerClient(container).deleteIfExists();
      } catch {
        /* best-effort cleanup */
      }
    }
  });

  it("reads a blob's text, null for a missing blob or container, and an empty text for an empty blob", async () => {
    const reader = serverAccountBlobReader(getStorageConfig(), 1024, 10_000);
    await put(names.container, "hello.txt", "caf\u00e9");
    await put(names.container, "empty.txt", "");
    expect(await reader.read(names.container, "hello.txt")).toBe("caf\u00e9");
    expect(await reader.read(names.container, "empty.txt")).toBe("");
    expect(await reader.read(names.container, "missing.txt")).toBeNull();
    expect(await reader.read(`test-kdnone-${run}`, "map.json")).toBeNull();
  });

  it("refuses a blob longer than the limit, and reads one exactly at it", async () => {
    const reader = serverAccountBlobReader(getStorageConfig(), 2048, 10_000);
    await put(names.container, "big.txt", "x".repeat(2049));
    await put(names.container, "fits.txt", "y".repeat(2048));
    await expect(reader.read(names.container, "big.txt")).rejects.toBeInstanceOf(BlobTooLargeError);
    expect(await reader.read(names.container, "fits.txt")).toBe("y".repeat(2048));
  });

  it("takes a signed map, then a customer added and one removed with no restart, refusing a serial below the set's", async () => {
    const settings = testSettings({ source: "set-storage", publicKeys: keysOf(signer), cellId: TEST_CELL });
    const blobs = serverAccountBlobReader(getStorageConfig(), settings.mapMaxBytes, 10_000);
    const registry = new CustomerRegistry({
      settings,
      reader: fakeReader(standardVaults()),
      baseConfig: getStorageConfig,
      serverKey: () => SERVER_KEY,
    });
    const pull = new CustomerMapPull({
      source: setStorageMapSource(blobs, names),
      rules: trustRulesFor(settings, getStorageConfig().accountName),
      serials: "rise",
      floor: setStorageFloor(blobs, TEST_CELL, names),
      apply: (map) => registry.applyMap(map),
    });
    const publish = async (text: string) => {
      await put(names.container, names.signature, signMap(text, signer));
      await put(names.container, names.map, text);
    };
    const reread = async () => {
      const result = await pull.check();
      await result.applying;
      return result.outcome;
    };

    await publish(mapText([mapEntry(A)], 1));
    expect(await reread()).toBe("applied");
    expect(registry.match(A.apiKey)?.config.accountName).toBe(A.account);

    await publish(mapText([mapEntry(B)], 2));
    expect(await reread()).toBe("applied");
    expect(registry.match(A.apiKey)).toBeNull();
    expect(registry.match(B.apiKey)?.config.accountName).toBe(B.account);

    // The host application has taken serial 5 since: serial 3 is below it.
    await put(names.seenContainer, `${TEST_CELL}.json`, JSON.stringify({
      serial: 5, digest: customerMapDigest(mapText([mapEntry(B)], 5)), kid: signer.kid,
    }));
    await publish(mapText([mapEntry(A), mapEntry(B)], 3));
    expect(await reread()).toBe("refused");
    expect(registry.match(A.apiKey)).toBeNull();

    await publish(mapText([mapEntry(A), mapEntry(B)], 6));
    expect(await reread()).toBe("applied");
    expect(registry.match(A.apiKey)?.config.accountName).toBe(A.account);
  });
});
