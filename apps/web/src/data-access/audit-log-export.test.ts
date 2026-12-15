// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { type AuditLogRow, buildAuditLogQuery } from "./audit-log.ts";
import { AUDIT_LOG_EXPORT_LIMIT, serializeAuditLogCsv } from "./audit-log-export.ts";

function fakeRow(overrides: Partial<AuditLogRow> = {}): AuditLogRow {
  return {
    id: "11111111111111111111111111111111",
    book_id: "book-1",
    created_at: "2026-12-05T00:00:00.000Z",
    actor_kind: "user",
    actor_user_id: "user-1",
    actor_client_id: null,
    actor_label: "owner@example.test",
    action: "create_account",
    description: "Created account Checking",
    ref_guid: "22222222222222222222222222222222",
    ...overrides,
  };
}

describe("serializeAuditLogCsv", () => {
  it("emits just the header for no matching rows", () => {
    expect(serializeAuditLogCsv([])).toBe(
      "When,Actor,Actor Kind,Action,Description,Ref Guid\n",
    );
  });

  it("writes one data row per entry, in the order given", () => {
    const rows = [
      fakeRow({ created_at: "2026-12-05T00:00:00.000Z", action: "create_account" }),
      fakeRow({ created_at: "2026-12-04T00:00:00.000Z", action: "void_transaction" }),
    ];
    const csv = serializeAuditLogCsv(rows);
    const lines = csv.trimEnd().split("\n");
    expect(lines).toHaveLength(3); // header + 2
    expect(lines[1]).toContain("create_account");
    expect(lines[2]).toContain("void_transaction");
  });

  it("quotes a description containing a comma", () => {
    const csv = serializeAuditLogCsv([
      fakeRow({ description: "Created account Checking, Savings" }),
    ]);
    expect(csv).toContain('"Created account Checking, Savings"');
  });

  it("writes an empty cell for a null ref_guid rather than the literal word null", () => {
    const csv = serializeAuditLogCsv([fakeRow({ ref_guid: null })]);
    const [, dataLine] = csv.trimEnd().split("\n");
    expect(dataLine?.endsWith(",")).toBe(true);
    expect(csv).not.toContain("null");
  });

  it("distinguishes an MCP actor's kind from a human session's, matching the HTML page's own chip", () => {
    const csv = serializeAuditLogCsv([
      fakeRow({ actor_kind: "mcp", actor_label: "Claude Desktop (MCP)" }),
    ]);
    const [, dataLine] = csv.trimEnd().split("\n");
    expect(dataLine).toContain("mcp");
    expect(dataLine).toContain("Claude Desktop (MCP)");
  });

  it("exports every matching row with no truncation, well past the 200-row on-screen cap", () => {
    const rows = Array.from({ length: 250 }, (_, index) =>
      fakeRow({ id: String(index).padStart(32, "0"), description: `Entry ${index}` }),
    );
    const csv = serializeAuditLogCsv(rows);
    const lines = csv.trimEnd().split("\n");
    expect(lines).toHaveLength(251); // header + 250, not capped at 201
    expect(csv).toContain("Entry 0");
    expect(csv).toContain("Entry 249");
  });
});

describe("AUDIT_LOG_EXPORT_LIMIT", () => {
  it("is far larger than the 200-row cap the HTML page itself uses", () => {
    expect(AUDIT_LOG_EXPORT_LIMIT).toBeGreaterThan(200);
  });

  it("combined with buildAuditLogQuery, honors every actor/action/text filter the HTML page supports while requesting the full export limit from offset 0 -- exactly the call book.ts's export route makes", () => {
    const { sql, bindings } = buildAuditLogQuery({
      bookId: "book-1",
      action: "void_transaction",
      actor: "alice",
      text: "rent",
      limit: AUDIT_LOG_EXPORT_LIMIT,
      offset: 0,
    });
    expect(sql).toContain("action = ?");
    expect(sql).toContain("actor_label LIKE ?");
    expect(sql).toContain("description LIKE ?");
    expect(bindings).toEqual([
      "book-1",
      "void_transaction",
      "%alice%",
      "%rent%",
      AUDIT_LOG_EXPORT_LIMIT,
      0,
    ]);
  });

  it("with no filters at all, still asks for the full export limit rather than the default 100", () => {
    const { bindings } = buildAuditLogQuery({
      bookId: "book-1",
      limit: AUDIT_LOG_EXPORT_LIMIT,
      offset: 0,
    });
    expect(bindings).toEqual(["book-1", AUDIT_LOG_EXPORT_LIMIT, 0]);
  });
});
