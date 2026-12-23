// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure report shaping for GnuCash's General Journal, pie charts, Income and
 * GST Statement, Custom Multicolumn Report and Dashboard. Shares the exact
 * `Money` arithmetic and plain `ReportAccount`/`ReportSplit` inputs used by
 * the rest of the report engine (see `reports.ts`), so every view and MCP
 * tool renders identical numbers.
 */

import {
  addMoney,
  equalsMoney,
  GncXmlError,
  isAssetAccountType,
  isCashAccountType,
  isLiabilityAccountType,
  type Money,
  money,
  negateMoney,
  subtractMoney,
} from "@saldima/gnucash";
import { chartReport } from "./parity-reports.ts";
import {
  accountSummary,
  balanceSheet,
  cashFlowStatement,
  incomeStatement,
  type ReportAccount,
  type ReportPeriod,
  type ReportSplit,
  trialBalance,
} from "./reports.ts";

function inPeriod(date: string, period?: ReportPeriod): boolean {
  if (!period) return true;
  const day = date.slice(0, 10);
  if (period.from && day < period.from) return false;
  if (period.to && day > period.to) return false;
  return true;
}

const sortByDateThenGuid = (left: ReportSplit, right: ReportSplit): number => {
  if (left.date !== right.date) return left.date < right.date ? -1 : 1;
  const leftTx = left.transactionGuid ?? "";
  const rightTx = right.transactionGuid ?? "";
  return leftTx < rightTx ? -1 : leftTx > rightTx ? 1 : 0;
};

// MARK: - General Journal

export interface GeneralJournalRow {
  readonly transactionGuid?: string | undefined;
  readonly date: string;
  readonly num: string;
  readonly description: string;
  readonly accountGuid: string;
  readonly accountName: string;
  readonly memo: string;
  readonly debit: Money;
  readonly credit: Money;
}

export interface GeneralJournalReport {
  readonly rows: readonly GeneralJournalRow[];
  readonly totals: {
    readonly debit: Money;
    readonly credit: Money;
    readonly balanced: boolean;
  };
}

/**
 * Desktop GnuCash's General Journal: every transaction's splits in date
 * order with account, debit and credit columns (transaction description and
 * check number repeated on each split, like GnuCash's printed journal).
 * Voided transactions are excluded; closing entries are included because
 * the journal is the complete record of posted entries.
 */
export function generalJournalReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options: {
    readonly period?: ReportPeriod;
    readonly includeVoided?: boolean;
  } = {},
): GeneralJournalReport {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const filtered = splits
    .filter(
      (split) =>
        inPeriod(split.date, options.period) &&
        (options.includeVoided || !split.voided),
    )
    .map((split, index) => ({ split, index }))
    .sort((left, right) => {
      const byDate = sortByDateThenGuid(left.split, right.split);
      return byDate !== 0 ? byDate : left.index - right.index;
    });
  let debit = money(0n);
  let credit = money(0n);
  const rows: GeneralJournalRow[] = [];
  for (const { split } of filtered) {
    const debitPart = split.value.num > 0n ? split.value : money(0n);
    const creditPart = split.value.num < 0n ? negateMoney(split.value) : money(0n);
    debit = addMoney(debit, debitPart);
    credit = addMoney(credit, creditPart);
    rows.push({
      transactionGuid: split.transactionGuid,
      date: split.date.slice(0, 10),
      num: split.transactionNum ?? "",
      description: split.description ?? "",
      accountGuid: split.accountGuid,
      accountName: byGuid.get(split.accountGuid)?.name ?? "(unknown account)",
      memo: split.memo ?? "",
      debit: debitPart,
      credit: creditPart,
    });
  }
  return {
    rows,
    totals: { debit, credit, balanced: equalsMoney(debit, credit) },
  };
}

// MARK: - Pie charts

