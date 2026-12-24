// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { money } from "./money.ts";
import { SplitTable } from "./split-table.ts";

const SPLIT_A = "3".repeat(32);
const SPLIT_B = "4".repeat(32);
const ACCOUNT_A = "5".repeat(32);

function baseRecord() {
  return {
    guid: SPLIT_A,
    accountGuid: ACCOUNT_A,
    memo: "",
    action: "",
    reconcileState: "n",
    reconcileDate: null,
    value: money(500000n, 100n),
    quantity: money(500000n, 100n),
  };
}

describe("SplitTable", () => {
  it("starts empty", () => {
    const table = new SplitTable();
    expect(table.size).toBe(0);
  });

  it("pushes a split and reads back the identical record", () => {
    const table = new SplitTable();
    const index = table.push(baseRecord());
    expect(table.get(index)).toEqual(baseRecord());
    expect(table.size).toBe(1);
  });

  it("knows the last day each account was reconciled, ignoring deleted splits", () => {
    const table = new SplitTable();
    const push = (digit: string, state: string, date: string | null, account = "5") =>
      table.push({
        ...baseRecord(),
        guid: digit.repeat(32),
        accountGuid: account.repeat(32),
        reconcileState: state,
        reconcileDate: date,
      });
    push("1", "y", "2026-01-31 10:59:00 +0000");
    push("2", "y", "2025-12-31 10:59:00 +0000");
    push("3", "c", null);
    table.delete(push("4", "y", "2026-02-28 10:59:00 +0000"));
    push("6", "f", "2025-11-30 10:59:00 +0000", "7");
    // Desktop GnuCash writes this for "no date".
    push("8", "y", "1970-01-01 00:00:00 +0000", "9");
    expect(table.lastReconciled()).toEqual(
      new Map([
        ["5".repeat(32), "2026-01-31"],
        ["7".repeat(32), "2025-11-30"],
      ]),
    );
  });

  it("preserves non-empty memo/action and a set reconcile date", () => {
    const table = new SplitTable();
    const index = table.push({
      ...baseRecord(),
      memo: "January pay",
      action: "Deposit",
      reconcileState: "y",
      reconcileDate: "2026-01-31 10:59:00 +0000",
    });
    const record = table.get(index);
    expect(record.memo).toBe("January pay");
    expect(record.action).toBe("Deposit");
    expect(record.reconcileState).toBe("y");
    expect(record.reconcileDate).toBe("2026-01-31 10:59:00 +0000");
  });

  it("preserves an un-reduced, signed Money exactly for value and quantity independently", () => {
    const table = new SplitTable();
    const index = table.push({
      ...baseRecord(),
      value: money(108000n, 100n),
      quantity: money(100000n, 100n), // a currency conversion: value != quantity
    });
    const record = table.get(index);
    expect(record.value).toEqual({ num: 108000n, denom: 100n });
    expect(record.quantity).toEqual({ num: 100000n, denom: 100n });
  });

  it("dedupes repeated account guids, memos, and actions across many rows", () => {
    const table = new SplitTable();
    for (let i = 0; i < 50; i++) {
      table.push({
        ...baseRecord(),
        guid: i.toString(16).padStart(32, "0"),
      });
    }
    expect(table.size).toBe(50);
    expect(table.get(0).accountGuid).toBe(ACCOUNT_A);
    expect(table.get(49).accountGuid).toBe(ACCOUNT_A);
  });

  it("rejects a duplicate split guid", () => {
    const table = new SplitTable();
    table.push(baseRecord());
    expect(() => table.push(baseRecord())).toThrow(RangeError);
  });

  it("finds a row's index by guid, and reports an unknown guid as undefined", () => {
    const table = new SplitTable();
    const index = table.push(baseRecord());
    expect(table.indexOf(SPLIT_A)).toBe(index);
    expect(table.indexOf(SPLIT_B)).toBeUndefined();
  });

  it("setValue and setQuantity overwrite in place without disturbing the other field", () => {
    const table = new SplitTable();
    const index = table.push(baseRecord());
    table.setValue(index, money(0n, 100n));
    expect(table.get(index).value).toEqual({ num: 0n, denom: 100n });
    expect(table.get(index).quantity).toEqual({ num: 500000n, denom: 100n });
    table.setQuantity(index, money(0n, 100n));
    expect(table.get(index).quantity).toEqual({ num: 0n, denom: 100n });
  });

  it("setReconcileState and setReconcileDate overwrite in place, including clearing the date to null", () => {
    const table = new SplitTable();
    const index = table.push(baseRecord());
    table.setReconcileState(index, "y");
    table.setReconcileDate(index, "2026-04-01 00:00:00 +0000");
    expect(table.get(index).reconcileState).toBe("y");
    expect(table.get(index).reconcileDate).toBe("2026-04-01 00:00:00 +0000");
    table.setReconcileState(index, "n");
    table.setReconcileDate(index, null);
    expect(table.get(index).reconcileState).toBe("n");
    expect(table.get(index).reconcileDate).toBeNull();
  });

  it("setters reject an out-of-range index", () => {
    const table = new SplitTable();
    expect(() => table.setValue(0, money(1n, 1n))).toThrow(RangeError);
    expect(() => table.setQuantity(0, money(1n, 1n))).toThrow(RangeError);
    expect(() => table.setReconcileState(0, "y")).toThrow(RangeError);
    expect(() => table.setReconcileDate(0, null)).toThrow(RangeError);
  });

  it("rejects an out-of-range or non-integer index passed to get", () => {
    const table = new SplitTable();
    const index = table.push(baseRecord());
    expect(() => table.get(index + 1)).toThrow(RangeError);
    expect(() => table.get(-1)).toThrow(RangeError);
    expect(() => table.get(1.5)).toThrow(RangeError);
  });

  it("keeps two splits in the same table fully independent", () => {
    const table = new SplitTable();
    const indexA = table.push(baseRecord());
    const indexB = table.push({ ...baseRecord(), guid: SPLIT_B, memo: "part" });
    table.setReconcileState(indexA, "c");
    expect(table.get(indexA).reconcileState).toBe("c");
    expect(table.get(indexB).reconcileState).toBe("n");
    expect(table.get(indexB).memo).toBe("part");
  });
});
