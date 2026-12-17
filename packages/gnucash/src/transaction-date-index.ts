// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Secondary indices over `TransactionTable`/`SplitTable`'s existing rows --
 * never a second copy of a transaction or split's own data -- so
 * `GncXmlDocument.transactionsMatching` can find which rows match an
 * account/date filter *before* paying to materialize a single
 * `XmlTransaction`, instead of `transactions()`'s own approach (materialize
 * all 102,429 rows in `gronewald-gl-full.gnucash`, then filter/sort/slice
 * in JS) -- the dominant cost every list-shaped call site audited for
 * "Option 2" pagination pays today (the Journal/register, Transaction
 * Report/GL export, Cash Flow Statement, QIF/CSV register export, the
 * reconcile window, and bank-import duplicate detection).
 *
 * Unlike {@linkcode AccountBalanceIndex} (which only ever needs to answer
 * "what's the total"), these call sites need the actual matching rows back,
 * so this index stores row *references* (`txIndex`), not a running sum.
 *
 * One global, date-sorted list of every transaction (for the no-account-filter
 * case -- e.g. opening the Journal with no filters at all, which still needs
 * every transaction in sorted order to find the newest 200), plus one
 * date-sorted list per account (deduplicated -- a transaction with two splits
 * in the same account appears once in that account's list, not twice).
 *
 * Sort order matches `apps/web/src/transaction-search.ts`'s own
 * `searchTransactions` comparator exactly, so switching a call site from
 * filtering a full `transactions()` call to this index is behavior-preserving
 * by construction: newest-first by the transaction's full `datePosted`
 * timestamp (not just the day), with guid ascending as the tie-break for two
 * transactions sharing the exact same timestamp. Each entry is stored
 * **ascending** by `(datePosted, guid DESCENDING)` -- reversing a slice of
 * that order for output yields exactly "newest first, guid ascending among
 * ties", without a second sort at read time.
 *
 * Mutation mirrors `AccountBalanceIndex`'s own proven shape and the same
 * documented tradeoff: {@linkcode insert}/{@linkcode remove} are O(n) worst
 * case (shifting array elements), paid once at `postTransaction`/
 * `deleteTransaction` time, not on every later read; {@linkcode build} is
 * the separate O(n log n) bulk-construction path `reindex()` uses for the
 * initial load, since recording every split one at a time would be O(n^2)
 * for a book this size. `voidTransaction`/`unvoidTransaction` never touch
 * this index at all: voiding zeroes a split's value in place without moving
 * its date, guid, or account -- confirmed by reading both mutators -- so a
 * voided transaction keeps its exact position here (it still belongs in the
 * register, with a void marker, which `GncXmlDocument.readTransaction`
 * already handles).
 */

export interface TransactionIndexEntry {
  readonly txIndex: number;
  readonly guid: string;
  readonly datePosted: string;
  /** The distinct account guids this transaction's splits touch (may contain duplicates; deduplicated internally). */
  readonly accountGuids: readonly string[];
}

export interface TransactionIndexQuery {
  /** Only transactions with a split touching this account. */
  readonly accountGuid?: string;
  /** Inclusive lower bound, `YYYY-MM-DD`. */
  readonly from?: string;
  /** Inclusive upper bound, `YYYY-MM-DD`. */
  readonly to?: string;
  /** Materialize at most this many rows (newest-first within the matched range). Omit for every match. */
  readonly limit?: number;
  /** Resume after a previous page's {@linkcode TransactionIndexResult.nextCursor}. */
  readonly cursor?: number;
}

export interface TransactionIndexResult {
  /** Matching row indices, newest-first, capped at `limit` if given. */
  readonly txIndices: readonly number[];
  /** How many rows matched the account/date filter in total, independent of `limit`. */
  readonly totalMatched: number;
  /** Present iff there are older matching rows beyond this page -- pass back as `cursor` for the next page. */
  readonly nextCursor?: number;
}

interface Entry {
  readonly txIndex: number;
  readonly guid: string;
  readonly datePosted: string;
  readonly day: string;
}

/** Ascending: `datePosted` first, then `guid` DESCENDING for exact-timestamp ties -- see the module doc. */
function compareAscending(a: Entry, b: Entry): number {
  const byDate = a.datePosted.localeCompare(b.datePosted);
  if (byDate !== 0) return byDate;
  return b.guid.localeCompare(a.guid);
}

/** First index whose `day` is `>= day` (a standard lower-bound binary search). */
function lowerBoundByDay(list: readonly Entry[], day: string): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((list[mid] as Entry).day < day) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** First index whose `day` is `> day` -- the exclusive upper bound of everything `<= day`. */
function upperBoundByDay(list: readonly Entry[], day: string): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((list[mid] as Entry).day <= day) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Inserts `entry` at its correct ascending position (binary search for the slot, then a single splice). */
function insertSorted(list: Entry[], entry: Entry): void {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareAscending(list[mid] as Entry, entry) <= 0) low = mid + 1;
    else high = mid;
  }
  list.splice(low, 0, entry);
}

