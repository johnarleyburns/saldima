// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { AccountBalanceIndex } from "./account-balance-index.ts";
import { addMoney, equalsMoney, type Money, money } from "./money.ts";

const A = "accountAAAAAAAAAAAAAAAAAAAAAAAAA";
const B = "accountBBBBBBBBBBBBBBBBBBBBBBBBB";

function expectMoney(actual: Money, expected: Money): void {
  expect(equalsMoney(actual, expected)).toBe(true);
}

describe("AccountBalanceIndex", () => {
  it("returns zero for an account with no recorded splits", () => {
    const index = new AccountBalanceIndex();
    expectMoney(index.balanceAsOf(A), money(0n));
    expectMoney(index.balanceAsOf(A, "2024-01-01"), money(0n));
  });

  it("accumulates a simple chronologically-appended sequence", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-05", money(100n));
    index.recordSplit(A, 1, "2024-01-10", money(50n));
    index.recordSplit(A, 2, "2024-01-15", money(-30n));

    expectMoney(index.balanceAsOf(A, "2024-01-01"), money(0n));
    expectMoney(index.balanceAsOf(A, "2024-01-05"), money(100n));
    expectMoney(index.balanceAsOf(A, "2024-01-07"), money(100n));
    expectMoney(index.balanceAsOf(A, "2024-01-10"), money(150n));
    expectMoney(index.balanceAsOf(A, "2024-01-15"), money(120n));
    expectMoney(index.balanceAsOf(A, "2024-01-20"), money(120n));
    expectMoney(index.balanceAsOf(A), money(120n));
  });

  it("tracks independent accounts separately", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-05", money(100n));
    index.recordSplit(B, 1, "2024-01-05", money(7n));
    expectMoney(index.balanceAsOf(A), money(100n));
    expectMoney(index.balanceAsOf(B), money(7n));
  });

  // -- insert-in-middle (a backdated transaction posted after later ones
  // already exist) ------------------------------------------------------

  it("inserting a backdated split in the middle shifts every later checkpoint", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-10", money(100n)); // day2
    index.recordSplit(A, 1, "2024-01-20", money(50n)); // day4
    // Now backdate a split to day3, between the two existing ones.
    index.recordSplit(A, 2, "2024-01-15", money(10n));

    expectMoney(index.balanceAsOf(A, "2024-01-10"), money(100n)); // unaffected
    expectMoney(index.balanceAsOf(A, "2024-01-12"), money(100n));
    expectMoney(index.balanceAsOf(A, "2024-01-15"), money(110n)); // includes the backdated split
    expectMoney(index.balanceAsOf(A, "2024-01-20"), money(160n)); // shifted to include it
    expectMoney(index.balanceAsOf(A), money(160n));
  });

  it("inserting a split earlier than every existing one shifts the entire history", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-02-01", money(100n));
    index.recordSplit(A, 1, "2024-03-01", money(50n));
    // Earlier than both.
    index.recordSplit(A, 2, "2024-01-01", money(5n));

    expectMoney(index.balanceAsOf(A, "2024-01-01"), money(5n));
    expectMoney(index.balanceAsOf(A, "2024-02-01"), money(105n));
    expectMoney(index.balanceAsOf(A, "2024-03-01"), money(155n));
  });

  it("same-day splits all count toward a balanceAsOf query for that day, in any insertion order", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-10", money(100n));
    index.recordSplit(A, 1, "2024-01-10", money(5n));
    index.recordSplit(A, 2, "2024-01-10", money(-2n));
    expectMoney(index.balanceAsOf(A, "2024-01-09"), money(0n));
    expectMoney(index.balanceAsOf(A, "2024-01-10"), money(103n));
  });

  // -- delete-from-middle (deleteTransaction on a transaction dated
  // before later ones already exist) -------------------------------------

  it("removing a split from the middle shifts every later checkpoint back", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-05", money(100n));
    index.recordSplit(A, 1, "2024-01-10", money(50n));
    index.recordSplit(A, 2, "2024-01-15", money(-30n));

    index.removeSplit(A, 1); // remove the day2 (2024-01-10) entry

    expectMoney(index.balanceAsOf(A, "2024-01-05"), money(100n)); // unaffected
    expectMoney(index.balanceAsOf(A, "2024-01-10"), money(100n)); // no longer includes the removed split
    expectMoney(index.balanceAsOf(A, "2024-01-15"), money(70n)); // 100 - 30, not 120
    expectMoney(index.balanceAsOf(A), money(70n));
  });

  it("removing the earliest split shifts the entire remaining history", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-05", money(100n));
    index.recordSplit(A, 1, "2024-01-10", money(50n));

    index.removeSplit(A, 0);

    expectMoney(index.balanceAsOf(A, "2024-01-05"), money(0n));
    expectMoney(index.balanceAsOf(A, "2024-01-10"), money(50n));
  });

  it("removing the last remaining split empties that account's history", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-05", money(100n));
    index.removeSplit(A, 0);
    expectMoney(index.balanceAsOf(A), money(0n));
    expectMoney(index.balanceAsOf(A, "2024-01-05"), money(0n));
  });

  it("removing an unknown split index throws rather than silently no-op", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-05", money(100n));
    expect(() => index.removeSplit(A, 99)).toThrow(RangeError);
    expect(() => index.removeSplit(B, 0)).toThrow(RangeError);
  });

  // -- void / unvoid (a split's own value changes in place, anywhere in
  // an account's history, without moving its date) ------------------------

  it("adjusting a split's value in place (void) shifts every later checkpoint", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-05", money(100n));
    index.recordSplit(A, 1, "2024-01-10", money(50n));
    index.recordSplit(A, 2, "2024-01-15", money(-30n));

    // Void the middle split: its value becomes 0 without moving or
    // removing its checkpoint.
    index.adjustSplitValue(A, 1, money(0n));

    expectMoney(index.balanceAsOf(A, "2024-01-05"), money(100n)); // unaffected
    expectMoney(index.balanceAsOf(A, "2024-01-10"), money(100n)); // voided split contributes 0
    expectMoney(index.balanceAsOf(A, "2024-01-15"), money(70n)); // 100 + 0 - 30
  });

  it("unvoid (adjusting back to the original value) restores every later checkpoint", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-05", money(100n));
    index.recordSplit(A, 1, "2024-01-10", money(50n));
    index.recordSplit(A, 2, "2024-01-15", money(-30n));

    index.adjustSplitValue(A, 1, money(0n)); // void
    index.adjustSplitValue(A, 1, money(50n)); // unvoid: restore the original value

    expectMoney(index.balanceAsOf(A, "2024-01-10"), money(150n));
    expectMoney(index.balanceAsOf(A, "2024-01-15"), money(120n));
    expectMoney(index.balanceAsOf(A), money(120n));
  });

  it("void/unvoid composes correctly with a later backdated insert", () => {
    // Regression guard for a subtle ordering bug: void a split, THEN
    // backdate a new split in earlier than it, and confirm the voided
    // split's own (zeroed) contribution is still correctly zero, while
    // the new earlier split's value still flows through to every later
    // checkpoint including the voided one's position.
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-10", money(100n));
    index.recordSplit(A, 1, "2024-01-20", money(50n));
    index.adjustSplitValue(A, 1, money(0n)); // void the day4 split
    index.recordSplit(A, 2, "2024-01-15", money(10n)); // backdated insert between them

    expectMoney(index.balanceAsOf(A, "2024-01-10"), money(100n));
    expectMoney(index.balanceAsOf(A, "2024-01-15"), money(110n));
    expectMoney(index.balanceAsOf(A, "2024-01-20"), money(110n)); // voided split still contributes 0
  });

  it("adjusting an unknown split index throws", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-05", money(100n));
    expect(() => index.adjustSplitValue(A, 99, money(0n))).toThrow(RangeError);
    expect(() => index.adjustSplitValue(B, 0, money(0n))).toThrow(RangeError);
  });

  it("adjusting a split to its own existing value is a no-op", () => {
    const index = new AccountBalanceIndex();
    index.recordSplit(A, 0, "2024-01-05", money(100n));
    index.recordSplit(A, 1, "2024-01-10", money(50n));
    index.adjustSplitValue(A, 0, money(100n));
    expectMoney(index.balanceAsOf(A, "2024-01-05"), money(100n));
    expectMoney(index.balanceAsOf(A), money(150n));
  });

  // -- bulk build (the fast O(n log n) construction path used when
  // reindexing a whole book, which must agree exactly with one-by-one
  // incremental recording regardless of input order) ----------------------

  describe("build", () => {
    it("produces the same result as recording the same splits one at a time, in date order", () => {
      const incremental = new AccountBalanceIndex();
      incremental.recordSplit(A, 0, "2024-01-05", money(100n));
      incremental.recordSplit(A, 1, "2024-01-10", money(50n));
      incremental.recordSplit(B, 2, "2024-01-07", money(9n));

      const built = AccountBalanceIndex.build([
        { accountGuid: A, splitIndex: 0, day: "2024-01-05", value: money(100n) },
        { accountGuid: A, splitIndex: 1, day: "2024-01-10", value: money(50n) },
        { accountGuid: B, splitIndex: 2, day: "2024-01-07", value: money(9n) },
      ]);

      for (const asOf of ["2024-01-01", "2024-01-05", "2024-01-07", "2024-01-10"]) {
        expectMoney(built.balanceAsOf(A, asOf), incremental.balanceAsOf(A, asOf));
        expectMoney(built.balanceAsOf(B, asOf), incremental.balanceAsOf(B, asOf));
      }
    });

    it("sorts correctly regardless of input order (splits are read in document order, not date order)", () => {
      // Real transactions are read from the XML document in whatever
      // order they appear on disk, which is not guaranteed to be
      // chronological -- build() must sort internally.
      const built = AccountBalanceIndex.build([
        { accountGuid: A, splitIndex: 2, day: "2024-03-01", value: money(3n) },
        { accountGuid: A, splitIndex: 0, day: "2024-01-01", value: money(1n) },
        { accountGuid: A, splitIndex: 1, day: "2024-02-01", value: money(2n) },
      ]);
      expectMoney(built.balanceAsOf(A, "2024-01-01"), money(1n));
      expectMoney(built.balanceAsOf(A, "2024-02-01"), money(3n));
      expectMoney(built.balanceAsOf(A, "2024-03-01"), money(6n));
    });

    it("supports further incremental mutation after a bulk build", () => {
      const built = AccountBalanceIndex.build([
        { accountGuid: A, splitIndex: 0, day: "2024-01-05", value: money(100n) },
        { accountGuid: A, splitIndex: 1, day: "2024-01-10", value: money(50n) },
      ]);
      built.recordSplit(A, 2, "2024-01-07", money(10n)); // backdated insert after a bulk build
      built.removeSplit(A, 1);
      built.adjustSplitValue(A, 0, money(40n));

      expectMoney(built.balanceAsOf(A, "2024-01-05"), money(40n));
      expectMoney(built.balanceAsOf(A, "2024-01-07"), money(50n));
      expectMoney(built.balanceAsOf(A), money(50n));
    });

    it("builds an empty index from no splits", () => {
      const built = AccountBalanceIndex.build([]);
      expectMoney(built.balanceAsOf(A), money(0n));
    });

    it("sorts two same-day entries correctly regardless of which one is listed first", () => {
      const first = AccountBalanceIndex.build([
        { accountGuid: A, splitIndex: 0, day: "2024-01-10", value: money(3n) },
        { accountGuid: A, splitIndex: 1, day: "2024-01-10", value: money(4n) },
      ]);
      const second = AccountBalanceIndex.build([
        { accountGuid: A, splitIndex: 1, day: "2024-01-10", value: money(4n) },
        { accountGuid: A, splitIndex: 0, day: "2024-01-10", value: money(3n) },
      ]);
      expectMoney(first.balanceAsOf(A), money(7n));
      expectMoney(second.balanceAsOf(A), money(7n));
    });
  });

  // -- commutativity sanity check across randomized insert order ----------

  it("ends up at the same final all-time total regardless of the order splits are recorded in", () => {
    const entries = [
      { splitIndex: 0, day: "2024-01-01", value: money(10n) },
      { splitIndex: 1, day: "2024-01-05", value: money(-3n) },
      { splitIndex: 2, day: "2024-01-03", value: money(7n) },
      { splitIndex: 3, day: "2024-01-02", value: money(2n) },
      { splitIndex: 4, day: "2024-01-05", value: money(1n) },
    ];
    let expected = money(0n);
    for (const entry of entries) expected = addMoney(expected, entry.value);

    // Record in a different order than the splits' own chronological order.
    const index = new AccountBalanceIndex();
    for (const entry of [...entries].reverse()) {
      index.recordSplit(A, entry.splitIndex, entry.day, entry.value);
    }
    expectMoney(index.balanceAsOf(A), expected);
    expectMoney(index.balanceAsOf(A, "2024-01-05"), expected);
  });
});
