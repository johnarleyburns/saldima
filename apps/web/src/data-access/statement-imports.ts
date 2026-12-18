// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

/** A committed or staged statement import, retained so transactions can link back to it. */
export interface StatementImportEntry {
  readonly id: string;
  readonly bookId: string;
  readonly targetAccountGuid: string;
  readonly source: string;
  readonly originalFilename: string | null;
  readonly filePath: string | null;
  readonly createdAt: string;
}

export interface StatementImportRow {
  readonly id: string;
  readonly book_id: string;
  readonly target_account_guid: string;
  readonly source: string;
  readonly original_filename: string | null;
  readonly file_path: string | null;
  readonly created_at: string;
  readonly committed_at: string | null;
}

export function insertStatementImport(
  sql: ExecLike,
  entry: StatementImportEntry,
): void {
  sql.exec(
    `INSERT OR IGNORE INTO gcw_statement_imports
     (id, book_id, target_account_guid, source, original_filename, file_path, created_at, committed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    entry.id,
    entry.bookId,
    entry.targetAccountGuid,
    entry.source,
    entry.originalFilename,
    entry.filePath,
    entry.createdAt,
  );
}

export function markStatementImportCommitted(
  sql: ExecLike,
  id: string,
  bookId: string,
  committedAt: string,
): void {
  sql.exec(
    "UPDATE gcw_statement_imports SET committed_at = ? WHERE id = ? AND book_id = ?",
    committedAt,
    id,
    bookId,
  );
}