export type PieChartKind =
  | "assets-pie"
  | "liabilities-pie"
  | "security-pie"
  | "income-pie"
  | "expense-pie"
  | "income-by-weekday-pie"
  | "expense-by-weekday-pie";

export interface PieChartSlice {
  readonly label: string;
  readonly accountGuid: string;
  readonly value: Money;
}

export interface PieChartReport {
  readonly kind: PieChartKind;
  readonly slices: readonly PieChartSlice[];
  readonly total: Money;
}

/**
 * Desktop GnuCash's pie charts: Assets/Liabilities/Income/Expense show each
 * matching account's balance, and Security shows each security's value from
 * the caller's price database valuation (`securityValues`, falling back to
 * the account's ledger value when omitted).
 */
export function pieChartReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options: {
    readonly kind: PieChartKind;
    readonly asOf?: string;
    readonly from?: string;
    readonly to?: string;
    readonly securityValues?: ReadonlyMap<string, Money>;
  },
): PieChartReport {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const totals = new Map<string, Money>();
  const add = (guid: string, value: Money): void => {
    totals.set(guid, addMoney(totals.get(guid) ?? money(0n), value));
  };
  const asOf = options.asOf ?? options.to;
  if (
    options.kind === "income-by-weekday-pie" ||
    options.kind === "expense-by-weekday-pie"
  ) {
    const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const totalsByDay = weekdayNames.map(() => money(0n));
    const period: ReportPeriod = {
      ...(options.from ? { from: options.from } : {}),
      ...(options.to ? { to: options.to } : {}),
    };
    const wanted = options.kind === "income-by-weekday-pie" ? "INCOME" : "EXPENSE";
    for (const split of splits) {
      if (split.voided || split.closing || !inPeriod(split.date, period)) continue;
      const account = byGuid.get(split.accountGuid);
      if (!account || account.account_type !== wanted) continue;
      const day = split.date.slice(0, 10);
      const [y, m, d] = day.split("-").map(Number);
      const days = Math.floor(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) / 86_400_000);
      const weekday = (((days + 4) % 7) + 7) % 7;
      const current = totalsByDay[weekday] ?? money(0n);
      totalsByDay[weekday] =
        options.kind === "income-by-weekday-pie"
          ? subtractMoney(current, split.value)
          : addMoney(current, split.value);
    }
    const weekdaySlices: PieChartSlice[] = weekdayNames
      .map((label, index) => ({
        label,
        accountGuid: "",
        value: totalsByDay[index] ?? money(0n),
      }))
      .filter((slice) => slice.value.num !== 0n);
    const weekdayTotal = weekdaySlices.reduce(
      (sum, slice) => addMoney(sum, slice.value),
      money(0n),
    );
    return { kind: options.kind, slices: weekdaySlices, total: weekdayTotal };
  }
  if (options.kind === "assets-pie" || options.kind === "liabilities-pie") {
    const period = asOf ? { to: asOf } : undefined;
    for (const split of splits) {
      if (split.voided || !inPeriod(split.date, period)) continue;
      const account = byGuid.get(split.accountGuid);
      if (!account) continue;
      if (options.kind === "assets-pie" && isAssetAccountType(account.account_type)) {
        add(split.accountGuid, split.value);
      } else if (
        options.kind === "liabilities-pie" &&
        isLiabilityAccountType(account.account_type)
      ) {
        add(split.accountGuid, negateMoney(split.value));
      }
    }
  } else if (options.kind === "income-pie" || options.kind === "expense-pie") {
    const period: ReportPeriod = {
      ...(options.from ? { from: options.from } : {}),
      ...(options.to ? { to: options.to } : {}),
    };
    for (const split of splits) {
      if (split.voided || split.closing || !inPeriod(split.date, period)) continue;
      const account = byGuid.get(split.accountGuid);
      if (!account) continue;
      if (options.kind === "income-pie" && account.account_type === "INCOME") {
        add(split.accountGuid, negateMoney(split.value));
      } else if (options.kind === "expense-pie" && account.account_type === "EXPENSE") {
        add(split.accountGuid, split.value);
      }
    }
  } else if (options.securityValues) {
    for (const [guid, value] of options.securityValues) {
      if (value.num !== 0n) add(guid, value);
    }
  } else {
    const period = asOf ? { to: asOf } : undefined;
    for (const split of splits) {
      if (split.voided || !inPeriod(split.date, period)) continue;
      const account = byGuid.get(split.accountGuid);
      if (
        account &&
        (account.account_type === "STOCK" || account.account_type === "MUTUAL")
      ) {
        add(split.accountGuid, split.value);
      }
    }
  }
  const slices: PieChartSlice[] = [...totals.entries()]
    .filter(([, value]) => value.num !== 0n)
    .map(([guid, value]) => ({
      label: byGuid.get(guid)?.name ?? "(unknown account)",
      accountGuid: guid,
      value,
    }))
    .sort((left, right) => {
      const leftNum = left.value.num < 0n ? -left.value.num : left.value.num;
      const rightNum = right.value.num < 0n ? -right.value.num : right.value.num;
      if (leftNum !== rightNum) return leftNum > rightNum ? -1 : 1;
      return left.label < right.label ? -1 : left.label > right.label ? 1 : 0;
    });
  const total = slices.reduce((sum, slice) => addMoney(sum, slice.value), money(0n));
  return { kind: options.kind, slices, total };
}

