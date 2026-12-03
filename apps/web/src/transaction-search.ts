// SPDX-License-Identifier: AGPL-3.0-only

import type { GncXmlDocument, XmlTransaction } from "@saldima/gnucash";

export interface SearchTransactionsOptions {
  /** Substring to match against description, split memo or account name (case-insensitive). */
  readonly query?: string;
  /** Only transactions with a split touching this account guid. */
  readonly accountGuid?: string;
  /** Inclusive lower bound, `YYYY-MM-DD`. */
  readonly from?: string;
  /** Inclusive upper bound, `YYYY-MM-DD`. */
  readonly to?: string;
}

/**
 * Every transaction matching the given filters, newest first (ties broken
 * by guid so the order is stable). The data-producing half of the General
 * Journal's own search box (`Book.journalPage`) -- extracted so the MCP
 * `search_transactions` tool can reuse the exact same matching rules
 * instead of a second, drifting copy, while also supporting the account/
 * date-range filters the HTML page doesn't expose.
 */
export function searchTransactions(
  document: GncXmlDocument,
  options: SearchTransactionsOptions = {},
): XmlTransaction[] {
  const accountNames = new Map(document.accounts().map((a) => [a.guid, a.name]));
  const needle = (options.query ?? "").trim().toLowerCase();

  const matchesQuery = (tx: XmlTransaction): boolean => {
    if (needle === "") return true;
    if (tx.description.toLowerCase().includes(needle)) return true;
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

  return document
    .transactions()
    .filter(matches)
    .sort((left, right) =>
      left.datePosted === right.datePosted
        ? left.guid.localeCompare(right.guid)
        : right.datePosted.localeCompare(left.datePosted),
    );
}
