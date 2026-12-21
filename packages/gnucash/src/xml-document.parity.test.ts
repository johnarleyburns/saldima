// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Characterization / parity baseline for `GncXmlDocument`'s full public
 * read surface, run against the fixtures in `fixtures/books/` that were
 * built specifically for full-feature coverage (KVP slots, scheduled
 * transactions, budgets, prices, multiple commodities, reconcile state,
 * check numbers, business objects) plus the two large real-world-shaped
 * books used for the memory-budget work (`fixtures/books/README.md`).
 *
 * This file does not re-prove accounting correctness -- that is covered
 * elsewhere (`general-ledger-export.test.ts`, `quickbooks-online-
 * export.test.ts`, the sibling `saldima-accounting-verifier` project for
 * `fa-001-*`, `sqlite-book.test.ts` for the SQLite <-> XML conversion
 * itself). Its only job is to pin down exactly what every one of
 * `GncXmlDocument`'s read methods returns today for books neither
 * `xml-document.test.ts` nor `sqlite-book.test.ts` exercises through this
 * class's own surface, so a change to its *internal storage* (the compact
 * representation tracked in `docs/plans/P0.md`'s memory-budget risk) can
 * be proven to return the byte-for-byte identical result before it ships.
 * Snapshots are the baseline; if a refactor changes one, that is exactly
 * the signal to inspect, not to update blindly.
 */

import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";
import { readBookXmlText } from "./book-file.ts";
import { GncXmlDocument, readBookDocument } from "./xml-document.ts";

async function fixture(name: string): Promise<Uint8Array> {
  return new Uint8Array(
    await readFile(new URL(`../../../fixtures/books/${name}`, import.meta.url)),
  );
}

/**
 * A plain, deterministically-ordered projection of every known-object read
 * method `GncXmlDocument` exposes, suitable for `toMatchSnapshot()`. Money
 * values keep their exact bigint fields (vitest's snapshot serializer
 * prints `123n`, so precision differences are visible in the diff, not
 * silently rounded away).
 */
function characterize(doc: GncXmlDocument) {
  const byGuid = <T extends { guid: string }>(items: readonly T[]): T[] =>
    [...items].sort((a, b) => a.guid.localeCompare(b.guid));

  const invoices = byGuid(doc.invoices());
  const bills = byGuid(doc.bills());

  return {
    bookGuid: doc.bookGuid(),
    commodities: doc.commodities(),
    accounts: byGuid(doc.accounts()),
    transactions: byGuid(doc.transactions()).map((t) => ({
      ...t,
      splits: [...t.splits].sort((a, b) => a.guid.localeCompare(b.guid)),
    })),
    scheduledTransactions: byGuid(doc.scheduledTransactions()),
    budgets: byGuid(doc.budgets()),
    prices: byGuid(doc.prices()),
    statements: byGuid(doc.statements()),
    customers: byGuid(doc.customers()),
    vendors: byGuid(doc.vendors()),
    invoices: invoices.map((invoice) => ({
      invoice,
      entries: byGuid(doc.invoiceEntries(invoice.guid)),
    })),
    bills: bills.map((bill) => ({
      bill,
      entries: byGuid(doc.billEntries(bill.guid)),
    })),
  };
}

describe("GncXmlDocument parity baseline: sqlite-fidelity.gnucash", () => {
  it("characterizes every known-object read method against the richest fixture", async () => {
    const doc = await readBookDocument(await fixture("sqlite-fidelity.gnucash"));

    expect(characterize(doc)).toMatchSnapshot();

    // A handful of named, human-checkable anchors so the intent of this
    // suite is legible without opening the snapshot file.
    // 19 real accounts; fixtures/books/README.md's "22 accounts" total
    // includes the 3 scheduled-transaction template accounts, which
    // `accounts()` deliberately excludes (they are not real accounts).
    expect(doc.accounts()).toHaveLength(19);
    // 11 real transactions; like `accounts()`, `transactions()` excludes
    // the 2 scheduled-transaction template transactions (fixtures/books/
    // README.md's "13 transactions / 29 splits" counts those too).
    expect(doc.transactions()).toHaveLength(11);
    expect(doc.transactions().flatMap((t) => t.splits)).toHaveLength(25);
    expect(
      doc
        .commodities()
        .map((c) => `${c.space}:${c.id}`)
        .sort(),
    ).toEqual(
      ["CURRENCY:EUR", "CURRENCY:USD", "NASDAQ:ACME", "template:template"].sort(),
    );
    // Every reconcile state GnuCash can write; see fixtures/books/README.md.
    expect(
      new Set(doc.transactions().flatMap((t) => t.splits.map((s) => s.reconcileState))),
    ).toEqual(new Set(["n", "c", "y", "f", "v"]));
    expect(doc.scheduledTransactions()).toHaveLength(2);
    expect(doc.budgets()).toHaveLength(2);
    expect(doc.customers().length).toBeGreaterThan(0);
    expect(doc.vendors().length).toBeGreaterThan(0);
    expect(doc.invoices().length).toBeGreaterThan(0);
    expect(doc.bills().length).toBeGreaterThan(0);

    // Unknown-to-this-engine data (employees, jobs, bill terms, tax
    // tables, lots, payments -- see fixtures/books/README.md) must still
    // survive untouched: a round-trip through parse/serialize does not
    // drop it, even though no typed method ever exposes it.
    const serialized = doc.serialize();
    expect(serialized).toContain("<gnc:GncEmployee");
    expect(serialized).toContain("<gnc:GncJob");
    expect(serialized).toContain("<gnc:GncBillTerm");
    expect(serialized).toContain("<gnc:GncTaxTable");
  });

  it("round-trips sqlite-fidelity.gnucash's full characterization through serialize/parse", async () => {
    const doc = await readBookDocument(await fixture("sqlite-fidelity.gnucash"));
    const { GncXmlDocument: Doc } = await import("./xml-document.ts");
    const again = Doc.parse(doc.serialize());
    expect(characterize(again)).toEqual(characterize(doc));
  });
});

