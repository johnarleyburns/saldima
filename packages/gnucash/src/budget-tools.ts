// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Desktop GnuCash budget-window Edit-menu tools: Copy Budget, Estimate
 * Budget Values and All Periods... Written from GnuCash's manual and the
 * dialog behaviour (read for behaviour only; no GnuCash code copied).
 *
 * - Copy Budget clones recurrence, description, period count and every
 *   account-period budget amount; like GnuCash's `gnc_budget_clone` it does
 *   not copy notes, and its name is "Copy of <original>".
 * - Estimate Budget Values sums past posted activity (excluding closing
 *   entries) for each budget period starting from a chosen date, optionally
 *   averaging the whole run across all periods and rounding half-up.
 * - All Periods applies a set/add/multiply/unset operation to selected
 *   accounts across every period of the budget.
 */

import type { Guid } from "./guid.ts";
import {
  addMoney,
  divideMoney,
  formatMoney,
  money,
  multiplyMoney,
  parseDecimal,
  parseMoneyHalfUp,
  roundToFractionHalfUp,
} from "./money.ts";
import { nextInstance, type Recurrence } from "./recurrence.ts";
import type { GncXmlDocument, XmlBudget } from "./xml-document.ts";
import { GncXmlError } from "./xml-document.ts";

const FRACTION = 100n;

function validIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= (days[month - 1] ?? 0);
}

/** Desktop GnuCash Actions -> Budget -> Copy Budget. */
export function copyBudget(
  document: GncXmlDocument,
  budgetGuid: string,
  newGuid: Guid,
  name?: string,
): XmlBudget {
  const original = document.budget(budgetGuid);
  if (!original) throw new GncXmlError(`unknown budget "${budgetGuid}"`);
  const copied = document.createBudget(
    {
      name: name?.trim() || `Copy of ${original.name}`,
      description: original.description,
      periodCount: original.periodCount,
      recurrence: original.recurrence,
    },
    newGuid,
  );
  for (const account of document.accounts()) {
    for (let period = 0; period < original.periodCount; period += 1) {
      const amount = document.budgetAmount(original.guid, account.guid, period);
      if (amount !== null) {
        document.setBudgetAmount(copied.guid, account.guid, period, amount);
      }
    }
  }
  return copied;
}

function nthInstance(recurrence: Recurrence, index: number): string {
  let date = recurrence.start;
  for (let step = 0; step < index; step += 1) {
    const next = nextInstance(recurrence, date);
    if (next === null) {
      throw new GncXmlError("recurrence has no further instances");
    }
    date = next;
  }
  return date;
}

function periodRange(
  recurrence: Recurrence,
  index: number,
): {
  readonly start: string;
  readonly end: string;
} {
  return {
    start: nthInstance(recurrence, index),
    end: nthInstance(recurrence, index + 1),
  };
}

export interface EstimateBudgetArgs {
  readonly budget_id: string;
  readonly account_ids: readonly string[];
  /** Defaults to the budget's own recurrence start date (GnuCash dialog default). */
  readonly start_date?: string;
  /** GnuCash "Use Average" checkbox: average the whole run over every period. */
  readonly use_average?: boolean;
  /** GnuCash "Digits to round" (default 2). */
  readonly round_digits?: number;
}

export interface EstimatedBudgetAccount {
  readonly accountId: string;
  readonly amounts: readonly string[];
}

export interface EstimateBudgetResult {
  readonly budget_id: string;
  readonly start_date: string;
  readonly use_average: boolean;
  readonly round_digits: number;
  readonly updated: readonly EstimatedBudgetAccount[];
}

/**
 * Document-level Estimate Budget Values. Scans each selected account's
 * non-closing posted split activity in each budget period (the same
 * `xaccAccountGetNoclosingBalanceChangeForPeriod` semantics GnuCash's
 * budget estimator uses) and writes the rounded amount to every period.
 */
