// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

const PASSWORD = "correct horse battery staple";
type Stub = { fetch(request: Request): Promise<Response> };

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing session cookie");
  return header.split(";")[0] ?? "";
}

function request(stub: Stub, path: string, init: RequestInit = {}): Promise<Response> {
  return stub.fetch(
    new Request(`https://alice.localhost${path}`, {
      redirect: "manual",
      ...init,
      headers: { Origin: "https://alice.localhost", ...(init.headers ?? {}) },
    }),
  );
}

function form(
  stub: Stub,
  path: string,
  cookie: string,
  values: Record<string, string>,
): Promise<Response> {
  return request(stub, path, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values),
  });
}

async function setup(tenant: string): Promise<{ stub: Stub; cookie: string }> {
  const stub = env.BOOK.get(env.BOOK.idFromName(tenant));
  const setupResponse = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "Large Book Owner",
    email: `${tenant}@example.test`,
    password: PASSWORD,
    template: "personal",
  });
  expect(setupResponse.status).toBe(302);
  const cookie = cookieFrom(setupResponse);
  const enrollment = await request(stub, "/app/security/totp", { headers: { cookie } });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await enrollment.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  await form(stub, "/app/security/totp", cookie, {
    code: await totpCode(secret, Date.now()),
  });
  return { stub, cookie };
}

async function gzipBytes(text: string): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzipText(body: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(
    body.pipeThrough(
      new DecompressionStream("gzip") as unknown as ReadableWritablePair<
        Uint8Array,
        Uint8Array
      >,
    ),
  ).text();
}

const ROOT = "a".repeat(32);
const BANK = "b".repeat(32);
const INCOME = "c".repeat(32);

function disposableLargeBookXml(transactionCount: number): string {
  const descriptionPadding =
    "Ledger's padding for the disposable large-book test. ".repeat(280);
  const transactions: string[] = [];
  for (let index = 0; index < transactionCount; index += 1) {
    const txGuid = index.toString(16).padStart(32, "0");
    const bankSplit = (index * 2 + 1).toString(16).padStart(32, "0");
    const incomeSplit = (index * 2 + 2).toString(16).padStart(32, "0");
    const month = 1 + (index % 12);
    const day = 1 + (Math.floor(index / 12) % 28);
    const date = `2024-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")} 00:00:00 +0000`;
    transactions.push(`<gnc:transaction version="2.0.0">
<trn:id type="guid">${txGuid}</trn:id>
<trn:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>EUR</cmdty:id></trn:currency>
<trn:date-posted><ts:date>${date}</ts:date></trn:date-posted>
<trn:date-entered><ts:date>${date}</ts:date></trn:date-entered>
<trn:description>Large-book entry ${index} ${descriptionPadding}</trn:description>
<trn:splits><trn:split>
<split:id type="guid">${bankSplit}</split:id>
<split:reconciled-state>n</split:reconciled-state>
<split:value>100/100</split:value>
<split:quantity>100/100</split:quantity>
<split:account type="guid">${BANK}</split:account>
</trn:split><trn:split>
<split:id type="guid">${incomeSplit}</split:id>
<split:reconciled-state>n</split:reconciled-state>
<split:value>-100/100</split:value>
<split:quantity>-100/100</split:quantity>
<split:account type="guid">${INCOME}</split:account>
</trn:split></trn:splits>
</gnc:transaction>\n`);
  }
  return `<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2
     xmlns:gnc="http://www.gnucash.org/XML/gnc"
     xmlns:act="http://www.gnucash.org/XML/act"
     xmlns:book="http://www.gnucash.org/XML/book"
     xmlns:cd="http://www.gnucash.org/XML/cd"
     xmlns:cmdty="http://www.gnucash.org/XML/cmdty"
     xmlns:slot="http://www.gnucash.org/XML/slot"
     xmlns:split="http://www.gnucash.org/XML/split"
     xmlns:trn="http://www.gnucash.org/XML/trn"
     xmlns:ts="http://www.gnucash.org/XML/ts">
<gnc:count-data cd:type="book">1</gnc:count-data>
<gnc:book version="2.0.0">
<book:id type="guid">${"d".repeat(32)}</book:id>
<!-- Deliberately wrong counts: SQLite mode recomputes them on export,
     which proves this upload did not fall back to the in-memory parser. -->
<gnc:count-data cd:type="commodity">0</gnc:count-data>
<gnc:count-data cd:type="account">0</gnc:count-data>
<gnc:count-data cd:type="transaction">0</gnc:count-data>
<gnc:commodity version="2.0.0">
  <cmdty:space>CURRENCY</cmdty:space>
  <cmdty:id>EUR</cmdty:id>
  <cmdty:get_quotes/>
  <cmdty:quote_source>currency</cmdty:quote_source>
  <cmdty:quote_tz/>
  <cmdty:fraction>100</cmdty:fraction>
</gnc:commodity>
<gnc:account version="2.0.0">
  <act:name>Root Account</act:name>
  <act:id type="guid">${ROOT}</act:id>
  <act:type>ROOT</act:type>
  <act:code></act:code>
  <act:description></act:description>
</gnc:account>
<gnc:account version="2.0.0">
  <act:name>Large Bank &amp; Co</act:name>
  <act:id type="guid">${BANK}</act:id>
  <act:type>BANK</act:type>
  <act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>EUR</cmdty:id></act:commodity>
  <act:commodity-scu>100</act:commodity-scu>
  <act:parent type="guid">${ROOT}</act:parent>
  <act:code>1000</act:code>
  <act:description>Disposable test bank account</act:description>
</gnc:account>
<gnc:account version="2.0.0">
  <act:name>Large Income</act:name>
  <act:id type="guid">${INCOME}</act:id>
  <act:type>INCOME</act:type>
  <act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>EUR</cmdty:id></act:commodity>
  <act:commodity-scu>100</act:commodity-scu>
  <act:parent type="guid">${ROOT}</act:parent>
  <act:code>4000</act:code>
  <act:description>Disposable test income account</act:description>
</gnc:account>
${transactions.join("")}</gnc:book>
</gnc-v2>
`;
}

