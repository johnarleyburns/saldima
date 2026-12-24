// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

/**
 * MCP OAuth 2.1 rows are not ledger data, but deletes still live in
 * data-access (the AST gate forbids raw `DELETE FROM` elsewhere).
 */
export function deletePendingAuthorization(sql: ExecLike, handleHash: string): void {
  sql.exec(
    "DELETE FROM gcw_oauth_pending_authorizations WHERE handle_hash = ?",
    handleHash,
  );
}

export function deleteOauthCode(sql: ExecLike, codeHash: string): void {
  sql.exec("DELETE FROM gcw_oauth_codes WHERE code_hash = ?", codeHash);
}

export function deleteOauthToken(sql: ExecLike, accessTokenHash: string): void {
  sql.exec("DELETE FROM gcw_oauth_tokens WHERE access_token_hash = ?", accessTokenHash);
}

/** Signs a person out of every app and assistant. */
export function deleteAllOauthTokensForUser(sql: ExecLike, userId: string): void {
  sql.exec("DELETE FROM gcw_oauth_tokens WHERE user_id = ?", userId);
}

/**
 * `switch_book`'s write: which book this one access token's MCP tool calls
 * operate on from now on (see `resolveMcpBookId` in `book.ts`). Scoped to
 * the token itself, never the human session's `book` cookie and never any
 * other token for the same tenant.
 */
export function setTokenCurrentBookId(
  sql: ExecLike,
  accessTokenHash: string,
  bookId: string,
): void {
  sql.exec(
    "UPDATE gcw_oauth_tokens SET current_book_id = ? WHERE access_token_hash = ?",
    bookId,
    accessTokenHash,
  );
}

/**
 * The owner's "Revoke" action on the MCP connections page
 * (`mcpConnectionsPage`/`revokeMcpConnection` in `book.ts`): deletes every
 * live access/refresh token pair this tenant ever issued to `clientId` for
 * `userId`, not just the most recent one -- a client re-approved after an
 * earlier token was never fully used up (refreshed to rotation) can
 * otherwise still hold a second, separate live row. Because
 * `gcw_oauth_tokens.access_token_hash` is this table's primary key, a real
 * DELETE here is immediate and unconditional: there is no separate
 * "revoked" flag to check, so a request bearing the old access token (or a
 * refresh attempt bearing the old refresh token) fails the very next
 * lookup in `mcpDispatch`/`oauthTokenFromRefresh` with a real 401/
 * invalid_grant, not a soft "hidden from the list" state.
 */
export function deleteOauthTokensForClient(
  sql: ExecLike,
  clientId: string,
  userId: string,
): void {
  sql.exec(
    "DELETE FROM gcw_oauth_tokens WHERE client_id = ? AND user_id = ?",
    clientId,
    userId,
  );
}

/**
 * Records that this access token was just presented to `/mcp`, so the
 * connections page can show a real "last used" time instead of only the
 * original grant/refresh time. Unthrottled (unlike
 * `touchSessionLastActive`) -- MCP calls are nowhere near frequent enough
 * for one extra UPDATE per call to matter.
 */
export function touchOauthTokenLastUsed(
  sql: ExecLike,
  accessTokenHash: string,
  nowIso: string,
): void {
  sql.exec(
    "UPDATE gcw_oauth_tokens SET last_used_at = ? WHERE access_token_hash = ?",
    nowIso,
    accessTokenHash,
  );
}

/**
 * The first real `/oauth/authorize` approval for a DCR-registered client
 * marks it authorized forever (`AND authorized_at IS NULL` makes this a
 * no-op on every later approval) -- see `cleanupUnauthorizedOauthClients`
 * in `book.ts`, which only ever deletes a client that's never reached
 * this point.
 */
export function markOauthClientAuthorized(
  sql: ExecLike,
  clientId: string,
  nowIso: string,
): void {
  sql.exec(
    "UPDATE gcw_oauth_clients SET authorized_at = ? WHERE client_id = ? AND authorized_at IS NULL",
    nowIso,
    clientId,
  );
}

/**
 * Bounds total `gcw_oauth_clients` storage under sustained DCR abuse: a
 * client that has never completed a real consent approval and is older
 * than `olderThanIso` is deleted. Opportunistic (run from
 * `oauthRegisterClient` itself) rather than a separate scheduled job.
 */
export function deleteUnauthorizedOauthClientsOlderThan(
  sql: ExecLike,
  olderThanIso: string,
): void {
  sql.exec(
    "DELETE FROM gcw_oauth_clients WHERE authorized_at IS NULL AND created_at < ?",
    olderThanIso,
  );
}
