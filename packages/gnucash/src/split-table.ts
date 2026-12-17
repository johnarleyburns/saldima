// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A compact, columnar store for a book's `<trn:split>` scalar fields
 * (`guid`, `account`, `memo`, `action`, `reconciled-state`,
 * `reconcile-date`, `value`, `quantity`), for `GncXmlDocument`'s
 * `transactions()`/`transaction()`/`postTransaction()`/
 * `setSplitReconcileState()`/`voidTransaction()`/`unvoidTransaction()`.
 * Step (D) of the compact-representation memory work tracked in
 * `docs/plans/P0.md` -- the actual memory payoff: `fixtures/books/
 * gronewald-gl-full.gnucash` has 256,232 splits, each one today a full
 * `XmlNode` subtree (one wrapper object per scalar child, plus two
 * `Money` objects boxing four `bigint`s between them).
 *
 * Flat and book-wide, not nested per transaction: `GncXmlDocument` keeps
 * a separate `number[]` of this table's row indices per transaction (in
 * original order), since a real book's splits are always created and
 * deleted as a whole group with their owning transaction (confirmed by
 * reading `postTransaction`/`deleteTransaction`: there is no API to add
 * or remove one split from an existing transaction), so one flat,
 * append-only table serves every transaction without needing its own
 * per-transaction storage.
 *
 * `value`/`quantity` are the one real difference from `AccountTable`'s
 * write-once columns: `voidTransaction`/`unvoidTransaction` rewrite both
 * in place (zeroing them, then restoring the original), and
 * `setSplitReconcileState` rewrites `reconciled-state`/`reconcile-date`
 * the same way -- so, unlike `MoneyVector`'s own default (append-only,
 * `push` never overwrites), this table needs `set*` mutators that
 * overwrite a split's existing slot, which is why `MoneyVector.set` was
 * added alongside this table.
 *
 * A split's OTHER real content -- `<split:lot>` (GnuCash's own lot
 * tracking) and `<split:slots>` (which holds `void-former-value`/
 * `void-former-amount` while voided, and can hold arbitrary other KVP
 * data) -- is NOT represented here, for the same "keep what we do not
 * model" reason `AccountTable`'s module doc gives: `GncXmlDocument`
 * keeps those as a retained, untouched XML fragment per split (sparse,
 * keyed by this table's row index), not as columns.
 *
 * No deletion: a split is never removed on its own, only as part of
 * deleting its whole owning transaction, at which point `GncXmlDocument`
 * simply drops that transaction's row-index list -- these rows are then
 * unreachable but not reclaimed, the same trade `MoneyVector`/
 * `GuidPool`/`StringPool` already make for removal in general.
 *
 * `guid` and `accountGuid` intentionally use two *different* backing
 * stores, not one shared `GuidPool`: `accountGuid` is genuinely
 * low-cardinality (`gronewald-gl-full.gnucash` has 256,232 splits
 * referencing only ~26 distinct accounts) and benefits a lot from
 * `GuidPool`'s dedup map, but a split's own `guid` is unique by
 * definition -- every one of 256,232 entries would be a guaranteed
 * miss in that map, which still has to pay full `Map<string, number>`
 * storage for each one regardless, on top of `indexByGuid` below
 * (needed regardless, for `indexOf`'s and `push`'s own duplicate-guid
 * detection, which takes a string). That is two string-keyed maps
 * doing overlapping work for a column where one of them never earns
 * its cost. `guid` uses `UniqueGuidColumn` instead: no map at all, just
 * raw bytes. Measured end to end (this change plus the identical one
 * in `TransactionTable`, together, against `gronewald-gl-full.gnucash`):
 * parse-only retained memory dropped from 115.38 MB to 104.91 MB.
 */

import { GuidPool } from "./guid-pool.ts";
import type { Money } from "./money.ts";
import { MoneyVector } from "./money-vector.ts";
import { StringPool } from "./string-pool.ts";
import { UniqueGuidColumn } from "./unique-guid-column.ts";

export interface SplitRecord {
  readonly guid: string;
  readonly accountGuid: string;
  /** `""` means absent -- real GnuCash never writes `<split:memo>` for an empty memo. */
  readonly memo: string;
  /** `""` means absent -- same as `memo`. */
  readonly action: string;
  /** `"n"` not reconciled, `"c"` cleared, `"y"` reconciled, `"v"` voided -- GnuCash's own codes. */
  readonly reconcileState: string;
  /** Set only once `reconcileState` is `"y"`; `null` means absent. */
  readonly reconcileDate: string | null;
  readonly value: Money;
  readonly quantity: Money;
}

export class SplitTable {
  private readonly guids = new UniqueGuidColumn();
  private readonly accountGuids = new GuidPool();
  private readonly strings = new StringPool();
  private readonly values = new MoneyVector();
  private readonly quantities = new MoneyVector();
  private readonly guidId: number[] = [];
  private readonly accountGuidId: number[] = [];
  private readonly memoId: number[] = [];
  private readonly actionId: number[] = [];
  private readonly reconcileStateId: number[] = [];
  private readonly reconcileDateId: (number | null)[] = [];
  private readonly valueIndex: number[] = [];
  private readonly quantityIndex: number[] = [];
  private readonly indexByGuid = new Map<string, number>();

  /** How many splits are stored. */
  get size(): number {
    return this.guidId.length;
  }

  /** The index already assigned to `guid`, or `undefined` if it is unknown. */
  indexOf(guid: string): number | undefined {
    return this.indexByGuid.get(guid);
  }

  /** Appends `record` and returns its index. Throws a `RangeError` for a guid already in use. */
  push(record: SplitRecord): number {
    if (this.indexByGuid.has(record.guid)) {
      throw new RangeError(`duplicate split guid: ${record.guid}`);
    }
    const index = this.guidId.length;
    this.guidId.push(this.guids.push(record.guid));
    this.accountGuidId.push(this.accountGuids.intern(record.accountGuid));
    this.memoId.push(this.strings.intern(record.memo));
    this.actionId.push(this.strings.intern(record.action));
    this.reconcileStateId.push(this.strings.intern(record.reconcileState));
    this.reconcileDateId.push(
      record.reconcileDate === null ? null : this.strings.intern(record.reconcileDate),
    );
    this.valueIndex.push(this.values.push(record.value));
    this.quantityIndex.push(this.quantities.push(record.quantity));
    this.indexByGuid.set(record.guid, index);
    return index;
  }

  /** The split record at `index`. Throws a `RangeError` for a never-issued index. */
  get(index: number): SplitRecord {
    this.assertValidIndex(index);
    const reconcileDateId = this.reconcileDateId[index] as number | null;
    return {
      guid: this.guids.toHex(this.guidId[index] as number),
      accountGuid: this.accountGuids.toHex(this.accountGuidId[index] as number),
      memo: this.strings.get(this.memoId[index] as number),
      action: this.strings.get(this.actionId[index] as number),
      reconcileState: this.strings.get(this.reconcileStateId[index] as number),
      reconcileDate:
        reconcileDateId === null ? null : this.strings.get(reconcileDateId),
      value: this.values.get(this.valueIndex[index] as number),
      quantity: this.quantities.get(this.quantityIndex[index] as number),
    };
  }

  setValue(index: number, value: Money): void {
    this.assertValidIndex(index);
    this.values.set(this.valueIndex[index] as number, value);
  }

  setQuantity(index: number, quantity: Money): void {
    this.assertValidIndex(index);
    this.quantities.set(this.quantityIndex[index] as number, quantity);
  }

  setReconcileState(index: number, state: string): void {
    this.assertValidIndex(index);
    this.reconcileStateId[index] = this.strings.intern(state);
  }

  /** `null` clears the reconcile date (e.g. when a split is un-reconciled). */
  setReconcileDate(index: number, date: string | null): void {
    this.assertValidIndex(index);
    this.reconcileDateId[index] = date === null ? null : this.strings.intern(date);
  }

  private assertValidIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.guidId.length) {
      throw new RangeError(`unknown split index: ${index}`);
    }
  }
}
