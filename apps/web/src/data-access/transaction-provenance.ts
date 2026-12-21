// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

/**
 * Where a posted transaction came from: the surface/form/import/bank-link
 * that created it, when it was entered, and by which user or MCP client.
 * Append-only, one row per (book, transaction), keyed by the GnuCash
 * transaction guid so it survives across saves and XML round-trips.
 */
export interface TransactionProvenanceEntry {
  readonly bookId: string;
  readonly transactionGuid: string;
  readonly sourceKind: string;
  readonly sourceLabel: string;
  readonly sourceRef: string | null;
  readonly statementImportId: string | null;
  readonly enteredAt: string;
  readonly enteredByKind: string;
  readonly enteredByLabel: string;
  readonly enteredByUserId: string | null;
  readonly enteredByClientId: string | null;
}

export interface TransactionProvenanceRow {
  readonly book_id: string;
  readonly transaction_guid: string;
  readonly source_kind: string;
  readonly source_label: string;
  readonly source_ref: string | null;
  readonly statement_import_id: string | null;
  readonly entered_at: string;
  readonly entered_by_kind: string;
  readonly entered_by_label: string;
  readonly entered_by_user_id: string | null;
  readonly entered_by_client_id: string | null;
}

export function insertTransactionProvenance(
  sql: ExecLike,
  entry: TransactionProvenanceEntry,
): void {
  sql.exec(
    `INSERT OR IGNORE INTO gcw_transaction_provenance
     (book_id, transaction_guid, source_kind, source_label, source_ref,
      statement_import_id, entered_at, entered_by_kind, entered_by_label,
      entered_by_user_id, entered_by_client_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entry.bookId,
    entry.transactionGuid,
    entry.sourceKind,
    entry.sourceLabel,
    entry.sourceRef,
    entry.statementImportId,
    entry.enteredAt,
    entry.enteredByKind,
    entry.enteredByLabel,
    entry.enteredByUserId,
    entry.enteredByClientId,
  );
}

/**
 * Inserts a batch of provenance rows in one SQL statement, used by
 * whole-book imports (which can have >100k transactions) so the DO does
 * not pay one round-trip per transaction.
 */
export function insertTransactionProvenanceBatch(
  sql: ExecLike,
  entries: readonly TransactionProvenanceEntry[],
): void {
  // Durable Object SQLite caps bound variables (too many SQL variables at
  // 50 rows x 11 columns); chunk at 8 rows = 88 bindings, comfortably under
  // the limit while still reducing round trips by ~8x.
  const CHUNK = 8;
  for (let start = 0; start < entries.length; start += CHUNK) {
    const chunk = entries.slice(start, start + CHUNK);
    const rows: string[] = [];
    const bindings: Array<string | number | null> = [];
    for (const entry of chunk) {
      rows.push("(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      bindings.push(
        entry.bookId,
        entry.transactionGuid,
        entry.sourceKind,
        entry.sourceLabel,
        entry.sourceRef,
        entry.statementImportId,
        entry.enteredAt,
        entry.enteredByKind,
        entry.enteredByLabel,
        entry.enteredByUserId,
        entry.enteredByClientId,
      );
    }
    sql.exec(
      `INSERT OR IGNORE INTO gcw_transaction_provenance
       (book_id, transaction_guid, source_kind, source_label, source_ref,
        statement_import_id, entered_at, entered_by_kind, entered_by_label,
        entered_by_user_id, entered_by_client_id)
       VALUES ${rows.join(", ")}`,
      ...bindings,
    );
  }
}
