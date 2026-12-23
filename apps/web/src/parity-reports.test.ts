// SPDX-License-Identifier: AGPL-3.0-only

import {
  equalsMoney,
  GncXmlDocument,
  money,
  newGuid,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  toolAddBillLine,
  toolAddInvoiceLine,
  toolCreateBill,
  toolCreateCustomer,
  toolCreateEmployee,
  toolCreateInvoice,
  toolCreateJob,
  toolCreateTaxTable,
  toolCreateVendor,
  toolPayInvoice,
  toolPostBill,
  toolPostInvoice,
} from "./mcp-write-tools.ts";
import {
  averageBalanceReport,
  budgetBalanceSheet,
  budgetIncomeStatement,
  businessSummaryReport,
  chartReport,
  generalLedgerReport,
  salesTaxSummaryReport,
} from "./parity-reports.ts";
import { budgetReport } from "./report-extras.ts";

const USD = { space: "CURRENCY", id: "USD" };

function blankBook() {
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
  return { document, root };
}

describe("General Ledger report", () => {
  it("groups splits by account with opening/ending balances and transfer accounts", () => {
    const { document, root } = blankBook();
    const bank = document.createAccount(
      { name: "Checking", type: "BANK", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const sales = document.createAccount(
      { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-01 00:00:00 +0000",
        dateEntered: "2026-01-01 00:00:00 +0000",
        description: "Opening",
        splits: [
          { accountGuid: bank.guid, value: money(10000n, 100n) },
          { accountGuid: sales.guid, value: money(-10000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-02-02 00:00:00 +0000",
        dateEntered: "2026-02-02 00:00:00 +0000",
        description: "February sale",
        num: "102",
        splits: [
          { accountGuid: bank.guid, value: money(5000n, 100n) },
          { accountGuid: sales.guid, value: money(-5000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    const accounts = [bank, sales].map((account) => ({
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
      })),
    );
    const report = generalLedgerReport(accounts, splits, {
      period: { from: "2026-02-01", to: "2026-02-28" },
      openingBalances: new Map([
        [bank.guid, money(10000n, 100n)],
        [sales.guid, money(-10000n, 100n)],
      ]),
    });
    expect(report.accounts).toHaveLength(2);
    const bankSection = report.accounts.find((section) => section.guid === bank.guid);
    expect(bankSection).toMatchObject({ openingBalance: { num: 10000n, denom: 100n } });
    expect(bankSection?.rows).toHaveLength(1);
    expect(bankSection?.rows[0]).toMatchObject({
      num: "102",
      description: "February sale",
      transferAccount: "Sales",
    });
    expect(
      equalsMoney(bankSection?.endingBalance ?? money(0n), money(15000n, 100n)),
    ).toBe(true);
    expect(equalsMoney(report.totalDebits, money(5000n, 100n))).toBe(true);
    expect(equalsMoney(report.totalCredits, money(5000n, 100n))).toBe(true);

    const filtered = generalLedgerReport(accounts, splits, {
      period: { from: "2026-02-01", to: "2026-02-28" },
      accountGuid: sales.guid,
    });
    expect(filtered.accounts).toHaveLength(1);
    expect(filtered.accounts[0]?.rows[0]?.debit.num).toBe(0n);
    expect(
      equalsMoney(
        filtered.accounts[0]?.rows[0]?.credit ?? money(0n),
        money(5000n, 100n),
      ),
    ).toBe(true);
  });
});

describe("Average Balance report", () => {
  it("computes exact time-weighted average daily balance over the inclusive range", () => {
    const { document, root } = blankBook();
    const bank = document.createAccount(
      { name: "Checking", type: "BANK", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const sales = document.createAccount(
      { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-02 00:00:00 +0000",
        dateEntered: "2026-01-02 00:00:00 +0000",
        description: "Sale",
        splits: [
          { accountGuid: bank.guid, value: money(5000n, 100n) },
          { accountGuid: sales.guid, value: money(-5000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    const accounts = [bank, sales].map((account) => ({
      guid: account.guid,
      name: account.name,
      account_type: account.type,
    }));
    const splits = document.transactions().flatMap((transaction) =>
      transaction.splits.map((split) => ({
        accountGuid: split.accountGuid,
        value: split.value,
        date: transaction.datePosted,
      })),
    );
    const report = averageBalanceReport(accounts, splits, {
      from: "2026-01-01",
      to: "2026-01-03",
      accountGuid: bank.guid,
      openingBalances: new Map([[bank.guid, money(10000n, 100n)]]),
    });
    expect(report.days).toBe(3);
    const bankRow = report.rows[0];
    expect(bankRow?.averageBalance.num).toBe(400n);
    expect(bankRow?.averageBalance.denom).toBe(3n);
  });
});

describe("Sales tax summary report", () => {
  it("summarizes taxable sales/purchases and tax by tax table/account", () => {
    const { document, root } = blankBook();
    const bank = document.createAccount(
      { name: "Checking", type: "BANK", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const sales = document.createAccount(
      { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const expense = document.createAccount(
      { name: "Supplies", type: "EXPENSE", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const salesTax = document.createAccount(
      {
        name: "Sales Tax Payable",
        type: "LIABILITY",
        parentGuid: root.guid,
        commodity: USD,
      },
      newGuid(),
    );
    const inputTax = document.createAccount(
      { name: "Input Tax", type: "ASSET", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const ar = document.createAccount(
      { name: "A/R", type: "RECEIVABLE", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const ap = document.createAccount(
      { name: "A/P", type: "PAYABLE", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const outputTable = toolCreateTaxTable(document, {
      name: "Output 10%",
      entries: [{ account_id: salesTax.guid, amount: "10", type: "PERCENT" }],
    });
    const inputTable = toolCreateTaxTable(document, {
      name: "Input 5%",
      entries: [{ account_id: inputTax.guid, amount: "5", type: "PERCENT" }],
    });
    const customer = toolCreateCustomer(document, "USD", {
      name: "Client",
      tax_included: "NO",
    });
    const vendor = toolCreateVendor(document, "USD", {
      name: "Vendor",
      tax_included: "NO",
    });
    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "INV-TAX",
      date_opened: "2026-01-02",
    });
    toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-01-02",
      description: "Consulting",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: sales.guid,
      taxable: true,
      tax_table_id: outputTable.tax_table_id,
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
    const bill = toolCreateBill(document, "USD", {
      vendor_id: vendor.vendor_id,
      bill_number: "BILL-TAX",
      date_opened: "2026-02-02",
    });
    toolAddBillLine(document, {
      bill_id: bill.bill_id,
      date: "2026-02-02",
      description: "Supplies",
      quantity: "1",
      unit_price: "200.00",
      expense_account_id: expense.guid,
      taxable: true,
      tax_table_id: inputTable.tax_table_id,
    });
    toolPostBill(
      document,
      {
        bill_id: bill.bill_id,
        payable_account_id: ap.guid,
        posted_date: "2026-02-03",
      },
      "USD",
    );
    const report = salesTaxSummaryReport(document, {
      period: { from: "2026-01-01", to: "2026-12-31" },
    });
    expect(report.rows).toHaveLength(2);
    const salesRow = report.rows.find((row) => row.taxTableName === "Output 10%");
    expect(salesRow?.accountName).toBe("Sales Tax Payable");
    expect(equalsMoney(salesRow?.taxableSales ?? money(0n), money(10000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(salesRow?.salesTax ?? money(0n), money(1000n, 100n))).toBe(true);
    expect(equalsMoney(salesRow?.taxablePurchases ?? money(0n), money(0n))).toBe(true);
    expect(equalsMoney(salesRow?.purchaseTax ?? money(0n), money(0n))).toBe(true);
    expect(equalsMoney(salesRow?.netTaxPayable ?? money(0n), money(1000n, 100n))).toBe(
      true,
    );
    const purchaseRow = report.rows.find((row) => row.taxTableName === "Input 5%");
    expect(purchaseRow?.accountName).toBe("Input Tax");
    expect(
      equalsMoney(purchaseRow?.taxablePurchases ?? money(0n), money(20000n, 100n)),
    ).toBe(true);
    expect(equalsMoney(purchaseRow?.purchaseTax ?? money(0n), money(1000n, 100n))).toBe(
      true,
    );
    expect(
      equalsMoney(purchaseRow?.netTaxPayable ?? money(0n), money(-1000n, 100n)),
    ).toBe(true);
    expect(equalsMoney(report.totals.netTaxPayable, money(0n))).toBe(true);
    void bank;
  });
});

describe("Business summary reports", () => {
  it("summarizes customer, vendor, employee and job activity from posted documents", () => {
    const { document, root } = blankBook();
    const bank = document.createAccount(
      { name: "Checking", type: "BANK", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const sales = document.createAccount(
      { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const expense = document.createAccount(
      { name: "Rent", type: "EXPENSE", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const ar = document.createAccount(
      { name: "A/R", type: "RECEIVABLE", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const ap = document.createAccount(
      { name: "A/P", type: "PAYABLE", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const customer = toolCreateCustomer(document, "USD", { name: "Acme" });
    const vendor = toolCreateVendor(document, "USD", { name: "Landlord" });
    const employee = toolCreateEmployee(document, "USD", {
      username: "Pat Worker",
      employee_number: "E-1",
    });
    const job = toolCreateJob(document, {
      job_number: "J-1",
      name: "Website",
      owner_type: "gncCustomer",
      owner_id: customer.customer_id,
    });
    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "INV-1",
      date_opened: "2026-01-02",
    });
    toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-01-02",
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
        posted_date: "2026-01-03",
      },
      "USD",
    );
    toolPayInvoice(document, "USD", {
      invoice_id: invoice.invoice_id,
      account_id: bank.guid,
      amount: "40.00",
      date: "2026-01-10",
    });
    const bill = toolCreateBill(document, "USD", {
      vendor_id: vendor.vendor_id,
      bill_number: "BILL-1",
      date_opened: "2026-01-04",
    });
    toolAddBillLine(document, {
      bill_id: bill.bill_id,
      date: "2026-01-04",
      description: "Rent",
      quantity: "1",
      unit_price: "200.00",
      expense_account_id: expense.guid,
    });
    toolPostBill(
      document,
      {
        bill_id: bill.bill_id,
        payable_account_id: ap.guid,
        posted_date: "2026-01-05",
      },
      "USD",
    );
    const voucher = toolCreateBill(document, "USD", {
      vendor_id: employee.employee_id,
      bill_number: "V-1",
      date_opened: "2026-01-06",
      owner_type: "gncEmployee",
    });
    toolAddBillLine(document, {
      bill_id: voucher.bill_id,
      date: "2026-01-06",
      description: "Travel",
      quantity: "1",
      unit_price: "25.00",
      expense_account_id: expense.guid,
    });
    toolPostBill(
      document,
      {
        bill_id: voucher.bill_id,
        payable_account_id: ap.guid,
        posted_date: "2026-01-07",
      },
      "USD",
    );
    const jobInvoice = toolCreateInvoice(document, "USD", {
      customer_id: job.job_id,
      invoice_number: "INV-JOB",
      date_opened: "2026-01-08",
      owner_type: "gncJob",
    });
    toolAddInvoiceLine(document, {
      invoice_id: jobInvoice.invoice_id,
      date: "2026-01-08",
      description: "Job work",
      quantity: "1",
      unit_price: "50.00",
      income_account_id: sales.guid,
    });
    toolPostInvoice(
      document,
      {
        invoice_id: jobInvoice.invoice_id,
        receivable_account_id: ar.guid,
        posted_date: "2026-01-09",
      },
      "USD",
    );

    const customers = businessSummaryReport(document, "customer");
    expect(customers.rows).toHaveLength(1);
    expect(customers.rows[0]?.name).toBe("Acme");
    expect(customers.rows[0]?.documentCount).toBe(1);
    expect(
      equalsMoney(customers.rows[0]?.total ?? money(0n), money(10000n, 100n)),
    ).toBe(true);
    expect(equalsMoney(customers.rows[0]?.paid ?? money(0n), money(4000n, 100n))).toBe(
      true,
    );
    expect(
      equalsMoney(customers.rows[0]?.outstanding ?? money(0n), money(6000n, 100n)),
    ).toBe(true);
    const vendors = businessSummaryReport(document, "vendor");
    expect(vendors.rows[0]?.name).toBe("Landlord");
    expect(equalsMoney(vendors.rows[0]?.total ?? money(0n), money(20000n, 100n))).toBe(
      true,
    );
    expect(
      equalsMoney(vendors.rows[0]?.outstanding ?? money(0n), money(20000n, 100n)),
    ).toBe(true);
    const employees = businessSummaryReport(document, "employee");
    expect(employees.rows[0]?.name).toBe("Pat Worker");
    expect(employees.rows[0]?.documentCount).toBe(1);
    expect(equalsMoney(employees.rows[0]?.total ?? money(0n), money(2500n, 100n))).toBe(
      true,
    );
    const jobs = businessSummaryReport(document, "job");
    expect(jobs.rows[0]?.name).toBe("Website");
    expect(jobs.rows[0]?.documentCount).toBe(1);
    expect(equalsMoney(jobs.rows[0]?.total ?? money(0n), money(5000n, 100n))).toBe(
      true,
    );
  });
});

describe("Budget statements and charts", () => {
  it("turns a Budget Report into budgeted vs actual Income Statement and Balance Sheet", () => {
    const accounts = [
      { guid: "bank", name: "Bank", account_type: "BANK" },
      { guid: "sales", name: "Sales", account_type: "INCOME" },
      { guid: "rent", name: "Rent", account_type: "EXPENSE" },
      { guid: "equity", name: "Equity", account_type: "EQUITY" },
    ];
    const report = budgetReport(
      accounts,
      [{ index: 0, start: "2026-01-01", end: "2026-02-01" }],
      new Map([
        ["bank", [{ budgeted: money(0n), actual: money(18000n, 100n) }]],
        ["sales", [{ budgeted: money(-15000n, 100n), actual: money(-10000n, 100n) }]],
        ["rent", [{ budgeted: money(3000n, 100n), actual: money(2000n, 100n) }]],
        ["equity", [{ budgeted: money(0n), actual: money(-10000n, 100n) }]],
      ]),
    );
    const income = budgetIncomeStatement(report, accounts);
    expect(equalsMoney(income.actual.revenue, money(10000n, 100n))).toBe(true);
    expect(equalsMoney(income.actual.expenses, money(2000n, 100n))).toBe(true);
    expect(equalsMoney(income.actual.netIncome, money(8000n, 100n))).toBe(true);
    expect(equalsMoney(income.budgeted.revenue, money(15000n, 100n))).toBe(true);
    expect(equalsMoney(income.budgeted.expenses, money(3000n, 100n))).toBe(true);
    expect(equalsMoney(income.budgeted.netIncome, money(12000n, 100n))).toBe(true);
    expect(equalsMoney(income.variance.netIncome, money(4000n, 100n))).toBe(true);
    const balance = budgetBalanceSheet(report, accounts);
    expect(equalsMoney(balance.actual.assets, money(18000n, 100n))).toBe(true);
    expect(equalsMoney(balance.actual.liabilities, money(0n))).toBe(true);
    expect(equalsMoney(balance.actual.equity, money(18000n, 100n))).toBe(true);
    expect(balance.actualBalanced).toBe(true);
  });

  it("builds monthly income, expense, assets, liabilities, net worth, income-expense and cash-flow chart series", () => {
    const accounts = [
      { guid: "bank", name: "Bank", account_type: "BANK" },
      { guid: "card", name: "Card", account_type: "CREDIT" },
      { guid: "sales", name: "Sales", account_type: "INCOME" },
      { guid: "rent", name: "Rent", account_type: "EXPENSE" },
    ];
    const splits = [
      {
        accountGuid: "bank",
        value: money(10000n, 100n),
        date: "2026-01-05",
        transactionGuid: "t1",
      },
      {
        accountGuid: "sales",
        value: money(-10000n, 100n),
        date: "2026-01-05",
        transactionGuid: "t1",
      },
      {
        accountGuid: "rent",
        value: money(2000n, 100n),
        date: "2026-02-05",
        transactionGuid: "t2",
      },
      {
        accountGuid: "bank",
        value: money(-2000n, 100n),
        date: "2026-02-05",
        transactionGuid: "t2",
      },
      // A credit-card purchase: increases the (raw negative) liability by 30.
      {
        accountGuid: "rent",
        value: money(3000n, 100n),
        date: "2026-02-10",
        transactionGuid: "t3",
      },
      {
        accountGuid: "card",
        value: money(-3000n, 100n),
        date: "2026-02-10",
        transactionGuid: "t3",
      },
    ];
    const income = chartReport(accounts, splits, {
      kind: "income",
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(
      income.points.map((point) => equalsMoney(point.value, money(10000n, 100n))),
    ).toEqual([true, false]);
    expect(equalsMoney(income.points[1]?.value ?? money(1n), money(0n))).toBe(true);
    expect(equalsMoney(income.total, money(10000n, 100n))).toBe(true);
    const netWorth = chartReport(accounts, splits, {
      kind: "net-worth",
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(
      equalsMoney(netWorth.points[0]?.value ?? money(0n), money(10000n, 100n)),
    ).toBe(true);
    expect(
      equalsMoney(netWorth.points[1]?.value ?? money(0n), money(5000n, 100n)),
    ).toBe(true);
    // Raw liabilities are credit-negative; display them positive.
    const liabilities = chartReport(accounts, splits, {
      kind: "liabilities",
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(
      equalsMoney(liabilities.points[1]?.value ?? money(0n), money(3000n, 100n)),
    ).toBe(true);
    const assets = chartReport(accounts, splits, {
      kind: "assets",
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(equalsMoney(assets.points[1]?.value ?? money(0n), money(8000n, 100n))).toBe(
      true,
    );
    const incomeExpense = chartReport(accounts, splits, {
      kind: "income-expense",
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(
      incomeExpense.points.map((point) =>
        equalsMoney(
          point.value,
          point.period === "2026-01" ? money(10000n, 100n) : money(-5000n, 100n),
        ),
      ),
    ).toEqual([true, true]);
    const cashFlow = chartReport(accounts, splits, {
      kind: "cash-flow",
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(
      cashFlow.points.map((point) =>
        equalsMoney(
          point.value,
          point.period === "2026-01" ? money(10000n, 100n) : money(-2000n, 100n),
        ),
      ),
    ).toEqual([true, true]);
  });
});
