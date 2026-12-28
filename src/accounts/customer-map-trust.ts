/**
 * Whether the server takes a customer map: checked offline, whole, before
 * anything in it is served, by the rules the host application's own API
 * applies to the same map.
 *
 * A map is taken only when every rule holds; any one that fails refuses the
 * whole map, and the map in force is kept (accounts/customer-map-pull):
 *
 * - **Signed by a trusted key**, when a signature is required: its signature
 *   (`map.json.jws`, beside it) verifies against one of the keys in
 *   `CUSTOMER_MAP_PUBLIC_KEYS`, over the map's exact text
 *   (accounts/customer-map-signature). A map read from the set's storage
 *   always needs one, unless `CUSTOMER_MAP_ALLOW_UNSIGNED` says otherwise
 *   (never in production); a map file needs one once public keys are set
 *   (`CUSTOMER_MAP_ALLOW_UNSIGNED` does not change that). A signature that is
 *   there is always checked.
 * - **For this set**: the signature's `cell` is `CUSTOMER_MAP_CELL_ID`, so a
 *   map signed for another set is refused.
 * - **Not too old**, when `CUSTOMER_MAP_MAX_AGE_DAYS` sets a bound: its
 *   signature's issue time is within it. Off by default, so a server
 *   restarted while the host application is away still starts on the map it
 *   holds.
 * - **Whole and well formed** (accounts/customer-map): one wrong entry
 *   refuses it.
 * - **No customer's account is the server's own** (`AZURE_STORAGE_ACCOUNT_NAME`),
 *   so a customer's key can never open the account that holds the server's
 *   own data, the map among it.
 *
 * Whether its serial may be taken (never below the highest taken, and the
 * same serial only with the same text) is the pull's, which holds that
 * highest. Every refusal has a code and names a rule or a field, never a
 * value from the map.
 *
 * @module accounts/customer-map-trust
 */

import { createHash } from "node:crypto";
import { customerStorageAccountName } from "./customer-account-name.js";
import { CustomerMapError, parseCustomerMap, type CustomerMap } from "./customer-map.js";
import {
  CustomerMapSignatureError,
  verifyCustomerMapSignature,
  type CustomerMapKeys,
  type CustomerMapSignatureProblem,
} from "./customer-map-signature.js";
import type { CustomerSettings } from "./customer-settings.js";

/** Why a map is refused: bounded codes, for the log. */
export type CustomerMapRefusal =
  | "unreadable"
  | "unsigned"
  | "no_keys"
  | "malformed_signature"
  | "unknown_key"
  | "bad_signature"
  | "wrong_cell"
  | "too_old"
  | "bad_entry"
  | "set_account"
  | "serial_fell"
  | "serial_reused";

/** A map the server does not take: a code, and a problem naming the rule or field. */
export class CustomerMapRefused extends CustomerMapError {
  constructor(readonly code: CustomerMapRefusal, problem: string) {
    super(problem);
    this.name = "CustomerMapRefused";
  }
}

/** A map's text and its signature's, as a source read them; `signature` is null when there is none. */
export interface MapRead {
  readonly map: string;
  readonly signature: string | null;
}

/** What a map is taken against: fixed at start-up from the settings. */
export interface TrustRules {
  /** The trusted public keys; null when none is set. */
  readonly keys: CustomerMapKeys | null;
  /** Whether a map without a signature is refused. */
  readonly signatureRequired: boolean;
  /** This set's id: a signed map must name it. */
  readonly cellId: string | null;
  /** The oldest a signature may be, in days; 0 for no bound. */
  readonly maxAgeDays: number;
  /** The clock, in ms since the epoch. */
  readonly now: () => number;
  readonly maxCustomers: number;
  readonly storagePrefix: string;
  /** The server's own storage account name: no customer's account may be it. */
  readonly serverAccount: string;
}

/** A map the server may serve, and what tells it apart from the next. */
export interface TakenMap {
  readonly map: CustomerMap;
  /** SHA-512 of its text, hex: two maps of one serial are one map only when this is the same. */
  readonly digest: string;
  /** The key that signed it; null for an unsigned map. */
  readonly kid: string | null;
}

