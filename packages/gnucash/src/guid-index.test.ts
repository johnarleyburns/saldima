// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { GuidIndex } from "./guid-index.ts";

const A = "0176bdbd429c4b4bac0e48b035f51643";
const B = "beaccedcde8943b7ab77d5e98efa8eed";

describe("GuidIndex", () => {
  it("starts empty and misses unknown or malformed guids", () => {
    const index = new GuidIndex();
    expect(index.size).toBe(0);
    expect(index.get(A)).toBeUndefined();
    expect(index.has(A)).toBe(false);
    expect(index.get("too-short")).toBeUndefined();
    expect(index.get(A.toUpperCase())).toBeUndefined();
  });

  it("stores, looks up, and deletes mappings", () => {
    const index = new GuidIndex();
    index.set(A, 7);
    index.set(B, 9);
    expect(index.size).toBe(2);
    expect(index.get(A)).toBe(7);
    expect(index.get(B)).toBe(9);
    expect(index.has(A)).toBe(true);
    index.delete(A);
    expect(index.get(A)).toBeUndefined();
    expect(index.size).toBe(1);
    expect(index.get(B)).toBe(9);
    // Deleting a missing key is a no-op, including malformed keys.
    index.delete(A);
    index.delete("not-a-guid");
    expect(index.size).toBe(1);
  });

  it("rejects duplicate keys, invalid guids, and invalid row values", () => {
    const index = new GuidIndex();
    index.set(A, 1);
    expect(() => index.set(A, 2)).toThrow(RangeError);
    expect(() => index.set("bad", 2)).toThrow(RangeError);
    expect(() => index.set(B, -1)).toThrow(RangeError);
    expect(() => index.set(B, 1.5)).toThrow(RangeError);
    expect(index.size).toBe(1);
  });

  it("rehashes as it grows and preserves every mapping", () => {
    const index = new GuidIndex();
    const count = 5000;
    for (let i = 0; i < count; i++) {
      index.set(i.toString(16).padStart(32, "0"), i);
    }
    expect(index.size).toBe(count);
    for (let i = 0; i < count; i++) {
      expect(index.get(i.toString(16).padStart(32, "0"))).toBe(i);
    }
  });

  it("reuses deleted slots without losing live entries", () => {
    const index = new GuidIndex();
    for (let i = 0; i < 200; i++) {
      index.set(i.toString(16).padStart(32, "0"), i);
    }
    for (let i = 0; i < 200; i += 2) {
      index.delete(i.toString(16).padStart(32, "0"));
    }
    for (let i = 1; i < 200; i += 2) {
      index.set((i + 1000).toString(16).padStart(32, "0"), i);
    }
    expect(index.size).toBe(200);
    for (let i = 1; i < 200; i += 2) {
      expect(index.get((i + 1000).toString(16).padStart(32, "0"))).toBe(i);
      expect(index.get(i.toString(16).padStart(32, "0"))).toBe(i);
    }
    for (let i = 0; i < 200; i += 2) {
      expect(index.get(i.toString(16).padStart(32, "0"))).toBeUndefined();
    }
  });
});