describe("large-book SQLite storage in the Book Durable Object", () => {
  it("streams a >16 MiB XML book into DO SQLite, serves pages, writes, and exports XML", async () => {
    const { stub, cookie } = await setup("tenant-large-book-sqlite");
    const transactionCount = 1500;
    const xml = disposableLargeBookXml(transactionCount);
    expect(xml.length).toBeGreaterThan(16 * 1024 * 1024);
    const gzipped = await gzipBytes(xml);
    expect(gzipped.byteLength).toBeLessThan(2 * 1024 * 1024);

    const data = new FormData();
    data.set(
      "file",
      new File([gzipped], "disposable-large.gnucash", {
        type: "application/gzip",
      }),
    );
    const imported = await request(stub, "/app/import", {
      method: "POST",
      headers: { cookie },
      body: data,
    });
    expect(imported.status).toBe(302);
    expect(imported.headers.get("location")).toBe("/app/accounts");

    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accounts).toContain("Large Bank &amp; Co");
    expect(accounts).toContain("1500.00");

    // Account-filtered query via SQLite index: every transaction matched,
    // newest 200 materialized.
    const journal = await (
      await request(stub, `/app/journal?account=${BANK}`, { headers: { cookie } })
    ).text();
    expect(journal).toContain(
      `Showing the most recent 200 of ${transactionCount} transactions.`,
    );

    // Add one transaction through the web form (SQLite override of postTransaction).
    const posted = await form(stub, "/app/journal", cookie, {
      date: "2024-06-01",
      description: "Added after large-book import",
      notes: "Large book note",
      "split-account-0": BANK,
      "split-amount-0": "12.34",
      "split-account-1": INCOME,
      "split-amount-1": "-12.34",
    });
    expect(posted.status).toBe(302);
    expect(posted.headers.get("location")).toBe("/app/journal");

    const search = await (
      await request(
        stub,
        `/app/journal?q=${encodeURIComponent("Added after large-book import")}`,
        { headers: { cookie } },
      )
    ).text();
    expect(search).toContain("1 match for");
    expect(search).toContain("Added after large-book import");
    const notesSearch = await (
      await request(stub, `/app/journal?q=${encodeURIComponent("Large book note")}`, {
        headers: { cookie },
      })
    ).text();
    expect(notesSearch).toContain("1 match for");
    expect(notesSearch).toContain("Added after large-book import");

    // Date-range filtering exercises the indexed date_posted bounds rather
    // than a substr(...) full scan.
    const dateRange = await (
      await request(stub, "/app/journal?from=2024-06-01&to=2024-06-01", {
        headers: { cookie },
      })
    ).text();
    expect(dateRange).toContain("Added after large-book import");
    expect(dateRange).not.toContain("Large-book entry 0 ");

    const accountsAfter = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accountsAfter).toContain("1512.34");

    const createdGuid = /href="\/app\/journal\/([0-9a-f]{32})"/.exec(search)?.[1];
    if (!createdGuid) throw new Error("missing created transaction link");
    const detailPosted = await (
      await request(stub, `/app/journal/${createdGuid}`, { headers: { cookie } })
    ).text();
    expect(detailPosted).toContain("Large book note");
    const voided = await form(stub, `/app/journal/${createdGuid}/void`, cookie, {
      reason: "Disposable void test",
    });
    expect(voided.status).toBe(302);
    const accountsVoided = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accountsVoided).toContain("1500.00");
    expect(accountsVoided).not.toContain("1512.34");

    const unvoided = await form(stub, `/app/journal/${createdGuid}/unvoid`, cookie, {});
    expect(unvoided.status).toBe(302);
    const accountsUnvoided = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accountsUnvoided).toContain("1512.34");

    const reversed = await form(stub, `/app/journal/${createdGuid}/reverse`, cookie, {
      date: "2024-06-02",
      description: "Reversal of added transaction",
    });
    expect(reversed.status).toBe(302);
    const accountsReversed = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accountsReversed).toContain("1500.00");

    // The database itself holds none of it in the clear, amounts included.
    await runInDurableObject(
      stub as unknown as Parameters<typeof runInDurableObject>[0],
      (_instance: unknown, state: unknown) => {
        const { sql } = (
          state as {
            storage: {
              sql: { exec(query: string): Iterable<Record<string, unknown>> };
            };
          }
        ).storage;
        const sealed: ReadonlyArray<readonly [string, readonly string[]]> = [
          ["gcw_lb_accounts", ["name", "code", "description"]],
          ["gcw_lb_transactions", ["description", "notes", "void_reason"]],
          ["gcw_lb_splits", ["value_num", "quantity_num"]],
          ["gcw_lb_daily_balances", ["value_num"]],
        ];
        for (const [table, columns] of sealed) {
          let rows = 0;
          for (const row of sql.exec(`SELECT ${columns.join(", ")} FROM ${table}`)) {
            rows += 1;
            for (const column of columns) {
              const value = row[column];
              if (value === null || value === "" || value === "=") continue;
              if (!String(value).startsWith("\u0001")) {
                throw new Error(
                  `${table}.${column} is readable: ${String(value).slice(0, 40)}`,
                );
              }
            }
          }
          expect(rows, table).toBeGreaterThan(0);
        }
      },
    );

    // Search by account name and by nothing at all still works on sealed rows.
    const byAccount = await (
      await request(stub, "/app/journal?q=large+bank", { headers: { cookie } })
    ).text();
    expect(byAccount).toContain(`${transactionCount + 2} matches for`);

    const exportedResponse = await request(stub, "/app/export/xml", {
      headers: { cookie },
    });
    expect(exportedResponse.status).toBe(200);
    if (!exportedResponse.body) throw new Error("missing export body");
    const exported = await gunzipText(exportedResponse.body);
    expect(exported).toContain("Large Bank &amp; Co");
    expect(exported).toContain(
      `<gnc:count-data cd:type="transaction">${transactionCount + 2}</gnc:count-data>`,
    );
    expect(exported).toContain("Added after large-book import");
    expect(exported).toContain("Large book note");
    expect(exported).toContain("Reversal of added transaction");
    expect(exported).toContain("<slot:key>reversed-by</slot:key>");
    expect(exported.match(/<gnc:transaction /g)?.length).toBe(transactionCount + 2);

    // Version history restore streams the old gzip upload back into DO
    // SQLite, rather than parsing a 100+ MB document in memory.
    const versionsPage = await (
      await request(stub, "/app/settings/versions", { headers: { cookie } })
    ).text();
    const restoreMatches = [
      ...versionsPage.matchAll(/action="(\/app\/settings\/versions\/[^"]+\/restore)"/g),
    ];
    // setup saves two seed versions (empty snapshot + template accounts);
    // the next-oldest hash is the import, followed by its four mutations.
    const restorePath = restoreMatches.at(-3)?.[1];
    if (!restorePath) throw new Error("missing restore action");
    const restored = await request(stub, restorePath, {
      method: "POST",
      headers: { cookie },
    });
    expect(restored.status).toBe(302);
    const accountsRestored = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accountsRestored).toContain("1500.00");
    const journalRestored = await (
      await request(stub, `/app/journal?account=${BANK}`, { headers: { cookie } })
    ).text();
    expect(journalRestored).toContain(
      `Showing the most recent 200 of ${transactionCount} transactions.`,
    );

    // Editing and deleting a transaction exercise the SQLite facade's
    // in-place update/delete overrides (daily balances + split ords).
    const fresh = await form(stub, "/app/journal", cookie, {
      date: "2024-06-03",
      description: "Edit me",
      "split-account-0": BANK,
      "split-amount-0": "7.77",
      "split-account-1": INCOME,
      "split-amount-1": "-7.77",
    });
    expect(fresh.status).toBe(302);
    const freshSearch = await (
      await request(stub, `/app/journal?q=${encodeURIComponent("Edit me")}`, {
        headers: { cookie },
      })
    ).text();
    const freshGuid = /href="\/app\/journal\/([0-9a-f]{32})">Edit me</.exec(
      freshSearch,
    )?.[1];
    if (!freshGuid) throw new Error("missing fresh transaction link");
    const editPage = await request(stub, `/app/journal/${freshGuid}/edit`, {
      headers: { cookie },
    });
    expect(editPage.status).toBe(200);
    expect(await editPage.text()).toContain("Edit transaction");
    const edited = await form(stub, `/app/journal/${freshGuid}`, cookie, {
      date: "2024-06-04",
      description: "Edited transaction",
      num: "E1",
      notes: "Edited large note",
      "split-account-0": BANK,
      "split-amount-0": "9.99",
      "split-account-1": INCOME,
      "split-amount-1": "-9.99",
    });
    expect(edited.status).toBe(302);
    const accountsEdited = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accountsEdited).toContain("1509.99");
    const detailEdited = await (
      await request(stub, `/app/journal/${freshGuid}`, {
        headers: { cookie },
      })
    ).text();
    expect(detailEdited).toContain("Edited transaction");
    expect(detailEdited).toContain("Edited large note");
    const confirmDelete = await request(
      stub,
      `/app/journal/${freshGuid}/delete/confirm`,
      { headers: { cookie } },
    );
    expect(confirmDelete.status).toBe(200);
    expect(await confirmDelete.text()).toContain("Delete transaction permanently");
    const deleted = await form(stub, `/app/journal/${freshGuid}/delete`, cookie, {});
    expect(deleted.status).toBe(302);
    const accountsDeleted = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accountsDeleted).toContain("1500.00");
    expect(accountsDeleted).not.toContain("1509.99");

    // SQLite export is intentionally unavailable for DO-SQLite large books.
    const sqliteExport = await request(stub, "/app/export/sqlite.gnucash", {
      headers: { cookie },
    });
    expect(sqliteExport.status).toBe(409);
    expect(await sqliteExport.text()).toContain("Use Download .gnucash file (XML)");
  }, 120_000);
});
