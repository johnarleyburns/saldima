// SPDX-License-Identifier: AGPL-3.0-only

import { equalsMoney, money } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  customMulticolumnReport,
  dashboardReport,
  generalJournalReport,
  incomeGstStatementReport,
  pieChartReport,
} from "./report-suite.ts";
import type { ReportAccount, ReportSplit } from "./reports.ts";

const accounts: ReportAccount[] = [
  {
    guid: "bank",
    name: "Checking",
    account_type: "BANK",
    parent_guid: null,
    placeholder: false,
  },
  {
    guid: "equip",
    name: "Equipment",
    account_type: "ASSET",
    parent_guid: null,
    placeholder: false,
  },
  {
    guid: "loan",
    name: "Loan",
    account_type: "LIABILITY",
    parent_guid: null,
    placeholder: false,
  },
  {
    guid: "equity",
    name: "Equity",
    account_type: "EQUITY",
    parent_guid: null,
    placeholder: false,
  },
  {
    guid: "sales",
    name: "Sales",
    account_type: "INCOME",
    parent_guid: null,
    placeholder: false,
  },
  {
    guid: "rent",
    name: "Rent",
    account_type: "EXPENSE",
    parent_guid: null,
    placeholder: false,
  },
  {
    guid: "gst-sales",
    name: "GST Collected",
    account_type: "LIABILITY",
    parent_guid: null,
    placeholder: false,
  },
  {
    guid: "gst-buy",
    name: "GST Paid",
    account_type: "ASSET",
    parent_guid: null,
    placeholder: false,
  },
];

function split(
  transactionGuid: string,
  accountGuid: string,
  value: string,
  date: string,
  description: string,
  extra: Partial<ReportSplit> = {},
): ReportSplit {
  const [num, denom] = value.split("/");
  return {
    accountGuid,
    value: money(BigInt(num ?? "0"), BigInt(denom ?? "1")),
    date,
    transactionGuid,
    description,
    ...extra,
  };
}

const splits: ReportSplit[] = [
  // Equipment purchase funded by equity.
  split("t1", "equip", "500/1", "2026-01-02", "Equipment", {
    transactionNum: "1",
    memo: "buy",
  }),
  split("t1", "equity", "-500/1", "2026-01-02", "Equipment", {
    transactionNum: "1",
    memo: "buy",
  }),
  // Sale 1000 + 50 GST, cash 1050.
  split("t2", "bank", "1050/1", "2026-01-10", "Sale", { transactionNum: "S-1" }),
  split("t2", "sales", "-1000/1", "2026-01-10", "Sale", { transactionNum: "S-1" }),
  split("t2", "gst-sales", "-50/1", "2026-01-10", "Sale", { transactionNum: "S-1" }),
  // Purchase 400 + 20 GST, cash -420.
  split("t3", "rent", "400/1", "2026-01-15", "Purchase", { transactionNum: "P-1" }),
  split("t3", "gst-buy", "20/1", "2026-01-15", "Purchase", { transactionNum: "P-1" }),
  split("t3", "bank", "-420/1", "2026-01-15", "Purchase", { transactionNum: "P-1" }),
  // January rent payment (expense).
  split("t4", "rent", "100/1", "2026-01-20", "January rent"),
  split("t4", "bank", "-100/1", "2026-01-20", "January rent"),
  // Voided sale should not appear.
  split("t5", "bank", "999/1", "2026-01-25", "Voided", { voided: true }),
  split("t5", "sales", "-999/1", "2026-01-25", "Voided", { voided: true }),
];

