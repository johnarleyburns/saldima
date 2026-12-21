// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Compact open-addressing lookup table from a 32-character lowercase-hex
 * GnuCash GUID (stored as its 16 raw bytes) to a row index.
 *
 * Replacing `Map<string, number>` with this avoids retaining hundreds of
 * thousands of 32-character JS strings (and, when parsed from XML, their
 * pathological sliced-string parent retention) just to answer
 * `indexOf`/duplicate-guid checks in `TransactionTable`/`SplitTable`.
 */

import { isGuid } from "./guid.ts";

const BYTES_PER_GUID = 16;
const EMPTY = 0;
const USED = 1;
const DELETED = 2;

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function writeKey(target: Uint8Array, offset: number, hex: string): void {
  for (let i = 0; i < BYTES_PER_GUID; i++) {
    const high = hexNibble(hex.charCodeAt(i * 2));
    const low = hexNibble(hex.charCodeAt(i * 2 + 1));
    target[offset + i] = (high << 4) | low;
  }
}

function keyMatches(keys: Uint8Array, offset: number, hex: string): boolean {
  for (let i = 0; i < BYTES_PER_GUID; i++) {
    const high = hexNibble(hex.charCodeAt(i * 2));
    const low = hexNibble(hex.charCodeAt(i * 2 + 1));
    if (keys[offset + i] !== ((high << 4) | low)) return false;
  }
  return true;
}

function hashHex(hex: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < BYTES_PER_GUID; i++) {
    const high = hexNibble(hex.charCodeAt(i * 2));
    const low = hexNibble(hex.charCodeAt(i * 2 + 1));
    hash ^= (high << 4) | low;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function hashBytes(keys: Uint8Array, offset: number): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < BYTES_PER_GUID; i++) {
    hash ^= keys[offset + i] as number;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export class GuidIndex {
  private keys = new Uint8Array(BYTES_PER_GUID * 64);
  private values = new Int32Array(64);
  private states = new Uint8Array(64);
  private count = 0;
  private occupied = 0;

  get size(): number {
    return this.count;
  }

  get(hex: string): number | undefined {
    if (!isGuid(hex)) return undefined;
    const slot = this.findSlot(hex);
    if (slot === -1) return undefined;
    return this.values[slot];
  }

  has(hex: string): boolean {
    return this.get(hex) !== undefined;
  }

  /** Inserts a new guid -> value mapping. Throws on a duplicate guid. */
  set(hex: string, value: number): void {
    if (!isGuid(hex)) throw new RangeError(`invalid GUID: ${hex}`);
    if (!Number.isInteger(value) || value < 0) {
      throw new RangeError(`invalid index value: ${value}`);
    }
    // 70% load factor: linear probing stays fast while avoiding the extra
    // 2x capacity jump a 50% threshold forces on 256k-row split tables.
    if ((this.occupied + 1) * 10 >= this.states.length * 7) {
      this.rehash(this.states.length * 2);
    }
    const slot = this.insertSlot(hex);
    writeKey(this.keys, slot * BYTES_PER_GUID, hex);
    this.values[slot] = value;
    this.states[slot] = USED;
    this.count += 1;
    this.occupied += 1;
  }

  delete(hex: string): void {
    if (!isGuid(hex)) return;
    const slot = this.findSlot(hex);
    if (slot === -1) return;
    this.states[slot] = DELETED;
    this.values[slot] = -1;
    this.count -= 1;
  }

  private findSlot(hex: string): number {
    const mask = this.states.length - 1;
    let slot = hashHex(hex) & mask;
    for (;;) {
      const state = this.states[slot] as number;
      if (state === EMPTY) return -1;
      if (state === USED && keyMatches(this.keys, slot * BYTES_PER_GUID, hex)) {
        return slot;
      }
      slot = (slot + 1) & mask;
    }
  }

  private insertSlot(hex: string): number {
    const mask = this.states.length - 1;
    let slot = hashHex(hex) & mask;
    let firstDeleted = -1;
    for (;;) {
      const state = this.states[slot] as number;
      if (state === EMPTY) {
        if (firstDeleted !== -1) return firstDeleted;
        return slot;
      }
      if (state === DELETED && firstDeleted === -1) firstDeleted = slot;
      if (state === USED && keyMatches(this.keys, slot * BYTES_PER_GUID, hex)) {
        throw new RangeError(`duplicate guid: ${hex}`);
      }
      slot = (slot + 1) & mask;
    }
  }

  private rehash(capacity: number): void {
    const oldKeys = this.keys;
    const oldValues = this.values;
    const oldStates = this.states;
    const oldCapacity = oldStates.length;
    this.keys = new Uint8Array(BYTES_PER_GUID * capacity);
    this.values = new Int32Array(capacity);
    this.states = new Uint8Array(capacity);
    this.count = 0;
    this.occupied = 0;
    const mask = capacity - 1;
    for (let oldSlot = 0; oldSlot < oldCapacity; oldSlot++) {
      if (oldStates[oldSlot] !== USED) continue;
      const offset = oldSlot * BYTES_PER_GUID;
      let slot = hashBytes(oldKeys, offset) & mask;
      while (this.states[slot] !== EMPTY) slot = (slot + 1) & mask;
      this.keys.set(
        oldKeys.subarray(offset, offset + BYTES_PER_GUID),
        slot * BYTES_PER_GUID,
      );
      this.values[slot] = oldValues[oldSlot] as number;
      this.states[slot] = USED;
      this.count += 1;
      this.occupied += 1;
    }
  }
}
