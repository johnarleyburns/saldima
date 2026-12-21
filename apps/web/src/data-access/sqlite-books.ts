// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Raw DELETE/UPDATE helpers for the SQLite-backed large-book tables
 * (`gcw_lb_*`). All destructive SQL for those tables lives here, matching
 * the data-access boundary used by the rest of the Durable Object.
 *
 * Data rows are keyed by a storage generation id (`store_id` in
 * `gcw_lb_meta`), not the logical book id. A fresh import writes an entire
 * staging generation under its own temporary id; promotion swaps one meta
 * row and drops the previous generation, instead of rewriting every
 * transaction/split row's primary key.
 */

export interface BookSqlExec {
  exec(
    query: string,
    ...bindings: Array<string | number | null>
  ): { toArray(): Array<Record<string, unknown>> };
}

const DATA_TABLES = [
  "gcw_lb_commodities",
  "gcw_lb_accounts",
  "gcw_lb_transactions",
  "gcw_lb_splits",
  "gcw_lb_daily_balances",
  "gcw_lb_prices",
  "gcw_lb_statements",
] as const;

function rowsOf(
  sql: BookSqlExec,
  query: string,
  ...bindings: Array<string | number | null>
): Array<Record<string, unknown>> {
  return sql.exec(query, ...bindings).toArray();
}

const BOOK_INDEXES = [
  "gcw_lb_tx_guid_idx",
  "gcw_lb_tx_order_idx",
  // Superseded by gcw_lb_tx_order_idx (which matches the real
  // newest-first/guid-ascending query order); still listed so an import
  // drops any legacy copy before recreating indexes.
  "gcw_lb_tx_date_idx",
  "gcw_lb_splits_guid_idx",
  "gcw_lb_splits_tx_idx",
  "gcw_lb_splits_account_idx",
  "gcw_lb_accounts_parent_idx",
] as const;

/** Drops secondary indexes while a bulk import streams into staging (called inside blockConcurrencyWhile). */
export function dropLargeBookIndexes(sql: BookSqlExec): void {
  for (const index of BOOK_INDEXES) sql.exec(`DROP INDEX IF EXISTS ${index}`);
}

/** Recreates the large-book indexes after a bulk import or after a failed import. */
export function ensureLargeBookIndexes(sql: BookSqlExec): void {
  sql.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS gcw_lb_tx_guid_idx ON gcw_lb_transactions(book_id, guid)",
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS gcw_lb_tx_order_idx ON gcw_lb_transactions(book_id, date_posted DESC, guid ASC)",
  );
  // Replace the earlier mixed-order index on existing DOs; the three-column
  // order index above serves both date-range filters and ORDER BY
  // date_posted DESC, guid ASC without a temp sort.
  sql.exec("DROP INDEX IF EXISTS gcw_lb_tx_date_idx");
  sql.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS gcw_lb_splits_guid_idx ON gcw_lb_splits(book_id, guid)",
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS gcw_lb_splits_tx_idx ON gcw_lb_splits(book_id, tx_guid, ord)",
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS gcw_lb_splits_account_idx ON gcw_lb_splits(book_id, account_guid, tx_guid)",
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS gcw_lb_accounts_parent_idx ON gcw_lb_accounts(book_id, parent_guid)",
  );
}

function deleteDataRows(sql: BookSqlExec, storeId: string): void {
  for (const table of DATA_TABLES) {
    sql.exec(`DELETE FROM ${table} WHERE book_id = ?`, storeId);
  }
}

/** Removes every row (including staging meta) for one raw storage id. */
export function deleteLargeBookRows(sql: BookSqlExec, storeId: string): void {
  deleteDataRows(sql, storeId);
  sql.exec("DELETE FROM gcw_lb_meta WHERE book_id = ?", storeId);
}

/**
 * Replaces `bookId`'s active large-book generation with the parsed staging
 * generation, atomically inside the caller's `transactionSync`. The old
 * generation's rows are removed only after the meta row points at the new
 * one, and only from this DO's working copy (R2 versions remain untouched).
 */
