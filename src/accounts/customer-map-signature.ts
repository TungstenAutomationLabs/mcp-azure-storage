/**
 * Checking a customer map's signature: an ML-DSA-87 detached JWS.
 *
 * The host application signs the map's exact text, byte for byte, and keeps
 * the signature beside it (`map.json.jws`). The server checks it offline,
 * with nothing but the public keys it is given (`CUSTOMER_MAP_PUBLIC_KEYS`).
 *
 * - **A compact JWS with a detached payload** (RFC 7515, appendix F):
 *   `<header>..<signature>`. The protected header names the algorithm,
 *   `ML-DSA-87` (FIPS 204's largest parameter set, NIST security category 5),
 *   pinned: no other algorithm is ever tried, whatever the header says. It
 *   also names the type, `kd-customer-map+jws`; the key, `kid`; the set the
 *   map is signed for, `cell`; and when it was signed, `iat`, in seconds. The
 *   signed input is the header and the map's text, each base64url, joined by
 *   a dot, as for any JWS.
 * - **Each trusted key is named by its thumbprint**: RFC 7638's method over
 *   the AKP key's required members (`alg`, `kty`, `pub`), SHA-256, base64url.
 *   A key whose JWK names another `kid` is refused, so no key can be given
 *   another key's name.
 * - **Node's own ML-DSA** (`node:crypto`, from Node.js 24.6.0, on the OpenSSL
 *   3.5 that Node.js 26 bundles) checks the signature: no extra package.
 *
 * Nothing here reads a file, a setting or the network. Messages name the rule
 * that failed and, for an untrusted key, its kid (a public thumbprint): never
 * the map's text or a value from it.
 *
 * @module accounts/customer-map-signature
 */

import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";

/** The JWS `typ` of a customer map's signature. */
export const CUSTOMER_MAP_JWS_TYPE = "kd-customer-map+jws";

/** The one algorithm a customer map is signed with (JOSE name). */
export const CUSTOMER_MAP_JWS_ALG = "ML-DSA-87";

/** A set's id, as the host application names one: `c_` and 2 to 60 lower-case letters, digits and underscores. */
export const CELL_ID_PATTERN = /^c_[a-z0-9_]{2,60}$/;

/** FIPS 204, table 2: an ML-DSA-87 public key is 2,592 bytes and a signature 4,627. */
const PUBLIC_KEY_BYTES = 2592;
const SIGNATURE_BYTES = 4627;
/** Node's name for an ML-DSA-87 key. */
const NODE_KEY_TYPE = "ml-dsa-87";
/** A key's id: a SHA-256 thumbprint, 43 base64url characters. */
const KID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Why a signature or a key list is refused: bounded codes. */
export type CustomerMapSignatureProblem = "malformed" | "unknown_key" | "bad_signature" | "no_keys";

/** A signature or key list that cannot be used: its message names the rule, never the map's text. */
export class CustomerMapSignatureError extends Error {
  constructor(message: string, readonly code: CustomerMapSignatureProblem) {
    super(message);
    this.name = "CustomerMapSignatureError";
  }
}

/** The trusted public keys, by kid. */
export type CustomerMapKeys = ReadonlyMap<string, KeyObject>;

/** What a checked signature says: the key that signed, the set the map is for, and when. */
export interface CheckedCustomerMapSignature {
  readonly kid: string;
  readonly cell: string;
  /** Seconds since the epoch. */
  readonly issuedAt: number;
}

/** A key's id: the SHA-256 thumbprint of its AKP JWK's required members, in their lexical order (RFC 7638). */
export function customerMapKeyId(jwk: { alg: string; kty: string; pub: string }): string {
  return createHash("sha256")
    .update(JSON.stringify({ alg: jwk.alg, kty: jwk.kty, pub: jwk.pub }))
    .digest("base64url");
}