export function estimateBudget(
  document: GncXmlDocument,
  args: EstimateBudgetArgs,
): EstimateBudgetResult {
  const budget = document.budget(args.budget_id);
  if (!budget) throw new GncXmlError(`unknown budget "${args.budget_id}"`);
  if (!args.account_ids || args.account_ids.length === 0) {
    throw new GncXmlError("Select at least one account to estimate.");
  }
  const accounts = args.account_ids.map((accountId) => {
    const account = document.account(accountId);
    if (!account) throw new GncXmlError(`unknown account "${accountId}"`);
    return account;
  });
  const startDate = args.start_date ?? budget.recurrence.start;
  if (!validIsoDate(startDate)) {
    throw new GncXmlError("start_date must be YYYY-MM-DD");
  }
  const roundDigits = args.round_digits ?? 2;
  if (!Number.isInteger(roundDigits) || roundDigits < 0 || roundDigits > 8) {
    throw new GncXmlError("round_digits must be a whole number from 0 to 8.");
  }
  const recurrence: Recurrence = { ...budget.recurrence, start: startDate };
  const ranges = Array.from({ length: budget.periodCount }, (_, index) =>
    periodRange(recurrence, index),
  );
  const roundFraction = 10n ** BigInt(roundDigits);
  const startAccount = new Set(accounts.map((account) => account.guid));
  // Cache period totals per account in Money form.
  const periodTotals = new Map<string, ReturnType<typeof money>[]>();
  for (const account of accounts) {
    periodTotals.set(
      account.guid,
      Array.from({ length: budget.periodCount }, () => money(0n)),
    );
  }
  for (const transaction of document.transactions()) {
    if (document.transactionIsClosing(transaction.guid)) continue;
    const day = transaction.datePosted.slice(0, 10);
    for (const split of transaction.splits) {
      if (!startAccount.has(split.accountGuid)) continue;
      const periodIndex = ranges.findIndex(
        (range) => day >= range.start && day < range.end,
      );
      if (periodIndex < 0) continue;
      const list = periodTotals.get(split.accountGuid);
      if (!list) continue;
      list[periodIndex] = addMoney(list[periodIndex] ?? money(0n), split.quantity);
    }
  }
  const updated: EstimatedBudgetAccount[] = [];
  for (const account of accounts) {
    const list = periodTotals.get(account.guid) ?? [];
    const values = [];
    if (args.use_average) {
      const total = list.reduce((sum, value) => addMoney(sum, value), money(0n));
      const average = divideMoney(total, money(BigInt(budget.periodCount)));
      const rounded = roundToFractionHalfUp(average, roundFraction);
      for (let period = 0; period < budget.periodCount; period += 1) {
        document.setBudgetAmount(budget.guid, account.guid, period, rounded);
        values.push(formatMoney(rounded, FRACTION));
      }
    } else {
      for (let period = 0; period < budget.periodCount; period += 1) {
        const rounded = roundToFractionHalfUp(list[period] ?? money(0n), roundFraction);
        document.setBudgetAmount(budget.guid, account.guid, period, rounded);
        values.push(formatMoney(rounded, FRACTION));
      }
    }
    updated.push({ accountId: account.guid, amounts: values });
  }
  return {
    budget_id: budget.guid,
    start_date: startDate,
    use_average: Boolean(args.use_average),
    round_digits: roundDigits,
    updated,
  };
}

export type BudgetAllPeriodsMode = "set" | "add" | "multiply" | "unset";

export interface ApplyBudgetAllPeriodsArgs {
  readonly budget_id: string;
  readonly account_ids: readonly string[];
  readonly mode: BudgetAllPeriodsMode;
  readonly value?: string;
}

export interface ApplyBudgetAllPeriodsResult {
  readonly budget_id: string;
  readonly mode: BudgetAllPeriodsMode;
  readonly value: string | null;
  readonly account_ids: readonly string[];
  readonly periods: number;
}

/** Desktop GnuCash Budget window Edit -> All Periods... . */
export function applyBudgetAllPeriods(
  document: GncXmlDocument,
  args: ApplyBudgetAllPeriodsArgs,
): ApplyBudgetAllPeriodsResult {
  const budget = document.budget(args.budget_id);
  if (!budget) throw new GncXmlError(`unknown budget "${args.budget_id}"`);
  if (!args.account_ids || args.account_ids.length === 0) {
    throw new GncXmlError("Select at least one account to edit.");
  }
  if (
    args.mode !== "set" &&
    args.mode !== "add" &&
    args.mode !== "multiply" &&
    args.mode !== "unset"
  ) {
    throw new GncXmlError("mode must be set, add, multiply or unset.");
  }
  for (const accountId of args.account_ids) {
    if (!document.account(accountId)) {
      throw new GncXmlError(`unknown account "${accountId}"`);
    }
  }
  let value: ReturnType<typeof parseMoneyHalfUp> | null = null;
  if (args.mode !== "unset") {
    if (args.value === undefined || args.value.trim() === "") {
      throw new GncXmlError("value is required for set, add and multiply.");
    }
    try {
      value =
        args.mode === "multiply"
          ? parseDecimal(args.value)
          : parseMoneyHalfUp(args.value, FRACTION);
    } catch {
      throw new GncXmlError(`"${args.value}" is not a valid decimal amount.`);
    }
  }
  for (const accountId of args.account_ids) {
    for (let period = 0; period < budget.periodCount; period += 1) {
      if (args.mode === "unset") {
        document.setBudgetAmount(budget.guid, accountId, period, null);
        continue;
      }
      const current =
        document.budgetAmount(budget.guid, accountId, period) ?? money(0n);
      if (args.mode === "set") {
        document.setBudgetAmount(budget.guid, accountId, period, value);
      } else if (args.mode === "add") {
        const next = addMoney(current, value ?? money(0n));
        document.setBudgetAmount(budget.guid, accountId, period, next);
      } else {
        const next = roundToFractionHalfUp(
          multiplyMoney(current, value ?? money(0n)),
          FRACTION,
        );
        document.setBudgetAmount(budget.guid, accountId, period, next);
      }
    }
  }
  return {
    budget_id: budget.guid,
    mode: args.mode,
    value: args.value ?? null,
    account_ids: [...args.account_ids],
    periods: budget.periodCount,
  };
}