// MARK: - Income and GST Statement

export interface IncomeGstRow {
  readonly transactionGuid?: string | undefined;
  readonly date: string;
  readonly description: string;
  readonly totalSales: Money;
  readonly netSales: Money;
  readonly taxOnSales: Money;
  readonly totalPurchases: Money;
  readonly netPurchases: Money;
  readonly taxOnPurchases: Money;
}

export interface IncomeGstStatementReport {
  readonly rows: readonly IncomeGstRow[];
  readonly totals: {
    readonly totalSales: Money;
    readonly netSales: Money;
    readonly taxOnSales: Money;
    readonly totalPurchases: Money;
    readonly netPurchases: Money;
    readonly taxOnPurchases: Money;
  };
}

const TAX_ACCOUNT_NAME = /(gst|vat|hst|sales tax|tax collected|tax paid|purchase tax)/i;

function isTaxAccount(account: ReportAccount, explicit?: ReadonlySet<string>): boolean {
  if (explicit) return explicit.has(account.guid);
  return (
    (account.account_type === "LIABILITY" || account.account_type === "ASSET") &&
    TAX_ACCOUNT_NAME.test(account.name)
  );
}

/**
 * Desktop GnuCash's Income and GST Statement (Australia/GST-style): one row
 * per transaction with Net Sales (Income accounts), Tax on Sales
 * (GST/VAT liability collections), Total Sales, Net Purchases (Expense
 * accounts), Tax on Purchases (GST/VAT asset payments) and Total Purchases.
 * `taxAccountGuids` selects the tax accounts explicitly; when omitted,
 * liability/asset accounts with a GST/VAT/HST/sales-tax name are used.
 */