const SIGNATURE_REFUSAL: Record<CustomerMapSignatureProblem, CustomerMapRefusal> = {
  malformed: "malformed_signature",
  unknown_key: "unknown_key",
  bad_signature: "bad_signature",
  no_keys: "no_keys",
};

/** A map's text's digest: SHA-512 of its UTF-8 bytes, hex (as the host application keeps it). */
export function customerMapDigest(text: string): string {
  return createHash("sha512").update(text, "utf8").digest("hex");
}

/** Whether every map taken must be signed: from the set's storage unless unsigned maps are allowed; from a file once keys are set. */
export function signatureRequiredBy(settings: CustomerSettings): boolean {
  return settings.source === "set-storage" ? !settings.allowUnsigned : settings.publicKeys !== null;
}

/** The rules the settings describe, for a server whose own account is `serverAccount`. */
export function trustRulesFor(
  settings: CustomerSettings,
  serverAccount: string,
  now: () => number = Date.now,
): TrustRules {
  return Object.freeze({
    keys: settings.publicKeys,
    signatureRequired: signatureRequiredBy(settings),
    cellId: settings.cellId,
    maxAgeDays: settings.maxAgeDays,
    now,
    maxCustomers: settings.maxCustomers,
    storagePrefix: settings.storagePrefix,
    serverAccount: serverAccount.toLowerCase(),
  });
}

const SECONDS_A_DAY = 86_400;

/** The signature's checks: the key, the text, the set and the age. Null for an unsigned map that may be taken. */
function checkSignature(read: MapRead, rules: TrustRules): string | null {
  if (read.signature === null || read.signature.trim() === "") {
    if (!rules.signatureRequired) return null;
    throw new CustomerMapRefused("unsigned", "it has no signature beside it (map.json.jws)");
  }
  if (!rules.keys) {
    throw new CustomerMapRefused("no_keys", "it is signed, and CUSTOMER_MAP_PUBLIC_KEYS names no key to check it with");
  }
  let checked;
  try {
    checked = verifyCustomerMapSignature(read.map, read.signature, rules.keys);
  } catch (err: unknown) {
    if (err instanceof CustomerMapSignatureError) throw new CustomerMapRefused(SIGNATURE_REFUSAL[err.code], err.message);
    throw new CustomerMapRefused("bad_signature", "its signature could not be checked");
  }
  if (!rules.cellId || checked.cell !== rules.cellId) {
    throw new CustomerMapRefused("wrong_cell", "it is signed for another set than this one (CUSTOMER_MAP_CELL_ID)");
  }
  if (rules.maxAgeDays > 0 && rules.now() / 1000 - checked.issuedAt > rules.maxAgeDays * SECONDS_A_DAY) {
    throw new CustomerMapRefused(
      "too_old",
      `it was signed more than CUSTOMER_MAP_MAX_AGE_DAYS (${rules.maxAgeDays}) days ago`,
    );
  }
  return checked.kid;
}

/** No customer's derived account may be the server's own account. */
function checkAccounts(map: CustomerMap, rules: TrustRules): void {
  map.customers.forEach((customer, index) => {
    if (customerStorageAccountName(rules.storagePrefix, customer.id) === rules.serverAccount) {
      throw new CustomerMapRefused(
        "set_account",
        `customers.${index}.id: its storage account is the server's own (AZURE_STORAGE_ACCOUNT_NAME)`,
      );
    }
  });
}

/**
 * Take a map if every rule holds.
 *
 * @throws {CustomerMapRefused} Naming the first rule that does not.
 */
export function takeCustomerMap(read: MapRead, rules: TrustRules): TakenMap {
  const kid = checkSignature(read, rules);
  let map: CustomerMap;
  try {
    map = parseCustomerMap(read.map, rules.maxCustomers, rules.storagePrefix);
  } catch (err: unknown) {
    throw new CustomerMapRefused("bad_entry", err instanceof CustomerMapError ? err.problem : "it could not be checked");
  }
  checkAccounts(map, rules);
  return Object.freeze({ map, digest: customerMapDigest(read.map), kid });
}
