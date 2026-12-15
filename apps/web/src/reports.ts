// SPDX-License-Identifier: AGPL-3.0-only

import { addMoney, type Money, money, negateMoney } from "@saldima/gnucash";

export interface ReportAccount {
  readonly guid: string;
  readonly name: string;
  readonly account_type: string;
  /** `null`/absent for a root account. Optional so existing callers need not change. */
  readonly parent_guid?: string | null;
  /**
   * A placeholder account can never receive a posting (see
   * `docs/spec/INTERFACE.md` section 3), so its register is always empty --
   * report row-rendering uses this to skip the register drill-down link a
   * real leaf account gets. Optional, defaulting to "not a placeholder", so
   * existing callers that don't carry this flag need not change.
   */
  readonly placeholder?: boolean;
}

export interface ReportSplit {
  readonly accountGuid: string;
  readonly value: Money;
  /** The owning transaction's posted date, `YYYY-MM-DD...`; used to filter by period. */
  readonly date: string;
  /**
   * The owning transaction's guid. Optional (existing callers that only need
   * per-account totals never set it); required for any report that needs to
   * see a transaction's other splits, e.g. {@linkcode cashFlowStatement}.
   */
  readonly transactionGuid?: string | undefined;
  /** The owning transaction's description. Used by {@linkcode transactionReport}. */
  readonly description?: string | undefined;
  /**
   * The split's own memo (distinct from the transaction-level description
   * above). Optional, defaulting to absent, so existing callers that don't
   * carry this need not change; used by {@linkcode transactionReport} for
   * the general-ledger CSV/XLSX export's Memo column.
   */
  readonly memo?: string | undefined;
}

export interface ReportPeriod {
  /** Inclusive; omit for no lower bound. */
  readonly from?: string;
  /** Inclusive; omit for no upper bound. */
  readonly to?: string;
}

function inPeriod(date: string, period: ReportPeriod | undefined): boolean {
  if (!period) return true;
  const day = date.slice(0, 10);
  if (period.from && day < period.from) return false;
  if (period.to && day > period.to) return false;
  return true;
}

export interface TrialBalanceReport {
  readonly rows: ReadonlyArray<{
    guid: string;
    name: string;
    type: string;
    debit: Money;
    credit: Money;
    placeholder: boolean;
  }>;
  readonly totalDebits: Money;
  readonly totalCredits: Money;
  readonly balanced: boolean;
}

export interface BalanceSheetReport {
  readonly assets: Money;
  readonly liabilities: Money;
  readonly equity: Money;
  readonly retainedEarnings: Money;
  readonly total: Money;
  readonly balanced: boolean;
}

export interface IncomeStatementRow {
  readonly name: string;
  readonly type: "INCOME" | "EXPENSE";
  /** Always positive -- revenue's raw (credit-normal) balance is sign-flipped, same convention as `revenue` itself. */
  readonly amount: Money;
}

export interface IncomeStatementReport {
  readonly revenue: Money;
  readonly expenses: Money;
  readonly netIncome: Money;
  /** Every non-zero revenue/expense account active in the period, revenue accounts first, alphabetical within each. */
  readonly rows: readonly IncomeStatementRow[];
}

const ASSETS = new Set(["ASSET", "BANK", "CASH", "RECEIVABLE"]);
const LIABILITIES = new Set(["LIABILITY", "CREDIT", "PAYABLE"]);

function balances(
  splits: readonly ReportSplit[],
  period?: ReportPeriod,
): Map<string, Money> {
  const totals = new Map<string, Money>();
  for (const split of splits) {
    if (!inPeriod(split.date, period)) continue;
    totals.set(
      split.accountGuid,
      addMoney(totals.get(split.accountGuid) ?? money(0n), split.value),
    );
  }
  return totals;
}

/**
 * As of a single date (defaults to no bound, i.e. "now"): cumulative
 * balances since the book's inception, the same semantics as desktop
 * GnuCash's own Trial Balance report.
 */
export function trialBalance(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  asOf?: string,
): TrialBalanceReport {
  const totals = balances(splits, asOf ? { to: asOf } : undefined);
  const rows: TrialBalanceReport["rows"][number][] = [];
  let totalDebits = money(0n);
  let totalCredits = money(0n);
  for (const account of accounts) {
    const balance = totals.get(account.guid) ?? money(0n);
    if (balance.num === 0n) continue;
    const debit = balance.num > 0n ? balance : money(0n);
    const credit = balance.num < 0n ? negateMoney(balance) : money(0n);
    rows.push({
      guid: account.guid,
      name: account.name,
      type: account.account_type,
      debit,
      credit,
      placeholder: Boolean(account.placeholder),
    });
    totalDebits = addMoney(totalDebits, debit);
    totalCredits = addMoney(totalCredits, credit);
  }
  return {
    rows,
    totalDebits,
    totalCredits,
    balanced:
      totalDebits.num === totalCredits.num && totalDebits.denom === totalCredits.denom,
  };
}

