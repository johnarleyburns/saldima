// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { type Money, money } from "./money.ts";
import { MoneyVector } from "./money-vector.ts";

const INT64_MAX = 2n ** 63n - 1n;
const INT64_MIN = -(2n ** 63n);

describe("MoneyVector", () => {
  it("starts empty", () => {
    const vector = new MoneyVector();
    expect(vector.size).toBe(0);
  });

  it("pushes a Money value and reads back the identical bigint pair", () => {
    const vector = new MoneyVector();
    const index = vector.push(money(12_345n, 100n));
    const back = vector.get(index);
    expect(back.num).toBe(12_345n);
    expect(back.denom).toBe(100n);
    expect(vector.size).toBe(1);
  });

  it("assigns dense indices in push order, including repeated equal values", () => {
    const vector = new MoneyVector();
    expect(vector.push(money(1n, 100n))).toBe(0);
    expect(vector.push(money(1n, 100n))).toBe(1); // same value, new slot: this is a vector, not a dedup pool
    expect(vector.push(money(-50_000n, 100n))).toBe(2);
    expect(vector.size).toBe(3);
  });

  it("preserves the exact un-reduced form, matching money()'s own lack of normalization", () => {
    const vector = new MoneyVector();
    // 2/4 is not stored as the reduced 1/2 -- GncXmlDocument's own
    // rational() parsing never reduces what it reads either, and the
    // compact store must not silently change what a book already has.
    const index = vector.push(money(2n, 4n));
    const back = vector.get(index);
    expect(back.num).toBe(2n);
    expect(back.denom).toBe(4n);
  });

  it("round-trips negative numerators exactly", () => {
    const vector = new MoneyVector();
    const index = vector.push(money(-999_999_999n, 100n));
    expect(vector.get(index)).toEqual({ num: -999_999_999n, denom: 100n });
  });

  it("round-trips the exact int64 boundary values GnuCash's own gnc_numeric allows", () => {
    // Confirmed against the real GnuCash engine source this session
    // (libgnucash/engine/gnc-numeric.h's `struct _gnc_numeric { gint64
    // num; gint64 denom; }` and gnc-numeric.hpp's `GncNumeric` class,
    // whose private storage is `int64_t m_num; int64_t m_den;`): every
    // value a real .gnucash file can ever contain already fits exactly
    // in a signed 64-bit integer, so BigInt64Array loses no precision a
    // real book could exercise.
    const vector = new MoneyVector();
    const maxIndex = vector.push(money(INT64_MAX, INT64_MAX));
    const minIndex = vector.push(money(INT64_MIN, INT64_MAX)); // denom must stay positive
    expect(vector.get(maxIndex)).toEqual({ num: INT64_MAX, denom: INT64_MAX });
    expect(vector.get(minIndex)).toEqual({ num: INT64_MIN, denom: INT64_MAX });
  });

  it("rejects a numerator one past the int64 max, rather than silently wrapping", () => {
    // BigInt64Array itself does NOT throw on an out-of-range assignment --
    // it silently wraps modulo 2^64 (confirmed empirically this session:
    // assigning 2n**63n wraps to -(2n**63n)). MoneyVector must therefore
    // validate the range itself before ever touching the typed array, or
    // it would silently corrupt the exact value it exists to preserve.
    const vector = new MoneyVector();
    expect(() => vector.push(money(INT64_MAX + 1n, 1n))).toThrow(RangeError);
    expect(vector.size).toBe(0);
  });

  it("rejects a numerator one past the int64 min, rather than silently wrapping", () => {
    const vector = new MoneyVector();
    expect(() => vector.push(money(INT64_MIN - 1n, 1n))).toThrow(RangeError);
    expect(vector.size).toBe(0);
  });

  it("rejects a denominator one past the int64 max, rather than silently wrapping", () => {
    const vector = new MoneyVector();
    expect(() => vector.push(money(1n, INT64_MAX + 1n))).toThrow(RangeError);
    expect(vector.size).toBe(0);
  });

  it("rejects a non-positive denominator, matching money()'s own invariant", () => {
    const vector = new MoneyVector();
    // money() itself already throws constructing a zero/negative
    // denominator, so reach the vector's own guard directly.
    const zeroDenom: Money = { num: 1n, denom: 0n };
    const negativeDenom: Money = { num: 1n, denom: -5n };
    expect(() => vector.push(zeroDenom)).toThrow(RangeError);
    expect(() => vector.push(negativeDenom)).toThrow(RangeError);
    expect(vector.size).toBe(0);
  });

  it("does not corrupt an earlier entry when a later push is rejected", () => {
    const vector = new MoneyVector();
    const index = vector.push(money(42n, 100n));
    expect(() => vector.push(money(INT64_MAX + 1n, 1n))).toThrow(RangeError);
    expect(vector.get(index)).toEqual({ num: 42n, denom: 100n });
    expect(vector.size).toBe(1);
  });

  it("rejects an out-of-range or non-integer index passed to get", () => {
    const vector = new MoneyVector();
    vector.push(money(1n, 1n));
    expect(() => vector.get(-1)).toThrow(RangeError);
    expect(() => vector.get(1)).toThrow(RangeError);
    expect(() => vector.get(1.5)).toThrow(RangeError);
  });

  it("overwrites a value in place without creating a new slot", () => {
    const vector = new MoneyVector();
    const index = vector.push(money(100n, 1n));
    vector.set(index, money(0n, 1n));
    expect(vector.get(index)).toEqual({ num: 0n, denom: 1n });
    expect(vector.size).toBe(1);
  });

  it("set leaves every other entry untouched", () => {
    const vector = new MoneyVector();
    const first = vector.push(money(11n, 1n));
    const second = vector.push(money(22n, 1n));
    vector.set(second, money(99n, 1n));
    expect(vector.get(first)).toEqual({ num: 11n, denom: 1n });
    expect(vector.get(second)).toEqual({ num: 99n, denom: 1n });
  });

  it("set rejects an out-of-range index, invalid value, or non-positive denominator", () => {
    const vector = new MoneyVector();
    const index = vector.push(money(1n, 1n));
    expect(() => vector.set(-1, money(1n, 1n))).toThrow(RangeError);
    expect(() => vector.set(1, money(1n, 1n))).toThrow(RangeError);
    expect(() => vector.set(1.5, money(1n, 1n))).toThrow(RangeError);
    expect(() => vector.set(index, { num: INT64_MAX + 1n, denom: 1n })).toThrow(
      RangeError,
    );
    expect(() => vector.set(index, { num: 1n, denom: 0n })).toThrow(RangeError);
    // Rejected sets must not corrupt the existing value.
    expect(vector.get(index)).toEqual({ num: 1n, denom: 1n });
  });

  it("grows its backing buffers correctly: every one of many values still round-trips", () => {
    const vector = new MoneyVector();
    const valueCount = 5000;
    const values: Money[] = Array.from({ length: valueCount }, (_, i) =>
      money(BigInt(i) * 12_345_678_901n - 6_000_000_000_000n, 100n),
    );
    const indices = values.map((value) => vector.push(value));
    expect(vector.size).toBe(valueCount);
    for (let i = 0; i < valueCount; i++) {
      const value = values[i] as Money;
      const index = indices[i] as number;
      expect(vector.get(index)).toEqual(value);
    }
  });
});
