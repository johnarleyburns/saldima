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

const TENANT = "tenant-report-pages";
const PASSWORD = "correct horse battery staple";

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
    name: "Report Owner",
    email: "reports@example.test",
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

// End-to-end wiring for the three Reports improvements the owner asked for
// after testing the live pages: year-to-date defaulting on a date-range
// report, real accounting-standard formatting (indent, right-aligned
// amounts, a ruled-off grand total, parenthesized negatives), and the
// Summary/Detailed hierarchy toggle. The pure logic (`resolveDateRange`,
// `reportSectionRows`, `formatReportMoney`, ...) already has focused unit
// tests in `apps/web/src/book-reports.test.ts`; this test instead drives
// the real Book DO over HTTP to catch a wiring mistake those unit tests
// can't (a query param not actually read by the real route, the real
// template's account hierarchy not rolling up the way a hand-built fixture
// would, etc).
describe("income statement: year-to-date default and the Summary/Detailed toggle", () => {
  it("defaults to year-to-date, shows the real account hierarchy, and parenthesizes a net loss", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName(TENANT));
    const { cookie, checking, sales, rent } = await setupTenant(stub);

    const today = new Date().toISOString().slice(0, 10);
    const yearStart = `${today.slice(0, 4)}-01-01`;

    // A $100 cash sale and a $500 rent payment this year -- a net loss, so
    // "Net income" renders as a parenthesized negative.
    const saleTx = await form(stub, "/app/journal", cookie, {
      date: today,
      description: "Cash sale",
      "split-account-0": checking,
      "split-amount-0": "100.00",
      "split-account-1": sales,
      "split-amount-1": "-100.00",
    });
    expect(saleTx.status).toBe(302);
    const rentTx = await form(stub, "/app/journal", cookie, {
      date: today,
      description: "Office rent",
      "split-account-0": checking,
      "split-amount-0": "-500.00",
      "split-account-1": rent,
      "split-amount-1": "500.00",
    });
    expect(rentTx.status).toBe(302);

    // No from/to query params at all: the date inputs resolve to
    // year-to-date (January 1 of this year through today), not "all time".
    const detailed = await request(stub, "/app/reports/income-statement", {
      headers: { cookie },
    });
    expect(detailed.status).toBe(200);
    const detailedHtml = await detailed.text();
    expect(detailedHtml).toContain(
      `id="from" name="from" type="date" value="${yearStart}"`,
    );
    expect(detailedHtml).toContain(`id="to" name="to" type="date" value="${today}"`);

    // Detailed (today's existing default view): the real hierarchy shows
    // both the top-level "Income"/"Expenses" accounts and their active
    // leaves, indented -- but not an inactive sibling leaf ("Services" has
    // never been posted to).
    expect(detailedHtml).toContain(">Income<");
    expect(detailedHtml).toContain('<td class="indent-1">Sales</td>');
    expect(detailedHtml).toContain(">Expenses<");
    expect(detailedHtml).toContain('<td class="indent-1">Rent</td>');
    expect(detailedHtml).not.toContain(">Services<");
    expect(detailedHtml).not.toContain(">Payroll<");

    // GAAP convention: the net loss is parenthesized, never a bare minus
    // sign, and "Net income" is the statement's ruled-off grand total.
    expect(detailedHtml).toContain(
      '<tr class="total grand-total"><td>Net income</td><td class="amount">(400.00)</td></tr>',
    );
    // Dollar amounts are right-aligned in their own column.
    expect(detailedHtml).toContain('<th class="amount">Amount</th>');

    // Explicit "All time" (the preset link's own from=&to=) still means
    // every posting ever, not year-to-date.
    const allTime = await request(
      stub,
      "/app/reports/income-statement?from=&to=&view=detailed",
      { headers: { cookie } },
    );
    const allTimeHtml = await allTime.text();
    expect(allTimeHtml).toContain('id="from" name="from" type="date" value=""');
    expect(allTimeHtml).toContain('id="to" name="to" type="date" value=""');

    // Summary view: collapsed to just the top-level accounts and their
    // full rolled-up totals -- no child breakdown.
    const summary = await request(stub, "/app/reports/income-statement?view=summary", {
      headers: { cookie },
    });
    expect(summary.status).toBe(200);
    const summaryHtml = await summary.text();
    expect(summaryHtml).toContain(">Income<");
    expect(summaryHtml).not.toContain(">Sales<");
    expect(summaryHtml).toContain(">Expenses<");
    expect(summaryHtml).not.toContain(">Rent<");
    // The toggle itself is on the page, with "Summary" marked active.
    expect(summaryHtml).toMatch(/<a class="button secondary active"[^>]*>Summary<\/a>/);
  });
});
