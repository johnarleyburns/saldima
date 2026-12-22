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

async function setupTenant(
  stub: { fetch(request: Request): Promise<Response> },
  email: string,
): Promise<{ cookie: string }> {
  const setup = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "Terminology Owner",
    email,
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
  return { cookie };
}

// This repo's "no retraining" promise (docs/spec/INTERFACE.md section 2) means
// every screen must use real desktop GnuCash's own vocabulary, never a
// near-miss paraphrase -- the same motivation as the "Imports" equity account
// being renamed to "Imbalance" elsewhere. Each assertion here was verified
// against a real, locally installed GnuCash 5.5 (binary strings + the
// upstream .scm/.ui sources), not guessed:
//   - Tools menu's price tool is literally labelled "Price Database", not
//     "Price Editor" (gnucash/ui/gnc-plugin-basic-commands.ui, and the
//     string "_Price Database" is present verbatim in the installed
//     /usr/bin/gnucash binary).
//   - The Tools menu's all-transactions window is "General Journal", not
//     "General Ledger" (gnucash/ui/gnc-plugin-register.ui).
//   - GnuCash registers the exact same report under two names, "Income
//     Statement" and "Profit & Loss" (gnucash/report/reports/standard/
//     income-statement.scm) -- both are real, but our own page/menu already
//     calls it "Income Statement", so other copy mentioning the report must
//     say that first and treat "Profit & Loss" as the recognized synonym,
//     not the other way around.
//   - The main window's summary bar literally says "Profits:", not
//     "Profit:" (gnucash/gnome-utils/window-main-summarybar.c).
describe("terminology matches real desktop GnuCash, not a paraphrase", () => {
  it("labels the Accounts summary stat 'Profits', matching GnuCash's summary bar", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-terminology-profits"));
    const { cookie } = await setupTenant(stub, "terminology-profits@example.test");

    const accounts = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(accounts.status).toBe(200);
    const html = await accounts.text();
    expect(html).toContain('<div class="label">Net assets</div>');
    expect(html).toContain('<div class="label">Profits</div>');
    expect(html).not.toContain('<div class="label">Profit</div>');
  });

  it("calls the price tool 'Price Database', matching GnuCash's Tools menu, not 'Price Editor'", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-terminology-prices"));
    const { cookie } = await setupTenant(stub, "terminology-prices@example.test");

    const prices = await request(stub, "/app/prices", { headers: { cookie } });
    expect(prices.status).toBe(200);
    const html = await prices.text();
    expect(html).toContain("Tools &rarr; Price Database");
    expect(html).not.toContain("Price Editor");
  });

  it("names the Income Statement page primarily by that name, with Profit & Loss only as the recognized synonym", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-terminology-income-statement"),
    );
    const { cookie } = await setupTenant(
      stub,
      "terminology-income-statement@example.test",
    );

    const incomeStatement = await request(stub, "/app/reports/income-statement", {
      headers: { cookie },
    });
    expect(incomeStatement.status).toBe(200);
    const html = await incomeStatement.text();
    expect(html).toContain("<h1>Income Statement</h1>");
    expect(html).toContain("GnuCash's Income Statement (also called Profit");

    const help = await request(stub, "/app/help", { headers: { cookie } });
    expect(help.status).toBe(200);
    const helpHtml = await help.text();
    expect(helpHtml).toContain(
      "Trial Balance, Balance Sheet, Income Statement, Cash Flow Statement, Equity Statement, General Ledger, Account Report (Register report for any account), Average Balance, Sales Tax Summary (GST/VAT), Account Summary, Transaction Report, Reconciliation Report, Customer/Vendor/Employee/Job Owner Report, Customer Summary (profit by customer), Customer/Vendor/Employee/Job Document Summary, Future Scheduled Transactions Summary",
    );
    expect(helpHtml).not.toContain("profit and loss");
  });
});
