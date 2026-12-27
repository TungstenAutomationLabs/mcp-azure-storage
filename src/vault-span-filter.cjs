/**
 * Which outgoing requests get no telemetry span: requests to Azure Key Vault.
 *
 * Pure CommonJS module -- testable without starting the OTel SDK, and loaded
 * by instrumentation.cjs before any ESM code.
 *
 * With a customer map the server reads each customer's secrets from that
 * customer's own vault. A vault's host name is chosen per customer and may
 * name it, and the span scrubbing keeps the host of a non-storage request, so
 * these requests are not traced at all. Their outcome is logged instead, with
 * the customer's id and a bounded reason (accounts/customer-registry).
 *
 * @module vault-span-filter
 */

'use strict';

/** The host suffix of an Azure Key Vault (the only vaults a customer map may name). */
const KEY_VAULT_HOST_SUFFIX = '.vault.azure.net';

/**
 * Whether a host name is an Azure Key Vault's.
 *
 * @param {unknown} hostname - A host name, with or without a port.
 * @returns {boolean}
 */
function isKeyVaultHost(hostname) {
  if (typeof hostname !== 'string' || hostname.length === 0) return false;
  const host = hostname.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  return host.endsWith(KEY_VAULT_HOST_SUFFIX);
}

/**
 * The http instrumentation's ignoreOutgoingRequestHook: true for a request to
 * a Key Vault (node:http / node:https request options).
 *
 * @param {{ hostname?: unknown, host?: unknown }} options
 * @returns {boolean}
 */
function ignoreKeyVaultRequest(options) {
  if (!options) return false;
  return isKeyVaultHost(options.hostname) || isKeyVaultHost(options.host);
}

/**
 * The undici instrumentation's ignoreRequestHook: true for a request to a Key
 * Vault (fetch).
 *
 * @param {{ origin?: unknown }} request
 * @returns {boolean}
 */
function ignoreKeyVaultUndiciRequest(request) {
  if (!request || typeof request.origin !== 'string') return false;
  try {
    return isKeyVaultHost(new URL(request.origin).hostname);
  } catch (e) {
    return false;
  }
}

module.exports = {
  KEY_VAULT_HOST_SUFFIX,
  isKeyVaultHost,
  ignoreKeyVaultRequest,
  ignoreKeyVaultUndiciRequest,
};
