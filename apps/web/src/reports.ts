// SPDX-License-Identifier: AGPL-3.0-only

import {
  addMoney,
  defaultTaxLineForAccount,
  isAssetAccountType,
  isCashAccountType,
  isLiabilityAccountType,
  type Money,
  money,
  negateMoney,
  type QjvSplit,
  splitForQjv,
  type TaxSchedule,
  taxLineByCode,
  taxLinesForSchedule,
} from "@saldima/gnucash";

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
  /** The account's own commodity (`space`/`id`), used by multi-currency report conversion. */
  readonly commodity?: { readonly space: string; readonly id: string } | null;
  /**
   * The account's own explicit tax-line mapping (the real GnuCash
   * `tax-US/code` slot -- see `@saldima/gnucash`'s `tax-lines.ts`), when
   * the user has set one. Optional, defaulting to "not mapped", so existing
   * callers that don't carry this need not change.
   */
  readonly taxLineCode?: string | null;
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
  /** True when the owning transaction is a GnuCash closing entry (`book_closing` slot). */
  readonly closing?: boolean | undefined;
  /** True when the owning transaction is voided (`void-time` slot). */
  readonly voided?: boolean | undefined;
  /** The owning transaction's check number (`trn:num`), when present. */
  readonly transactionNum?: string | undefined;
  /** The owning transaction's currency (`space`/`id`), for report-currency conversion. */
  readonly currency?: { readonly space: string; readonly id: string } | null;
  /** GnuCash split reconcile state: `n`, `c`, `y`, `f` or `v`. */
  readonly reconcileState?: string | undefined;
  /** `YYYY-MM-DD HH:MM:SS +ZZZZ`, set when reconciled. */
  readonly reconcileDate?: string | null | undefined;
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
  return trialBalanceFromTotals(
    accounts,
    balances(splits, asOf ? { to: asOf } : undefined),
  );
}

/**
 * Same report as {@linkcode trialBalance}, but from a pre-computed
 * per-account totals map instead of every individual split -- for a
 * caller that already has `totals` cheaply (e.g. `GncXmlDocument.
 * accountBalanceAsOf` per account, O(log n) each, instead of summing
 * every split in the whole book).
 */
export function trialBalanceFromTotals(
  accounts: readonly ReportAccount[],
  totals: ReadonlyMap<string, Money>,
): TrialBalanceReport {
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
  return balanceSheetFromTotals(
    accounts,
    balances(splits, asOf ? { to: asOf } : undefined),
  );
}

/**
 * Same report as {@linkcode balanceSheet}, but from a pre-computed
 * per-account totals map -- see {@linkcode trialBalanceFromTotals}.
 */
export function balanceSheetFromTotals(
  accounts: readonly ReportAccount[],
  totals: ReadonlyMap<string, Money>,
): BalanceSheetReport {
  let assets = money(0n);
  let liabilities = money(0n);
  let equity = money(0n);
  let income = money(0n);
  let expense = money(0n);
  for (const account of accounts) {
    const balance = totals.get(account.guid) ?? money(0n);
    if (isAssetAccountType(account.account_type)) assets = addMoney(assets, balance);
    else if (isLiabilityAccountType(account.account_type))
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
  return incomeStatementFromTotals(
    accounts,
    balances(
      splits.filter((split) => !split.closing),
      period,
    ),
  );
}

/**
 * Same report as {@linkcode incomeStatement}, but from a pre-computed
 * per-account totals map covering exactly `period` -- see
 * {@linkcode trialBalanceFromTotals}. Unlike a balance-sheet account, an
 * income/expense account's period activity is not itself a single
 * `accountBalanceAsOf` call: the caller must compute it as
 * `accountBalanceAsOf(to) - accountBalanceAsOf(dayBeforeFrom)` (cumulative
 * balances are additive, so that difference is exactly the sum of splits
 * dated within `[from, to]`) before calling this.
 */
export function incomeStatementFromTotals(
  accounts: readonly ReportAccount[],
  totals: ReadonlyMap<string, Money>,
): IncomeStatementReport {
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

export { isCashAccountType };

/**
 * Whether `accountType` is one of the types {@linkcode cashFlowStatement}
 * treats as cash (bank/cash/checking/savings/money-market) -- re-exported so
 * existing report callers keep one import while the actual classification
 * lives with the rest of GnuCash's account-type vocabulary in `@saldima/gnucash`.
 */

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
 *
 * `beginningCashOverride`, when given, is used as-is instead of being
 * derived from `splits` -- lets a caller that already knows each cash
 * account's cumulative balance strictly before `period.from` (e.g. via
 * `GncXmlDocument.accountBalanceAsOf`, in O(log n) per account against its
 * own checkpoint index) pass just the in-period splits here, rather than
 * every split back to the book's inception purely so this function can sum
 * the pre-period ones itself. Omit it to keep the original behavior
 * (computed by summing every cash-account split in `splits` dated before
 * `period.from`), which still requires `splits` to include that history.
 */
export function cashFlowStatement(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  period?: ReportPeriod,
  beginningCashOverride?: Money,
): CashFlowReport {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const isCash = (guid: string): boolean => {
    const type = byGuid.get(guid)?.account_type;
    return type !== undefined && isCashAccountType(type);
  };
  const sum = (rows: readonly ReportSplit[]): Money =>
    rows.reduce((total, split) => addMoney(total, split.value), money(0n));

  const from = period?.from;
  const beginningCash =
    beginningCashOverride ??
    (from
      ? sum(
          splits.filter(
            (split) => isCash(split.accountGuid) && split.date.slice(0, 10) < from,
          ),
        )
      : money(0n));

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
  return accountSummaryFromTotals(accounts, balances(splits, period));
}

/**
 * Same report as {@linkcode accountSummary}, but from a pre-computed
 * per-account totals map -- see {@linkcode trialBalanceFromTotals}.
 */
export function accountSummaryFromTotals(
  accounts: readonly ReportAccount[],
  totals: ReadonlyMap<string, Money>,
): AccountSummaryReport {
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
  /** Include closing-entry splits; desktop GnuCash's Transaction Report excludes them by default. */
  readonly includeClosing?: boolean;
  /** Include voided splits; desktop GnuCash excludes them by default. */
  readonly includeVoided?: boolean;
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
 *
 * Two splits with the exact same `date` (common: many books record every
 * transaction at midnight with no time-of-day) are ordered next by their
 * owning transaction's guid, ascending -- a deterministic tie-break, not an
 * accident of whatever order `splits` arrived in. Without it, this
 * function's output for same-timestamp transactions would depend on the
 * caller's own iteration order (e.g. a whole-book scan vs. a scoped
 * date-range query can enumerate the same transactions in different
 * orders), which is exactly the kind of incidental-ordering dependency a
 * report function shouldn't have.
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
      (!options?.accountGuid || split.accountGuid === options.accountGuid) &&
      (options?.includeClosing || !split.closing) &&
      (options?.includeVoided || !split.voided),
  );
  const sorted = [...filtered].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    const aGuid = a.transactionGuid ?? "";
    const bGuid = b.transactionGuid ?? "";
    if (aGuid !== bGuid) return aGuid < bGuid ? -1 : 1;
    return 0;
  });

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

