// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Desktop GnuCash's Balance Forecast (posted account balances plus future
 * scheduled transactions) and Transaction Breakdown (one row per
 * transaction with a column per linked account) reports, shared by web and
 * MCP.
 */

import {
  addDays,
  addMoney,
  type CommodityRef,
  effectiveScheduledSplitValue,
  type GncXmlDocument,
  GncXmlError,
  type Money,
  money,
  nextInstance,
  subtractMoney,
  type XmlScheduledTransaction,
} from "@saldima/gnucash";
import type { ReportAccount, ReportSplit } from "./reports.ts";

const ZERO = money(0n);

function dayOf(value: string): string {
  return value.slice(0, 10);
}

function requireDate(label: string, value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new GncXmlError(`${label} must be YYYY-MM-DD`);
  }
}

function convertValue(
  document: GncXmlDocument,
  value: Money,
  from: CommodityRef | null | undefined,
  currency: string,
  day: string,
): Money {
  if (!from) return value;
  const target: CommodityRef = { space: "CURRENCY", id: currency };
  if (from.space === target.space && from.id === target.id) return value;
  return document.convertMoney(value, from, target, day) ?? value;
}

export type BalanceForecastInterval = "day" | "week" | "month";

export interface BalanceForecastPoint {
  readonly date: string;
  readonly balance: Money;
  /** Net scheduled-transaction cashflow since the previous point. */
  readonly scheduledChange: Money;
}

export interface BalanceForecastScheduledOccurrence {
  readonly date: string;
  readonly scheduledTransactionGuid: string;
  readonly name: string;
  readonly amount: Money;
}

export interface BalanceForecastReport {
  readonly from: string;
  readonly to: string;
  readonly interval: BalanceForecastInterval;
  readonly currency: string;
  readonly accountGuids: readonly string[];
  readonly points: readonly BalanceForecastPoint[];
  readonly scheduledOccurrences: readonly BalanceForecastScheduledOccurrence[];
  readonly minimumBalance: Money;
  readonly endingBalance: Money;
}

function expandSchedule(
  schedule: XmlScheduledTransaction,
  from: string,
  to: string,
  accountGuids: ReadonlySet<string>,
): Array<{
  date: string;
  scheduledTransactionGuid: string;
  name: string;
  splits: Array<{ accountGuid: string; value: Money }>;
}> {
  if (!schedule.enabled) return [];
  if (
    schedule.end &&
    "occurrences" in schedule.end &&
    schedule.instanceCount >= schedule.end.occurrences
  ) {
    return [];
  }
  const occurrences: Array<{
    date: string;
    scheduledTransactionGuid: string;
    name: string;
    splits: Array<{ accountGuid: string; value: Money }>;
  }> = [];
  let current = schedule.lastOccurred ?? "0001-01-01";
  let generated = 0;
  for (let guard = 0; guard < 50_000; guard += 1) {
    const next = nextInstance(schedule.recurrence, current);
    if (next === null) break;
    if (schedule.end && "date" in schedule.end && next > schedule.end.date) break;
    if (next > to) break;
    if (schedule.end && "occurrences" in schedule.end) {
      if (schedule.instanceCount + generated >= schedule.end.occurrences) break;
    }
    if (next >= from) {
      const splits = schedule.templateSplits
        .filter((split) => accountGuids.has(split.accountGuid))
        .map((split) => ({
          accountGuid: split.accountGuid,
          value: effectiveScheduledSplitValue(split),
        }));
      if (splits.length > 0) {
        occurrences.push({
          date: next,
          scheduledTransactionGuid: schedule.guid,
          name: schedule.name,
          splits,
        });
        generated += 1;
      }
    }
    current = next;
  }
  return occurrences;
}

/**
 * Projects the selected BANK/CASH account balances from `from` through `to`
 * at day/week/month points: each point is the posted account balance as of
 * that date plus every enabled scheduled-transaction occurrence from `from`
 * through that date.
 */
