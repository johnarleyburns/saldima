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

import { GuidIndex } from "./guid-index.ts";
import { GuidPool } from "./guid-pool.ts";
import { equalsMoney, type Money } from "./money.ts";
import { MoneyVector } from "./money-vector.ts";
import { StringPool } from "./string-pool.ts";
import { NullableUint32Column, Uint32Column } from "./typed-columns.ts";
import { UniqueGuidColumn } from "./unique-guid-column.ts";

export interface SplitRecord {
  readonly guid: string;
  readonly accountGuid: string;
  /** `""` means absent -- real GnuCash never writes `<split:memo>` for an empty memo. */
  readonly memo: string;
  /** `""` means absent -- same as `memo`. */
  readonly action: string;
  /** `"n"` not reconciled, `"c"` cleared, `"y"` reconciled, `"f"` frozen, `"v"` voided -- GnuCash's own codes. */
  readonly reconcileState: string;
  /** Set once `reconcileState` is `"y"` or `"f"`; `null` means absent. */
  readonly reconcileDate: string | null;
  readonly value: Money;
  readonly quantity: Money;
}

export class SplitTable {
  private readonly guids = new UniqueGuidColumn();
  private readonly accountGuids = new GuidPool();
  private readonly strings = new StringPool();
  /** One shared money pool: value and quantity share an id when equal (the normal case). */
  private readonly moneys = new MoneyVector();
  private readonly guidId = new Uint32Column();
  private readonly accountGuidId = new Uint32Column();
  private readonly memoId = new Uint32Column();
  private readonly actionId = new Uint32Column();
  private readonly reconcileStateId = new Uint32Column();
  private readonly reconcileDateId = new NullableUint32Column();
  private readonly valueIndex = new Uint32Column();
  private readonly quantityIndex = new Uint32Column();
  private readonly indexByGuid = new GuidIndex();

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
    const valueId = this.moneys.push(record.value);
    const quantityId = equalsMoney(record.value, record.quantity)
      ? valueId
      : this.moneys.push(record.quantity);
    this.valueIndex.push(valueId);
    this.quantityIndex.push(quantityId);
    this.indexByGuid.set(record.guid, index);
    return index;
  }

  /**
   * Frees `guid` from the live GUID lookup after its owning transaction is
   * deleted/rewritten. The row's compact columns stay in the append-only
   * backing arrays (unreachable), matching `TransactionTable.delete`'s
   * tombstone trade.
   */
  delete(index: number): void {
    this.assertValidIndex(index);
    this.indexByGuid.delete(this.guids.toHex(this.guidId.get(index)));
  }

  /** The split record at `index`. Throws a `RangeError` for a never-issued index. */
  get(index: number): SplitRecord {
    this.assertValidIndex(index);
    const reconcileDateId = this.reconcileDateId.get(index);
    return {
      guid: this.guids.toHex(this.guidId.get(index)),
      accountGuid: this.accountGuids.toHex(this.accountGuidId.get(index)),
      memo: this.strings.get(this.memoId.get(index)),
      action: this.strings.get(this.actionId.get(index)),
      reconcileState: this.strings.get(this.reconcileStateId.get(index)),
      reconcileDate:
        reconcileDateId === null ? null : this.strings.get(reconcileDateId),
      value: this.moneys.get(this.valueIndex.get(index)),
      quantity: this.moneys.get(this.quantityIndex.get(index)),
    };
  }

  setValue(index: number, value: Money): void {
    this.assertValidIndex(index);
    const valueId = this.valueIndex.get(index);
    const quantityId = this.quantityIndex.get(index);
    if (valueId === quantityId) {
      const previous = this.moneys.get(valueId);
      if (!equalsMoney(previous, value)) {
        const quantityCopy = this.moneys.push(previous);
        this.quantityIndex.set(index, quantityCopy);
        const nextValue = this.moneys.push(value);
        this.valueIndex.set(index, nextValue);
      }
      return;
    }
    this.moneys.set(valueId, value);
  }

  setQuantity(index: number, quantity: Money): void {
    this.assertValidIndex(index);
    const valueId = this.valueIndex.get(index);
    const quantityId = this.quantityIndex.get(index);
    if (valueId === quantityId) {
      const previous = this.moneys.get(quantityId);
      if (!equalsMoney(previous, quantity)) {
        const valueCopy = this.moneys.push(previous);
        this.valueIndex.set(index, valueCopy);
        const nextQuantity = this.moneys.push(quantity);
        this.quantityIndex.set(index, nextQuantity);
      }
      return;
    }
    this.moneys.set(quantityId, quantity);
  }

  setReconcileState(index: number, state: string): void {
    this.assertValidIndex(index);
    this.reconcileStateId.set(index, this.strings.intern(state));
  }

  /** `null` clears the reconcile date (e.g. when a split is un-reconciled). */
  setReconcileDate(index: number, date: string | null): void {
    this.assertValidIndex(index);
    this.reconcileDateId.set(index, date === null ? null : this.strings.intern(date));
  }

  /** The last `YYYY-MM-DD` each account was reconciled on; absent if it never was. */
  lastReconciled(): Map<string, string> {
    const last = new Map<string, string>();
    for (let index = 0; index < this.guidId.length; index++) {
      const dateId = this.reconcileDateId.get(index);
      if (dateId === null) continue;
      const state = this.strings.get(this.reconcileStateId.get(index));
      if (state !== "y" && state !== "f") continue;
      // A deleted split's row stays behind, but its guid no longer leads to it.
      const guid = this.guids.toHex(this.guidId.get(index));
      if (this.indexByGuid.get(guid) !== index) continue;
      const day = this.strings.get(dateId).slice(0, 10);
      const accountGuid = this.accountGuids.toHex(this.accountGuidId.get(index));
      // Desktop GnuCash writes 1970 where there is no date.
      if (day > "1970-01-02" && day > (last.get(accountGuid) ?? "")) {
        last.set(accountGuid, day);
      }
    }
    return last;
  }

  private assertValidIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.guidId.length) {
      throw new RangeError(`unknown split index: ${index}`);
    }
  }
}
