// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Secondary indices over `TransactionTable`/`SplitTable` rows so
 * `GncXmlDocument.transactionsMatching` can find matching rows before
 * materializing them.
 *
 * The index stores only compact row ids and metadata: sorted `Uint32Array`
 * lists of transaction indices (global and per account), date strings in a
 * flat `StringPool`, and each transaction's 16 raw GUID bytes for the
 * deterministic guid tie-break. It never duplicates transaction text into
 * per-entry objects. On `gronewald-gl-full.gnucash` this reduces the index
 * from ~15 MB of entry objects/strings to ~4 MB.
 */

import { StringPool } from "./string-pool.ts";

export interface TransactionIndexEntry {
  readonly txIndex: number;
  readonly guid: string;
  readonly datePosted: string;
  /** The distinct account guids this transaction's splits touch (may contain duplicates; deduplicated internally). */
  readonly accountGuids: readonly string[];
}

export interface TransactionIndexQuery {
  readonly accountGuid?: string;
  readonly from?: string;
  readonly to?: string;
  readonly limit?: number;
  readonly cursor?: number;
}

export interface TransactionIndexResult {
  readonly txIndices: readonly number[];
  readonly totalMatched: number;
  readonly nextCursor?: number;
}

const GUID_BYTES = 32;

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

class TxList {
  private data = new Uint32Array(16);
  length = 0;

  push(value: number): void {
    this.ensure(this.length + 1);
    this.data[this.length] = value;
    this.length += 1;
  }

  get(index: number): number {
    return this.data[index] as number;
  }

  insertAt(index: number, value: number): void {
    const newLength = this.length + 1;
    this.ensure(newLength);
    if (index < this.length) {
      this.data.copyWithin(index + 1, index, this.length);
    }
    this.data[index] = value;
    this.length = newLength;
  }

  removeAt(index: number): void {
    const count = this.length - index - 1;
    if (count > 0) this.data.copyWithin(index, index + 1, index + 1 + count);
    this.length -= 1;
  }

  sort(compare: (a: number, b: number) => number): void {
    this.data.subarray(0, this.length).sort(compare);
  }

  private ensure(needed: number): void {
    if (needed <= this.data.length) return;
    let capacity = this.data.length;
    while (capacity < needed) capacity *= 2;
    const grown = new Uint32Array(capacity);
    grown.set(this.data.subarray(0, this.length));
    this.data = grown;
  }
}

export class TransactionDateIndex {
  private readonly pool = new StringPool();
  private readonly accountIds = new StringPool();
  private readonly byAccount = new Map<number, TxList>();
  private readonly all = new TxList();
  private guidBytes = new Uint8Array(GUID_BYTES * 64);
  private dateIds = new Uint32Array(64);
  private populated: Uint8Array = new Uint8Array(64);
  private maxIndex = -1;

  /**
   * Compact incremental builder used by the streaming XML parser: stores
   * metadata directly in typed columns/lists and avoids one temporary
   * entry object plus `accountGuids` array per transaction.
   */
  static builder(): {
    add(
      txIndex: number,
      guid: string,
      datePosted: string,
      accountGuids: readonly string[],
    ): void;
    finish(): TransactionDateIndex;
  } {
    const index = new TransactionDateIndex();
    const dateValues: string[] = [];
    return {
      add(txIndex, guid, datePosted, accountGuids) {
        const dateId = index.pool.intern(datePosted);
        if (dateValues.length === dateId) dateValues.push(index.pool.get(dateId));
        index.setMeta(txIndex, guid, dateId);
        index.all.push(txIndex);
        const seenAccountIds: number[] = [];
        for (const accountGuid of accountGuids) {
          const accountId = index.accountIds.intern(accountGuid);
          if (seenAccountIds.includes(accountId)) continue;
          seenAccountIds.push(accountId);
          let list = index.byAccount.get(accountId);
          if (!list) {
            list = new TxList();
            index.byAccount.set(accountId, list);
          }
          list.push(txIndex);
        }
      },
      finish() {
        const dateRank = new Int32Array(dateValues.length);
        const ids = dateValues.map((_, id) => id);
        ids.sort((a, b) => {
          const left = dateValues[a] as string;
          const right = dateValues[b] as string;
          return left < right ? -1 : left > right ? 1 : 0;
        });
        for (let rank = 0; rank < ids.length; rank++) {
          dateRank[ids[rank] as number] = rank;
        }
        const compare = (a: number, b: number): number => {
          const byDate =
            (dateRank[index.dateIds[a] as number] as number) -
            (dateRank[index.dateIds[b] as number] as number);
          if (byDate !== 0) return byDate;
          const offsetA = a * GUID_BYTES;
          const offsetB = b * GUID_BYTES;
          for (let i = 0; i < GUID_BYTES; i++) {
            const byteA = index.guidBytes[offsetA + i] as number;
            const byteB = index.guidBytes[offsetB + i] as number;
            if (byteA !== byteB) return byteA > byteB ? -1 : 1;
          }
          return 0;
        };
        index.all.sort(compare);
        for (const list of index.byAccount.values()) list.sort(compare);
        return index;
      },
    };
  }