/** One key of a key list, checked: an ML-DSA-87 AKP key of the right length, its kid its own thumbprint. */
function trustedKey(entry: unknown, index: number): [string, KeyObject] {
  const refuse = (rule: string) =>
    new CustomerMapSignatureError(`The customer map public keys' key ${index} ${rule}`, "no_keys");
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw refuse("is not a JSON object");
  const { kty, alg, pub, kid } = entry as Record<string, unknown>;
  if (kty !== "AKP" || alg !== CUSTOMER_MAP_JWS_ALG) throw refuse("is not an ML-DSA-87 key (kty AKP, alg ML-DSA-87)");
  if (typeof pub !== "string" || !BASE64URL.test(pub)) throw refuse("has no public key (pub, base64url)");
  const raw = Buffer.from(pub, "base64url");
  if (raw.length !== PUBLIC_KEY_BYTES) throw refuse(`is not ${PUBLIC_KEY_BYTES} bytes long`);
  const own = customerMapKeyId({ alg, kty, pub });
  if (kid !== undefined && kid !== own) throw refuse("names a kid that is not its own thumbprint");
  try {
    return [own, createPublicKey({ key: raw, format: "raw-public", asymmetricKeyType: NODE_KEY_TYPE })];
  } catch {
    throw refuse("cannot be read as an ML-DSA-87 public key by this Node.js");
  }
}

/**
 * Read a key list (a JWKS: `{"keys": [...]}`, as the host application
 * publishes it) into the trusted keys, by kid. Two keys may be listed while
 * a key is rotated: the current one and the one before.
 *
 * @throws {CustomerMapSignatureError} (`no_keys`) When the list or any key in it is wrong.
 */
export function parseCustomerMapKeys(jwksJson: string): CustomerMapKeys {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jwksJson);
  } catch {
    throw new CustomerMapSignatureError("The customer map public keys are not JSON", "no_keys");
  }
  const keys = (parsed as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new CustomerMapSignatureError("The customer map public keys list no key", "no_keys");
  }
  return new Map(keys.map((entry, index) => trustedKey(entry, index)));
}

/** A JSON object from a base64url segment, or null. */
function decodeHeader(segment: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Text as base64url, from its UTF-8 bytes. */
function b64u(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

/**
 * Check a map's signature against the trusted keys: the algorithm and type
 * pinned, the key one of them, the signature over this exact text. Whether
 * the set it names is this one is the caller's to check.
 *
 * @param mapText - The map's text, exactly as read.
 * @param jws     - The signature's text (`<header>..<signature>`).
 * @param keys    - The trusted keys.
 * @throws {CustomerMapSignatureError} When anything is wrong.
 */
export function verifyCustomerMapSignature(
  mapText: string,
  jws: string,
  keys: CustomerMapKeys,
): CheckedCustomerMapSignature {
  const malformed = (rule: string) => new CustomerMapSignatureError(`The customer map's signature ${rule}`, "malformed");
  const parts = jws.trim().split(".");
  if (parts.length !== 3 || parts[1] !== "" || !BASE64URL.test(parts[0]) || !BASE64URL.test(parts[2])) {
    throw malformed("is not a compact JWS with a detached payload (<header>..<signature>)");
  }
  const header = decodeHeader(parts[0]);
  if (!header) throw malformed("has a header that is not a JSON object");
  // Pinned: the header's algorithm is only checked to be the one a map is signed with.
  if (header.alg !== CUSTOMER_MAP_JWS_ALG) throw malformed("is not ML-DSA-87");
  if (header.typ !== CUSTOMER_MAP_JWS_TYPE) throw malformed(`is not of the type ${CUSTOMER_MAP_JWS_TYPE}`);
  if ("crit" in header || "b64" in header) throw malformed("names a JWS extension a customer map does not use");
  const { kid, cell, iat } = header;
  if (typeof kid !== "string" || !KID_PATTERN.test(kid)) throw malformed("names no key (kid, a 43-character thumbprint)");
  if (typeof cell !== "string" || !CELL_ID_PATTERN.test(cell)) throw malformed("names no set (cell)");
  if (typeof iat !== "number" || !Number.isInteger(iat) || iat < 1) throw malformed("has no issue time (iat, whole seconds)");
  const key = keys.get(kid);
  // The kid is a public thumbprint (its characters checked above): it says which key to trust or rotate to.
  if (!key) {
    throw new CustomerMapSignatureError(`The customer map is signed with a key that is not trusted (${kid})`, "unknown_key");
  }
  const signature = Buffer.from(parts[2], "base64url");
  const signed = Buffer.from(`${parts[0]}.${b64u(mapText)}`, "ascii");
  if (signature.length !== SIGNATURE_BYTES || !verify(null, signed, key, signature)) {
    throw new CustomerMapSignatureError("The customer map's signature does not verify against its text", "bad_signature");
  }
  return { kid, cell, issuedAt: iat };
}
