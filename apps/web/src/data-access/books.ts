// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

/**
 * Removes one company's metadata, staged imports, bank-account links and their queue.
 * Users and sessions stay intact; the ledger itself is a separate R2 object
 * the caller deletes through `BookXmlStore.delete`. A SimpleFIN connection is
 * tenant-wide (one Access URL can list several accounts across books), so it
 * is only removed once no book's link references it any more.
 */
export function deleteBook(sql: ExecLike, bookId: string): void {
  sql.exec("DELETE FROM gcw_import_batches WHERE book_id = ?", bookId);
  sql.exec("DELETE FROM gcw_statement_imports WHERE book_id = ?", bookId);
  sql.exec("DELETE FROM gcw_transaction_provenance WHERE book_id = ?", bookId);
  sql.exec("DELETE FROM gcw_pending_bank_rows WHERE book_id = ?", bookId);
  sql.exec("DELETE FROM gcw_bank_links WHERE book_id = ?", bookId);
  sql.exec(
    `DELETE FROM gcw_simplefin_connections
     WHERE NOT EXISTS (
       SELECT 1 FROM gcw_bank_links WHERE connection_id = gcw_simplefin_connections.id
     )`,
  );
  sql.exec("DELETE FROM gcw_idempotency WHERE book_id = ?", bookId);
  sql.exec("DELETE FROM gcw_books WHERE id = ?", bookId);
}
