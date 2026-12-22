// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure, DO-free report shaping for the second parity pass: desktop
 * GnuCash's Reconciliation Report, Budget Report and Future Scheduled
 * Transactions Summary. Kept separate from `reports.ts` so the original six
 * core reports stay easy to scan while these share the same exact-rational
 * `Money` and plain-row inputs.
 */

import {
  addMoney,
  daysBetween,
  effectiveScheduledSplitValue,
  equalsMoney,
  GncXmlError,
  type Money,
  money,
  negateMoney,
  nextInstance,
  subtractMoney,
  type XmlScheduledTransaction,
} from "@saldima/gnucash";
import type { ReportAccount, ReportPeriod, ReportSplit } from "./reports.ts";

function inPeriod(date: string, period: ReportPeriod): boolean {
  const day = date.slice(0, 10);
  if (period.from && day < period.from) return false;
  if (period.to && day > period.to) return false;
  return true;
}

// MARK: - Reconciliation report

export interface ReconciliationSummaryRow {
  readonly guid: string;
  readonly name: string;
  readonly accountType: string;
  readonly placeholder: boolean;
  /** All splits through asOf. */
  readonly balance: Money;
  /** Splits in c/y/f states (cleared or reconciled). */
  readonly cleared: Money;
  /** Splits in y/f states. */
  readonly reconciled: Money;
  /** Balance minus cleared (not yet cleared). */
  readonly uncleared: Money;
}

export interface ReconciliationSplitRow {
  readonly transactionGuid?: string | undefined;
  readonly date: string;
  readonly description: string;
  readonly num: string;
  readonly accountGuid: string;
  readonly account: string;
  readonly reconcileState: string;
  readonly reconcileDate: string | null;
  readonly debit: Money;
  readonly credit: Money;
  readonly runningBalance: Money;
  readonly clearedBalance: Money;
  readonly reconciledBalance: Money;
}

export interface ReconciliationReport {
  readonly asOf?: string;
  readonly selectedAccount: { readonly guid: string; readonly name: string } | null;
  readonly summary: readonly ReconciliationSummaryRow[];
  readonly rows: readonly ReconciliationSplitRow[];
  readonly endingBalance: Money;
  readonly clearedBalance: Money;
  readonly reconciledBalance: Money;
  readonly unreconciledBalance: Money;
}

/**
 * The account-by-account cleared/reconciled overview (when `accountGuid` is
 * omitted) or one account's register with running balance/cleared/reconciled
 * balances, through `asOf` inclusive. Reconcile states follow GnuCash's own
 * meaning: `n` not cleared, `c` cleared, `y` reconciled, `f` frozen/reconciled,
 * `v` void.
 */
