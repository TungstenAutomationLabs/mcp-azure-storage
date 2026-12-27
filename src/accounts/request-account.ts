/**
 * The storage account a request is served against.
 *
 * Authentication (middleware/api-key) decides it from the presented key and
 * nothing else: the server's own key opens the server's own account, and a
 * customer's own key opens that customer's account alone. Every tool,
 * resource, signed link, queue call and upload of the request is then made
 * with this account's configuration, passed down explicitly; no handler
 * reads the server's account for itself.
 *
 * @module accounts/request-account
 */

import type { Response } from "express";
import { getStorageConfig, type StorageConfig } from "../config.js";

/** The account a request is served against. */
export interface RequestAccount {
  /** The account's configuration: its name, key and endpoints. */
  readonly config: StorageConfig;
  /** The customer whose key was presented, or null for the server's own account. */
  readonly customerId: string | null;
}

/** Finds the customer account a presented key opens (accounts/customer-registry). */
export interface CustomerKeyResolver {
  /** From what is held now, without reading a vault; null when it opens none. */
  match(presented: string): RequestAccount | null;
  /** As `match`, waiting briefly for secrets being read; null when it opens none. */
  resolve(presented: string): Promise<RequestAccount | null>;
}

/** The server's own account (AZURE_STORAGE_ACCOUNT_NAME and its key or identity). */
export function serverAccount(): RequestAccount {
  return { config: getStorageConfig(), customerId: null };
}

/** Where authentication leaves the request's account. */
const ACCOUNT_LOCAL = "storageAccount";

/** Record the account authentication chose for this request. */
export function setRequestAccount(res: Response, account: RequestAccount): void {
  res.locals[ACCOUNT_LOCAL] = account;
}

/**
 * The account authentication chose for this request.
 *
 * @throws {Error} When none was chosen: a route reached without
 *   authentication is refused rather than served against any account.
 */
export function requestAccount(res: Response): RequestAccount {
  const account = res.locals[ACCOUNT_LOCAL] as RequestAccount | undefined;
  if (!account) {
    throw new Error("No storage account was chosen for this request");
  }
  return account;
}

/** Log attributes naming a request's customer, when it has one (its id only). */
export function accountLogAttributes(account: RequestAccount): { customerId?: string } {
  return account.customerId ? { customerId: account.customerId } : {};
}
