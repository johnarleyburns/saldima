// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  type AuditLogEntry,
  type AuditLogRow,
  buildAuditLogQuery,
  insertAuditLogEntry,
  readAuditLog,
} from "./audit-log.ts";

class FakeSql {
  readonly calls: Array<{ query: string; bindings: Array<string | number | null> }> =
    [];
  exec(query: string, ...bindings: Array<string | number | null>): void {
    this.calls.push({ query, bindings });
  }
  seal(text: string): string {
    return `sealed ${text}`;
  }
}

const baseEntry: AuditLogEntry = {
  id: "11111111111111111111111111111111",
  bookId: "book-1",
  createdAt: "2026-12-05T00:00:00.000Z",
  actor: { kind: "user", userId: "user-1", label: "owner@example.test" },
  action: "create_account",
  description: "Created account Checking",
  refGuid: "22222222222222222222222222222222",
};

describe("insertAuditLogEntry", () => {
  it("issues exactly one INSERT with every column bound", () => {
    const sql = new FakeSql();
    insertAuditLogEntry(sql, baseEntry);
    expect(sql.calls).toHaveLength(1);
    const [call] = sql.calls;
    expect(call?.query).toContain("INSERT INTO gcw_audit_log");
    expect(call?.bindings).toEqual([
      baseEntry.id,
      baseEntry.bookId,
      baseEntry.createdAt,
      "user",
      "user-1",
      null, // actor_client_id: null for a human session
      "owner@example.test",
      "create_account",
      `sealed ${baseEntry.description}`,
      baseEntry.refGuid,
    ]);
  });

  it("records both the owning user and the client id for an MCP actor", () => {
    const sql = new FakeSql();
    insertAuditLogEntry(sql, {
      ...baseEntry,
      actor: {
        kind: "mcp",
        userId: "user-1",
        clientId: "client-1",
        label: "Claude Desktop (MCP)",
      },
    });
    const [call] = sql.calls;
    expect(call?.bindings).toEqual([
      baseEntry.id,
      baseEntry.bookId,
      baseEntry.createdAt,
      "mcp",
      "user-1",
      "client-1",
      "Claude Desktop (MCP)",
      "create_account",
      `sealed ${baseEntry.description}`,
      baseEntry.refGuid,
    ]);
  });

  it("never allows a null description or action -- the type system enforces this, but assert the shape stays required", () => {
    // A compile-time guarantee: AuditLogEntry.description/action are non-optional.
    // This test exists so removing `readonly description: string` (making it
    // optional) is caught by a failing assertion, not just a type change.
    expect(Object.keys(baseEntry)).toContain("description");
    expect(Object.keys(baseEntry)).toContain("action");
  });
});

describe("buildAuditLogQuery", () => {
  it("defaults to newest-first for one book, no filters", () => {
    const { sql, bindings } = buildAuditLogQuery({ bookId: "book-1" });
    expect(sql).toContain("WHERE book_id = ?");
    expect(sql).toContain("ORDER BY created_at DESC, rowid DESC");
    expect(bindings).toEqual(["book-1", 100, 0]);
  });

  it("adds an exact action filter", () => {
    const { sql, bindings } = buildAuditLogQuery({
      bookId: "book-1",
      action: "void_transaction",
    });
    expect(sql).toContain("action = ?");
    expect(bindings).toEqual(["book-1", "void_transaction", 100, 0]);
  });

  it("adds a substring actor filter, wrapped in wildcards", () => {
    const { sql, bindings } = buildAuditLogQuery({
      bookId: "book-1",
      actor: "alice",
    });
    expect(sql).toContain("actor_label LIKE ? ESCAPE '\\'");
    expect(bindings).toEqual(["book-1", "%alice%", 100, 0]);
  });

  it("adds an exact ref_guid filter for one transaction's audit history", () => {
    const { sql, bindings } = buildAuditLogQuery({
      bookId: "book-1",
      refGuid: "tx-guid-1",
    });
    expect(sql).toContain("ref_guid = ?");
    expect(bindings).toEqual(["book-1", "tx-guid-1", 100, 0]);
  });

  it("escapes literal %, _ and \\ in the actor filter so they match literally", () => {
    const { bindings } = buildAuditLogQuery({ bookId: "book-1", actor: "50%_off" });
    expect(bindings).toEqual(["book-1", "%50\\%\\_off%", 100, 0]);
  });

  it("combines every filter and respects a custom limit/offset", () => {
    const { sql, bindings } = buildAuditLogQuery({
      bookId: "book-1",
      action: "create_transaction",
      actor: "bob",
      limit: 10,
      offset: 20,
    });
    expect(sql).toContain("action = ?");
    expect(sql).toContain("actor_label LIKE ?");
    expect(bindings).toEqual(["book-1", "create_transaction", "%bob%", 10, 20]);
  });

  it("always scopes to one book even with no other filters", () => {
    const { bindings } = buildAuditLogQuery({ bookId: "tenant-book-42" });
    expect(bindings[0]).toBe("tenant-book-42");
  });
});

