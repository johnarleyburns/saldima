// SPDX-License-Identifier: AGPL-3.0-only
import { isSealed, type SealedSql, type SqlValue } from "../sealed-sql.ts";

/**
 * Seals what earlier versions stored readable. `gcw_audit_log` is missing on
 * purpose: its rows can never be updated, so entries from before keep their
 * readable text and only new ones are sealed.
 */
const TABLES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["gcw_pending_bank_rows", ["amount", "payee", "memo"]],
  ["gcw_import_batches", ["payload"]],
  ["gcw_iif_imports", ["payload"]],
  ["gcw_idempotency", ["response"]],
  ["gcw_bank_links", ["simplefin_account_name"]],
  ["gcw_simplefin_connections", ["accounts"]],
  ["gcw_lb_accounts", ["name", "code", "description", "notes"]],
  [
    "gcw_lb_transactions",
    ["num", "description", "notes", "doc_link", "void_reason", "void_former_notes"],
  ],
  [
    "gcw_lb_splits",
    [
      "memo",
      "value_num",
      "quantity_num",
      "void_former_value_num",
      "void_former_quantity_num",
    ],
  ],
  ["gcw_lb_daily_balances", ["value_num"]],
  ["gcw_lb_prices", ["value_num"]],
  ["gcw_lb_statements", ["beginning_num", "ending_num"]],
];

const STEP = "seal-rows-v1";
const BATCH = 500;

export function sealOldRows(sql: SealedSql, now: string): void {
  const { raw } = sql;
  raw.exec(
    "CREATE TABLE IF NOT EXISTS gcw_storage_steps (name TEXT PRIMARY KEY, done_at TEXT NOT NULL)",
  );
  const done = raw.exec("SELECT 1 FROM gcw_storage_steps WHERE name = ?", STEP);
  if (done.toArray().length > 0) return;
  for (const [table, columns] of TABLES) sealTable(sql, table, columns);
  raw.exec("INSERT INTO gcw_storage_steps (name, done_at) VALUES (?, ?)", STEP, now);
}

function sealTable(sql: SealedSql, table: string, columns: readonly string[]): void {
  const assignments = columns.map((column) => `${column} = ?`).join(", ");
  for (let after = 0; ; ) {
    const rows = sql.raw
      .exec(
        `SELECT rowid AS row_number, ${columns.join(", ")} FROM ${table}
         WHERE rowid > ? ORDER BY rowid LIMIT ${BATCH}`,
        after,
      )
      .toArray();
    for (const row of rows) {
      after = Number(row.row_number);
      const values = columns.map((column) => row[column] as SqlValue);
      const sealed = values.map((value) =>
        typeof value === "string" && !isSealed(value) ? sql.seal(value) : value,
      );
      if (sealed.every((value, index) => value === values[index])) continue;
      sql.raw.exec(
        `UPDATE ${table} SET ${assignments} WHERE rowid = ?`,
        ...sealed,
        after,
      );
    }
    if (rows.length < BATCH) return;
  }
}
