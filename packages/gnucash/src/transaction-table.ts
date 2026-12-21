// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A compact, columnar store for a book's `<gnc:transaction>` scalar
 * fields (`guid`, `currency`, `num`, `date-posted`, `date-entered`,
 * `description`), for `GncXmlDocument`'s `transactions()`/
 * `transaction()`/`postTransaction()`/`deleteTransaction()`. Step (D) of
 * the compact-representation memory work tracked in `docs/plans/P0.md`
 * -- the one that actually pays for itself: `fixtures/books/
 * gronewald-gl-full.gnucash` has 102,429 transactions, each one today a
 * full `XmlNode` subtree (one wrapper object per `<trn:id>`/
 * `<trn:currency>`/`<trn:date-posted>`/`<trn:date-entered>`/
 * `<trn:description>` child, plus its own descendants).
 *
 * `guid` is stored in a `UniqueGuidColumn`, not a `GuidPool`: every
 * transaction's own guid is, by definition, never repeated, so
 * `GuidPool`'s dedup map would hold 102,429 entries that never produce a
 * single cache hit -- `indexByGuid` below already does the real
 * guid -> row lookup this table needs, so a second string-keyed map
 * buying no dedup would be pure overhead (see `SplitTable`'s module
 * doc, which carries the measured before/after for this change across
 * both tables together).
 *
 * Unlike `AccountTable`'s fields, every column here is **write-once**:
 * confirmed this session by reading every mutator in `xml-document.ts`
 * (`setSplitReconcileState`, `setTransactionDocLink`,
 * `setTransactionStatementGuid`, `setTransactionSimplefinId`,
 * `voidTransaction`, `unvoidTransaction`) -- none of them ever changes a
 * transaction's own `currency`/`num`/`date-posted`/`date-entered`/
 * `description` after `postTransaction` creates it, only split-level
 * fields (via `SplitTable`) and KVP slots (still held on the retained
 * `<trn:slots>` node, exactly as before). So this table, unlike
 * `AccountTable`, needs no `set*` mutators at all.
 *
 * A transaction's OTHER real content -- its `<trn:slots>` frame
 * (`assoc_uri`, Saldima's `statement-guid`/`simplefin-id`, `notes`,
 * `void-reason`/`void-time`/`trans-read-only`, and anything else a real
 * book's slots can hold) -- is NOT represented here, for the same
 * "keep what we do not model" reason `AccountTable`'s module doc gives:
 * `GncXmlDocument` keeps that as a retained, untouched XML fragment per
 * transaction instead.
 *
 * Deletion uses tombstones, not array splicing, for the same reason as
 * `AccountTable`: removing an entry would shift every later index,
 * invalidating any index a caller still holds.
 */

import { GuidIndex } from "./guid-index.ts";
import { StringPool } from "./string-pool.ts";
import { NullableUint32Column, Uint32Column } from "./typed-columns.ts";
import { UniqueGuidColumn } from "./unique-guid-column.ts";

export interface CommodityRef {
  readonly space: string;
  readonly id: string;
}

export interface TransactionRecord {
  readonly guid: string;
  readonly currency: CommodityRef | null;
  /** `""` means absent -- real GnuCash never writes `<trn:num>` for an empty check number. */
  readonly num: string;
  readonly datePosted: string;
  readonly dateEntered: string;
  readonly description: string;
}

export class TransactionTable {
  private readonly guids = new UniqueGuidColumn();
  private readonly strings = new StringPool();
  private readonly guidId = new Uint32Column();
  private readonly currencySpaceId = new NullableUint32Column();
  private readonly currencyIdId = new NullableUint32Column();
  private readonly numId = new Uint32Column();
  private readonly datePostedId = new Uint32Column();
  private readonly dateEnteredId = new Uint32Column();
  private readonly descriptionId = new Uint32Column();
  private readonly indexByGuid = new GuidIndex();
  private readonly deleted = new Set<number>();

  /** How many live (not deleted) transactions are stored. */
  get size(): number {
    return this.indexByGuid.size;
  }

  /** The total number of rows ever allocated (including deleted tombstones). */
  get rowCount(): number {
    return this.guidId.length;
  }

  /** The index already assigned to `guid`, or `undefined` if it is unknown or was deleted. */
  indexOf(guid: string): number | undefined {
    return this.indexByGuid.get(guid);
  }

  /** Appends `record` and returns its index. Throws a `RangeError` for a guid already in use. */
  push(record: TransactionRecord): number {
    if (this.indexByGuid.has(record.guid)) {
      throw new RangeError(`duplicate transaction guid: ${record.guid}`);
    }
    const index = this.guidId.length;
    this.guidId.push(this.guids.push(record.guid));
    this.currencySpaceId.push(
      record.currency === null ? null : this.strings.intern(record.currency.space),
    );
    this.currencyIdId.push(
      record.currency === null ? null : this.strings.intern(record.currency.id),
    );
    this.numId.push(this.strings.intern(record.num));
    this.datePostedId.push(this.strings.intern(record.datePosted));
    this.dateEnteredId.push(this.strings.intern(record.dateEntered));
    this.descriptionId.push(this.strings.intern(record.description));
    this.indexByGuid.set(record.guid, index);
    return index;
  }

  /** The transaction record at `index`. Throws a `RangeError` for a deleted or never-issued index. */
  get(index: number): TransactionRecord {
    this.assertLiveIndex(index);
    const currencySpaceId = this.currencySpaceId.get(index);
    const currencyIdId = this.currencyIdId.get(index);
    return {
      guid: this.guids.toHex(this.guidId.get(index)),
      currency:
        currencySpaceId === null || currencyIdId === null
          ? null
          : {
              space: this.strings.get(currencySpaceId),
              id: this.strings.get(currencyIdId),
            },
      num: this.strings.get(this.numId.get(index)),
      datePosted: this.strings.get(this.datePostedId.get(index)),
      dateEntered: this.strings.get(this.dateEnteredId.get(index)),
      description: this.strings.get(this.descriptionId.get(index)),
    };
  }

  /** Removes `index` from {@linkcode entries}/{@linkcode indexOf}/{@linkcode size}. A no-op if already deleted. */
  delete(index: number): void {
    if (this.deleted.has(index)) return;
    if (index < 0 || index >= this.guidId.length || !Number.isInteger(index)) {
      throw new RangeError(`unknown transaction index: ${index}`);
    }
    const guid = this.guids.toHex(this.guidId.get(index));
    this.indexByGuid.delete(guid);
    this.deleted.add(index);
  }

  /** Whether `index` has been deleted. */
  isDeleted(index: number): boolean {
    return this.deleted.has(index);
  }

  /** Every live transaction, in push order, paired with its index. */
  *entries(): IterableIterator<readonly [number, TransactionRecord]> {
    for (let index = 0; index < this.guidId.length; index++) {
      if (!this.deleted.has(index)) yield [index, this.get(index)];
    }
  }

  private assertLiveIndex(index: number): void {
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= this.guidId.length ||
      this.deleted.has(index)
    ) {
      throw new RangeError(`unknown transaction index: ${index}`);
    }
  }
}
