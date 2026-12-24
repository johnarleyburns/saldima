// SPDX-License-Identifier: AGPL-3.0-only

interface SqlLike {
  exec(
    query: string,
    ...bindings: Array<string | number | null>
  ): { toArray(): unknown[] };
}

export const CREATE_ACCOUNT_DELETION_TABLES = [
  `CREATE TABLE IF NOT EXISTS gcw_export_links (
    token_hash TEXT PRIMARY KEY,
    book_id TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
  // One row while the account is locked and waiting. No row: a normal account.
  `CREATE TABLE IF NOT EXISTS gcw_account_deletion (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    email TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    purge_after TEXT NOT NULL,
    undo_hash TEXT NOT NULL,
    email_sent INTEGER NOT NULL DEFAULT 0,
    stripe_cancelled INTEGER NOT NULL DEFAULT 0
  )`,
] as const;

export function insertExportLink(
  sql: SqlLike,
  tokenHash: string,
  bookId: string,
  expiresAt: string,
  now: string,
): void {
  sql.exec("DELETE FROM gcw_export_links WHERE expires_at <= ?", now);
  sql.exec(
    "INSERT INTO gcw_export_links (token_hash, book_id, expires_at) VALUES (?, ?, ?)",
    tokenHash,
    bookId,
    expiresAt,
  );
}

/** The book a link is for. The link is gone afterwards, whatever happens next. */
export function takeExportLink(
  sql: SqlLike,
  tokenHash: string,
  now: string,
): string | null {
  const row = sql
    .exec(
      "DELETE FROM gcw_export_links WHERE token_hash = ? RETURNING book_id, expires_at",
      tokenHash,
    )
    .toArray()[0] as { book_id: string; expires_at: string } | undefined;
  return row && row.expires_at > now ? row.book_id : null;
}

export interface DeletionRow {
  readonly email: string;
  readonly requestedAt: string;
  readonly purgeAfter: string;
  readonly undoHash: string;
  readonly emailSent: boolean;
  readonly stripeCancelled: boolean;
}

export function readDeletion(sql: SqlLike): DeletionRow | null {
  const row = sql
    .exec(
      `SELECT email, requested_at, purge_after, undo_hash, email_sent, stripe_cancelled
       FROM gcw_account_deletion WHERE id = 1`,
    )
    .toArray()[0] as Record<string, string | number> | undefined;
  if (!row) return null;
  return {
    email: String(row.email),
    requestedAt: String(row.requested_at),
    purgeAfter: String(row.purge_after),
    undoHash: String(row.undo_hash),
    emailSent: row.email_sent === 1,
    stripeCancelled: row.stripe_cancelled === 1,
  };
}

/**
 * Locks the account and ends every way in that is open now. Passkeys, password
 * and authenticator stay, so an undo gives back exactly what was there.
 */
export function lockAccount(
  sql: SqlLike,
  request: {
    readonly email: string;
    readonly requestedAt: string;
    readonly purgeAfter: string;
    readonly undoHash: string;
  },
): void {
  sql.exec(
    `INSERT INTO gcw_account_deletion
       (id, email, requested_at, purge_after, undo_hash) VALUES (1, ?, ?, ?, ?)`,
    request.email,
    request.requestedAt,
    request.purgeAfter,
    request.undoHash,
  );
  for (const table of [
    "gcw_sessions",
    "gcw_oauth_tokens",
    "gcw_oauth_codes",
    "gcw_login_handoffs",
    "gcw_export_links",
  ]) {
    sql.exec(`DELETE FROM ${table}`);
  }
}

export function unlockAccount(sql: SqlLike): void {
  sql.exec("DELETE FROM gcw_account_deletion WHERE id = 1");
}

export function noteDeletionEmail(sql: SqlLike): void {
  sql.exec("UPDATE gcw_account_deletion SET email_sent = 1 WHERE id = 1");
}

export function restartWait(sql: SqlLike, undoHash: string, purgeAfter: string): void {
  sql.exec(
    "UPDATE gcw_account_deletion SET undo_hash = ?, purge_after = ? WHERE id = 1",
    undoHash,
    purgeAfter,
  );
}

/** Where else the people in this book are mentioned. */
export function readPeople(sql: SqlLike): {
  readonly emails: readonly string[];
  readonly passkeyHandles: readonly string[];
} {
  const column = (query: string) =>
    sql
      .exec(query)
      .toArray()
      .map((row) => String((row as { value: unknown }).value));
  return {
    emails: column("SELECT email AS value FROM gcw_users"),
    passkeyHandles: column("SELECT user_handle AS value FROM gcw_passkey_users"),
  };
}

/** Frees an address, if this account is the one holding it. */
export function releaseHostClaim(sql: SqlLike, tenantId: string): void {
  sql.exec("DELETE FROM gcw_host_claims WHERE tenant_id = ?", tenantId);
}

export function noteStripeCancelled(sql: SqlLike, cancelled: boolean): void {
  sql.exec(
    "UPDATE gcw_account_deletion SET stripe_cancelled = ? WHERE id = 1",
    cancelled ? 1 : 0,
  );
}
