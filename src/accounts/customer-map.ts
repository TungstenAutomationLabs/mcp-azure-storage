/**
 * The customer map: which customers this server serves, and where each
 * customer's secrets are kept.
 *
 * The map is JSON: a file the deployment mounts (`CUSTOMER_MAP_FILE`), or
 * `map.json` in the server's own storage account (`CUSTOMER_MAP_SOURCE=set-storage`,
 * accounts/customer-map-blob). The server reads only what it needs from each
 * customer entry and ignores the rest:
 *
 *  - `id`: the customer's id, from which its storage account name is derived
 *    (accounts/customer-account-name);
 *  - `state`: `active` or `frozen`; a frozen customer is not served;
 *  - `vault`: its own Key Vault (`https://<vault-name>.vault.azure.net`);
 *  - `secrets.storageServerKey`: the name of the secret in that vault holding
 *    the customer's own key to this server. A customer without one has no
 *    storage and is not served.
 *
 * The map is checked whole: one wrong entry refuses the whole map, so a
 * partial list is never served. No two customers share an id, a vault or a
 * derived storage account name. Messages name the field and the rule, never a
 * value from the file.
 *
 * This module checks what the map says. Whether it is taken at all (its
 * signature, the set it is signed for, its serial) is decided first, in
 * accounts/customer-map-trust.
 *
 * @module accounts/customer-map
 */

import { z } from "zod";
import { CUSTOMER_ID_PATTERN, customerStorageAccountName } from "./customer-account-name.js";
import { SECRET_NAME_PATTERN } from "./customer-settings.js";

/** A Key Vault's address: https, its name (3 to 24), then `.vault.azure.net`. */
export const KEY_VAULT_URI_PATTERN = /^https:\/\/[a-z][a-z0-9-]{1,22}[a-z0-9]\.vault\.azure\.net\/?$/i;

const customerSchema = z.object({
  id: z.string().regex(CUSTOMER_ID_PATTERN),
  state: z.enum(["active", "frozen"]),
  vault: z.string().regex(KEY_VAULT_URI_PATTERN),
  secrets: z.object({
    storageServerKey: z.string().regex(SECRET_NAME_PATTERN).optional(),
  }),
});

const mapSchema = z.object({
  version: z.literal(1),
  serial: z.number().int().min(1),
  customers: z.array(customerSchema).min(1),
});

/** One customer, as far as this server reads it. */
export interface MappedCustomer {
  readonly id: string;
  readonly state: "active" | "frozen";
  /** Its vault's address, lower case and without a trailing slash. */
  readonly vault: string;
  /** The secret holding its own key to this server; absent when it has no storage. */
  readonly apiKeySecret: string | undefined;
}

/** A checked customer map. */
export interface CustomerMap {
  readonly serial: number;
  readonly customers: readonly MappedCustomer[];
}

/** A map that cannot be served: names the field or the rule, never a value from the file. */
export class CustomerMapError extends Error {
  /** The problem alone, without the leading words: a field or a rule, never a value. */
  readonly problem: string;

  constructor(problem: string) {
    super(`The customer map is refused: ${problem}`);
    this.name = "CustomerMapError";
    this.problem = problem;
  }
}

/** The first problems, as field paths and kinds: the file's values stay out of the message. */
function problemsOf(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "the map"}: ${issue.code.replace(/_/g, " ")}`)
    .join("; ");
}

/**
 * Check a map's text, whole.
 *
 * @param text          - The map file's text.
 * @param maxCustomers  - The most customers a map may name.
 * @param storagePrefix - The customer storage prefix (CUSTOMER_STORAGE_PREFIX),
 *   to check that no two customers derive the same account name.
 * @returns The checked map.
 * @throws {CustomerMapError} On anything wrong.
 */
export function parseCustomerMap(text: string, maxCustomers: number, storagePrefix: string): CustomerMap {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CustomerMapError("it is not JSON");
  }
  const parsed = mapSchema.safeParse(raw);
  if (!parsed.success) throw new CustomerMapError(problemsOf(parsed.error));
  const { serial, customers } = parsed.data;
  if (customers.length > maxCustomers) {
    throw new CustomerMapError(
      `it names ${customers.length} customers, more than CUSTOMER_MAP_MAX_CUSTOMERS (${maxCustomers})`,
    );
  }

  const ids = new Set<string>();
  const vaults = new Set<string>();
  const accounts = new Set<string>();
  const checked: MappedCustomer[] = [];
  for (const [index, customer] of customers.entries()) {
    const vault = customer.vault.replace(/\/+$/, "").toLowerCase();
    if (ids.has(customer.id)) throw new CustomerMapError(`customers.${index}.id: named twice`);
    if (vaults.has(vault)) throw new CustomerMapError(`customers.${index}.vault: another customer's vault`);
    // Two ids that end alike would derive one account: two customers' data in it.
    const account = customerStorageAccountName(storagePrefix, customer.id);
    if (accounts.has(account)) {
      throw new CustomerMapError(`customers.${index}.id: derives another customer's storage account name`);
    }
    ids.add(customer.id);
    vaults.add(vault);
    accounts.add(account);
    checked.push(Object.freeze({
      id: customer.id,
      state: customer.state,
      vault,
      apiKeySecret: customer.secrets.storageServerKey,
    }));
  }
  return Object.freeze({ serial, customers: Object.freeze(checked) });
}
