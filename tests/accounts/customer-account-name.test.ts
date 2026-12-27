/**
 * The customer storage account name rule: the prefix, then the customer id's
 * last (24 - prefix length) characters after its `t_`. The expected names are
 * worked out by hand, so a change to the rule fails here.
 */

import {
  customerStorageAccountName,
  CUSTOMER_ID_PATTERN,
  CUSTOMER_STORAGE_PREFIX_PATTERN,
} from "../../src/accounts/customer-account-name.js";

const ID = "t_01jfz8a7k3m9q2w4e6r8t0y2u4";

describe("customerStorageAccountName", () => {
  it("keeps the id's last 21 characters under the default prefix", () => {
    expect(customerStorageAccountName("kdc", ID)).toBe("kdc8a7k3m9q2w4e6r8t0y2u4");
  });

  it("keeps the id's last 23 characters under a one-character prefix", () => {
    expect(customerStorageAccountName("k", ID)).toBe("kfz8a7k3m9q2w4e6r8t0y2u4");
  });

  it("keeps the id's last 16 characters under an eight-character prefix", () => {
    expect(customerStorageAccountName("abcdefgh", ID)).toBe("abcdefghm9q2w4e6r8t0y2u4");
  });

  it("always gives a valid Azure account name of 24 characters", () => {
    for (const prefix of ["k", "kdc", "kd2026", "abcdefgh"]) {
      const name = customerStorageAccountName(prefix, ID);
      expect(name).toMatch(/^[a-z0-9]{3,24}$/);
      expect(name).toHaveLength(24);
    }
  });

  it.each(["", "KDC", "kd-c", "abcdefghi", "kdc "])("refuses the prefix %j without naming it", (prefix) => {
    expect(() => customerStorageAccountName(prefix, ID)).toThrow(
      "A customer storage prefix is 1 to 8 lower-case letters and digits",
    );
  });

  it.each(["", "t_short", "x_01jfz8a7k3m9q2w4e6r8t0y2u4", "t_01JFZ8A7K3M9Q2W4E6R8T0Y2U4", `${ID}x`])(
    "refuses the id %j without naming it",
    (id) => {
      let message = "";
      try {
        customerStorageAccountName("kdc", id);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toBe("A customer id is t_ and 26 lower-case letters and digits");
    },
  );

  it("exports the patterns it checks", () => {
    expect(CUSTOMER_ID_PATTERN.test(ID)).toBe(true);
    expect(CUSTOMER_STORAGE_PREFIX_PATTERN.test("kdc")).toBe(true);
  });
});
