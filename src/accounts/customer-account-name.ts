/**
 * A customer's storage account name, derived from its id.
 *
 * The host application that writes the customer map names each customer's
 * storage account by one rule, and the server derives the name by the same
 * rule so the two cannot differ: the prefix (`KD_CUSTOMER_STORAGE_PREFIX`),
 * then the customer id's last `24 - prefix length` characters after its `t_`.
 * The result is within Azure's rule for an account name (3 to 24 lower-case
 * letters and digits). The id, never a customer's name, is in the account
 * name.
 *
 * @module accounts/customer-account-name
 */

/** A customer storage prefix: 1 to 8 lower-case letters and digits. */
export const CUSTOMER_STORAGE_PREFIX_PATTERN = /^[a-z0-9]{1,8}$/;

/** A customer id: `t_` and 26 lower-case letters and digits (a lower-case ULID). */
export const CUSTOMER_ID_PATTERN = /^t_[0-9a-z]{26}$/;

/** The longest name Azure gives a storage account. */
const STORAGE_ACCOUNT_NAME_MAX = 24;

/**
 * The storage account name of `customerId` under `prefix`: the prefix, then
 * the id's last `24 - prefix length` characters. Throws on a prefix or an id
 * that breaks its rule, naming neither value.
 *
 * @param prefix     - The customer storage prefix.
 * @param customerId - The customer's id from the customer map.
 * @returns The customer's storage account name.
 */
export function customerStorageAccountName(prefix: string, customerId: string): string {
  if (!CUSTOMER_STORAGE_PREFIX_PATTERN.test(prefix)) {
    throw new Error("A customer storage prefix is 1 to 8 lower-case letters and digits");
  }
  if (!CUSTOMER_ID_PATTERN.test(customerId)) {
    throw new Error("A customer id is t_ and 26 lower-case letters and digits");
  }
  return `${prefix}${customerId.slice(2).slice(-(STORAGE_ACCOUNT_NAME_MAX - prefix.length))}`;
}
