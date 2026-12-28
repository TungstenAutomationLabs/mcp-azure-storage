/**
 * Signing customer maps in tests, as the host application signs them: an
 * ML-DSA-87 detached compact JWS over the map's exact text, its header naming
 * the key by its thumbprint and the set it is signed for. Every key here is
 * made for the test run and never kept.
 */

import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  CUSTOMER_MAP_JWS_ALG,
  CUSTOMER_MAP_JWS_TYPE,
  customerMapKeyId,
  parseCustomerMapKeys,
  type CustomerMapKeys,
} from "../../src/accounts/customer-map-signature.js";

/** The set the tests' maps are signed for. */
export const TEST_CELL = "c_test_set";

/** A signing key made for a test, with its public JWK. */
export interface TestSigner {
  readonly privateKey: KeyObject;
  readonly kid: string;
  readonly jwk: { kty: "AKP"; alg: "ML-DSA-87"; pub: string; kid: string; use: "sig" };
}

/** A new ML-DSA-87 signing key. */
export function makeSigner(): TestSigner {
  const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-87");
  const pub = publicKey.export({ format: "raw-public" } as never).toString("base64url");
  const kid = customerMapKeyId({ alg: CUSTOMER_MAP_JWS_ALG, kty: "AKP", pub });
  return { privateKey, kid, jwk: { kty: "AKP", alg: "ML-DSA-87", pub, kid, use: "sig" } };
}

const b64u = (value: string): string => Buffer.from(value, "utf8").toString("base64url");

/** A header object as base64url JSON (for forging headers in tests). */
export function encodeHeader(header: Record<string, unknown>): string {
  return b64u(JSON.stringify(header));
}

/** Sign `mapText` for `cell`: the detached JWS the host application keeps in `map.json.jws`. */
export function signMap(
  mapText: string,
  signer: TestSigner,
  options: { cell?: string; issuedAt?: number; header?: Record<string, unknown> } = {},
): string {
  const header = encodeHeader(options.header ?? {
    alg: CUSTOMER_MAP_JWS_ALG,
    typ: CUSTOMER_MAP_JWS_TYPE,
    kid: signer.kid,
    cell: options.cell ?? TEST_CELL,
    iat: options.issuedAt ?? 1_800_000_000,
  });
  const signature = sign(null, Buffer.from(`${header}.${b64u(mapText)}`, "ascii"), signer.privateKey);
  return `${header}..${signature.toString("base64url")}`;
}

/** The JWKS text listing these signers' public keys (as `CUSTOMER_MAP_PUBLIC_KEYS` takes it). */
export function jwksOf(...signers: TestSigner[]): string {
  return JSON.stringify({ keys: signers.map((s) => s.jwk) });
}

/** The trusted keys for these signers. */
export function keysOf(...signers: TestSigner[]): CustomerMapKeys {
  return parseCustomerMapKeys(jwksOf(...signers));
}