/**
 * As of a single date (defaults to no bound, i.e. "now"): a balance sheet
 * is always a snapshot, never a range, matching desktop GnuCash.
 */
export function balanceSheet(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  asOf?: string,
): BalanceSheetReport {
  const totals = balances(splits, asOf ? { to: asOf } : undefined);
  let assets = money(0n);
  let liabilities = money(0n);
  let equity = money(0n);
  let income = money(0n);
  let expense = money(0n);
  for (const account of accounts) {
    const balance = totals.get(account.guid) ?? money(0n);
    if (ASSETS.has(account.account_type)) assets = addMoney(assets, balance);
    else if (LIABILITIES.has(account.account_type))
      liabilities = addMoney(liabilities, balance);
    else if (account.account_type === "EQUITY") equity = addMoney(equity, balance);
    else if (account.account_type === "INCOME") income = addMoney(income, balance);
    else if (account.account_type === "EXPENSE") expense = addMoney(expense, balance);
  }
  const retained = negateMoney(addMoney(income, expense));
  const total = addMoney(
    addMoney(negateMoney(liabilities), negateMoney(equity)),
    retained,
  );
  return {
    assets,
    liabilities: negateMoney(liabilities),
    equity: negateMoney(equity),
    retainedEarnings: retained,
    total,
    balanced: assets.num === total.num && assets.denom === total.denom,
  };
}

/**
 * Revenue and expense activity during a period (defaults to no bound, i.e.
 * every transaction ever posted): a profit & loss statement is always a
 * range, never a single-date snapshot, matching desktop GnuCash.
 */
export function incomeStatement(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  period?: ReportPeriod,
): IncomeStatementReport {
  const totals = balances(splits, period);
  let revenue = money(0n);
  let expenses = money(0n);
  const incomeRows: IncomeStatementRow[] = [];
  const expenseRows: IncomeStatementRow[] = [];
  for (const account of accounts) {
    const balance = totals.get(account.guid) ?? money(0n);
    if (balance.num === 0n) continue;
    if (account.account_type === "INCOME") {
      const amount = negateMoney(balance);
      revenue = addMoney(revenue, amount);
      incomeRows.push({ name: account.name, type: "INCOME", amount });
    } else if (account.account_type === "EXPENSE") {
      expenses = addMoney(expenses, balance);
      expenseRows.push({ name: account.name, type: "EXPENSE", amount: balance });
    }
  }
  const byName = (a: IncomeStatementRow, b: IncomeStatementRow): number =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  const rows = [...incomeRows.sort(byName), ...expenseRows.sort(byName)];
  return {
    revenue,
    expenses,
    netIncome: addMoney(revenue, negateMoney(expenses)),
    rows,
  };
}

const CASH_TYPES = new Set(["BANK", "CASH"]);

export interface CashFlowRow {
  readonly account: string;
  /** Positive is cash in, negative is cash out. */
  readonly amount: Money;
  /**
   * The row's single real account, when it has one -- absent for a "Split
   * transaction" row (more than one non-cash leg, no single account to
   * attribute it to) or if two differently-guid'd accounts ever shared the
   * same display name and so collapsed into the same row label.
   */
  readonly guid?: string | undefined;
  readonly placeholder?: boolean | undefined;
}

export interface CashFlowReport {
  readonly rows: readonly CashFlowRow[];
  readonly cashIn: Money;
  readonly cashOut: Money;
  readonly netChange: Money;
  /** Cumulative cash-account balance strictly before the period (0 when the period has no lower bound). */
  readonly beginningCash: Money;
  readonly endingCash: Money;
}

/**
 * A simplified, direct-method statement of cash flows over a period
 * (defaults to no bound, i.e. every transaction ever posted): for each
 * posted transaction that touches both a cash account (bank or cash) and a
 * non-cash account, attributes that transaction's net cash movement to the
 * non-cash account(s) it touched. A transfer between two cash accounts
 * (e.g. an ATM withdrawal from checking into petty cash) nets to zero
 * across the cash accounts and is excluded, the same as desktop GnuCash's
 * own Cash Flow report excludes transfers among the accounts it is run
 * over. A transaction with more than one non-cash leg is grouped under
 * "Split transaction" rather than guessing an allocation across legs.
 *
 * This app does not model GnuCash's Operating/Investing/Financing
 * classification (that lives in each account's own report metadata in
 * desktop GnuCash, which this engine does not read), so this is a single
 * list of cash in/out by counter-account rather than a three-section
 * statement -- see the Reports PR description for why.
 */
