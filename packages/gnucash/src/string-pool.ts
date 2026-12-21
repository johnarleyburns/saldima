// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A compact, deduplicated table of UTF-8 text (split memos and actions,
 * transaction descriptions and check numbers, account/commodity names --
 * any free-text field `GncXmlDocument` reads), for the columnar internal
 * storage tracked in `docs/plans/P0.md`'s memory-budget risk. This is a
 * building block only: nothing in `packages/gnucash` reads from it yet.
 *
 * Every distinct string is encoded to UTF-8 exactly once into a single
 * growable byte buffer; repeated values -- the empty string above all,
 * since most memo/action/num fields in a real book are `""` (measured
 * against `fixtures/books/gronewald-gl-full.gnucash`: every one of its
 * 256,232 splits has an empty memo and action, and every one of its
 * 102,429 transactions has an empty `num`) -- share one entry instead of
 * each reference allocating its own JS string. `get` decodes an id back
 * to the original string on demand -- there is deliberately no decode
 * cache, matching `GncXmlDocument`'s own existing contract that its read
 * methods rebuild their result fresh on every call rather than caching
 * it (see that file's module doc).
 */

const INITIAL_CAPACITY_BYTES = 1024;

export class StringPool {
  private readonly idByValue = new Map<string, number>();
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private bytes = new Uint8Array(INITIAL_CAPACITY_BYTES);
  private bytesUsed = 0;
  private readonly offsetByid: number[] = [];
  private readonly lengthByid: number[] = [];

  /** How many distinct strings are interned. */
  get size(): number {
    return this.offsetByid.length;
  }

  /**
   * Interns `value` if it hasn't been seen before and returns its id;
   * the same string value always returns the same id, regardless of
   * whether it is the same JS string instance.
   */
  intern(value: string): number {
    const existing = this.idByValue.get(value);
    if (existing !== undefined) return existing;

    const encoded = this.encoder.encode(value);
    const id = this.offsetByid.length;
    this.ensureCapacity(this.bytesUsed + encoded.length);
    this.bytes.set(encoded, this.bytesUsed);
    this.offsetByid.push(this.bytesUsed);
    this.lengthByid.push(encoded.length);
    this.bytesUsed += encoded.length;
    // Decode once to a flat copy for the lookup map. V8's `String.slice`
    // from a parsed XML document creates a SlicedString whose parent is
    // the entire 100+ MB XML string; retaining those keys in this Map
    // would keep the whole source document alive for the book's lifetime.
    // Map keys are only unique values (dates, descriptions, currencies),
    // so this copy is tiny compared with the retained XML string.
    this.idByValue.set(this.decoder.decode(encoded), id);
    return id;
  }

  /**
   * The id already interned for `value`, or `undefined` if it never has
   * been -- unlike {@linkcode intern}, this never creates a new entry.
   */
  lookup(value: string): number | undefined {
    return this.idByValue.get(value);
  }

  /**
   * Decodes `id`'s UTF-8 bytes back to the original string. Throws a
   * `RangeError` for any id this pool never issued (negative,
   * non-integer, or `>= size`).
   */
  get(id: number): string {
    if (!Number.isInteger(id) || id < 0 || id >= this.offsetByid.length) {
      throw new RangeError(`unknown string id: ${id}`);
    }
    // Safe: `id` was just bounds-checked against offsetByid.length, and
    // lengthByid is always the same length as offsetByid.
    const offset = this.offsetByid[id] as number;
    const length = this.lengthByid[id] as number;
    return this.decoder.decode(this.bytes.subarray(offset, offset + length));
  }

  private ensureCapacity(neededBytes: number): void {
    if (neededBytes <= this.bytes.length) return;
    let newLength = this.bytes.length;
    while (newLength < neededBytes) newLength *= 2;
    const grown = new Uint8Array(newLength);
    grown.set(this.bytes.subarray(0, this.bytesUsed));
    this.bytes = grown;
  }
}
