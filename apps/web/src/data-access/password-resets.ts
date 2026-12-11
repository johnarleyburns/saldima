// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

export function insertPasswordResetToken(
  sql: ExecLike,
  tokenHash: string,
  userId: string,
  expiresAt: string,
  createdAt: string,
): void {
  sql.exec(
    `INSERT INTO gcw_password_resets (token_hash, user_id, expires_at, used_at, created_at)
     VALUES (?, ?, ?, NULL, ?)`,
    tokenHash,
    userId,
    expiresAt,
    createdAt,
  );
}

export function markPasswordResetTokenUsed(
  sql: ExecLike,
  tokenHash: string,
  usedAt: string,
): void {
  sql.exec(
    "UPDATE gcw_password_resets SET used_at = ? WHERE token_hash = ?",
    usedAt,
    tokenHash,
  );
}

/**
 * Rows persist (used or not) as the audit trail of reset activity, same
 * convention as `upsertTotpResetAttempt`. Keyed by a hash of the
 * *submitted email*, not a user id -- see `password-reset.ts`'s file doc
 * comment: the rate limiter must behave identically for a real account and
 * a made-up one, which rules out keying it on something that only exists
 * for real accounts.
 */
export function upsertPasswordResetAttempt(
  sql: ExecLike,
  emailKeyHash: string,
  windowStartedAt: string,
  requestCount: number,
): void {
  sql.exec(
    `INSERT INTO gcw_password_reset_attempts (email_key_hash, window_started_at, request_count)
     VALUES (?, ?, ?)
     ON CONFLICT(email_key_hash) DO UPDATE SET
       window_started_at = excluded.window_started_at,
       request_count = excluded.request_count`,
    emailKeyHash,
    windowStartedAt,
    requestCount,
  );
}
