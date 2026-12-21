// SPDX-License-Identifier: AGPL-3.0-only

import type { GncXmlDocument, XmlTransaction } from "@saldima/gnucash";
import { SqliteBookDocument } from "./sqlite-book-store.ts";

export interface SearchTransactionsOptions {
  /** Substring to match against description, transaction notes, split memo or account name (case-insensitive). */
  readonly query?: string;
  /** Only transactions with a split touching this account guid. */
  readonly accountGuid?: string;
  /** Inclusive lower bound, `YYYY-MM-DD`. */
  readonly from?: string;
  /** Inclusive upper bound, `YYYY-MM-DD`. */
  readonly to?: string;
  /** Materialize at most this many transactions (newest-first within the matched range). Omit for every match. */
  readonly limit?: number;
  /** Resume after a previous call's {@linkcode SearchTransactionsResult.nextCursor} (ignored once `query` is non-empty -- see the module doc). */
  readonly cursor?: number;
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

  if (needle === "") {
    const page = document.transactionsMatching({
      ...(options.accountGuid !== undefined
        ? { accountGuid: options.accountGuid }
        : {}),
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

  if (document instanceof SqliteBookDocument) {
    const result = document.searchTransactions({
      query: needle,
      ...(options.accountGuid !== undefined
        ? { accountGuid: options.accountGuid }
        : {}),
      ...(options.from !== undefined ? { from: options.from } : {}),
      ...(options.to !== undefined ? { to: options.to } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    return result;
  }

  const accountNames = new Map(document.accounts().map((a) => [a.guid, a.name]));

  const matchesQuery = (tx: XmlTransaction): boolean => {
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
      options.accountGuid &&
      !tx.splits.some((split) => split.accountGuid === options.accountGuid)
    ) {
      return false;
    }
    const day = tx.datePosted.slice(0, 10);
    if (options.from && day < options.from) return false;
    if (options.to && day > options.to) return false;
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
