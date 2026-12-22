// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure, DO-free GnuCash parity reports added after the deep audit: General
 * Ledger, Average Balance, Sales Tax / GST / VAT summary, Customer /
 * Vendor / Employee / Job Summary, and the Budget Income Statement /
 * Budget Balance Sheet. Shared by the web pages and the MCP tools so both
 * surfaces always compute identical numbers.
 */

import {
  addDays,
  addMoney,
  divideMoney,
  type GncXmlDocument,
  GncXmlError,
  isAssetAccountType,
  isCashAccountType,
  isLiabilityAccountType,
  type Money,
  money,
  multiplyMoney,
  negateMoney,
  subtractMoney,
} from "@saldima/gnucash";
import type { BudgetReport } from "./report-extras.ts";
import type { ReportAccount, ReportPeriod, ReportSplit } from "./reports.ts";

const ZERO = money(0n);

function inPeriod(date: string, period?: ReportPeriod): boolean {
  const day = date.slice(0, 10);
  if (period?.from && day < period.from) return false;
  if (period?.to && day > period.to) return false;
  return true;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

// MARK: - General Ledger

export interface GeneralLedgerRow {
  readonly transactionGuid: string | undefined;
  readonly splitGuid: string | undefined;
  readonly date: string;
  readonly num: string;
  readonly description: string;
  readonly accountGuid: string;
  readonly account: string;
  readonly transferAccount: string;
  readonly debit: Money;
  readonly credit: Money;
  readonly runningBalance: Money;
}

export interface GeneralLedgerAccountSection {
  readonly guid: string;
  readonly name: string;
  readonly accountType: string;
  readonly placeholder: boolean;
  readonly openingBalance: Money;
  readonly endingBalance: Money;
  readonly totalDebits: Money;
  readonly totalCredits: Money;
  readonly rows: readonly GeneralLedgerRow[];
}

export interface GeneralLedgerReport {
  readonly from?: string;
  readonly to?: string;
  readonly accounts: readonly GeneralLedgerAccountSection[];
  readonly totalDebits: Money;
  readonly totalCredits: Money;
}

export interface GeneralLedgerOptions {
  readonly period?: ReportPeriod;
  readonly accountGuid?: string;
  readonly includeClosing?: boolean;
  readonly includeVoided?: boolean;
  /** Cumulative balance strictly before `period.from` per account; computed from `splits` when omitted. */
  readonly openingBalances?: ReadonlyMap<string, Money>;
}

/**
 * Desktop GnuCash's General Ledger report: every account with its opening
 * balance, in-period postings with debit/credit/running balance and a
 * transfer-account column, and its ending balance. Unlike Transaction
 * Report, which is flat across accounts, this groups rows by account.
 */
export function generalLedgerReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options: GeneralLedgerOptions = {},
): GeneralLedgerReport {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const selected = accounts
    .filter(
      (account) =>
        account.account_type !== "ROOT" &&
        (options.accountGuid === undefined || account.guid === options.accountGuid),
    )
    .sort((left, right) => compareText(left.name, right.name));
  if (options.accountGuid !== undefined && !byGuid.has(options.accountGuid)) {
    throw new GncXmlError(`unknown account_id "${options.accountGuid}"`);
  }
  const filtered = splits.filter(
    (split) =>
      inPeriod(split.date, options.period) &&
      (options.includeClosing || !split.closing) &&
      (options.includeVoided || !split.voided),
  );
  const byTransaction = new Map<string, ReportSplit[]>();
  let fallback = 0;
  for (const split of splits) {
    const key = split.transactionGuid ?? `__split_${fallback++}`;
    const list = byTransaction.get(key) ?? [];
    list.push(split);
    byTransaction.set(key, list);
  }

  const openingFor = (accountGuid: string): Money => {
    if (options.openingBalances) {
      return options.openingBalances.get(accountGuid) ?? ZERO;
    }
    const from = options.period?.from;
    if (!from) return ZERO;
    return splits
      .filter(
        (split) => split.accountGuid === accountGuid && split.date.slice(0, 10) < from,
      )
      .reduce((sum, split) => addMoney(sum, split.value), ZERO);
  };

  let totalDebits = ZERO;
  let totalCredits = ZERO;
  const sections: GeneralLedgerAccountSection[] = [];
  for (const account of selected) {
    const own = filtered
      .filter((split) => split.accountGuid === account.guid)
      .sort((left, right) => {
        if (left.date !== right.date) return left.date < right.date ? -1 : 1;
        const leftTx = left.transactionGuid ?? "";
        const rightTx = right.transactionGuid ?? "";
        if (leftTx !== rightTx) return leftTx < rightTx ? -1 : 1;
        return compareText(left.transactionGuid ?? "", right.transactionGuid ?? "");
      });
    const openingBalance = openingFor(account.guid);
    let running = openingBalance;
    let accountDebits = ZERO;
    let accountCredits = ZERO;
    const rows: GeneralLedgerRow[] = [];
    for (const split of own) {
      const debit = split.value.num > 0n ? split.value : ZERO;
      const credit = split.value.num < 0n ? negateMoney(split.value) : ZERO;
      running = addMoney(running, split.value);
      accountDebits = addMoney(accountDebits, debit);
      accountCredits = addMoney(accountCredits, credit);
      const siblings = (
        split.transactionGuid ? (byTransaction.get(split.transactionGuid) ?? []) : []
      )
        .filter(
          (candidate) =>
            candidate.accountGuid !== account.guid &&
            candidate.accountGuid !== split.accountGuid,
        )
        .map(
          (candidate) =>
            byGuid.get(candidate.accountGuid)?.name ?? candidate.accountGuid,
        );
      const transferAccount =
        siblings.length === 0
          ? ""
          : [...new Set(siblings)].sort(compareText).join(", ");
      rows.push({
        transactionGuid: split.transactionGuid,
        splitGuid: undefined,
        date: split.date,
        num: split.transactionNum ?? "",
        description: split.description ?? "",
        accountGuid: account.guid,
        account: account.name,
        transferAccount,
        debit,
        credit,
        runningBalance: running,
      });
    }
    totalDebits = addMoney(totalDebits, accountDebits);
    totalCredits = addMoney(totalCredits, accountCredits);
    sections.push({
      guid: account.guid,
      name: account.name,
      accountType: account.account_type,
      placeholder: Boolean(account.placeholder),
      openingBalance,
      endingBalance: running,
      totalDebits: accountDebits,
      totalCredits: accountCredits,
      rows,
    });
  }
  return {
    ...(options.period?.from ? { from: options.period.from } : {}),
    ...(options.period?.to ? { to: options.period.to } : {}),
    accounts: sections,
    totalDebits,
    totalCredits,
  };
}

