// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { CommodityTable } from "./commodity-table.ts";

describe("CommodityTable", () => {
  it("starts empty", () => {
    const table = new CommodityTable();
    expect(table.size).toBe(0);
  });

  it("pushes a commodity and reads back the identical record", () => {
    const table = new CommodityTable();
    const index = table.push({
      space: "CURRENCY",
      id: "USD",
      name: null,
      fraction: 100,
    });
    expect(table.get(index)).toEqual({
      space: "CURRENCY",
      id: "USD",
      name: null,
      fraction: 100,
    });
    expect(table.size).toBe(1);
  });

  it("preserves a null name and a null fraction independently", () => {
    const table = new CommodityTable();
    const index = table.push({
      space: "template",
      id: "template",
      name: null,
      fraction: null,
    });
    expect(table.get(index)).toEqual({
      space: "template",
      id: "template",
      name: null,
      fraction: null,
    });
  });

  it("preserves a name with XML-special and multi-byte characters", () => {
    const table = new CommodityTable();
    const index = table.push({
      space: "NASDAQ",
      id: "ACME",
      name: "Acme & Sons <Ltd>",
      fraction: 10_000,
    });
    expect(table.get(index).name).toBe("Acme & Sons <Ltd>");
  });

  it("existsAt finds an already-pushed space/id pair without pushing a new one", () => {
    const table = new CommodityTable();
    expect(table.exists("CURRENCY", "USD")).toBe(false);
    table.push({ space: "CURRENCY", id: "USD", name: null, fraction: 100 });
    expect(table.exists("CURRENCY", "USD")).toBe(true);
    expect(table.exists("CURRENCY", "EUR")).toBe(false);
    expect(table.size).toBe(1);
  });

  it("treats space and id together as the identity: same id in a different space is distinct", () => {
    const table = new CommodityTable();
    table.push({ space: "CURRENCY", id: "ACME", name: null, fraction: 100 });
    expect(table.exists("NASDAQ", "ACME")).toBe(false);
    table.push({ space: "NASDAQ", id: "ACME", name: "Acme", fraction: 10_000 });
    expect(table.exists("NASDAQ", "ACME")).toBe(true);
    expect(table.size).toBe(2);
  });

  it("keeps every pushed record, even a duplicate space/id pair (matching a malformed real file)", () => {
    const table = new CommodityTable();
    const first = table.push({
      space: "CURRENCY",
      id: "USD",
      name: null,
      fraction: 100,
    });
    const second = table.push({
      space: "CURRENCY",
      id: "USD",
      name: null,
      fraction: 100,
    });
    expect(second).not.toBe(first);
    expect(table.size).toBe(2);
  });

  it("assigns dense indices in push order", () => {
    const table = new CommodityTable();
    expect(
      table.push({ space: "CURRENCY", id: "USD", name: null, fraction: 100 }),
    ).toBe(0);
    expect(
      table.push({ space: "CURRENCY", id: "EUR", name: null, fraction: 100 }),
    ).toBe(1);
  });

  it("rejects an out-of-range or non-integer index passed to get", () => {
    const table = new CommodityTable();
    table.push({ space: "CURRENCY", id: "USD", name: null, fraction: 100 });
    expect(() => table.get(-1)).toThrow(RangeError);
    expect(() => table.get(1)).toThrow(RangeError);
    expect(() => table.get(1.5)).toThrow(RangeError);
  });

  it("iterates every pushed record in push order via entries()", () => {
    const table = new CommodityTable();
    table.push({ space: "CURRENCY", id: "USD", name: null, fraction: 100 });
    table.push({ space: "CURRENCY", id: "EUR", name: null, fraction: 100 });
    table.push({ space: "NASDAQ", id: "ACME", name: "Acme", fraction: 10_000 });
    const all = [...table.entries()];
    expect(all.map(([, record]) => `${record.space}:${record.id}`)).toEqual([
      "CURRENCY:USD",
      "CURRENCY:EUR",
      "NASDAQ:ACME",
    ]);
    expect(all.map(([index]) => index)).toEqual([0, 1, 2]);
  });
});
