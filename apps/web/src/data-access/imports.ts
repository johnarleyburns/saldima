// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

interface SealLike extends ExecLike {
  seal(text: string): string;
}

export interface StagedImport {
  readonly id: string;
  readonly bookId: string;
  readonly targetAccountGuid: string;
  readonly source: string;
  readonly payload: string;
  readonly createdAt: string;
  /** Set when the rows come from a linked bank's review queue. */
  readonly linkId?: string | null;
}

/** Imports are staged between upload and the mapping screen. */
export function insertImportBatch(sql: SealLike, batch: StagedImport): void {
  sql.exec(
    `INSERT INTO gcw_import_batches
     (id, book_id, target_account_guid, source, payload, created_at, link_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    batch.id,
    batch.bookId,
    batch.targetAccountGuid,
    batch.source,
    sql.seal(batch.payload),
    batch.createdAt,
    batch.linkId ?? null,
  );
}

/**
 * Replaces a staged batch's payload in place, so a chunked SimpleFIN
 * backfill (see `apps/web/src/book.ts`'s `stageBankLinkSync`) can commit
 * each chunk's accumulated rows durably as it goes, rather than holding
 * everything in memory until the very last chunk -- if a later chunk
 * fails, navigates away, or times out, whatever was merged in by the last
 * successful call to this function stays staged and reviewable, instead of
 * being lost along with the in-memory accumulator.
 */
export function updateImportBatchPayload(
  sql: SealLike,
  id: string,
  bookId: string,
  payload: string,
): void {
  sql.exec(
    "UPDATE gcw_import_batches SET payload = ? WHERE id = ? AND book_id = ?",
    sql.seal(payload),
    id,
    bookId,
  );
}

export function deleteImportBatch(sql: ExecLike, id: string, bookId: string): void {
  sql.exec("DELETE FROM gcw_import_batches WHERE id = ? AND book_id = ?", id, bookId);
}

export function deleteStaleImportBatches(
  sql: ExecLike,
  bookId: string,
  before: string,
): void {
  sql.exec(
    "DELETE FROM gcw_import_batches WHERE book_id = ? AND created_at < ?",
    bookId,
    before,
  );
}