// MARK: - Average Balance

export interface AverageBalanceRow {
  readonly guid: string;
  readonly name: string;
  readonly accountType: string;
  readonly placeholder: boolean;
  readonly openingBalance: Money;
  readonly averageBalance: Money;
  readonly endingBalance: Money;
}

export interface AverageBalanceReport {
  readonly from: string;
  readonly to: string;
  readonly days: number;
  readonly rows: readonly AverageBalanceRow[];
}

export interface AverageBalanceOptions {
  readonly from: string;
  readonly to: string;
  readonly accountGuid?: string;
  /** Cumulative balance strictly before `from` per account; computed/summed from `splits` when omitted. */
  readonly openingBalances?: ReadonlyMap<string, Money>;
}

/**
 * Time-weighted average daily balance per account over the inclusive
 * `[from, to]` range (desktop GnuCash's Average Balance report): sum each
 * day's ending balance, divide by the number of days. Exact rational
 * division, no rounding until display.
 */
export function averageBalanceReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options: AverageBalanceOptions,
): AverageBalanceReport {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(options.from) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(options.to)
  ) {
    throw new GncXmlError("from and to must be YYYY-MM-DD");
  }
  if (options.to < options.from) {
    throw new GncXmlError("to cannot be before from");
  }
  const dayCount: number[] = [];
  for (let day = options.from; day <= options.to; day = addDays(day, 1)) {
    dayCount.push(0);
  }
  const days = dayCount.length;
  const dayDivisor = money(BigInt(days));
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  if (options.accountGuid && !byGuid.has(options.accountGuid)) {
    throw new GncXmlError(`unknown account_id "${options.accountGuid}"`);
  }
  const selected = accounts
    .filter(
      (account) =>
        account.account_type !== "ROOT" &&
        (options.accountGuid === undefined || account.guid === options.accountGuid),
    )
    .sort((left, right) => compareText(left.name, right.name));
  const inRange = splits.filter(
    (split) =>
      split.date.slice(0, 10) >= options.from && split.date.slice(0, 10) <= options.to,
  );
  const rows: AverageBalanceRow[] = [];
  for (const account of selected) {
    const openingBalance =
      options.openingBalances?.get(account.guid) ??
      splits
        .filter(
          (split) =>
            split.accountGuid === account.guid &&
            split.date.slice(0, 10) < options.from,
        )
        .reduce((sum, split) => addMoney(sum, split.value), ZERO);
    const byDay = new Map<string, Money>();
    for (const split of inRange) {
      if (split.accountGuid !== account.guid) continue;
      const day = split.date.slice(0, 10);
      byDay.set(day, addMoney(byDay.get(day) ?? ZERO, split.value));
    }
    let running = openingBalance;
    let dailySum = ZERO;
    for (let day = options.from; day <= options.to; day = addDays(day, 1)) {
      running = addMoney(running, byDay.get(day) ?? ZERO);
      dailySum = addMoney(dailySum, running);
    }
    rows.push({
      guid: account.guid,
      name: account.name,
      accountType: account.account_type,
      placeholder: Boolean(account.placeholder),
      openingBalance,
      averageBalance: divideMoney(dailySum, dayDivisor),
      endingBalance: running,
    });
  }
  return { from: options.from, to: options.to, days, rows };
}

// MARK: - Sales tax / GST / VAT summary

export interface SalesTaxSummaryRow {
  readonly taxTableGuid: string;
  readonly taxTableName: string;
  readonly accountGuid: string;
  readonly accountName: string;
  readonly taxableSales: Money;
  readonly salesTax: Money;
  readonly taxablePurchases: Money;
  readonly purchaseTax: Money;
  readonly netTaxPayable: Money;
}

