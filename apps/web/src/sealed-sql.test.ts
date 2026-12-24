// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { type RawSql, SealedSql } from "./sealed-sql.ts";

const KEY = btoa("k".repeat(32));

function over(
  rows: Array<Record<string, unknown>>,
  tenant = "t1",
  key = KEY,
): SealedSql {
  const raw: RawSql = {
    exec: () => ({ toArray: () => rows.map((row) => ({ ...row })) }),
  };
  return new SealedSql(raw, key, tenant);
}

describe("SealedSql", () => {
  it("hides the text, never the same way twice, and opens it on read", () => {
    const sql = over([]);
    const sealed = sql.seal("Café 8417.39");
    expect(sealed).not.toContain("8417");
    expect(sql.seal("Café 8417.39")).not.toBe(sealed);
    const read = over([{ payee: sealed, s_memo: sealed, amount: "5.00", memo: null }]);
    const opened = {
      payee: "Café 8417.39",
      s_memo: "Café 8417.39",
      amount: "5.00",
      memo: null,
    };
    expect(read.exec("SELECT").toArray()).toEqual([opened]);
    expect([...read.exec("SELECT")]).toEqual([opened]);
  });

  it("keeps empty text empty", () => {
    expect(over([]).seal("")).toBe("");
  });

  it("does not open another account's text, or changed text", () => {
    const sealed = over([]).seal("secret");
    expect(() =>
      over([{ memo: sealed }], "t2")
        .exec("")
        .toArray(),
    ).toThrow();
    const changed = `${sealed.slice(0, -6)}AAAA${sealed.slice(-2)}`;
    expect(() =>
      over([{ memo: changed }])
        .exec("")
        .toArray(),
    ).toThrow();
  });

  it("leaves other columns alone, so a stranger's text cannot break a read", () => {
    const odd = "\u0001s1:not sealed at all";
    expect(
      over([{ client_name: odd }])
        .exec("")
        .toArray(),
    ).toEqual([{ client_name: odd }]);
  });

  it("round-trips text that looks sealed", () => {
    const odd = "\u0001s1:typed by hand";
    const sealed = over([]).seal(odd);
    expect(
      over([{ memo: sealed }])
        .exec("")
        .toArray(),
    ).toEqual([{ memo: odd }]);
  });

  it("refuses to store anything without a real key", () => {
    expect(() => over([], "t1", "").seal("secret")).toThrow();
  });
});