export interface ScheduleLineAccountRow {
  readonly guid: string;
  readonly name: string;
  readonly placeholder: boolean;
  readonly amount: Money;
  /**
   * True when this account carries no explicit tax-line mapping and this
   * row is only the smart default suggestion -- the report/page rendering
   * this must show that plainly (never a silent substitute for the real
   * per-account slot) so the user can open the account and confirm it.
   */
  readonly suggested: boolean;
}

export interface ScheduleLineRow {
  readonly code: string;
  readonly label: string;
  readonly kind: "income" | "expense";
  /** Sum of every mapped account's amount on this line, both filers combined. */
  readonly amount: Money;
  readonly accounts: readonly ScheduleLineAccountRow[];
  /** Present only when the report was generated with a Qualified Joint Venture split. */
  readonly filerA?: Money;
  readonly filerB?: Money;
}

export interface ScheduleUnmappedRow {
  readonly guid: string;
  readonly name: string;
  readonly accountType: "INCOME" | "EXPENSE";
  readonly amount: Money;
}

export interface ScheduleReport {
  readonly schedule: TaxSchedule;
  /** One row per real schedule line with mapped, nonzero activity, in the schedule's own line order. */
  readonly rows: readonly ScheduleLineRow[];
  /** Income/expense accounts with activity in the period but no tax-line mapping at all (explicit or default) -- never silently dropped. */
  readonly unmapped: readonly ScheduleUnmappedRow[];
  readonly totalIncome: Money;
  readonly totalExpenses: Money;
  /** Net profit (Schedule C) or net rental/royalty income (Schedule E). */
  readonly netAmount: Money;
  /**
   * Present only with a Qualified Joint Venture split: each filer's own
   * total income, total expenses and net, since each spouse files their own
   * Schedule C. Every filer total is the plain sum of that filer's own
   * per-line shares (never a second, separately rounded split of the
   * grand total), so a filer's column always adds up on its own and the
   * two filers' figures always sum exactly to the combined totals above.
   */
  readonly filerTotals?: {
    readonly income: QjvSplit;
    readonly expenses: QjvSplit;
    readonly net: QjvSplit;
  };
}

export interface ScheduleReportOptions {
  readonly period?: ReportPeriod;
  /** The book's own template id (`gcw_books.template_id`), used only for the smart default suggestion -- see `@saldima/gnucash`'s `defaultTaxLineForAccount`. */
  readonly templateId?: string | null;
  /** When set, every line (and the unmapped rows are left alone) is split via `splitForQjv` using this as Filer A's percentage. Omit for no split. */
  readonly qjvFilerAPercent?: Money;
}

