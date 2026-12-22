// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { writeGnuCashXml } from "@saldima/gnucash";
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

const TENANT = "tenant-imports";
const PASSWORD = "correct horse battery staple";

const QIF = `!Type:Bank
D01/15/2024
T100.00
PClient payment
LSales
N1001
^
`;

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing cookie");
  return header.split(";")[0] ?? "";
}

async function request(
  stub: { fetch(request: Request): Promise<Response> },
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return stub.fetch(
    new Request(`https://alice.localhost${path}`, {
      redirect: "manual",
      ...init,
      headers: {
        Origin: "https://alice.localhost",
        ...(init.headers ?? {}),
      },
    }),
  );
}

function form(
  stub: { fetch(request: Request): Promise<Response> },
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

function upload(
  stub: { fetch(request: Request): Promise<Response> },
  cookie: string,
  target: string,
  name: string,
  body: string,
): Promise<Response> {
  const data = new FormData();
  data.set("target", target);
  data.set("file", new File([body], name, { type: "text/plain" }));
  return request(stub, "/app/import/transactions", {
    method: "POST",
    headers: { cookie },
    body: data,
  });
}

function accountGuid(html: string, name: string): string {
  const match = new RegExp(
    `data-account-guid="([0-9a-f]{32})" data-account-name="${name}"`,
  ).exec(html);
  if (!match?.[1]) throw new Error(`missing account ${name}`);
  return match[1];
}

function importId(response: Response): string {
  const location = response.headers.get("location") ?? "";
  const match = /\/app\/import\/transactions\/([0-9a-f]{32})$/.exec(location);
  if (!match?.[1]) throw new Error(`missing import id in ${location}`);
  return match[1];
}

function count(html: string, text: string): number {
  return html.split(text).length - 1;
}

async function gzipText(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([new TextEncoder().encode(text)])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

async function gunzip(response: Response): Promise<string> {
  const stream = response.body?.pipeThrough(new DecompressionStream("gzip"));
  if (!stream) throw new Error("missing export body");
  return new Response(stream).text();
}

async function setupTenant(stub: {
  fetch(request: Request): Promise<Response>;
}): Promise<{
  cookie: string;
  accounts: string;
  checking: string;
  sales: string;
  rent: string;
}> {
  const setup = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "Import Owner",
    email: "imports@example.test",
    password: PASSWORD,
    template: "small-business",
  });
  expect(setup.status).toBe(302);
  const cookie = cookieFrom(setup);
  const enrollment = await request(stub, "/app/security/totp", {
    headers: { cookie },
  });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await enrollment.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  await form(stub, "/app/security/totp", cookie, {
    code: await totpCode(secret, Date.now()),
  });
  const accounts = await request(stub, "/app/accounts", { headers: { cookie } });
  const html = await accounts.text();
  return {
    cookie,
    accounts: html,
    checking: accountGuid(html, "Business Checking"),
    sales: accountGuid(html, "Sales"),
    rent: accountGuid(html, "Rent"),
  };
}

