// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { money } from "./money.ts";
import { newGuid } from "./new-guid.ts";
import { GncXmlDocument } from "./xml-document.ts";
import { writeGnuCashXml } from "./xml-writer.ts";

const USD = { space: "CURRENCY", id: "USD" };

function fixture() {
  const doc = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "e".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = doc.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("missing root");
  const make = (name: string, type: string, placeholder = false) =>
    doc.createAccount(
      { name, type, parentGuid: root.guid, commodity: USD, placeholder },
      newGuid(),
    );
  const bank = make("Checking", "BANK");
  const sales = make("Sales", "INCOME");
  const grouped = make("Assets", "ASSET", true);
  return { doc, root, bank, sales, grouped };
}

function post(
  doc: GncXmlDocument,
  date: string,
  splits: Array<{ accountGuid: string; value: bigint; action?: string }>,
  num = "",
) {
  return doc.postTransaction(
    {
      currency: USD,
      datePosted: `${date} 10:59:00 +0000`,
      dateEntered: `${date} 10:59:00 +0000`,
      description: `Entry ${date}`,
      ...(num ? { num } : {}),
      splits: splits.map((split) => ({
        accountGuid: split.accountGuid,
        value: money(split.value, 100n),
        ...(split.action ? { action: split.action } : {}),
      })),
    },
    { transaction: newGuid(), splits: splits.map(() => newGuid()) },
  );
}

describe("GnuCash release parity round 9 engine", () => {
  it("refuses postings to placeholder accounts and preserves the old transaction on rejected updates", () => {
    const { doc, bank, sales, grouped } = fixture();
    expect(() =>
      post(doc, "2026-01-02", [
        { accountGuid: bank.guid, value: -1000n },
        { accountGuid: grouped.guid, value: 1000n },
      ]),
    ).toThrow(/placeholder/i);
    expect(doc.transactions()).toHaveLength(0);

    const tx = post(doc, "2026-01-02", [
      { accountGuid: bank.guid, value: -1000n },
      { accountGuid: sales.guid, value: 1000n },
    ]);
    const [first, second] = tx.splits;
    if (!first || !second) throw new Error("missing splits");
    expect(() =>
      doc.updateTransaction(tx.guid, {
        splits: [
          {
            splitGuid: first.guid as ReturnType<typeof newGuid>,
            accountGuid: grouped.guid,
            value: first.value,
          },
          {
            splitGuid: second.guid as ReturnType<typeof newGuid>,
            accountGuid: sales.guid,
            value: second.value,
          },
        ],
      }),
    ).toThrow(/placeholder/i);
    expect(doc.transaction(tx.guid)?.splits.map((split) => split.accountGuid)).toEqual([
      bank.guid,
      sales.guid,
    ]);
  });

  it("enforces GnuCash's Day Threshold for Read-Only Transactions", () => {
    const { doc, bank, sales } = fixture();
    doc.updateBookOptions({ autoReadOnlyDays: 30 });
    const old = post(doc, "2026-03-30", [
      { accountGuid: bank.guid, value: -1000n },
      { accountGuid: sales.guid, value: 1000n },
    ]);
    const boundary = post(doc, "2026-03-31", [
      { accountGuid: bank.guid, value: -1000n },
      { accountGuid: sales.guid, value: 1000n },
    ]);
    const recent = post(doc, "2026-04-30", [
      { accountGuid: bank.guid, value: -1000n },
      { accountGuid: sales.guid, value: 1000n },
    ]);
    expect(doc.transactionReadOnly(old.guid, "2026-04-30")).toBe(true);
    expect(doc.transactionReadOnly(boundary.guid, "2026-04-30")).toBe(false);
    expect(doc.transactionReadOnly(recent.guid, "2026-04-30")).toBe(false);
    expect(() => doc.assertTransactionEditable(old.guid, "2026-04-30")).toThrow(
      /read-only/i,
    );
    expect(() =>
      doc.assertTransactionEditable(boundary.guid, "2026-04-30"),
    ).not.toThrow();

    doc.updateBookOptions({ autoReadOnlyDays: 0 });
    expect(doc.transactionReadOnly(old.guid, "2026-04-30")).toBe(false);
  });

  it("derives Num from the split Action when Use Split Action Field for Number is enabled", () => {
    const { doc, bank, sales } = fixture();
    const tx = post(
      doc,
      "2026-04-01",
      [
        { accountGuid: bank.guid, value: -1000n, action: "BANK-REG" },
        { accountGuid: sales.guid, value: 1000n, action: "SALES-REG" },
      ],
      "CHK-100",
    );
    expect(doc.transactionDisplayNumber(tx.guid, bank.guid)).toBe("CHK-100");
    doc.updateBookOptions({ useSplitActionForNumber: true });
    expect(doc.transactionDisplayNumber(tx.guid, bank.guid)).toBe("BANK-REG");
    expect(doc.transactionDisplayNumber(tx.guid, sales.guid)).toBe("SALES-REG");
    expect(doc.transactionDisplayNumber(tx.guid)).toBe("BANK-REG");

    const noAction = post(
      doc,
      "2026-04-02",
      [
        { accountGuid: bank.guid, value: -500n },
        { accountGuid: sales.guid, value: 500n },
      ],
      "CHK-101",
    );
    expect(doc.transactionDisplayNumber(noAction.guid, bank.guid)).toBe("CHK-101");
  });

  it("round-trips employee payment terms and guards tax tables used by parties or book defaults", () => {
    const { doc } = fixture();
    const table = doc.createTaxTable({ name: "VAT", entries: [] }, newGuid());
    const customer = doc.createCustomer(
      { name: "Client", currency: USD, taxTableGuid: table.guid },
      newGuid(),
    );
    expect(doc.taxTableInUse(table.guid)).toBe(true);
    expect(customer.taxTableGuid).toBe(table.guid);
    expect(() => doc.deleteTaxTable(table.guid)).not.toThrow();

    const defaultTable = doc.createTaxTable(
      { name: "Default VAT", entries: [] },
      newGuid(),
    );
    doc.updateBookOptions({ defaultCustomerTaxTableGuid: defaultTable.guid });
    expect(doc.taxTableInUse(defaultTable.guid)).toBe(true);

    const term = doc.createBillTerm(
      { name: "Net 30", dueDays: 30, discountDays: 0, discount: money(0n) },
      newGuid(),
    );
    const employee = doc.createEmployee(
      { username: "Alex", currency: USD, termsGuid: term.guid },
      newGuid(),
    );
    expect(employee.termsGuid).toBe(term.guid);
    expect(doc.employee(employee.guid)?.termsGuid).toBe(term.guid);
    doc.updateEmployee(employee.guid, { termsGuid: null });
    expect(doc.employee(employee.guid)?.termsGuid).toBeNull();
  });
});
