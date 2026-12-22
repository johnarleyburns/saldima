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

async function callTool(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
  // biome-ignore lint/suspicious/noExplicitAny: each tool's result shape differs; callers narrow it.
): Promise<any> {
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
  expect(body.result.isError, JSON.stringify(body)).toBeUndefined();
  return JSON.parse(body.result.content[0]?.text ?? "null");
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

describe("release parity round 8 (workerd)", () => {
  it("serves business document links, line action/notes/payment, job rate and saved report types on web + MCP", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-parity-round8"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round8@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const income = await callTool(stub, accessToken, "create_account", {
      name: "Round 8 Sales",
      type: "INCOME",
    });
    const expense = await callTool(stub, accessToken, "create_account", {
      name: "Round 8 Supplies",
      type: "EXPENSE",
    });
    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Round 8 Client",
    });
    const vendor = await callTool(stub, accessToken, "create_vendor", {
      name: "Round 8 Vendor",
    });

    const job = await callTool(stub, accessToken, "create_job", {
      job_number: "R8-JOB-1",
      name: "Round 8 Website",
      owner_id: customer.customer_id,
      owner_type: "gncCustomer",
      rate: "125.50",
    });
    const updatedJob = await callTool(stub, accessToken, "update_job", {
      job_id: job.job_id,
      rate: "150.00",
    });
    expect(updatedJob.rate).toBe("150.00");
    const jobs = await callTool(stub, accessToken, "list_jobs");
    expect(jobs.jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          job_id: job.job_id,
          name: "Round 8 Website",
          rate: "150.00",
        }),
      ]),
    );

    const invoice = await callTool(stub, accessToken, "create_invoice", {
      customer_id: customer.customer_id,
      invoice_number: "R8-INV-1",
      date_opened: "2026-04-01",
      doc_link: "https://example.test/r8-invoice.pdf",
      active: false,
      chargeback_owner_type: "gncCustomer",
      chargeback_owner_id: customer.customer_id,
      charge_amount: "12.50",
    });
    await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: invoice.invoice_id,
      date: "2026-04-01",
      description: "Round 8 Consulting",
      action: "Hours",
      notes: "April retainer",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: income.account_id,
    });
    const invoiceDetail = await callTool(stub, accessToken, "get_invoice", {
      invoice_id: invoice.invoice_id,
    });
    expect(invoiceDetail).toMatchObject({
      doc_link: "https://example.test/r8-invoice.pdf",
      active: false,
      chargeback_owner_id: customer.customer_id,
      charge_amount: "12.50",
    });
    expect(invoiceDetail.lines[0]).toMatchObject({
      action: "Hours",
      notes: "April retainer",
    });

    const businessDocs = await request(stub, "/app/tools/business-linked-documents", {
      headers: { cookie },
    });
    expect(businessDocs.status).toBe(200);
    const businessDocsText = await businessDocs.text();
    expect(businessDocsText).toContain("R8-INV-1");
    expect(businessDocsText).toContain("https://example.test/r8-invoice.pdf");

    const invoiceEdit = await request(
      stub,
      `/app/invoices/${invoice.invoice_id}/edit`,
      { headers: { cookie } },
    );
    expect(invoiceEdit.status).toBe(200);
    const invoiceEditText = await invoiceEdit.text();
    expect(invoiceEditText).toContain('name="doc_link"');
    expect(invoiceEditText).toContain('name="chargeback_owner"');
    expect(invoiceEditText).toContain('name="charge_amount"');
    const invoiceDetailPage = await request(
      stub,
      `/app/invoices/${invoice.invoice_id}`,
      {
        headers: { cookie },
      },
    );
    expect(invoiceDetailPage.status).toBe(200);
    const invoiceDetailText = await invoiceDetailPage.text();
    expect(invoiceDetailText).toContain("Hours");
    expect(invoiceDetailText).toContain("April retainer");

    const savedInvoice = await form(
      stub,
      `/app/invoices/${invoice.invoice_id}`,
      cookie,
      {
        customer: customer.customer_id,
        invoice_number: "R8-INV-1",
        date_opened: "2026-04-01",
        currency: "USD",
        billing_id: "",
        terms: "",
        notes: "",
        doc_link: "",
        active_present: "1",
        active: "on",
        chargeback_owner: "",
        charge_amount: "",
      },
    );
    expect(savedInvoice.status).toBe(302);
    const invoiceAfterEdit = await callTool(stub, accessToken, "get_invoice", {
      invoice_id: invoice.invoice_id,
    });
    expect(invoiceAfterEdit).toMatchObject({
      doc_link: null,
      active: true,
      chargeback_owner_id: null,
    });

    const bill = await callTool(stub, accessToken, "create_bill", {
      vendor_id: vendor.vendor_id,
      bill_number: "R8-BILL-1",
      date_opened: "2026-04-02",
      doc_link: "https://example.test/r8-bill.pdf",
      active: false,
    });
    await callTool(stub, accessToken, "add_bill_line", {
      bill_id: bill.bill_id,
      date: "2026-04-02",
      description: "Round 8 Paper",
      action: "Buy",
      notes: "Office supplies",
      quantity: "1",
      unit_price: "25.00",
      expense_account_id: expense.account_id,
      payment_type: "CASH",
    });
    const billDetail = await callTool(stub, accessToken, "get_bill", {
      bill_id: bill.bill_id,
    });
    expect(billDetail).toMatchObject({
      doc_link: "https://example.test/r8-bill.pdf",
      active: false,
    });
    expect(billDetail.lines[0]).toMatchObject({
      action: "Buy",
      notes: "Office supplies",
      payment_type: "CASH",
    });

    const billEdit = await request(stub, `/app/bills/${bill.bill_id}/edit`, {
      headers: { cookie },
    });
    expect(billEdit.status).toBe(200);
    const billEditText = await billEdit.text();
    expect(billEditText).toContain('name="doc_link"');
    const billDetailPage = await request(stub, `/app/bills/${bill.bill_id}`, {
      headers: { cookie },
    });
    expect(billDetailPage.status).toBe(200);
    const billDetailText = await billDetailPage.text();
    expect(billDetailText).toContain("Office supplies");
    expect(billDetailText).toContain("Cash");

    const savedBill = await form(stub, `/app/bills/${bill.bill_id}`, cookie, {
      vendor: vendor.vendor_id,
      bill_number: "R8-BILL-1",
      date_opened: "2026-04-02",
      currency: "USD",
      billing_id: "",
      terms: "",
      notes: "",
      doc_link: "",
      active_present: "1",
      active: "on",
      chargeback_owner: "",
      charge_amount: "",
    });
    expect(savedBill.status).toBe(302);

    const jobEdit = await request(stub, `/app/jobs/${job.job_id}/edit`, {
      headers: { cookie },
    });
    expect(jobEdit.status).toBe(200);
    const jobEditText = await jobEdit.text();
    expect(jobEditText).toContain('name="rate"');
    expect(jobEditText).toContain("150.00");

    const savedJob = await form(stub, `/app/jobs/${job.job_id}`, cookie, {
      job_number: "R8-JOB-1",
      name: "Round 8 Website",
      reference: "",
      owner: customer.customer_id,
      rate: "175.25",
      active: "on",
    });
    expect(savedJob.status).toBe(302);
    const jobsAfter = await callTool(stub, accessToken, "list_jobs");
    expect(
      jobsAfter.jobs.find((row: { job_id: string }) => row.job_id === job.job_id),
    ).toMatchObject({ rate: "175.25" });

    for (const reportType of [
      "dashboard",
      "general-journal",
      "income-gst",
      "custom-multicolumn",
    ]) {
      await callTool(stub, accessToken, "save_report", {
        name: `Round 8 ${reportType}`,
        report_type: reportType,
      });
    }
    const savedReports = await callTool(stub, accessToken, "list_saved_reports");
    expect(
      savedReports.saved_reports.map((report: { name: string }) => report.name),
    ).toEqual(
      expect.arrayContaining([
        "Round 8 dashboard",
        "Round 8 general-journal",
        "Round 8 income-gst",
        "Round 8 custom-multicolumn",
      ]),
    );
    const savedPage = await request(stub, "/app/reports/saved", {
      headers: { cookie },
    });
    expect(savedPage.status).toBe(200);
    expect(await savedPage.text()).toContain("Round 8 dashboard");
  }, 20_000);
});