  /** Builds both indices from every transaction in one O(n log n) pass. */
  static build(entries: Iterable<TransactionIndexEntry>): TransactionDateIndex {
    const index = new TransactionDateIndex();
    const records: Array<{
      txIndex: number;
      guid: string;
      datePosted: string;
      accountIds: number[];
    }> = [];
    for (const entry of entries) {
      const dateId = index.pool.intern(entry.datePosted);
      index.setMeta(entry.txIndex, entry.guid, dateId);
      const accountIds: number[] = [];
      const seen = new Set<string>();
      for (const accountGuid of entry.accountGuids) {
        if (seen.has(accountGuid)) continue;
        seen.add(accountGuid);
        accountIds.push(index.accountIds.intern(accountGuid));
      }
      records.push({
        txIndex: entry.txIndex,
        guid: entry.guid,
        datePosted: entry.datePosted,
        accountIds,
      });
    }
    records.sort((a, b) => {
      const byDate = compareStrings(a.datePosted, b.datePosted);
      if (byDate !== 0) return byDate;
      return compareStrings(b.guid, a.guid);
    });
    for (const record of records) {
      index.all.push(record.txIndex);
      for (const accountId of record.accountIds) {
        const list = index.byAccount.get(accountId);
        if (list) list.push(record.txIndex);
        else {
          const created = new TxList();
          created.push(record.txIndex);
          index.byAccount.set(accountId, created);
        }
      }
    }
    return index;
  }

  /** Records one new transaction, inserting it into the global and account lists. */
  insert(entry: TransactionIndexEntry): void {
    const dateId = this.pool.intern(entry.datePosted);
    this.setMeta(entry.txIndex, entry.guid, dateId);
    this.insertSorted(this.all, entry.txIndex, entry);
    const seen = new Set<string>();
    for (const accountGuid of entry.accountGuids) {
      if (seen.has(accountGuid)) continue;
      seen.add(accountGuid);
      const accountId = this.accountIds.intern(accountGuid);
      let list = this.byAccount.get(accountId);
      if (!list) {
        list = new TxList();
        this.byAccount.set(accountId, list);
      }
      this.insertSorted(list, entry.txIndex, entry);
    }
  }

  /** Removes `txIndex` from the global list and every account list in `accountGuids`. */
  remove(txIndex: number, accountGuids: readonly string[]): void {
    const globalPosition = this.findPosition(this.all, txIndex);
    if (globalPosition === -1) {
      throw new RangeError(`unknown transaction index: ${txIndex}`);
    }
    this.all.removeAt(globalPosition);
    const seen = new Set<string>();
    for (const accountGuid of accountGuids) {
      if (seen.has(accountGuid)) continue;
      seen.add(accountGuid);
      const accountId = this.accountIds.lookup(accountGuid);
      if (accountId === undefined) continue;
      const list = this.byAccount.get(accountId);
      if (!list) continue;
      const position = this.findPosition(list, txIndex);
      if (position !== -1) list.removeAt(position);
    }
  }