export function cashFlowStatement(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  period?: ReportPeriod,
): CashFlowReport {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const isCash = (guid: string): boolean => {
    const type = byGuid.get(guid)?.account_type;
    return type !== undefined && CASH_TYPES.has(type);
  };
  const sum = (rows: readonly ReportSplit[]): Money =>
    rows.reduce((total, split) => addMoney(total, split.value), money(0n));

  const from = period?.from;
  const beginningCash = from
    ? sum(
        splits.filter(
          (split) => isCash(split.accountGuid) && split.date.slice(0, 10) < from,
        ),
      )
    : money(0n);

  const byTransaction = new Map<string, ReportSplit[]>();
  let fallbackIndex = 0;
  for (const split of splits) {
    if (!inPeriod(split.date, period)) continue;
    const key = split.transactionGuid ?? `__no_tx_${fallbackIndex++}`;
    const list = byTransaction.get(key) ?? [];
    list.push(split);
    byTransaction.set(key, list);
  }

  const rowTotals = new Map<string, Money>();
  // `undefined` means "no single real account to link" -- either this
  // label is the synthetic "Split transaction" grouping, or (rare) two
  // differently-guid'd accounts share a display name and so collapsed
  // into the same row; a sentinel distinguishes "not set yet" (unseen) from
  // "set, but ambiguous" (seen twice with different guids) in the latter case.
  const rowGuids = new Map<string, string | undefined>();
  let cashIn = money(0n);
  let cashOut = money(0n);
  for (const txSplits of byTransaction.values()) {
    const cashSplits = txSplits.filter((split) => isCash(split.accountGuid));
    if (cashSplits.length === 0) continue;
    const nonCashSplits = txSplits.filter((split) => !isCash(split.accountGuid));
    if (nonCashSplits.length === 0) continue; // pure cash-to-cash transfer
    const netCash = sum(cashSplits);
    if (netCash.num === 0n) continue;
    const soleNonCash = nonCashSplits.length === 1 ? nonCashSplits[0] : undefined;
    const label = soleNonCash
      ? (byGuid.get(soleNonCash.accountGuid)?.name ?? "(unknown account)")
      : "Split transaction";
    rowTotals.set(label, addMoney(rowTotals.get(label) ?? money(0n), netCash));
    const guid = soleNonCash?.accountGuid;
    if (!rowGuids.has(label)) {
      rowGuids.set(label, guid);
    } else if (rowGuids.get(label) !== guid) {
      rowGuids.set(label, undefined);
    }
    if (netCash.num > 0n) cashIn = addMoney(cashIn, netCash);
    else cashOut = addMoney(cashOut, negateMoney(netCash));
  }

  const rows = [...rowTotals.entries()]
    .map(([account, amount]) => {
      const guid = rowGuids.get(account);
      return {
        account,
        amount,
        guid,
        placeholder: guid ? Boolean(byGuid.get(guid)?.placeholder) : undefined,
      };
    })
    .sort((a, b) => (a.account < b.account ? -1 : a.account > b.account ? 1 : 0));
  const netChange = addMoney(cashIn, negateMoney(cashOut));
  return {
    rows,
    cashIn,
    cashOut,
    netChange,
    beginningCash,
    endingCash: addMoney(beginningCash, netChange),
  };
}

export interface AccountSummaryRow {
  readonly guid: string;
  readonly name: string;
  readonly accountType: string;
  readonly depth: number;
  /** This account's own balance, excluding descendants. */
  readonly balance: Money;
  /** This account's balance plus every descendant's -- the subtotal a parent/placeholder account shows. */
  readonly total: Money;
  /** See `ReportAccount.placeholder` -- a placeholder account can never receive a posting, so its register is always empty. */
  readonly placeholder: boolean;
}

export interface AccountSummaryReport {
  readonly rows: readonly AccountSummaryRow[];
  readonly totalsByType: ReadonlyMap<string, Money>;
}

/**
 * The account tree as of a single date, or over a period range (defaults to
 * no bound, i.e. all time), each row carrying its own balance and the
 * rolled-up subtotal of itself plus every descendant -- the same shape as
 * desktop GnuCash's Account Summary report. A plain `YYYY-MM-DD` string is
 * shorthand for `{ to: asOf }` (cumulative since inception, as the single
 * as-of date every point-in-time report here uses); a `ReportPeriod`
 * (`{ from, to }`) sums only activity in that range, which is what a
 * range report (e.g. an income statement) needs to show its own hierarchy
 * with the same rollup rather than a second tree-walk. Rows are pre-order (a
 * parent immediately precedes its children); siblings are alphabetical. An
 * account whose `parent_guid` points outside the given `accounts` (or is
 * absent) is treated as a root.
 */
