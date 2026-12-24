// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

interface SealLike extends ExecLike {
  seal(text: string): string;
}

export interface SimplefinConnection {
  readonly id: string;
  readonly encryptedAccessUrl: string;
  readonly createdAt: string;
  /** The bank accounts it listed when claimed, by SimpleFIN id. */
  readonly accounts?: Readonly<Record<string, string>>;
  /** SHA-256 of the setup token, so a lost reply can be picked up again. */
  readonly setupTokenHash?: string;
}

export interface BankLink {
  readonly id: string;
  readonly bookId: string;
  readonly connectionId: string;
  readonly simplefinAccountId: string;
  readonly simplefinAccountName: string;
  readonly targetAccountGuid: string;
  readonly lastSyncedAt: string | null;
  /**
   * The earliest date this link's transaction history has been confirmed
   * pulled back to, or `null` if no sync has ever confirmed any history at
   * all. Unlike `lastSyncedAt` (the recent edge, advanced forward by a
   * normal "Sync now"), this is the backward edge: a chunked backfill
   * (see `apps/web/src/book.ts`'s `stageBankLinkSync`) advances it earlier
   * as each chunk succeeds, so the owner can see real progress ("History
   * available back to: <date>") instead of an opaque day-count input with
   * no feedback on what was actually pulled, and a later backfill can
   * resume from here instead of re-fetching already-covered history.
   */
  readonly earliestSyncedAt: string | null;
  /**
   * When this link's fetched transactions began going to the review queue, or
   * `null` if it has not synced since the queue shipped. Until then, some may
   * have been fetched, never reviewed and lost, so its next sync looks back
   * further, once.
   */
  readonly queueStartedAt: string | null;
  /**
   * The last time the bank answered, whether or not it had anything new.
   * Kept apart from `lastSyncedAt`, which moves only when transactions
   * arrive because the next sync's window is measured from it.
   */
  readonly lastCheckedAt: string | null;
  readonly createdAt: string;
}

/** One claimed SimpleFIN Access URL, encrypted at rest. */
export function insertSimplefinConnection(
  sql: SealLike,
  connection: SimplefinConnection,
): void {
  sql.exec(
    `INSERT INTO gcw_simplefin_connections
     (id, encrypted_access_url, created_at, accounts, setup_token_hash)
     VALUES (?, ?, ?, ?, ?)`,
    connection.id,
    connection.encryptedAccessUrl,
    connection.createdAt,
    connection.accounts ? sql.seal(JSON.stringify(connection.accounts)) : null,
    connection.setupTokenHash ?? null,
  );
}

export function deleteSimplefinConnection(sql: ExecLike, id: string): void {
  sql.exec("DELETE FROM gcw_simplefin_connections WHERE id = ?", id);
}

/** Removes a connection only if no link still references it. */
export function deleteSimplefinConnectionIfOrphaned(sql: ExecLike, id: string): void {
  sql.exec(
    `DELETE FROM gcw_simplefin_connections
     WHERE id = ? AND NOT EXISTS (
       SELECT 1 FROM gcw_bank_links WHERE connection_id = ?
     )`,
    id,
    id,
  );
}

/** One (connection, SimpleFIN account) -> target Saldima account pairing. */
export function insertBankLink(sql: SealLike, link: BankLink): void {
  sql.exec(
    `INSERT INTO gcw_bank_links
     (id, book_id, connection_id, simplefin_account_id, simplefin_account_name,
      target_account_guid, last_synced_at, earliest_synced_at, queue_started_at, last_checked_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    link.id,
    link.bookId,
    link.connectionId,
    link.simplefinAccountId,
    sql.seal(link.simplefinAccountName),
    link.targetAccountGuid,
    link.lastSyncedAt,
    link.earliestSyncedAt,
    link.queueStartedAt,
    link.lastCheckedAt,
    link.createdAt,
  );
}

export function deleteBankLink(sql: ExecLike, id: string, bookId: string): void {
  sql.exec("DELETE FROM gcw_bank_links WHERE id = ? AND book_id = ?", id, bookId);
}

export function updateBankLinkSyncedAt(
  sql: ExecLike,
  id: string,
  bookId: string,
  lastSyncedAt: string,
): void {
  sql.exec(
    "UPDATE gcw_bank_links SET last_synced_at = ? WHERE id = ? AND book_id = ?",
    lastSyncedAt,
    id,
    bookId,
  );
}

/**
 * Advances (or, for a link whose backfill is only just starting, sets for
 * the first time) the earliest-history watermark. Callers are responsible
 * for only ever calling this with a date earlier than (or equal to) what's
 * already stored -- see `stageBankLinkSync`'s own "only advance on real
 * progress" discipline, the same one PR #153 established for
 * `lastSyncedAt` -- this function itself just writes whatever it's given,
 * same as `updateBankLinkSyncedAt` above.
 */
export function updateBankLinkEarliestSyncedAt(
  sql: ExecLike,
  id: string,
  bookId: string,
  earliestSyncedAt: string,
): void {
  sql.exec(
    "UPDATE gcw_bank_links SET earliest_synced_at = ? WHERE id = ? AND book_id = ?",
    earliestSyncedAt,
    id,
    bookId,
  );
}

/** Records that nothing this link fetches from now on can be lost unreviewed. */
export function markBankLinkQueueStarted(
  sql: ExecLike,
  id: string,
  bookId: string,
  at: string,
): void {
  sql.exec(
    `UPDATE gcw_bank_links SET queue_started_at = ?
     WHERE id = ? AND book_id = ? AND queue_started_at IS NULL`,
    at,
    id,
    bookId,
  );
}

export function updateBankLinkCheckedAt(
  sql: ExecLike,
  id: string,
  bookId: string,
  at: string,
): void {
  sql.exec(
    "UPDATE gcw_bank_links SET last_checked_at = ? WHERE id = ? AND book_id = ?",
    at,
    id,
    bookId,
  );
}

export function updateSimplefinConnectionAccounts(
  sql: SealLike,
  id: string,
  accounts: Readonly<Record<string, string>>,
): void {
  sql.exec(
    "UPDATE gcw_simplefin_connections SET accounts = ? WHERE id = ?",
    sql.seal(JSON.stringify(accounts)),
    id,
  );
}
