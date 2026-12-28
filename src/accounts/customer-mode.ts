/**
 * Start serving several customers' storage accounts from one server.
 *
 * Called once at start-up when the settings name a customer map
 * (accounts/customer-settings). The server's own account
 * (`AZURE_STORAGE_ACCOUNT_NAME`, its key and `MCP_API_KEY`) is configured and
 * served as without a map, whatever happens to the map.
 *
 * - **From a file** (`CUSTOMER_MAP_FILE`, the default): the map is read and
 *   checked before the server listens, and a map that fails stops the
 *   server, as a missing account setting does (as in v1.6.0).
 * - **From the set's storage** (`CUSTOMER_MAP_SOURCE=set-storage`): the map is
 *   read before the server listens too, but one that cannot be read or is
 *   refused does not stop it: the server's own account (which the host
 *   application needs to write the map at all) stays served, no customer is
 *   served, and the map is read again every `CUSTOMER_MAP_REREAD_SECONDS`
 *   until a good one is taken.
 *
 * Each customer's secrets are then read from its own vault in the background.
 *
 * @module accounts/customer-mode
 */

import { getStorageConfig } from "../config.js";
import { warn } from "../utils/otel-logger.js";
import { serverAccountBlobReader, setStorageFloor, setStorageMapSource, type BlobTextReader } from "./customer-map-blob.js";
import { fileMapSource } from "./customer-map-file.js";
import { CustomerMapPull, watchCustomerMap, type CustomerMapWatcher } from "./customer-map-pull.js";
import { trustRulesFor } from "./customer-map-trust.js";
import { CustomerRegistry } from "./customer-registry.js";
import type { CustomerSettings } from "./customer-settings.js";
import type { OldSettingName } from "./setting-names.js";
import { createKeyVaultSecretReader, type SecretReader } from "./vault-secrets.js";

/** The running customer map feature. */
export interface CustomerMode {
  readonly registry: CustomerRegistry;
  readonly pull: CustomerMapPull;
  readonly watcher: CustomerMapWatcher;
  /** How many customers the start-up map names (0 when none was taken). */
  readonly mappedCustomers: number;
  /** Stop reading the map and the secrets on their intervals. */
  stop(): void;
}

/** Log each setting read under its old name, once, naming both names and never the value. */
export function warnOldSettingNames(names: readonly OldSettingName[]): void {
  for (const { oldName, newName, ignored } of names) {
    warn(
      ignored
        ? "Setting set under both its old and its new name: the new name's value is used, the old one ignored"
        : "Setting read under its old name, which is deprecated: set the new name instead",
      { setting: oldName, replacement: newName },
    );
  }
}

/**
 * Read the map, start reading each customer's secrets and start the reading loop.
 *
 * @param settings - The customer map settings (accounts/customer-settings).
 * @param reader   - Tests pass their own; by default each customer's Key Vault
 *   is read with the server's managed identity.
 * @param blobs    - Tests pass their own; by default the set-storage source
 *   reads the server's own account.
 * @throws {CustomerMapError} (a rejection) With the file source, when the map
 *   cannot be read or is refused.
 */
export async function startCustomerMode(
  settings: CustomerSettings,
  reader?: SecretReader,
  blobs?: BlobTextReader,
): Promise<CustomerMode> {
  warnOldSettingNames(settings.oldSettingNames);
  const serverConfig = getStorageConfig();
  const registry = new CustomerRegistry({
    settings,
    reader: reader ?? createKeyVaultSecretReader(settings.managedIdentityClientId),
    baseConfig: getStorageConfig,
    serverKey: () => process.env.MCP_API_KEY,
  });

  const fromStorage = settings.source === "set-storage";
  const setBlobs = fromStorage
    ? blobs ?? serverAccountBlobReader(serverConfig, settings.mapMaxBytes, settings.mapReadTimeoutMs)
    : null;
  const pull = new CustomerMapPull({
    source: setBlobs ? setStorageMapSource(setBlobs) : fileMapSource(settings, settings.publicKeys !== null),
    rules: trustRulesFor(settings, serverConfig.accountName),
    serials: fromStorage || settings.publicKeys !== null ? "rise" : "warn",
    floor: setBlobs && settings.cellId ? setStorageFloor(setBlobs, settings.cellId) : null,
    apply: (map) => registry.applyMap(map),
  });

  // Applying drops and adds customers at once; the vault reads it starts are
  // not waited for before the server listens.
  if (fromStorage) {
    void (await pull.check()).applying;
  } else {
    void (await pull.first()).applying;
  }

  const watcher = watchCustomerMap(settings, registry, pull);
  return {
    registry,
    pull,
    watcher,
    mappedCustomers: pull.current?.map.customers.length ?? 0,
    stop: () => watcher.stop(),
  };
}
