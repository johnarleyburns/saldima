// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, money, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { toolGetTransaction } from "./mcp-tools.ts";
import {
  toolCreateTransaction,
  toolDeleteTransaction,
  toolUpdateTransaction,
} from "./mcp-write-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };

function buildFixture() {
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
  if (!root) throw new Error("no root account");
  const bank = document.createAccount(
    { name: "Checking", type: "BANK", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  const rent = document.createAccount(
    { name: "Rent", type: "EXPENSE", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  const created = toolCreateTransaction(
    document,
    [bank, rent].map((account) => ({ guid: account.guid, account_type: account.type })),
    "USD",
    {
      date: "2026-01-05",
      description: "January rent",
      num: "100",
      splits: [
        { account_id: rent.guid, amount: "40.00", memo: "rent" },
        { account_id: bank.guid, amount: "-40.00" },
      ],
    },
    false,
  );
  if (!("transaction_id" in created)) throw new Error("transaction not created");
  return {
    document,
    bankGuid: bank.guid,
    rentGuid: rent.guid,
    txId: created.transaction_id,
  };
}

function visibleRows(document: GncXmlDocument) {
  return document
    .accounts()
    .filter((account) => account.type !== "ROOT")
    .map((account) => ({ guid: account.guid, account_type: account.type }));
}

describe("MCP transaction detail/edit tools", () => {
  it("reads a full transaction including split ids and metadata", () => {
    const { document, txId } = buildFixture();
    const view = toolGetTransaction(document, { transaction_id: txId }).transaction;
    expect(view).toMatchObject({
      guid: txId,
      date: "2026-01-05",
      description: "January rent",
      num: "100",
      currency: "USD",
    });
    expect(view.splits).toHaveLength(2);
    expect(view.splits[0]?.splitId).toMatch(/^[0-9a-f]{32}$/);
    expect(view.splits[0]?.memo).toBe("rent");
    expect(view.splits[0]?.amount).toBe("40.00");
  });

  it("updates fields and splits, previews dry runs, and preserves split identities", () => {
    const { document, bankGuid, rentGuid, txId } = buildFixture();
    const before = document.transaction(txId);
    if (!before) throw new Error("missing transaction");
    const dry = toolUpdateTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        transaction_id: txId,
        date: "2026-02-03",
        description: "Previewed",
        splits: [
          { account_id: rentGuid, amount: "55.00" },
          { account_id: bankGuid, amount: "-55.00" },
        ],
      },
      true,
    );
    expect("preview" in dry).toBe(true);
    expect(document.transaction(txId)?.description).toBe("January rent");

    const result = toolUpdateTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        transaction_id: txId,
        date: "2026-02-03",
        description: "Updated rent",
        num: "101",
        splits: [
          { account_id: rentGuid, amount: "55.00", memo: "updated" },
          { account_id: bankGuid, amount: "-55.00" },
        ],
      },
      false,
    );
    expect(result.transaction_id).toBe(txId);
    const after = document.transaction(txId);
    expect(after).toMatchObject({
      guid: txId,
      description: "Updated rent",
      num: "101",
      datePosted: "2026-02-03 10:59:00 +0000",
    });
    expect(after?.splits.map((split) => split.guid)).toEqual(
      before.splits.map((split) => split.guid),
    );
    expect(after?.splits[0]?.memo).toBe("updated");
    expect(document.accountBalanceAsOf(bankGuid, "2026-02-28")).toEqual(money(-55n));
  });

  it("deletes a transaction and rejects unknown ids, empty edits and voided edits", () => {
    const { document, txId } = buildFixture();
    expect(() =>
      toolUpdateTransaction(
        document,
        visibleRows(document),
        "USD",
        { transaction_id: txId },
        false,
      ),
    ).toThrow(/at least one field/);
    expect(() =>
      toolUpdateTransaction(
        document,
        visibleRows(document),
        "USD",
        { transaction_id: "f".repeat(32), description: "x" },
        false,
      ),
    ).toThrow(/unknown transaction_id/);
    document.voidTransaction(txId, "duplicate", "2026-01-06 00:00:00 +0000");
    expect(() =>
      toolUpdateTransaction(
        document,
        visibleRows(document),
        "USD",
        { transaction_id: txId, description: "nope" },
        false,
      ),
    ).toThrow(/voided transaction/i);
    expect(toolDeleteTransaction(document, { transaction_id: txId })).toEqual({
      transaction_id: txId,
      description: "January rent",
      deleted: true,
    });
    expect(document.transaction(txId)).toBeUndefined();
    expect(() => toolDeleteTransaction(document, { transaction_id: txId })).toThrow(
      /unknown transaction_id/,
    );
  });
});
