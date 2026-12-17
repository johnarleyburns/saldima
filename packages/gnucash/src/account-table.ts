// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A compact, columnar store for a book's `<gnc:account>` scalar fields
 * (`guid`, `name`, `type`, `parent`, `commodity`, `commodity-scu`,
 * `code`, `description`), for `GncXmlDocument`'s `accounts()`/
 * `account()`/`createAccount()`/`updateAccount()`/`deleteAccount()`.
 * Step (C) of the compact-representation memory work tracked in
 * `docs/plans/P0.md`.
 *
 * An account's OTHER real content -- its `<act:slots>` frame (which can
 * hold arbitrary nested KVP data: `hidden`/`placeholder`/`tax-related`/
 * `tax-US` are the parts `GncXmlDocument` reads and writes, but a real
 * account's slots can also carry `color`, `notes`, `balance-limit`,
 * `reconcile-info` and more that this engine never touches -- confirmed
 * against `fixtures/books/sqlite-fidelity.gnucash`), and `<act:lots>`
 * (GnuCash's own lot tracking, entirely unmodeled) -- is NOT represented
 * here. `GncXmlDocument` keeps those as a retained, untouched XML
 * fragment per account, not as columns in this table: there is no safe,
 * general way to flatten arbitrarily-nested, arbitrarily-typed KVP data
 * into fixed columns without risking exactly the data loss `CLAUDE.md`'s
 * "keep what we do not model" rule forbids, so this step deliberately
 * does not attempt it.
 *
 * Deletion uses tombstones, not array splicing: removing an entry would
 * shift every later index, invalidating any index a caller is still
 * holding (`GncXmlDocument` holds one per account for its lifetime).
 * `GuidPool`/`StringPool` ids are never reclaimed either -- the same
 * trade already made by the rest of this phase's work (#256/#257):
 * simplicity over reclaiming a small, bounded amount of memory from a
 * rare operation (deleting an account is nowhere near as frequent, or as
 * large in volume, as posting a transaction).
 */

import { GuidPool } from "./guid-pool.ts";
import { StringPool } from "./string-pool.ts";

export interface CommodityRef {
  readonly space: string;
  readonly id: string;
}

export interface AccountRecord {
  readonly guid: string;
  readonly name: string;
  readonly type: string;
  readonly parentGuid: string | null;
  readonly commodity: CommodityRef | null;
  readonly commodityScu: number | null;
  readonly code: string;
  readonly description: string;
}

export class AccountTable {
  private readonly guids = new GuidPool();
  private readonly strings = new StringPool();
  private readonly guidId: number[] = [];
  private readonly nameId: number[] = [];
  private readonly typeId: number[] = [];
  private readonly parentGuidId: (number | null)[] = [];
  private readonly commoditySpaceId: (number | null)[] = [];
  private readonly commodityIdId: (number | null)[] = [];
  private readonly commodityScu: (number | null)[] = [];
  private readonly codeId: number[] = [];
  private readonly descriptionId: number[] = [];
  private readonly indexByGuid = new Map<string, number>();
  private readonly deleted = new Set<number>();

  /** How many live (not deleted) accounts are stored. */
  get size(): number {
    return this.indexByGuid.size;
  }

  /** The index already assigned to `guid`, or `undefined` if it is unknown or was deleted. */
  indexOf(guid: string): number | undefined {
    return this.indexByGuid.get(guid);
  }

  /** Appends `record` and returns its index. Throws a `RangeError` for a guid already in use. */
  push(record: AccountRecord): number {
    if (this.indexByGuid.has(record.guid)) {
      throw new RangeError(`duplicate account guid: ${record.guid}`);
    }
    const index = this.guidId.length;
    this.guidId.push(this.guids.intern(record.guid));
    this.nameId.push(this.strings.intern(record.name));
    this.typeId.push(this.strings.intern(record.type));
    this.parentGuidId.push(
      record.parentGuid === null ? null : this.guids.intern(record.parentGuid),
    );
    this.commoditySpaceId.push(
      record.commodity === null ? null : this.strings.intern(record.commodity.space),
    );
    this.commodityIdId.push(
      record.commodity === null ? null : this.strings.intern(record.commodity.id),
    );
    this.commodityScu.push(record.commodityScu);
    this.codeId.push(this.strings.intern(record.code));
    this.descriptionId.push(this.strings.intern(record.description));
    this.indexByGuid.set(record.guid, index);
    return index;
  }

  /** The account record at `index`. Throws a `RangeError` for a deleted or never-issued index. */
  get(index: number): AccountRecord {
    this.assertLiveIndex(index);
    const parentGuidId = this.parentGuidId[index] as number | null;
    const commoditySpaceId = this.commoditySpaceId[index] as number | null;
    const commodityIdId = this.commodityIdId[index] as number | null;
    return {
      guid: this.guids.toHex(this.guidId[index] as number),
      name: this.strings.get(this.nameId[index] as number),
      type: this.strings.get(this.typeId[index] as number),
      parentGuid: parentGuidId === null ? null : this.guids.toHex(parentGuidId),
      commodity:
        commoditySpaceId === null || commodityIdId === null
          ? null
          : {
              space: this.strings.get(commoditySpaceId),
              id: this.strings.get(commodityIdId),
            },
      commodityScu: this.commodityScu[index] as number | null,
      code: this.strings.get(this.codeId[index] as number),
      description: this.strings.get(this.descriptionId[index] as number),
    };
  }

  setName(index: number, name: string): void {
    this.assertLiveIndex(index);
    this.nameId[index] = this.strings.intern(name);
  }

  setType(index: number, type: string): void {
    this.assertLiveIndex(index);
    this.typeId[index] = this.strings.intern(type);
  }

  setCode(index: number, code: string): void {
    this.assertLiveIndex(index);
    this.codeId[index] = this.strings.intern(code);
  }

  setDescription(index: number, description: string): void {
    this.assertLiveIndex(index);
    this.descriptionId[index] = this.strings.intern(description);
  }

  /** `null` clears the parent (e.g. for the root account). */
  setParentGuid(index: number, parentGuid: string | null): void {
    this.assertLiveIndex(index);
    this.parentGuidId[index] =
      parentGuid === null ? null : this.guids.intern(parentGuid);
  }

  /** Removes `index` from {@linkcode entries}/{@linkcode indexOf}/{@linkcode size}. A no-op if already deleted. */
  delete(index: number): void {
    if (this.deleted.has(index)) return;
    if (index < 0 || index >= this.guidId.length || !Number.isInteger(index)) {
      throw new RangeError(`unknown account index: ${index}`);
    }
    const guid = this.guids.toHex(this.guidId[index] as number);
    this.indexByGuid.delete(guid);
    this.deleted.add(index);
  }

  /** Every live account, in push order, paired with its index. */
  *entries(): IterableIterator<readonly [number, AccountRecord]> {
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
      throw new RangeError(`unknown account index: ${index}`);
    }
  }
}