describe("bank statement import", () => {
  it("maps, posts and skips duplicates without leaking across books", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName(TENANT));
    const { cookie, accounts, checking, sales, rent } = await setupTenant(stub);
    expect(accounts).toContain(">Business Checking<");

    // Upload QIF and land on the mapping screen.
    const firstUpload = await upload(stub, cookie, checking, "bank.qif", QIF);
    expect(firstUpload.status).toBe(302);
    const firstId = importId(firstUpload);
    const mapping = await request(stub, `/app/import/transactions/${firstId}`, {
      headers: { cookie },
    });
    expect(mapping.status).toBe(200);
    const mappingHtml = await mapping.text();
    expect(mappingHtml).toContain("Client payment");
    expect(mappingHtml).toContain("Sales");
    expect(mappingHtml).toContain("Imbalance");
    expect(mappingHtml).not.toContain("Possible duplicate");
    // Every per-category <select> must sit inside the commit <form>, or a
    // real browser never submits it and every row silently falls back to
    // the default account (see e2e/bank-import-mapping.spec.ts).
    const commitForm = mappingHtml.match(
      new RegExp(
        `<form method="post" action="/app/import/transactions/${firstId}"[^>]*>([\\s\\S]*?)</form>`,
      ),
    );
    expect(commitForm).not.toBeNull();
    expect(commitForm?.[1]).toContain('name="category_0"');
    expect(commitForm?.[1]).toContain('name="default_account"');

    // Commit: one 100.00 deposit mapped to Sales.
    const committed = await form(stub, `/app/import/transactions/${firstId}`, cookie, {
      default_account: sales,
      category_0: sales,
    });
    expect(committed.status).toBe(302);
    expect(committed.headers.get("location")).toBe("/app/journal");

    const journal = await request(stub, "/app/journal", { headers: { cookie } });
    const journalHtml = await journal.text();
    expect(count(journalHtml, "Client payment")).toBe(1);
    const reports = await request(stub, "/app/reports/trial-balance", {
      headers: { cookie },
    });
    expect(await reports.text()).toContain("100.00");

    // The same file is flagged and skipped by default.
    const secondUpload = await upload(stub, cookie, checking, "bank.qif", QIF);
    const secondId = importId(secondUpload);
    const duplicateMap = await request(stub, `/app/import/transactions/${secondId}`, {
      headers: { cookie },
    });
    const duplicateHtml = await duplicateMap.text();
    expect(duplicateHtml).toContain("Possible duplicate");
    expect(duplicateHtml).toContain("1 possible duplicate");

    const skipped = await form(stub, `/app/import/transactions/${secondId}`, cookie, {
      default_account: sales,
      category_0: sales,
    });
    expect(skipped.status).toBe(200);
    expect(await skipped.text()).toContain("Every row looks like a duplicate");
    expect(
      count(
        await (await request(stub, "/app/journal", { headers: { cookie } })).text(),
        "Client payment",
      ),
    ).toBe(1);

    const included = await form(stub, `/app/import/transactions/${secondId}`, cookie, {
      default_account: sales,
      category_0: sales,
      include_duplicates: "on",
    });
    expect(included.status).toBe(302);
    expect(
      count(
        await (await request(stub, "/app/journal", { headers: { cookie } })).text(),
        "Client payment",
      ),
    ).toBe(2);

    // CSV goes through the same mapping and posts to an expense category.
    const csv = `Date,Description,Amount,Category
2024-02-01,Coffee,-4.50,Meals
`;
    const csvUpload = await upload(stub, cookie, checking, "bank.csv", csv);
    expect(csvUpload.status).toBe(302);
    const csvId = importId(csvUpload);
    const csvMap = await request(stub, `/app/import/transactions/${csvId}`, {
      headers: { cookie },
    });
    const csvMapHtml = await csvMap.text();
    expect(csvMapHtml).toContain("Meals");
    const csvCommitted = await form(stub, `/app/import/transactions/${csvId}`, cookie, {
      default_account: rent,
      category_0: rent,
    });
    expect(csvCommitted.status).toBe(302);
    const afterCsv = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(afterCsv).toContain("Coffee");
    expect(
      await (
        await request(stub, "/app/reports/trial-balance", { headers: { cookie } })
      ).text(),
    ).toContain("95.50");

    // A second company imports independently.
    const created = await form(stub, "/app/books", cookie, {
      name: "Other Co",
      template: "small-business",
      currency: "USD",
    });
    expect(created.status).toBe(302);
    const otherCookie = `${cookie}; ${cookieFrom(created)}`;
    const otherAccounts = await request(stub, "/app/accounts", {
      headers: { cookie: otherCookie },
    });
    const otherHtml = await otherAccounts.text();
    const otherChecking = accountGuid(otherHtml, "Business Checking");
    const otherSales = accountGuid(otherHtml, "Sales");
    const otherUpload = await upload(
      stub,
      otherCookie,
      otherChecking,
      "other.qif",
      QIF.replace("Client payment", "Other only"),
    );
    const otherId = importId(otherUpload);
    const otherCommitted = await form(
      stub,
      `/app/import/transactions/${otherId}`,
      otherCookie,
      { default_account: otherSales, category_0: otherSales },
    );
    expect(otherCommitted.status).toBe(302);

    const firstJournal = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(firstJournal).not.toContain("Other only");
    expect(count(firstJournal, "Client payment")).toBe(2);
    const otherJournal = await (
      await request(stub, "/app/journal", { headers: { cookie: otherCookie } })
    ).text();
    expect(otherJournal).toContain("Other only");

    // A .gnucash import with a structural ROOT keeps it out of the tree but
    // still exports it.
    const rootBook = await form(stub, "/app/books", cookie, {
      name: "Root Co",
      template: "personal",
      currency: "USD",
    });
    expect(rootBook.status).toBe(302);
    const rootCookie = `${cookie}; ${cookieFrom(rootBook)}`;
    const rootGuid = "1".repeat(32);
    const rootXml = writeGnuCashXml({
      bookGuid: "c".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [
        {
          guid: rootGuid,
          name: "Root Account",
          type: "ROOT",
          parentGuid: null,
          commodityCode: null,
          code: "",
          description: "",
        },
        {
          guid: "2".repeat(32),
          name: "Bank",
          type: "BANK",
          parentGuid: rootGuid,
          commodityCode: "USD",
          code: "",
          description: "",
        },
      ],
      transactions: [],
    });
    const rootUpload = new FormData();
    rootUpload.set(
      "file",
      new File([await gzipText(rootXml)], "root.gnucash", {
        type: "application/gzip",
      }),
    );
    const importedRoot = await request(stub, "/app/import", {
      method: "POST",
      headers: { cookie: rootCookie },
      body: rootUpload,
    });
    expect(importedRoot.status).toBe(302);
    const rootAccounts = await (
      await request(stub, "/app/accounts", { headers: { cookie: rootCookie } })
    ).text();
    expect(rootAccounts).toContain(">Bank<");
    expect(rootAccounts).not.toContain("Root Account");
    const protectedRoot = await form(
      stub,
      `/app/accounts/${rootGuid}/delete`,
      rootCookie,
      {},
    );
    expect(protectedRoot.status).toBe(404);
    const rootExport = await request(stub, "/app/export/xml", {
      headers: { cookie: rootCookie },
    });
    const exportedXml = await gunzip(rootExport);
    expect(exportedXml).toContain("Root Account");
    expect(exportedXml).toContain(">Bank<");

    // Cancel drops the staged batch.
    const cancelUpload = await upload(stub, cookie, checking, "bank.qif", QIF);
    const cancelId = importId(cancelUpload);
    const cancelled = await form(
      stub,
      `/app/import/transactions/${cancelId}/cancel`,
      cookie,
      {},
    );
    expect(cancelled.status).toBe(302);
    const gone = await request(stub, `/app/import/transactions/${cancelId}`, {
      headers: { cookie },
    });
    expect(gone.status).toBe(404);
  });
});