describe("GncXmlDocument parity baseline: fa-001-straight-line-equipment-depreciation.gnucash", () => {
  it("characterizes every known-object read method against the FA-001 scenario", async () => {
    const doc = await readBookDocument(
      await fixture("fa-001-straight-line-equipment-depreciation.gnucash"),
    );

    expect(characterize(doc)).toMatchSnapshot();

    expect(doc.transactions()).toHaveLength(187);
    // 8 real accounts plus the implicit root account; see fixtures/books/README.md.
    expect(doc.accounts()).toHaveLength(9);
    // Every transaction balances to zero in its own currency.
    for (const t of doc.transactions()) {
      const sum = t.splits.reduce(
        (acc, s) => acc + (s.value.num * 1n) / s.value.denom,
        0n,
      );
      expect(sum).toBe(0n);
    }
  });
});

describe("GncXmlDocument parity baseline: gronewald-gl-full.gnucash", () => {
  it("characterizes the large fixture by aggregate, not a full dump (102,429 transactions)", async () => {
    // Parse directly instead of through readBookDocument: the latter also
    // calls accounts()/transactions() up front for validation, which would
    // materialize every object once just to discard it before this test
    // does its own read pass. The wrapper's behavior is covered by
    // xml-document.test.ts and memory-budget.test.ts.
    const doc = GncXmlDocument.parse(
      await readBookXmlText(await fixture("gronewald-gl-full.gnucash")),
    );

    const accounts = doc.accounts();
    const transactions = doc.transactions();
    const splits = transactions.flatMap((t) => t.splits);

    // 25 real accounts plus the implicit root account; see
    // fixtures/books/README.md's account counts, which (like fa-001's
    // "plus the implicit root account") do not count the root itself.
    expect(accounts).toHaveLength(26);
    expect(transactions).toHaveLength(102_429);
    expect(splits).toHaveLength(256_232);

    // This fixture has none of these, per fixtures/books/README.md; a
    // compact representation must not assume that is true in general.
    expect(doc.scheduledTransactions()).toHaveLength(0);
    expect(doc.budgets()).toHaveLength(0);
    expect(doc.prices()).toHaveLength(0);
    expect(
      transactions.every((t) =>
        t.splits.every((s) => s.memo === "" && s.action === ""),
      ),
    ).toBe(true);
    expect(transactions.every((t) => t.num === "")).toBe(true);

    // Every account's balance across the whole book, as a snapshot:
    // small enough to review by eye, and the cheapest possible proof
    // that every split landed on the account it claims to, with the
    // exact bigint value GnuCash wrote, summed across all 256,232 splits.
    const balanceByAccount = new Map<string, bigint>();
    for (const split of splits) {
      const guid = split.accountGuid;
      const scaled = (split.value.num * 100n) / split.value.denom;
      balanceByAccount.set(guid, (balanceByAccount.get(guid) ?? 0n) + scaled);
    }
    const accountNameByGuid = new Map(accounts.map((a) => [a.guid, a.name]));
    const balancesByName = [...balanceByAccount.entries()]
      .map(
        ([guid, cents]) =>
          [accountNameByGuid.get(guid) ?? guid, cents.toString()] as const,
      )
      .sort(([a], [b]) => a.localeCompare(b));
    expect(balancesByName).toMatchSnapshot();

    // The book balances overall: every split ever posted sums to zero.
    const total = [...balanceByAccount.values()].reduce((a, b) => a + b, 0n);
    expect(total).toBe(0n);
  }, 180_000);
});
