// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A compact, columnar store for a book's `<gnc:commodity>` scalar fields
 * (`space`, `id`, `name`, `fraction`), for `GncXmlDocument`'s
 * `commodities()`/`ensureCommodity()`. Step (C) of the compact-
 * representation memory work tracked in `docs/plans/P0.md`.
 *
 * Commodities have no GnuCash GUID (they're identified by their
 * `space`/`id` pair), and a book typically has only a handful (one per
 * currency/security in use), so this is a much smaller structure than
 * {@linkcode AccountTable} -- a plain growable array of small records
 * plus `StringPool`-interned text, no `GuidPool` and no delete support
 * (`GncXmlDocument` never deletes a commodity, matching its existing
 * behavior). `push` never deduplicates: a book with a genuinely
 * duplicate `space`/`id` pair (malformed, but not something this engine
 * should silently collapse) keeps every entry, exactly as the existing
 * generic-node `commodities()` read already does.
 *
 * A commodity's OTHER real fields (`xcode`, `get_quotes`, `quote_source`,
 * `quote_tz`, and any KVP slots) are not modeled by `XmlCommodity` and
 * are not represented here either -- `GncXmlDocument` keeps those as a
 * retained, untouched XML fragment per commodity (see its own module
 * doc), not as columns in this table.
 */

import { StringPool } from "./string-pool.ts";

export interface CommodityRecord {
  readonly space: string;
  readonly id: string;
  readonly name: string | null;
  readonly fraction: number | null;
}

function key(space: string, id: string): string {
  return `${space}\u0000${id}`;
}

export class CommodityTable {
  private readonly strings = new StringPool();
  private readonly spaceId: number[] = [];
  private readonly idId: number[] = [];
  private readonly nameId: (number | null)[] = [];
  private readonly fraction: (number | null)[] = [];
  private readonly deleted = new Set<number>();
  /** First-occurrence index for each distinct space/id pair; existence-only, see {@linkcode exists}. */
  private readonly firstIndexByKey = new Map<string, number>();

  /** How many commodity records are stored (duplicates counted individually). */
  get size(): number {
    return this.spaceId.length;
  }

  /** Whether any commodity with this exact `space`/`id` pair has been pushed. */
  exists(space: string, id: string): boolean {
    const index = this.firstIndexByKey.get(key(space, id));
    return index !== undefined && !this.deleted.has(index);
  }

  /** Index of the first live commodity with this exact `space`/`id` pair, if any. */
  indexOf(space: string, id: string): number | undefined {
    const index = this.firstIndexByKey.get(key(space, id));
    return index !== undefined && !this.deleted.has(index) ? index : undefined;
  }

  setName(index: number, name: string | null): void {
    this.assertValidIndex(index);
    this.nameId[index] = name === null ? null : this.strings.intern(name);
  }

  setFraction(index: number, fraction: number | null): void {
    this.assertValidIndex(index);
    this.fraction[index] = fraction;
  }

  delete(index: number): void {
    this.assertValidIndex(index);
    const record = this.get(index);
    this.deleted.add(index);
    const k = key(record.space, record.id);
    if (this.firstIndexByKey.get(k) === index) {
      this.firstIndexByKey.delete(k);
      for (let candidate = index + 1; candidate < this.spaceId.length; candidate++) {
        if (this.deleted.has(candidate)) continue;
        const other = this.get(candidate);
        if (key(other.space, other.id) === k) {
          this.firstIndexByKey.set(k, candidate);
          break;
        }
      }
    }
  }

  /** Appends `record` and returns its index. Always creates a new slot; see the class doc. */
  push(record: CommodityRecord): number {
    const index = this.spaceId.length;
    this.spaceId.push(this.strings.intern(record.space));
    this.idId.push(this.strings.intern(record.id));
    this.nameId.push(record.name === null ? null : this.strings.intern(record.name));
    this.fraction.push(record.fraction);
    const k = key(record.space, record.id);
    if (!this.firstIndexByKey.has(k)) this.firstIndexByKey.set(k, index);
    return index;
  }

  /** The commodity record at `index`. Throws a `RangeError` for any index this table never issued. */
  get(index: number): CommodityRecord {
    this.assertValidIndex(index);
    const nameId = this.nameId[index] as number | null;
    return {
      space: this.strings.get(this.spaceId[index] as number),
      id: this.strings.get(this.idId[index] as number),
      name: nameId === null ? null : this.strings.get(nameId),
      fraction: this.fraction[index] as number | null,
    };
  }

  /** Every record, in push order, paired with its index. */
  *entries(): IterableIterator<readonly [number, CommodityRecord]> {
    for (let index = 0; index < this.spaceId.length; index++) {
      if (!this.deleted.has(index)) yield [index, this.get(index)];
    }
  }

  private assertValidIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.spaceId.length) {
      throw new RangeError(`unknown commodity index: ${index}`);
    }
  }
}
