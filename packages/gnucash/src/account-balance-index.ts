// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Per-account cumulative-balance checkpoints, so `GncXmlDocument` can
 * answer "this account's balance as of date D" (or "as of now") without
 * walking every split in the book -- the actual need behind the handful
 * of call sites (`get_account_balance`, trial balance, balance sheet,
 * income statement, cash flow) that only ever need a *total*, never an
 * individual split or transaction.
 *
 * One sorted-by-day array of checkpoints per account, each holding the
 * split's own signed value and the running cumulative balance through
 * that point. `balanceAsOf` binary-searches for the last checkpoint
 * whose day is `<= asOf` and returns its cumulative -- O(log n) per
 * query, and O(log n) per account for a multi-account report, instead
 * of O(every split in the book).
 *
 * The hard part is staying correct under edits that are not simple
 * chronological appends -- a backdated transaction, a transaction
 * delete, or a void/unvoid dated anywhere in an account's history, all
 * of which this index's owner (`GncXmlDocument`) genuinely supports
 * today:
 *
 * - `postTransaction` can post a transaction dated anywhere, including
 *   earlier than splits that already exist -- {@linkcode recordSplit}
 *   inserts at the correct sorted position and shifts every later
 *   checkpoint's cumulative by the new split's value.
 * - `deleteTransaction` can delete a transaction dated anywhere --
 *   {@linkcode removeSplit} removes that split's checkpoint and shifts
 *   every later one back by its value.
 * - `voidTransaction`/`unvoidTransaction` zero out (then restore) a
 *   split's value *in place*, without moving its date or guid --
 *   {@linkcode adjustSplitValue} changes that checkpoint's own value and
 *   shifts every later one by the difference.
 *
 * (`GncXmlDocument` has no way to edit an existing transaction's
 * `datePosted` -- confirmed by reading every mutator: the field is
 * write-once after `postTransaction`. The only way to change a
 * transaction's date is to delete it and post a new one, which is
 * exactly the two operations above applied in sequence, not a third
 * case this index needs to handle specially.)
 *
 * Each of the three mutating operations is O(n) worst case (shifting
 * every later checkpoint in that one account's own history) -- cheap
 * for the overwhelmingly common case of posting at or near "now" (no
 * shift, or a short one), more expensive for a transaction backdated
 * into the middle of a long-lived account's history, but still strictly
 * better than the alternative this index replaces (re-summing every
 * split in the *entire book* on every balance query), and it is paid
 * once at mutation time rather than on every later read.
 *
 * {@linkcode build} is a separate, O(n log n) bulk-construction path for
 * the initial load of a whole book (every split recorded once, in
 * whatever order `GncXmlDocument.reindex` happens to read them in, which
 * is document order, not date order) -- recording all of a book's
 * splits one at a time via {@linkcode recordSplit} would cost O(n^2) for
 * a book this size (`gronewald-gl-full.gnucash`'s 256,232 splits), since
 * every one of them would pay for shifting however many checkpoints
 * already existed.
 */

import { addMoney, equalsMoney, type Money, money, subtractMoney } from "./money.ts";

interface Checkpoint {
  readonly splitIndex: number;
  day: string;
  value: Money;
  cumulative: Money;
}

export interface BuildEntry {
  readonly accountGuid: string;
  readonly splitIndex: number;
  readonly day: string;
  readonly value: Money;
}

export class AccountBalanceIndex {
  private readonly checkpoints = new Map<string, Checkpoint[]>();

  /**
   * Builds an index from every split in one O(n log n) pass (a sort per
   * account, then a single cumulative-sum sweep) -- the fast path for
   * loading a whole book, which must agree exactly with recording the
   * same splits one at a time via {@linkcode recordSplit} regardless of
   * `entries`' own order.
   */
  static build(entries: Iterable<BuildEntry>): AccountBalanceIndex {
    const index = new AccountBalanceIndex();
    const byAccount = new Map<string, BuildEntry[]>();
    for (const entry of entries) {
      const list = byAccount.get(entry.accountGuid);
      if (list) list.push(entry);
      else byAccount.set(entry.accountGuid, [entry]);
    }
    for (const [accountGuid, list] of byAccount) {
      // A stable sort by day alone is correct: ties (same-day splits) may
      // land in any relative order without affecting any balanceAsOf
      // result, since addition is commutative and every same-day
      // checkpoint is equally "<= that day".
      list.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
      let cumulative = money(0n);
      const checkpoints: Checkpoint[] = list.map((entry) => {
        cumulative = addMoney(cumulative, entry.value);
        return {
          splitIndex: entry.splitIndex,
          day: entry.day,
          value: entry.value,
          cumulative,
        };
      });
      index.checkpoints.set(accountGuid, checkpoints);
    }
    return index;
  }

  /**
   * Records one new split (e.g. from `postTransaction`), inserting it at
   * the correct sorted position in `accountGuid`'s history and shifting
   * every later checkpoint's cumulative by `value`.
   */
  recordSplit(
    accountGuid: string,
    splitIndex: number,
    day: string,
    value: Money,
  ): void {
    const list = this.checkpoints.get(accountGuid) ?? [];
    if (!this.checkpoints.has(accountGuid)) this.checkpoints.set(accountGuid, list);

    // Insert after every existing same-day-or-earlier checkpoint, so a
    // same-day tie always lands after what's already there -- order
    // among same-day entries never affects a balanceAsOf result.
    let position = list.length;
    for (let i = 0; i < list.length; i++) {
      if ((list[i] as Checkpoint).day > day) {
        position = i;
        break;
      }
    }
    const priorCumulative =
      position > 0 ? (list[position - 1] as Checkpoint).cumulative : money(0n);
    const checkpoint: Checkpoint = {
      splitIndex,
      day,
      value,
      cumulative: addMoney(priorCumulative, value),
    };
    list.splice(position, 0, checkpoint);
    for (let i = position + 1; i < list.length; i++) {
      const later = list[i] as Checkpoint;
      later.cumulative = addMoney(later.cumulative, value);
    }
  }

  /**
   * Removes `splitIndex`'s checkpoint from `accountGuid`'s history (e.g.
   * from `deleteTransaction`), shifting every later checkpoint back by
   * its value. Throws a `RangeError` if `accountGuid` has no such split
   * recorded.
   */
  removeSplit(accountGuid: string, splitIndex: number): void {
    const list = this.checkpoints.get(accountGuid);
    const position = list?.findIndex(
      (checkpoint) => checkpoint.splitIndex === splitIndex,
    );
    if (!list || position === undefined || position < 0) {
      throw new RangeError(
        `unknown split index ${splitIndex} for account ${accountGuid}`,
      );
    }
    const removed = list[position] as Checkpoint;
    list.splice(position, 1);
    for (let i = position; i < list.length; i++) {
      const later = list[i] as Checkpoint;
      later.cumulative = subtractMoney(later.cumulative, removed.value);
    }
  }

  /**
   * Changes `splitIndex`'s own value in place (e.g. `voidTransaction`
   * zeroing it, or `unvoidTransaction` restoring it), without moving its
   * day or position, shifting every later checkpoint's cumulative by the
   * difference. Throws a `RangeError` if `accountGuid` has no such split
   * recorded.
   */
  adjustSplitValue(accountGuid: string, splitIndex: number, newValue: Money): void {
    const list = this.checkpoints.get(accountGuid);
    const position = list?.findIndex(
      (checkpoint) => checkpoint.splitIndex === splitIndex,
    );
    if (!list || position === undefined || position < 0) {
      throw new RangeError(
        `unknown split index ${splitIndex} for account ${accountGuid}`,
      );
    }
    const checkpoint = list[position] as Checkpoint;
    const delta = subtractMoney(newValue, checkpoint.value);
    if (equalsMoney(delta, money(0n))) return;
    checkpoint.value = newValue;
    for (let i = position; i < list.length; i++) {
      const later = list[i] as Checkpoint;
      later.cumulative = addMoney(later.cumulative, delta);
    }
  }

  /**
   * `accountGuid`'s cumulative balance as of `asOf` (inclusive,
   * `YYYY-MM-DD`; a longer timestamp's first 10 characters are used, the
   * same convention `GncXmlDocument`'s own dates use), or its all-time
   * balance if `asOf` is omitted. `money(0n)` for an account with no
   * recorded splits, or none on or before `asOf`.
   */
  balanceAsOf(accountGuid: string, asOf?: string): Money {
    const list = this.checkpoints.get(accountGuid);
    if (!list || list.length === 0) return money(0n);
    if (asOf === undefined) return (list[list.length - 1] as Checkpoint).cumulative;

    const day = asOf.slice(0, 10);
    // Binary search for the rightmost checkpoint with day <= the target.
    let low = 0;
    let high = list.length - 1;
    let result = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if ((list[mid] as Checkpoint).day <= day) {
        result = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return result === -1 ? money(0n) : (list[result] as Checkpoint).cumulative;
  }
}
