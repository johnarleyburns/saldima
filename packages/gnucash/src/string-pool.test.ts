// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { StringPool } from "./string-pool.ts";

describe("StringPool", () => {
  it("starts empty", () => {
    const pool = new StringPool();
    expect(pool.size).toBe(0);
  });

  it("interns a string and decodes it back to the identical value", () => {
    const pool = new StringPool();
    const id = pool.intern("Trader Joe's");
    expect(pool.get(id)).toBe("Trader Joe's");
    expect(pool.size).toBe(1);
  });

  it("dedupes the empty string, the most common value in a real book, to one entry", () => {
    const pool = new StringPool();
    const first = pool.intern("");
    const second = pool.intern("");
    expect(second).toBe(first);
    expect(pool.size).toBe(1);
    expect(pool.get(first)).toBe("");
  });

  it("returns the same id for the same value interned twice, without growing", () => {
    const pool = new StringPool();
    const first = pool.intern("Monthly rent");
    const second = pool.intern("Monthly rent");
    expect(second).toBe(first);
    expect(pool.size).toBe(1);
  });

  it("assigns distinct, dense ids to distinct values in intern order", () => {
    const pool = new StringPool();
    expect(pool.intern("a")).toBe(0);
    expect(pool.intern("b")).toBe(1);
    expect(pool.intern("a")).toBe(0);
    expect(pool.intern("c")).toBe(2);
    expect(pool.size).toBe(3);
  });

  it("round-trips multi-byte UTF-8 text exactly: accents, XML-special chars, emoji", () => {
    const pool = new StringPool();
    const values = [
      "Checking éè & <co>",
      "Acme & Sons <Ltd>",
      "10 sh @ 151.234",
      "éè", // same string as the "éè" inside the first value above
      "🏦💰",
      "quote\" and 'apostrophe' and \\backslash\\",
      "line1\nline2\ttabbed",
    ];
    const entries = values.map((value) => ({ value, id: pool.intern(value) }));
    for (const { value, id } of entries) {
      expect(pool.get(id)).toBe(value);
    }
    // "éè" on its own must dedupe with the earlier identical JS string value.
    const standaloneAccents = entries[3] as (typeof entries)[number];
    expect(standaloneAccents.id).toBe(pool.lookup("éè"));
  });

  it("distinguishes values that share a prefix", () => {
    const pool = new StringPool();
    const short = pool.intern("Rent");
    const long = pool.intern("Rent immovable property");
    expect(pool.get(short)).toBe("Rent");
    expect(pool.get(long)).toBe("Rent immovable property");
  });

  it("lookup finds an already-interned value without creating a new entry", () => {
    const pool = new StringPool();
    expect(pool.lookup("Buy")).toBeUndefined();
    const id = pool.intern("Buy");
    expect(pool.lookup("Buy")).toBe(id);
    expect(pool.size).toBe(1);
  });

  it("rejects an out-of-range or non-integer id passed to get", () => {
    const pool = new StringPool();
    pool.intern("x");
    expect(() => pool.get(-1)).toThrow(RangeError);
    expect(() => pool.get(1)).toThrow(RangeError);
    expect(() => pool.get(1.5)).toThrow(RangeError);
  });

  it("grows its backing buffer correctly: every one of many distinct strings still round-trips", () => {
    const pool = new StringPool();
    const valueCount = 5000;
    // Varying lengths, so growth happens at irregular, non-power-of-two offsets.
    const entries = Array.from({ length: valueCount }, (_, i) => {
      const value = `transaction description number ${i} ${"x".repeat(i % 37)}`;
      return { value, id: pool.intern(value) };
    });

    expect(pool.size).toBe(valueCount);
    expect(new Set(entries.map((e) => e.id)).size).toBe(valueCount); // all distinct
    for (const { value, id } of entries) {
      expect(pool.get(id)).toBe(value);
    }
    // Re-interning after growth still dedupes to the original id.
    const first = entries[0] as (typeof entries)[number];
    expect(pool.intern(first.value)).toBe(first.id);
    expect(pool.size).toBe(valueCount);
  });

  it("handles a single very long string (forces multiple buffer doublings in one intern)", () => {
    const pool = new StringPool();
    const long = "notes ".repeat(10_000);
    const id = pool.intern(long);
    expect(pool.get(id)).toBe(long);
  });
});