export function reconciliationReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options: { readonly accountGuid?: string; readonly asOf?: string } = {},
): ReconciliationReport {
  const period: ReportPeriod = options.asOf ? { to: options.asOf } : {};
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const selectedAccount = options.accountGuid;
  if (selectedAccount !== undefined && !byGuid.has(selectedAccount)) {
    throw new GncXmlError(`unknown account_id "${selectedAccount}"`);
  }

  if (selectedAccount !== undefined) {
    const account = byGuid.get(selectedAccount);
    if (!account) throw new GncXmlError(`unknown account_id "${selectedAccount}"`);
    const ownSplits = splits
      .filter(
        (split) =>
          split.accountGuid === selectedAccount &&
          inPeriod(split.date, period) &&
          !split.voided,
      )
      .sort((left, right) => {
        if (left.date !== right.date) return left.date < right.date ? -1 : 1;
        const leftTx = left.transactionGuid ?? "";
        const rightTx = right.transactionGuid ?? "";
        return leftTx < rightTx ? -1 : leftTx > rightTx ? 1 : 0;
      });
    let balance = money(0n);
    let cleared = money(0n);
    let reconciled = money(0n);
    const rows: ReconciliationSplitRow[] = ownSplits.map((split) => {
      const state = split.reconcileState ?? "n";
      balance = addMoney(balance, split.value);
      if (state === "c" || state === "y" || state === "f") {
        cleared = addMoney(cleared, split.value);
      }
      if (state === "y" || state === "f") {
        reconciled = addMoney(reconciled, split.value);
      }
      return {
        transactionGuid: split.transactionGuid,
        date: split.date,
        description: split.description ?? "",
        num: split.transactionNum ?? "",
        accountGuid: split.accountGuid,
        account: account.name,
        reconcileState: state,
        reconcileDate: split.reconcileDate ?? null,
        debit: split.value.num > 0n ? split.value : money(0n),
        credit: split.value.num < 0n ? negateMoney(split.value) : money(0n),
        runningBalance: balance,
        clearedBalance: cleared,
        reconciledBalance: reconciled,
      };
    });
    const summary: ReconciliationSummaryRow[] = [
      {
        guid: account.guid,
        name: account.name,
        accountType: account.account_type,
        placeholder: Boolean(account.placeholder),
        balance,
        cleared,
        reconciled,
        uncleared: subtractMoney(balance, cleared),
      },
    ];
    return {
      ...(options.asOf !== undefined ? { asOf: options.asOf } : {}),
      selectedAccount: { guid: account.guid, name: account.name },
      summary,
      rows,
      endingBalance: balance,
      clearedBalance: cleared,
      reconciledBalance: reconciled,
      unreconciledBalance: subtractMoney(balance, cleared),
    };
  }

  const totalsByAccount = new Map<
    string,
    { balance: Money; cleared: Money; reconciled: Money }
  >();
  for (const split of splits) {
    if (!inPeriod(split.date, period) || split.voided) continue;
    const current = totalsByAccount.get(split.accountGuid) ?? {
      balance: money(0n),
      cleared: money(0n),
      reconciled: money(0n),
    };
    const state = split.reconcileState ?? "n";
    totalsByAccount.set(split.accountGuid, {
      balance: addMoney(current.balance, split.value),
      cleared:
        state === "c" || state === "y" || state === "f"
          ? addMoney(current.cleared, split.value)
          : current.cleared,
      reconciled:
        state === "y" || state === "f"
          ? addMoney(current.reconciled, split.value)
          : current.reconciled,
    });
  }
  const summary = [...totalsByAccount.entries()]
    .map(([guid, totals]) => {
      const account = byGuid.get(guid);
      return {
        guid,
        name: account?.name ?? "(unknown account)",
        accountType: account?.account_type ?? "",
        placeholder: Boolean(account?.placeholder),
        balance: totals.balance,
        cleared: totals.cleared,
        reconciled: totals.reconciled,
        uncleared: subtractMoney(totals.balance, totals.cleared),
      };
    })
    .sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
  return {
    ...(options.asOf !== undefined ? { asOf: options.asOf } : {}),
    selectedAccount: null,
    summary,
    rows: [],
    endingBalance: summary.reduce((sum, row) => addMoney(sum, row.balance), money(0n)),
    clearedBalance: summary.reduce((sum, row) => addMoney(sum, row.cleared), money(0n)),
    reconciledBalance: summary.reduce(
      (sum, row) => addMoney(sum, row.reconciled),
      money(0n),
    ),
    unreconciledBalance: summary.reduce(
      (sum, row) => addMoney(sum, row.uncleared),
      money(0n),
    ),
  };
}

// MARK: - Equity statement

export interface EquityStatementInput {
  readonly from?: string;
  readonly to?: string;
  /** Per-account cumulative balances before `from` (zero when `from` is omitted). */
  readonly beginningBalances: ReadonlyMap<string, Money>;
  /** Per-account cumulative balances at `to` (all-time when `to` is omitted). */
  readonly endingBalances: ReadonlyMap<string, Money>;
  /** Every split inside the reporting period (`from`..`to`), including closing entries. */
  readonly periodSplits: readonly ReportSplit[];
}

export interface EquityStatementRow {
  readonly guid: string;
  readonly name: string;
  readonly accountType: string;
  readonly beginning: Money;
  readonly contributions: Money;
  readonly withdrawals: Money;
  readonly netIncome: Money;
  readonly other: Money;
  readonly ending: Money;
}

export interface EquityStatementReport {
  readonly from?: string;
  readonly to?: string;
  readonly rows: readonly EquityStatementRow[];
  readonly retainedEarnings: EquityStatementRow;
  readonly totals: {
    readonly beginning: Money;
    readonly contributions: Money;
    readonly withdrawals: Money;
    readonly netIncome: Money;
    readonly other: Money;
    readonly ending: Money;
  };
  readonly balanced: boolean;
}

const ZERO = money(0n);

function equityRow(
  guid: string,
  name: string,
  accountType: string,
  beginning: Money,
  ending: Money,
  contributions: Money,
  withdrawals: Money,
  netIncome: Money,
): EquityStatementRow {
  const other = subtractMoney(
    subtractMoney(
      subtractMoney(addMoney(ending, withdrawals), beginning),
      contributions,
    ),
    netIncome,
  );
  return {
    guid,
    name,
    accountType,
    beginning,
    contributions,
    withdrawals,
    netIncome,
    other,
    ending,
  };
}

