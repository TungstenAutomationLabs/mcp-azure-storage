/**
 * The customer map's signature: an ML-DSA-87 detached JWS over the map's exact
 * text, for one set, with a key named by its thumbprint. A map signed by the
 * host application's own code verifies; every way a signature or a key list
 * can be wrong is refused with its code.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CUSTOMER_MAP_JWS_TYPE,
  CustomerMapSignatureError,
  customerMapKeyId,
  parseCustomerMapKeys,
  verifyCustomerMapSignature,
} from "../../src/accounts/customer-map-signature.js";
import { TEST_CELL, encodeHeader, jwksOf, keysOf, makeSigner, signMap } from "../helpers/map-signing.js";

const key = makeSigner();
const other = makeSigner();
const MAP = '{"version":1,"serial":7,"customers":[]}';

/** The code a call is refused with, or "accepted". */
function codeOf(call: () => unknown): string {
  try {
    call();
  } catch (err) {
    expect(err).toBeInstanceOf(CustomerMapSignatureError);
    return (err as CustomerMapSignatureError).code;
  }
  return "accepted";
}

describe("a map signed by the host application", () => {
  const vector = JSON.parse(
    readFileSync(join(__dirname, "..", "fixtures", "signed-customer-map.json"), "utf8"),
  ) as { cell: string; kid: string; issuedAt: number; mapText: string; jws: string; publicKeys: unknown };

  it("verifies with its published public key, naming its key, set and time", () => {
    const keys = parseCustomerMapKeys(JSON.stringify(vector.publicKeys));
    expect(verifyCustomerMapSignature(vector.mapText, vector.jws, keys)).toEqual({
      kid: vector.kid,
      cell: vector.cell,
      issuedAt: vector.issuedAt,
    });
  });

  it("is refused once one byte of its text changes", () => {
    const keys = parseCustomerMapKeys(JSON.stringify(vector.publicKeys));
    expect(codeOf(() => verifyCustomerMapSignature(vector.mapText.replace('"frozen"', '"active"'), vector.jws, keys)))
      .toBe("bad_signature");
    expect(codeOf(() => verifyCustomerMapSignature(`${vector.mapText} `, vector.jws, keys))).toBe("bad_signature");
  });
});

describe("verifyCustomerMapSignature", () => {
  it("accepts a signature over the exact text, with a trailing newline on the signature", () => {
    const jws = signMap(MAP, key, { issuedAt: 1_800_000_000 });
    expect(verifyCustomerMapSignature(MAP, `${jws}\n`, keysOf(key))).toEqual({
      kid: key.kid,
      cell: TEST_CELL,
      issuedAt: 1_800_000_000,
    });
  });

  it("refuses a map signed with a key it does not trust, naming only the kid", () => {
    const jws = signMap(MAP, other);
    let message = "";
    try {
      verifyCustomerMapSignature(MAP, jws, keysOf(key));
    } catch (err) {
      expect((err as CustomerMapSignatureError).code).toBe("unknown_key");
      message = (err as Error).message;
    }
    expect(message).toContain(other.kid);
    expect(message).not.toContain(MAP);
  });

  it("accepts the key before beside the current one while a key is rotated", () => {
    expect(verifyCustomerMapSignature(MAP, signMap(MAP, other), keysOf(key, other)).kid).toBe(other.kid);
  });

  it("refuses a header changed after signing, even to name another set", () => {
    const [, , signature] = signMap(MAP, key).split(".");
    const forged = `${encodeHeader({ alg: "ML-DSA-87", typ: CUSTOMER_MAP_JWS_TYPE, kid: key.kid, cell: "c_another_set", iat: 1 })}..${signature}`;
    expect(codeOf(() => verifyCustomerMapSignature(MAP, forged, keysOf(key)))).toBe("bad_signature");
  });

  it("refuses a signature made by another key under a trusted key's kid", () => {
    const forged = signMap(MAP, other, { header: { alg: "ML-DSA-87", typ: CUSTOMER_MAP_JWS_TYPE, kid: key.kid, cell: TEST_CELL, iat: 1 } });
    expect(codeOf(() => verifyCustomerMapSignature(MAP, forged, keysOf(key)))).toBe("bad_signature");
  });

  it("refuses a signature of the wrong length", () => {
    const [header] = signMap(MAP, key).split(".");
    expect(codeOf(() => verifyCustomerMapSignature(MAP, `${header}..${Buffer.alloc(64).toString("base64url")}`, keysOf(key))))
      .toBe("bad_signature");
  });

  const base = { alg: "ML-DSA-87", typ: CUSTOMER_MAP_JWS_TYPE, kid: "k".repeat(43), cell: TEST_CELL, iat: 1 };
  it.each([
    ["not a JWS", "not-a-jws"],
    ["an attached payload", `${encodeHeader(base)}.${encodeHeader({})}.AAAA`],
    ["a header that is not JSON", `${Buffer.from("nope").toString("base64url")}..AAAA`],
    ["another algorithm", `${encodeHeader({ ...base, alg: "ES256" })}..AAAA`],
    ["no algorithm (none)", `${encodeHeader({ ...base, alg: "none" })}..AAAA`],
    ["ML-DSA-65", `${encodeHeader({ ...base, alg: "ML-DSA-65" })}..AAAA`],
    ["another type", `${encodeHeader({ ...base, typ: "JWT" })}..AAAA`],
    ["a critical extension", `${encodeHeader({ ...base, crit: ["x"] })}..AAAA`],
    ["an unencoded payload", `${encodeHeader({ ...base, b64: false })}..AAAA`],
    ["no set named", `${encodeHeader({ ...base, cell: undefined })}..AAAA`],
    ["a set id that breaks its rule", `${encodeHeader({ ...base, cell: "Another Set" })}..AAAA`],
    ["no issue time", `${encodeHeader({ ...base, iat: undefined })}..AAAA`],
    ["a kid that is no thumbprint", `${encodeHeader({ ...base, kid: "../etc" })}..AAAA`],
  ])("refuses a signature with %s before any key is tried", (_why, jws) => {
    expect(codeOf(() => verifyCustomerMapSignature(MAP, jws, keysOf(key)))).toBe("malformed");
  });
});

describe("parseCustomerMapKeys", () => {
  it("names each key by its own thumbprint", () => {
    const keys = parseCustomerMapKeys(jwksOf(key, other));
    expect([...keys.keys()].sort()).toEqual([key.kid, other.kid].sort());
    expect(key.kid).toBe(customerMapKeyId(key.jwk));
    expect(key.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("accepts a key listed without a kid", () => {
    const { kid: _kid, ...withoutKid } = key.jwk;
    expect([...parseCustomerMapKeys(JSON.stringify({ keys: [withoutKid] })).keys()]).toEqual([key.kid]);
  });

  it.each([
    ["not JSON", "nope"],
    ["no keys", '{"keys":[]}'],
    ["no list", "{}"],
    ["a list of strings", '{"keys":["a"]}'],
    ["an EC key", JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x: "a", y: "b" }] })],
    ["an ML-DSA-65 key", JSON.stringify({ keys: [{ kty: "AKP", alg: "ML-DSA-65", pub: "AAAA" }] })],
    ["a public key of the wrong length", JSON.stringify({ keys: [{ kty: "AKP", alg: "ML-DSA-87", pub: "AAAA" }] })],
    ["a key whose kid is another key's", JSON.stringify({ keys: [{ ...key.jwk, kid: other.kid }] })],
  ])("refuses a key list that is %s", (_why, text) => {
    expect(codeOf(() => parseCustomerMapKeys(text))).toBe("no_keys");
  });
});
