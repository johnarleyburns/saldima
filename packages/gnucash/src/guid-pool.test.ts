// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { GuidPool } from "./guid-pool.ts";

const A = "0176bdbd429c4b4bac0e48b035f51643";
const B = "beaccedcde8943b7ab77d5e98efa8eed";
const ALL_ZERO = "0".repeat(32);
const ALL_F = "f".repeat(32);

describe("GuidPool", () => {
  it("starts empty", () => {
    const pool = new GuidPool();
    expect(pool.size).toBe(0);
  });

  it("interns a GUID and decodes it back to the identical string", () => {
    const pool = new GuidPool();
    const id = pool.intern(A);
    expect(pool.toHex(id)).toBe(A);
    expect(pool.size).toBe(1);
  });

  it("returns the same id for the same GUID interned twice, without growing", () => {
    const pool = new GuidPool();
    const first = pool.intern(A);
    const second = pool.intern(A);
    expect(second).toBe(first);
    expect(pool.size).toBe(1);
  });

  it("assigns distinct, dense ids to distinct GUIDs in intern order", () => {
    const pool = new GuidPool();
    expect(pool.intern(A)).toBe(0);
    expect(pool.intern(B)).toBe(1);
    expect(pool.intern(A)).toBe(0);
    expect(pool.intern(ALL_ZERO)).toBe(2);
    expect(pool.size).toBe(3);
  });

  it("round-trips every byte value, including all-zero and all-f GUIDs", () => {
    const pool = new GuidPool();
    const zeroId = pool.intern(ALL_ZERO);
    const fId = pool.intern(ALL_F);
    expect(pool.toHex(zeroId)).toBe(ALL_ZERO);
    expect(pool.toHex(fId)).toBe(ALL_F);
  });

  it("lookup finds an already-interned GUID without creating a new entry", () => {
    const pool = new GuidPool();
    expect(pool.lookup(A)).toBeUndefined();
    const id = pool.intern(A);
    expect(pool.lookup(A)).toBe(id);
    expect(pool.size).toBe(1);
  });

  it("rejects a GUID that is not exactly 32 lowercase hex characters", () => {
    const pool = new GuidPool();
    expect(() => pool.intern("too-short")).toThrow(RangeError);
    expect(() => pool.intern(A.toUpperCase())).toThrow(RangeError);
    expect(() => pool.intern(`${A}00`)).toThrow(RangeError);
    expect(() => pool.intern(A.replace("a", "g"))).toThrow(RangeError);
    expect(pool.size).toBe(0);
  });

  it("rejects an out-of-range or non-integer id passed to toHex", () => {
    const pool = new GuidPool();
    pool.intern(A);
    expect(() => pool.toHex(-1)).toThrow(RangeError);
    expect(() => pool.toHex(1)).toThrow(RangeError);
    expect(() => pool.toHex(1.5)).toThrow(RangeError);
  });

  it("grows its backing buffer correctly: every one of many GUIDs still round-trips", () => {
    const pool = new GuidPool();
    const guidCount = 5000;
    // Deterministic, distinct, valid-looking 32-hex-char GUIDs.
    const entries = Array.from({ length: guidCount }, (_, i) => {
      const guid = i.toString(16).padStart(32, "0");
      return { guid, id: pool.intern(guid) };
    });

    expect(pool.size).toBe(guidCount);
    expect(new Set(entries.map((e) => e.id)).size).toBe(guidCount); // all distinct
    for (const { guid, id } of entries) {
      expect(pool.toHex(id)).toBe(guid);
    }
    // Re-interning after growth still dedupes to the original id.
    const first = entries[0] as (typeof entries)[number];
    expect(pool.intern(first.guid)).toBe(first.id);
    expect(pool.size).toBe(guidCount);
  });
});