export class TransactionDateIndex {
  private readonly all: Entry[] = [];
  private readonly byAccount = new Map<string, Entry[]>();

  /**
   * Builds both indices from every transaction in one O(n log n) pass (push
   * everything unsorted, sort each list once) -- the fast path for loading a
   * whole book; inserting one at a time via {@linkcode insert} would cost
   * O(n^2) for a book `gronewald-gl-full.gnucash`'s size.
   */
  static build(entries: Iterable<TransactionIndexEntry>): TransactionDateIndex {
    const index = new TransactionDateIndex();
    for (const entry of entries) {
      const record: Entry = {
        txIndex: entry.txIndex,
        guid: entry.guid,
        datePosted: entry.datePosted,
        day: entry.datePosted.slice(0, 10),
      };
      index.all.push(record);
      for (const accountGuid of new Set(entry.accountGuids)) {
        const list = index.byAccount.get(accountGuid);
        if (list) list.push(record);
        else index.byAccount.set(accountGuid, [record]);
      }
    }
    index.all.sort(compareAscending);
    for (const list of index.byAccount.values()) list.sort(compareAscending);
    return index;
  }

  /** Records one new transaction (e.g. from `postTransaction`), inserting it into the global list and every account list its splits touch. */
  insert(entry: TransactionIndexEntry): void {
    const record: Entry = {
      txIndex: entry.txIndex,
      guid: entry.guid,
      datePosted: entry.datePosted,
      day: entry.datePosted.slice(0, 10),
    };
    insertSorted(this.all, record);
    for (const accountGuid of new Set(entry.accountGuids)) {
      const list = this.byAccount.get(accountGuid);
      if (list) insertSorted(list, record);
      else this.byAccount.set(accountGuid, [record]);
    }
  }

  /**
   * Removes `txIndex` from the global list and from every account list in
   * `accountGuids` (e.g. from `deleteTransaction`, which already knows which
   * accounts the deleted transaction's splits touched). Throws a
   * `RangeError` if `txIndex` isn't in the global list.
   */
  remove(txIndex: number, accountGuids: readonly string[]): void {
    const globalPosition = this.all.findIndex((entry) => entry.txIndex === txIndex);
    if (globalPosition === -1) {
      throw new RangeError(`unknown transaction index: ${txIndex}`);
    }
    this.all.splice(globalPosition, 1);
    for (const accountGuid of new Set(accountGuids)) {
      const list = this.byAccount.get(accountGuid);
      if (!list) continue;
      const position = list.findIndex((entry) => entry.txIndex === txIndex);
      if (position !== -1) list.splice(position, 1);
    }
  }

  /**
   * The matching row indices for `query`, newest-first, plus the total
   * count matched (independent of `limit`) and a cursor for the next older
   * page if there is one.
   */
  query(query: TransactionIndexQuery = {}): TransactionIndexResult {
    const list = query.accountGuid
      ? (this.byAccount.get(query.accountGuid) ?? [])
      : this.all;

    const lowerIndex = query.from ? lowerBoundByDay(list, query.from) : 0;
    const upperIndexExclusive = query.to
      ? upperBoundByDay(list, query.to)
      : list.length;
    const totalMatched = Math.max(0, upperIndexExclusive - lowerIndex);

    const effectiveUpper =
      query.cursor !== undefined
        ? Math.min(query.cursor, upperIndexExclusive)
        : upperIndexExclusive;
    const sliceStart =
      query.limit === undefined
        ? lowerIndex
        : Math.max(lowerIndex, effectiveUpper - query.limit);

    const slice = list.slice(sliceStart, effectiveUpper);
    const txIndices = slice.map((entry) => entry.txIndex).reverse();
    const nextCursor = sliceStart > lowerIndex ? sliceStart : undefined;

    return {
      txIndices,
      totalMatched,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }
}
