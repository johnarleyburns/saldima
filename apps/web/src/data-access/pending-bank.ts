// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The bank review queue: every transaction a linked bank has reported, kept
 * until the owner imports, matches or skips it. Rows never expire, so a sync
 * that nobody reviewed in time loses nothing (`docs/companion/SPEC.md`
 * section 5).
 */

type SqlValue = string | number | null;

interface SqlLike {
  exec(query: string, ...bindings: SqlValue[]): { toArray(): unknown[] };
}

interface SealLike extends SqlLike {
  seal(text: string): string;
}

export type PendingBankStatus = "pending" | "imported" | "matched" | "skipped";

/** One bank transaction as fetched. `amount` is a decimal string, never a number. */
export interface FetchedBankRow {
  readonly simplefinId: string;
  readonly date: string;
  readonly amount: string;
  readonly payee: string;
  readonly memo: string;
}

export interface PendingBankRow extends FetchedBankRow {
  readonly id: string;
  readonly bookId: string;
  readonly linkId: string;
  readonly status: PendingBankStatus;
  readonly transactionGuid: string | null;
  readonly firstSeenAt: string;
  readonly resolvedAt: string | null;
}

export function createPendingBankTable(sql: SqlLike): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS gcw_pending_bank_rows (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      link_id TEXT NOT NULL,
      simplefin_id TEXT NOT NULL,
      date TEXT NOT NULL,
      amount TEXT NOT NULL,
      payee TEXT NOT NULL,
      memo TEXT NOT NULL,
      status TEXT NOT NULL,
      transaction_guid TEXT,
      first_seen_at TEXT NOT NULL,
      resolved_at TEXT,
      UNIQUE (book_id, link_id, simplefin_id)
    )`,
  );
  sql.exec(
    `CREATE INDEX IF NOT EXISTS pending_bank_rows_status_idx
     ON gcw_pending_bank_rows(book_id, status, date, id)`,
  );
}

/**
 * Adds rows the queue has not seen before and returns how many of those now
 * wait for review. A
 * row already there is left exactly as it is, whatever its status, so a
 * skipped or imported one never comes back. `alreadyInBook` maps the ids this
 * account's transactions are tagged with to those transactions: such a row is
 * stored as `matched` and never offered.
 */
export function upsertFetched(
  sql: SealLike,
  input: {
    readonly bookId: string;
    readonly linkId: string;
    readonly rows: readonly FetchedBankRow[];
    readonly alreadyInBook?: ReadonlyMap<string, string>;
    readonly newId: () => string;
    readonly now: string;
  },
): number {
  let added = 0;
  for (const row of input.rows) {
    const inBook = input.alreadyInBook?.get(row.simplefinId) ?? null;
    const inserted = sql
      .exec(
        `INSERT INTO gcw_pending_bank_rows
         (id, book_id, link_id, simplefin_id, date, amount, payee, memo, status,
          transaction_guid, first_seen_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (book_id, link_id, simplefin_id) DO NOTHING
         RETURNING id`,
        input.newId(),
        input.bookId,
        input.linkId,
        row.simplefinId,
        row.date,
        sql.seal(row.amount),
        sql.seal(row.payee),
        sql.seal(row.memo),
        inBook === null ? "pending" : "matched",
        inBook,
        input.now,
        inBook === null ? null : input.now,
      )
      .toArray();
    if (inBook === null) added += inserted.length;
  }
  return added;
}

/** Rows newest first. `after` is the last row of the previous page. */
export function listPending(
  sql: SqlLike,
  filter: {
    readonly bookId: string;
    readonly linkId?: string;
    readonly status?: PendingBankStatus;
    readonly after?: { readonly date: string; readonly id: string };
    readonly limit?: number;
  },
): PendingBankRow[] {
  const where = ["book_id = ?", "status = ?"];
  const bindings: SqlValue[] = [filter.bookId, filter.status ?? "pending"];
  if (filter.linkId !== undefined) {
    where.push("link_id = ?");
    bindings.push(filter.linkId);
  }
  if (filter.after) {
    where.push("(date < ? OR (date = ? AND id < ?))");
    bindings.push(filter.after.date, filter.after.date, filter.after.id);
  }
  bindings.push(filter.limit ?? -1);
  return sql
    .exec(
      `SELECT * FROM gcw_pending_bank_rows WHERE ${where.join(" AND ")}
       ORDER BY date DESC, id DESC LIMIT ?`,
      ...bindings,
    )
    .toArray()
    .map(toRow);
}

export function pendingBankRow(
  sql: SqlLike,
  bookId: string,
  id: string,
): PendingBankRow | null {
  const row = sql
    .exec(
      "SELECT * FROM gcw_pending_bank_rows WHERE book_id = ? AND id = ? LIMIT 1",
      bookId,
      id,
    )
    .toArray()[0];
  return row === undefined ? null : toRow(row);
}

/** Settles a waiting row. Returns false, changing nothing, if it was not waiting. */
export function resolve(
  sql: SqlLike,
  input: {
    readonly bookId: string;
    readonly id: string;
    readonly status: Exclude<PendingBankStatus, "pending">;
    readonly transactionGuid: string | null;
    readonly now: string;
  },
): boolean {
  return (
    sql
      .exec(
        `UPDATE gcw_pending_bank_rows
         SET status = ?, transaction_guid = ?, resolved_at = ?
         WHERE book_id = ? AND id = ? AND status = 'pending' RETURNING id`,
        input.status,
        input.transactionGuid,
        input.now,
        input.bookId,
        input.id,
      )
      .toArray().length > 0
  );
}

/** Puts a skipped row back in the queue. Imported and matched rows stay settled. */
export function restore(sql: SqlLike, bookId: string, id: string): boolean {
  return (
    sql
      .exec(
        `UPDATE gcw_pending_bank_rows
         SET status = 'pending', transaction_guid = NULL, resolved_at = NULL
         WHERE book_id = ? AND id = ? AND status = 'skipped' RETURNING id`,
        bookId,
        id,
      )
      .toArray().length > 0
  );
}

export function countRows(
  sql: SqlLike,
  bookId: string,
  status: PendingBankStatus,
  linkId?: string,
): number {
  const [row] = sql
    .exec(
      `SELECT COUNT(*) AS total FROM gcw_pending_bank_rows
       WHERE book_id = ? AND status = ? AND (? IS NULL OR link_id = ?)`,
      bookId,
      status,
      linkId ?? null,
      linkId ?? null,
    )
    .toArray() as Array<{ total: number }>;
  return row?.total ?? 0;
}

/** How many rows wait for review, by link. A link with none is absent. */
export function countByLink(sql: SqlLike, bookId: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of sql
    .exec(
      `SELECT link_id, COUNT(*) AS waiting FROM gcw_pending_bank_rows
       WHERE book_id = ? AND status = 'pending' GROUP BY link_id`,
      bookId,
    )
    .toArray() as Array<{ link_id: string; waiting: number }>) {
    counts.set(row.link_id, row.waiting);
  }
  return counts;
}

/** The date of the oldest row still waiting, by link. */
export function waitingSinceByLink(sql: SqlLike, bookId: string): Map<string, string> {
  const rows = sql
    .exec(
      `SELECT link_id, MIN(date) AS since FROM gcw_pending_bank_rows
       WHERE book_id = ? AND status = 'pending' GROUP BY link_id`,
      bookId,
    )
    .toArray() as Array<{ link_id: string; since: string }>;
  return new Map(rows.map((row) => [row.link_id, row.since.slice(0, 10)]));
}

/** Unlinking a bank account is the one thing that empties its queue. */
export function deletePendingForLink(
  sql: SqlLike,
  bookId: string,
  linkId: string,
): void {
  sql.exec(
    "DELETE FROM gcw_pending_bank_rows WHERE book_id = ? AND link_id = ?",
    bookId,
    linkId,
  );
}

function toRow(raw: unknown): PendingBankRow {
  const row = raw as Record<string, string | null>;
  return {
    id: row.id as string,
    bookId: row.book_id as string,
    linkId: row.link_id as string,
    simplefinId: row.simplefin_id as string,
    date: row.date as string,
    amount: row.amount as string,
    payee: row.payee as string,
    memo: row.memo as string,
    status: row.status as PendingBankStatus,
    transactionGuid: row.transaction_guid ?? null,
    firstSeenAt: row.first_seen_at as string,
    resolvedAt: row.resolved_at ?? null,
  };
}
