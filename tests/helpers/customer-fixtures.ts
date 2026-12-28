/**
 * Synthetic customers for the customer map tests: ids, keys, maps, settings
 * and an in-memory stand-in for each customer's Key Vault. Every value here is
 * made up; none is a real customer, vault or key.
 */

import type { CustomerSettings } from "../../src/accounts/customer-settings.js";
import { VaultReadError, type SecretReader } from "../../src/accounts/vault-secrets.js";

/** Customer A: its id, vault, own key and account key. */
export const A = {
  id: `t_01${"a".repeat(24)}`,
  account: `kdc${"a".repeat(21)}`,
  vault: "https://kv-customer-a.vault.azure.net",
  apiKey: `synthetic-customer-a-key-${"1".repeat(32)}`,
  accountKey: Buffer.from("synthetic account key material for customer a").toString("base64"),
};

/** Customer B: its id, vault, own key and account key. */
export const B = {
  id: `t_01${"b".repeat(24)}`,
  account: `kdc${"b".repeat(21)}`,
  vault: "https://kv-customer-b.vault.azure.net",
  apiKey: `synthetic-customer-b-key-${"2".repeat(32)}`,
  accountKey: Buffer.from("synthetic account key material for customer b").toString("base64"),
};

/** The server's own key in these tests (tests/setup.ts sets MCP_API_KEY to it unless set). */
export const SERVER_KEY = process.env.MCP_API_KEY ?? "test-api-key-12345";

/** The secret names the deployment uses. */
export const API_KEY_SECRET = "mcp-api-key";
export const ACCOUNT_KEY_SECRET = "storage-account-key";

/** One customer entry as the map file holds it (with fields the server ignores). */
export function mapEntry(
  c: { id: string; vault: string },
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: c.id,
    keyRef: "abcd1234",
    organisation: `org-${c.id.slice(-4)}`,
    state: "active",
    database: { endpoint: "https://db.example.invalid", namespace: "ns", database: c.id.slice(2, 10), user: "u" },
    vault: c.vault,
    secrets: {
      databasePassword: "db-pass",
      recordSessionKey: "rs-key",
      tokenSigningKey: "ts-key",
      storageServerKey: API_KEY_SECRET,
    },
    storage: { server: "https://storage.example.invalid/mcp" },
    ...overrides,
  };
}

/** A whole map file's text. */
export function mapText(entries: Record<string, unknown>[], serial = 1): string {
  return JSON.stringify({ version: 1, serial, customers: entries });
}

/** Settings for tests: short intervals, the defaults otherwise (the file source, unsigned). */
export function testSettings(overrides: Partial<CustomerSettings> = {}): CustomerSettings {
  return {
    source: "file",
    mapFile: "/unused/in/unit/tests.json",
    storagePrefix: "kdc",
    maxCustomers: 50,
    mapMaxBytes: 1_048_576,
    reloadIntervalMs: 30_000,
    rereadIntervalMs: 60_000,
    mapReadTimeoutMs: 2_000,
    publicKeys: null,
    cellId: null,
    maxAgeDays: 0,
    allowUnsigned: false,
    secretCacheMs: 300_000,
    vaultTimeoutMs: 2_000,
    vaultConcurrency: 4,
    accountItemName: ACCOUNT_KEY_SECRET,
    apiKeyMinLength: 32,
    managedIdentityClientId: undefined,
    oldSettingNames: [],
    ...overrides,
  };
}

/** An in-memory stand-in for the server's own account's blobs: containers of named texts (mutable). */
export function fakeBlobs(contents: Record<string, Record<string, string | Error>> = {}): {
  contents: Record<string, Record<string, string | Error>>;
  reads: Array<{ container: string; blob: string }>;
  read(container: string, blob: string): Promise<string | null>;
} {
  const blobs = {
    contents,
    reads: [] as Array<{ container: string; blob: string }>,
    async read(container: string, blob: string): Promise<string | null> {
      blobs.reads.push({ container, blob });
      const value = blobs.contents[container]?.[blob];
      if (value instanceof Error) throw value;
      return value ?? null;
    },
  };
  return blobs;
}

/** What a stand-in vault holds: a value, or the error its read fails with. */
export type VaultContents = Record<string, Record<string, string | Error>>;

/** The vault contents for customers A and B, as deployed. */
export function standardVaults(): VaultContents {
  return {
    [A.vault]: { [API_KEY_SECRET]: A.apiKey, [ACCOUNT_KEY_SECRET]: A.accountKey },
    [B.vault]: { [API_KEY_SECRET]: B.apiKey, [ACCOUNT_KEY_SECRET]: B.accountKey },
  };
}

/** An in-memory SecretReader over `contents` (mutable, so a test can rotate or break a secret). */
export function fakeReader(contents: VaultContents): SecretReader & {
  calls: Array<{ vault: string; name: string }>;
  forgotten: string[];
  /** When set, every read waits for this promise first. */
  gate: Promise<void> | null;
} {
  const reader = {
    calls: [] as Array<{ vault: string; name: string }>,
    forgotten: [] as string[],
    gate: null as Promise<void> | null,
    async read(vault: string, name: string, _signal: AbortSignal): Promise<string> {
      reader.calls.push({ vault, name });
      if (reader.gate) await reader.gate;
      const value = contents[vault]?.[name];
      if (value instanceof Error) throw value;
      if (value === undefined) throw new VaultReadError("secret_missing");
      return value;
    },
    forget(vault: string): void {
      reader.forgotten.push(vault);
    },
  };
  return reader;
}

/** A promise and the function that resolves it. */
export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
