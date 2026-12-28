/**
 * Whether a map is taken: signed by a trusted key when a signature is
 * required, for this set, well formed, and naming no customer whose account
 * is the server's own. Each refusal has its code and carries no value from
 * the map.
 */

import { createHash } from "node:crypto";
import {
  CustomerMapRefused,
  customerMapDigest,
  signatureRequiredBy,
  takeCustomerMap,
  trustRulesFor,
  type MapRead,
  type TrustRules,
} from "../../src/accounts/customer-map-trust.js";
import { A, B, mapEntry, mapText, testSettings } from "../helpers/customer-fixtures.js";
import { TEST_CELL, keysOf, makeSigner, signMap } from "../helpers/map-signing.js";

const signer = makeSigner();
const stranger = makeSigner();

function rules(overrides: Partial<TrustRules> = {}): TrustRules {
  return {
    keys: keysOf(signer),
    signatureRequired: true,
    cellId: TEST_CELL,
    maxAgeDays: 0,
    now: () => 1_800_000_000_000,
    maxCustomers: 50,
    storagePrefix: "kdc",
    serverAccount: "devstoreaccount1",
    ...overrides,
  };
}

/** The refusal's code and message for a read, or "taken". */
function refusalOf(read: MapRead, r: TrustRules = rules()): { code: string; message: string } {
  try {
    takeCustomerMap(read, r);
    return { code: "taken", message: "" };
  } catch (err) {
    expect(err).toBeInstanceOf(CustomerMapRefused);
    return { code: (err as CustomerMapRefused).code, message: (err as Error).message };
  }
}

describe("takeCustomerMap", () => {
  const text = mapText([mapEntry(A), mapEntry(B, { state: "frozen" })], 3);

  it("takes a map signed by a trusted key for this set: its customers, digest and key", () => {
    const taken = takeCustomerMap({ map: text, signature: signMap(text, signer) }, rules());
    expect(taken.map.serial).toBe(3);
    expect(taken.map.customers.map((c) => [c.id, c.state])).toEqual([[A.id, "active"], [B.id, "frozen"]]);
    expect(taken.kid).toBe(signer.kid);
    expect(taken.digest).toBe(createHash("sha512").update(text, "utf8").digest("hex"));
    expect(customerMapDigest(text)).toBe(taken.digest);
  });

  it("refuses an unsigned map when a signature is required", () => {
    expect(refusalOf({ map: text, signature: null }).code).toBe("unsigned");
    expect(refusalOf({ map: text, signature: "  \n" }).code).toBe("unsigned");
  });

  it("takes an unsigned map when no signature is required, with no key named", () => {
    const taken = takeCustomerMap({ map: text, signature: null }, rules({ signatureRequired: false, keys: null }));
    expect(taken.kid).toBeNull();
  });

  it("checks a signature that is there even when none is required, and needs keys for it", () => {
    const signature = signMap(text, signer);
    expect(refusalOf({ map: text, signature }, rules({ signatureRequired: false, keys: null })).code).toBe("no_keys");
    expect(refusalOf({ map: text, signature: signMap(text, stranger) }, rules({ signatureRequired: false })).code)
      .toBe("unknown_key");
  });

  it("refuses a forged map: text changed after it was signed", () => {
    const signature = signMap(text, signer);
    const forged = text.replace('"frozen"', '"active"');
    expect(refusalOf({ map: forged, signature }).code).toBe("bad_signature");
  });

  it("refuses a map signed with an unknown key", () => {
    expect(refusalOf({ map: text, signature: signMap(text, stranger) }).code).toBe("unknown_key");
  });

  it("refuses a malformed signature", () => {
    expect(refusalOf({ map: text, signature: "not-a-jws" }).code).toBe("malformed_signature");
  });

  it("refuses another set's map, signed by a trusted key", () => {
    const r = refusalOf({ map: text, signature: signMap(text, signer, { cell: "c_another_set" }) });
    expect(r.code).toBe("wrong_cell");
    expect(r.message).toContain("CUSTOMER_MAP_CELL_ID");
    expect(r.message).not.toContain("c_another_set");
  });

  it("refuses a signed map when this set's id is not known", () => {
    expect(refusalOf({ map: text, signature: signMap(text, signer) }, rules({ cellId: null })).code).toBe("wrong_cell");
  });

  it("refuses a map signed longer ago than CUSTOMER_MAP_MAX_AGE_DAYS, when that bound is set", () => {
    const day = 86_400;
    const signature = signMap(text, signer, { issuedAt: 1_800_000_000 - 3 * day });
    const now = () => 1_800_000_000_000;
    expect(refusalOf({ map: text, signature }, rules({ maxAgeDays: 0, now })).code).toBe("taken");
    expect(refusalOf({ map: text, signature }, rules({ maxAgeDays: 3, now })).code).toBe("taken");
    const r = refusalOf({ map: text, signature }, rules({ maxAgeDays: 2, now }));
    expect(r.code).toBe("too_old");
    expect(r.message).toContain("CUSTOMER_MAP_MAX_AGE_DAYS (2)");
  });

  it("does not hold an unsigned map to the age bound (it has no issue time)", () => {
    expect(refusalOf({ map: text, signature: null }, rules({ signatureRequired: false, keys: null, maxAgeDays: 1 })).code)
      .toBe("taken");
  });

  it("refuses a well signed map whose entries break a rule, naming the field and not the value", () => {
    const bad = JSON.stringify({ version: 1, serial: 4, customers: [mapEntry(A, { state: "secret-state-value" })] });
    const r = refusalOf({ map: bad, signature: signMap(bad, signer) });
    expect(r.code).toBe("bad_entry");
    expect(r.message).toContain("customers.0.state");
    expect(r.message).not.toContain("secret-state-value");
    expect(r.message).toMatch(/^The customer map is refused: /);
  });

  it("refuses a customer whose derived account is the server's own, naming neither", () => {
    const r = refusalOf({ map: text, signature: signMap(text, signer) }, rules({ serverAccount: A.account }));
    expect(r.code).toBe("set_account");
    expect(r.message).toContain("customers.0.id");
    expect(r.message).not.toContain(A.account);
    expect(r.message).not.toContain(A.id);
  });

  it("never puts a customer's id or vault in a refusal", () => {
    for (const read of [
      { map: text, signature: null },
      { map: text, signature: signMap(text, stranger) },
      { map: text.replace("3", "9"), signature: signMap(text, signer) },
    ]) {
      const { message } = refusalOf(read);
      expect(message).not.toContain(A.id);
      expect(message).not.toContain(A.vault);
    }
  });
});