export interface SalesTaxSummaryReport {
  readonly from?: string;
  readonly to?: string;
  readonly rows: readonly SalesTaxSummaryRow[];
  readonly totals: {
    readonly taxableSales: Money;
    readonly salesTax: Money;
    readonly taxablePurchases: Money;
    readonly purchaseTax: Money;
    readonly netTaxPayable: Money;
  };
  readonly documentsWithoutTaxTable: number;
}

interface MutableTaxRow {
  taxTableGuid: string;
  taxTableName: string;
  accountGuid: string;
  accountName: string;
  taxableSales: Money;
  salesTax: Money;
  taxablePurchases: Money;
  purchaseTax: Money;
}

/**
 * GST/VAT/sales-tax summary over posted business documents. Customer/job
 * invoices and credit notes contribute sales (base + collected tax); vendor
 * bills, employee vouchers and their credit notes contribute purchases
 * (base + paid tax). Each tax table component is attributed to its own tax
 * account so net tax payable ties to the tax liability/asset accounts.
 */
export function salesTaxSummaryReport(
  document: GncXmlDocument,
  options: { readonly period?: ReportPeriod } = {},
): SalesTaxSummaryReport {
  const rows = new Map<string, MutableTaxRow>();
  let documentsWithoutTaxTable = 0;
  type EntryPricing = Parameters<GncXmlDocument["calculateEntryTotals"]>[0];
  const addEntry = (
    entry: EntryPricing,
    side: "sale" | "purchase",
    sign: 1 | -1,
  ): void => {
    if (!entry.taxable || !entry.taxTableGuid) return;
    const table = document.taxTable(entry.taxTableGuid);
    if (!table || table.entries.length === 0) return;
    const totals = document.calculateEntryTotals(entry);
    const byAccount = new Map<string, Money>();
    for (const component of totals.taxComponents) {
      byAccount.set(
        component.accountGuid,
        addMoney(byAccount.get(component.accountGuid) ?? ZERO, component.amount),
      );
    }
    for (const [accountGuid, rawTax] of byAccount) {
      const key = `${table.guid}:${accountGuid}`;
      const row =
        rows.get(key) ??
        ({
          taxTableGuid: table.guid,
          taxTableName: table.name,
          accountGuid,
          accountName: document.account(accountGuid)?.name ?? accountGuid,
          taxableSales: ZERO,
          salesTax: ZERO,
          taxablePurchases: ZERO,
          purchaseTax: ZERO,
        } satisfies MutableTaxRow);
      const amount = sign === 1 ? rawTax : negateMoney(rawTax);
      const base = sign === 1 ? totals.net : negateMoney(totals.net);
      if (side === "sale") {
        row.taxableSales = addMoney(row.taxableSales, base);
        row.salesTax = addMoney(row.salesTax, amount);
      } else {
        row.taxablePurchases = addMoney(row.taxablePurchases, base);
        row.purchaseTax = addMoney(row.purchaseTax, amount);
      }
      rows.set(key, row);
    }
  };

  for (const invoice of document.invoices()) {
    if (!invoice.datePosted) continue;
    if (!inPeriod(invoice.datePosted, options.period)) continue;
    const entries = document.invoiceEntries(invoice.guid);
    if (!entries.some((entry) => entry.taxable && entry.taxTableGuid)) {
      documentsWithoutTaxTable += 1;
      continue;
    }
    const sign = invoice.isCreditNote ? -1 : 1;
    for (const entry of entries) {
      addEntry(entry, "sale", sign);
    }
  }
  for (const bill of document.bills()) {
    if (!bill.datePosted) continue;
    if (!inPeriod(bill.datePosted, options.period)) continue;
    const entries = document.billEntries(bill.guid);
    if (!entries.some((entry) => entry.taxable && entry.taxTableGuid)) {
      documentsWithoutTaxTable += 1;
      continue;
    }
    const sign = bill.isCreditNote ? -1 : 1;
    for (const entry of entries) {
      addEntry(entry, "purchase", sign);
    }
  }

  let taxableSales = ZERO;
  let salesTax = ZERO;
  let taxablePurchases = ZERO;
  let purchaseTax = ZERO;
  const resultRows: SalesTaxSummaryRow[] = [...rows.values()]
    .map((row) => {
      taxableSales = addMoney(taxableSales, row.taxableSales);
      salesTax = addMoney(salesTax, row.salesTax);
      taxablePurchases = addMoney(taxablePurchases, row.taxablePurchases);
      purchaseTax = addMoney(purchaseTax, row.purchaseTax);
      return {
        ...row,
        netTaxPayable: subtractMoney(row.salesTax, row.purchaseTax),
      };
    })
    .sort((left, right) => {
      const tableOrder = compareText(left.taxTableName, right.taxTableName);
      return tableOrder !== 0
        ? tableOrder
        : compareText(left.accountName, right.accountName);
    });
  return {
    ...(options.period?.from ? { from: options.period.from } : {}),
    ...(options.period?.to ? { to: options.period.to } : {}),
    rows: resultRows,
    totals: {
      taxableSales,
      salesTax,
      taxablePurchases,
      purchaseTax,
      netTaxPayable: subtractMoney(salesTax, purchaseTax),
    },
    documentsWithoutTaxTable,
  };
}

// MARK: - Customer / Vendor / Employee / Job Summary

export type BusinessSummaryKind = "customer" | "vendor" | "employee" | "job";

