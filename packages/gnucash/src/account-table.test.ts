// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { type AccountRecord, AccountTable } from "./account-table.ts";

const ROOT = "86005bac2e7d4db89035ae61b6444853";
const ASSETS = "1f190c8e33fb43a5bf8ffb8466f2b7be";
const CHECKING = "07aa90d7739245edb10c933f635d95cb";

const rootRecord: AccountRecord = {
  guid: ROOT,
  name: "Root Account",
  type: "ROOT",
  parentGuid: null,
  commodity: null,
  commodityScu: null,
  code: "",
  description: "",
};

const assetsRecord: AccountRecord = {
  guid: ASSETS,
  name: "Assets",
  type: "ASSET",
  parentGuid: ROOT,
  commodity: { space: "CURRENCY", id: "USD" },
  commodityScu: 100,
  code: "",
  description: "Everything we own",
};

describe("AccountTable", () => {
  it("starts empty", () => {
    const table = new AccountTable();
    expect(table.size).toBe(0);
  });

  it("pushes an account and reads back the identical record", () => {
    const table = new AccountTable();
    const index = table.push(rootRecord);
    expect(table.get(index)).toEqual(rootRecord);
    expect(table.size).toBe(1);
  });

  it("preserves a non-null parent, commodity and commodityScu", () => {
    const table = new AccountTable();
    const index = table.push(assetsRecord);
    expect(table.get(index)).toEqual(assetsRecord);
  });

  it("preserves names and descriptions with XML-special and multi-byte characters", () => {
    const table = new AccountTable();
    const index = table.push({
      ...assetsRecord,
      guid: CHECKING,
      name: "Checking éè & <co>",
      description: "Main account\nsecond line",
    });
    const record = table.get(index);
    expect(record.name).toBe("Checking éè & <co>");
    expect(record.description).toBe("Main account\nsecond line");
  });

  it("rejects a duplicate guid", () => {
    const table = new AccountTable();
    table.push(rootRecord);
    expect(() => table.push(rootRecord)).toThrow(RangeError);
    expect(table.size).toBe(1);
  });

  it("indexOf finds an already-pushed account by guid; undefined otherwise", () => {
    const table = new AccountTable();
    expect(table.indexOf(ROOT)).toBeUndefined();
    const index = table.push(rootRecord);
    expect(table.indexOf(ROOT)).toBe(index);
  });

  it("updates each field independently without disturbing the others", () => {
    const table = new AccountTable();
    const index = table.push(assetsRecord);
    table.setName(index, "Renamed Assets");
    expect(table.get(index)).toEqual({ ...assetsRecord, name: "Renamed Assets" });

    table.setType(index, "BANK");
    table.setCode(index, "1000");
    table.setDescription(index, "New description");
    expect(table.get(index)).toEqual({
      ...assetsRecord,
      name: "Renamed Assets",
      type: "BANK",
      code: "1000",
      description: "New description",
    });
  });

  it("sets and clears a parent guid", () => {
    const table = new AccountTable();
    const index = table.push(rootRecord);
    table.setParentGuid(index, ASSETS);
    expect(table.get(index).parentGuid).toBe(ASSETS);
    table.setParentGuid(index, null);
    expect(table.get(index).parentGuid).toBeNull();
  });

  it("deletes an account: it disappears from entries() and indexOf, and get() throws", () => {
    const table = new AccountTable();
    const rootIndex = table.push(rootRecord);
    const assetsIndex = table.push(assetsRecord);
    table.delete(rootIndex);

    expect(table.indexOf(ROOT)).toBeUndefined();
    expect(() => table.get(rootIndex)).toThrow(RangeError);
    expect([...table.entries()].map(([index]) => index)).toEqual([assetsIndex]);
    expect(table.size).toBe(1);
  });

  it("allows re-pushing a guid after it was deleted (GUIDs are never reused by this engine, but the table itself does not forbid it)", () => {
    const table = new AccountTable();
    const index = table.push(rootRecord);
    table.delete(index);
    const newIndex = table.push(rootRecord);
    expect(table.get(newIndex)).toEqual(rootRecord);
    expect(table.indexOf(ROOT)).toBe(newIndex);
  });

  it("deleting an already-deleted index is a no-op, not an error", () => {
    const table = new AccountTable();
    const index = table.push(rootRecord);
    table.delete(index);
    expect(() => table.delete(index)).not.toThrow();
    expect(table.size).toBe(0);
  });

  it("iterates every live account in push order via entries(), skipping deleted ones", () => {
    const table = new AccountTable();
    const rootIndex = table.push(rootRecord);
    const assetsIndex = table.push(assetsRecord);
    const checkingIndex = table.push({
      ...assetsRecord,
      guid: CHECKING,
      name: "Checking",
    });
    table.delete(assetsIndex);

    const all = [...table.entries()];
    expect(all.map(([index]) => index)).toEqual([rootIndex, checkingIndex]);
    expect(all.map(([, record]) => record.guid)).toEqual([ROOT, CHECKING]);
  });

  it("rejects an out-of-range or non-integer index passed to get", () => {
    const table = new AccountTable();
    table.push(rootRecord);
    expect(() => table.get(-1)).toThrow(RangeError);
    expect(() => table.get(1)).toThrow(RangeError);
    expect(() => table.get(1.5)).toThrow(RangeError);
  });

  it("rejects an out-of-range index passed to delete (never issued, not merely already-deleted)", () => {
    const table = new AccountTable();
    table.push(rootRecord);
    expect(() => table.delete(1)).toThrow(RangeError);
    expect(() => table.delete(-1)).toThrow(RangeError);
  });
});
