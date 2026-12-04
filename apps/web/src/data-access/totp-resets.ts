// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

export function insertTotpResetToken(
  sql: ExecLike,
  tokenHash: string,
  userId: string,
  expiresAt: string,
  createdAt: string,
): void {
  sql.exec(
    `INSERT INTO gcw_totp_resets (token_hash, user_id, expires_at, used_at, created_at)
     VALUES (?, ?, ?, NULL, ?)`,
    tokenHash,
    userId,
    expiresAt,
    createdAt,
  );
}

export function markTotpResetTokenUsed(
  sql: ExecLike,
  tokenHash: string,
  usedAt: string,
): void {
  sql.exec(
    "UPDATE gcw_totp_resets SET used_at = ? WHERE token_hash = ?",
    usedAt,
    tokenHash,
  );
}

/** Rows persist (used or not) as the audit trail of reset activity per account. */
export function upsertTotpResetAttempt(
  sql: ExecLike,
  userId: string,
  windowStartedAt: string,
  requestCount: number,
): void {
  sql.exec(
    `INSERT INTO gcw_totp_reset_attempts (user_id, window_started_at, request_count)
     VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       window_started_at = excluded.window_started_at,
       request_count = excluded.request_count`,
    userId,
    windowStartedAt,
    requestCount,
  );
}

export function clearTotpCredential(sql: ExecLike, userId: string): void {
  sql.exec("DELETE FROM gcw_credentials WHERE user_id = ? AND kind = 'totp'", userId);
}