export interface BusinessSummaryDocument {
  readonly guid: string;
  readonly number: string;
  readonly date: string;
  readonly type: string;
  readonly total: Money;
  readonly outstanding: Money;
}

export interface BusinessSummaryRow {
  readonly kind: BusinessSummaryKind;
  readonly ownerGuid: string;
  readonly name: string;
  readonly number: string;
  readonly email: string;
  readonly active: boolean;
  readonly documentCount: number;
  readonly total: Money;
  readonly paid: Money;
  readonly outstanding: Money;
  readonly documents: readonly BusinessSummaryDocument[];
}

export interface BusinessSummaryReport {
  readonly kind: BusinessSummaryKind;
  readonly from?: string;
  readonly to?: string;
  readonly rows: readonly BusinessSummaryRow[];
  readonly totals: {
    readonly documentCount: number;
    readonly total: Money;
    readonly paid: Money;
    readonly outstanding: Money;
  };
}

function businessDocumentTotal(
  document: GncXmlDocument,
  doc: { readonly guid: string },
  isBill: boolean,
): Money {
  const entries = isBill
    ? document.billEntries(doc.guid)
    : document.invoiceEntries(doc.guid);
  return entries.reduce(
    (sum, entry) => addMoney(sum, document.calculateEntryTotals(entry).total),
    ZERO,
  );
}

function businessDocumentOutstanding(
  document: GncXmlDocument,
  doc: {
    readonly guid: string;
    readonly datePosted: string | null;
    readonly isCreditNote: boolean;
    readonly postLotGuid: string | null;
    readonly postedTransactionGuid: string | null;
  },
  accountGuid: string | null,
  isBill: boolean,
): Money {
  if (!doc.datePosted) return ZERO;
  const total = businessDocumentTotal(document, doc, isBill);
  const signed = doc.isCreditNote ? negateMoney(total) : total;
  if (!doc.postLotGuid || !accountGuid) return signed;
  const raw = document.lotBalance(accountGuid, doc.postLotGuid);
  return isBill ? negateMoney(raw) : raw;
}

/**
 * Desktop GnuCash's Customer / Vendor / Employee / Job summary reports:
 * one row per owner with its posted documents in the period, total,
 * paid and outstanding amounts (outstanding from the real GnuCash lot
 * assignments).
 */
export function businessSummaryReport(
  document: GncXmlDocument,
  kind: BusinessSummaryKind,
  options: { readonly period?: ReportPeriod } = {},
): BusinessSummaryReport {
  const owners: Array<{
    guid: string;
    name: string;
    number: string;
    email: string;
    active: boolean;
  }> = [];
  if (kind === "customer") {
    for (const customer of document.customers()) {
      owners.push({
        guid: customer.guid,
        name: customer.name,
        number: customer.customerNumber,
        email: customer.email,
        active: customer.active,
      });
    }
  } else if (kind === "vendor") {
    for (const vendor of document.vendors()) {
      owners.push({
        guid: vendor.guid,
        name: vendor.name,
        number: vendor.vendorNumber,
        email: vendor.email,
        active: vendor.active,
      });
    }
  } else if (kind === "employee") {
    for (const employee of document.employees()) {
      owners.push({
        guid: employee.guid,
        name: employee.username,
        number: employee.employeeId,
        email: employee.email,
        active: employee.active,
      });
    }
  } else {
    for (const job of document.jobs()) {
      owners.push({
        guid: job.guid,
        name: job.name,
        number: job.jobNumber,
        email: job.reference,
        active: job.active,
      });
    }
  }
  const ownerType =
    kind === "customer"
      ? "gncCustomer"
      : kind === "vendor"
        ? "gncVendor"
        : kind === "employee"
          ? "gncEmployee"
          : "gncJob";
  const rows: BusinessSummaryRow[] = [];
  let totalDocumentCount = 0;
  let totalTotal = ZERO;
  let totalPaid = ZERO;
  let totalOutstanding = ZERO;
  for (const owner of owners) {
    const documents: BusinessSummaryDocument[] = [];
    let ownerTotal = ZERO;
    let ownerOutstanding = ZERO;
    const invoiceDocs = document
      .invoices()
      .filter(
        (invoice) =>
          invoice.ownerType === ownerType &&
          invoice.ownerGuid === owner.guid &&
          invoice.datePosted !== null &&
          inPeriod(invoice.datePosted, options.period),
      );
    const billDocs = document
      .bills()
      .filter(
        (bill) =>
          bill.ownerType === ownerType &&
          bill.ownerGuid === owner.guid &&
          bill.datePosted !== null &&
          inPeriod(bill.datePosted, options.period),
      );
    for (const invoice of invoiceDocs) {
      const total = businessDocumentTotal(document, invoice, false);
      const signed = invoice.isCreditNote ? negateMoney(total) : total;
      const outstanding = businessDocumentOutstanding(
        document,
        invoice,
        invoice.receivableAccountGuid,
        false,
      );
      ownerTotal = addMoney(ownerTotal, signed);
      ownerOutstanding = addMoney(ownerOutstanding, outstanding);
      documents.push({
        guid: invoice.guid,
        number: invoice.invoiceNumber,
        date: (invoice.datePosted ?? invoice.dateOpened).slice(0, 10),
        type: invoice.isCreditNote ? "Credit Note" : "Invoice",
        total: signed,
        outstanding,
      });
    }
    for (const bill of billDocs) {
      const total = businessDocumentTotal(document, bill, true);
      const signed = bill.isCreditNote ? negateMoney(total) : total;
      const outstanding = businessDocumentOutstanding(
        document,
        bill,
        bill.payableAccountGuid,
        true,
      );
      ownerTotal = addMoney(ownerTotal, signed);
      ownerOutstanding = addMoney(ownerOutstanding, outstanding);
      documents.push({
        guid: bill.guid,
        number: bill.billNumber,
        date: (bill.datePosted ?? bill.dateOpened).slice(0, 10),
        type: bill.isCreditNote
          ? "Vendor Credit"
          : kind === "employee"
            ? "Expense Voucher"
            : "Bill",
        total: signed,
        outstanding,
      });
    }
    if (documents.length === 0) continue;
    documents.sort((left, right) => {
      if (left.date !== right.date) return left.date < right.date ? -1 : 1;
      return compareText(left.number, right.number);
    });
    const paid = subtractMoney(ownerTotal, ownerOutstanding);
    rows.push({
      kind,
      ownerGuid: owner.guid,
      name: owner.name,
      number: owner.number,
      email: owner.email,
      active: owner.active,
      documentCount: documents.length,
      total: ownerTotal,
      paid,
      outstanding: ownerOutstanding,
      documents,
    });
    totalDocumentCount += documents.length;
    totalTotal = addMoney(totalTotal, ownerTotal);
    totalPaid = addMoney(totalPaid, paid);
    totalOutstanding = addMoney(totalOutstanding, ownerOutstanding);
  }
  rows.sort((left, right) => compareText(left.name, right.name));
  return {
    kind,
    ...(options.period?.from ? { from: options.period.from } : {}),
    ...(options.period?.to ? { to: options.period.to } : {}),
    rows,
    totals: {
      documentCount: totalDocumentCount,
      total: totalTotal,
      paid: totalPaid,
      outstanding: totalOutstanding,
    },
  };
}

