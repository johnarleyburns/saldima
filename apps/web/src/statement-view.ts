// SPDX-License-Identifier: AGPL-3.0-only

import { formatMoney, type XmlStatement } from "@saldima/gnucash";

export interface StatementView {
  readonly statement_id: string;
  readonly account_id: string;
  readonly period_start: string;
  readonly period_end: string;
  readonly beginning_balance: string;
  readonly ending_balance: string;
  readonly source: string;
  readonly created_at: string;
  readonly reconciled_at: string | null;
}

/**
 * Formats an `XmlStatement` (Saldima-specific; see `@saldima/gnucash`'s
 * `XmlStatement`) for the MCP `list_statements`/`get_statement` tools.
 * Money is formatted at this app's fixed 100 (cents) display fraction, the
 * same convention every other amount in `Book` already uses (see
 * `formatMoney(_, 100n)` throughout `book.ts`), rather than resolving the
 * owning account's own commodity fraction.
 */
export function toStatementView(statement: XmlStatement): StatementView {
  return {
    statement_id: statement.guid,
    account_id: statement.accountGuid,
    period_start: statement.periodStart,
    period_end: statement.periodEnd,
    beginning_balance: formatMoney(statement.beginningBalance, 100n),
    ending_balance: formatMoney(statement.endingBalance, 100n),
    source: statement.source,
    created_at: statement.createdAt,
    reconciled_at: statement.reconciledAt,
  };
}
