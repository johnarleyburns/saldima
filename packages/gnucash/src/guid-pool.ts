// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A compact, deduplicated table of GnuCash GUIDs (32 lowercase hex
 * characters -- 16 bytes), for the columnar `GncXmlDocument` internal
 * storage tracked in `docs/plans/P0.md`'s memory-budget risk. This is a
 * building block only: nothing in `packages/gnucash` reads from it yet.
 *
 * `GncXmlDocument` holds this book's resident-DOM memory as measured
 * against `fixtures/books/gronewald-gl-full.gnucash` (102,429
 * transactions, 256,232 splits): every account's, transaction's and
 * split's own GUID, plus every cross-reference (a split's `accountGuid`,
 * a transaction's parent references, and so on), is today a fresh
 * 32-character JS string. This pool interns each distinct GUID exactly
 * once into a single growable `Uint8Array` (16 raw bytes per entry)
 * instead, and hands back a dense integer id for every later reference
 * to that same GUID. `toHex` decodes an id back to the canonical
 * lowercase-hex string on demand for the public API -- there is
 * deliberately no decode cache, matching `GncXmlDocument`'s own existing
 * contract that `.accounts()`/`.transactions()` rebuild their full
 * result fresh on every call rather than caching it (see that file's
 * module doc).
 */

import { isGuid } from "./guid.ts";

const BYTES_PER_GUID = 16;
const INITIAL_CAPACITY_GUIDS = 64;

export class GuidPool {
  private readonly idByHex = new Map<string, number>();
  private bytes = new Uint8Array(BYTES_PER_GUID * INITIAL_CAPACITY_GUIDS);
  private count = 0;

  /** How many distinct GUIDs are interned. */
  get size(): number {
    return this.count;
  }

  /**
   * Interns `hex` if it hasn't been seen before and returns its id; the
   * same GUID always returns the same id. Throws a `RangeError` if `hex`
   * is not exactly 32 lowercase hex characters (the same shape
   * `CLAUDE.md`'s GUID invariant requires everywhere else in this repo).
   */
  intern(hex: string): number {
    const existing = this.idByHex.get(hex);
    if (existing !== undefined) return existing;
    if (!isGuid(hex)) {
      throw new RangeError(`invalid GUID: ${hex}`);
    }

    const id = this.count;
    this.ensureCapacityForId(id);
    const offset = id * BYTES_PER_GUID;
    for (let i = 0; i < BYTES_PER_GUID; i++) {
      this.bytes[offset + i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    this.idByHex.set(hex, id);
    this.count = id + 1;
    return id;
  }

  /**
   * The id already interned for `hex`, or `undefined` if it never has
   * been -- unlike {@linkcode intern}, this never creates a new entry.
   */
  lookup(hex: string): number | undefined {
    return this.idByHex.get(hex);
  }

  /**
   * Decodes `id`'s 16 raw bytes back to the canonical 32-lowercase-hex-
   * character GUID. Throws a `RangeError` for any id this pool never
   * issued (negative, non-integer, or `>= size`).
   */
  toHex(id: number): string {
    this.assertValidId(id);
    const offset = id * BYTES_PER_GUID;
    let hex = "";
    for (const byte of this.bytes.subarray(offset, offset + BYTES_PER_GUID)) {
      hex += byte.toString(16).padStart(2, "0");
    }
    return hex;
  }

  private assertValidId(id: number): void {
    if (!Number.isInteger(id) || id < 0 || id >= this.count) {
      throw new RangeError(`unknown GUID id: ${id}`);
    }
  }

  private ensureCapacityForId(id: number): void {
    const neededBytes = (id + 1) * BYTES_PER_GUID;
    if (neededBytes <= this.bytes.length) return;
    let newLength = this.bytes.length;
    while (newLength < neededBytes) newLength *= 2;
    const grown = new Uint8Array(newLength);
    grown.set(this.bytes);
    this.bytes = grown;
  }
}
