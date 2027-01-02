/**
 * The error a link gets when no user delegation key can be fetched to sign
 * it (utils/user-delegation). Kept apart, with no imports, so the structured
 * error mapper (utils/errors) can recognise it without an import cycle.
 *
 * @module utils/delegation-key-error
 */

/** Why a user delegation key could not be fetched: bounded reasons, never Azure's words. */
export type DelegationKeyFailure = "forbidden" | "throttled" | "identity" | "timeout" | "backend";

/** The words each reason is answered with: literals of this module. */
const FAILURE_WORDS: Readonly<Record<DelegationKeyFailure, string>> = {
  forbidden: "the identity may not ask for one (it needs Storage Blob Data Contributor or Storage Blob Delegator)",
  throttled: "Azure Storage is busy",
  identity: "the managed identity could not get a token",
  timeout: "the request timed out",
  backend: "Azure Storage could not answer",
};

/** The reasons, each a literal of this module. */
const REASONS: ReadonlyMap<string, DelegationKeyFailure> = new Map([
  ["forbidden", "forbidden"],
  ["throttled", "throttled"],
  ["identity", "identity"],
  ["timeout", "timeout"],
  ["backend", "backend"],
] as const);

/** The reason of `err`, as a literal of the closed set (for logs). */
export function delegationKeyReason(err: DelegationKeyUnavailableError): DelegationKeyFailure {
  return REASONS.get(err.reason) ?? "backend";
}

/** The caller-safe message for `reason`. */
export function delegationKeyMessage(reason: DelegationKeyFailure): string {
  return `A user delegation key could not be fetched to sign the link: ${FAILURE_WORDS[reason]}.`;
}

/** A user delegation key could not be fetched: a link cannot be signed. */
export class DelegationKeyUnavailableError extends Error {
  constructor(readonly reason: DelegationKeyFailure, readonly status: number | null) {
    super(delegationKeyMessage(reason));
    this.name = "DelegationKeyUnavailableError";
  }

  /** Whether the same request may succeed if tried again. */
  get retryable(): boolean {
    return this.reason === "throttled" || this.reason === "timeout" || this.reason === "backend";
  }
}
