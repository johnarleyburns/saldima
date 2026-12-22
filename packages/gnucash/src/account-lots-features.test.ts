// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { guidFrom } from "./guid.ts";
import { money } from "./money.ts";
import { GncXmlDocument, GncXmlError } from "./xml-document.ts";
import { writeGnuCashXml } from "./xml-writer.ts";

const USD = { space: "CURRENCY", id: "USD" };
const guid = (char: string) => guidFrom(char.repeat(32));

function blankBook() {
  const document = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "a".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = document.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("missing root");
  const bank = document.createAccount(
    {
      name: "Checking",
      type: "BANK",
      parentGuid: root.guid,
      commodity: USD,
    },
    guid("1"),
  );
  const income = document.createAccount(
    {
      name: "Salary",
      type: "INCOME",
      parentGuid: root.guid,
      commodity: USD,
    },
    guid("2"),
  );
  const brokerage = document.createAccount(
    {
      name: "Brokerage",
      type: "STOCK",
      parentGuid: root.guid,
      commodity: { space: "NASDAQ", id: "ACME" },
    },
    guid("3"),
  );
  document.ensureCommodity({ space: "NASDAQ", id: "ACME" }, 1000);
  return { document, root, bank, income, brokerage };
}

describe("GnuCash account properties and lots", () => {
  it("stores GnuCash 5 higher/lower balance limits and include-subaccounts in the real balance-limit KVP frame", () => {
    const { document, bank } = blankBook();
    const updated = document.updateAccount(bank.guid, {
      higherBalanceLimit: money(150000n, 100n),
      lowerBalanceLimit: money(-25000n, 100n),
      balanceLimitIncludesSubaccounts: true,
    });
    expect(updated).toMatchObject({
      higherBalanceLimit: money(150000n, 100n),
      lowerBalanceLimit: money(-25000n, 100n),
      balanceLimitIncludesSubaccounts: true,
    });
    const xml = document.serialize();
    // GnuCash's own KVP shape, including its `inlude-sub-accts` key spelling.
    expect(xml).toContain("<slot:key>balance-limit</slot:key>");
    expect(xml).toContain("<slot:key>higher-value</slot:key>");
    expect(xml).toContain("<slot:key>lower-value</slot:key>");
    expect(xml).toContain("<slot:key>inlude-sub-accts</slot:key>");
    const reparsed = GncXmlDocument.parse(xml);
    expect(reparsed.account(bank.guid)).toMatchObject({
      higherBalanceLimit: money(150000n, 100n),
      lowerBalanceLimit: money(-25000n, 100n),
      balanceLimitIncludesSubaccounts: true,
    });

    // Clearing removes only the requested entries and the empty frame.
    const cleared = document.updateAccount(bank.guid, {
      higherBalanceLimit: null,
      lowerBalanceLimit: null,
      balanceLimitIncludesSubaccounts: false,
    });
    expect(cleared).toMatchObject({
      higherBalanceLimit: null,
      lowerBalanceLimit: null,
      balanceLimitIncludesSubaccounts: false,
    });
    expect(document.serialize()).not.toContain("<slot:key>balance-limit</slot:key>");
  });

  it("preserves unknown entries in the balance-limit and reconcile-info frames when editing account properties", () => {
    const { document, bank } = blankBook();
    document.updateAccount(bank.guid, {
      higherBalanceLimit: money(10000n, 100n),
      autoInterestTransfer: true,
    });
    document.updateAccount(bank.guid, { lowerBalanceLimit: money(-1000n, 100n) });
    const updated = document.updateAccount(bank.guid, {
      autoInterestTransfer: false,
    });
    expect(updated.autoInterestTransfer).toBe(false);
    expect(updated.higherBalanceLimit).toEqual(money(10000n, 100n));
    expect(updated.lowerBalanceLimit).toEqual(money(-1000n, 100n));
    expect(document.serialize()).not.toContain("auto-interest-transfer");
  });

  it("reads GnuCash reconcile-info auto-interest and balance limits on createAccount", () => {
    const { document, root } = blankBook();
    const created = document.createAccount(
      {
        name: "Savings",
        type: "SAVINGS",
        parentGuid: root.guid,
        commodity: USD,
        higherBalanceLimit: money(500000n, 100n),
        lowerBalanceLimit: money(0n),
        balanceLimitIncludesSubaccounts: true,
        autoInterestTransfer: true,
      },
      guid("4"),
    );
    expect(created).toMatchObject({
      higherBalanceLimit: money(500000n, 100n),
      lowerBalanceLimit: money(0n),
      balanceLimitIncludesSubaccounts: true,
      autoInterestTransfer: true,
    });
    const reparsed = GncXmlDocument.parse(document.serialize());
    expect(reparsed.account(created.guid)).toMatchObject({
      higherBalanceLimit: money(500000n, 100n),
      lowerBalanceLimit: money(0n),
      balanceLimitIncludesSubaccounts: true,
      autoInterestTransfer: true,
    });
  });

  it("persists a lot created on a fresh account without an existing act:lots element", () => {
    const { document, bank } = blankBook();
    const lotId = guid("b");
    document.createLot(bank.guid, lotId, {
      title: "First lot",
      notes: "created on a fresh book",
    });
    const reparsed = GncXmlDocument.parse(document.serialize());
    expect(reparsed.lot(lotId)).toMatchObject({
      guid: lotId,
      accountGuid: bank.guid,
      title: "First lot",
      notes: "created on a fresh book",
      invoiceGuid: null,
    });
  });

  it("assigns and clears split lots with validation, and deletes only empty lots", () => {
    const { document, bank, income } = blankBook();
    const lotId = guid("c");
    document.createLot(bank.guid, lotId, { title: "Sale lot" });
    const tx = document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-02-01 10:59:00 +0000",
        dateEntered: "2026-02-01 10:59:00 +0000",
        description: "Sale",
        splits: [
          { accountGuid: bank.guid, value: money(1000n, 100n) },
          { accountGuid: income.guid, value: money(-1000n, 100n) },
        ],
      },
      { transaction: guid("5"), splits: [guid("6"), guid("7")] },
    );
    document.setSplitLot(tx.guid, guid("6"), lotId);
    expect(document.transaction(tx.guid)?.splits[0]?.lotGuid).toBe(lotId);
    expect(() => document.setSplitLot(tx.guid, guid("6"), "missing-lot")).toThrow(
      GncXmlError,
    );
    // A lot must belong to the same account as the split it is assigned to.
    const otherLot = document.createLot(income.guid, guid("d"));
    expect(() => document.setSplitLot(tx.guid, guid("6"), otherLot.guid)).toThrow(
      GncXmlError,
    );
    expect(() => document.deleteLot(lotId)).toThrow(GncXmlError);
    document.setSplitLot(tx.guid, guid("6"), null);
    expect(document.transaction(tx.guid)?.splits[0]?.lotGuid).toBeNull();
    expect(document.deleteLot(lotId)).toMatchObject({ guid: lotId });
    expect(document.lot(lotId)).toBeUndefined();
    // Deleting the last lot prunes the empty act:lots wrapper.
    document.deleteLot(otherLot.guid);
    expect(document.serialize()).not.toContain("<act:lots>");
  });

  it("round-trips full employee address fields, customer/vendor active flags and protects jobs in use", () => {
    const { document, bank, root } = blankBook();
    const customer = document.createCustomer(
      { name: "Inactive Client", currency: USD, active: false },
      guid("e"),
    );
    expect(customer.active).toBe(false);
    const vendor = document.createVendor(
      { name: "Inactive Vendor", currency: USD, active: false },
      guid("d"),
    );
    expect(vendor.active).toBe(false);
    const employee = document.createEmployee(
      {
        username: "full-address",
        addressLine1: "1 Main St",
        addressLine2: "Suite 2",
        addressLine3: "Floor 3",
        addressLine4: "Unit 4",
        fax: "+1 555 0100",
        currency: USD,
      },
      guid("c"),
    );
    expect(employee).toMatchObject({
      addressLine3: "Floor 3",
      addressLine4: "Unit 4",
      fax: "+1 555 0100",
    });
    document.updateEmployee(employee.guid, {
      addressLine3: "Floor 9",
      addressLine4: "Unit 8",
      fax: "+1 555 0199",
    });
    expect(document.employee(employee.guid)).toMatchObject({
      addressLine3: "Floor 9",
      addressLine4: "Unit 8",
      fax: "+1 555 0199",
    });
    const reparsed = GncXmlDocument.parse(document.serialize());
    expect(reparsed.employee(employee.guid)).toMatchObject({
      addressLine3: "Floor 9",
      addressLine4: "Unit 8",
      fax: "+1 555 0199",
    });
    expect(reparsed.customer(customer.guid)?.active).toBe(false);
    expect(reparsed.vendor(vendor.guid)?.active).toBe(false);

    const job = document.createJob(
      {
        jobNumber: "J-1",
        name: "Referenced job",
        ownerType: "gncCustomer",
        ownerGuid: customer.guid,
      },
      guid("b"),
    );
    document.createInvoice(
      {
        customerGuid: job.guid,
        ownerType: "gncJob",
        invoiceNumber: "INV-JOB",
        dateOpened: "2026-02-01",
        currency: USD,
      },
      guid("a"),
    );
    expect(() => document.deleteJob(job.guid)).toThrow(GncXmlError);
    // Bank/other account reference is irrelevant to the guard check.
    void bank;
    void root;
  });

  it("keeps invoice posting lots on fresh books through serialize and reparse", () => {
    const { document, root } = blankBook();
    const ar = document.createAccount(
      {
        name: "A/R",
        type: "RECEIVABLE",
        parentGuid: root.guid,
        commodity: USD,
      },
      guid("8"),
    );
    const customer = document.createCustomer(
      {
        name: "Acme",
        currency: USD,
      },
      guid("9"),
    );
    const invoice = document.createInvoice(
      {
        customerGuid: customer.guid,
        invoiceNumber: "INV-1",
        dateOpened: "2026-02-01",
        currency: USD,
      },
      guid("e"),
    );
    const tx = document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-02-01 10:59:00 +0000",
        dateEntered: "2026-02-01 10:59:00 +0000",
        description: "Invoice INV-1",
        splits: [
          { accountGuid: ar.guid, value: money(2500n, 100n) },
          { accountGuid: guid("2"), value: money(-2500n, 100n) },
        ],
      },
      { transaction: guid("f"), splits: [guid("a"), guid("b")] },
    );
    const lotId = guid("c");
    document.markInvoicePosted(invoice.guid, "2026-02-01", tx.guid, ar.guid, {
      lotGuid: lotId,
    });
    const reparsed = GncXmlDocument.parse(document.serialize());
    expect(reparsed.lot(lotId)).toMatchObject({
      accountGuid: ar.guid,
      invoiceGuid: invoice.guid,
    });
    expect(reparsed.transaction(tx.guid)?.splits[0]?.lotGuid).toBe(lotId);
  });
});