/**
 * Desktop GnuCash's Equity Statement: each equity account's opening balance,
 * contributions (credits), withdrawals (debits, positive), closing/other
 * transfers and ending balance, plus a Retained Earnings row reconciling
 * period net income (excluding closing entries) with cumulative
 * income/expense balances. All rows plus totals satisfy
 * `beginning + contributions - withdrawals + netIncome + other = ending`.
 */
export function equityStatement(
  accounts: readonly ReportAccount[],
  input: EquityStatementInput,
): EquityStatementReport {
  const typeByGuid = new Map(
    accounts.map((account) => [account.guid, account.account_type]),
  );
  const rows: EquityStatementRow[] = [];
  for (const account of accounts) {
    if (account.account_type !== "EQUITY") continue;
    const rawBeginning = input.beginningBalances.get(account.guid) ?? ZERO;
    const rawEnding = input.endingBalances.get(account.guid) ?? ZERO;
    let contributions = ZERO;
    let withdrawals = ZERO;
    for (const split of input.periodSplits) {
      if (split.accountGuid !== account.guid || split.voided || split.closing) continue;
      if (split.value.num < 0n)
        contributions = addMoney(contributions, negateMoney(split.value));
      else if (split.value.num > 0n) withdrawals = addMoney(withdrawals, split.value);
    }
    const beginning = negateMoney(rawBeginning);
    const ending = negateMoney(rawEnding);
    if (
      beginning.num === 0n &&
      ending.num === 0n &&
      contributions.num === 0n &&
      withdrawals.num === 0n
    ) {
      continue;
    }
    rows.push(
      equityRow(
        account.guid,
        account.name,
        account.account_type,
        beginning,
        ending,
        contributions,
        withdrawals,
        ZERO,
      ),
    );
  }
  rows.sort((left, right) =>
    left.name === right.name ? 0 : left.name < right.name ? -1 : 1,
  );

  let openingIncomeExpense = ZERO;
  let endingIncomeExpense = ZERO;
  for (const account of accounts) {
    if (account.account_type !== "INCOME" && account.account_type !== "EXPENSE") {
      continue;
    }
    openingIncomeExpense = addMoney(
      openingIncomeExpense,
      input.beginningBalances.get(account.guid) ?? ZERO,
    );
    endingIncomeExpense = addMoney(
      endingIncomeExpense,
      input.endingBalances.get(account.guid) ?? ZERO,
    );
  }
  let rawPeriodIncomeExpense = ZERO;
  for (const split of input.periodSplits) {
    const type = typeByGuid.get(split.accountGuid);
    if ((type !== "INCOME" && type !== "EXPENSE") || split.voided || split.closing) {
      continue;
    }
    rawPeriodIncomeExpense = addMoney(rawPeriodIncomeExpense, split.value);
  }
  const retainedBeginning = negateMoney(openingIncomeExpense);
  const retainedEnding = negateMoney(endingIncomeExpense);
  const netIncome = negateMoney(rawPeriodIncomeExpense);
  const retainedEarnings = equityRow(
    "",
    "Retained earnings",
    "RETAINED_EARNINGS",
    retainedBeginning,
    retainedEnding,
    ZERO,
    ZERO,
    netIncome,
  );

  let beginning = ZERO;
  let contributions = ZERO;
  let withdrawals = ZERO;
  let totalNetIncome = ZERO;
  let other = ZERO;
  let ending = ZERO;
  for (const row of [...rows, retainedEarnings]) {
    beginning = addMoney(beginning, row.beginning);
    contributions = addMoney(contributions, row.contributions);
    withdrawals = addMoney(withdrawals, row.withdrawals);
    totalNetIncome = addMoney(totalNetIncome, row.netIncome);
    other = addMoney(other, row.other);
    ending = addMoney(ending, row.ending);
  }
  const expectedEnding = addMoney(
    addMoney(
      subtractMoney(addMoney(beginning, contributions), withdrawals),
      totalNetIncome,
    ),
    other,
  );
  return {
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.to !== undefined ? { to: input.to } : {}),
    rows,
    retainedEarnings,
    totals: {
      beginning,
      contributions,
      withdrawals,
      netIncome: totalNetIncome,
      other,
      ending,
    },
    balanced: equalsMoney(ending, expectedEnding),
  };
}

