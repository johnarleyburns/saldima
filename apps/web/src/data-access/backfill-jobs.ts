// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

export type BackfillMonthStatus = "pending" | "success" | "error";

/** One calendar month's own outcome within a backfill job -- see the
 * "Backfill" page (`apps/web/src/book.ts`'s backfill routes). Kept as plain
 * JSON (`gcw_backfill_jobs.results`) rather than its own table: a job's
 * month count is always small (bounded by the 1-1095 day range the create
 * route enforces) and nothing outside this one job's own progress page ever
 * reads it. */
export interface BackfillMonthResult {
  readonly label: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly status: BackfillMonthStatus;
  readonly rowCount?: number;
  readonly message?: string;
}

export interface BackfillJob {
  readonly id: string;
  readonly bookId: string;
  readonly linkId: string;
  readonly fromDate: string;
  readonly toDate: string;
  readonly totalMonths: number;
  /** 0-based index of the next month to process; equals `totalMonths` once done. */
  readonly currentIndex: number;
  /** The one staged `gcw_import_batches` row every month's rows accumulate
   * into -- `null` until the first month actually produces a batch, same
   * "stage lazily, only once there's something to stage" convention
   * `stageBankLinkSync` already uses. */
  readonly batchId: string | null;
  readonly results: readonly BackfillMonthResult[];
  readonly createdAt: string;
}

export interface BackfillJobRow {
  id: string;
  book_id: string;
  link_id: string;
  from_date: string;
  to_date: string;
  total_months: number;
  current_index: number;
  batch_id: string | null;
  results: string;
  created_at: string;
}

/** Row -> domain mapping, shared by every reader (currently just `book.ts`'s
 * own `backfillJob` lookup, which reads through `this.rows<BackfillJobRow>`
 * the same way every other `gcw_` table in this file is read). A malformed
 * `results` column (there should never be one, but a reader must not crash
 * on it) falls back to an empty array rather than throwing. */
export function backfillJobFromRow(row: BackfillJobRow): BackfillJob {
  let results: BackfillMonthResult[];
  try {
    const parsed = JSON.parse(row.results);
    results = Array.isArray(parsed) ? (parsed as BackfillMonthResult[]) : [];
  } catch {
    results = [];
  }
  return {
    id: row.id,
    bookId: row.book_id,
    linkId: row.link_id,
    fromDate: row.from_date,
    toDate: row.to_date,
    totalMonths: row.total_months,
    currentIndex: row.current_index,
    batchId: row.batch_id,
    results,
    createdAt: row.created_at,
  };
}

/** A fresh backfill job, created with every month `"pending"` and no batch yet. */
export function insertBackfillJob(
  sql: ExecLike,
  job: {
    readonly id: string;
    readonly bookId: string;
    readonly linkId: string;
    readonly fromDate: string;
    readonly toDate: string;
    readonly results: readonly BackfillMonthResult[];
    readonly createdAt: string;
  },
): void {
  sql.exec(
    `INSERT INTO gcw_backfill_jobs
     (id, book_id, link_id, from_date, to_date, total_months, current_index, batch_id, results, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
    job.id,
    job.bookId,
    job.linkId,
    job.fromDate,
    job.toDate,
    job.results.length,
    JSON.stringify(job.results),
    job.createdAt,
  );
}

/**
 * Advances a job by exactly one month's own outcome: sets `results[index]`,
 * bumps `currentIndex` to `index + 1`, and records the batch id once one
 * exists. Written as one full replace of `results`/`current_index`/`batch_id`
 * rather than an in-place JSON patch -- SQLite has no JSON-path update this
 * codebase otherwise relies on, and a whole job's `results` array is always
 * small (bounded by the 1-1095 day range enforced when the job is created).
 */
export function recordBackfillMonthResult(
  sql: ExecLike,
  job: BackfillJob,
  index: number,
  result: BackfillMonthResult,
  batchId: string | null,
): void {
  const results = job.results.map((existing, position) =>
    position === index ? result : existing,
  );
  sql.exec(
    `UPDATE gcw_backfill_jobs SET current_index = ?, batch_id = ?, results = ?
     WHERE id = ? AND book_id = ?`,
    index + 1,
    batchId,
    JSON.stringify(results),
    job.id,
    job.bookId,
  );
}

export function deleteBackfillJob(sql: ExecLike, id: string, bookId: string): void {
  sql.exec("DELETE FROM gcw_backfill_jobs WHERE id = ? AND book_id = ?", id, bookId);
}

export function deleteStaleBackfillJobs(
  sql: ExecLike,
  bookId: string,
  before: string,
): void {
  sql.exec(
    "DELETE FROM gcw_backfill_jobs WHERE book_id = ? AND created_at < ?",
    bookId,
    before,
  );
}
