// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The write-only mutation audit trail (`gcw_audit_log`): every real
 * mutating action any actor -- a human web session or an MCP-authenticated
 * client -- performs against a book. See `Book.logAudit` in `book.ts` for
 * the call site that actually writes a row, and `Book.auditLogEntries` for
 * the read side the `/app/audit` page (a later PR) renders.
 *
 * This module exports exactly one write function, `insertAuditLogEntry`,
 * and it only ever issues an `INSERT`. There is deliberately no
 * `updateAuditLogEntry`/`deleteAuditLogEntry` export, matching this
 * directory's existing rule (see `CLAUDE.md`: "No raw `DELETE FROM` outside
 * the data-access module") turned up to a hard guarantee for this one
 * table: `audit-log.test.ts` greps the whole repo for `UPDATE gcw_audit_log`
 * / `DELETE FROM gcw_audit_log` and fails if either ever appears, and
 * `Book.migrate()` additionally installs `BEFORE UPDATE`/`BEFORE DELETE`
 * triggers on the table itself that `RAISE(ABORT, ...)`, so the guarantee
 * holds even against a future caller that reaches the table directly
 * through `this.sql.exec(...)` instead of this module.
 */

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

interface SealLike extends ExecLike {
  seal(text: string): string;
}

/**
 * Every real mutating action in this app, by any actor, in one place --
 * the vocabulary a `gcw_audit_log` row's `action` column is drawn from.
 * The same action name is used for the web route and the MCP tool that
 * perform the same underlying mutation (e.g. the `/app/accounts/:guid/
 * reconcile` route and the `reconcile_split` MCP tool both log
 * `reconcile_update`), so the Audit page's action filter groups equivalent
 * mutations together regardless of which surface performed them. Extend
 * this list, never a bare string, when a new mutation needs auditing.
 */
