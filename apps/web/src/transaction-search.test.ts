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
      num: "INV-1042",
      notes: "Paid early with discount",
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
    const result = searchTransactions(document);
    expect(result.transactions.map((tx) => tx.description)).toEqual([
      "February rent",
      "Invoice payment",
    ]);
    expect(result.totalMatched).toBe(2);
    expect(result.nextCursor).toBeUndefined();
  });

  it("matches a query against description, check number, notes, split memo or account name", () => {
    const document = buildDocument();
    expect(
      searchTransactions(document, { query: "invoice" }).transactions,
    ).toHaveLength(1);
    expect(
      searchTransactions(document, { query: "inv-1042" }).transactions,
    ).toHaveLength(1);
    expect(
      searchTransactions(document, { query: "paid early" }).transactions,
    ).toHaveLength(1);
    expect(
      searchTransactions(document, { query: "wire in" }).transactions,
    ).toHaveLength(1);
    expect(searchTransactions(document, { query: "sales" }).transactions).toHaveLength(
      1,
    );
    expect(
      searchTransactions(document, { query: "nonexistent" }).transactions,
    ).toHaveLength(0);
    expect(searchTransactions(document, { query: "invoice" }).totalMatched).toBe(1);
  });

  it("filters to one account", () => {
    const document = buildDocument();
    const rent = document.accounts().find((account) => account.name === "Rent");
    if (!rent) throw new Error("missing fixture account");
    const result = searchTransactions(document, { accountGuid: rent.guid });
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0]?.description).toBe("February rent");
  });

  it("filters by inclusive date range", () => {
    const document = buildDocument();
    expect(
      searchTransactions(document, { from: "2026-02-01" }).transactions,
    ).toHaveLength(1);
    expect(
      searchTransactions(document, { to: "2026-01-31" }).transactions,
    ).toHaveLength(1);
    expect(
      searchTransactions(document, { from: "2026-03-01" }).transactions,
    ).toHaveLength(0);
  });

  it("limit caps the page without changing totalMatched, for both the no-query and query paths", () => {
    const document = buildDocument();
    const noQuery = searchTransactions(document, { limit: 1 });
    expect(noQuery.transactions).toHaveLength(1);
    expect(noQuery.totalMatched).toBe(2);
    expect(noQuery.nextCursor).toBeDefined();

    // "e" matches both fixture transactions' descriptions ("Invoice
    // payment", "February rent").
    const withQuery = searchTransactions(document, { query: "e", limit: 1 });
    expect(withQuery.transactions).toHaveLength(1);
    expect(withQuery.totalMatched).toBe(2);
    expect(withQuery.nextCursor).toBeUndefined();
  });

  it("paging through with cursor (no query) reconstructs the full unlimited result", () => {
    const document = buildDocument();
    const full = searchTransactions(document);
    const collected: string[] = [];
    let cursor: number | undefined;
    for (;;) {
      const page = searchTransactions(document, {
        limit: 1,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      collected.push(...page.transactions.map((tx) => tx.guid));
      if (page.nextCursor === undefined) break;
      cursor = page.nextCursor;
    }
    expect(collected).toEqual(full.transactions.map((tx) => tx.guid));
  });
});