// MARK: - Budget report

export interface BudgetReportPeriod {
  readonly index: number;
  readonly start: string;
  readonly end: string;
}

export interface BudgetReportCell {
  readonly budgeted: Money;
  readonly actual: Money;
  /** `budgeted - actual` (positive means under budget for an expense). */
  readonly difference: Money;
}

export interface BudgetReportRow {
  readonly guid: string;
  readonly name: string;
  readonly accountType: string;
  readonly placeholder: boolean;
  readonly cells: readonly BudgetReportCell[];
  readonly totalBudgeted: Money;
  readonly totalActual: Money;
  readonly totalDifference: Money;
}

export interface BudgetReport {
  readonly periods: readonly BudgetReportPeriod[];
  readonly rows: readonly BudgetReportRow[];
  readonly totalsByPeriod: readonly BudgetReportCell[];
  readonly totalBudgeted: Money;
  readonly totalActual: Money;
  readonly totalDifference: Money;
}

export interface BudgetCellInput {
  readonly budgeted: Money | null;
  readonly actual: Money;
}

/**
 * Desktop GnuCash's Budget Report shape: each account's budgeted amount,
 * live-computed actual and difference per period, plus row/total columns.
 * Accounts with no budgeted amount and no actual activity are omitted.
 */
export function budgetReport(
  accounts: readonly ReportAccount[],
  periods: readonly BudgetReportPeriod[],
  cellsByAccount: ReadonlyMap<string, readonly BudgetCellInput[]>,
): BudgetReport {
  const rows: BudgetReportRow[] = [];
  const totalsByPeriod: BudgetReportCell[] = periods.map(() => ({
    budgeted: money(0n),
    actual: money(0n),
    difference: money(0n),
  }));
  let totalBudgeted = money(0n);
  let totalActual = money(0n);
  let totalDifference = money(0n);
  for (const account of accounts) {
    const inputs = cellsByAccount.get(account.guid);
    if (!inputs) continue;
    const hasActivity = inputs.some(
      (cell) =>
        (cell.budgeted !== null && cell.budgeted.num !== 0n) || cell.actual.num !== 0n,
    );
    if (!hasActivity) continue;
    let rowBudget = money(0n);
    let rowActual = money(0n);
    let rowDifference = money(0n);
    const cells = periods.map((_period, index) => {
      const input = inputs[index] ?? { budgeted: null, actual: money(0n) };
      const budgeted = input.budgeted ?? money(0n);
      const difference = subtractMoney(budgeted, input.actual);
      rowBudget = addMoney(rowBudget, budgeted);
      rowActual = addMoney(rowActual, input.actual);
      rowDifference = addMoney(rowDifference, difference);
      const periodTotal = totalsByPeriod[index] as BudgetReportCell;
      totalsByPeriod[index] = {
        budgeted: addMoney(periodTotal.budgeted, budgeted),
        actual: addMoney(periodTotal.actual, input.actual),
        difference: addMoney(periodTotal.difference, difference),
      };
      return { budgeted, actual: input.actual, difference };
    });
    totalBudgeted = addMoney(totalBudgeted, rowBudget);
    totalActual = addMoney(totalActual, rowActual);
    totalDifference = addMoney(totalDifference, rowDifference);
    rows.push({
      guid: account.guid,
      name: account.name,
      accountType: account.account_type,
      placeholder: Boolean(account.placeholder),
      cells,
      totalBudgeted: rowBudget,
      totalActual: rowActual,
      totalDifference: rowDifference,
    });
  }
  rows.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  return {
    periods: [...periods],
    rows,
    totalsByPeriod,
    totalBudgeted,
    totalActual,
    totalDifference,
  };
}

// MARK: - Future Scheduled Transactions Summary

export interface FutureScheduledSplitRow {
  readonly accountGuid: string;
  readonly account: string;
  readonly amount: Money;
}

export interface FutureScheduledOccurrence {
  readonly scheduledTransactionGuid: string;
  readonly name: string;
  readonly description: string;
  readonly date: string;
  readonly splits: readonly FutureScheduledSplitRow[];
}

export interface FutureScheduledSummary {
  readonly from: string;
  readonly to: string;
  readonly occurrences: readonly FutureScheduledOccurrence[];
  readonly totalsByAccount: readonly {
    readonly accountGuid: string;
    readonly account: string;
    readonly total: Money;
  }[];
}

/**
 * Every enabled scheduled transaction occurrence in `[from, to]`, expanded
 * from its recurrence after the last posted/skipped instance and before its
 * end date/count, with each template split's account path and signed amount.
 */