export function incomeGstStatementReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options: {
    readonly period?: ReportPeriod;
    readonly taxAccountGuids?: readonly string[];
  } = {},
): IncomeGstStatementReport {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const explicitTax = options.taxAccountGuids
    ? new Set(options.taxAccountGuids)
    : undefined;
  interface MutableRow {
    transactionGuid?: string | undefined;
    date: string;
    description: string;
    order: number;
    netSales: Money;
    taxOnSales: Money;
    netPurchases: Money;
    taxOnPurchases: Money;
  }
  const rowsByKey = new Map<string, MutableRow>();
  let fallback = 0;
  splits.forEach((split) => {
    if (split.voided || split.closing || !inPeriod(split.date, options.period)) return;
    const account = byGuid.get(split.accountGuid);
    if (!account) return;
    const key = split.transactionGuid ?? `__row_${fallback++}`;
    let row = rowsByKey.get(key);
    if (!row) {
      row = {
        transactionGuid: split.transactionGuid,
        date: split.date.slice(0, 10),
        description: split.description ?? "",
        order: rowsByKey.size,
        netSales: money(0n),
        taxOnSales: money(0n),
        netPurchases: money(0n),
        taxOnPurchases: money(0n),
      };
      rowsByKey.set(key, row);
    }
    if (isTaxAccount(account, explicitTax)) {
      if (split.value.num < 0n) {
        row.taxOnSales = addMoney(row.taxOnSales, negateMoney(split.value));
      } else {
        row.taxOnPurchases = addMoney(row.taxOnPurchases, split.value);
      }
    } else if (account.account_type === "INCOME") {
      row.netSales = addMoney(row.netSales, negateMoney(split.value));
    } else if (account.account_type === "EXPENSE") {
      row.netPurchases = addMoney(row.netPurchases, split.value);
    }
  });
  const rows: IncomeGstRow[] = [...rowsByKey.values()]
    .map((row) => ({
      transactionGuid: row.transactionGuid,
      date: row.date,
      description: row.description,
      totalSales: addMoney(row.netSales, row.taxOnSales),
      netSales: row.netSales,
      taxOnSales: row.taxOnSales,
      totalPurchases: addMoney(row.netPurchases, row.taxOnPurchases),
      netPurchases: row.netPurchases,
      taxOnPurchases: row.taxOnPurchases,
      order: row.order,
    }))
    .filter(
      (row) =>
        row.totalSales.num !== 0n ||
        row.totalPurchases.num !== 0n ||
        row.netSales.num !== 0n ||
        row.netPurchases.num !== 0n ||
        row.taxOnSales.num !== 0n ||
        row.taxOnPurchases.num !== 0n,
    )
    .sort((left, right) => {
      if (left.date !== right.date) return left.date < right.date ? -1 : 1;
      return left.order - right.order;
    })
    .map(({ order: _order, ...row }) => row);
  const totals = rows.reduce(
    (sum, row) => ({
      totalSales: addMoney(sum.totalSales, row.totalSales),
      netSales: addMoney(sum.netSales, row.netSales),
      taxOnSales: addMoney(sum.taxOnSales, row.taxOnSales),
      totalPurchases: addMoney(sum.totalPurchases, row.totalPurchases),
      netPurchases: addMoney(sum.netPurchases, row.netPurchases),
      taxOnPurchases: addMoney(sum.taxOnPurchases, row.taxOnPurchases),
    }),
    {
      totalSales: money(0n),
      netSales: money(0n),
      taxOnSales: money(0n),
      totalPurchases: money(0n),
      netPurchases: money(0n),
      taxOnPurchases: money(0n),
    },
  );
  return { rows, totals };
}

// MARK: - Custom Multicolumn report and Dashboard

export const CUSTOM_REPORT_KEYS = [
  "balance-sheet",
  "income-statement",
  "trial-balance",
  "cash-flow",
  "account-summary",
  "net-worth-chart",
  "income-expense-chart",
] as const;
export type CustomReportKey = (typeof CUSTOM_REPORT_KEYS)[number];

export interface CustomReportSection {
  readonly key: CustomReportKey;
  readonly title: string;
  readonly rows?: ReadonlyArray<{ readonly label: string; readonly value: Money }>;
  readonly series?: ReadonlyArray<{
    readonly period: string;
    readonly start: string;
    readonly end: string;
    readonly value: Money;
  }>;
}

export interface CustomMulticolumnReport {
  readonly from: string;
  readonly to: string;
  readonly reports: readonly CustomReportKey[];
  readonly sections: readonly CustomReportSection[];
}