describe("report suite additions", () => {
  it("builds a printable General Journal with debit/credit totals", () => {
    const report = generalJournalReport(accounts, splits, {
      period: { from: "2026-01-01", to: "2026-01-31" },
    });
    expect(report.rows.length).toBe(10);
    expect(report.rows[0]).toMatchObject({
      date: "2026-01-02",
      num: "1",
      description: "Equipment",
      accountName: "Equipment",
      memo: "buy",
    });
    expect(equalsMoney(report.rows[0]?.debit ?? money(0n), money(500n))).toBe(true);
    expect(equalsMoney(report.rows[1]?.credit ?? money(0n), money(500n))).toBe(true);
    expect(report.totals.balanced).toBe(true);
    expect(equalsMoney(report.totals.debit, report.totals.credit)).toBe(true);
    expect(equalsMoney(report.totals.debit, money(2070n))).toBe(true);
  });

  it("builds pie chart slices for assets, liabilities, income, expenses and securities", () => {
    const assets = pieChartReport(accounts, splits, {
      kind: "assets-pie",
      asOf: "2026-01-31",
    });
    expect(assets.slices.map((s) => s.label)).toEqual(
      expect.arrayContaining(["Checking", "Equipment"]),
    );
    expect(equalsMoney(assets.total, money(1050n))).toBe(true);
    const liabilities = pieChartReport(accounts, splits, {
      kind: "liabilities-pie",
      asOf: "2026-01-31",
    });
    expect(liabilities.slices).toEqual([
      { label: "GST Collected", accountGuid: "gst-sales", value: money(50n) },
    ]);
    expect(equalsMoney(liabilities.total, money(50n))).toBe(true);
    const income = pieChartReport(accounts, splits, {
      kind: "income-pie",
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(income.slices[0]).toMatchObject({ label: "Sales", accountGuid: "sales" });
    expect(equalsMoney(income.total, money(1000n))).toBe(true);
    const expense = pieChartReport(accounts, splits, {
      kind: "expense-pie",
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(expense.slices[0]).toMatchObject({ label: "Rent", accountGuid: "rent" });
    expect(equalsMoney(expense.total, money(500n))).toBe(true);
    const securities = pieChartReport(accounts, splits, {
      kind: "security-pie",
      asOf: "2026-01-31",
      securityValues: new Map([["equip", money(750n)]]),
    });
    expect(securities.slices).toEqual([
      { label: "Equipment", accountGuid: "equip", value: money(750n) },
    ]);
    expect(equalsMoney(securities.total, money(750n))).toBe(true);
  });

  it("builds the Income and GST Statement per transaction with totals", () => {
    const report = incomeGstStatementReport(accounts, splits, {
      period: { from: "2026-01-01", to: "2026-01-31" },
    });
    expect(report.rows).toHaveLength(3);
    const sale = report.rows.find((row) => row.description === "Sale");
    expect(sale).toMatchObject({
      date: "2026-01-10",
      netSales: money(1000n),
      taxOnSales: money(50n),
      totalSales: money(1050n),
      netPurchases: money(0n),
      taxOnPurchases: money(0n),
      totalPurchases: money(0n),
    });
    const purchase = report.rows.find((row) => row.description === "Purchase");
    expect(purchase).toMatchObject({
      netSales: money(0n),
      totalSales: money(0n),
      netPurchases: money(400n),
      taxOnPurchases: money(20n),
      totalPurchases: money(420n),
    });
    expect(report.totals).toMatchObject({
      totalSales: money(1050n),
      netSales: money(1000n),
      taxOnSales: money(50n),
      totalPurchases: money(520n),
      netPurchases: money(500n),
      taxOnPurchases: money(20n),
    });
  });

  it("builds custom multicolumn sections and the dashboard summary", () => {
    const multi = customMulticolumnReport(accounts, splits, {
      from: "2026-01-01",
      to: "2026-01-31",
      reports: ["balance-sheet", "income-statement", "net-worth-chart"],
    });
    expect(multi.sections.map((section) => section.key)).toEqual([
      "balance-sheet",
      "income-statement",
      "net-worth-chart",
    ]);
    const balance = multi.sections[0];
    expect(balance?.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Total assets", value: money(1050n) }),
        expect.objectContaining({ label: "Total liabilities", value: money(50n) }),
      ]),
    );
    const income = multi.sections[1];
    expect(income?.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Total revenue", value: money(1000n) }),
        expect.objectContaining({ label: "Total expenses", value: money(500n) }),
        expect.objectContaining({ label: "Net income", value: money(500n) }),
      ]),
    );
    expect(multi.sections[2]?.series).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ period: "2026-01", value: money(1000n) }),
      ]),
    );
    expect(() =>
      customMulticolumnReport(accounts, splits, {
        from: "2026-01-01",
        to: "2026-01-31",
        reports: ["bogus"],
      }),
    ).toThrow();

    const dashboard = dashboardReport(accounts, splits, {
      asOf: "2026-01-31",
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(dashboard.metrics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "net-worth",
          label: "Net worth",
          value: money(1000n),
        }),
        expect.objectContaining({
          key: "assets",
          label: "Assets",
          value: money(1050n),
        }),
        expect.objectContaining({
          key: "liabilities",
          label: "Liabilities",
          value: money(50n),
        }),
        expect.objectContaining({
          key: "income",
          label: "Income",
          value: money(1000n),
        }),
        expect.objectContaining({
          key: "expenses",
          label: "Expenses",
          value: money(500n),
        }),
        expect.objectContaining({
          key: "net-income",
          label: "Net income",
          value: money(500n),
        }),
        expect.objectContaining({ key: "cash", label: "Cash", value: money(530n) }),
      ]),
    );
    expect(dashboard.recentTransactions.map((tx) => tx.description)).toEqual(
      expect.arrayContaining(["Sale", "Purchase", "January rent", "Equipment"]),
    );
    expect(dashboard.topExpenses[0]).toMatchObject({
      label: "Rent",
      value: money(500n),
    });
  });
});