// MARK: - Budget Income Statement / Budget Balance Sheet

export interface BudgetStatementRow {
  readonly guid: string;
  readonly name: string;
  readonly accountType: string;
  readonly actual: Money;
  readonly budgeted: Money;
  /** budgeted - actual */
  readonly variance: Money;
}

export interface BudgetIncomeStatementReport {
  readonly rows: readonly BudgetStatementRow[];
  readonly actual: {
    readonly revenue: Money;
    readonly expenses: Money;
    readonly netIncome: Money;
  };
  readonly budgeted: {
    readonly revenue: Money;
    readonly expenses: Money;
    readonly netIncome: Money;
  };
  readonly variance: {
    readonly revenue: Money;
    readonly expenses: Money;
    readonly netIncome: Money;
  };
}

export interface BudgetBalanceSheetReport {
  readonly rows: readonly BudgetStatementRow[];
  readonly actual: {
    readonly assets: Money;
    readonly liabilities: Money;
    readonly equity: Money;
  };
  readonly budgeted: {
    readonly assets: Money;
    readonly liabilities: Money;
    readonly equity: Money;
  };
  readonly variance: {
    readonly assets: Money;
    readonly liabilities: Money;
    readonly equity: Money;
  };
  readonly actualBalanced: boolean;
  readonly budgetedBalanced: boolean;
}

function budgetStatementRow(
  account: ReportAccount,
  actual: Money,
  budgeted: Money,
  sign: 1 | -1,
): BudgetStatementRow {
  const displayActual = sign === 1 ? actual : negateMoney(actual);
  const displayBudgeted = sign === 1 ? budgeted : negateMoney(budgeted);
  return {
    guid: account.guid,
    name: account.name,
    accountType: account.account_type,
    actual: displayActual,
    budgeted: displayBudgeted,
    variance: subtractMoney(displayBudgeted, displayActual),
  };
}

export function budgetIncomeStatement(
  report: BudgetReport,
  accounts: readonly ReportAccount[],
): BudgetIncomeStatementReport {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const rows: BudgetStatementRow[] = [];
  let actualRevenue = ZERO;
  let actualExpenses = ZERO;
  let budgetRevenue = ZERO;
  let budgetExpenses = ZERO;
  for (const row of report.rows) {
    const account = byGuid.get(row.guid);
    if (!account) continue;
    if (account.account_type !== "INCOME" && account.account_type !== "EXPENSE") {
      continue;
    }
    const sign = account.account_type === "INCOME" ? -1 : 1;
    const statementRow = budgetStatementRow(
      account,
      row.totalActual,
      row.totalBudgeted,
      sign,
    );
    rows.push(statementRow);
    if (account.account_type === "INCOME") {
      actualRevenue = addMoney(actualRevenue, statementRow.actual);
      budgetRevenue = addMoney(budgetRevenue, statementRow.budgeted);
    } else {
      actualExpenses = addMoney(actualExpenses, statementRow.actual);
      budgetExpenses = addMoney(budgetExpenses, statementRow.budgeted);
    }
  }
  rows.sort((left, right) => {
    if (left.accountType !== right.accountType) {
      return left.accountType === "INCOME" ? -1 : 1;
    }
    return compareText(left.name, right.name);
  });
  return {
    rows,
    actual: {
      revenue: actualRevenue,
      expenses: actualExpenses,
      netIncome: subtractMoney(actualRevenue, actualExpenses),
    },
    budgeted: {
      revenue: budgetRevenue,
      expenses: budgetExpenses,
      netIncome: subtractMoney(budgetRevenue, budgetExpenses),
    },
    variance: {
      revenue: subtractMoney(budgetRevenue, actualRevenue),
      expenses: subtractMoney(budgetExpenses, actualExpenses),
      netIncome: subtractMoney(
        subtractMoney(budgetRevenue, budgetExpenses),
        subtractMoney(actualRevenue, actualExpenses),
      ),
    },
  };
}

