// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
  TransactionDateIndex,
  type TransactionIndexEntry,
} from "./transaction-date-index.ts";

function entry(
  txIndex: number,
  guid: string,
  datePosted: string,
  accountGuids: readonly string[],
): TransactionIndexEntry {
  return { txIndex, guid, datePosted, accountGuids };
}

/**
 * The ground truth every test below cross-checks against: filter+sort a
 * plain array of entries exactly the way `apps/web/src/
 * transaction-search.ts`'s own `searchTransactions` comparator does
 * (descending by full `datePosted`, guid ascending as the tie-break), then
 * slice. Proves the index's output is identical to "materialize everything,
 * then filter/sort/slice in JS" -- not just internally self-consistent.
 */
function groundTruth(
  entries: readonly TransactionIndexEntry[],
  query: { accountGuid?: string; from?: string; to?: string; limit?: number } = {},
): { txIndices: number[]; totalMatched: number } {
  const matched = entries.filter((e) => {
    if (query.accountGuid && !e.accountGuids.includes(query.accountGuid)) return false;
    const day = e.datePosted.slice(0, 10);
    if (query.from && day < query.from) return false;
    if (query.to && day > query.to) return false;
    return true;
  });
  matched.sort((a, b) =>
    a.datePosted === b.datePosted
      ? a.guid.localeCompare(b.guid)
      : b.datePosted.localeCompare(a.datePosted),
  );
  const totalMatched = matched.length;
  const sliced = query.limit === undefined ? matched : matched.slice(0, query.limit);
  return { txIndices: sliced.map((e) => e.txIndex), totalMatched };
}

