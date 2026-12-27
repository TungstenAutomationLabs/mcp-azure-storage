/**
 * Start serving several customers' storage accounts from one server.
 *
 * Called once at start-up when `KD_CUSTOMER_MAP_FILE` is set. The map is read
 * and checked before the server listens (a map that fails stops the server,
 * as a missing account setting does); each customer's secrets are then read
 * from its own vault in the background, and the map is reloaded when it
 * changes. The server's own account (`AZURE_STORAGE_ACCOUNT_NAME`, its key
 * and `MCP_API_KEY`) is configured and served as without a map.
 *
 * @module accounts/customer-mode
 */

import { getStorageConfig } from "../config.js";
import { loadCustomerMap, watchCustomerMap, type CustomerMapWatcher } from "./customer-map-file.js";
import { CustomerRegistry } from "./customer-registry.js";
import type { CustomerSettings } from "./customer-settings.js";
import { createKeyVaultSecretReader, type SecretReader } from "./vault-secrets.js";

/** The running customer map feature. */
export interface CustomerMode {
  readonly registry: CustomerRegistry;
  readonly watcher: CustomerMapWatcher;
  /** How many customers the start-up map names. */
  readonly mappedCustomers: number;
  /** Stop reloading the map. */
  stop(): void;
}

/**
 * Read the map, start reading each customer's secrets and start the reload loop.
 *
 * @param settings - The customer map settings (accounts/customer-settings).
 * @param reader   - Tests pass their own; by default each customer's Key Vault
 *   is read with the server's managed identity.
 * @throws {CustomerMapError} (a rejection) When the map cannot be read or fails its check.
 */
export async function startCustomerMode(settings: CustomerSettings, reader?: SecretReader): Promise<CustomerMode> {
  const initial = await loadCustomerMap(settings);
  const { map } = initial;
  const registry = new CustomerRegistry({
    settings,
    reader: reader ?? createKeyVaultSecretReader(settings.managedIdentityClientId),
    baseConfig: getStorageConfig,
    serverKey: () => process.env.MCP_API_KEY,
  });
  void registry.applyMap(map);
  const watcher = watchCustomerMap(settings, registry, initial);
  return {
    registry,
    watcher,
    mappedCustomers: map.customers.length,
    stop: () => watcher.stop(),
  };
}
