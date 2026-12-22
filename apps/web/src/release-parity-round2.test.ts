// SPDX-License-Identifier: AGPL-3.0-only

import {
  GncXmlDocument,
  money,
  newGuid,
  serializeAccountTreeCsv,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  MCP_TOOL_DEFINITIONS,
  toolBudgetChart,
  toolBudgetFlow,
  toolChartReport,
  toolDueReminders,
  toolListCustomers,
  toolListEmployees,
  toolListInvoices,
  toolListJobs,
  toolListVendors,
} from "./mcp-tools.ts";
import {
  toolAddInvoiceLine,
  toolCascadeAccountProperties,
  toolCheckAndRepair,
  toolCreateBudget,
  toolCreateCustomer,
  toolCreateInvoice,
  toolCreateVendor,
  toolImportAccounts,
  toolImportCustomersVendors,
  toolImportPrices,
  toolPostInvoice,
  toolRecordInterestPayment,
  toolRenumberSubaccounts,
  toolSetBudgetAmount,
  toolUpdateLot,
} from "./mcp-write-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };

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
  const make = (name: string, type: string, parentGuid = root.guid, code = "") =>
    document.createAccount(
      {
        name,
        type,
        parentGuid,
        commodity: USD,
        ...(code ? { code } : {}),
      },
      newGuid(),
    );
  const bank = make("Checking", "BANK");
  const sales = make("Sales", "INCOME");
  const expense = make("Interest Expense", "EXPENSE");
  const ar = make("A/R", "RECEIVABLE");
  return { document, root, bank, sales, expense, ar };
}

function accountRows(document: GncXmlDocument): Array<{
  guid: string;
  name: string;
  account_type: string;
  parent_guid?: string | null;
  placeholder?: boolean;
}> {
  return document.accounts().map((account) => ({
    guid: account.guid,
    name: account.name,
    account_type: account.type,
    parent_guid: account.parentGuid,
    placeholder: account.placeholder,
  }));
}

