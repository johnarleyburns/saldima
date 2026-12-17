// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { TransactionTable } from "./transaction-table.ts";

const GUID_A = "1".repeat(32);
const GUID_B = "2".repeat(32);

describe("TransactionTable", () => {
  it("starts empty", () => {
    const table = new TransactionTable();
    expect(table.size).toBe(0);
  });

  it("pushes a transaction and reads back the identical record", () => {
    const table = new TransactionTable();
    const index = table.push({
      guid: GUID_A,
      currency: { space: "CURRENCY", id: "USD" },
      num: "1001",
      datePosted: "2026-01-02 10:59:00 +0000",
      dateEntered: "2026-01-02 10:59:00 +0000",
      description: "Opening balance",
    });
    expect(table.get(index)).toEqual({
      guid: GUID_A,
      currency: { space: "CURRENCY", id: "USD" },
      num: "1001",
      datePosted: "2026-01-02 10:59:00 +0000",
      dateEntered: "2026-01-02 10:59:00 +0000",
      description: "Opening balance",
    });
    expect(table.size).toBe(1);
  });

  it("preserves a null currency and an empty num independently", () => {
    const table = new TransactionTable();
    const index = table.push({
      guid: GUID_A,
      currency: null,
      num: "",
      datePosted: "2026-01-02 10:59:00 +0000",
      dateEntered: "2026-01-02 10:59:00 +0000",
      description: "",
    });
    const record = table.get(index);
    expect(record.currency).toBeNull();
    expect(record.num).toBe("");
    expect(record.description).toBe("");
  });

  it("dedupes repeated currencies and descriptions across many rows", () => {
    const table = new TransactionTable();
    for (let i = 0; i < 50; i++) {
      table.push({
        guid: i.toString(16).padStart(32, "0"),
        currency: { space: "CURRENCY", id: "USD" },
        num: "",
        datePosted: "2026-01-02 10:59:00 +0000",
        dateEntered: "2026-01-02 10:59:00 +0000",
        description: "",
      });
    }
    expect(table.size).toBe(50);
    expect(table.get(0).currency).toEqual({ space: "CURRENCY", id: "USD" });
    expect(table.get(49).currency).toEqual({ space: "CURRENCY", id: "USD" });
  });

  it("rejects a duplicate transaction guid", () => {
    const table = new TransactionTable();
    const record = {
      guid: GUID_A,
      currency: null,
      num: "",
      datePosted: "2026-01-02 10:59:00 +0000",
      dateEntered: "2026-01-02 10:59:00 +0000",
      description: "",
    };
    table.push(record);
    expect(() => table.push(record)).toThrow(RangeError);
  });

  it("finds a row's index by guid, and reports an unknown guid as undefined", () => {
    const table = new TransactionTable();
    const index = table.push({
      guid: GUID_A,
      currency: null,
      num: "",
      datePosted: "2026-01-02 10:59:00 +0000",
      dateEntered: "2026-01-02 10:59:00 +0000",
      description: "",
    });
    expect(table.indexOf(GUID_A)).toBe(index);
    expect(table.indexOf(GUID_B)).toBeUndefined();
  });

  it("deletes a row, excluding it from indexOf/entries/size, and is idempotent", () => {
    const table = new TransactionTable();
    const indexA = table.push({
      guid: GUID_A,
      currency: null,
      num: "",
      datePosted: "2026-01-02 10:59:00 +0000",
      dateEntered: "2026-01-02 10:59:00 +0000",
      description: "",
    });
    table.push({
      guid: GUID_B,
      currency: null,
      num: "",
      datePosted: "2026-01-02 10:59:00 +0000",
      dateEntered: "2026-01-02 10:59:00 +0000",
      description: "",
    });
    table.delete(indexA);
    expect(table.indexOf(GUID_A)).toBeUndefined();
    expect(table.size).toBe(1);
    expect(() => table.get(indexA)).toThrow(RangeError);
    expect([...table.entries()].map(([, record]) => record.guid)).toEqual([GUID_B]);

    // Idempotent: deleting again is a safe no-op.
    table.delete(indexA);
    expect(table.size).toBe(1);
  });

  it("rejects an out-of-range index passed to delete (never issued, not merely already-deleted)", () => {
    const table = new TransactionTable();
    expect(() => table.delete(0)).toThrow(RangeError);
  });

  it("rejects an out-of-range or deleted index passed to get", () => {
    const table = new TransactionTable();
    const index = table.push({
      guid: GUID_A,
      currency: null,
      num: "",
      datePosted: "2026-01-02 10:59:00 +0000",
      dateEntered: "2026-01-02 10:59:00 +0000",
      description: "",
    });
    expect(() => table.get(index + 1)).toThrow(RangeError);
    expect(() => table.get(-1)).toThrow(RangeError);
    table.delete(index);
    expect(() => table.get(index)).toThrow(RangeError);
  });

  it("lists every live transaction in push order, paired with its index", () => {
    const table = new TransactionTable();
    const indexA = table.push({
      guid: GUID_A,
      currency: null,
      num: "",
      datePosted: "2026-01-02 10:59:00 +0000",
      dateEntered: "2026-01-02 10:59:00 +0000",
      description: "first",
    });
    const indexB = table.push({
      guid: GUID_B,
      currency: null,
      num: "",
      datePosted: "2026-01-03 10:59:00 +0000",
      dateEntered: "2026-01-03 10:59:00 +0000",
      description: "second",
    });
    expect([...table.entries()]).toEqual([
      [indexA, table.get(indexA)],
      [indexB, table.get(indexB)],
    ]);
  });
});