export function futureScheduledTransactionsSummary(
  accounts: readonly ReportAccount[],
  schedules: readonly XmlScheduledTransaction[],
  options: { readonly from: string; readonly to: string },
): FutureScheduledSummary {
  const accountByGuid = new Map(accounts.map((account) => [account.guid, account]));
  const accountLabel = (guid: string): string =>
    accountByGuid.get(guid)?.name ??
    accounts.find((account) => account.guid === guid)?.name ??
    guid;
  const occurrences: FutureScheduledOccurrence[] = [];
  const totalsByAccount = new Map<string, Money>();
  for (const sx of [...schedules].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  )) {
    if (!sx.enabled) continue;
    if (sx.end && "occurrences" in sx.end && sx.instanceCount >= sx.end.occurrences) {
      continue;
    }
    let current = sx.lastOccurred ?? "0001-01-01";
    let generated = 0;
    for (let guard = 0; guard < 50_000; guard += 1) {
      const next = nextInstance(sx.recurrence, current);
      if (next === null) break;
      if (sx.end && "date" in sx.end && next > sx.end.date) break;
      if (next > options.to) break;
      if (sx.end && "occurrences" in sx.end) {
        if (sx.instanceCount + generated >= sx.end.occurrences) break;
      }
      if (next >= options.from) {
        const splits = sx.templateSplits.map((split) => {
          const label = accountLabel(split.accountGuid);
          const amount = effectiveScheduledSplitValue(split);
          totalsByAccount.set(
            split.accountGuid,
            addMoney(totalsByAccount.get(split.accountGuid) ?? money(0n), amount),
          );
          return {
            accountGuid: split.accountGuid,
            account: label,
            amount,
          };
        });
        occurrences.push({
          scheduledTransactionGuid: sx.guid,
          name: sx.name,
          description: sx.description,
          date: next,
          splits,
        });
        generated += 1;
      }
      current = next;
    }
  }
  occurrences.sort((left, right) => {
    if (left.date !== right.date) return left.date < right.date ? -1 : 1;
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  });
  return {
    from: options.from,
    to: options.to,
    occurrences,
    totalsByAccount: [...totalsByAccount.entries()]
      .map(([accountGuid, total]) => ({
        accountGuid,
        account: accountLabel(accountGuid),
        total,
      }))
      .sort((left, right) => (left.account < right.account ? -1 : 1)),
  };
}

// MARK: - A/R and A/P aging report

export interface AgingItemInput {
  readonly guid: string;
  readonly kind: "invoice" | "bill";
  readonly number: string;
  readonly party: string;
  /** Document date (`YYYY-MM-DD`). */
  readonly date: string;
  /** Due date derived from billing terms, or `null` to treat the document date as due. */
  readonly dueDate: string | null;
  readonly total: Money;
  /** Positive amount still outstanding; zero excludes the item from aging. */
  readonly outstanding: Money;
}

export interface AgingReportRow {
  readonly guid: string;
  readonly kind: "invoice" | "bill";
  readonly number: string;
  readonly party: string;
  readonly date: string;
  readonly dueDate: string;
  readonly total: Money;
  readonly paid: Money;
  readonly outstanding: Money;
  readonly current: Money;
  readonly days1To30: Money;
  readonly days31To60: Money;
  readonly days61To90: Money;
  readonly over90: Money;
}

export interface AgingReport {
  readonly asOf: string;
  readonly kind: "receivable" | "payable";
  readonly rows: readonly AgingReportRow[];
  readonly totals: {
    readonly total: Money;
    readonly paid: Money;
    readonly outstanding: Money;
    readonly current: Money;
    readonly days1To30: Money;
    readonly days31To60: Money;
    readonly days61To90: Money;
    readonly over90: Money;
  };
}

/**
 * Desktop GnuCash's Receivable/Payable Aging shape: each open invoice (A/R)
 * or bill (A/P) bucketed by how far past its due date `asOf` is -- current,
 * 1-30, 31-60, 61-90, and over 90 days -- with per-bucket totals.
 */
