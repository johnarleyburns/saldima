// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Desktop GnuCash's Budget Flow and Budget Chart reports (read for
 * behaviour only; no GnuCash code was copied). Both are live views of the
 * same per-account/per-period budgeted and actual data the Budget Report
 * already uses: Budget Flow shows one selected budget period grouped by
 * leaf account; Budget Chart returns the budgeted-vs-actual time series
 * (optionally cumulative) for charting per account.
 */

import {
  addMoney,
  formatMoney,
  type Money,
  money,
  subtractMoney,
} from "@saldima/gnucash";
import type { ReportAccount } from "./reports.ts";

export interface BudgetPointCell {
  readonly budgeted: Money;
  readonly actual: Money;
}

export interface BudgetFlowRow {
  readonly account_id: string;
  readonly name: string;
  readonly account_type: string;
  readonly budgeted: Money;
  readonly actual: Money;
  readonly difference: Money;
}

export interface BudgetFlowReport {
  readonly period_index: number;
  readonly rows: readonly BudgetFlowRow[];
  readonly totals: {
    readonly budgeted: Money;
    readonly actual: Money;
    readonly difference: Money;
  };
}

function leafAccounts(accounts: readonly ReportAccount[]): ReportAccount[] {
  const parentIds = new Set(
    accounts
      .map((account) => account.parent_guid ?? null)
      .filter((guid): guid is string => guid !== null),
  );
  return accounts.filter((account) => !parentIds.has(account.guid));
}

function compareTypeThenName(left: ReportAccount, right: ReportAccount): number {
  if (left.account_type !== right.account_type) {
    return left.account_type.localeCompare(right.account_type);
  }
  return left.name.localeCompare(right.name);
}

export function budgetFlowReport(
  accounts: readonly ReportAccount[],
  cellsByAccount: ReadonlyMap<string, readonly BudgetPointCell[]>,
  periodIndex: number,
): BudgetFlowReport {
  const leaves = leafAccounts(accounts)
    .filter((account) => account.account_type !== "ROOT")
    .sort(compareTypeThenName);
  const rows: BudgetFlowRow[] = [];
  let totalBudgeted = money(0n);
  let totalActual = money(0n);
  for (const account of leaves) {
    const cells = cellsByAccount.get(account.guid);
    const cell = cells?.[periodIndex];
    if (!cell) continue;
    const difference = subtractMoney(cell.budgeted, cell.actual);
    rows.push({
      account_id: account.guid,
      name: account.name,
      account_type: account.account_type,
      budgeted: cell.budgeted,
      actual: cell.actual,
      difference,
    });
    totalBudgeted = addMoney(totalBudgeted, cell.budgeted);
    totalActual = addMoney(totalActual, cell.actual);
  }
  return {
    period_index: periodIndex,
    rows,
    totals: {
      budgeted: totalBudgeted,
      actual: totalActual,
      difference: subtractMoney(totalBudgeted, totalActual),
    },
  };
}

export interface BudgetChartPoint {
  readonly period_index: number;
  readonly budgeted: Money;
  readonly actual: Money;
  readonly cumulative_budgeted: Money;
  readonly cumulative_actual: Money;
}

export interface BudgetChartAccount {
  readonly account_id: string;
  readonly name: string;
  readonly account_type: string;
  readonly points: readonly BudgetChartPoint[];
  readonly budgeted_total: Money;
  readonly actual_total: Money;
}

export interface BudgetChartReport {
  readonly running_sum: boolean;
  readonly accounts: readonly BudgetChartAccount[];
}

/**
 * GnuCash's Budget Chart data: for each leaf account with budgeted or
 * actual activity, its per-period budgeted and actual values plus
 * cumulative running sums. When `runningSum` is true the charted series
 * are the cumulative columns (GnuCash's default).
 */
export function budgetChartReport(
  accounts: readonly ReportAccount[],
  cellsByAccount: ReadonlyMap<string, readonly BudgetPointCell[]>,
  options: {
    readonly runningSum: boolean;
    readonly accountGuid?: string;
  },
): BudgetChartReport {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const selectedDescendants =
    options.accountGuid === undefined
      ? null
      : (() => {
          const result = new Set<string>();
          for (const account of accounts) {
            let current: ReportAccount | undefined = account;
            const seen = new Set<string>();
            while (current && !seen.has(current.guid)) {
              seen.add(current.guid);
              if (current.guid === options.accountGuid) {
                result.add(account.guid);
                break;
              }
              current = current.parent_guid
                ? byGuid.get(current.parent_guid)
                : undefined;
            }
          }
          return result;
        })();
  const leaves = leafAccounts(accounts)
    .filter((account) => account.account_type !== "ROOT")
    .filter(
      (account) =>
        options.accountGuid === undefined ||
        selectedDescendants?.has(account.guid) === true,
    )
    .sort(compareTypeThenName);
  const result: BudgetChartAccount[] = [];
  for (const account of leaves) {
    const cells = cellsByAccount.get(account.guid);
    if (!cells || cells.length === 0) continue;
    const hasActivity = cells.some(
      (cell) => cell.budgeted.num !== 0n || cell.actual.num !== 0n,
    );
    if (!hasActivity) continue;
    let cumulativeBudgeted = money(0n);
    let cumulativeActual = money(0n);
    const points: BudgetChartPoint[] = cells.map((cell, periodIndex) => {
      cumulativeBudgeted = addMoney(cumulativeBudgeted, cell.budgeted);
      cumulativeActual = addMoney(cumulativeActual, cell.actual);
      return {
        period_index: periodIndex,
        budgeted: cell.budgeted,
        actual: cell.actual,
        cumulative_budgeted: cumulativeBudgeted,
        cumulative_actual: cumulativeActual,
      };
    });
    result.push({
      account_id: account.guid,
      name: account.name,
      account_type: account.account_type,
      points,
      budgeted_total: cumulativeBudgeted,
      actual_total: cumulativeActual,
    });
  }
  return { running_sum: options.runningSum, accounts: result };
}

export function formatBudgetMoney(value: Money): string {
  return formatMoney(value, 100n);
}
