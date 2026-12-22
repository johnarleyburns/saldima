// SPDX-License-Identifier: AGPL-3.0-only

import {
  type GncXmlDocument,
  type Money,
  subtractMoney,
  type XmlSplit,
  type XmlTransaction,
} from "@saldima/gnucash";
import { SqliteBookDocument } from "./sqlite-book-store.ts";

export interface SearchTransactionsOptions {
  /** Substring to match against description, transaction notes, split memo or account name (case-insensitive). */
  readonly query?: string;
  /** Only transactions with a split touching this account guid. */
  readonly accountGuid?: string;
  /** With `accountGuid`, include transactions touching any descendant account too (GnuCash Open Subaccount). */
  readonly includeSubaccounts?: boolean;
  /** Inclusive lower bound, `YYYY-MM-DD`. */
  readonly from?: string;
  /** Inclusive upper bound, `YYYY-MM-DD`. */
  readonly to?: string;
  /** Matches a split whose absolute value is at least this amount (scoped to `accountGuid` when given). */
  readonly minAmount?: Money;
  /** Matches a split whose absolute value is at most this amount (scoped to `accountGuid` when given). */
  readonly maxAmount?: Money;
  /** Matches a split with this reconcile state (`n`/`c`/`y`/`f`, scoped to `accountGuid` when given). */
  readonly reconcileState?: string;
  /** With `true`, only transactions carrying a GnuCash Associate File/Location (`docLink`); with `false`, only those without. */
  readonly hasDocLink?: boolean;
  /** Materialize at most this many transactions (newest-first within the matched range). Omit for every match. */
  readonly limit?: number;
  /** Resume after a previous call's {@linkcode SearchTransactionsResult.nextCursor} (ignored once `query` or a split filter is non-empty -- see the module doc). */
  readonly cursor?: number;
}

function compareMoney(left: Money, right: Money): number {
  const diff = subtractMoney(left, right);
  return diff.num === 0n ? 0 : diff.num < 0n ? -1 : 1;
}

function splitMatchesFilters(
  split: XmlSplit,
  options: SearchTransactionsOptions,
): boolean {
  if (
    options.reconcileState !== undefined &&
    split.reconcileState !== options.reconcileState
  ) {
    return false;
  }
  const magnitude: Money = {
    num: split.value.num < 0n ? -split.value.num : split.value.num,
    denom: split.value.denom,
  };
  if (
    options.minAmount !== undefined &&
    compareMoney(magnitude, options.minAmount) < 0
  ) {
    return false;
  }
  if (
    options.maxAmount !== undefined &&
    compareMoney(magnitude, options.maxAmount) > 0
  ) {
    return false;
  }
  return true;
}

/** Whether any split filter is set (which forces the generic filtered scan; see module doc). */
function hasSplitFilters(options: SearchTransactionsOptions): boolean {
  return (
    options.minAmount !== undefined ||
    options.maxAmount !== undefined ||
    options.reconcileState !== undefined
  );
}

export interface SearchTransactionsResult {
  /** Newest first (ties broken by guid so the order is stable), capped at `limit` if given. */
  readonly transactions: XmlTransaction[];
  /** How many transactions matched, independent of `limit`. */
  readonly totalMatched: number;
  /** Present iff there are older matching transactions beyond this page -- only ever set when `query` is empty (see the module doc). */
  readonly nextCursor?: number;
}

/**
 * Every transaction matching the given filters, newest first (ties broken
 * by guid so the order is stable). The data-producing half of the General
 * Journal's own search box (`Book.journalPage`) -- extracted so the MCP
 * `search_transactions` tool can reuse the exact same matching rules
 * instead of a second, drifting copy, while also supporting the account/
 * date-range filters the HTML page doesn't expose.
 *
 * With no `query` (the common case: a plain Journal visit, or one narrowed
 * only by account/date), this calls `GncXmlDocument.transactionsMatching`,
 * which finds the matching rows from its own sorted index and materializes
 * at most `limit` of them -- never the whole book, unlike the `query` path
 * below. A non-empty `query` has no sorted index to narrow against (it's a
 * free-text substring match against description/check number/notes/memo/account name) and
 * must still scan every transaction via `transactions()`, exactly as
 * before; `cursor` has no meaning there and is ignored (there is no partial
 * "page 2" of a full scan worth paying to re-derive -- `limit` alone still
 * caps how many are returned).
 */