function byAccountName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Reshapes a book's income/expense activity into one real IRS schedule's
 * line items -- see the Schedule C/E report pages for the disclaimer this
 * always ships with. An account's tax line comes from its own explicit
 * `taxLineCode` when set, falling back to the smart per-template default
 * (visible via each row's `suggested` flag, never applied silently); an
 * account with neither is reported under `unmapped` rather than guessed
 * into a line. Lines belonging to the *other* schedule are simply excluded
 * from this report (that account is just out of scope here, not unmapped).
 */
function scheduleReport(
  schedule: TaxSchedule,
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options?: ScheduleReportOptions,
): ScheduleReport {
  const totals = balances(
    splits.filter((split) => !split.closing),
    options?.period,
  );
  const accountsByLine = new Map<string, ScheduleLineAccountRow[]>();
  const unmapped: ScheduleUnmappedRow[] = [];
  let totalIncome = money(0n);
  let totalExpenses = money(0n);

  for (const account of accounts) {
    if (account.account_type !== "INCOME" && account.account_type !== "EXPENSE")
      continue;
    const rawBalance = totals.get(account.guid) ?? money(0n);
    if (rawBalance.num === 0n) continue;
    // Same sign convention as `incomeStatement`: revenue's credit-normal
    // balance is flipped positive, expenses stay as their debit-normal balance.
    const amount =
      account.account_type === "INCOME" ? negateMoney(rawBalance) : rawBalance;

    let code = account.taxLineCode ?? null;
    let suggested = false;
    if (!code) {
      const defaultLine = defaultTaxLineForAccount(options?.templateId, account.name);
      if (defaultLine) {
        code = defaultLine.code;
        suggested = true;
      }
    }
    const line = taxLineByCode(code);
    if (!line) {
      unmapped.push({
        guid: account.guid,
        name: account.name,
        accountType: account.account_type,
        amount,
      });
      continue;
    }
    if (line.schedule !== schedule) continue; // in scope for the other schedule, not this one

    if (account.account_type === "INCOME") totalIncome = addMoney(totalIncome, amount);
    else totalExpenses = addMoney(totalExpenses, amount);
    const rows = accountsByLine.get(line.code) ?? [];
    rows.push({
      guid: account.guid,
      name: account.name,
      placeholder: Boolean(account.placeholder),
      amount,
      suggested,
    });
    accountsByLine.set(line.code, rows);
  }

  const rows: ScheduleLineRow[] = [];
  for (const line of taxLinesForSchedule(schedule)) {
    const accountRows = accountsByLine.get(line.code);
    if (!accountRows || accountRows.length === 0) continue;
    const amount = accountRows.reduce(
      (sum, row) => addMoney(sum, row.amount),
      money(0n),
    );
    const split = options?.qjvFilerAPercent
      ? splitForQjv(amount, options.qjvFilerAPercent)
      : undefined;
    rows.push({
      code: line.code,
      label: line.label,
      kind: line.kind,
      amount,
      accounts: [...accountRows].sort(byAccountName),
      ...(split ? { filerA: split.filerA, filerB: split.filerB } : {}),
    });
  }

  return {
    schedule,
    rows,
    unmapped: [...unmapped].sort(byAccountName),
    totalIncome,
    totalExpenses,
    netAmount: addMoney(totalIncome, negateMoney(totalExpenses)),
    ...(options?.qjvFilerAPercent ? { filerTotals: filerTotalsFor(rows) } : {}),
  };
}

function filerTotalsFor(
  rows: readonly ScheduleLineRow[],
): NonNullable<ScheduleReport["filerTotals"]> {
  const zero = money(0n);
  const sum = (kind: "income" | "expense"): QjvSplit =>
    rows
      .filter((row) => row.kind === kind)
      .reduce<QjvSplit>(
        (total, row) => ({
          filerA: addMoney(total.filerA, row.filerA ?? zero),
          filerB: addMoney(total.filerB, row.filerB ?? zero),
        }),
        { filerA: zero, filerB: zero },
      );
  const income = sum("income");
  const expenses = sum("expense");
  return {
    income,
    expenses,
    net: {
      filerA: addMoney(income.filerA, negateMoney(expenses.filerA)),
      filerB: addMoney(income.filerB, negateMoney(expenses.filerB)),
    },
  };
}

/**
 * Schedule C (Profit or Loss From Business -- sole proprietor/single-member
 * LLC), with an optional Qualified Joint Venture split via
 * `options.qjvFilerAPercent`. See {@linkcode scheduleReport} for the
 * mapping rules and disclaimer context.
 */
export function scheduleCReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options?: ScheduleReportOptions,
): ScheduleReport {
  return scheduleReport("C", accounts, splits, options);
}

/**
 * Schedule E (Supplemental Income and Loss -- rental real estate and
 * royalties), available on any book regardless of which starter template it
 * used. See {@linkcode scheduleReport} for the mapping rules and disclaimer
 * context.
 */
export function scheduleEReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options?: ScheduleReportOptions,
): ScheduleReport {
  return scheduleReport("E", accounts, splits, options);
}