export function balanceForecastReport(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  options: {
    readonly accountGuids?: readonly string[];
    readonly from: string;
    readonly to: string;
    readonly interval: BalanceForecastInterval;
    readonly currency: string;
  },
): BalanceForecastReport {
  requireDate("from", options.from);
  requireDate("to", options.to);
  if (options.to < options.from) {
    throw new GncXmlError("to cannot be before from");
  }
  if (
    options.interval !== "day" &&
    options.interval !== "week" &&
    options.interval !== "month"
  ) {
    throw new GncXmlError('interval must be "day", "week" or "month"');
  }
  const accountByGuid = new Map(accounts.map((account) => [account.guid, account]));
  let selected = (options.accountGuids ?? []).filter((guid) => {
    if (!accountByGuid.has(guid)) {
      throw new GncXmlError(`unknown account_id "${guid}"`);
    }
    return true;
  });
  if (selected.length === 0) {
    selected = accounts
      .filter(
        (account) =>
          !account.placeholder &&
          (account.account_type === "BANK" || account.account_type === "CASH"),
      )
      .map((account) => account.guid);
  }
  const selectedSet = new Set(selected);

  const pointsDates: string[] = [options.from];
  let current = options.from;
  while (current < options.to) {
    let next: string;
    if (options.interval === "month") {
      const calculated = nextInstance(
        {
          periodType: "month",
          multiplier: 1,
          start: options.from,
          weekendAdjust: "none",
        },
        current,
      );
      if (!calculated) break;
      next = calculated;
    } else {
      next = addDays(current, options.interval === "day" ? 1 : 7);
    }
    if (next > options.to) break;
    pointsDates.push(next);
    current = next;
  }
  if (pointsDates.at(-1) !== options.to) pointsDates.push(options.to);

  const occurrenceByDate = new Map<string, Money>();
  const scheduledOccurrences: BalanceForecastScheduledOccurrence[] = [];
  for (const schedule of document.scheduledTransactions()) {
    for (const occurrence of expandSchedule(
      schedule,
      options.from,
      options.to,
      selectedSet,
    )) {
      let amount = ZERO;
      for (const split of occurrence.splits) {
        const converted = convertValue(
          document,
          split.value,
          schedule.currency,
          options.currency,
          occurrence.date,
        );
        amount = addMoney(amount, converted);
      }
      occurrenceByDate.set(
        occurrence.date,
        addMoney(occurrenceByDate.get(occurrence.date) ?? ZERO, amount),
      );
      scheduledOccurrences.push({
        date: occurrence.date,
        scheduledTransactionGuid: occurrence.scheduledTransactionGuid,
        name: occurrence.name,
        amount,
      });
    }
  }
  scheduledOccurrences.sort((left, right) => {
    if (left.date !== right.date) return left.date < right.date ? -1 : 1;
    if (left.name !== right.name) return left.name < right.name ? -1 : 1;
    return left.scheduledTransactionGuid.localeCompare(right.scheduledTransactionGuid);
  });

  const points: BalanceForecastPoint[] = [];
  let cumulativeScheduled = ZERO;
  let previousCumulative = ZERO;
  for (const date of pointsDates) {
    // Include every scheduled occurrence with date <= this point (subtracting
    // ones already included from earlier points so points are monotonic even
    // if point dates skip a day).
    let running = ZERO;
    for (const [occurrenceDate, amount] of occurrenceByDate) {
      if (occurrenceDate <= date) running = addMoney(running, amount);
    }
    cumulativeScheduled = running;
    const scheduledChange = subtractMoney(cumulativeScheduled, previousCumulative);
    previousCumulative = cumulativeScheduled;
    let posted = ZERO;
    for (const accountGuid of selected) {
      const account = accountByGuid.get(accountGuid);
      if (!account) continue;
      const raw = document.accountBalanceAsOf(accountGuid, date);
      const accountRecord = document.account(accountGuid);
      posted = addMoney(
        posted,
        convertValue(document, raw, accountRecord?.commodity, options.currency, date),
      );
    }
    points.push({
      date,
      balance: addMoney(posted, cumulativeScheduled),
      scheduledChange,
    });
  }
  const minimumBalance = points.reduce((lowest, point) => {
    const left = point.balance.num * lowest.denom;
    const right = lowest.num * point.balance.denom;
    return left < right ? point.balance : lowest;
  }, points[0]?.balance ?? ZERO);
  return {
    from: options.from,
    to: options.to,
    interval: options.interval,
    currency: options.currency,
    accountGuids: selected,
    points,
    scheduledOccurrences,
    minimumBalance,
    endingBalance: points.at(-1)?.balance ?? ZERO,
  };
}

// MARK: - Transaction Breakdown

export interface TransactionBreakdownColumn {
  readonly accountGuid: string;
  readonly account: string;
}

export interface TransactionBreakdownRow {
  readonly transactionGuid: string;
  readonly date: string;
  readonly num: string;
  readonly description: string;
  readonly total: Money;
  readonly amounts: ReadonlyMap<string, Money>;
}

export interface TransactionBreakdownReport {
  readonly accountGuid: string;
  readonly from: string;
  readonly to: string;
  readonly columns: readonly TransactionBreakdownColumn[];
  readonly rows: readonly TransactionBreakdownRow[];
  readonly totals: {
    readonly total: Money;
    readonly byAccount: ReadonlyMap<string, Money>;
  };
}