export function agingReport(
  items: readonly AgingItemInput[],
  kind: "receivable" | "payable",
  asOf: string,
): AgingReport {
  const zero = money(0n);
  let total = zero;
  let paidTotal = zero;
  let outstandingTotal = zero;
  let current = zero;
  let days1To30 = zero;
  let days31To60 = zero;
  let days61To90 = zero;
  let over90 = zero;
  const rows: AgingReportRow[] = [];
  for (const item of items) {
    if (item.kind !== (kind === "receivable" ? "invoice" : "bill")) continue;
    if (item.outstanding.num <= 0n) continue;
    const dueDate = item.dueDate ?? item.date;
    const asOfDay = asOf.slice(0, 10);
    const itemDate = item.date.slice(0, 10);
    let bucket: "current" | "days1To30" | "days31To60" | "days61To90" | "over90";
    if (asOfDay <= dueDate) {
      bucket = "current";
    } else {
      const overdue = daysBetween(dueDate, asOfDay);
      bucket =
        overdue <= 30
          ? "days1To30"
          : overdue <= 60
            ? "days31To60"
            : overdue <= 90
              ? "days61To90"
              : "over90";
    }
    const amount = item.outstanding;
    total = addMoney(total, item.total);
    const paid = subtractMoney(item.total, item.outstanding);
    paidTotal = addMoney(paidTotal, paid);
    outstandingTotal = addMoney(outstandingTotal, amount);
    if (bucket === "current") current = addMoney(current, amount);
    else if (bucket === "days1To30") days1To30 = addMoney(days1To30, amount);
    else if (bucket === "days31To60") days31To60 = addMoney(days31To60, amount);
    else if (bucket === "days61To90") days61To90 = addMoney(days61To90, amount);
    else over90 = addMoney(over90, amount);
    rows.push({
      guid: item.guid,
      kind: item.kind,
      number: item.number,
      party: item.party,
      date: itemDate,
      dueDate,
      total: item.total,
      paid,
      outstanding: amount,
      current: bucket === "current" ? amount : zero,
      days1To30: bucket === "days1To30" ? amount : zero,
      days31To60: bucket === "days31To60" ? amount : zero,
      days61To90: bucket === "days61To90" ? amount : zero,
      over90: bucket === "over90" ? amount : zero,
    });
  }
  rows.sort((left, right) =>
    left.party === right.party
      ? left.dueDate === right.dueDate
        ? left.number.localeCompare(right.number)
        : left.dueDate.localeCompare(right.dueDate)
      : left.party.localeCompare(right.party),
  );
  return {
    asOf,
    kind,
    rows,
    totals: {
      total,
      paid: paidTotal,
      outstanding: outstandingTotal,
      current,
      days1To30,
      days31To60,
      days61To90,
      over90,
    },
  };
}

// MARK: - Investment portfolio report

export interface PortfolioHoldingInput {
  readonly accountGuid: string;
  readonly account: string;
  readonly symbol: string;
  readonly units: Money;
  readonly bookValue: Money;
  readonly price: Money | null;
  readonly priceDate: string | null;
  readonly priceCurrency: string | null;
}

export interface PortfolioHoldingRow extends PortfolioHoldingInput {
  readonly marketValue: Money | null;
  readonly unrealizedGain: Money | null;
}

export interface PortfolioReport {
  readonly asOf: string;
  readonly currency: string;
  readonly holdings: readonly PortfolioHoldingRow[];
  readonly totalBookValue: Money;
  readonly totalMarketValue: Money;
  readonly totalUnrealizedGain: Money;
  readonly unpricedAccounts: number;
}

/**
 * Portfolio report over security accounts (Stock/Mutual Fund), valued from
 * the book's own Price Database nearest to `asOf` -- no online quotes.
 */
export function portfolioReport(
  holdings: readonly (PortfolioHoldingInput & { readonly marketValue: Money | null })[],
  options: { asOf: string; currency: string },
): PortfolioReport {
  const zero = money(0n);
  let totalBook = zero;
  let totalMarket = zero;
  let totalGain = zero;
  let unpriced = 0;
  const rows: PortfolioHoldingRow[] = holdings.map((holding) => {
    const marketValue = holding.marketValue;
    const gain =
      marketValue === null ? null : subtractMoney(marketValue, holding.bookValue);
    totalBook = addMoney(totalBook, holding.bookValue);
    if (marketValue !== null) totalMarket = addMoney(totalMarket, marketValue);
    else unpriced += 1;
    if (gain !== null) totalGain = addMoney(totalGain, gain);
    return { ...holding, marketValue, unrealizedGain: gain };
  });
  return {
    asOf: options.asOf,
    currency: options.currency,
    holdings: rows,
    totalBookValue: totalBook,
    totalMarketValue: totalMarket,
    totalUnrealizedGain: totalGain,
    unpricedAccounts: unpriced,
  };
}