/** A CSV statement with `rows` one-line transactions. */
function csvStatement(rows: number): string {
  const lines = ["Date,Description,Amount"];
  for (let index = 0; index < rows; index++) {
    lines.push(
      `2026-01-${String((index % 28) + 1).padStart(2, "0")},Card purchase ${index},-1.00`,
    );
  }
  return `${lines.join("\n")}\n`;
}

describe("bank statement import size limits", () => {
  it("refuses a file over 1 MB, and a statement over 2,000 rows, with a clear message; takes 2,000", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-imports-size-limits"));
    const { cookie, checking } = await setupTenant(stub);

    const oversized = await upload(
      stub,
      cookie,
      checking,
      "big.csv",
      `Date,Description,Amount\n${"x".repeat(1024 * 1024)}`,
    );
    expect(oversized.status).toBe(200);
    const oversizedHtml = await oversized.text();
    expect(oversizedHtml).toContain("That file is larger than 1 MB");
    expect(oversizedHtml).toContain("import it in parts");

    const tooMany = await upload(
      stub,
      cookie,
      checking,
      "long.csv",
      csvStatement(2001),
    );
    expect(tooMany.status).toBe(200);
    expect(await tooMany.text()).toContain(
      "That file has 2,001 transactions; Saldima can import at most 2,000 at once.",
    );

    const atLimit = await upload(
      stub,
      cookie,
      checking,
      "year.csv",
      csvStatement(2000),
    );
    expect(atLimit.status).toBe(302);
    expect(atLimit.headers.get("location")).toMatch(
      /^\/app\/import\/transactions\/[0-9a-f]{32}$/,
    );
  });
});

