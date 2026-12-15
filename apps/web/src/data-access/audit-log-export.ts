// SPDX-License-Identifier: AGPL-3.0-only

/**
 * CSV serialization for the `/app/audit` page's download, kept in its own
 * file rather than added to `audit-log.ts` itself: that module's own doc
 * comment (and `audit-log.test.ts`'s repo-wide static check) narrows its
 * scope to the write-only insert path plus the read-side query builder, and
 * this is pure formatting of whatever `auditLogEntries` already read -- no
 * SQL of its own, nothing to keep that guarantee's own file minimal for.
 */

import type { AuditLogRow } from "./audit-log.ts";

/**
 * The on-screen `/app/audit` page caps itself at the 200 most recent
 * matching rows (a deliberate, documented UI choice -- see `auditPage` in
 * `book.ts`). A CSV export has no such reason to truncate: this is simply a
 * `LIMIT` large enough that no real book's audit trail will ever hit it
 * (if one somehow did, exporting it in `AUDIT_LOG_EXPORT_LIMIT`-row pages
 * is a problem for then, not a silent truncation now).
 */
export const AUDIT_LOG_EXPORT_LIMIT = 100_000;

function escapeCsvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

const CSV_HEADER = ["When", "Actor", "Actor Kind", "Action", "Description", "Ref Guid"];

/**
 * One row per matching `gcw_audit_log` entry, newest first (the same order
 * `auditLogEntries` already returns) -- a plain, complete export an owner
 * can hand to an auditor, with every column `/app/audit`'s own table shows
 * plus the raw `ref_guid` the HTML view doesn't surface.
 */
export function serializeAuditLogCsv(rows: readonly AuditLogRow[]): string {
  const lines = [CSV_HEADER.join(",")];
  for (const row of rows) {
    lines.push(
      [
        row.created_at,
        row.actor_label,
        row.actor_kind,
        row.action,
        row.description,
        row.ref_guid ?? "",
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}