  query(query: TransactionIndexQuery = {}): TransactionIndexResult {
    let list: TxList | undefined = this.all;
    if (query.accountGuid !== undefined) {
      const accountId = this.accountIds.lookup(query.accountGuid);
      list = accountId === undefined ? undefined : this.byAccount.get(accountId);
    }
    if (!list || list.length === 0) return { txIndices: [], totalMatched: 0 };

    let low = 0;
    let high = list.length;
    if (query.from) {
      const fromDay = query.from.slice(0, 10);
      while (low < high) {
        const mid = (low + high) >>> 1;
        const txIndex = list.get(mid);
        const day = this.pool.get(this.dateIds[txIndex] as number).slice(0, 10);
        if (day < fromDay) low = mid + 1;
        else high = mid;
      }
    }
    const lowerIndex = low;
    let upperLow = lowerIndex;
    high = list.length;
    if (query.to) {
      const toDay = query.to.slice(0, 10);
      while (upperLow < high) {
        const mid = (upperLow + high) >>> 1;
        const txIndex = list.get(mid);
        const day = this.pool.get(this.dateIds[txIndex] as number).slice(0, 10);
        if (day <= toDay) upperLow = mid + 1;
        else high = mid;
      }
      high = upperLow;
    }
    const upperIndexExclusive = query.to ? high : list.length;
    const totalMatched = Math.max(0, upperIndexExclusive - lowerIndex);
    const effectiveUpper =
      query.cursor !== undefined
        ? Math.min(query.cursor, upperIndexExclusive)
        : upperIndexExclusive;
    const sliceStart =
      query.limit === undefined
        ? lowerIndex
        : Math.max(lowerIndex, effectiveUpper - query.limit);
    const txIndices: number[] = [];
    for (let i = effectiveUpper - 1; i >= sliceStart; i--) {
      txIndices.push(list.get(i));
    }
    const nextCursor = sliceStart > lowerIndex ? sliceStart : undefined;
    return {
      txIndices,
      totalMatched,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  private setMeta(txIndex: number, guid: string, dateId: number): void {
    if (!Number.isInteger(txIndex) || txIndex < 0) {
      throw new RangeError(`unknown transaction index: ${txIndex}`);
    }
    this.ensureMetaCapacity(txIndex + 1);
    const offset = txIndex * GUID_BYTES;
    for (let i = 0; i < GUID_BYTES; i++) {
      this.guidBytes[offset + i] = guid.charCodeAt(i) & 0xff;
    }
    this.dateIds[txIndex] = dateId;
    this.populated[txIndex] = 1;
    if (txIndex > this.maxIndex) this.maxIndex = txIndex;
  }

  private ensureMetaCapacity(needed: number): void {
    if (needed <= this.populated.length) return;
    let capacity = this.populated.length;
    while (capacity < needed) capacity *= 2;
    const guidBytes = new Uint8Array(capacity * GUID_BYTES);
    guidBytes.set(this.guidBytes);
    this.guidBytes = guidBytes;
    const dateIds = new Uint32Array(capacity);
    dateIds.set(this.dateIds);
    this.dateIds = dateIds;
    const populated = new Uint8Array(capacity);
    populated.set(this.populated);
    this.populated = populated;
  }

  private compareTxToEntry(txIndex: number, guid: string, datePosted: string): number {
    const existingDate = this.pool.get(this.dateIds[txIndex] as number);
    const byDate = compareStrings(existingDate, datePosted);
    if (byDate !== 0) return byDate;
    const offset = txIndex * GUID_BYTES;
    for (let i = 0; i < GUID_BYTES; i++) {
      const byte = this.guidBytes[offset + i] as number;
      const candidate = guid.charCodeAt(i) & 0xff;
      if (byte !== candidate) return byte > candidate ? -1 : 1;
    }
    return 0;
  }

  private insertSorted(
    list: TxList,
    txIndex: number,
    entry: TransactionIndexEntry,
  ): void {
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const cmp = this.compareTxToEntry(list.get(mid), entry.guid, entry.datePosted);
      // Same comparator as build: date ascending, guid descending.
      if (cmp <= 0) low = mid + 1;
      else high = mid;
    }
    list.insertAt(low, txIndex);
  }

  private findPosition(list: TxList, txIndex: number): number {
    for (let i = 0; i < list.length; i++) {
      if (list.get(i) === txIndex) return i;
    }
    return -1;
  }
}
