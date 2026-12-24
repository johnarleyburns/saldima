// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  countByLink,
  deletePendingForLink,
  type FetchedBankRow,
  listPending,
  pendingBankRow,
  resolve,
  restore,
  upsertFetched,
} from "../../../../apps/web/src/data-access/pending-bank.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

type Sql = Parameters<typeof upsertFetched>[0];

/** Runs `body` against a real Book object's own SQLite, table already migrated. */
function withSql(name: string, body: (sql: Sql) => void): Promise<void> {
  const stub = env.BOOK.get(env.BOOK.idFromName(name));
  return runInDurableObject(
    stub as unknown as Parameters<typeof runInDurableObject>[0],
    (_instance: unknown, state: unknown) =>
      body((state as { storage: { sql: Sql } }).storage.sql),
  );
}

const BOOK = "b".repeat(32);
const LINK = "1".repeat(32);
const OTHER_LINK = "2".repeat(32);
const NOW = "2026-01-10T12:00:00.000Z";

function fetched(simplefinId: string, date: string, amount = "-5.00"): FetchedBankRow {
  return { simplefinId, date, amount, payee: `Payee ${simplefinId}`, memo: "" };
}

function add(
  sql: Sql,
  rows: readonly FetchedBankRow[],
  linkId = LINK,
  alreadyInBook?: ReadonlyMap<string, string>,
): number {
  let next = Number(
    (
      sql.exec("SELECT COUNT(*) AS n FROM gcw_pending_bank_rows").toArray()[0] as {
        n: number;
      }
    ).n,
  );
  return upsertFetched(sql, {
    bookId: BOOK,
    linkId,
    rows,
    ...(alreadyInBook ? { alreadyInBook } : {}),
    newId: () => `${linkId[0]}${String(next++).padStart(31, "0")}`,
    now: NOW,
  });
}

describe("the pending bank queue table", () => {
  it("adds each bank transaction once per link", () =>
    withSql("tenant-pending-table-once", (sql) => {
      expect(add(sql, [fetched("a", "2026-01-02"), fetched("b", "2026-01-03")])).toBe(
        2,
      );
      expect(add(sql, [fetched("a", "2026-01-02"), fetched("b", "2026-01-03")])).toBe(
        0,
      );
      // Another bank may use the same id for something else entirely.
      expect(add(sql, [fetched("a", "2026-01-04")], OTHER_LINK)).toBe(1);
      expect(listPending(sql, { bookId: BOOK }).map((row) => row.date)).toEqual([
        "2026-01-04",
        "2026-01-03",
        "2026-01-02",
      ]);
      expect([...countByLink(sql, BOOK)]).toEqual(
        expect.arrayContaining([
          [LINK, 2],
          [OTHER_LINK, 1],
        ]),
      );
    }));

  it("never reopens a skipped, imported or matched row", () =>
    withSql("tenant-pending-table-settled", (sql) => {
      const rows = [
        fetched("skip", "2026-01-01"),
        fetched("import", "2026-01-02"),
        fetched("match", "2026-01-03"),
      ];
      add(sql, rows);
      const [match, imported, skip] = listPending(sql, { bookId: BOOK });
      const settle = (
        id: string | undefined,
        status: "skipped" | "imported" | "matched",
      ) =>
        resolve(sql, {
          bookId: BOOK,
          id: id ?? "",
          status,
          transactionGuid: status === "skipped" ? null : "f".repeat(32),
          now: NOW,
        });
      expect(settle(skip?.id, "skipped")).toBe(true);
      expect(settle(imported?.id, "imported")).toBe(true);
      expect(settle(match?.id, "matched")).toBe(true);
      // Settling twice changes nothing.
      expect(settle(imported?.id, "skipped")).toBe(false);

      expect(add(sql, rows)).toBe(0);
      expect(listPending(sql, { bookId: BOOK })).toEqual([]);
      expect(pendingBankRow(sql, BOOK, imported?.id ?? "")).toMatchObject({
        status: "imported",
        transactionGuid: "f".repeat(32),
        resolvedAt: NOW,
      });

      // Only a skipped row can come back.
      expect(restore(sql, BOOK, imported?.id ?? "")).toBe(false);
      expect(restore(sql, BOOK, skip?.id ?? "")).toBe(true);
      expect(listPending(sql, { bookId: BOOK })).toMatchObject([
        { simplefinId: "skip", status: "pending", resolvedAt: null },
      ]);
    }));

  it("stores a transaction already in the book as matched, never offered", () =>
    withSql("tenant-pending-table-in-book", (sql) => {
      const guid = "e".repeat(32);
      add(
        sql,
        [fetched("known", "2026-01-01"), fetched("new", "2026-01-01")],
        LINK,
        new Map([["known", guid]]),
      );
      expect(listPending(sql, { bookId: BOOK }).map((row) => row.simplefinId)).toEqual([
        "new",
      ]);
      expect(listPending(sql, { bookId: BOOK, status: "matched" })).toMatchObject([
        { simplefinId: "known", transactionGuid: guid, resolvedAt: NOW },
      ]);
    }));

  it("pages without gaps or repeats when many rows share a date", () =>
    withSql("tenant-pending-table-pages", (sql) => {
      add(
        sql,
        Array.from({ length: 7 }, (_, index) =>
          fetched(`t${index}`, index < 5 ? "2026-01-05" : "2026-01-04"),
        ),
      );
      const seen: string[] = [];
      let after: { date: string; id: string } | undefined;
      for (;;) {
        const page = listPending(sql, {
          bookId: BOOK,
          limit: 3,
          ...(after ? { after } : {}),
        });
        seen.push(...page.map((row) => row.simplefinId));
        const last = page.at(-1);
        if (!last || page.length < 3) break;
        after = { date: last.date, id: last.id };
      }
      expect([...seen].sort()).toEqual(["t0", "t1", "t2", "t3", "t4", "t5", "t6"]);
    }));

  it("empties one link's queue and leaves the others alone", () =>
    withSql("tenant-pending-table-unlink", (sql) => {
      add(sql, [fetched("a", "2026-01-02")]);
      add(sql, [fetched("a", "2026-01-02")], OTHER_LINK);
      deletePendingForLink(sql, BOOK, LINK);
      expect([...countByLink(sql, BOOK)]).toEqual([[OTHER_LINK, 1]]);
    }));
});
