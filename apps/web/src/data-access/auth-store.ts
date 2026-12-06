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