export const AUDIT_ACTIONS = [
  "create_account",
  "update_account",
  "check_and_repair",
  "renumber_subaccounts",
  "cascade_account_properties",
  "create_opening_balance",
  "update_book_options",
  "update_preferences",
  "create_check_format",
  "update_check_format",
  "delete_check_format",
  "delete_account",
  "create_transaction",
  "update_transaction",
  "duplicate_transaction",
  "delete_transaction",
  "void_transaction",
  "unvoid_transaction",
  "reverse_transaction",
  "auto_post_scheduled_transaction",
  "reconcile_update",
  "create_customer",
  "update_customer",
  "delete_customer",
  "create_invoice",
  "update_invoice",
  "create_invoice_line",
  "update_invoice_line",
  "delete_invoice_line",
  "post_invoice",
  "unpost_invoice",
  "delete_invoice",
  "create_vendor",
  "update_vendor",
  "delete_vendor",
  "create_employee",
  "update_employee",
  "delete_employee",
  "create_job",
  "update_job",
  "delete_job",
  "create_billterm",
  "update_billterm",
  "delete_billterm",
  "create_taxtable",
  "update_taxtable",
  "delete_taxtable",
  "pay_invoice",
  "pay_bill",
  "update_budget_note",
  "set_default_budget",
  "create_security",
  "update_security",
  "delete_security",
  "create_saved_report",
  "update_saved_report",
  "delete_saved_report",
  "postpone_scheduled_instance",
  "create_lot",
  "update_lot",
  "delete_lot",
  "assign_split_lot",
  "record_interest_payment",
  "create_bill",
  "update_bill",
  "create_bill_line",
  "update_bill_line",
  "delete_bill_line",
  "post_bill",
  "unpost_bill",
  "delete_bill",
  "create_receipt",
  "attach_receipt",
  "connect_bank",
  "import_book",
  "create_import_batch",
  "commit_import",
  "cancel_import",
  "import_transaction",
  "import_accounts",
  "import_prices",
  "import_customers_vendors",
  "update_import_map",
  "delete_import_map",
  "create_iif_import",
  "commit_iif_import",
  "cancel_iif_import",
  "create_statement",
  "update_statement",
  "delete_statement",
  "complete_statement_reconciliation",
  "create_scheduled_transaction",
  "update_scheduled_transaction",
  "delete_scheduled_transaction",
  "approve_scheduled_instance",
  "skip_scheduled_instance",
  "create_budget",
  "update_budget",
  "delete_budget",
  "copy_budget",
  "estimate_budget",
  "update_budget_amount",
  "auto_clear_account",
  "create_price",
  "fetch_quotes",
  "update_price",
  "delete_price",
  "create_book",
  "close_book",
  "rename_book",
  "delete_book",
  "switch_book",
  "create_bank_link",
  "sync_bank_link",
  "backfill_bank_link",
  "delete_bank_link",
  "match_bank_transaction",
  "restore_version",
  "change_password",
  "add_passkey",
  "remove_passkey",
  "recover_passkey",
  "update_subscription",
  "request_account_deletion",
  "undo_account_deletion",
  "revoke_mcp_connection",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/**
 * Who did it. A human web session carries a `gcw_users.id`; an
 * MCP-authenticated request carries both the owning user (whoever approved
 * the OAuth grant) and the calling client's `gcw_oauth_clients.client_id`,
 * so the two are always distinguishable in a row (`actor_kind`) without
 * guessing from context.
 */
export type AuditActor =
  | { readonly kind: "user"; readonly userId: string; readonly label: string }
  | {
      readonly kind: "mcp";
      readonly userId: string;
      readonly clientId: string;
      readonly label: string;
    };

export interface AuditLogEntry {
  readonly id: string;
  readonly bookId: string;
  readonly createdAt: string;
  readonly actor: AuditActor;
  readonly action: AuditAction;
  readonly description: string;
  readonly refGuid: string | null;
}

export interface AuditLogRow {
  readonly id: string;
  readonly book_id: string;
  readonly created_at: string;
  readonly actor_kind: string;
  readonly actor_user_id: string;
  readonly actor_client_id: string | null;
  readonly actor_label: string;
  readonly action: string;
  readonly description: string;
  readonly ref_guid: string | null;
}

/**
 * Appends one row to the write-only audit trail. See the module doc comment
 * above for the write-only guarantee this function is one layer of.
 */
export function insertAuditLogEntry(sql: SealLike, entry: AuditLogEntry): void {
  sql.exec(
    `INSERT INTO gcw_audit_log
     (id, book_id, created_at, actor_kind, actor_user_id, actor_client_id, actor_label, action, description, ref_guid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entry.id,
    entry.bookId,
    entry.createdAt,
    entry.actor.kind,
    entry.actor.userId,
    entry.actor.kind === "mcp" ? entry.actor.clientId : null,
    entry.actor.label,
    entry.action,
    sql.seal(entry.description),
    entry.refGuid,
  );
}

/** Escapes a substring so it can be safely embedded in a `LIKE ? ESCAPE '\'` pattern. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export interface AuditLogQueryOptions {
  readonly bookId: string;
  /** Case-insensitive substring match against the actor's label. */
  readonly actor?: string;
  /** Exact match against `action`. */
  readonly action?: string;
  /** Exact match against `ref_guid` (e.g. one transaction's full history). */
  readonly refGuid?: string;
  readonly limit?: number;
  readonly offset?: number;
}

/**
 * Builds the `(sql, bindings)` for listing `gcw_audit_log` rows for one
 * book, newest first by default, with optional actor/action filters -- kept pure (no DB handle) so the filter logic is unit-testable
 * without workerd. A plain SQLite `LIKE`/`WHERE` is all this scale needs;
 * no search engine or FTS index.
 */
export function buildAuditLogQuery(options: AuditLogQueryOptions): {
  readonly sql: string;
  readonly bindings: ReadonlyArray<string | number>;
} {
  const clauses = ["book_id = ?"];
  const bindings: Array<string | number> = [options.bookId];
  if (options.action) {
    clauses.push("action = ?");
    bindings.push(options.action);
  }
  if (options.actor) {
    clauses.push("actor_label LIKE ? ESCAPE '\\'");
    bindings.push(`%${escapeLike(options.actor)}%`);
  }
  if (options.refGuid) {
    clauses.push("ref_guid = ?");
    bindings.push(options.refGuid);
  }
  const limit = options.limit ?? 100;
  const offset = options.offset ?? 0;
  const sql = `SELECT id, book_id, created_at, actor_kind, actor_user_id, actor_client_id, actor_label, action, description, ref_guid
     FROM gcw_audit_log
     WHERE ${clauses.join(" AND ")}
     ORDER BY created_at DESC, rowid DESC
     LIMIT ? OFFSET ?`;
  bindings.push(limit, offset);
  return { sql, bindings };
}

/** Entries that say nothing about the numbers in a book. */
const NOT_A_BOOK_CHANGE: readonly AuditAction[] = [
  "add_passkey",
  "change_password",
  "recover_passkey",
  "remove_passkey",
  "request_account_deletion",
  "revoke_mcp_connection",
  "switch_book",
  "sync_bank_link",
  "undo_account_deletion",
  "update_preferences",
  "update_subscription",
];

/** When anything in the book was last changed, by anyone. */
export function lastBookChange(sql: ReadLike, bookId: string): string | null {
  const [row] = sql.exec(
    `SELECT MAX(created_at) AS at FROM gcw_audit_log
     WHERE book_id = ? AND action NOT IN (${NOT_A_BOOK_CHANGE.map(() => "?").join(", ")})`,
    bookId,
    ...NOT_A_BOOK_CHANGE,
  ) as Iterable<{ at: string | null }>;
  return row?.at ?? null;
}

interface ReadLike {
  exec(query: string, ...bindings: Array<string | number | null>): Iterable<unknown>;
}

/**
 * One page of the trail. `text` is a case-insensitive substring of the
 * description, which is sealed in the database, so it is matched here.
 */
export function readAuditLog(
  sql: ReadLike,
  options: AuditLogQueryOptions & { readonly text?: string },
): AuditLogRow[] {
  const { text, limit = 100, offset = 0, ...filters } = options;
  const query = buildAuditLogQuery({
    ...filters,
    ...(text ? { limit: -1, offset: 0 } : { limit, offset }),
  });
  const rows = sql.exec(query.sql, ...query.bindings) as Iterable<AuditLogRow>;
  if (!text) return [...rows];
  const needle = text.toLowerCase();
  const found: AuditLogRow[] = [];
  let skipped = 0;
  for (const row of rows) {
    if (found.length >= limit) break;
    if (!row.description.toLowerCase().includes(needle)) continue;
    if (skipped < offset) skipped += 1;
    else found.push(row);
  }
  return found;
}
