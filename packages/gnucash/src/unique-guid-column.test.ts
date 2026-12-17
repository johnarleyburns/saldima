// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { UniqueGuidColumn } from "./unique-guid-column.ts";

const A = "0176bdbd429c4b4bac0e48b035f51643";
const B = "beaccedcde8943b7ab77d5e98efa8eed";
const ALL_ZERO = "0".repeat(32);
const ALL_F = "f".repeat(32);

describe("UniqueGuidColumn", () => {
  it("starts empty", () => {
    const column = new UniqueGuidColumn();
    expect(column.size).toBe(0);
  });

  it("pushes a GUID and decodes it back to the identical string", () => {
    const column = new UniqueGuidColumn();
    const id = column.push(A);
    expect(column.toHex(id)).toBe(A);
    expect(column.size).toBe(1);
  });

  it("assigns distinct, dense ids in push order, with no dedup check", () => {
    const column = new UniqueGuidColumn();
    expect(column.push(A)).toBe(0);
    expect(column.push(B)).toBe(1);
    // Unlike GuidPool.intern, pushing the same value again does NOT dedup --
    // it is a second, independent entry at a new id. Callers own uniqueness.
    expect(column.push(A)).toBe(2);
    expect(column.size).toBe(3);
    expect(column.toHex(0)).toBe(A);
    expect(column.toHex(1)).toBe(B);
    expect(column.toHex(2)).toBe(A);
  });

  it("round-trips every byte value, including all-zero and all-f GUIDs", () => {
    const column = new UniqueGuidColumn();
    const zeroId = column.push(ALL_ZERO);
    const fId = column.push(ALL_F);
    expect(column.toHex(zeroId)).toBe(ALL_ZERO);
    expect(column.toHex(fId)).toBe(ALL_F);
  });

  it("rejects a GUID that is not exactly 32 lowercase hex characters", () => {
    const column = new UniqueGuidColumn();
    expect(() => column.push("too-short")).toThrow(RangeError);
    expect(() => column.push(A.toUpperCase())).toThrow(RangeError);
    expect(() => column.push(`${A}00`)).toThrow(RangeError);
    expect(() => column.push(A.replace("a", "g"))).toThrow(RangeError);
    expect(column.size).toBe(0);
  });

  it("rejects an out-of-range or non-integer id passed to toHex", () => {
    const column = new UniqueGuidColumn();
    column.push(A);
    expect(() => column.toHex(-1)).toThrow(RangeError);
    expect(() => column.toHex(1)).toThrow(RangeError);
    expect(() => column.toHex(1.5)).toThrow(RangeError);
  });

  it("grows its backing buffer correctly: every one of many GUIDs still round-trips", () => {
    const column = new UniqueGuidColumn();
    const guidCount = 5000;
    // Deterministic, distinct, valid-looking 32-hex-char GUIDs.
    const entries = Array.from({ length: guidCount }, (_, i) => {
      const guid = i.toString(16).padStart(32, "0");
      return { guid, id: column.push(guid) };
    });

    expect(column.size).toBe(guidCount);
    expect(new Set(entries.map((e) => e.id)).size).toBe(guidCount); // all distinct
    for (const { guid, id } of entries) {
      expect(column.toHex(id)).toBe(guid);
    }
  });
});