export function searchTransactions(
  document: GncXmlDocument,
  options: SearchTransactionsOptions = {},
): SearchTransactionsResult {
  const needle = (options.query ?? "").trim().toLowerCase();
  const splitFilters = hasSplitFilters(options);
  let accountSet: Set<string> | null = null;
  if (options.accountGuid !== undefined) {
    accountSet = new Set([options.accountGuid]);
    if (options.includeSubaccounts) {
      const children = new Map<string, string[]>();
      for (const account of document.accounts()) {
        if (!account.parentGuid) continue;
        const list = children.get(account.parentGuid) ?? [];
        list.push(account.guid);
        children.set(account.parentGuid, list);
      }
      const queue = [options.accountGuid];
      while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined) break;
        for (const child of children.get(current) ?? []) {
          if (accountSet.has(child)) continue;
          accountSet.add(child);
          queue.push(child);
        }
      }
    }
  }
  const fastAccountGuid =
    accountSet !== null && accountSet.size === 1 ? options.accountGuid : undefined;

  if (
    needle === "" &&
    !splitFilters &&
    options.hasDocLink === undefined &&
    (accountSet === null || fastAccountGuid !== undefined)
  ) {
    const page = document.transactionsMatching({
      ...(fastAccountGuid !== undefined ? { accountGuid: fastAccountGuid } : {}),
      ...(options.from !== undefined ? { from: options.from } : {}),
      ...(options.to !== undefined ? { to: options.to } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
    });
    return {
      transactions: [...page.transactions],
      totalMatched: page.totalMatched,
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    };
  }

  if (
    document instanceof SqliteBookDocument &&
    !splitFilters &&
    options.hasDocLink === undefined &&
    (accountSet === null || fastAccountGuid !== undefined)
  ) {
    const result = document.searchTransactions({
      query: needle,
      ...(fastAccountGuid !== undefined ? { accountGuid: fastAccountGuid } : {}),
      ...(options.from !== undefined ? { from: options.from } : {}),
      ...(options.to !== undefined ? { to: options.to } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    return result;
  }

  const accountNames = new Map(document.accounts().map((a) => [a.guid, a.name]));

  const matchesQuery = (tx: XmlTransaction): boolean => {
    if (needle === "") return true;
    if (tx.description.toLowerCase().includes(needle)) return true;
    if (tx.num.toLowerCase().includes(needle)) return true;
    if (tx.notes.toLowerCase().includes(needle)) return true;
    if (tx.splits.some((split) => split.memo.toLowerCase().includes(needle))) {
      return true;
    }
    return tx.splits.some((split) =>
      (accountNames.get(split.accountGuid) ?? "").toLowerCase().includes(needle),
    );
  };

  const matches = (tx: XmlTransaction): boolean => {
    if (!matchesQuery(tx)) return false;
    if (
      options.hasDocLink !== undefined &&
      (tx.docLink !== null) !== options.hasDocLink
    ) {
      return false;
    }
    if (accountSet && !tx.splits.some((split) => accountSet.has(split.accountGuid))) {
      return false;
    }
    const day = tx.datePosted.slice(0, 10);
    if (options.from && day < options.from) return false;
    if (options.to && day > options.to) return false;
    if (splitFilters) {
      const scoped = accountSet
        ? tx.splits.filter((split) => accountSet.has(split.accountGuid))
        : tx.splits;
      if (!scoped.some((split) => splitMatchesFilters(split, options))) {
        return false;
      }
    }
    return true;
  };

  const matched = document
    .transactions()
    .filter(matches)
    .sort((left, right) =>
      left.datePosted === right.datePosted
        ? left.guid.localeCompare(right.guid)
        : right.datePosted.localeCompare(left.datePosted),
    );
  return {
    transactions:
      options.limit === undefined ? matched : matched.slice(0, options.limit),
    totalMatched: matched.length,
  };
}

/**
 * Recent non-empty transaction descriptions, newest first and deduplicated,
 * for desktop GnuCash-style register autocomplete (`<datalist>` on the web
 * transaction form). Pages through the document's sorted transaction index
 * and stops after `limit` unique descriptions or a bounded scan, so it never
 * has to materialize a whole large book just to build a suggestion list.
 */
export function recentTransactionDescriptions(
  document: GncXmlDocument | null | undefined,
  limit = 100,
): string[] {
  if (!document || limit <= 0) return [];
  const descriptions: string[] = [];
  const seen = new Set<string>();
  let cursor: number | undefined;
  let scanned = 0;
  const maxScan = Math.max(limit * 20, 500);
  while (descriptions.length < limit && scanned < maxScan) {
    const page = document.transactionsMatching({
      limit: 200,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    if (page.transactions.length === 0) break;
    for (const tx of page.transactions) {
      scanned += 1;
      const description = tx.description.trim();
      if (!description || seen.has(description)) continue;
      seen.add(description);
      descriptions.push(description);
      if (descriptions.length >= limit) break;
    }
    if (page.nextCursor === undefined) break;
    cursor = page.nextCursor;
  }
  return descriptions;
}
