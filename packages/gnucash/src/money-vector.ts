// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A compact, append-only store of `Money` values (exact bigint
 * numerator/denominator pairs), for the columnar `GncXmlDocument`
 * internal storage tracked in `docs/plans/P0.md`'s memory-budget risk.
 * Wired into `GncXmlDocument` via `SplitTable` (compact-representation
 * step D) for every split's `value`/`quantity`.
 *
 * Unlike the sibling `GuidPool`/`StringPool` interning primitives (a
 * separate, independent PR), this is a vector, not a deduplicating pool:
 * `push` always appends a new slot, even for a
 * value equal to one already stored (two splits legitimately posting the
 * same $0.00 are not "the same value" the way two splits with an empty
 * memo are -- there is no reuse to exploit here, so this class does not
 * try). The saving is purely representational: two `BigInt64Array`
 * columns (16 bytes per `Money`, read with zero float conversion) in
 * place of one boxed `{ num: bigint, denom: bigint }` object per value,
 * which costs far more than 16 bytes once V8's per-object and per-BigInt
 * header overhead is counted.
 *
 * **Why `BigInt64Array`, not `Float64Array`/`Int32Array`:** confirmed
 * this session against the real GnuCash engine source (read for
 * behavior only), not merely assumed --
 * `libgnucash/engine/gnc-numeric.h`'s C struct (`struct _gnc_numeric {
 * gint64 num; gint64 denom; }`) and `gnc-numeric.hpp`'s `GncNumeric`
 * class (private storage `int64_t m_num; int64_t m_den;`, and its
 * `GncNumeric(int64_t, int64_t)` constructor -- the only one that builds
 * a value directly from two integers) both show GnuCash's own numeric
 * type is a fixed signed-64-bit numerator/denominator pair. Every value
 * a real `.gnucash` file can ever contain therefore already fits
 * exactly in an `int64`, so storing it in a `BigInt64Array` loses no
 * precision a real book could exercise -- unlike `Float64Array`, which
 * cannot exactly represent every `int64` (loses precision above 2^53)
 * and must not be used for money, full stop.
 *
 * One incidental finding from that same reading, noted here rather than
 * acted on: `gnc-numeric.hpp`'s `GncNumeric(gnc_numeric)` constructor
 * comment describes a legacy convention where a *negative* denominator
 * in the old C `gnc_numeric` means "multiply the numerator by the
 * denominator instead of dividing." `GncXmlDocument`'s existing
 * `rational()` parser (`book-file.ts`) does not implement that
 * convention -- it rejects a non-positive denominator outright via
 * `money()`'s own validation, as this class does too. That is a
 * pre-existing characteristic of current parsing, not something this
 * compact store changes: Phase 1's job is to reproduce current
 * behavior exactly, not to independently reinterpret raw XML, so this
 * class's validation intentionally matches `money()`'s, not
 * `gnc_numeric`'s full legacy grammar.
 *
 * **Why `push`/`get` validate range themselves:** `BigInt64Array` does
 * not throw on an out-of-range assignment -- per the `TypedArray`
 * spec it silently wraps the value modulo 2**64 (confirmed empirically
 * this session: assigning `2n**63n` -- one past the signed 64-bit max --
 * wraps to `-(2n**63n)` with no error). Relying on the typed array to
 * catch an out-of-range value would therefore silently corrupt the
 * exact value this class exists to preserve; `push` checks the range
 * explicitly and throws instead.
 */

import { type Money, money } from "./money.ts";

const INITIAL_CAPACITY = 64;
const INT64_MAX = 2n ** 63n - 1n;
const INT64_MIN = -(2n ** 63n);

function assertFitsInInt64(value: bigint, label: string): void {
  if (value < INT64_MIN || value > INT64_MAX) {
    throw new RangeError(`${label} does not fit in a signed 64-bit integer: ${value}`);
  }
}

export class MoneyVector {
  private numerators = new BigInt64Array(INITIAL_CAPACITY);
  private denominators = new BigInt64Array(INITIAL_CAPACITY);
  private count = 0;

  /** How many `Money` values have been pushed. */
  get size(): number {
    return this.count;
  }

  /**
   * Appends `value` and returns its index. Always creates a new slot --
   * see the class doc for why this is a vector, not a dedup pool. Throws
   * a `RangeError`, leaving this vector completely unchanged, if
   * `value.num`/`value.denom` does not fit in a signed 64-bit integer or
   * `value.denom` is not positive (the same invariant `money()` already
   * enforces at construction).
   */
  push(value: Money): number {
    assertFitsInInt64(value.num, "numerator");
    assertFitsInInt64(value.denom, "denominator");
    if (value.denom <= 0n) {
      throw new RangeError("denominator must be positive");
    }

    const index = this.count;
    this.ensureCapacityForIndex(index);
    this.numerators[index] = value.num;
    this.denominators[index] = value.denom;
    this.count = index + 1;
    return index;
  }

  /**
   * The exact `Money` value at `index`, in the same un-reduced form it
   * was pushed with. Throws a `RangeError` for any index this vector
   * never issued (negative, non-integer, or `>= size`).
   */
  get(index: number): Money {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) {
      throw new RangeError(`unknown Money index: ${index}`);
    }
    // Safe: BigInt64Array elements are always real bigints (never
    // `undefined`), unlike a plain array under noUncheckedIndexedAccess.
    return money(this.numerators[index] as bigint, this.denominators[index] as bigint);
  }

  /**
   * Overwrites the `Money` value already at `index` in place -- unlike
   * {@linkcode push}, this does not create a new slot. Needed for
   * `voidTransaction`/`unvoidTransaction`, which rewrite a split's
   * `value`/`quantity` to zero (and back) without changing its identity
   * or its slot in the owning table. Throws a `RangeError`, leaving this
   * vector completely unchanged, for the same reasons as `push`: an
   * index this vector never issued, or a value that does not fit in a
   * signed 64-bit integer or has a non-positive denominator.
   */
  set(index: number, value: Money): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) {
      throw new RangeError(`unknown Money index: ${index}`);
    }
    assertFitsInInt64(value.num, "numerator");
    assertFitsInInt64(value.denom, "denominator");
    if (value.denom <= 0n) {
      throw new RangeError("denominator must be positive");
    }
    this.numerators[index] = value.num;
    this.denominators[index] = value.denom;
  }

  private ensureCapacityForIndex(index: number): void {
    if (index < this.numerators.length) return;
    let newLength = this.numerators.length;
    while (newLength <= index) newLength *= 2;
    const growNumerators = new BigInt64Array(newLength);
    growNumerators.set(this.numerators);
    this.numerators = growNumerators;
    const growDenominators = new BigInt64Array(newLength);
    growDenominators.set(this.denominators);
    this.denominators = growDenominators;
  }
}