describe("trustRulesFor", () => {
  const text = mapText([mapEntry(A)], 1);
  it("requires a signature from the set's storage unless unsigned maps are allowed", () => {
    expect(trustRulesFor(testSettings({ source: "set-storage", publicKeys: keysOf(signer), cellId: TEST_CELL }), "acct")
      .signatureRequired).toBe(true);
    expect(trustRulesFor(testSettings({ source: "set-storage", allowUnsigned: true, cellId: TEST_CELL }), "acct")
      .signatureRequired).toBe(false);
  });

  it("requires a signature of a map file only once public keys are set", () => {
    expect(trustRulesFor(testSettings(), "acct").signatureRequired).toBe(false);
    expect(trustRulesFor(testSettings({ publicKeys: keysOf(signer), cellId: TEST_CELL }), "acct").signatureRequired)
      .toBe(true);
  });

  it("keeps requiring a map file's signature when unsigned maps are allowed (that is the set-storage source's)", () => {
    const settings = testSettings({ publicKeys: keysOf(signer), cellId: TEST_CELL, allowUnsigned: true });
    expect(signatureRequiredBy(settings)).toBe(true);
    expect(refusalOf({ map: text, signature: null }, trustRulesFor(settings, "acct")).code).toBe("unsigned");
  });

  it("carries the age bound and the clock", () => {
    const r = trustRulesFor(testSettings({ maxAgeDays: 7 }), "acct", () => 42);
    expect(r.maxAgeDays).toBe(7);
    expect(r.now()).toBe(42);
  });

  it("compares the server's own account in lower case", () => {
    expect(trustRulesFor(testSettings(), "DevStoreAccount1").serverAccount).toBe("devstoreaccount1");
  });
});