describe("release parity round 2 MCP tools", () => {
  it("exposes all 161 annotated tools including the new GnuCash menu tools", () => {
    expect(MCP_TOOL_DEFINITIONS).toHaveLength(161);
    const names = new Set(MCP_TOOL_DEFINITIONS.map((tool) => tool.name));
    for (const name of [
      "check_and_repair",
      "renumber_subaccounts",
      "cascade_account_properties",
      "update_lot",
      "import_accounts",
      "import_prices",
      "import_customers_vendors",
      "due_reminders",
      "budget_flow",
      "budget_chart",
      "record_interest_payment",
    ]) {
      expect(names.has(name), name).toBe(true);
    }
    for (const tool of MCP_TOOL_DEFINITIONS) {
      expect(tool.title.length, tool.name).toBeGreaterThan(0);
      expect(typeof tool.annotations.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations.openWorldHint).toBe("boolean");
    }
  });

  it("wires account maintenance, CSV imports, lot edit and interest payment through the write tools", () => {
    const { document, root, bank, expense, ar } = fixture();
    const parent = document.createAccount(
      {
        name: "Assets",
        type: "ASSET",
        parentGuid: root.guid,
        commodity: USD,
        code: "10",
        color: "#123456",
        hidden: true,
        placeholder: true,
      },
      newGuid(),
    );
    document.updateAccount(bank.guid, { parentGuid: parent.guid, code: "1" });
    document.updateAccount(ar.guid, { parentGuid: parent.guid, code: "2" });
    const renumbered = toolRenumberSubaccounts(document, {
      account_id: parent.guid,
      interval: 5,
      digits: 2,
    });
    expect(renumbered.changes.map((change) => change.new_code)).toEqual([
      "10-05",
      "10-10",
    ]);
    const cascaded = toolCascadeAccountProperties(document, {
      account_id: parent.guid,
      properties: ["placeholder"],
    });
    expect(cascaded.updated_accounts).toHaveLength(2);
    expect(document.account(bank.guid)?.placeholder).toBe(true);
    document.updateAccount(bank.guid, { placeholder: false });

    const lot = document.createLot(ar.guid, newGuid(), {
      title: "Old",
      notes: "n",
    });
    expect(
      toolUpdateLot(document, { lot_id: lot.guid, title: "New", notes: "nn" }),
    ).toMatchObject({ title: "New", notes: "nn" });

    const interest = toolRecordInterestPayment(document, "USD", {
      account_id: bank.guid,
      other_account_id: expense.guid,
      amount: "-12.50",
      date: "2026-01-31",
      description: "Bank interest",
      memo: "Jan",
    });
    expect(interest).toMatchObject({
      account_id: bank.guid,
      other_account_id: expense.guid,
      amount: "-12.50",
      date: "2026-01-31",
    });
    expect(document.transaction(interest.transaction_id)?.splits).toHaveLength(2);

    const source = fixture();
    const csv = serializeAccountTreeCsv(source.document.accounts());
    const imported = toolImportAccounts(document, "USD", { csv });
    expect(imported.skipped_rows).toEqual([]);
    expect(imported.created.length).toBeGreaterThan(0);
    const prices = toolImportPrices(document, "USD", {
      csv: "Date,Symbol,Price\n2026-01-01,ACME,10.50\n",
    });
    expect(prices.created).toHaveLength(1);
    const customers = toolImportCustomersVendors(document, "USD", {
      kind: "customer",
      csv: "Id,Name,Email\nC9,CSV Client,client@example.test\n",
    });
    expect(customers.created).toHaveLength(1);

    // Broken transaction: repair preview then repair closes the imbalance.
    const tx = document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-05 10:59:00 +0000",
        dateEntered: "2026-01-05 10:59:00 +0000",
        description: "Sale",
        splits: [
          { accountGuid: bank.guid, value: money(1000n, 100n) },
          { accountGuid: expense.guid, value: money(-1000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    const broken = GncXmlDocument.parse(
      document
        .serialize()
        .replace(
          "<split:value>1000/100</split:value>",
          "<split:value>900/100</split:value>",
        ),
    );
    const preview = toolCheckAndRepair(broken, { repair: false });
    expect(preview.findings).toHaveLength(1);
    const repaired = toolCheckAndRepair(broken, { repair: true });
    expect(repaired.repaired).toBe(true);
    expect(repaired.created_accounts[0]?.name).toBe("Imbalance-USD");
    expect(toolCheckAndRepair(broken, { repair: false }).balanced).toBe(true);
    expect(broken.transaction(tx.guid)?.splits).toHaveLength(3);
  });

  it("filters business lists and computes due reminders from terms and outstanding balances", () => {
    const { document, bank, sales, ar } = fixture();
    const term = document.createBillTerm({ name: "Net 30", dueDays: 30 }, newGuid());
    const customer = toolCreateCustomer(document, "USD", {
      name: "Acme Client",
      customer_number: "C-1",
      email: "acme@example.test",
      terms_id: term.guid,
    });
    const vendor = toolCreateVendor(document, "USD", {
      name: "Supply Vendor",
      vendor_number: "V-1",
      email: "vendor@example.test",
    });
    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "INV-100",
      date_opened: "2026-01-05",
      terms_id: term.guid,
      billing_id: "PO-9",
    });
    toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-01-05",
      description: "Work",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: sales.guid,
    });
    toolPostInvoice(
      document,
      {
        invoice_id: invoice.invoice_id,
        receivable_account_id: ar.guid,
        posted_date: "2026-01-05",
      },
      "USD",
    );
    expect(toolListCustomers(document, { query: "acme" }).customers).toHaveLength(1);
    expect(toolListCustomers(document, { query: "nobody" }).customers).toEqual([]);
    expect(
      toolListVendors(document, { query: "supply" }).vendors[0]?.vendor_number,
    ).toBe("V-1");
    expect(toolListInvoices(document, { status: "unpaid" }).invoices).toHaveLength(1);
    expect(toolListInvoices(document, { status: "draft" }).invoices).toEqual([]);
    expect(toolListInvoices(document, { query: "PO-9" }).invoices).toHaveLength(1);
    expect(toolListInvoices(document, { from: "2026-02-01" }).invoices).toEqual([]);

    const due = toolDueReminders(document, {
      as_of: "2026-02-10",
      kind: "invoice",
    });
    expect(due.due).toHaveLength(1);
    expect(due.due[0]).toMatchObject({
      kind: "invoice",
      document_id: invoice.invoice_id,
      document_number: "INV-100",
      due_date: "2026-02-04",
      days_overdue: 6,
      outstanding: "100.00",
      owner_name: "Acme Client",
    });
    expect(
      toolDueReminders(document, { as_of: "2026-01-10", kind: "invoice" }).due,
    ).toEqual([]);
    expect(() => toolDueReminders(document, { as_of: "bad", kind: "invoice" })).toThrow(
      /YYYY-MM-DD/,
    );
    expect(vendor.vendor_id).toBeTruthy();
    expect(bank.guid).toBeTruthy();

    // Employee/job filters also work.
    expect(toolListEmployees(document, { query: "nobody" }).employees).toEqual([]);
    expect(toolListJobs(document, { query: "nobody", active: true }).jobs).toEqual([]);
  });

  it("serves Budget Flow and Budget Chart MCP reports with exact budgeted/actual data", () => {
    const { document, bank, expense } = fixture();
    const budget = toolCreateBudget(document, {
      name: "2026",
      start: "2026-01-01",
      period_type: "month",
      period_count: 3,
    });
    toolSetBudgetAmount(document, {
      budget_id: budget.budget_id,
      account_id: expense.guid,
      period_index: 0,
      amount: "500.00",
    });
    toolSetBudgetAmount(document, {
      budget_id: budget.budget_id,
      account_id: expense.guid,
      period_index: 1,
      amount: "600.00",
    });
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-15 10:59:00 +0000",
        dateEntered: "2026-01-15 10:59:00 +0000",
        description: "Expense",
        splits: [
          { accountGuid: expense.guid, value: money(20000n, 100n) },
          { accountGuid: bank.guid, value: money(-20000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    const rows = accountRows(document);
    const flow = toolBudgetFlow(document, rows, {
      budget_id: budget.budget_id,
      period_index: 0,
    });
    expect(flow).toMatchObject({
      period_start: "2026-01-01",
      period_end: "2026-02-01",
    });
    expect(flow.rows.find((row) => row.account_id === expense.guid)).toMatchObject({
      budgeted: "500.00",
      actual: "200.00",
      difference: "300.00",
    });
    const chart = toolBudgetChart(document, rows, {
      budget_id: budget.budget_id,
      account_id: expense.guid,
      running_sum: true,
    });
    expect(chart.accounts).toHaveLength(1);
    expect(chart.accounts[0]?.points[0]).toMatchObject({
      budgeted: "500.00",
      actual: "200.00",
      cumulative_budgeted: "500.00",
      cumulative_actual: "200.00",
    });
    expect(chart.accounts[0]?.points[1]).toMatchObject({
      cumulative_budgeted: "1100.00",
      cumulative_actual: "200.00",
    });
    expect(() =>
      toolBudgetFlow(document, rows, { budget_id: budget.budget_id, period_index: 9 }),
    ).toThrow(/period_index/);

    const reportAccounts = rows.filter(
      (row) => row.guid === expense.guid || row.guid === bank.guid,
    );
    const weekday = toolChartReport(
      reportAccounts,
      [
        {
          accountGuid: expense.guid,
          value: money(1000n, 100n),
          date: "2026-01-05",
          description: "Expense",
        },
      ],
      { kind: "expense-by-weekday", from: "2026-01-01", to: "2026-01-31" },
    );
    expect(weekday.points).toHaveLength(7);
    expect(weekday.points.find((point) => point.period === "Mon")?.value).toBe("10.00");
    expect(weekday.total).toBe("10.00");
  });
});