const CUSTOM_REPORT_TITLES: Readonly<Record<CustomReportKey, string>> = {
  "balance-sheet": "Balance Sheet",
  "income-statement": "Income Statement",
  "trial-balance": "Trial Balance",
  "cash-flow": "Cash Flow Statement",
  "account-summary": "Account Summary",
  "net-worth-chart": "Net Worth Chart",
  "income-expense-chart": "Income / Expense Chart",
};

export function customMulticolumnReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options: {
    readonly from: string;
    readonly to: string;
    readonly reports: readonly string[];
  },
): CustomMulticolumnReport {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(options.from) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(options.to)
  ) {
    throw new GncXmlError("from and to must be YYYY-MM-DD");
  }
  if (options.to < options.from) throw new GncXmlError("to cannot be before from");
  const reports: CustomReportKey[] = [];
  for (const raw of options.reports) {
    if (!(CUSTOM_REPORT_KEYS as readonly string[]).includes(raw)) {
      throw new GncXmlError(
        `Unknown multicolumn report "${raw}"; choose from ${CUSTOM_REPORT_KEYS.join(", ")}`,
      );
    }
    if (!reports.includes(raw as CustomReportKey)) reports.push(raw as CustomReportKey);
  }
  if (reports.length === 0) {
    throw new GncXmlError("Choose at least one report for the multicolumn view.");
  }
  const period: ReportPeriod = { from: options.from, to: options.to };
  const effectiveSplits = splits.filter((split) => !split.voided);
  const sections = reports.map((key): CustomReportSection => {
    const title = CUSTOM_REPORT_TITLES[key];
    if (key === "balance-sheet") {
      const sheet = balanceSheet(accounts, effectiveSplits, options.to);
      return {
        key,
        title,
        rows: [
          { label: "Total assets", value: sheet.assets },
          { label: "Total liabilities", value: sheet.liabilities },
          { label: "Equity", value: sheet.equity },
          { label: "Retained earnings", value: sheet.retainedEarnings },
        ],
      };
    }
    if (key === "income-statement") {
      const statement = incomeStatement(accounts, effectiveSplits, period);
      return {
        key,
        title,
        rows: [
          { label: "Total revenue", value: statement.revenue },
          { label: "Total expenses", value: statement.expenses },
          { label: "Net income", value: statement.netIncome },
        ],
      };
    }
    if (key === "trial-balance") {
      const report = trialBalance(accounts, effectiveSplits, options.to);
      return {
        key,
        title,
        rows: [
          { label: "Total debits", value: report.totalDebits },
          { label: "Total credits", value: report.totalCredits },
        ],
      };
    }
    if (key === "cash-flow") {
      const report = cashFlowStatement(accounts, effectiveSplits, period);
      return {
        key,
        title,
        rows: [
          { label: "Cash in", value: report.cashIn },
          { label: "Cash out", value: report.cashOut },
          { label: "Net change", value: report.netChange },
          { label: "Ending cash", value: report.endingCash },
        ],
      };
    }
    if (key === "account-summary") {
      const report = accountSummary(accounts, effectiveSplits, period);
      const totals = [...report.totalsByType.entries()]
        .filter(([, value]) => value.num !== 0n)
        .map(([type, value]) => ({ label: type, value }));
      return { key, title, rows: totals };
    }
    const kind = key === "net-worth-chart" ? "net-worth" : "income-expense";
    const chart = chartReport(accounts, effectiveSplits, {
      kind,
      from: options.from,
      to: options.to,
    });
    return {
      key,
      title,
      series: chart.points.map((point) => ({
        period: point.period,
        start: point.start,
        end: point.end,
        value: point.value,
      })),
    };
  });
  return { from: options.from, to: options.to, reports, sections };
}

export interface DashboardMetric {
  readonly key:
    | "net-worth"
    | "assets"
    | "liabilities"
    | "income"
    | "expenses"
    | "net-income"
    | "cash";
  readonly label: string;
  readonly value: Money;
}

