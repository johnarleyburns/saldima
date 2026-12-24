// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Tokens of the iPhone app (`docs/companion/SPEC.md` 7.2). Every pair issued
 * from one sign-in shares a `family_id`. A refresh keeps the pair it replaces,
 * so a phone that lost the reply can ask again; once the new pair has been
 * used, seeing the old one again means it was copied, and the family ends.
 *
 * Every function here runs without awaiting, so two requests cannot interleave.
 */

interface SqlLike {
  exec(
    query: string,
    ...bindings: Array<string | number | null>
  ): { toArray(): Array<Record<string, unknown>> };
}

export const APP_REFRESH_SECONDS = 90 * 24 * 60 * 60;
export const APP_REFRESH_RETRY_SECONDS = 24 * 60 * 60;

export interface NewTokenPair {
  readonly accessHash: string;
  readonly refreshHash: string;
  readonly now: string;
  readonly accessExpiresAt: string;
  readonly refreshExpiresAt: string;
}

export interface AppGrant {
  readonly familyId: string;
  readonly clientId: string;
  readonly userId: string;
  readonly scope: string;
  readonly bookId: string | null;
  readonly firstGrantedAt: string;
}

export function insertAppTokens(
  sql: SqlLike,
  grant: AppGrant,
  pair: NewTokenPair,
): void {
  sql.exec(
    `INSERT INTO gcw_oauth_tokens
     (access_token_hash, refresh_token_hash, client_id, user_id, scope,
      current_book_id, access_expires_at, refresh_expires_at, created_at,
      first_granted_at, last_used_at, family_id, superseded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
    pair.accessHash,
    pair.refreshHash,
    grant.clientId,
    grant.userId,
    grant.scope,
    grant.bookId,
    pair.accessExpiresAt,
    pair.refreshExpiresAt,
    pair.now,
    grant.firstGrantedAt,
    grant.familyId,
  );
}

function deleteFamily(sql: SqlLike, familyId: string): void {
  sql.exec("DELETE FROM gcw_oauth_tokens WHERE family_id = ?", familyId);
}

/**
 * Swaps a refresh token for `pair` and returns the granted scope, or null when
 * it is refused. `retryAfter` is the oldest `superseded_at` that may still be
 * retried.
 */
export function refreshAppTokens(
  sql: SqlLike,
  presentedRefreshHash: string,
  clientId: string,
  pair: NewTokenPair,
  retryAfter: string,
): { readonly scope: string } | null {
  const row = sql
    .exec(
      `SELECT rowid AS seq, family_id, user_id, scope, current_book_id,
              refresh_expires_at, first_granted_at, superseded_at
       FROM gcw_oauth_tokens
       WHERE refresh_token_hash = ? AND client_id = ? AND family_id IS NOT NULL`,
      presentedRefreshHash,
      clientId,
    )
    .toArray()[0];
  if (!row) return null;
  const familyId = String(row.family_id);
  const seq = Number(row.seq);
  if (String(row.refresh_expires_at) <= pair.now) {
    // Its successor, if any, lives longer, so only the expired pair goes.
    sql.exec("DELETE FROM gcw_oauth_tokens WHERE rowid = ?", seq);
    return null;
  }
  if (row.superseded_at !== null) {
    const successorUsed = sql
      .exec(
        `SELECT 1 FROM gcw_oauth_tokens
         WHERE family_id = ? AND rowid > ?
           AND (last_used_at IS NOT NULL OR superseded_at IS NOT NULL) LIMIT 1`,
        familyId,
        seq,
      )
      .toArray()[0];
    if (successorUsed || String(row.superseded_at) < retryAfter) {
      deleteFamily(sql, familyId);
      return null;
    }
    sql.exec(
      "DELETE FROM gcw_oauth_tokens WHERE family_id = ? AND rowid > ?",
      familyId,
      seq,
    );
  } else {
    sql.exec(
      "UPDATE gcw_oauth_tokens SET superseded_at = ? WHERE rowid = ?",
      pair.now,
      seq,
    );
  }
  sql.exec(
    "DELETE FROM gcw_oauth_tokens WHERE family_id = ? AND refresh_expires_at <= ?",
    familyId,
    pair.now,
  );
  const scope = String(row.scope);
  insertAppTokens(
    sql,
    {
      familyId,
      clientId,
      userId: String(row.user_id),
      scope,
      bookId: row.current_book_id === null ? null : String(row.current_book_id),
      firstGrantedAt: String(row.first_granted_at),
    },
    pair,
  );
  return { scope };
}

/**
 * Signs a client out from either of its tokens (RFC 7009). Returns who was
 * signed out, or null when the token means nothing to this book or belongs to
 * another client.
 */
export function revokePresentedToken(
  sql: SqlLike,
  tokenHash: string,
  clientId: string,
): { readonly userId: string; readonly bookId: string | null } | null {
  const row = sql
    .exec(
      `SELECT access_token_hash, family_id, user_id, current_book_id FROM gcw_oauth_tokens
       WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND client_id = ?`,
      tokenHash,
      tokenHash,
      clientId,
    )
    .toArray()[0];
  if (!row) return null;
  if (row.family_id !== null) deleteFamily(sql, String(row.family_id));
  else {
    sql.exec(
      "DELETE FROM gcw_oauth_tokens WHERE access_token_hash = ?",
      String(row.access_token_hash),
    );
  }
  return {
    userId: String(row.user_id),
    bookId: row.current_book_id === null ? null : String(row.current_book_id),
  };
}