export function budgetBalanceSheet(
  report: BudgetReport,
  accounts: readonly ReportAccount[],
): BudgetBalanceSheetReport {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const rows: BudgetStatementRow[] = [];
  let actualAssets = ZERO;
  let actualLiabilities = ZERO;
  let actualEquity = ZERO;
  let budgetAssets = ZERO;
  let budgetLiabilities = ZERO;
  let budgetEquity = ZERO;
  let actualRetained = ZERO;
  let budgetRetained = ZERO;
  for (const row of report.rows) {
    const account = byGuid.get(row.guid);
    if (!account) continue;
    if (account.account_type === "INCOME" || account.account_type === "EXPENSE") {
      // Retained earnings in a balance sheet is -(income + expense) with
      // GnuCash's raw signed balances (income credit-negative).
      actualRetained = subtractMoney(actualRetained, row.totalActual);
      budgetRetained = subtractMoney(budgetRetained, row.totalBudgeted);
      continue;
    }
    let sign: 1 | -1;
    if (isAssetAccountType(account.account_type)) {
      sign = 1;
    } else if (
      isLiabilityAccountType(account.account_type) ||
      account.account_type === "EQUITY"
    ) {
      sign = -1;
    } else {
      continue;
    }
    const statementRow = budgetStatementRow(
      account,
      row.totalActual,
      row.totalBudgeted,
      sign,
    );
    rows.push(statementRow);
    if (sign === 1) {
      actualAssets = addMoney(actualAssets, statementRow.actual);
      budgetAssets = addMoney(budgetAssets, statementRow.budgeted);
    } else if (account.account_type === "EQUITY") {
      actualEquity = addMoney(actualEquity, statementRow.actual);
      budgetEquity = addMoney(budgetEquity, statementRow.budgeted);
    } else {
      actualLiabilities = addMoney(actualLiabilities, statementRow.actual);
      budgetLiabilities = addMoney(budgetLiabilities, statementRow.budgeted);
    }
  }
  actualEquity = addMoney(actualEquity, actualRetained);
  budgetEquity = addMoney(budgetEquity, budgetRetained);
  rows.sort((left, right) => compareText(left.name, right.name));
  const actualTotal = addMoney(actualLiabilities, actualEquity);
  const budgetTotal = addMoney(budgetLiabilities, budgetEquity);
  return {
    rows,
    actual: {
      assets: actualAssets,
      liabilities: actualLiabilities,
      equity: actualEquity,
    },
    budgeted: {
      assets: budgetAssets,
      liabilities: budgetLiabilities,
      equity: budgetEquity,
    },
    variance: {
      assets: subtractMoney(budgetAssets, actualAssets),
      liabilities: subtractMoney(budgetLiabilities, actualLiabilities),
      equity: subtractMoney(budgetEquity, actualEquity),
    },
    actualBalanced:
      actualAssets.num === actualTotal.num && actualAssets.denom === actualTotal.denom,
    budgetedBalanced:
      budgetAssets.num === budgetTotal.num && budgetAssets.denom === budgetTotal.denom,
  };
}

// MARK: - Charts (pure data for the built-in Income / Expense / Net Worth charts)

export interface ChartSeriesPoint {
  readonly period: string;
  readonly start: string;
  readonly end: string;
  readonly value: Money;
}

export type ChartKind =
  | "income"
  | "expense"
  | "net-worth"
  | "assets"
  | "liabilities"
  | "income-expense"
  | "cash-flow"
  | "income-by-weekday"
  | "expense-by-weekday";

export interface ChartReport {
  readonly kind: ChartKind;
  readonly from: string;
  readonly to: string;
  readonly points: readonly ChartSeriesPoint[];
  readonly total: Money;
}

function monthRanges(
  from: string,
  to: string,
): Array<{ period: string; start: string; end: string }> {
  const ranges: Array<{ period: string; start: string; end: string }> = [];
  let year = Number(from.slice(0, 4));
  let month = Number(from.slice(5, 7));
  const toYear = Number(to.slice(0, 4));
  const toMonth = Number(to.slice(5, 7));
  while (year < toYear || (year === toYear && month <= toMonth)) {
    const start = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const end = addDays(
      `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01`,
      -1,
    );
    ranges.push({
      period: start.slice(0, 7),
      start,
      end: end > to ? to : end,
    });
    year = nextYear;
    month = nextMonth;
  }
  return ranges;
}

