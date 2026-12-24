// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { FakeSimplefin } from "@saldima/testkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimAndLink, form, request, setupTenant } from "./bank-helpers.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

interface RawSql {
  exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] };
}
type Inside = (sql: RawSql, instance: object, state: unknown) => void;

function inside(stub: unknown, body: Inside): Promise<void> {
  return runInDurableObject(
    stub as Parameters<typeof runInDurableObject>[0],
    (instance: unknown, state: unknown) =>
      body(
        (state as { storage: { sql: RawSql } }).storage.sql,
        instance as object,
        state,
      ),
  );
}

/** Everything the database holds, exactly as stored, by table. */
function dump(sql: RawSql): Map<string, string> {
  const tables = sql
    .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'gcw_%'")
    .toArray() as Array<{ name: string }>;
  return new Map(
    tables.map(({ name }) => [
      name,
      JSON.stringify(sql.exec(`SELECT * FROM ${name}`).toArray()),
    ]),
  );
}

function tablesHolding(sql: RawSql, secret: string): string[] {
  return [...dump(sql)]
    .filter(([, rows]) => rows.includes(secret))
    .map(([name]) => name);
}

describe("what the live database holds", () => {
  let originalFetch: typeof fetch;
  let fake: FakeSimplefin;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fake = new FakeSimplefin();
    globalThis.fetch = fake.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("keeps no readable payee, amount, memo or bank account name", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-at-rest"));
    const { cookie, checking } = await setupTenant(stub, Date.now());
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Quagga Everyday Checking",
        balance: "500.00",
        transactions: [
          {
            id: "txn-1",
            posted: Math.floor(Date.now() / 1000) - 3600,
            amount: "-8417.39",
            description: "ZEBRA PLUMBING",
          },
        ],
      },
    ]);
    const synced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    const review = await request(stub, synced.headers.get("location") ?? "", {
      headers: { cookie },
    });
    // The owner still reads it.
    const page = await review.text();
    expect(page).toContain("ZEBRA PLUMBING");
    expect(page).toContain("8417.39");

    const expense = /value="([0-9a-f]{32})"[^>]*selected/.exec(page)?.[1] ?? "";
    const posted = await form(stub, "/app/journal", cookie, {
      date: "2026-01-05",
      description: "OKAPI CATERING",
      "split-account-0": checking,
      "split-amount-0": "-5531.27",
      "split-account-1": expense,
      "split-amount-1": "5531.27",
    });
    expect(posted.status).toBe(302);
    const history = async (query: string) =>
      (await request(stub, `/app/audit${query}`, { headers: { cookie } })).text();
    expect(await history("")).toContain("OKAPI CATERING");
    expect(await history("?text=okapi")).toContain("OKAPI CATERING");
    expect(await history("?text=nothing-like-this")).not.toContain("OKAPI CATERING");

    await inside(stub, (sql) => {
      for (const secret of [
        "ZEBRA PLUMBING",
        "8417.39",
        "OKAPI CATERING",
        "5531.27",
        "Quagga Everyday Checking",
      ]) {
        expect(tablesHolding(sql, secret), secret).toEqual([]);
      }
    });
  });

  it("seals rows an earlier version left readable, once, and still reads them", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-at-rest-old"));
    await setupTenant(stub, Date.now());
    await inside(stub, (sql, instance, state) => {
      sql.exec("DELETE FROM gcw_storage_steps");
      sql.exec(
        `INSERT INTO gcw_pending_bank_rows
         (id, book_id, link_id, simplefin_id, date, amount, payee, memo, status, first_seen_at)
         VALUES ('p1', 'main', 'l1', 's1', '2026-01-01', '-91.44', 'IBEX HARDWARE', '', 'pending', 'x')`,
      );
      sql.exec(
        `INSERT INTO gcw_import_batches (id, book_id, target_account_guid, source, payload, created_at)
         VALUES ('b1', 'main', 'a', 'csv', '["IBEX HARDWARE"]', 'x')`,
      );
      sql.exec(
        `INSERT INTO gcw_iif_imports (id, book_id, payload, created_at)
         VALUES ('i1', 'main', '["IBEX HARDWARE"]', 'x')`,
      );
      sql.exec(
        `INSERT INTO gcw_idempotency (book_id, tool, key, response, created_at)
         VALUES ('main', 't', 'k', '"IBEX HARDWARE"', 'x')`,
      );
      sql.exec(
        `INSERT INTO gcw_lb_splits (book_id, ord, guid, tx_guid, account_guid, memo, value_num, value_den, quantity_num, quantity_den)
         VALUES ('big', 0, 's', 't', 'a', 'IBEX HARDWARE', '-9144', '100', '-9144', '100')`,
      );
      sql.exec(
        `INSERT INTO gcw_lb_daily_balances (book_id, account_guid, day, value_num, value_den)
         VALUES ('big', 'a', '2026-01-01', '-9144', '100')`,
      );
      expect(tablesHolding(sql, "IBEX HARDWARE").length).toBe(5);

      // The next version wakes up on the same storage.
      const Book = instance.constructor as new (
        state: unknown,
        env: unknown,
      ) => {
        rows<T>(query: string): T[];
      };
      const book = new Book(state, env);
      expect(tablesHolding(sql, "IBEX HARDWARE")).toEqual([]);
      expect(tablesHolding(sql, "9144")).toEqual([]);
      expect(tablesHolding(sql, "-91.44")).toEqual([]);
      expect(
        book.rows("SELECT payee, amount, memo FROM gcw_pending_bank_rows"),
      ).toEqual([{ payee: "IBEX HARDWARE", amount: "-91.44", memo: "" }]);
      expect(
        book.rows("SELECT memo, value_num, quantity_num FROM gcw_lb_splits"),
      ).toEqual([{ memo: "IBEX HARDWARE", value_num: "-9144", quantity_num: "-9144" }]);
    });
  });
});