export function accountSummary(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  asOf?: string | ReportPeriod,
): AccountSummaryReport {
  const period: ReportPeriod | undefined =
    asOf === undefined ? undefined : typeof asOf === "string" ? { to: asOf } : asOf;
  const totals = balances(splits, period);
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const childrenOf = new Map<string, ReportAccount[]>();
  const roots: ReportAccount[] = [];
  for (const account of accounts) {
    const parent = account.parent_guid;
    if (parent && byGuid.has(parent)) {
      const list = childrenOf.get(parent) ?? [];
      list.push(account);
      childrenOf.set(parent, list);
    } else {
      roots.push(account);
    }
  }
  const byName = (a: ReportAccount, b: ReportAccount): number =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

  const totalsByType = new Map<string, Money>();
  for (const account of accounts) {
    const balance = totals.get(account.guid) ?? money(0n);
    totalsByType.set(
      account.account_type,
      addMoney(totalsByType.get(account.account_type) ?? money(0n), balance),
    );
  }

  // Pass 1: compute each account's rolled-up total (own balance plus every
  // descendant's) bottom-up, independent of row order.
  const totalsMap = new Map<string, Money>();
  const computeTotal = (account: ReportAccount): Money => {
    let total = totals.get(account.guid) ?? money(0n);
    for (const child of childrenOf.get(account.guid) ?? []) {
      total = addMoney(total, computeTotal(child));
    }
    totalsMap.set(account.guid, total);
    return total;
  };
  for (const root of roots) computeTotal(root);

  // Pass 2: walk the tree pre-order (parent immediately before its
  // children) to build the rows the report actually shows.
  const rows: AccountSummaryRow[] = [];
  const visit = (account: ReportAccount, depth: number): void => {
    rows.push({
      guid: account.guid,
      name: account.name,
      accountType: account.account_type,
      depth,
      balance: totals.get(account.guid) ?? money(0n),
      total: totalsMap.get(account.guid) ?? money(0n),
      placeholder: Boolean(account.placeholder),
    });
    for (const child of [...(childrenOf.get(account.guid) ?? [])].sort(byName)) {
      visit(child, depth + 1);
    }
  };
  for (const root of [...roots].sort(byName)) visit(root, 0);

  return { rows, totalsByType };
}

export interface TransactionReportRow {
  readonly transactionGuid?: string | undefined;
  readonly date: string;
  readonly description: string;
  readonly account: string;
  /** The account column's own guid -- present even when the account itself isn't in `accounts` (an "(unknown account)" row keeps the split's real guid, in case the account exists but just wasn't passed in). */
  readonly accountGuid: string;
  readonly placeholder?: boolean;
  readonly debit: Money;
  readonly credit: Money;
  /** The split's own memo, when the input split carried one. Optional, for the same reason as {@linkcode ReportSplit.memo}. */
  readonly memo?: string | undefined;
  /**
   * Set only when `options.accountGuid` is given: the cumulative balance of
   * that one account through this row, in date order (the classic
   * "register" shape). Omitted for the general-ledger shape (every
   * account's activity, no single running balance to show).
   */
  readonly runningBalance?: Money;
}

export interface TransactionReportOptions {
  readonly period?: ReportPeriod;
  readonly accountGuid?: string;
}

export interface TransactionReport {
  readonly rows: readonly TransactionReportRow[];
  readonly totalDebits: Money;
  readonly totalCredits: Money;
}

/**
 * Every split in a period (defaults to no bound), one row per split, oldest
 * first. With `options.accountGuid`, restricted to that account's own
 * splits and carrying a running balance, matching desktop GnuCash's
 * Transaction Report run over a single account (its "register" shape);
 * without it, every account's activity in the period with no running
 * balance (its general-ledger shape).
 */
export function transactionReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options?: TransactionReportOptions,
): TransactionReport {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const filtered = splits.filter(
    (split) =>
      inPeriod(split.date, options?.period) &&
      (!options?.accountGuid || split.accountGuid === options.accountGuid),
  );
  const sorted = [...filtered].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : 0,
  );

  let totalDebits = money(0n);
  let totalCredits = money(0n);
  let running = money(0n);
  const rows: TransactionReportRow[] = [];
  for (const split of sorted) {
    const debit = split.value.num > 0n ? split.value : money(0n);
    const credit = split.value.num < 0n ? negateMoney(split.value) : money(0n);
    totalDebits = addMoney(totalDebits, debit);
    totalCredits = addMoney(totalCredits, credit);
    if (options?.accountGuid) running = addMoney(running, split.value);
    rows.push({
      transactionGuid: split.transactionGuid,
      date: split.date,
      description: split.description ?? "",
      account: byGuid.get(split.accountGuid)?.name ?? "(unknown account)",
      accountGuid: split.accountGuid,
      placeholder: Boolean(byGuid.get(split.accountGuid)?.placeholder),
      debit,
      credit,
      ...(split.memo ? { memo: split.memo } : {}),
      ...(options?.accountGuid ? { runningBalance: running } : {}),
    });
  }
  return { rows, totalDebits, totalCredits };
}
