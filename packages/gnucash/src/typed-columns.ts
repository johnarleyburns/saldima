// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Small growable typed-array columns for the compact in-memory book model.
 * These replace plain `number[]` columns (which store each entry as an
 * 8-byte tagged/double slot in V8) with dense 32-bit arrays, cutting the
 * retained footprint of high-cardinality transaction/split tables roughly
 * in half without changing any public read API.
 */

const INITIAL_CAPACITY = 64;

export class Uint32Column {
  private data = new Uint32Array(INITIAL_CAPACITY);
  private count = 0;

  get length(): number {
    return this.count;
  }

  push(value: number): number {
    if (!Number.isInteger(value) || value < 0 || value > 0xfffffffe) {
      throw new RangeError(`value does not fit in a Uint32 column: ${value}`);
    }
    const index = this.count;
    this.ensureCapacity(index);
    this.data[index] = value;
    this.count = index + 1;
    return index;
  }

  get(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) {
      throw new RangeError(`unknown column index: ${index}`);
    }
    return this.data[index] as number;
  }

  set(index: number, value: number): void {
    this.get(index);
    if (!Number.isInteger(value) || value < 0 || value > 0xfffffffe) {
      throw new RangeError(`value does not fit in a Uint32 column: ${value}`);
    }
    this.data[index] = value;
  }

  private ensureCapacity(index: number): void {
    if (index < this.data.length) return;
    let next = this.data.length;
    while (next <= index) next *= 2;
    const grown = new Uint32Array(next);
    grown.set(this.data);
    this.data = grown;
  }
}

export class NullableUint32Column {
  private data = new Uint32Array(INITIAL_CAPACITY);
  private count = 0;

  get length(): number {
    return this.count;
  }

  push(value: number | null): number {
    if (value !== null) this.assertValue(value);
    const index = this.count;
    this.ensureCapacity(index);
    this.data[index] = value === null ? 0xffffffff : value;
    this.count = index + 1;
    return index;
  }

  get(index: number): number | null {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) {
      throw new RangeError(`unknown column index: ${index}`);
    }
    const value = this.data[index] as number;
    return value === 0xffffffff ? null : value;
  }

  set(index: number, value: number | null): void {
    this.get(index);
    if (value !== null) this.assertValue(value);
    this.data[index] = value === null ? 0xffffffff : value;
  }

  private assertValue(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xfffffffe) {
      throw new RangeError(`value does not fit in a Uint32 column: ${value}`);
    }
  }

  private ensureCapacity(index: number): void {
    if (index < this.data.length) return;
    let next = this.data.length;
    while (next <= index) next *= 2;
    const grown = new Uint32Array(next);
    grown.set(this.data);
    this.data = grown;
  }
}