describe('legacy "Imports" equity account is renamed to "Imbalance"', () => {
  it('renames a pre-existing real "Imports" account in place instead of creating a second one', async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-imports-legacy-rename"));
    const setup = await form(stub, "/app/setup", "", {
      token: "local-setup-token",
      name: "Legacy Imports Owner",
      email: "legacy-imports@example.test",
      password: PASSWORD,
      template: "personal",
    });
    expect(setup.status).toBe(302);
    const cookie = cookieFrom(setup);
    const enrollment = await request(stub, "/app/security/totp", {
      headers: { cookie },
    });
    const secret = /data-secret="([A-Z2-7]+)"/.exec(await enrollment.text())?.[1];
    if (!secret) throw new Error("missing TOTP secret");
    await form(stub, "/app/security/totp", cookie, {
      code: await totpCode(secret, Date.now()),
    });

    // Models a real book created by an earlier version of this app, before
    // this placeholder account was renamed from "Imports" to GnuCash
    // desktop's own "Imbalance" convention: a BANK account plus a real
    // "Imports" EQUITY account already holding the role, imported as a
    // real .gnucash file -- the same path a real owner's existing book
    // would take, not a freshly created book that never saw the old name.
    const rootGuid = "a".repeat(32);
    const bankGuid = "b".repeat(32);
    const legacyImportsGuid = "c".repeat(32);
    const legacyXml = writeGnuCashXml({
      bookGuid: "d".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [
        {
          guid: rootGuid,
          name: "Root Account",
          type: "ROOT",
          parentGuid: null,
          commodityCode: null,
          code: "",
          description: "",
        },
        {
          guid: bankGuid,
          name: "Checking",
          type: "BANK",
          parentGuid: rootGuid,
          commodityCode: "USD",
          code: "",
          description: "",
        },
        {
          guid: legacyImportsGuid,
          name: "Imports",
          type: "EQUITY",
          parentGuid: rootGuid,
          commodityCode: "USD",
          code: "",
          description: "",
        },
      ],
      transactions: [],
    });
    const legacyUpload = new FormData();
    legacyUpload.set(
      "file",
      new File([await gzipText(legacyXml)], "legacy.gnucash", {
        type: "application/gzip",
      }),
    );
    const imported = await request(stub, "/app/import", {
      method: "POST",
      headers: { cookie },
      body: legacyUpload,
    });
    expect(imported.status).toBe(302);

    const beforeHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(beforeHtml).toContain(">Imports<");
    expect(beforeHtml).not.toContain(">Imbalance<");
    expect(accountGuid(beforeHtml, "Imports")).toBe(legacyImportsGuid);
    const checking = accountGuid(beforeHtml, "Checking");

    // Staging a statement with one uncategorized row and landing on the
    // mapping screen is what actually triggers `ensureImportsAccount`.
    const uncategorizedQif = `!Type:Bank
D01/15/2024
T-50.00
PUncategorized widget
N1002
^
`;
    const staged = await upload(stub, cookie, checking, "legacy.qif", uncategorizedQif);
    expect(staged.status).toBe(302);
    const batchId = importId(staged);
    const mapping = await request(stub, `/app/import/transactions/${batchId}`, {
      headers: { cookie },
    });
    expect(mapping.status).toBe(200);
    const mappingHtml = await mapping.text();
    expect(mappingHtml).toContain("Imbalance");
    expect(mappingHtml).not.toContain("Imports");

    // Renamed in place -- same guid, now called "Imbalance" -- never
    // duplicated into a second account that would have started a second,
    // disconnected history.
    const afterHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(afterHtml).not.toContain(">Imports<");
    expect(afterHtml).toContain(">Imbalance<");
    expect(accountGuid(afterHtml, "Imbalance")).toBe(legacyImportsGuid);

    // Committing the uncategorized row posts to that same renamed account,
    // not a newly created one.
    const committed = await form(stub, `/app/import/transactions/${batchId}`, cookie, {
      default_account: legacyImportsGuid,
    });
    expect(committed.status).toBe(302);
    const journalHtml = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(journalHtml).toContain("Uncategorized widget");
    const finalAccountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(finalAccountsHtml).not.toContain("Imports");
    expect(accountGuid(finalAccountsHtml, "Imbalance")).toBe(legacyImportsGuid);
  });
});

