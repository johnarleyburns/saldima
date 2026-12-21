// SPDX-License-Identifier: AGPL-3.0-only

/** Data-access helper for saved report configurations (raw DELETE stays here). */
export interface SavedReportSql {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

export function deleteSavedReport(
  sql: SavedReportSql,
  id: string,
  bookId: string,
): void {
  sql.exec("DELETE FROM gcw_saved_reports WHERE id = ? AND book_id = ?", id, bookId);
}
