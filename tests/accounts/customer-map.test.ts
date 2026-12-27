/**
 * The customer map check: what the server reads from each entry, the fields it
 * ignores, and the refusals, whose messages never carry a value from the file.
 */

import { CustomerMapError, parseCustomerMap } from "../../src/accounts/customer-map.js";
import { A, B, mapEntry, mapText } from "../helpers/customer-fixtures.js";

/** Parse, returning the refusal's message ('' when accepted). */
function refusal(text: string, max = 50): string {
  try {
    parseCustomerMap(text, max, "kdc");
    return "";
  } catch (err) {
    expect(err).toBeInstanceOf(CustomerMapError);
    return (err as Error).message;
  }
}

describe("parseCustomerMap", () => {
  it("reads each customer's id, state, vault and key secret name", () => {
    const map = parseCustomerMap(mapText([mapEntry(A), mapEntry(B, { state: "frozen" })], 7), 50, "kdc");
    expect(map.serial).toBe(7);
    expect(map.customers).toEqual([
      { id: A.id, state: "active", vault: A.vault, apiKeySecret: "mcp-api-key" },
      { id: B.id, state: "frozen", vault: B.vault, apiKeySecret: "mcp-api-key" },
    ]);
  });

  it("ignores the fields it does not read, and keeps none of them", () => {
    const map = parseCustomerMap(mapText([mapEntry(A, { extra: { anything: 1 } })]), 50, "kdc");
    expect(Object.keys(map.customers[0]).sort()).toEqual(["apiKeySecret", "id", "state", "vault"]);
  });

  it("normalises a vault address (case, trailing slash)", () => {
    const map = parseCustomerMap(mapText([mapEntry({ id: A.id, vault: "https://KV-Customer-A.vault.azure.net/" })]), 50, "kdc");
    expect(map.customers[0].vault).toBe(A.vault);
  });

  it("reads a customer without storage (no key secret named)", () => {
    const entry = mapEntry(A);
    (entry.secrets as Record<string, unknown>).storageServerKey = undefined;
    delete entry.storage;
    const map = parseCustomerMap(JSON.stringify({ version: 1, serial: 1, customers: [entry] }), 50, "kdc");
    expect(map.customers[0].apiKeySecret).toBeUndefined();
  });

  it("returns a frozen map", () => {
    const map = parseCustomerMap(mapText([mapEntry(A)]), 50, "kdc");
    expect(Object.isFrozen(map)).toBe(true);
    expect(Object.isFrozen(map.customers)).toBe(true);
    expect(Object.isFrozen(map.customers[0])).toBe(true);
  });

  it("refuses text that is not JSON", () => {
    expect(refusal("{ not json")).toBe("The customer map is refused: it is not JSON");
  });

  it.each([
    ["a wrong version", { version: 2, serial: 1, customers: [mapEntry(A)] }, "version"],
    ["a serial below 1", { version: 1, serial: 0, customers: [mapEntry(A)] }, "serial"],
    ["no customers", { version: 1, serial: 1, customers: [] }, "customers"],
    ["a bad id", { version: 1, serial: 1, customers: [mapEntry({ id: "t_SECRETVALUE", vault: A.vault })] }, "customers.0.id"],
    ["a bad state", { version: 1, serial: 1, customers: [mapEntry(A, { state: "deleted" })] }, "customers.0.state"],
    [
      "a vault that is not an Azure Key Vault",
      { version: 1, serial: 1, customers: [mapEntry({ id: A.id, vault: "https://evil.example.com/" })] },
      "customers.0.vault",
    ],
    [
      "a plain-http vault",
      { version: 1, serial: 1, customers: [mapEntry({ id: A.id, vault: "http://kv-customer-a.vault.azure.net" })] },
      "customers.0.vault",
    ],
    [
      "a bad secret name",
      { version: 1, serial: 1, customers: [mapEntry(A, { secrets: { storageServerKey: "bad name!" } })] },
      "customers.0.secrets.storageServerKey",
    ],
  ])("refuses %s, naming the field and no value", (_label, map, field) => {
    const message = refusal(JSON.stringify(map));
    expect(message).toContain(field);
    expect(message).not.toContain("SECRETVALUE");
    expect(message).not.toContain("evil.example.com");
    expect(message).not.toContain("bad name!");
  });

  it("refuses an id named twice", () => {
    expect(refusal(mapText([mapEntry(A), mapEntry({ id: A.id, vault: B.vault })]))).toContain("customers.1.id: named twice");
  });

  it("refuses two customers sharing a vault, whatever its case", () => {
    expect(refusal(mapText([mapEntry(A), mapEntry({ id: B.id, vault: A.vault.toUpperCase() })]))).toContain(
      "customers.1.vault: another customer's vault",
    );
  });

  it("refuses two ids that derive the same storage account name", () => {
    // Under the prefix "kdc" an account keeps the id's last 21 characters, so
    // these two ids, which differ only before that, would share one account.
    const first = { id: `t_00000${"c".repeat(21)}`, vault: A.vault };
    const second = { id: `t_99999${"c".repeat(21)}`, vault: B.vault };
    expect(refusal(mapText([mapEntry(first), mapEntry(second)]))).toContain(
      "customers.1.id: derives another customer's storage account name",
    );
  });

  it("refuses more customers than KD_CUSTOMER_MAP_MAX_CUSTOMERS", () => {
    expect(refusal(mapText([mapEntry(A), mapEntry(B)]), 1)).toContain(
      "it names 2 customers, more than KD_CUSTOMER_MAP_MAX_CUSTOMERS (1)",
    );
  });

  it("refuses the whole map when one entry is wrong", () => {
    expect(refusal(mapText([mapEntry(A), mapEntry(B, { state: "?" })]))).not.toBe("");
  });
});
