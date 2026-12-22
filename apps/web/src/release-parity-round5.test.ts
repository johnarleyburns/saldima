// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, money, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  MCP_TOOL_DEFINITIONS,
  toolChartReport,
  toolCustomMulticolumnReport,
  toolDashboard,
  toolGeneralJournal,
  toolGetBookOptions,
  toolIncomeGstStatement,
  toolListBillableEntries,
  toolListSecurities,
} from "./mcp-tools.ts";
import {
  toolAddBillLine,
  toolAddInvoiceLine,
  toolCreateBill,
  toolCreateCustomer,
  toolCreateEmployee,
  toolCreateInvoice,
  toolCreateJob,
  toolCreateSecurity,
  toolCreateVendor,
  toolImportBillsInvoices,
  toolPullBillableEntries,
  toolScrubAccount,
  toolStockTransactionAssistant,
  toolUpdateBookOptions,
  toolUpdateSecurity,
} from "./mcp-write-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };
const NASDAQ = { space: "NASDAQ", id: "ACME" };

function fixture() {
  const document = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "a".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = document.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("missing root");
  const make = (name: string, type: string, commodity = USD) =>
    document.createAccount({ name, type, parentGuid: root.guid, commodity }, newGuid());
  const bank = make("Checking", "BANK");
  const sales = make("Sales", "INCOME");
  const gst = make("GST Collected", "LIABILITY");
  const expense = make("Supplies", "EXPENSE");
  const stock = make("ACME", "STOCK", NASDAQ);
  return { document, bank, sales, gst, expense, stock };
}

function reportInputs(document: GncXmlDocument) {
  const accounts = document
    .accounts()
    .filter((account) => account.type !== "ROOT")
    .map((account) => ({
      guid: account.guid,
      name: account.name,
      account_type: account.type,
    }));
  const splits = document.transactions().flatMap((transaction) =>
    transaction.splits.map((split) => ({
      accountGuid: split.accountGuid,
      value: split.value,
      date: transaction.datePosted,
      transactionGuid: transaction.guid,
      description: transaction.description,
      transactionNum: transaction.num,
      voided: transaction.voided,
    })),
  );
  return { accounts, splits };
}

