// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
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

const TENANT = "tenant-exports";
const PASSWORD = "correct horse battery staple";
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing session cookie");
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

function accountGuid(html: string, name: string): string {
  const match = new RegExp(
    `data-account-guid="([0-9a-f]{32})" data-account-name="${name}"`,
  ).exec(html);
  if (!match?.[1]) throw new Error(`missing account ${name}`);
  return match[1];
}

async function setupTenant(stub: {
  fetch(request: Request): Promise<Response>;
}): Promise<{ cookie: string; checking: string; sales: string; rent: string }> {
  const setup = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "Export Owner",
    email: "exports@example.test",
    password: PASSWORD,
    template: "small-business",
  });
  expect(setup.status).toBe(302);
  const cookie = cookieFrom(setup);
  const enrollment = await request(stub, "/app/security/totp", { headers: { cookie } });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await enrollment.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  await form(stub, "/app/security/totp", cookie, {
    code: await totpCode(secret, Date.now()),
  });
  const accounts = await request(stub, "/app/accounts", { headers: { cookie } });
  const html = await accounts.text();
  return {
    cookie,
    checking: accountGuid(html, "Business Checking"),
    sales: accountGuid(html, "Sales"),
    rent: accountGuid(html, "Rent"),
  };
}

// Phase 1 of the general-ledger/audit export plan: these are new,
// additive-only downloads alongside the existing `/app/reports/transaction`
// and `/app/audit` pages (see `apps/web/src/book.ts`'s
// `generalLedgerCsv`/`generalLedgerXlsx`/`auditExportCsv`). The pure
// serializers already have focused unit tests in
// `packages/gnucash/src/general-ledger-export.test.ts` and
// `apps/web/src/data-access/audit-log-export.test.ts`; this test instead
// drives the real Book DO over HTTP, the same way
// `report-pages.runtime.test.ts` does for the other reports, to catch a
// wiring mistake those unit tests can't (the route never actually
// registered, the session/TOTP gate skipped, a real response header
// missing, or -- the one most specific to this PR -- the XLSX bytes the
// real route returns not actually being the same real `.xlsx` the library
// spike in `general-ledger-export.runtime.test.ts` proved the library
// writes).
describe("general ledger CSV/XLSX export", () => {
  it("requires a signed-in, TOTP-verified session, same as every other report route", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName(`${TENANT}-auth`));
    const csv = await request(stub, "/app/reports/transaction/csv");
    expect(csv.status).toBe(302);
    expect(csv.headers.get("location")).toBe("/app/login");
    const xlsx = await request(stub, "/app/reports/transaction/xlsx");
    expect(xlsx.status).toBe(302);
    expect(xlsx.headers.get("location")).toBe("/app/login");
  });

  it("CSV export lists every split across every account, as an attachment, with full account paths", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName(TENANT));
    const { cookie, checking, sales, rent } = await setupTenant(stub);

    const sale = await form(stub, "/app/journal", cookie, {
      date: "2026-06-01",
      description: "Cash sale",
      "split-account-0": checking,
      "split-amount-0": "100.00",
      "split-account-1": sales,
      "split-amount-1": "-100.00",
    });
    expect(sale.status).toBe(302);
    const rentPayment = await form(stub, "/app/journal", cookie, {
      date: "2026-06-02",
      description: "Office rent",
      "split-account-0": checking,
      "split-amount-0": "-500.00",
      "split-account-1": rent,
      "split-amount-1": "500.00",
    });
    expect(rentPayment.status).toBe(302);

    const response = await request(
      stub,
      "/app/reports/transaction/csv?from=2026-01-01&to=2026-12-31",
      { headers: { cookie } },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/csv");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="general-ledger.csv"',
    );
    const csv = await response.text();
    expect(csv.split("\n")[0]).toBe(
      "Date,Account,Description,Memo,Debit,Credit,Running Balance",
    );
    // Four splits total (two per transaction), each resolving to a full
    // account path under the small-business template's real hierarchy --
    // not a bare account name.
    expect(csv).toContain("Assets:Business Checking");
    expect(csv).toContain("Income:Sales,Cash sale,");
    expect(csv).toContain("Expenses:Rent,Office rent,");
    expect((csv.match(/\n/g) ?? []).length).toBe(5); // header + 4 splits + trailing newline
    expect(csv).not.toContain("(unknown account)");
  });

  it("XLSX export is a real ZIP-backed .xlsx attachment, not a stub", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName(`${TENANT}-xlsx`));
    const { cookie } = await setupTenant(stub);
    const response = await request(
      stub,
      "/app/reports/transaction/xlsx?from=2026-01-01&to=2026-12-31",
      { headers: { cookie } },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="general-ledger.xlsx"',
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(Array.from(bytes.slice(0, 4))).toEqual(ZIP_MAGIC);
    expect(bytes.byteLength).toBeGreaterThan(1024);
  });

  it("ignores an ?account= filter -- this download is always the whole-book general ledger, never a single-account register (that already has its own export at /app/accounts/:guid/export/csv)", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName(`${TENANT}-ignore-account`));
    const { cookie, checking, sales, rent } = await setupTenant(stub);
    await form(stub, "/app/journal", cookie, {
      date: "2026-06-01",
      description: "Cash sale",
      "split-account-0": checking,
      "split-amount-0": "100.00",
      "split-account-1": sales,
      "split-amount-1": "-100.00",
    });
    const withAccountParam = await request(
      stub,
      `/app/reports/transaction/csv?account=${rent}`,
      { headers: { cookie } },
    );
    const withoutAccountParam = await request(stub, "/app/reports/transaction/csv", {
      headers: { cookie },
    });
    expect(await withAccountParam.text()).toBe(await withoutAccountParam.text());
  });
});

