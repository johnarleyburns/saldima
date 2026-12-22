// SPDX-License-Identifier: AGPL-3.0-only

import {
  equalsMoney,
  GncXmlDocument,
  INVOICE_PRINT_STYLES,
  money,
  newGuid,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  MCP_TOOL_DEFINITIONS,
  toolCustomerSummary,
  toolRegisterReport,
} from "./mcp-tools.ts";
import {
  toolAddBillLine,
  toolAddInvoiceLine,
  toolCreateBill,
  toolCreateCustomer,
  toolCreateInvoice,
  toolCreateJob,
  toolCreateVendor,
  toolPostBill,
  toolPostInvoice,
  toolUpdateBookOptions,
} from "./mcp-write-tools.ts";
import { customerSummaryReport, registerReport } from "./parity-reports.ts";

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
  const make = (name: string, type: string) =>
    document.createAccount(
      { name, type, parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
  const bank = make("Checking", "BANK");
  const savings = make("Savings", "BANK");
  const sales = make("Sales", "INCOME");
  const services = make("Services", "INCOME");
  const supplies = make("Supplies", "EXPENSE");
  const rent = make("Rent", "EXPENSE");
  const ar = make("Accounts Receivable", "RECEIVABLE");
  const ap = make("Accounts Payable", "PAYABLE");
  return {
    document,
    root,
    bank,
    savings,
    sales,
    services,
    supplies,
    rent,
    ar,
    ap,
  };
}

describe("GnuCash round 7 standard reports", () => {
  it("registers the final missing GnuCash standard reports with annotations", () => {
    expect(MCP_TOOL_DEFINITIONS).toHaveLength(176);
    const byName = new Map(MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
    for (const name of ["customer_summary", "register_report"]) {
      const tool = byName.get(name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations.readOnlyHint).toBe(true);
      expect(tool?.annotations.destructiveHint).toBe(false);
    }
    const saveReport = byName.get("save_report");
    const schema = saveReport?.inputSchema.properties as
      | { report_type?: { enum?: string[] } }
      | undefined;
    expect(schema?.report_type?.enum).toContain("customer-summary");
    expect(schema?.report_type?.enum).toContain("register");
  });

  it("computes desktop GnuCash's Customer Summary profit by customer, job parent and bill-to", () => {
    const { document, bank, sales, supplies, ar, ap } = fixture();
    const acme = toolCreateCustomer(document, "USD", { name: "Acme" });
    const beta = toolCreateCustomer(document, "USD", { name: "Beta" });
    const dormant = toolCreateCustomer(document, "USD", {
      name: "Dormant Ltd",
      active: false,
    });
    const vendor = toolCreateVendor(document, "USD", { name: "Landlord" });
    const job = toolCreateJob(document, {
      name: "Website",
      owner_id: acme.customer_id,
      owner_type: "gncCustomer",
    });

    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: acme.customer_id,
      invoice_number: "INV-100",
      date_opened: "2026-01-02",
    });
    toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-01-02",
      description: "Consulting",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: sales.guid,
    });
    toolPostInvoice(
      document,
      {
        invoice_id: invoice.invoice_id,
        receivable_account_id: ar.guid,
        posted_date: "2026-01-03",
      },
      "USD",
    );

    const jobInvoice = toolCreateInvoice(document, "USD", {
      customer_id: job.job_id,
      invoice_number: "INV-JOB",
      date_opened: "2026-01-04",
      owner_type: "gncJob",
    });
    toolAddInvoiceLine(document, {
      invoice_id: jobInvoice.invoice_id,
      date: "2026-01-04",
      description: "Website work",
      quantity: "1",
      unit_price: "50.00",
      income_account_id: sales.guid,
    });
    toolPostInvoice(
      document,
      {
        invoice_id: jobInvoice.invoice_id,
        receivable_account_id: ar.guid,
        posted_date: "2026-01-05",
      },
      "USD",
    );

    const bill = toolCreateBill(document, "USD", {
      vendor_id: vendor.vendor_id,
      bill_number: "BILL-1",
      date_opened: "2026-01-06",
      chargeback_owner_type: "gncCustomer",
      chargeback_owner_id: acme.customer_id,
    });
    toolAddBillLine(document, {
      bill_id: bill.bill_id,
      date: "2026-01-06",
      description: "Supplies for Acme",
      quantity: "1",
      unit_price: "20.00",
      expense_account_id: supplies.guid,
    });
    toolPostBill(
      document,
      {
        bill_id: bill.bill_id,
        payable_account_id: ap.guid,
        posted_date: "2026-01-07",
      },
      "USD",
    );

    const betaInvoice = toolCreateInvoice(document, "USD", {
      customer_id: beta.customer_id,
      invoice_number: "INV-200",
      date_opened: "2026-02-01",
    });
    toolAddInvoiceLine(document, {
      invoice_id: betaInvoice.invoice_id,
      date: "2026-02-01",
      description: "Beta sale",
      quantity: "1",
      unit_price: "200.00",
      income_account_id: sales.guid,
    });
    toolPostInvoice(
      document,
      {
        invoice_id: betaInvoice.invoice_id,
        receivable_account_id: ar.guid,
        posted_date: "2026-02-02",
      },
      "USD",
    );

    // A manual income transaction is not tied to any customer.
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-10 10:00:00 +0000",
        dateEntered: "2026-01-10 10:00:00 +0000",
        description: "Walk-in cash sale",
        splits: [
          { accountGuid: bank.guid, value: money(3000n, 100n) },
          { accountGuid: sales.guid, value: money(-3000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );

    const report = customerSummaryReport(document, {
      period: { from: "2026-01-01", to: "2026-12-31" },
      bookCurrency: "USD",
    });
    const byName = new Map(report.rows.map((row) => [row.name, row]));
    expect(byName.get("Acme")).toMatchObject({
      ownerGuid: acme.customer_id,
      currency: USD,
    });
    const acmeRow = byName.get("Acme");
    expect(equalsMoney(acmeRow?.sales ?? money(0n), money(15000n, 100n))).toBe(true);
    expect(equalsMoney(acmeRow?.expense ?? money(0n), money(2000n, 100n))).toBe(true);
    expect(equalsMoney(acmeRow?.profit ?? money(0n), money(13000n, 100n))).toBe(true);
    // 130/150*100 = 86.666... ratio stored exactly; display rounds to 86.67%.
    expect(equalsMoney(acmeRow?.markup ?? money(0n), money(260n, 3n))).toBe(true);
    expect(equalsMoney(byName.get("Beta")?.profit ?? money(0n), money(200n))).toBe(
      true,
    );
    expect(byName.get("No Customer")).toMatchObject({ ownerGuid: null });
    expect(
      equalsMoney(byName.get("No Customer")?.profit ?? money(0n), money(30n)),
    ).toBe(true);
    expect(byName.has("Dormant Ltd")).toBe(false);
    expect(equalesTotal(report.totals[0]?.sales, 38000n)).toBe(true);
    expect(equalesTotal(report.totals[0]?.expense, 2000n)).toBe(true);
    expect(equalesTotal(report.totals[0]?.profit, 36000n)).toBe(true);

    const withDormant = customerSummaryReport(document, {
      period: { from: "2026-12-01", to: "2026-12-31" },
      includeInactive: true,
      includeZeroLines: true,
      bookCurrency: "USD",
    });
    expect(withDormant.rows.map((row) => row.name)).toContain(dormant.name);
    expect(withDormant.rows.map((row) => row.name)).not.toContain("No Customer");

    const mcp = toolCustomerSummary(document, {
      from: "2026-01-01",
      to: "2026-12-31",
      sort_by: "profit",
      sort_descending: true,
    });
    expect(mcp.rows[0]?.name).toBe("Beta");
    expect(mcp.rows.find((row) => row.name === "Acme")).toMatchObject({
      owner_id: acme.customer_id,
      name: "Acme",
      currency: "USD",
      sales: "150.00",
      expense: "20.00",
      profit: "130.00",
      markup_percent: "86.67",
    });
    expect(mcp.rows.map((row) => row.name)).toEqual(["Beta", "Acme", "No Customer"]);

    const noExpense = toolCustomerSummary(document, {
      from: "2026-01-01",
      to: "2026-12-31",
      show_expense: false,
    });
    expect(noExpense.rows[0]).not.toHaveProperty("expense");
  });

  it("produces desktop GnuCash's Register account report with opening/running balance and transfer account", () => {
    const { document, bank, savings, sales, rent } = fixture();
    const accounts = document.accounts().map((account) => ({
      guid: account.guid,
      name: account.name,
      account_type: account.type,
    }));
    const post = (
      date: string,
      description: string,
      num: string,
      splits: Array<{ accountGuid: string; value: ReturnType<typeof money> }>,
    ) =>
      document.postTransaction(
        {
          currency: USD,
          datePosted: `${date} 10:00:00 +0000`,
          dateEntered: `${date} 10:00:00 +0000`,
          description,
          num,
          splits,
        },
        { transaction: newGuid(), splits: splits.map(() => newGuid()) },
      );
    post("2025-12-31", "Opening cash", "OPEN", [
      { accountGuid: bank.guid, value: money(10000n, 100n) },
      { accountGuid: sales.guid, value: money(-10000n, 100n) },
    ]);
    post("2026-01-05", "January sale", "101", [
      { accountGuid: bank.guid, value: money(2500n, 100n) },
      { accountGuid: sales.guid, value: money(-2500n, 100n) },
    ]);
    post("2026-01-10", "Transfer to savings", "102", [
      { accountGuid: bank.guid, value: money(-700n, 100n) },
      { accountGuid: savings.guid, value: money(700n, 100n) },
    ]);
    post("2026-01-15", "Split rent and supplies", "103", [
      { accountGuid: bank.guid, value: money(-900n, 100n) },
      { accountGuid: rent.guid, value: money(600n, 100n) },
      { accountGuid: sales.guid, value: money(300n, 100n) },
    ]);
    post("2026-02-01", "February deposit", "104", [
      { accountGuid: bank.guid, value: money(1000n, 100n) },
      { accountGuid: sales.guid, value: money(-1000n, 100n) },
    ]);

    const splits = document.transactions().flatMap((transaction) =>
      transaction.splits.map((split) => ({
        accountGuid: split.accountGuid,
        value: split.value,
        date: transaction.datePosted,
        transactionGuid: transaction.guid,
        description: transaction.description,
        transactionNum: transaction.num,
        memo: split.memo,
      })),
    );
    const report = registerReport(accounts, splits, {
      accountGuid: bank.guid,
      period: { from: "2026-01-01", to: "2026-01-31" },
    });
    expect(report.account).toMatchObject({ guid: bank.guid, name: "Checking" });
    expect(equalsMoney(report.openingBalance, money(10000n, 100n))).toBe(true);
    expect(report.rows.map((row) => row.num)).toEqual(["101", "102", "103"]);
    expect(report.rows[0]).toMatchObject({
      date: "2026-01-05 10:00:00 +0000",
      description: "January sale",
      transferAccount: "Sales",
    });
    expect(equalsMoney(report.rows[0]?.balance ?? money(0n), money(12500n, 100n))).toBe(
      true,
    );
    expect(report.rows[1]).toMatchObject({ transferAccount: "Savings" });
    expect(report.rows[2]?.transferAccount).toBe("Rent, Sales");
    expect(equalsMoney(report.rows[2]?.balance ?? money(0n), money(10900n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(report.endingBalance, money(10900n, 100n))).toBe(true);
    expect(equalsMoney(report.totalDebits, money(2500n, 100n))).toBe(true);
    expect(equalsMoney(report.totalCredits, money(1600n, 100n))).toBe(true);

    const mcp = toolRegisterReport(document, {
      account_id: bank.guid,
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(mcp).toMatchObject({
      account: { account_id: bank.guid, name: "Checking" },
      opening_balance: "100.00",
      ending_balance: "109.00",
      total_debits: "25.00",
      total_credits: "16.00",
    });
    expect(mcp.rows).toHaveLength(3);
    expect(mcp.rows[2]).toMatchObject({
      num: "103",
      description: "Split rent and supplies",
      transfer_account: "Rent, Sales",
      amount: "-9.00",
      balance: "109.00",
    });
  });

  it("supports GnuCash's Receipt invoice print layout", () => {
    expect(INVOICE_PRINT_STYLES).toContain("receipt");
    const { document } = fixture();
    const updated = toolUpdateBookOptions(document, { invoice_style: "receipt" });
    expect(updated.invoiceStyle).toBe("receipt");
    expect(document.bookBusinessInfo().invoiceStyle).toBe("receipt");
  });
});

function equalesTotal(
  value: ReturnType<typeof money> | undefined,
  expectedNum: bigint,
): boolean {
  return equalsMoney(value ?? money(0n), money(expectedNum, 100n));
}
