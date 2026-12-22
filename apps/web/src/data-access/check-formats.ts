// SPDX-License-Identifier: AGPL-3.0-only

/** Data-access helpers for custom GnuCash `.chk` check formats (raw DELETE stays here). */
export interface CheckFormatSql {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

export function insertCheckFormat(
  sql: CheckFormatSql,
  row: {
    readonly guid: string;
    readonly bookId: string;
    readonly title: string;
    readonly formatJson: string;
    readonly createdAt: string;
  },
): void {
  sql.exec(
    "INSERT INTO gcw_check_formats (guid, book_id, title, format_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    row.guid,
    row.bookId,
    row.title,
    row.formatJson,
    row.createdAt,
    row.createdAt,
  );
}

export function updateCheckFormat(
  sql: CheckFormatSql,
  row: {
    readonly guid: string;
    readonly bookId: string;
    readonly title: string;
    readonly formatJson: string;
    readonly updatedAt: string;
  },
): void {
  sql.exec(
    "UPDATE gcw_check_formats SET title = ?, format_json = ?, updated_at = ? WHERE book_id = ? AND guid = ?",
    row.title,
    row.formatJson,
    row.updatedAt,
    row.bookId,
    row.guid,
  );
}

export function deleteCheckFormat(
  sql: CheckFormatSql,
  guid: string,
  bookId: string,
): void {
  sql.exec(
    "DELETE FROM gcw_check_formats WHERE book_id = ? AND guid = ?",
    bookId,
    guid,
  );
}
