// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";
import {
  type BookStubLike,
  mintAccessTokenForExistingOwner,
  request,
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

async function setupBusinessOwner(stub: BookStubLike, email: string): Promise<string> {
  const setup = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "Parity Owner",
    email,
    password: "correct horse battery staple",
    template: "small-business",
  });
  expect(setup.status).toBe(302);
  const cookie = (setup.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const enrollment = await request(stub, "/app/security/totp", { headers: { cookie } });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await enrollment.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  const verified = await form(stub, "/app/security/totp", cookie, {
    code: await totpCode(secret, Date.now()),
  });
  expect(verified.status).toBe(302);
  return cookie;
}

describe("GnuCash parity pages and MCP dispatch (workerd)", () => {
  it("serves the new report/tool pages and drives credit, lots, unpost and vendor-job flows", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-parity-pages"));
    const cookie = await setupBusinessOwner(stub, "parity@example.test");
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const accountGuid = (name: string): string => {
      const match = new RegExp(
        `data-account-guid="([0-9a-f]{32})" data-account-name="${name}"`,
      ).exec(accountsHtml);
      if (!match?.[1]) throw new Error(`missing account ${name}`);
      return match[1];
    };
    const checking = accountGuid("Business Checking");
    const receivable = accountGuid("Accounts Receivable");
    const payable = accountGuid("Accounts Payable");
    const sales = accountGuid("Sales");
    const rent = accountGuid("Rent");

    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Parity Client",
      address_line3: "Floor 3",
      shipping_address_name: "Dock",
      discount: "5",
      credit_limit: "500.00",
    });
    expect(customer).toMatchObject({
      name: "Parity Client",
      address_line3: "Floor 3",
      shipping_address_name: "Dock",
      discount: "5.00",
      credit_limit: "500.00",
    });

    const invoice = await callTool(stub, accessToken, "create_invoice", {
      customer_id: customer.customer_id,
      invoice_number: "PARITY-INV-1",
      date_opened: "2026-03-01",
    });
    await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: invoice.invoice_id,
      date: "2026-03-01",
      description: "Services",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: sales,
    });
    await callTool(stub, accessToken, "post_invoice", {
      invoice_id: invoice.invoice_id,
      receivable_account_id: receivable,
      posted_date: "2026-03-05",
    });
    const invoicePage = await request(stub, `/app/invoices/${invoice.invoice_id}`, {
      headers: { cookie },
    });
    expect(invoicePage.status).toBe(200);
    const invoiceHtml = await invoicePage.text();
    expect(invoiceHtml).toContain("Allow overpayment");
    expect(invoiceHtml).toContain("Unpost to draft");

    const unpostConfirm = await request(
      stub,
      `/app/invoices/${invoice.invoice_id}/unpost/confirm`,
      { headers: { cookie } },
    );
    expect(unpostConfirm.status).toBe(200);
    expect(await unpostConfirm.text()).toContain("Unpost");
    const unposted = await form(
      stub,
      `/app/invoices/${invoice.invoice_id}/unpost`,
      cookie,
      {},
    );
    expect(unposted.status).toBe(302);
    expect(
      await callTool(stub, accessToken, "get_invoice", {
        invoice_id: invoice.invoice_id,
      }),
    ).toMatchObject({ date_posted: null });

    await callTool(stub, accessToken, "post_invoice", {
      invoice_id: invoice.invoice_id,
      receivable_account_id: receivable,
      posted_date: "2026-03-05",
    });
    const overpaid = await callTool(stub, accessToken, "pay_invoice", {
      invoice_id: invoice.invoice_id,
      account_id: checking,
      amount: "120.00",
      date: "2026-03-10",
      allow_overpayment: true,
    });
    expect(overpaid).toMatchObject({ amount: "120.00", overpayment: "20.00" });
    const plentyLot = overpaid.overpayment_lot_id as string;
    const lotsPage = await request(stub, "/app/lots", { headers: { cookie } });
    expect(lotsPage.status).toBe(200);
    expect(await lotsPage.text()).toContain("Lots &amp; prepayments");

    const secondInvoice = await callTool(stub, accessToken, "create_invoice", {
      customer_id: customer.customer_id,
      invoice_number: "PARITY-INV-2",
      date_opened: "2026-03-11",
    });
    await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: secondInvoice.invoice_id,
      date: "2026-03-11",
      description: "More services",
      quantity: "1",
      unit_price: "50.00",
      income_account_id: sales,
    });
    await callTool(stub, accessToken, "post_invoice", {
      invoice_id: secondInvoice.invoice_id,
      receivable_account_id: receivable,
      posted_date: "2026-03-12",
    });
    const detailWithCredit = await request(
      stub,
      `/app/invoices/${secondInvoice.invoice_id}`,
      { headers: { cookie } },
    );
    expect(await detailWithCredit.text()).toContain("Apply credit");
    const applied = await form(
      stub,
      `/app/invoices/${secondInvoice.invoice_id}/apply-credit`,
      cookie,
      { credit_lot: plentyLot, credit_date: "2026-03-13" },
    );
    expect(applied.status).toBe(302);
    expect(
      await callTool(stub, accessToken, "get_invoice", {
        invoice_id: secondInvoice.invoice_id,
      }),
    ).toMatchObject({ outstanding: "30.00" });

    const vendor = await callTool(stub, accessToken, "create_vendor", {
      name: "Parity Vendor",
    });
    const job = await form(stub, "/app/jobs", cookie, {
      job_number: "JOB-1",
      name: "Vendor project",
      owner: vendor.vendor_id as string,
      owner_type: "gncVendor",
      active: "on",
    });
    expect(job.status).toBe(302);
    const newBillPage = await request(stub, "/app/bills/new", { headers: { cookie } });
    expect(await newBillPage.text()).toContain("Vendor job bill: Vendor project");
    const jobId = await callTool(stub, accessToken, "list_jobs", {}).then(
      (result: { jobs: Array<{ job_id: string }> }) => result.jobs[0]?.job_id,
    );
    const bill = await form(stub, "/app/bills", cookie, {
      vendor: jobId ?? "",
      bill_number: "PARITY-BILL-1",
      date_opened: "2026-03-14",
      credit_note: "on",
    });
    expect(bill.status).toBe(302);
    const billLocation = bill.headers.get("location") ?? "";
    const billPage = await request(stub, billLocation, { headers: { cookie } });
    expect(billPage.status).toBe(200);
    expect(await billPage.text()).toMatch(/credit note|Credit Note/i);
    expect(
      await callTool(stub, accessToken, "get_bill", {
        bill_id: billLocation.split("/").pop(),
      }),
    ).toMatchObject({ is_credit_note: true, owner_type: "gncJob" });

    // Exercise bill payment overpayment and prepayment refund through MCP dispatch.
    const vendorBill = await callTool(stub, accessToken, "create_bill", {
      vendor_id: vendor.vendor_id,
      bill_number: "PARITY-BILL-2",
      date_opened: "2026-03-15",
    });
    await callTool(stub, accessToken, "add_bill_line", {
      bill_id: vendorBill.bill_id,
      date: "2026-03-15",
      description: "Rent",
      quantity: "1",
      unit_price: "40.00",
      expense_account_id: rent,
    });
    await callTool(stub, accessToken, "post_bill", {
      bill_id: vendorBill.bill_id,
      payable_account_id: payable,
      posted_date: "2026-03-16",
    });
    const billOver = await callTool(stub, accessToken, "pay_bill", {
      bill_id: vendorBill.bill_id,
      account_id: checking,
      amount: "50.00",
      date: "2026-03-17",
      allow_overpayment: true,
    });
    expect(billOver).toMatchObject({ overpayment: "10.00" });
    const refunded = await callTool(stub, accessToken, "refund_prepayment", {
      lot_id: billOver.overpayment_lot_id,
      account_id: checking,
      date: "2026-03-18",
    });
    expect(refunded).toMatchObject({ amount: "10.00" });

    for (const [path, expected] of [
      ["/app/reports/general-ledger", "General Ledger"],
      ["/app/reports/average-balance", "Average Balance"],
      ["/app/reports/sales-tax", "Sales Tax"],
      ["/app/reports/business-summary?kind=customer", "Customer Summary"],
      ["/app/reports/charts?kind=income", "Income"],
      ["/app/reports/capital-gains", "Capital Gains"],
      ["/app/statements", "Statements"],
      ["/app/tools/stock-split", "Stock Split"],
      ["/app/tools/exchange", "Currency / commodity exchange"],
    ] as const) {
      const page = await request(stub, path, { headers: { cookie } });
      expect(page.status, path).toBe(200);
      expect(await page.text(), path).toContain(expected);
    }

    const saved = await form(stub, "/app/reports/saved", cookie, {
      name: "General Ledger Test",
      report_type: "general-ledger",
      params: "from=2026-01-01",
    });
    expect(saved.status).toBe(302);
    const savedPage = await request(stub, "/app/reports/saved", {
      headers: { cookie },
    });
    const savedHtml = await savedPage.text();
    expect(savedHtml).toContain("General Ledger Test");
    expect(savedHtml).toContain("/app/reports/general-ledger?from=2026-01-01");

    expect(
      await callTool(stub, accessToken, "general_ledger", {
        from: "2026-01-01",
        to: "2026-12-31",
      }),
    ).toHaveProperty("accounts");
    expect(
      await callTool(stub, accessToken, "business_summary", { kind: "customer" }),
    ).toHaveProperty("rows");
    expect(await callTool(stub, accessToken, "capital_gains", {})).toHaveProperty(
      "rows",
    );
  });

  it("saves account notes/color, transaction notes/action and duplicates through web and MCP", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-parity-web-fields"));
    const cookie = await setupBusinessOwner(stub, "parity-fields@example.test");
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);
    const createdAccount = await form(stub, "/app/accounts", cookie, {
      name: "Notes Bank",
      type: "BANK",
      parent: "",
      notes: "Main payroll account",
      color: "#2563eb",
    });
    expect(createdAccount.status).toBe(302);
    const list = await callTool(stub, accessToken, "list_accounts", { type: "BANK" });
    expect(
      (list.accounts as Array<Record<string, unknown>>).find(
        (account) => account.name === "Notes Bank",
      ),
    ).toMatchObject({ notes: "Main payroll account", color: "#2563eb" });

    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const accountGuid = (name: string): string => {
      const match = new RegExp(
        `data-account-guid="([0-9a-f]{32})" data-account-name="${name}"`,
      ).exec(accountsHtml);
      if (!match?.[1]) throw new Error(`missing account ${name}`);
      return match[1];
    };
    const checking = accountGuid("Business Checking");
    const sales = accountGuid("Sales");
    const notesBank = accountGuid("Notes Bank");
    const updatedAccount = await form(stub, `/app/accounts/${notesBank}`, cookie, {
      name: "Notes Bank",
      type: "BANK",
      parent: "",
      code: "",
      description: "",
      notes: "Updated payroll note",
      color: "",
      tax_line: "",
    });
    expect(updatedAccount.status).toBe(302);
    const updatedList = await callTool(stub, accessToken, "list_accounts", {
      type: "BANK",
    });
    expect(
      (updatedList.accounts as Array<Record<string, unknown>>).find(
        (account) => account.guid === notesBank,
      ),
    ).toMatchObject({ notes: "Updated payroll note", color: null });
    const posted = await form(stub, "/app/journal", cookie, {
      date: "2026-04-01",
      description: "Web actioned sale",
      notes: "Reviewed with owner",
      "split-account-0": checking,
      "split-amount-0": "45.00",
      "split-memo-0": "Deposit",
      "split-action-0": "DEP",
      "split-account-1": sales,
      "split-amount-1": "-45.00",
      "split-memo-1": "Revenue",
      "split-action-1": "SALE",
    });
    expect(posted.status).toBe(302);
    const found = await callTool(stub, accessToken, "search_transactions", {
      query: "Web actioned sale",
      limit: 5,
    });
    const tx = (found.transactions as Array<Record<string, unknown>>)[0];
    expect(tx).toMatchObject({ notes: "Reviewed with owner" });
    const detail = await callTool(stub, accessToken, "get_transaction", {
      transaction_id: tx?.guid,
    });
    expect(detail.transaction).toMatchObject({ notes: "Reviewed with owner" });
    expect(detail.transaction.splits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ memo: "Deposit", action: "DEP" }),
        expect.objectContaining({ memo: "Revenue", action: "SALE" }),
      ]),
    );

    const duplicated = await form(
      stub,
      `/app/journal/${String(tx?.guid)}/duplicate`,
      cookie,
      { date: "2026-04-02", num: "DUP-1", description: "Copied web sale" },
    );
    expect(duplicated.status).toBe(302);
    const copy = await callTool(stub, accessToken, "search_transactions", {
      query: "Copied web sale",
      limit: 5,
    });
    const copyTx = (copy.transactions as Array<Record<string, unknown>>)[0];
    expect(copyTx).toMatchObject({ notes: "Reviewed with owner", num: "DUP-1" });
    expect(copyTx?.guid).not.toBe(tx?.guid);
    const copyDetail = await callTool(stub, accessToken, "get_transaction", {
      transaction_id: copyTx?.guid,
    });
    expect(copyDetail.transaction.splits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ memo: "Deposit", action: "DEP" }),
        expect.objectContaining({ memo: "Revenue", action: "SALE" }),
      ]),
    );

    const editedTx = await form(stub, `/app/journal/${String(tx?.guid)}`, cookie, {
      date: "2026-04-01",
      description: "Web actioned sale",
      num: "",
      notes: "Updated web note",
      "split-account-0": checking,
      "split-amount-0": "45.00",
      "split-memo-0": "",
      "split-action-0": "",
      "split-account-1": sales,
      "split-amount-1": "-45.00",
      "split-memo-1": "",
      "split-action-1": "",
    });
    expect(editedTx.status).toBe(302);
    const editedDetail = await callTool(stub, accessToken, "get_transaction", {
      transaction_id: String(tx?.guid),
    });
    expect(editedDetail.transaction).toMatchObject({ notes: "Updated web note" });
    expect(editedDetail.transaction.splits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountGuid: checking, memo: "", action: "" }),
        expect.objectContaining({ accountGuid: sales, memo: "", action: "" }),
      ]),
    );

    const employeeReport = await request(stub, "/app/reports/owner?kind=employee", {
      headers: { cookie },
    });
    expect(employeeReport.status).toBe(200);
    expect(await employeeReport.text()).toContain("Employee (bills/payments)");
    const assetChart = await request(stub, "/app/reports/charts?kind=assets", {
      headers: { cookie },
    });
    expect(assetChart.status).toBe(200);
    expect(await assetChart.text()).toContain("Asset Chart");
  });
});