/**
 * Monthly series for GnuCash's built-in chart reports: Income, Expense,
 * Assets, Liabilities, Net Worth, Income/Expense and Cash Flow. Income and
 * expense are period flows (income sign-flipped positive, expenses positive);
 * assets, liabilities, net worth and cash are month-end balances; liabilities
 * are displayed positive (credit-normal accounts sign-flipped).
 */
export function chartReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options: {
    readonly kind: ChartKind;
    readonly from: string;
    readonly to: string;
  },
): ChartReport {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(options.from) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(options.to)
  ) {
    throw new GncXmlError("from and to must be YYYY-MM-DD");
  }
  if (options.to < options.from) throw new GncXmlError("to cannot be before from");
  const typeByGuid = new Map(
    accounts.map((account) => [account.guid, account.account_type]),
  );
  if (options.kind === "income-by-weekday" || options.kind === "expense-by-weekday") {
    const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const totals = weekdayNames.map(() => money(0n));
    for (const split of splits) {
      if (split.voided || split.closing) continue;
      const day = split.date.slice(0, 10);
      if (day < options.from || day > options.to) continue;
      const type = typeByGuid.get(split.accountGuid);
      const wanted = options.kind === "income-by-weekday" ? "INCOME" : "EXPENSE";
      if (type !== wanted) continue;
      const [y, m, d] = day.split("-").map(Number);
      const days = Math.floor(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) / 86_400_000);
      const weekday = (((days + 4) % 7) + 7) % 7;
      const current = totals[weekday] ?? money(0n);
      totals[weekday] =
        options.kind === "income-by-weekday"
          ? subtractMoney(current, split.value)
          : addMoney(current, split.value);
    }
    const total = totals.reduce((sum, value) => addMoney(sum, value), money(0n));
    return {
      kind: options.kind,
      from: options.from,
      to: options.to,
      points: weekdayNames.map((name, index) => ({
        period: name,
        start: options.from,
        end: options.to,
        value: totals[index] ?? money(0n),
      })),
      total,
    };
  }
  const monthList = monthRanges(options.from, options.to);
  const isAsset = (type: string | undefined): boolean =>
    type !== undefined && isAssetAccountType(type);
  const isLiability = (type: string | undefined): boolean =>
    type !== undefined && isLiabilityAccountType(type);
  const isCash = (type: string | undefined): boolean =>
    type !== undefined && isCashAccountType(type);
  const isBalanceKind =
    options.kind === "net-worth" ||
    options.kind === "assets" ||
    options.kind === "liabilities";
  const points: ChartSeriesPoint[] = [];
  let total = ZERO;
  for (const range of monthList) {
    let value = ZERO;
    for (const split of splits) {
      if (split.voided || split.closing) continue;
      const day = split.date.slice(0, 10);
      const type = typeByGuid.get(split.accountGuid);
      if (isBalanceKind) {
        if (day > range.end) continue;
        if (options.kind === "assets") {
          if (isAsset(type)) value = addMoney(value, split.value);
        } else if (options.kind === "liabilities") {
          if (isLiability(type)) value = subtractMoney(value, split.value);
        } else if (isAsset(type) || isLiability(type)) {
          // Raw liability balances are credit-negative, so asset + liability
          // raw is assets minus liabilities (the real net worth).
          value = addMoney(value, split.value);
        }
      } else if (day >= range.start && day <= range.end) {
        if (options.kind === "income" && type === "INCOME") {
          value = subtractMoney(value, split.value);
        } else if (options.kind === "expense" && type === "EXPENSE") {
          value = addMoney(value, split.value);
        } else if (
          options.kind === "income-expense" &&
          (type === "INCOME" || type === "EXPENSE")
        ) {
          // Income raw is credit-negative; subtracting both (income flips
          // positive, expense subtracts) gives revenue minus expenses.
          value = subtractMoney(value, split.value);
        } else if (options.kind === "cash-flow" && isCash(type)) {
          value = addMoney(value, split.value);
        }
      }
    }
    if (isBalanceKind) {
      // Month-end balance, not a flow: total is the final point below.
      total = value;
    } else {
      total = addMoney(total, value);
    }
    points.push({
      period: range.period,
      start: range.start,
      end: range.end,
      value,
    });
  }
  if (isBalanceKind) {
    total =
      points.length > 0 ? (points[points.length - 1] as ChartSeriesPoint).value : ZERO;
  }
  return {
    kind: options.kind,
    from: options.from,
    to: options.to,
    points,
    total,
  };
}

// MARK: - Capital Gains report (lot-based)

export interface CapitalGainsRow {
  readonly accountGuid: string;
  readonly accountName: string;
  readonly symbol: string;
  readonly lotGuid: string;
  readonly title: string;
  readonly acquiredQuantity: Money;
  readonly soldQuantity: Money;
  readonly remainingQuantity: Money;
  readonly costBasis: Money;
  readonly proceeds: Money;
  readonly realizedGain: Money;
}

export interface CapitalGainsReport {
  readonly from?: string;
  readonly to?: string;
  readonly rows: readonly CapitalGainsRow[];
  readonly totals: {
    readonly costBasis: Money;
    readonly proceeds: Money;
    readonly realizedGain: Money;
  };
}

/**
 * Desktop GnuCash-style lot-based Capital Gains report over Stock/Mutual
 * Fund accounts: for each lot, purchases (positive quantities, including
 * zero-value stock-split share additions) establish average cost per unit;
 * sales in the period produce proceeds and realized gain/loss (proceeds -
 * average-cost basis of the units sold).
 */
