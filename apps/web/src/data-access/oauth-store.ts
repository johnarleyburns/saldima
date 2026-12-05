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
