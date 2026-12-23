// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  type BookStubLike,
  mintAccessTokenForExistingOwner,
  request,
  setUpVerifiedOwner,
} from "./mcp-oauth-helpers.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): BookStubLike;
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

interface ToolCallResult {
  readonly result: {
    readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
    readonly isError?: boolean;
  };
}

async function callToolRaw(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string }> {
  const response = await request(stub, "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as ToolCallResult;
  return {
    isError: Boolean(body.result.isError),
    text: body.result.content[0]?.text ?? "",
  };
}

async function callTool(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
  // biome-ignore lint/suspicious/noExplicitAny: each tool's result shape differs; callers narrow it.
): Promise<any> {
  const raw = await callToolRaw(stub, accessToken, name, args);
  expect(raw.isError, raw.text).toBe(false);
  return JSON.parse(raw.text);
}

function form(
  stub: BookStubLike,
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

describe("release parity round 10 (workerd)", () => {
  it("rolls back failed MCP writes and never consumes counters on rejected web forms", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-parity-round10"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round10@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    await callTool(stub, accessToken, "update_book_options", {
      company_name: "Original Co",
      counters: {
        invoice: { value: 40, format: "I-%03d" },
        bill: { value: 90, format: "B-%03d" },
        job: { value: 5, format: "J-%03d" },
      },
    });
    // `toolUpdateBookOptions` mutates company info before rejecting the bogus
    // counter kind. Atomic mcpWrite must leave the live cached document untouched.
    const failed = await callToolRaw(stub, accessToken, "update_book_options", {
      company_name: "Ghost Co",
      counters: { bogus: { value: 1 } },
    });
    expect(failed.isError).toBe(true);
    // Force a later save of the live document; the failed write must not ride along.
    await callTool(stub, accessToken, "create_account", {
      name: "Round 10 Checking",
      type: "BANK",
    });
    expect(await callTool(stub, accessToken, "get_book_options")).toMatchObject({
      company_name: "Original Co",
      counters: {
        invoice: { value: 40, format: "I-%03d" },
        bill: { value: 90, format: "B-%03d" },
        job: { value: 5, format: "J-%03d" },
      },
    });

    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Counter Client",
      tax_included: "NO",
    });
    const vendor = await callTool(stub, accessToken, "create_vendor", {
      name: "Counter Vendor",
      tax_included: "NO",
    });

    // Rejected invoice/bill/job forms must not burn their GnuCash counters.
    const badInvoice = await form(stub, "/app/invoices", cookie, {
      customer: customer.customer_id,
      invoice_number: "",
      date_opened: "2026-05-01",
      currency: "EU",
    });
    expect(badInvoice.status).toBe(200);
    expect(await badInvoice.text()).toContain("3-letter ISO 4217");
    const goodInvoice = await form(stub, "/app/invoices", cookie, {
      customer: customer.customer_id,
      invoice_number: "",
      date_opened: "2026-05-01",
    });
    expect(goodInvoice.status).toBe(302);
    const invoiceLocation = goodInvoice.headers.get("location") ?? "";
    expect(invoiceLocation).toMatch(/^\/app\/invoices\//);
    const invoiceHtml = await (
      await request(stub, invoiceLocation, { headers: { cookie } })
    ).text();
    expect(invoiceHtml).toContain("I-041");

    const badBill = await form(stub, "/app/bills", cookie, {
      vendor: vendor.vendor_id,
      bill_number: "",
      date_opened: "2026-05-01",
      currency: "EU",
    });
    expect(badBill.status).toBe(200);
    expect(await badBill.text()).toContain("3-letter ISO 4217");
    const goodBill = await form(stub, "/app/bills", cookie, {
      vendor: vendor.vendor_id,
      bill_number: "",
      date_opened: "2026-05-01",
    });
    expect(goodBill.status).toBe(302);
    const billHtml = await (
      await request(stub, goodBill.headers.get("location") ?? "", {
        headers: { cookie },
      })
    ).text();
    expect(billHtml).toContain("B-091");

    const badJob = await form(stub, "/app/jobs", cookie, {
      name: "Bad Rate Job",
      rate: "-1",
    });
    expect(badJob.status).toBe(200);
    expect(await badJob.text()).toContain("Job rate cannot be negative");
    const goodJob = await form(stub, "/app/jobs", cookie, {
      name: "Counter Job",
      rate: "25.00",
    });
    expect(goodJob.status).toBe(302);
    const jobs = await callTool(stub, accessToken, "list_jobs");
    expect(
      jobs.jobs.find((job: { name: string }) => job.name === "Counter Job"),
    ).toMatchObject({ job_number: "J-006" });
  }, 20_000);

  it("persists GnuCash Business preferences and applies them across web and MCP", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-release-parity-round10-prefs"),
    );
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round10-prefs@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const savedPrefs = await form(stub, "/app/settings/preferences", cookie, {
      business_prefs_present: "1",
      default_report_range: "this-year",
      default_report_view: "detailed",
      days_in_advance: "10",
    });
    expect(savedPrefs.status).toBe(200);
    expect(await savedPrefs.text()).toContain("Preferences saved");
    const prefsPage = await (
      await request(stub, "/app/settings/preferences", { headers: { cookie } })
    ).text();
    expect(prefsPage).toContain('name="days_in_advance"');
    expect(prefsPage).toMatch(/name="days_in_advance"[^>]*value="10"/);
    const duePage = await (
      await request(stub, "/app/due", { headers: { cookie } })
    ).text();
    expect(duePage).toMatch(/name="days_ahead"[^>]*value="10"/);
    expect(
      await callTool(stub, accessToken, "due_reminders", { as_of: "2026-01-01" }),
    ).toMatchObject({ days_ahead: 10 });

    const bank = await callTool(stub, accessToken, "create_account", {
      name: "Pref Bank",
      type: "BANK",
    });
    const sales = await callTool(stub, accessToken, "create_account", {
      name: "Pref Sales",
      type: "INCOME",
    });
    const ar = await callTool(stub, accessToken, "create_account", {
      name: "Pref A/R",
      type: "RECEIVABLE",
    });
    const taxAccount = await callTool(stub, accessToken, "create_account", {
      name: "Pref Tax",
      type: "LIABILITY",
    });
    const table = await callTool(stub, accessToken, "create_tax_table", {
      name: "Pref VAT 10%",
      entries: [{ account_id: taxAccount.account_id, type: "PERCENT", amount: "10" }],
    });
    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Pref Client",
    });
    const invoice = await callTool(stub, accessToken, "create_invoice", {
      customer_id: customer.customer_id,
      invoice_number: "PREF-INV",
      date_opened: "2026-05-01",
    });
    const line = await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: invoice.invoice_id,
      date: "2026-05-01",
      description: "Preferred line",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: sales.account_id,
      tax_table_id: table.tax_table_id,
      taxable: true,
    });
    expect(line.tax_included).toBe(false);
    await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: invoice.invoice_id,
      date: "2026-05-01",
      description: "Second line",
      quantity: "1",
      unit_price: "50.00",
      income_account_id: sales.account_id,
      tax_table_id: table.tax_table_id,
      taxable: true,
    });
    const posted = await callTool(stub, accessToken, "post_invoice", {
      invoice_id: invoice.invoice_id,
      receivable_account_id: ar.account_id,
      posted_date: "2026-05-02",
    });
    const postedTransaction = await callTool(stub, accessToken, "get_transaction", {
      transaction_id: posted.transaction_id,
    });
    // accumulate_splits preference is off, so two sales lines remain separate.
    expect(postedTransaction.transaction.splits).toHaveLength(4);
    expect(bank.account_id).toBeTruthy();

    // Turning the preferences back on restores tax-included defaults and
    // accumulated posting splits.
    const enabledPrefs = await form(stub, "/app/settings/preferences", cookie, {
      business_prefs_present: "1",
      default_report_range: "this-year",
      default_report_view: "detailed",
      invoice_tax_included: "on",
      bill_tax_included: "on",
      accumulate_splits: "on",
      notify_when_due: "on",
      days_in_advance: "7",
    });
    expect(enabledPrefs.status).toBe(200);
    expect(await enabledPrefs.text()).toContain("Preferences saved");
    const secondInvoice = await callTool(stub, accessToken, "create_invoice", {
      customer_id: customer.customer_id,
      invoice_number: "PREF-INV-2",
      date_opened: "2026-05-03",
    });
    const secondLine = await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: secondInvoice.invoice_id,
      date: "2026-05-03",
      description: "Included line",
      quantity: "1",
      unit_price: "110.00",
      income_account_id: sales.account_id,
      tax_table_id: table.tax_table_id,
      taxable: true,
    });
    expect(secondLine).toMatchObject({
      tax_included: true,
      net_amount: "100.00",
      tax: "10.00",
      amount: "110.00",
    });
    await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: secondInvoice.invoice_id,
      date: "2026-05-03",
      description: "Included line 2",
      quantity: "1",
      unit_price: "55.00",
      income_account_id: sales.account_id,
      tax_table_id: table.tax_table_id,
      taxable: true,
    });
    const postedSecond = await callTool(stub, accessToken, "post_invoice", {
      invoice_id: secondInvoice.invoice_id,
      receivable_account_id: ar.account_id,
      posted_date: "2026-05-04",
    });
    const secondTransaction = await callTool(stub, accessToken, "get_transaction", {
      transaction_id: postedSecond.transaction_id,
    });
    expect(secondTransaction.transaction.splits).toHaveLength(3);
  }, 20_000);

  it("updates saved report configurations in place and supports editing/renaming", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-release-parity-round10-saved-reports"),
    );
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round10-reports@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const created = await form(stub, "/app/reports/saved", cookie, {
      name: "Round 10 Report",
      report_type: "trial-balance",
      params: "as_of=2026-01-01",
    });
    expect(created.status).toBe(302);
    const updatedByName = await form(stub, "/app/reports/saved", cookie, {
      name: "Round 10 Report",
      report_type: "balance-sheet",
      params: "as_of=2026-02-01",
    });
    expect(updatedByName.status).toBe(302);
    let saved = await callTool(stub, accessToken, "list_saved_reports");
    expect(saved.saved_reports).toHaveLength(1);
    const reportId = saved.saved_reports[0].report_id;
    expect(saved.saved_reports[0]).toMatchObject({
      report_id: reportId,
      name: "Round 10 Report",
      report_type: "balance-sheet",
      params: "as_of=2026-02-01",
    });

    const editPage = await request(stub, `/app/reports/saved/${reportId}/edit`, {
      headers: { cookie },
    });
    expect(editPage.status).toBe(200);
    expect(await editPage.text()).toContain("Round 10 Report");
    const updatedWeb = await form(stub, `/app/reports/saved/${reportId}`, cookie, {
      name: "Round 10 Renamed",
      report_type: "income-statement",
      params: "from=2026-01-01&to=2026-12-31",
    });
    expect(updatedWeb.status).toBe(302);

    const updatedMcp = await callTool(stub, accessToken, "save_report", {
      name: "Round 10 Renamed",
      report_type: "cash-flow",
      params: "from=2026-01-01&to=2026-03-31",
    });
    expect(updatedMcp.report_id).toBe(reportId);
    const finalMcp = await callTool(stub, accessToken, "save_report", {
      report_id: reportId,
      name: "Round 10 Final",
      report_type: "balance-sheet",
      params: "",
    });
    expect(finalMcp.report_id).toBe(reportId);
    saved = await callTool(stub, accessToken, "list_saved_reports");
    expect(saved.saved_reports).toHaveLength(1);
    expect(saved.saved_reports[0]).toMatchObject({
      report_id: reportId,
      name: "Round 10 Final",
      report_type: "balance-sheet",
      params: "",
    });
  }, 20_000);
});
