// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { NullableUint32Column, Uint32Column } from "./typed-columns.ts";

describe("Uint32Column", () => {
  it("pushes, gets, and sets values and grows past its initial capacity", () => {
    const column = new Uint32Column();
    expect(column.length).toBe(0);
    for (let i = 0; i < 500; i++) {
      expect(column.push(i * 3)).toBe(i);
    }
    expect(column.length).toBe(500);
    for (let i = 0; i < 500; i++) expect(column.get(i)).toBe(i * 3);
    column.set(10, 123456);
    expect(column.get(10)).toBe(123456);
    expect(() => column.get(-1)).toThrow(RangeError);
    expect(() => column.get(500)).toThrow(RangeError);
    expect(() => column.get(1.5)).toThrow(RangeError);
    expect(() => column.set(500, 1)).toThrow(RangeError);
  });

  it("rejects values that do not fit the sentinel-free 32-bit range", () => {
    const column = new Uint32Column();
    expect(() => column.push(-1)).toThrow(RangeError);
    expect(() => column.push(0xffffffff)).toThrow(RangeError);
    expect(() => column.push(1.5)).toThrow(RangeError);
    expect(() => column.push(Number.NaN)).toThrow(RangeError);
    expect(() => column.set(0, 1)).toThrow(RangeError);
    expect(column.push(0xfffffffe)).toBe(0);
  });
});

describe("NullableUint32Column", () => {
  it("round-trips nulls alongside 32-bit values", () => {
    const column = new NullableUint32Column();
    expect(column.push(null)).toBe(0);
    expect(column.push(5)).toBe(1);
    expect(column.push(0xfffffffe)).toBe(2);
    expect(column.get(0)).toBeNull();
    expect(column.get(1)).toBe(5);
    expect(column.get(2)).toBe(0xfffffffe);
    column.set(1, null);
    expect(column.get(1)).toBeNull();
    column.set(0, 42);
    expect(column.get(0)).toBe(42);
  });

  it("grows and validates values and indices", () => {
    const column = new NullableUint32Column();
    for (let i = 0; i < 300; i++) column.push(i % 3 === 0 ? null : i);
    expect(column.length).toBe(300);
    for (let i = 0; i < 300; i++) {
      expect(column.get(i)).toBe(i % 3 === 0 ? null : i);
    }
    expect(() => column.push(-1)).toThrow(RangeError);
    expect(() => column.push(0xffffffff)).toThrow(RangeError);
    expect(() => column.get(300)).toThrow(RangeError);
    expect(() => column.set(1.5, 1)).toThrow(RangeError);
  });
});
