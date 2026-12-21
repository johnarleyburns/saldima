// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { guidFrom } from "./guid.ts";
import { equalsMoney, money } from "./money.ts";
import { GncXmlDocument, GncXmlError } from "./xml-document.ts";

const FIXTURE = new URL("../../../fixtures/books/oracle-mini.gnucash", import.meta.url);
const BANK = "beaccedcde8943b7ab77d5e98efa8eed";
const SALARY = "0176bdbd429c4b4bac0e48b035f51643";
const TX = "9afa9610758442bebc2ebfeb77620f7f";

async function loadDocument(): Promise<GncXmlDocument> {
  const bytes = await readFile(FIXTURE);
  return GncXmlDocument.parse(gunzipSync(bytes).toString("utf8"));
}

describe("transaction editing", () => {
  it("updates transaction scalars and preserves slots and split identities", async () => {
    const doc = await loadDocument();
    const original = doc.transaction(TX);
    if (!original) throw new Error("fixture transaction missing");
    doc.setTransactionDocLink(TX, "receipts/check.jpg");
    doc.setTransactionStatementGuid(TX, "s".repeat(32));
    doc.setTransactionSimplefinId(TX, "sf-1");
    doc.setTransactionClosing(TX, true);
    const firstSplit = original.splits[0];
    if (!firstSplit) throw new Error("fixture transaction missing splits");
    doc.setSplitReconcileState(TX, firstSplit.guid, "y", "2025-01-31");

    const updated = doc.updateTransaction(TX, {
      description: "Updated deposit",
      num: "1001",
      datePosted: "2025-02-01 10:59:00 +0000",
      dateEntered: "2025-02-01 10:59:00 +0000",
      splits: original.splits.map((split, index) => ({
        splitGuid: split.guid as ReturnType<typeof guidFrom>,
        accountGuid: split.accountGuid,
        value: index === 0 ? money(2600n, 100n) : money(-2600n, 100n),
        memo: "updated memo",
      })),
    });

    expect(updated).toMatchObject({
      guid: TX,
      description: "Updated deposit",
      num: "1001",
      datePosted: "2025-02-01 10:59:00 +0000",
      docLink: "receipts/check.jpg",
      statementGuid: "s".repeat(32),
      simplefinId: "sf-1",
    });
    expect(doc.transactionIsClosing(TX)).toBe(true);
    expect(updated.splits.map((split) => split.guid)).toEqual(
      original.splits.map((split) => split.guid),
    );
    expect(updated.splits[0]?.memo).toBe("updated memo");
    expect(updated.splits[0]?.reconcileState).toBe("y");
    expect(updated.splits[0]?.reconcileDate).toBe("2025-01-31");
    expect(doc.accountBalanceAsOf(BANK, "2025-01-31")).toEqual(money(0n));
    expect(doc.accountBalanceAsOf(BANK, "2025-02-01")).toEqual(money(26n));
    expect(
      doc.transactionsMatching({ from: "2025-02-01", to: "2025-02-01" }).transactions,
    ).toHaveLength(1);

    const reparsed = GncXmlDocument.parse(doc.serialize());
    expect(reparsed.transaction(TX)).toMatchObject({
      description: "Updated deposit",
      docLink: "receipts/check.jpg",
    });
  });

  it("can edit only transaction fields and add or remove splits", async () => {
    const doc = await loadDocument();
    const original = doc.transaction(TX);
    if (!original) throw new Error("fixture transaction missing");
    doc.updateTransaction(TX, { description: "Fields only" });
    expect(doc.transaction(TX)?.splits.map((s) => s.value)).toEqual(
      original.splits.map((s) => s.value),
    );

    const added = guidFrom("1".repeat(32));
    doc.updateTransaction(TX, {
      description: "Three-way",
      splits: [
        ...original.splits.map((split) => ({
          splitGuid: split.guid as ReturnType<typeof guidFrom>,
          accountGuid: split.accountGuid,
          value: split.value,
        })),
        { splitGuid: added, accountGuid: SALARY, value: money(0n), memo: "zero leg" },
      ],
    });
    expect(doc.transaction(TX)?.splits).toHaveLength(3);
    expect(doc.transaction(TX)?.splits.at(-1)?.guid).toBe(added);
  });

  it("rejects unbalanced, duplicate, voided and unknown edits, and deletes cleanly", async () => {
    const doc = await loadDocument();
    const original = doc.transaction(TX);
    if (!original) throw new Error("fixture transaction missing");
    const [first, second] = original.splits;
    if (!first || !second) throw new Error("fixture expects two splits");
    expect(() => doc.updateTransaction("f".repeat(32), { description: "x" })).toThrow(
      GncXmlError,
    );
    expect(() =>
      doc.updateTransaction(TX, {
        splits: [
          {
            splitGuid: first.guid as ReturnType<typeof guidFrom>,
            accountGuid: BANK,
            value: money(10n),
          },
          {
            splitGuid: second.guid as ReturnType<typeof guidFrom>,
            accountGuid: SALARY,
            value: money(-9n),
          },
        ],
      }),
    ).toThrow(/sum to zero/);
    expect(() =>
      doc.updateTransaction(TX, {
        splits: [
          {
            splitGuid: first.guid as ReturnType<typeof guidFrom>,
            accountGuid: BANK,
            value: money(10n),
          },
          {
            splitGuid: first.guid as ReturnType<typeof guidFrom>,
            accountGuid: SALARY,
            value: money(-10n),
          },
        ],
      }),
    ).toThrow(/duplicate split/);
    expect(() =>
      doc.updateTransaction(TX, {
        currency: { space: "CURRENCY", id: "EUR" },
      }),
    ).not.toThrow();

    doc.voidTransaction(TX, "duplicate", "2025-01-20 00:00:00 +0000");
    expect(() => doc.updateTransaction(TX, { description: "nope" })).toThrow(
      /voided transaction/i,
    );
    doc.unvoidTransaction(TX);
    doc.deleteTransaction(TX);
    expect(doc.transaction(TX)).toBeUndefined();
    expect(doc.accountBalanceAsOf(BANK)).toEqual(money(0n));
    expect(equalsMoney(doc.accountBalanceAsOf(SALARY), money(0n))).toBe(true);
    expect(() => doc.deleteTransaction("f".repeat(32))).not.toThrow();
  });
});
