// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, money, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { searchTransactions } from "./transaction-search.ts";

const USD = { space: "CURRENCY", id: "USD" };

function buildDocument(): GncXmlDocument {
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
  if (!root) throw new Error("bootstrap document has no root account");
  const bank = document.createAccount(
    { name: "Checking", type: "BANK", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  const sales = document.createAccount(
    { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  const rent = document.createAccount(
    { name: "Rent", type: "EXPENSE", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );

  document.postTransaction(
    {
      currency: USD,
      datePosted: "2026-01-05 00:00:00 +0000",
      dateEntered: "2026-01-05 00:00:00 +0000",
      description: "Invoice payment",
      splits: [
        { accountGuid: bank.guid, value: money(10_000n, 100n), memo: "wire in" },
        { accountGuid: sales.guid, value: money(-10_000n, 100n) },
      ],
    },
    { transaction: newGuid(), splits: [newGuid(), newGuid()] },
  );
  document.postTransaction(
    {
      currency: USD,
      datePosted: "2026-02-10 00:00:00 +0000",
      dateEntered: "2026-02-10 00:00:00 +0000",
      description: "February rent",
      splits: [
        { accountGuid: rent.guid, value: money(2_000n, 100n) },
        { accountGuid: bank.guid, value: money(-2_000n, 100n) },
      ],
    },
    { transaction: newGuid(), splits: [newGuid(), newGuid()] },
  );

  return document;
}

describe("searchTransactions", () => {
  it("returns every transaction, newest first, when every filter is omitted", () => {
    const document = buildDocument();
    const results = searchTransactions(document);
    expect(results.map((tx) => tx.description)).toEqual([
      "February rent",
      "Invoice payment",
    ]);
  });

  it("matches a query against description, split memo or account name", () => {
    const document = buildDocument();
    expect(searchTransactions(document, { query: "invoice" })).toHaveLength(1);
    expect(searchTransactions(document, { query: "wire in" })).toHaveLength(1);
    expect(searchTransactions(document, { query: "sales" })).toHaveLength(1);
    expect(searchTransactions(document, { query: "nonexistent" })).toHaveLength(0);
  });

  it("filters to one account", () => {
    const document = buildDocument();
    const rent = document.accounts().find((account) => account.name === "Rent");
    if (!rent) throw new Error("missing fixture account");
    const results = searchTransactions(document, { accountGuid: rent.guid });
    expect(results).toHaveLength(1);
    expect(results[0]?.description).toBe("February rent");
  });

  it("filters by inclusive date range", () => {
    const document = buildDocument();
    expect(searchTransactions(document, { from: "2026-02-01" })).toHaveLength(1);
    expect(searchTransactions(document, { to: "2026-01-31" })).toHaveLength(1);
    expect(searchTransactions(document, { from: "2026-03-01" })).toHaveLength(0);
  });
});
