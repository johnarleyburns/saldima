// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A compact, append-only, UN-deduplicated store of GnuCash GUIDs (32
 * lowercase hex characters -- 16 bytes), for a column where every value
 * is already known to be unique per row -- a split's or transaction's own
 * `guid` column in `SplitTable`/`TransactionTable`, never a
 * cross-reference like `accountGuid` that repeats across many rows.
 *
 * `GuidPool` keeps an internal `Map<string, number>` so `intern` can
 * dedup repeated values to the same id -- that's real savings for a
 * column like `accountGuid` (`gronewald-gl-full.gnucash` has 256,232
 * splits referencing only ~26 distinct accounts), but for a column where
 * every value is unique by construction, that map never produces a
 * single cache hit: it just pays full `Map` storage (a 32-character
 * string key plus the map's own per-entry bucket overhead) for zero
 * dedup benefit. Worse, the table that owns this column *also* keeps its
 * own `guid -> row index` map already (needed regardless, for its public
 * `indexOf`/duplicate-guid-detection contract, which takes a string, not
 * an id) -- so routing a unique-per-row column through `GuidPool` meant
 * paying for two string-keyed maps doing overlapping work instead of
 * one. This class keeps only the second (true) one, by holding GUIDs as
 * raw bytes with no map at all: `push` always appends (the caller is
 * responsible for uniqueness, which every current caller already
 * enforces via its own index map before `push` is reached a second time
 * for the same value), and `toHex` decodes an id back to the canonical
 * string on demand, using the same lookup-table-plus-`join` approach
 * `GuidPool.toHex` uses (see that file for why: a byte-by-byte `+=`/
 * `toString(16)`/`padStart` loop is ~10.7x more expensive in practice).
 */

import { isGuid } from "./guid.ts";

const BYTES_PER_GUID = 16;
const INITIAL_CAPACITY_GUIDS = 64;

const HEX_BYTE_TABLE: readonly string[] = Array.from({ length: 256 }, (_, byte) =>
  byte.toString(16).padStart(2, "0"),
);
const HEX_NIBBLE: readonly number[] = Array.from({ length: 256 }, (_, code) =>
  code >= 48 && code <= 57 ? code - 48 : code >= 97 && code <= 102 ? code - 87 : -1,
);

export class UniqueGuidColumn {
  private bytes = new Uint8Array(BYTES_PER_GUID * INITIAL_CAPACITY_GUIDS);
  private count = 0;

  /** How many GUIDs are stored. */
  get size(): number {
    return this.count;
  }

  /**
   * Appends `hex`'s 16 raw bytes and returns its id (always equal to
   * {@linkcode size} just before this call). Throws a `RangeError` if
   * `hex` is not exactly 32 lowercase hex characters. Unlike
   * `GuidPool.intern`, this never checks for or dedups an
   * already-stored value -- pushing the same GUID twice creates two
   * independent entries at two different ids.
   */
  push(hex: string): number {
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
    this.count = id + 1;
    return id;
  }

  /**
   * Decodes `id`'s 16 raw bytes back to the canonical 32-lowercase-hex-
   * character GUID. Throws a `RangeError` for any id this column never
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