export interface DashboardReport {
  readonly asOf: string;
  readonly from: string;
  readonly to: string;
  readonly metrics: readonly DashboardMetric[];
  readonly topExpenses: ReadonlyArray<{
    readonly accountGuid: string;
    readonly label: string;
    readonly value: Money;
  }>;
  readonly recentTransactions: ReadonlyArray<{
    readonly transactionGuid?: string | undefined;
    readonly date: string;
    readonly description: string;
    readonly num: string;
    readonly amount: Money;
  }>;
}

/** The data behind the GnuCash-style Dashboard / Welcome Sample Report. */
export function dashboardReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options: {
    readonly asOf: string;
    readonly from: string;
    readonly to: string;
  },
): DashboardReport {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const effectiveSplits = splits.filter((split) => !split.voided);
  const sheet = balanceSheet(accounts, effectiveSplits, options.asOf);
  const statement = incomeStatement(accounts, effectiveSplits, {
    from: options.from,
    to: options.to,
  });
  let cash = money(0n);
  const expenseByAccount = new Map<string, Money>();
  const txByGuid = new Map<
    string,
    { date: string; description: string; num: string; amount: Money; order: number }
  >();
  let fallbackOrder = 0;
  for (const split of splits) {
    if (split.voided) continue;
    if (split.date.slice(0, 10) <= options.asOf) {
      const account = byGuid.get(split.accountGuid);
      if (account && isCashAccountType(account.account_type)) {
        cash = addMoney(cash, split.value);
      }
    }
    if (
      split.closing ||
      !inPeriod(split.date, { from: options.from, to: options.to })
    ) {
      continue;
    }
    const account = byGuid.get(split.accountGuid);
    if (account?.account_type === "EXPENSE") {
      expenseByAccount.set(
        split.accountGuid,
        addMoney(expenseByAccount.get(split.accountGuid) ?? money(0n), split.value),
      );
    }
    const key = split.transactionGuid ?? `__tx_${fallbackOrder++}`;
    let tx = txByGuid.get(key);
    if (!tx) {
      tx = {
        date: split.date.slice(0, 10),
        description: split.description ?? "",
        num: split.transactionNum ?? "",
        amount: money(0n),
        order: txByGuid.size,
      };
      txByGuid.set(key, tx);
    }
    if (split.value.num > 0n) tx.amount = addMoney(tx.amount, split.value);
  }
  const netWorth = subtractMoney(sheet.assets, sheet.liabilities);
  const metrics: DashboardMetric[] = [
    { key: "net-worth", label: "Net worth", value: netWorth },
    { key: "assets", label: "Assets", value: sheet.assets },
    { key: "liabilities", label: "Liabilities", value: sheet.liabilities },
    { key: "income", label: "Income", value: statement.revenue },
    { key: "expenses", label: "Expenses", value: statement.expenses },
    { key: "net-income", label: "Net income", value: statement.netIncome },
    { key: "cash", label: "Cash", value: cash },
  ];
  const topExpenses = [...expenseByAccount.entries()]
    .filter(([, value]) => value.num > 0n)
    .map(([guid, value]) => ({
      accountGuid: guid,
      label: byGuid.get(guid)?.name ?? "(unknown account)",
      value,
    }))
    .sort((left, right) => {
      if (left.value.num !== right.value.num)
        return left.value.num > right.value.num ? -1 : 1;
      return left.label < right.label ? -1 : left.label > right.label ? 1 : 0;
    })
    .slice(0, 5);
  const recentTransactions = [...txByGuid.values()]
    .sort((left, right) => {
      if (left.date !== right.date) return left.date > right.date ? -1 : 1;
      return left.order - right.order;
    })
    .slice(0, 10)
    .map((tx) => ({
      date: tx.date,
      description: tx.description,
      num: tx.num,
      amount: tx.amount,
    }));
  return {
    asOf: options.asOf,
    from: options.from,
    to: options.to,
    metrics,
    topExpenses,
    recentTransactions,
  };
}