describe("release parity round 5 MCP tools", () => {
  it("registers 176 annotated tools including the new round 5 surface", () => {
    expect(MCP_TOOL_DEFINITIONS).toHaveLength(176);
    const byName = new Map(MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
    for (const name of [
      "scrub_account",
      "stock_transaction_assistant",
      "list_billable_entries",
      "pull_billable_entries",
      "import_bills_invoices",
      "general_journal",
      "income_gst_statement",
      "dashboard_report",
      "custom_multicolumn_report",
    ]) {
      const tool = byName.get(name);
      expect(tool, name).toBeDefined();
      expect(tool?.title.length).toBeGreaterThan(0);
      expect(typeof tool?.annotations.readOnlyHint).toBe("boolean");
    }
    const chart = byName.get("chart_report")?.inputSchema.properties.kind as
      | { enum?: string[] }
      | undefined;
    for (const pie of [
      "assets-pie",
      "liabilities-pie",
      "security-pie",
      "income-pie",
      "expense-pie",
    ]) {
      expect(chart?.enum).toContain(pie);
    }
  });

  it("round-trips all GnuCash Book Options and counters through the tools", () => {
    const { document } = fixture();
    const table = document.createTaxTable(
      {
        name: "Sales tax",
        entries: [
          {
            accountGuid: document.accounts()[1]?.guid as string,
            type: "PERCENT",
            amount: money(7n),
          },
        ],
      },
      newGuid(),
    );
    toolUpdateBookOptions(document, {
      use_trading_accounts: true,
      auto_read_only_days: 30,
      use_split_action_for_number: true,
      default_customer_tax_table_id: table.guid,
      default_vendor_tax_table_id: table.guid,
      fancy_date_format: "custom",
      fancy_date_months: "abbrev",
      fancy_date_years: true,
      fancy_date_custom: "%Y-%m",
      tax_number: "TX-42",
      counters: {
        invoice: { value: 100, format: "INV-%04d" },
        bill: { value: 5, format: "B%03d" },
      },
    });
    expect(toolGetBookOptions(document)).toMatchObject({
      use_trading_accounts: true,
      auto_read_only_days: 30,
      use_split_action_for_number: true,
      default_customer_tax_table_id: table.guid,
      default_vendor_tax_table_id: table.guid,
      fancy_date_format: "custom",
      fancy_date_months: "abbrev",
      fancy_date_years: true,
      fancy_date_custom: "%Y-%m",
      tax_number: "TX-42",
      counters: {
        invoice: { value: 100, format: "INV-%04d" },
        bill: { value: 5, format: "B%03d" },
      },
    });
  });

  it("auto-numbers blank documents from GnuCash counters", () => {
    const { document } = fixture();
    const customer = toolCreateCustomer(document, "USD", { name: "Auto Client" });
    const vendor = toolCreateVendor(document, "USD", { name: "Auto Vendor" });
    const employee = toolCreateEmployee(document, "USD", { username: "autoe" });
    const job = toolCreateJob(document, { name: "Auto Job" });
    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      date_opened: "2026-01-15",
    });
    const bill = toolCreateBill(document, "USD", {
      vendor_id: vendor.vendor_id,
      date_opened: "2026-01-16",
    });
    expect(customer.customer_number).toBe("1");
    expect(vendor.vendor_number).toBe("1");
    expect(document.employee(employee.employee_id)?.employeeId).toBe("1");
    expect(document.job(job.job_id)?.jobNumber).toBe("1");
    expect(invoice.invoice_number).toBe("1");
    expect(bill.bill_number).toBe("1");
  });

  it("persists full Security Editor fields on create, update and list", () => {
    const { document } = fixture();
    const created = toolCreateSecurity(document, {
      space: "NASDAQ",
      id: "ACME",
      name: "Acme Corp",
      fraction: 1000,
      cusip: "037833100",
      get_quotes: true,
      quote_source: "yahoo_json",
      quote_timezone: "America/New_York",
      display_symbol: "ACME",
    });
    expect(created).toMatchObject({
      cusip: "037833100",
      get_quotes: true,
      quote_source: "yahoo_json",
      quote_timezone: "America/New_York",
      display_symbol: "ACME",
    });
    toolUpdateSecurity(document, {
      space: "NASDAQ",
      id: "ACME",
      cusip: "037833101",
      get_quotes: false,
      display_symbol: "ACME-US",
    });
    expect(
      toolListSecurities(document).securities.find(
        (security) => security.space === "NASDAQ" && security.id === "ACME",
      ),
    ).toMatchObject({
      cusip: "037833101",
      get_quotes: false,
      display_symbol: "ACME-US",
    });
  });

  it("supports chargeback bills, billable lines and pulling them onto an invoice", () => {
    const { document, sales, expense } = fixture();
    const customer = toolCreateCustomer(document, "USD", { name: "Project Client" });
    const vendor = toolCreateVendor(document, "USD", { name: "Cost Vendor" });
    const bill = toolCreateBill(document, "USD", {
      vendor_id: vendor.vendor_id,
      date_opened: "2026-02-01",
      chargeback_owner_type: "gncCustomer",
      chargeback_owner_id: customer.customer_id,
      charge_amount: "50.00",
    });
    expect(bill).toMatchObject({
      chargeback_owner_type: "gncCustomer",
      chargeback_owner_id: customer.customer_id,
      charge_amount: "50.00",
    });
    toolAddBillLine(document, {
      bill_id: bill.bill_id,
      date: "2026-02-01",
      description: "Travel",
      quantity: "1",
      unit_price: "75.00",
      expense_account_id: expense.guid,
      billable: true,
      bill_to_owner_type: "gncCustomer",
      bill_to_owner_id: customer.customer_id,
    });
    const listed = toolListBillableEntries(document, {
      owner_type: "gncCustomer",
      owner_id: customer.customer_id,
    });
    expect(listed.entries).toHaveLength(1);
    expect(listed.entries[0]).toMatchObject({ description: "Travel", billable: true });
    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      date_opened: "2026-02-10",
    });
    const pulled = toolPullBillableEntries(document, {
      invoice_id: invoice.invoice_id,
      entry_ids: [listed.entries[0]?.entry_id as string],
      income_account_id: sales.guid,
    });
    expect(pulled.pulled).toHaveLength(1);
    expect(toolListBillableEntries(document).entries).toHaveLength(0);
  });

  it("imports bills and invoices CSV and skips existing numbers additively", () => {
    const { document } = fixture();
    toolCreateCustomer(document, "USD", { name: "CSV Client", customer_number: "C1" });
    toolCreateVendor(document, "USD", { name: "CSV Vendor", vendor_number: "V1" });
    const csv = [
      "Type,Number,Date Opened,Owner,Description,Quantity,Unit Price,Account",
      "Invoice,1001,2026-03-01,CSV Client,Consulting,2,125.00,Sales",
      "Invoice,1001,2026-03-01,CSV Client,Follow-up,1,50.00,Sales",
      "Bill,2001,2026-03-02,CSV Vendor,Supplies,1,40.00,Supplies",
    ].join("\n");
    const first = toolImportBillsInvoices(document, "USD", { csv });
    expect(first.created).toEqual([
      {
        document_type: "invoice",
        document_id: expect.any(String),
        number: "1001",
        lines: 2,
      },
      {
        document_type: "bill",
        document_id: expect.any(String),
        number: "2001",
        lines: 1,
      },
    ]);
    expect(first.skipped_rows).toEqual([]);
    const second = toolImportBillsInvoices(document, "USD", { csv });
    expect(second.created).toEqual([]);
    expect(second.skipped_rows).toHaveLength(2);
  });

  it("shapes General Journal, Income/GST, Dashboard, Custom Multicolumn and pie reports", () => {
    const { document, bank, sales, gst, expense, stock } = fixture();
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-04-01 00:00:00 +0000",
        dateEntered: "2026-04-01 00:00:00 +0000",
        description: "Sale with GST",
        splits: [
          { accountGuid: bank.guid, value: money(10700n, 100n) },
          { accountGuid: sales.guid, value: money(-10000n, 100n) },
          { accountGuid: gst.guid, value: money(-700n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid(), newGuid()] },
    );
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-04-02 00:00:00 +0000",
        dateEntered: "2026-04-02 00:00:00 +0000",
        description: "Supplies",
        splits: [
          { accountGuid: expense.guid, value: money(2000n, 100n) },
          { accountGuid: bank.guid, value: money(-2000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    const { accounts, splits } = reportInputs(document);
    const journal = toolGeneralJournal(accounts, splits, {
      from: "2026-04-01",
      to: "2026-04-30",
    });
    expect(journal.rows.length).toBeGreaterThanOrEqual(5);
    expect(journal.totals.balanced).toBe(true);
    const gstReport = toolIncomeGstStatement(accounts, splits, {
      from: "2026-04-01",
      to: "2026-04-30",
      tax_account_ids: [gst.guid],
    });
    expect(gstReport.totals).toMatchObject({
      net_sales: "100.00",
      tax_on_sales: "7.00",
      net_purchases: "20.00",
    });
    const dashboard = toolDashboard(accounts, splits, {
      as_of: "2026-04-30",
      from: "2026-04-01",
      to: "2026-04-30",
    });
    expect(dashboard.metrics.find((metric) => metric.key === "net-income")?.value).toBe(
      "80.00",
    );
    const multi = toolCustomMulticolumnReport(accounts, splits, {
      reports: ["balance-sheet", "income-statement", "net-worth-chart"],
      from: "2026-04-01",
      to: "2026-04-30",
    });
    expect(multi.sections).toHaveLength(3);
    const pie = toolChartReport(accounts, splits, {
      kind: "income-pie",
      from: "2026-04-01",
      to: "2026-04-30",
    });
    expect("slices" in pie && pie.slices).toHaveLength(1);
    const line = toolChartReport(accounts, splits, {
      kind: "net-worth",
      from: "2026-04-01",
      to: "2026-04-30",
    });
    expect("points" in line && line.points.length).toBeGreaterThan(0);
    expect(stock.guid).toBeTruthy();
  });

  it("wraps Stock Transaction Assistant and Scrub Account", () => {
    const { document, bank, stock, expense } = fixture();
    const buy = toolStockTransactionAssistant(document, "USD", {
      account_id: stock.guid,
      type: "buy",
      date: "2026-01-10",
      shares: "4",
      price: "25",
      cash_account_id: bank.guid,
      fee_account_id: expense.guid,
      fee_amount: "2",
    });
    expect(buy.transaction_ids).toHaveLength(1);
    expect(toolScrubAccount(document, { account_id: stock.guid })).toMatchObject({
      account_id: stock.guid,
      lots_created: 1,
    });
    expect(toolAddInvoiceLine).toBeTypeOf("function");
    expect(toolAddBillLine).toBeTypeOf("function");
  });
});