describe("audit log CSV export", () => {
  it("requires a signed-in, TOTP-verified session, same as the /app/audit page itself", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName(`${TENANT}-audit-auth`));
    const response = await request(stub, "/app/audit/export/csv");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/app/login");
  });

  it("exports every matching mutating action as a CSV attachment, honoring the same action filter the HTML page's own form uses", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName(`${TENANT}-audit`));
    const { cookie, checking, sales } = await setupTenant(stub);
    // Two distinct mutating actions, each logging its own `action`: a new
    // account (`create_account`) and a posted transaction
    // (`create_transaction`) -- template-seeded accounts don't themselves
    // log individual `create_account` entries, so this is the one real,
    // directly-controlled way to get both action kinds into the trail.
    const newAccount = await form(stub, "/app/accounts", cookie, {
      name: "Petty Cash",
      type: "CASH",
    });
    expect(newAccount.status).toBe(302);
    const created = await form(stub, "/app/journal", cookie, {
      date: "2026-06-01",
      description: "Cash sale",
      "split-account-0": checking,
      "split-amount-0": "100.00",
      "split-account-1": sales,
      "split-amount-1": "-100.00",
    });
    expect(created.status).toBe(302);

    const unfiltered = await request(stub, "/app/audit/export/csv", {
      headers: { cookie },
    });
    expect(unfiltered.status).toBe(200);
    expect(unfiltered.headers.get("content-type")).toBe("text/csv");
    expect(unfiltered.headers.get("content-disposition")).toBe(
      'attachment; filename="audit-log.csv"',
    );
    const unfilteredCsv = await unfiltered.text();
    expect(unfilteredCsv.split("\n")[0]).toBe(
      "When,Actor,Actor Kind,Action,Description,Ref Guid",
    );
    expect(unfilteredCsv).toContain("create_transaction");
    expect(unfilteredCsv).toContain("create_account");
    // Both mutations above, not just the single most recent one a naive
    // "last action only" bug would produce.
    expect(unfilteredCsv.trimEnd().split("\n").length).toBeGreaterThan(2);

    const filtered = await request(
      stub,
      "/app/audit/export/csv?action=create_account",
      { headers: { cookie } },
    );
    const filteredCsv = await filtered.text();
    expect(filteredCsv).not.toContain("create_transaction");
    expect(filteredCsv).toContain("create_account");
  });

  it("the HTML audit page itself links to the CSV export, carrying the current filters", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName(`${TENANT}-audit-link`));
    const { cookie } = await setupTenant(stub);
    const page = await request(stub, "/app/audit?action=create_account", {
      headers: { cookie },
    });
    const html = await page.text();
    expect(html).toContain("/app/audit/export/csv?actor=&action=create_account&text=");
  });
});