export function promoteStagedLargeBook(
  sql: BookSqlExec,
  bookId: string,
  stagingId: string,
): void {
  const staging = rowsOf(
    sql,
    "SELECT book_guid, v2_attributes, book_attributes FROM gcw_lb_meta WHERE book_id = ? LIMIT 1",
    stagingId,
  )[0];
  if (!staging) throw new Error("large-book staging data is missing");
  const previous = rowsOf(
    sql,
    "SELECT store_id FROM gcw_lb_meta WHERE book_id = ? LIMIT 1",
    bookId,
  )[0];
  const previousStoreId =
    previous?.store_id === null || previous?.store_id === undefined
      ? null
      : String(previous.store_id);
  sql.exec("DELETE FROM gcw_lb_meta WHERE book_id = ?", stagingId);
  sql.exec(
    `INSERT INTO gcw_lb_meta (book_id, book_guid, v2_attributes, book_attributes, store_id)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(book_id) DO UPDATE SET
       book_guid = excluded.book_guid,
       v2_attributes = excluded.v2_attributes,
       book_attributes = excluded.book_attributes,
       store_id = excluded.store_id`,
    bookId,
    String(staging.book_guid ?? ""),
    String(staging.v2_attributes ?? ""),
    String(staging.book_attributes ?? ""),
    stagingId,
  );
  if (previousStoreId !== null && previousStoreId !== stagingId) {
    deleteDataRows(sql, previousStoreId);
  }
}

/** Removes a book's active large-book generation and meta row (explicit book delete / replace with in-memory doc). */
export function deleteLargeBookBook(sql: BookSqlExec, bookId: string): void {
  const active = rowsOf(
    sql,
    "SELECT store_id FROM gcw_lb_meta WHERE book_id = ? LIMIT 1",
    bookId,
  )[0];
  if (active && active.store_id !== null && active.store_id !== undefined) {
    deleteDataRows(sql, String(active.store_id));
  }
  const stagingId = `${bookId}#__large_import__`;
  deleteDataRows(sql, stagingId);
  sql.exec("DELETE FROM gcw_lb_meta WHERE book_id = ?", bookId);
  sql.exec("DELETE FROM gcw_lb_meta WHERE book_id = ?", stagingId);
}

/** Deletes one split row (used when deleting a transaction in large-book mode). */
export function deleteLargeBookSplit(
  sql: BookSqlExec,
  storeId: string,
  guid: string,
): void {
  sql.exec("DELETE FROM gcw_lb_splits WHERE book_id = ? AND guid = ?", storeId, guid);
}

/** Deletes one transaction row in large-book mode. */
export function deleteLargeBookTransaction(
  sql: BookSqlExec,
  storeId: string,
  guid: string,
): void {
  sql.exec(
    "DELETE FROM gcw_lb_transactions WHERE book_id = ? AND guid = ?",
    storeId,
    guid,
  );
}

/** Deletes one account row (the caller guards descendants and splits). */
export function deleteLargeBookAccount(
  sql: BookSqlExec,
  storeId: string,
  guid: string,
): void {
  sql.exec("DELETE FROM gcw_lb_accounts WHERE book_id = ? AND guid = ?", storeId, guid);
  sql.exec(
    "DELETE FROM gcw_lb_statements WHERE book_id = ? AND account_guid = ?",
    storeId,
    guid,
  );
}

/** Deletes one commodity row. */
export function deleteLargeBookCommodity(
  sql: BookSqlExec,
  storeId: string,
  space: string,
  id: string,
): void {
  sql.exec(
    "DELETE FROM gcw_lb_commodities WHERE book_id = ? AND space = ? AND id = ?",
    storeId,
    space,
    id,
  );
}

/** Deletes one price row. */
export function deleteLargeBookPrice(
  sql: BookSqlExec,
  storeId: string,
  guid: string,
): void {
  sql.exec("DELETE FROM gcw_lb_prices WHERE book_id = ? AND guid = ?", storeId, guid);
}

/** Deletes one statement row. */
export function deleteLargeBookStatement(
  sql: BookSqlExec,
  storeId: string,
  guid: string,
): void {
  sql.exec(
    "DELETE FROM gcw_lb_statements WHERE book_id = ? AND guid = ?",
    storeId,
    guid,
  );
}
