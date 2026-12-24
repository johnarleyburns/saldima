// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

interface SealLike extends ExecLike {
  seal(text: string): string;
}

/**
 * A QuickBooks Desktop `.iif` upload staged between the upload screen and
 * the preview/confirm screen (`apps/web/src/book.ts`'s
 * `/app/import/quickbooks` route) -- the same "stage it, then build the
 * real plan fresh on every screen" shape `gcw_import_batches` already
 * established for the unrelated bank-statement import flow (see
 * `imports.ts`'s own doc comment), kept as its own table rather than
 * reused because an IIF upload has no single "statement account" the way
 * a QIF/CSV/OFX statement does -- it can describe a whole chart of
 * accounts.
 */
export interface StagedIifImport {
  readonly id: string;
  readonly bookId: string;
  /** `encodeParsedIif(parsed)` -- see `packages/gnucash/src/iif.ts`. */
  readonly payload: string;
  readonly createdAt: string;
}

export function insertIifImportBatch(sql: SealLike, batch: StagedIifImport): void {
  sql.exec(
    `INSERT INTO gcw_iif_imports (id, book_id, payload, created_at) VALUES (?, ?, ?, ?)`,
    batch.id,
    batch.bookId,
    sql.seal(batch.payload),
    batch.createdAt,
  );
}

export function deleteIifImportBatch(sql: ExecLike, id: string, bookId: string): void {
  sql.exec("DELETE FROM gcw_iif_imports WHERE id = ? AND book_id = ?", id, bookId);
}

export function deleteStaleIifImportBatches(
  sql: ExecLike,
  bookId: string,
  before: string,
): void {
  sql.exec(
    "DELETE FROM gcw_iif_imports WHERE book_id = ? AND created_at < ?",
    bookId,
    before,
  );
}