/**
 * Desktop GnuCash's Transaction Breakdown Report: for one account, one row
 * per posted non-void transaction in the period, with one column per other
 * account linked by that transaction and a total for the selected account.
 */
export function transactionBreakdownReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  options: {
    readonly accountGuid: string;
    readonly from: string;
    readonly to: string;
    readonly descriptionFilter?: string;
  },
): TransactionBreakdownReport {
  requireDate("from", options.from);
  requireDate("to", options.to);
  if (options.to < options.from) {
    throw new GncXmlError("to cannot be before from");
  }
  const accountByGuid = new Map(accounts.map((account) => [account.guid, account]));
  if (!accountByGuid.has(options.accountGuid)) {
    throw new GncXmlError(`unknown account_id "${options.accountGuid}"`);
  }
  const filter = (options.descriptionFilter ?? "").toLowerCase();
  const inPeriod = splits.filter((split) => {
    const day = dayOf(split.date);
    return day >= options.from && day <= options.to && !split.voided;
  });
  const selectedSplits = inPeriod.filter(
    (split) => split.accountGuid === options.accountGuid,
  );
  const matchingTransactionGuids = new Set<string>();
  const selectedByTransaction = new Map<string, Money>();
  for (const split of selectedSplits) {
    const txGuid = split.transactionGuid ?? `${split.date}:${split.description ?? ""}`;
    if (filter && !(split.description ?? "").toLowerCase().includes(filter)) continue;
    matchingTransactionGuids.add(txGuid);
    selectedByTransaction.set(
      txGuid,
      addMoney(selectedByTransaction.get(txGuid) ?? ZERO, split.value),
    );
  }
  const transactionSplits = new Map<string, ReportSplit[]>();
  for (const split of inPeriod) {
    const txGuid = split.transactionGuid ?? `${split.date}:${split.description ?? ""}`;
    if (!matchingTransactionGuids.has(txGuid)) continue;
    const list = transactionSplits.get(txGuid) ?? [];
    list.push(split);
    transactionSplits.set(txGuid, list);
  }
  const involvedOtherAccounts = new Set<string>();
  for (const txSplits of transactionSplits.values()) {
    for (const split of txSplits) {
      if (split.accountGuid === options.accountGuid) continue;
      const account = accountByGuid.get(split.accountGuid);
      if (!account || account.account_type === "TRADING") continue;
      if (
        filter &&
        !(split.description ?? "").toLowerCase().includes(filter) &&
        !selectedSplits.some(
          (selected) =>
            selected.transactionGuid === split.transactionGuid &&
            (selected.description ?? "").toLowerCase().includes(filter),
        )
      ) {
        continue;
      }
      involvedOtherAccounts.add(split.accountGuid);
    }
  }
  const columns: TransactionBreakdownColumn[] = accounts
    .filter((account) => involvedOtherAccounts.has(account.guid))
    .map((account) => ({ accountGuid: account.guid, account: account.name }));
  const rows: TransactionBreakdownRow[] = [];
  const byAccount = new Map<string, Money>();
  let grandTotal = ZERO;
  for (const [txGuid, txSplits] of transactionSplits) {
    const first = txSplits[0];
    if (!first) continue;
    const amounts = new Map<string, Money>();
    for (const column of columns) amounts.set(column.accountGuid, ZERO);
    for (const split of txSplits) {
      if (!amounts.has(split.accountGuid)) continue;
      amounts.set(
        split.accountGuid,
        addMoney(amounts.get(split.accountGuid) ?? ZERO, split.value),
      );
    }
    for (const column of columns) {
      byAccount.set(
        column.accountGuid,
        addMoney(
          byAccount.get(column.accountGuid) ?? ZERO,
          amounts.get(column.accountGuid) ?? ZERO,
        ),
      );
    }
    const total = selectedByTransaction.get(txGuid) ?? ZERO;
    grandTotal = addMoney(grandTotal, total);
    rows.push({
      transactionGuid: first.transactionGuid ?? txGuid,
      date: dayOf(first.date),
      num: first.transactionNum ?? "",
      description: first.description ?? "",
      total,
      amounts,
    });
  }
  rows.sort((left, right) => {
    if (left.date !== right.date) return left.date < right.date ? -1 : 1;
    return left.transactionGuid.localeCompare(right.transactionGuid);
  });
  return {
    accountGuid: options.accountGuid,
    from: options.from,
    to: options.to,
    columns,
    rows,
    totals: { total: grandTotal, byAccount },
  };
}
