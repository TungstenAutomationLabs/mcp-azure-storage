/**
 * The table clients for one account, shared by the table tools and
 * resources: one service client, and one client per table, kept up to a
 * fixed number.
 *
 * With managed identity the clients sign in with the server's one managed
 * identity credential; otherwise with the account's named key. No key
 * credential is made with managed identity, so none is needed.
 *
 * @module utils/table-clients
 */

import {
  AzureNamedKeyCredential,
  TableClient,
  TableServiceClient,
  type NamedKeyCredential,
  type TableServiceClientOptions,
} from "@azure/data-tables";
import type { TokenCredential } from "@azure/identity";
import { type StorageConfig, accountCredential, getServiceUrl } from "../config.js";

/** The most per-table clients one account's set keeps (the oldest is dropped first). */
const MAX_TABLE_CLIENT_CACHE = 100;

/** Either credential the table SDK takes. */
type TableCredential = NamedKeyCredential | TokenCredential;

// The SDK's constructors are overloaded by credential type, and a union of
// two is not one overload: these name the one signature that takes either.
type TableServiceClientConstructor = new (
  url: string,
  credential: TableCredential,
  options?: TableServiceClientOptions,
) => TableServiceClient;
type TableClientConstructor = new (
  url: string,
  tableName: string,
  credential: TableCredential,
  options?: TableServiceClientOptions,
) => TableClient;

/** One account's table clients. */
export interface TableClients {
  /** The service client, for table management. */
  readonly service: TableServiceClient;
  /** A client for one table, reused for every entity call on it. */
  table(tableName: string): TableClient;
}

/**
 * The table clients for `config`'s account: its managed identity with
 * `useManagedIdentity`, else its named key.
 *
 * @param config - The request's account configuration.
 */
export function createTableClients(config: StorageConfig): TableClients {
  const credential: TableCredential = accountCredential(config, (name, key) => new AzureNamedKeyCredential(name, key));
  const url = getServiceUrl(config, "table");
  // Azurite is reached over plain HTTP.
  const options: TableServiceClientOptions = url.startsWith("http://") ? { allowInsecureConnection: true } : {};
  const service = new (TableServiceClient as TableServiceClientConstructor)(url, credential, options);

  // Per-table clients are cached in a Map. Unlike the service client,
  // TableClient is scoped to a single table, so one is made per table name
  // and reused for all entity operations on that table.
  const tables = new Map<string, TableClient>();

  return {
    service,
    table(tableName: string): TableClient {
      let client = tables.get(tableName);
      if (!client) {
        // Evict oldest entry if cache is full (simple FIFO eviction)
        if (tables.size >= MAX_TABLE_CLIENT_CACHE) {
          const oldestKey = tables.keys().next().value;
          if (oldestKey) tables.delete(oldestKey);
        }
        client = new (TableClient as TableClientConstructor)(url, tableName, credential, options);
        tables.set(tableName, client);
      }
      return client;
    },
  };
}