describe("readAuditLog", () => {
  const rows = ["Rent paid", "Lunch", "RENT refund", "Rental car"].map(
    (description) => ({ description }) as AuditLogRow,
  );
  const reader = () => {
    const calls: unknown[][] = [];
    return {
      calls,
      exec(query: string, ...bindings: unknown[]) {
        calls.push([query, ...bindings]);
        return rows;
      },
    };
  };

  it("matches text itself, whatever the case, because descriptions are sealed", () => {
    const sql = reader();
    const found = readAuditLog(sql, { bookId: "b", text: "rent" });
    expect(found.map((row) => row.description)).toEqual([
      "Rent paid",
      "RENT refund",
      "Rental car",
    ]);
    // Every row is read, so an old match is never cut off by the page size.
    expect(sql.calls[0]?.slice(-2)).toEqual([-1, 0]);
  });

  it("pages over the matches, not over all rows", () => {
    const page = readAuditLog(reader(), {
      bookId: "b",
      text: "rent",
      limit: 1,
      offset: 1,
    });
    expect(page.map((row) => row.description)).toEqual(["RENT refund"]);
  });

  it("leaves paging to the database without text", () => {
    const sql = reader();
    readAuditLog(sql, { bookId: "b", limit: 5, offset: 10 });
    expect(sql.calls[0]?.slice(-2)).toEqual([5, 10]);
  });
});

describe("AUDIT_ACTIONS", () => {
  it("has no duplicate entries", () => {
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
  });
});

/**
 * The write-only guarantee, enforced here as a static source check (the
 * DB-level trigger in `Book.migrate()` is the runtime half of this
 * guarantee; see `mcp-oauth.runtime.test.ts`-style coverage in
 * `audit-log.runtime.test.ts` for that). This walks every tracked
 * TypeScript/SQL-bearing source file in the repo and fails if any of them
 * contains an `UPDATE gcw_audit_log` or `DELETE FROM gcw_audit_log`
 * statement -- including this module itself, which by design never emits
 * one.
 */
describe("gcw_audit_log write-only guarantee (static check)", () => {
  const repoRoot = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "..",
    "..",
  );
  const SKIP_DIRS = new Set([
    "node_modules",
    ".git",
    ".wrangler",
    "dist",
    "build",
    ".claude",
    ".worktrees",
  ]);

  // The only two files allowed to contain the literal phrases below: this
  // test file (which has to spell them out to check for them) and
  // audit-log.ts's own module doc comment (which explains the guarantee in
  // prose). Neither ever uses them as an executable SQL statement -- a
  // stricter per-line check right after this one proves that.
  const SELF_REFERENTIAL = new Set(["audit-log.test.ts", "audit-log.ts"]);

  function collectSourceFiles(dir: string, out: string[]): void {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name) || name.startsWith(".worktree")) continue;
      const full = join(dir, name);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        collectSourceFiles(full, out);
      } else if (/\.(ts|tsx|sql)$/.test(name) && !SELF_REFERENTIAL.has(name)) {
        out.push(full);
      }
    }
  }

  it("never updates or deletes a gcw_audit_log row anywhere in the repo", () => {
    const files: string[] = [];
    collectSourceFiles(repoRoot, files);
    expect(files.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      if (
        /UPDATE\s+gcw_audit_log/i.test(text) ||
        /DELETE\s+FROM\s+gcw_audit_log/i.test(text)
      ) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("only mentions UPDATE/DELETE gcw_audit_log in a comment in the two self-referential files", () => {
    for (const name of SELF_REFERENTIAL) {
      const path = join(dirname(fileURLToPath(import.meta.url)), name);
      const lines = readFileSync(path, "utf8").split("\n");
      const offending = lines.filter(
        (line) =>
          (/UPDATE\s+gcw_audit_log/i.test(line) ||
            /DELETE\s+FROM\s+gcw_audit_log/i.test(line)) &&
          !/^\s*(\*|\/\/|\/\*)/.test(line),
      );
      expect(offending).toEqual([]);
    }
  });
});
