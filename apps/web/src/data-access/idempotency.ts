// SPDX-License-Identifier: AGPL-3.0-only

interface SqlLike {
  exec(
    query: string,
    ...bindings: Array<string | number | null>
  ): { toArray(): unknown[] };
}

/**
 * Replies to app calls that must not happen twice. A phone that loses signal
 * mid-reply sends the same key again and gets the first reply back.
 */
export function createIdempotencyTable(sql: SqlLike): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS gcw_idempotency (
      book_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      key TEXT NOT NULL,
      response TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (book_id, tool, key)
    )`,
  );
}

export function idempotentResponse(
  sql: SqlLike,
  id: { readonly bookId: string; readonly tool: string; readonly key: string },
  notBefore: string,
): unknown {
  const [row] = sql
    .exec(
      `SELECT response FROM gcw_idempotency
       WHERE book_id = ? AND tool = ? AND key = ? AND created_at >= ? LIMIT 1`,
      id.bookId,
      id.tool,
      id.key,
      notBefore,
    )
    .toArray() as Array<{ response: string }>;
  return row ? JSON.parse(row.response) : undefined;
}

interface SealLike extends SqlLike {
  seal(text: string): string;
}

/** Stores a reply and drops the ones too old to be asked for again. */
export function rememberResponse(
  sql: SealLike,
  id: { readonly bookId: string; readonly tool: string; readonly key: string },
  response: unknown,
  now: string,
  notBefore: string,
): void {
  sql.exec("DELETE FROM gcw_idempotency WHERE created_at < ?", notBefore);
  sql.exec(
    `INSERT OR REPLACE INTO gcw_idempotency (book_id, tool, key, response, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    id.bookId,
    id.tool,
    id.key,
    sql.seal(JSON.stringify(response)),
    now,
  );
}