describe("Import Map Editor management", () => {
  it("lists, edits, reloads and deletes saved statement maps within the active book", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-import-maps"));
    const { cookie, checking, sales, rent } = await setupTenant(stub);

    // Save a named map from the statement commit screen.
    const uploaded = await upload(stub, cookie, checking, "bank.qif", QIF);
    expect(uploaded.status).toBe(302);
    const batchId = importId(uploaded);
    const committed = await form(stub, `/app/import/transactions/${batchId}`, cookie, {
      default_account: sales,
      category_0: sales,
      save_map_name: "Household map",
    });
    expect(committed.status).toBe(302);

    // The Import Map Editor lists the saved map with an edit link.
    const mapsPage = await request(stub, "/app/import/maps", {
      headers: { cookie },
    });
    expect(mapsPage.status).toBe(200);
    const mapsHtml = await mapsPage.text();
    expect(mapsHtml).toContain("Household map");
    expect(mapsHtml).toContain("Sales");
    const mapId = /\/app\/import\/maps\/([0-9a-f]{32})\/edit/.exec(mapsHtml)?.[1];
    expect(mapId).toBeTruthy();

    // Edit the name, default account and category mapping.
    const editPage = await request(stub, `/app/import/maps/${mapId}/edit`, {
      headers: { cookie },
    });
    expect(editPage.status).toBe(200);
    const editHtml = await editPage.text();
    expect(editHtml).toContain('value="Household map"');
    expect(editHtml).toContain(`value="${sales}" selected`);

    const updated = await form(stub, `/app/import/maps/${mapId}`, cookie, {
      name: "Renamed map",
      default_account: rent,
      category_0: rent,
    });
    expect(updated.status).toBe(302);
    expect(updated.headers.get("location")).toBe("/app/import/maps");

    const afterEdit = await request(stub, "/app/import/maps", {
      headers: { cookie },
    });
    const afterEditHtml = await afterEdit.text();
    expect(afterEditHtml).toContain("Renamed map");
    expect(afterEditHtml).not.toContain("Household map");

    // Reloading the edited map on a later statement uses the new defaults.
    const laterUpload = await upload(
      stub,
      cookie,
      checking,
      "later.qif",
      QIF.replace("Client payment", "Later payment"),
    );
    const laterId = importId(laterUpload);
    const mapping = await request(
      stub,
      `/app/import/transactions/${laterId}?map=${mapId}`,
      { headers: { cookie } },
    );
    expect(mapping.status).toBe(200);
    const mappingHtml = await mapping.text();
    expect(mappingHtml).toContain("Renamed map");
    expect(mappingHtml).toContain(`value="${rent}" selected`);

    // Saving another statement under the same map name updates the existing
    // map in place instead of creating a duplicate row.
    const upsertUpload = await upload(
      stub,
      cookie,
      checking,
      "upsert.qif",
      QIF.replace("Client payment", "Upsert payment"),
    );
    const upsertCommit = await form(
      stub,
      `/app/import/transactions/${importId(upsertUpload)}`,
      cookie,
      {
        default_account: sales,
        category_0: sales,
        save_map_name: "Renamed map",
        include_duplicates: "on",
      },
    );
    expect(upsertCommit.status).toBe(302);
    const afterUpsert = await (
      await request(stub, "/app/import/maps", { headers: { cookie } })
    ).text();
    expect(afterUpsert.match(/<tr><td><a href="\/app\/import\/maps\//g)).toHaveLength(
      1,
    );

    // Categories can be removed and added from the editor.
    const categoryEdit = await form(stub, `/app/import/maps/${mapId}`, cookie, {
      name: "Renamed map",
      default_account: rent,
      remove_category_0: "on",
      new_category: "Utilities",
      new_category_account: rent,
    });
    expect(categoryEdit.status).toBe(302);
    const afterCategoryEdit = await (
      await request(stub, `/app/import/maps/${mapId}/edit`, {
        headers: { cookie },
      })
    ).text();
    expect(afterCategoryEdit).toContain("<td>Utilities</td>");
    expect(afterCategoryEdit).not.toContain("<td>Sales</td>");

    // Delete goes through a confirmation page in the UI.
    const deleteConfirm = await request(
      stub,
      `/app/import/maps/${mapId}/delete/confirm`,
      { headers: { cookie } },
    );
    expect(deleteConfirm.status).toBe(200);
    expect(await deleteConfirm.text()).toContain("Delete saved import map?");

    // Delete the map from the editor; it disappears and its edit page is 404.
    const deleted = await form(stub, `/app/import/maps/${mapId}/delete`, cookie, {});
    expect(deleted.status).toBe(302);
    expect(deleted.headers.get("location")).toBe("/app/import/maps");
    const afterDelete = await (
      await request(stub, "/app/import/maps", { headers: { cookie } })
    ).text();
    expect(afterDelete).not.toContain("Renamed map");
    const goneEdit = await request(stub, `/app/import/maps/${mapId}/edit`, {
      headers: { cookie },
    });
    expect(goneEdit.status).toBe(404);
  });
});

describe("MT940 statement import", () => {
  it("uploads, maps and posts an MT940 statement through the web flow", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-imports-mt940"));
    const { cookie, checking, sales } = await setupTenant(stub);
    const mt940 = `:20:STMT20260101
:25:DE89370400440532013000
:60F:C251231USD100,00
:61:260101D50,00NTRFREF1//BANK1
:86:Card purchase
:62F:C260101USD50,00
-`;
    const uploaded = await upload(stub, cookie, checking, "statement.sta", mt940);
    expect(uploaded.status).toBe(302);
    const batchId = importId(uploaded);
    const mapping = await request(stub, `/app/import/transactions/${batchId}`, {
      headers: { cookie },
    });
    expect(mapping.status).toBe(200);
    const mappingHtml = await mapping.text();
    expect(mappingHtml).toContain("MT940 statement");
    expect(mappingHtml).toContain("Card purchase");
    const committed = await form(stub, `/app/import/transactions/${batchId}`, cookie, {
      default_account: sales,
    });
    expect(committed.status).toBe(302);
    const journalHtml = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(journalHtml).toContain("Card purchase");
  });
});