export function capitalGainsReport(
  document: GncXmlDocument,
  options: { readonly period?: ReportPeriod } = {},
): CapitalGainsReport {
  const securityAccounts = document
    .accounts()
    .filter((account) => account.type === "STOCK" || account.type === "MUTUAL");
  const accountByGuid = new Map(
    securityAccounts.map((account) => [account.guid, account]),
  );
  const lots = document.lots();
  const lotKey = (accountGuid: string, lotGuid: string) => `${accountGuid}:${lotGuid}`;
  interface LotEvent {
    readonly accountGuid: string;
    readonly lotGuid: string;
    readonly date: string;
    readonly transactionGuid: string;
    readonly order: number;
    readonly quantity: Money;
    readonly value: Money;
  }
  const eventsByLot = new Map<string, LotEvent[]>();
  const { transactions } = document.transactionsMatching({
    ...(options.period?.to !== undefined ? { to: options.period.to } : {}),
  });
  for (const transaction of transactions) {
    if (transaction.voided) continue;
    const day = transaction.datePosted.slice(0, 10);
    for (const [order, split] of transaction.splits.entries()) {
      if (!accountByGuid.has(split.accountGuid) || !split.lotGuid) continue;
      const key = lotKey(split.accountGuid, split.lotGuid);
      const list = eventsByLot.get(key) ?? [];
      list.push({
        accountGuid: split.accountGuid,
        lotGuid: split.lotGuid,
        date: day,
        transactionGuid: transaction.guid,
        order,
        quantity: split.quantity,
        value: split.value,
      });
      eventsByLot.set(key, list);
    }
  }
  let totalCostBasis = ZERO;
  let totalProceeds = ZERO;
  let totalGain = ZERO;
  const rows: CapitalGainsRow[] = [];
  for (const [key, lotEvents] of eventsByLot) {
    lotEvents.sort((left, right) => {
      if (left.date !== right.date) return left.date < right.date ? -1 : 1;
      if (left.transactionGuid !== right.transactionGuid) {
        return left.transactionGuid < right.transactionGuid ? -1 : 1;
      }
      return left.order - right.order;
    });
    const first = lotEvents[0];
    if (!first) continue;
    const lot = lots.find(
      (candidate) =>
        candidate.accountGuid === first.accountGuid && candidate.guid === first.lotGuid,
    );
    let holdingQty = ZERO;
    let holdingCost = ZERO;
    let acquired = ZERO;
    let sold = ZERO;
    let proceeds = ZERO;
    let costBasis = ZERO;
    let realized = ZERO;
    for (const event of lotEvents) {
      if (event.quantity.num > 0n) {
        // Acquisitions (including zero-value stock-split share additions).
        holdingQty = addMoney(holdingQty, event.quantity);
        holdingCost = addMoney(holdingCost, event.value);
        acquired = addMoney(acquired, event.quantity);
      } else if (event.quantity.num < 0n) {
        const soldUnits = negateMoney(event.quantity);
        const averageCost =
          holdingQty.num === 0n ? ZERO : divideMoney(holdingCost, holdingQty);
        const saleBasis = multiplyMoney(averageCost, soldUnits);
        holdingQty = subtractMoney(holdingQty, soldUnits);
        holdingCost = subtractMoney(holdingCost, saleBasis);
        if (inPeriod(event.date, options.period)) {
          // Sell value is negative on the security account: proceeds are the
          // positive cash received (offset by decreases in value).
          const saleProceeds = negateMoney(event.value);
          sold = addMoney(sold, soldUnits);
          proceeds = addMoney(proceeds, saleProceeds);
          costBasis = addMoney(costBasis, saleBasis);
          realized = addMoney(realized, subtractMoney(saleProceeds, saleBasis));
        }
      }
    }
    const hasOpenPosition = acquired.num !== 0n || holdingQty.num !== 0n;
    if (sold.num === 0n && !hasOpenPosition && acquired.num === 0n) continue;
    if (sold.num === 0n && holdingQty.num === 0n) continue;
    const account = accountByGuid.get(first.accountGuid);
    totalCostBasis = addMoney(totalCostBasis, costBasis);
    totalProceeds = addMoney(totalProceeds, proceeds);
    totalGain = addMoney(totalGain, realized);
    rows.push({
      accountGuid: first.accountGuid,
      accountName: account?.name ?? first.accountGuid,
      symbol: account?.commodity?.id ?? account?.name ?? "",
      lotGuid: first.lotGuid,
      title: lot?.title ?? "",
      acquiredQuantity: acquired,
      soldQuantity: sold,
      remainingQuantity: holdingQty,
      costBasis,
      proceeds,
      realizedGain: realized,
    });
    void key;
  }
  rows.sort((left, right) => {
    const accountOrder = compareText(left.accountName, right.accountName);
    return accountOrder !== 0 ? accountOrder : compareText(left.title, right.title);
  });
  return {
    ...(options.period?.from ? { from: options.period.from } : {}),
    ...(options.period?.to ? { to: options.period.to } : {}),
    rows,
    totals: {
      costBasis: totalCostBasis,
      proceeds: totalProceeds,
      realizedGain: totalGain,
    },
  };
}
