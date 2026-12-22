// SPDX-License-Identifier: AGPL-3.0-only

/**
 * One-time web sign-in handoffs: `/signin` on the apex Worker verifies an
 * owner's email/password against their tenant Book DO, then redirects to
 * that tenant's `/app/login/handoff` with a short-lived, single-use token
 * to create the tenant session. The token row is deleted on redemption so
 * it cannot be replayed; raw DELETE stays in data-access.
 */
interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

export interface LoginHandoffRow {
  readonly token_hash: string;
  readonly user_id: string;
  readonly expires_at: string;
}

export function insertLoginHandoff(
  sql: ExecLike,
  tokenHash: string,
  userId: string,
  expiresAt: string,
  createdAt: string,
): void {
  sql.exec(
    `INSERT INTO gcw_login_handoffs (token_hash, user_id, expires_at, created_at)
     VALUES (?, ?, ?, ?)`,
    tokenHash,
    userId,
    expiresAt,
    createdAt,
  );
}

export function deleteLoginHandoff(sql: ExecLike, tokenHash: string): void {
  sql.exec("DELETE FROM gcw_login_handoffs WHERE token_hash = ?", tokenHash);
}
