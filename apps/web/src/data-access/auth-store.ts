// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

/** Session rows are not ledger data, but deletes still live in data-access. */
export function deleteSession(sql: ExecLike, tokenHash: string): void {
  sql.exec("DELETE FROM gcw_sessions WHERE token_hash = ?", tokenHash);
}

/**
 * Records that a session was just used, for the 1-hour inactivity timeout
 * (`Book.currentSession`) to measure against. Callers throttle how often
 * this is actually called; it does not throttle itself.
 */
export function touchSessionLastActive(
  sql: ExecLike,
  tokenHash: string,
  nowIso: string,
): void {
  sql.exec(
    "UPDATE gcw_sessions SET last_active_at = ? WHERE token_hash = ?",
    nowIso,
    tokenHash,
  );
}

export function deleteSetupToken(sql: ExecLike, tokenHash: string): void {
  sql.exec("DELETE FROM gcw_setup_tokens WHERE token_hash = ?", tokenHash);
}

/**
 * The real security payoff of a password change: evict everyone else who
 * was signed in under the old password, while leaving the session making
 * the change (`keepTokenHash`) alone. Without this, changing a password
 * from a compromised account would do nothing to the attacker's own
 * already-live session.
 */
export function deleteOtherSessions(
  sql: ExecLike,
  userId: string,
  keepTokenHash: string,
): void {
  sql.exec(
    "DELETE FROM gcw_sessions WHERE user_id = ? AND token_hash != ?",
    userId,
    keepTokenHash,
  );
}

/**
 * Forgot-password recovery has no "current" session to spare -- the
 * visitor completing it isn't signed in at all -- so every session for the
 * account is invalidated, full stop. See `password-reset.ts`'s file doc
 * comment for why that's the right call here specifically.
 */
export function deleteAllSessionsForUser(sql: ExecLike, userId: string): void {
  sql.exec("DELETE FROM gcw_sessions WHERE user_id = ?", userId);
}

export function setUserPasswordHash(
  sql: ExecLike,
  userId: string,
  passwordHash: string,
): void {
  sql.exec("UPDATE gcw_users SET password_hash = ? WHERE id = ?", passwordHash, userId);
}

/** Clears a login-lockout bucket's accumulated failures on a successful login. */
export function deleteLoginAttempts(sql: ExecLike, bucketKey: string): void {
  sql.exec("DELETE FROM gcw_login_attempts WHERE bucket_key = ?", bucketKey);
}