describe("TransactionDateIndex", () => {
  describe("build", () => {
    it("returns an empty result for an empty index", () => {
      const index = TransactionDateIndex.build([]);
      expect(index.query()).toEqual({ txIndices: [], totalMatched: 0 });
    });

    it("sorts newest-first with no filters", () => {
      const entries = [
        entry(0, "a".repeat(32), "2026-01-05 00:00:00 +0000", ["bank"]),
        entry(1, "b".repeat(32), "2026-03-01 00:00:00 +0000", ["bank"]),
        entry(2, "c".repeat(32), "2026-02-01 00:00:00 +0000", ["bank"]),
      ];
      const index = TransactionDateIndex.build(entries);
      expect(index.query()).toEqual({ txIndices: [1, 2, 0], totalMatched: 3 });
      expect(index.query()).toEqual(groundTruth(entries));
    });

    it("breaks exact-timestamp ties by guid ascending", () => {
      const sameStamp = "2026-01-05 12:00:00 +0000";
      const entries = [
        entry(0, "c".repeat(32), sameStamp, ["bank"]),
        entry(1, "a".repeat(32), sameStamp, ["bank"]),
        entry(2, "b".repeat(32), sameStamp, ["bank"]),
      ];
      const index = TransactionDateIndex.build(entries);
      // Ascending guid: a, b, c -> txIndex 1, 2, 0.
      expect(index.query().txIndices).toEqual([1, 2, 0]);
      expect(index.query()).toEqual(groundTruth(entries));
    });

    it("orders same-day-different-time transactions by full timestamp, not guid", () => {
      const entries = [
        // guid would sort z < a, but the full timestamp must win.
        entry(0, "z".repeat(32), "2026-01-05 09:00:00 +0000", ["bank"]),
        entry(1, "a".repeat(32), "2026-01-05 14:00:00 +0000", ["bank"]),
      ];
      const index = TransactionDateIndex.build(entries);
      // Newest first: 14:00 (txIndex 1) before 09:00 (txIndex 0).
      expect(index.query().txIndices).toEqual([1, 0]);
      expect(index.query()).toEqual(groundTruth(entries));
    });

    it("dedupes a transaction with two splits in the same account", () => {
      const entries = [
        entry(0, "a".repeat(32), "2026-01-05 00:00:00 +0000", ["bank", "bank"]),
      ];
      const index = TransactionDateIndex.build(entries);
      expect(index.query({ accountGuid: "bank" }).txIndices).toEqual([0]);
      expect(index.query({ accountGuid: "bank" }).totalMatched).toBe(1);
    });

    it("keeps independent per-account lists", () => {
      const entries = [
        entry(0, "a".repeat(32), "2026-01-01 00:00:00 +0000", ["bank", "sales"]),
        entry(1, "b".repeat(32), "2026-01-02 00:00:00 +0000", ["rent"]),
      ];
      const index = TransactionDateIndex.build(entries);
      expect(index.query({ accountGuid: "bank" }).txIndices).toEqual([0]);
      expect(index.query({ accountGuid: "sales" }).txIndices).toEqual([0]);
      expect(index.query({ accountGuid: "rent" }).txIndices).toEqual([1]);
      expect(index.query({ accountGuid: "unknown-account" })).toEqual({
        txIndices: [],
        totalMatched: 0,
      });
    });
  });

  describe("date-range filtering", () => {
    const entries = [
      entry(0, "a".repeat(32), "2026-01-10 00:00:00 +0000", ["bank"]),
      entry(1, "b".repeat(32), "2026-02-10 00:00:00 +0000", ["bank"]),
      entry(2, "c".repeat(32), "2026-03-10 00:00:00 +0000", ["bank"]),
    ];
    const index = TransactionDateIndex.build(entries);

    it("from is inclusive", () => {
      expect(index.query({ from: "2026-02-10" })).toEqual(
        groundTruth(entries, { from: "2026-02-10" }),
      );
      expect(index.query({ from: "2026-02-10" }).txIndices).toEqual([2, 1]);
    });

    it("to is inclusive", () => {
      expect(index.query({ to: "2026-02-10" })).toEqual(
        groundTruth(entries, { to: "2026-02-10" }),
      );
      expect(index.query({ to: "2026-02-10" }).txIndices).toEqual([1, 0]);
    });

    it("from and to together narrow to a single day", () => {
      expect(index.query({ from: "2026-02-10", to: "2026-02-10" }).txIndices).toEqual([
        1,
      ]);
    });

    it("a range matching nothing returns an empty, zero-count result", () => {
      expect(index.query({ from: "2027-01-01" })).toEqual({
        txIndices: [],
        totalMatched: 0,
      });
    });
  });

  describe("limit and cursor pagination", () => {
    const entries = Array.from({ length: 10 }, (_, i) =>
      entry(
        i,
        i.toString(16).padStart(32, "0"),
        `2026-01-${String(i + 1).padStart(2, "0")} 00:00:00 +0000`,
        ["bank"],
      ),
    );
    const index = TransactionDateIndex.build(entries);

    it("limit caps the page but not totalMatched", () => {
      const page = index.query({ limit: 3 });
      expect(page.txIndices).toEqual([9, 8, 7]);
      expect(page.totalMatched).toBe(10);
      expect(page.nextCursor).toBeDefined();
    });

    it("omits nextCursor once the last page is reached", () => {
      const page = index.query({ limit: 100 });
      expect(page.txIndices).toHaveLength(10);
      expect(page.nextCursor).toBeUndefined();
    });

    it("paging through with cursor reconstructs the full unlimited result, in order, no gaps or duplicates", () => {
      const full = index.query();
      const collected: number[] = [];
      let cursor: number | undefined;
      for (;;) {
        const page = index.query({
          limit: 4,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        collected.push(...page.txIndices);
        if (page.nextCursor === undefined) break;
        cursor = page.nextCursor;
      }
      expect(collected).toEqual(full.txIndices);
    });

    it("cursor combines correctly with an account/date filter", () => {
      const page1 = index.query({ accountGuid: "bank", from: "2026-01-03", limit: 3 });
      const page2 = index.query({
        accountGuid: "bank",
        from: "2026-01-03",
        limit: 3,
        ...(page1.nextCursor !== undefined ? { cursor: page1.nextCursor } : {}),
      });
      expect(page1.totalMatched).toBe(8);
      expect([...page1.txIndices, ...page2.txIndices]).toEqual(
        groundTruth(entries, {
          accountGuid: "bank",
          from: "2026-01-03",
        }).txIndices.slice(0, 6),
      );
    });
  });

  describe("insert", () => {
    it("inserts a backdated transaction into the correct sorted position, both globally and per-account", () => {
      const entries = [
        entry(0, "a".repeat(32), "2026-01-01 00:00:00 +0000", ["bank"]),
        entry(1, "b".repeat(32), "2026-03-01 00:00:00 +0000", ["bank"]),
      ];
      const index = TransactionDateIndex.build(entries);
      index.insert(entry(2, "c".repeat(32), "2026-02-01 00:00:00 +0000", ["bank"]));
      expect(index.query().txIndices).toEqual([1, 2, 0]);
      expect(index.query({ accountGuid: "bank" }).txIndices).toEqual([1, 2, 0]);
    });

    it("inserts earlier than every existing entry", () => {
      const index = TransactionDateIndex.build([
        entry(0, "b".repeat(32), "2026-02-01 00:00:00 +0000", ["bank"]),
      ]);
      index.insert(entry(1, "a".repeat(32), "2026-01-01 00:00:00 +0000", ["bank"]));
      expect(index.query().txIndices).toEqual([0, 1]);
    });

    it("inserts into only the accounts its splits actually touch, not every account", () => {
      const index = TransactionDateIndex.build([
        entry(0, "a".repeat(32), "2026-01-01 00:00:00 +0000", ["bank"]),
      ]);
      index.insert(entry(1, "b".repeat(32), "2026-01-02 00:00:00 +0000", ["rent"]));
      expect(index.query({ accountGuid: "bank" }).txIndices).toEqual([0]);
      expect(index.query({ accountGuid: "rent" }).txIndices).toEqual([1]);
      expect(index.query().txIndices).toEqual([1, 0]);
    });

    it("a same-exact-timestamp insert lands correctly relative to the guid tie-break", () => {
      const sameStamp = "2026-01-05 12:00:00 +0000";
      const index = TransactionDateIndex.build([
        entry(0, "c".repeat(32), sameStamp, ["bank"]),
      ]);
      index.insert(entry(1, "a".repeat(32), sameStamp, ["bank"]));
      // Ascending guid among the tie: a before c.
      expect(index.query().txIndices).toEqual([1, 0]);
    });
  });

  describe("remove", () => {
    it("removes from the middle of a history, both globally and per-account", () => {
      const entries = [
        entry(0, "a".repeat(32), "2026-01-01 00:00:00 +0000", ["bank"]),
        entry(1, "b".repeat(32), "2026-02-01 00:00:00 +0000", ["bank"]),
        entry(2, "c".repeat(32), "2026-03-01 00:00:00 +0000", ["bank"]),
      ];
      const index = TransactionDateIndex.build(entries);
      index.remove(1, ["bank"]);
      expect(index.query().txIndices).toEqual([2, 0]);
      expect(index.query({ accountGuid: "bank" }).txIndices).toEqual([2, 0]);
      expect(index.query().totalMatched).toBe(2);
    });

    it("removes the earliest entry while later ones remain", () => {
      const index = TransactionDateIndex.build([
        entry(0, "a".repeat(32), "2026-01-01 00:00:00 +0000", ["bank"]),
        entry(1, "b".repeat(32), "2026-02-01 00:00:00 +0000", ["bank"]),
      ]);
      index.remove(0, ["bank"]);
      expect(index.query().txIndices).toEqual([1]);
    });

    it("removes the last remaining entry, leaving an empty index", () => {
      const index = TransactionDateIndex.build([
        entry(0, "a".repeat(32), "2026-01-01 00:00:00 +0000", ["bank"]),
      ]);
      index.remove(0, ["bank"]);
      expect(index.query()).toEqual({ txIndices: [], totalMatched: 0 });
      expect(index.query({ accountGuid: "bank" })).toEqual({
        txIndices: [],
        totalMatched: 0,
      });
    });

    it("removes from only the accounts it actually touched, leaving other accounts' lists untouched", () => {
      const index = TransactionDateIndex.build([
        entry(0, "a".repeat(32), "2026-01-01 00:00:00 +0000", ["bank", "sales"]),
        entry(1, "b".repeat(32), "2026-01-02 00:00:00 +0000", ["rent"]),
      ]);
      index.remove(0, ["bank", "sales"]);
      expect(index.query({ accountGuid: "rent" }).txIndices).toEqual([1]);
      expect(index.query({ accountGuid: "bank" }).txIndices).toEqual([]);
    });

    it("tolerates a caller-supplied accountGuid this index never recorded, and one the removed transaction didn't actually touch (defensive, not expected in practice -- GncXmlDocument always passes exactly the accounts the deleted transaction's own splits touched)", () => {
      const index = TransactionDateIndex.build([
        entry(0, "a".repeat(32), "2026-01-01 00:00:00 +0000", ["bank"]),
        entry(1, "b".repeat(32), "2026-01-02 00:00:00 +0000", ["sales"]),
      ]);
      // "sales" exists but never indexed transaction 0; "unindexed" was
      // never recorded by anything.
      expect(() => index.remove(0, ["bank", "sales", "unindexed"])).not.toThrow();
      expect(index.query({ accountGuid: "bank" }).txIndices).toEqual([]);
      expect(index.query({ accountGuid: "sales" }).txIndices).toEqual([1]);
    });

    it("throws a RangeError for an unknown transaction index", () => {
      const index = TransactionDateIndex.build([
        entry(0, "a".repeat(32), "2026-01-01 00:00:00 +0000", ["bank"]),
      ]);
      expect(() => index.remove(99, ["bank"])).toThrow(RangeError);
    });

    it("supports removing, then re-inserting a fresh transaction, and querying correctly afterward", () => {
      const index = TransactionDateIndex.build([
        entry(0, "a".repeat(32), "2026-01-01 00:00:00 +0000", ["bank"]),
        entry(1, "b".repeat(32), "2026-02-01 00:00:00 +0000", ["bank"]),
      ]);
      index.remove(0, ["bank"]);
      index.insert(entry(2, "c".repeat(32), "2026-01-15 00:00:00 +0000", ["bank"]));
      expect(index.query().txIndices).toEqual([1, 2]);
    });
  });

  describe("commutativity sanity check", () => {
    it("produces the same final index regardless of build vs. incremental insert order", () => {
      const entries = [
        entry(0, "a".repeat(32), "2026-01-10 00:00:00 +0000", ["bank", "sales"]),
        entry(1, "b".repeat(32), "2026-01-05 00:00:00 +0000", ["bank"]),
        entry(2, "c".repeat(32), "2026-01-20 00:00:00 +0000", ["rent"]),
        entry(3, "d".repeat(32), "2026-01-01 00:00:00 +0000", ["bank", "rent"]),
        entry(4, "e".repeat(32), "2026-01-15 00:00:00 +0000", ["sales"]),
      ];

      const built = TransactionDateIndex.build(entries);

      const incremental = new TransactionDateIndex();
      for (const e of entries) incremental.insert(e);

      expect(incremental.query()).toEqual(built.query());
      expect(incremental.query({ accountGuid: "bank" })).toEqual(
        built.query({ accountGuid: "bank" }),
      );
      expect(incremental.query({ accountGuid: "sales" })).toEqual(
        built.query({ accountGuid: "sales" }),
      );
      expect(incremental.query({ accountGuid: "rent" })).toEqual(
        built.query({ accountGuid: "rent" }),
      );
      expect(built.query()).toEqual(groundTruth(entries));
    });
  });
});
