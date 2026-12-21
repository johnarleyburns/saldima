// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A compact, deduplicated table of GnuCash GUIDs (32 lowercase hex
 * characters -- 16 bytes), for the columnar `GncXmlDocument` internal
 * storage tracked in `docs/plans/P0.md`'s memory-budget risk. Wired into
 * `GncXmlDocument` via `AccountTable`/`CommodityTable`/`TransactionTable`/
 * `SplitTable` for every GUID and cross-reference they store.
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

// Every possible byte value's 2-lowercase-hex-character rendering, built
// once. `toHex` indexes into this instead of calling `byte.toString(16)
// .padStart(2, "0")` per byte: that per-byte `toString`/`padStart` pair
// each allocate their own short-lived string, and building the final
// 32-character result via repeated `+=` concatenation of 16 of those
// forces V8 to build (and later collect) an internal rope/cons-string
// chain rather than one flat string. Measured against 512,464 decode
// calls (the `gronewald-gl-full.gnucash` fixture's split + account-GUID
// reference count): the `+=`/`toString`/`padStart` loop retained ~293 MB
// of live heap after GC, versus ~27 MB for this lookup-table-plus-`join`
// version -- a ~10.7x difference for behaviorally identical output. This
// matters a lot here specifically because `toHex` has no decode cache
// (see the class doc) and so pays this cost on every single call, not
// just once per distinct GUID.
const HEX_BYTE_TABLE: readonly string[] = Array.from({ length: 256 }, (_, byte) =>
  byte.toString(16).padStart(2, "0"),
);
const HEX_NIBBLE: readonly number[] = Array.from({ length: 256 }, (_, code) =>
  code >= 48 && code <= 57 ? code - 48 : code >= 97 && code <= 102 ? code - 87 : -1,
);
const FLAT_ENCODER = new TextEncoder();
const FLAT_DECODER = new TextDecoder();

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
      const high = HEX_NIBBLE[hex.charCodeAt(i * 2)] as number;
      const low = HEX_NIBBLE[hex.charCodeAt(i * 2 + 1)] as number;
      this.bytes[offset + i] = (high << 4) | low;
    }
    // Copy the key so a short substring sliced out of a huge parsed XML
    // document cannot retain the whole source string in V8.
    this.idByHex.set(FLAT_DECODER.decode(FLAT_ENCODER.encode(hex)), id);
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
    const parts = new Array<string>(BYTES_PER_GUID);
    for (let i = 0; i < BYTES_PER_GUID; i++) {
      // Safe: `this.bytes[offset + i]` is always 0-255 (it's a Uint8Array),
      // so it's always a valid HEX_BYTE_TABLE index.
      parts[i] = HEX_BYTE_TABLE[this.bytes[offset + i] as number] as string;
    }
    return parts.join("");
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
