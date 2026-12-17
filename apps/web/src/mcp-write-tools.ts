// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure, DO-free validation + mutation for every MCP *write* tool (see
 * `Book.mcp`'s `tools/call` dispatch in `book.ts`), mirroring `mcp-tools.ts`'s
 * convention for the read-only tools added in Phase 2: each `toolXxx`
 * function takes the `GncXmlDocument` to mutate -- the DO's own live copy for
 * a real write, or a disposable clone for a `dry_run` (`book.ts`'s `mcpWrite`
 * decides which, parsing the clone fresh from `document.serialize()` so a
 * dry run can never leave a stray mutation in the document every other MCP
 * call and `/app/*` route shares for the life of this Book DO) -- plus
 * whichever plain rows `Book` already has, and returns the plain object to
 * serialize as the tool's result. No Cloudflare, Hono or Durable Object
 * dependency, so every function here is unit-testable with a
 * `GncXmlDocument` built directly in Node.
 *
 * Every tool here mutates through the exact same `packages/gnucash` engine
 * method the matching `/app/*` route already calls (`createAccount`,
 * `postTransaction`, `setSplitReconcileState`, `createBudget`,
 * `setBudgetAmount`, `createPrice`, `createScheduledTransaction`,
 * `postScheduledInstance`, `skipScheduledInstance`) -- never a second
 * implementation of balancing/posting/reconcile logic; account-existence
 * checks ahead of a call are necessarily re-done here (the engine trusts its
 * caller on that), the same way every existing `/app/*` route already does
 * it. `create_statement`/`import_transaction`/`complete_statement_
 * reconciliation` are Saldima-specific (no existing `/app/*` UI) and are the
 * first callers of their matching engine methods inside this app, same as
 * Phase 2's `list_statements`/`get_statement`.
 *
 * Money is parsed/formatted at this app's fixed 100 (cents) fraction via
 * `parseMoneyHalfUp`/`formatMoney`, the same convention every existing
 * `/app/*` write route and `mcp-tools.ts` already use, rather than resolving
 * each commodity's own fraction the way `saldima-mcp` does.
 */

import {
  addMoney,
  equalsMoney,
  formatMoney,
  type GncXmlDocument,
  GncXmlError,
  gncTimestamp,
  type Money,
  money,
  newGuid,
  type PeriodType,
  parseMoneyHalfUp,
  subtractMoney,
  type WeekendAdjust,
} from "@saldima/gnucash";
import { accountPathOrGuid, hasDuplicateAccountPath } from "./account-view.ts";
import { accountBalanceAsOf, type DatedSplitAmount } from "./balances.ts";
import type { AccountRowLike } from "./mcp-tools.ts";
import { type StatementView, toStatementView } from "./statement-view.ts";

/** This app's fixed display/parsing fraction for every amount an MCP write tool handles. */
const FRACTION = 100n;

function parseAmount(label: string, text: string): Money {
  try {
    return parseMoneyHalfUp(text, FRACTION);
  } catch {
    throw new GncXmlError(`"${text}" is not a valid decimal amount for ${label}`);
  }
}

function requireIsoDate(label: string, value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new GncXmlError(`${label} must be YYYY-MM-DD, got "${value}"`);
  }
  return value;
}

/**
 * The same one-liner `Book`'s own private `splitRows` builds (and
 * `mcp-tools.ts`'s tests build by hand), but off a given document directly
 * instead of `bookId`/`this.store` -- so `toolCompleteStatementReconciliation`
 * can reuse `./balances.ts`'s own `accountBalanceAsOf` (the exact
 * `get_account_balance` computation) rather than a second copy of "sum this
 * account's splits up to a date".
 */
function datedSplitsOf(document: GncXmlDocument): DatedSplitAmount[] {
  return document.transactions().flatMap((transaction) =>
    transaction.splits.map((split) => ({
      accountGuid: split.accountGuid,
      value: split.value,
      date: transaction.datePosted,
    })),
  );
}

// MARK: - create_account

export interface CreateAccountArgs {
  readonly name: string;
  readonly type: string;
  readonly parent_id?: string;
  readonly currency?: string;
  readonly code?: string;
  readonly description?: string;
  readonly placeholder?: boolean;
}

export function toolCreateAccount(
  document: GncXmlDocument,
  visibleRows: readonly AccountRowLike[],
  accountTypes: readonly string[],
  defaultCurrency: string,
  args: CreateAccountArgs,
): { account_id: string; path: string } {
  const name = args.name.trim();
  if (!name || name.length > 200 || !accountTypes.includes(args.type)) {
    throw new GncXmlError("Enter a name and choose a valid account type.");
  }
  if (
    args.parent_id !== undefined &&
    !visibleRows.some((row) => row.guid === args.parent_id)
  ) {
    throw new GncXmlError("The selected parent no longer exists.");
  }
  if (hasDuplicateAccountPath(document, args.parent_id ?? null, name)) {
    throw new GncXmlError(
      `An account named "${name}" already exists under that parent.`,
    );
  }
  const account = document.createAccount(
    {
      name,
      type: args.type,
      parentGuid: args.parent_id ?? null,
      commodity: { space: "CURRENCY", id: args.currency ?? defaultCurrency },
      ...(args.code !== undefined ? { code: args.code } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.placeholder !== undefined ? { placeholder: args.placeholder } : {}),
    },
    newGuid(),
  );
  return { account_id: account.guid, path: accountPathOrGuid(document, account.guid) };
}

// MARK: - create_transaction / import_transaction

export interface TransactionSplitArg {
  readonly account_id: string;
  readonly amount: string;
  readonly memo?: string;
}

interface BuiltSplit {
  readonly accountGuid: string;
  readonly value: Money;
  readonly memo: string;
}

function buildTransactionSplits(
  visibleRows: readonly AccountRowLike[],
  splits: readonly TransactionSplitArg[],
): BuiltSplit[] {
  if (splits.length < 2) throw new GncXmlError("Use at least two splits.");
  const known = new Set(visibleRows.map((row) => row.guid));
  const built = splits.map((split) => {
    if (!known.has(split.account_id)) {
      throw new GncXmlError(`unknown account_id "${split.account_id}"`);
    }
    const value = parseAmount("a split", split.amount);
    if (equalsMoney(value, money(0n))) {
      throw new GncXmlError("A split's amount must not be zero.");
    }
    return { accountGuid: split.account_id, value, memo: split.memo ?? "" };
  });
  const total = built.reduce((sum, split) => addMoney(sum, split.value), money(0n));
  if (!equalsMoney(total, money(0n))) {
    throw new GncXmlError("The splits must sum to zero.");
  }
  return built;
}

function postBuiltSplits(
  document: GncXmlDocument,
  input: { date: string; description: string; currency: string; num?: string },
  built: readonly BuiltSplit[],
): { guid: string } {
  return document.postTransaction(
    {
      currency: { space: "CURRENCY", id: input.currency },
      datePosted: gncTimestamp(input.date),
      dateEntered: gncTimestamp(input.date),
      description: input.description,
      ...(input.num !== undefined ? { num: input.num } : {}),
      splits: built.map((split) => ({
        accountGuid: split.accountGuid,
        value: split.value,
        memo: split.memo,
      })),
    },
    { transaction: newGuid(), splits: built.map(() => newGuid()) },
  );
}

export interface TransactionPreview {
  readonly currency: string;
  readonly splits: ReadonlyArray<{ accountPath: string; amount: string }>;
  readonly balanced: true;
}

function previewTransaction(
  document: GncXmlDocument,
  currency: string,
  built: readonly BuiltSplit[],
): TransactionPreview {
  return {
    currency,
    splits: built.map((split) => ({
      accountPath: accountPathOrGuid(document, split.accountGuid),
      amount: formatMoney(split.value, FRACTION),
    })),
    balanced: true,
  };
}

export interface CreateTransactionArgs {
  readonly date: string;
  readonly description: string;
  readonly currency?: string;
  readonly num?: string;
  readonly splits: readonly TransactionSplitArg[];
}

export function toolCreateTransaction(
  document: GncXmlDocument,
  visibleRows: readonly AccountRowLike[],
  defaultCurrency: string,
  args: CreateTransactionArgs,
  dryRun: boolean,
): { preview: TransactionPreview } | { transaction_id: string } {
  requireIsoDate("date", args.date);
  if (!args.description.trim()) throw new GncXmlError("Enter a description.");
  const built = buildTransactionSplits(visibleRows, args.splits);
  const currency = args.currency ?? defaultCurrency;
  if (dryRun) return { preview: previewTransaction(document, currency, built) };
  const posted = postBuiltSplits(
    document,
    {
      date: args.date,
      description: args.description,
      currency,
      ...(args.num !== undefined ? { num: args.num } : {}),
    },
    built,
  );
  return { transaction_id: posted.guid };
}

export interface ImportTransactionArgs extends CreateTransactionArgs {
  readonly statement_id: string;
}

export function toolImportTransaction(
  document: GncXmlDocument,
  visibleRows: readonly AccountRowLike[],
  defaultCurrency: string,
  args: ImportTransactionArgs,
  dryRun: boolean,
):
  | { statement_id: string; preview: TransactionPreview }
  | { transaction_id: string; statement_id: string } {
  const statement = document.statement(args.statement_id);
  if (!statement) throw new GncXmlError(`unknown statement_id "${args.statement_id}"`);
  requireIsoDate("date", args.date);
  if (!args.description.trim()) throw new GncXmlError("Enter a description.");
  const built = buildTransactionSplits(visibleRows, args.splits);
  const currency = args.currency ?? defaultCurrency;
  if (dryRun) {
    return {
      statement_id: args.statement_id,
      preview: previewTransaction(document, currency, built),
    };
  }
  const posted = postBuiltSplits(
    document,
    {
      date: args.date,
      description: args.description,
      currency,
      ...(args.num !== undefined ? { num: args.num } : {}),
    },
    built,
  );
  document.setTransactionStatementGuid(posted.guid, args.statement_id);
  return { transaction_id: posted.guid, statement_id: args.statement_id };
}

// MARK: - reconcile_split

export interface ReconcileSplitArgs {
  readonly transaction_id: string;
  readonly account_id: string;
  readonly state: "n" | "c" | "y";
  readonly reconcile_date?: string;
}

export function toolReconcileSplit(
  document: GncXmlDocument,
  args: ReconcileSplitArgs,
): { transaction_id: string; account_id: string; state: string } {
  const transaction = document.transaction(args.transaction_id);
  if (!transaction) {
    throw new GncXmlError(`unknown transaction_id "${args.transaction_id}"`);
  }
  const split = transaction.splits.find(
    (candidate) => candidate.accountGuid === args.account_id,
  );
  if (!split) {
    throw new GncXmlError(
      `transaction "${args.transaction_id}" has no split on account "${args.account_id}"`,
    );
  }
  document.setSplitReconcileState(
    args.transaction_id,
    split.guid,
    args.state,
    args.reconcile_date,
  );
  return {
    transaction_id: args.transaction_id,
    account_id: args.account_id,
    state: args.state,
  };
}

// MARK: - create_statement / complete_statement_reconciliation

export interface CreateStatementArgs {
  readonly account_id: string;
  readonly period_start: string;
  readonly period_end: string;
  readonly beginning_balance: string;
  readonly ending_balance: string;
  readonly source?: string;
}

export function toolCreateStatement(
  document: GncXmlDocument,
  createdAt: string,
  args: CreateStatementArgs,
): StatementView {
  const account = document.account(args.account_id);
  if (!account) throw new GncXmlError(`unknown account_id "${args.account_id}"`);
  const statement = document.createStatement(
    {
      accountGuid: args.account_id,
      periodStart: args.period_start,
      periodEnd: args.period_end,
      beginningBalance: parseAmount("beginning_balance", args.beginning_balance),
      endingBalance: parseAmount("ending_balance", args.ending_balance),
      source: args.source ?? "mcp",
      createdAt,
    },
    newGuid(),
  );
  return toStatementView(statement);
}

export interface CompleteStatementReconciliationArgs {
  readonly statement_id: string;
}

export function toolCompleteStatementReconciliation(
  document: GncXmlDocument,
  today: string,
  reconciledAt: string,
  args: CompleteStatementReconciliationArgs,
):
  | {
      reconciled: false;
      statement_id: string;
      live_balance: string;
      statement_ending_balance: string;
      difference: string;
    }
  | {
      reconciled: true;
      statement_id: string;
      transactions_reconciled: number;
      splits_reconciled: number;
    } {
  const statement = document.statement(args.statement_id);
  if (!statement) throw new GncXmlError(`unknown statement_id "${args.statement_id}"`);
  const liveBalance = accountBalanceAsOf(
    datedSplitsOf(document),
    statement.accountGuid,
    statement.periodEnd,
  );
  const difference = subtractMoney(liveBalance, statement.endingBalance);
  if (difference.num !== 0n) {
    return {
      reconciled: false,
      statement_id: args.statement_id,
      live_balance: formatMoney(liveBalance, FRACTION),
      statement_ending_balance: formatMoney(statement.endingBalance, FRACTION),
      difference: formatMoney(difference, FRACTION),
    };
  }

  // `transactionsForStatement` checks only each transaction's lightweight
  // retained-extras node for its statement guid -- never materializing
  // every transaction's splits (what `document.transactions()` would cost
  // here) just to find the ones tagged under this one statement.
  const taggedTransactions = document.transactionsForStatement(args.statement_id);
  let splitsReconciled = 0;
  for (const transaction of taggedTransactions) {
    for (const split of transaction.splits) {
      document.setSplitReconcileState(transaction.guid, split.guid, "y", today);
      splitsReconciled += 1;
    }
  }
  document.updateStatement(args.statement_id, { reconciledAt });

  return {
    reconciled: true,
    statement_id: args.statement_id,
    transactions_reconciled: taggedTransactions.length,
    splits_reconciled: splitsReconciled,
  };
}

// MARK: - create_budget / set_budget_amount

const BUDGET_PERIOD_TYPES = [
  "day",
  "week",
  "month",
  "end_of_month",
  "nth_weekday",
  "last_weekday",
  "year",
] as const;

export interface CreateBudgetArgs {
  readonly name: string;
  readonly description?: string;
  readonly start: string;
  readonly period_type: string;
  readonly multiplier?: number;
  readonly weekend_adjust?: WeekendAdjust;
  readonly period_count: number;
}

export function toolCreateBudget(
  document: GncXmlDocument,
  args: CreateBudgetArgs,
): { budget_id: string } {
  if (!args.name.trim() || args.name.length > 200) {
    throw new GncXmlError("Enter a name.");
  }
  requireIsoDate("start", args.start);
  if (!(BUDGET_PERIOD_TYPES as readonly string[]).includes(args.period_type)) {
    throw new GncXmlError("Choose how each period recurs.");
  }
  const multiplier = args.multiplier ?? 1;
  if (!Number.isInteger(multiplier) || multiplier < 1) {
    throw new GncXmlError("Enter a whole number of 1 or more.");
  }
  if (!Number.isInteger(args.period_count) || args.period_count < 1) {
    throw new GncXmlError("Enter a whole number of periods, 1 or more.");
  }
  const budget = document.createBudget(
    {
      name: args.name,
      ...(args.description !== undefined ? { description: args.description } : {}),
      periodCount: args.period_count,
      recurrence: {
        periodType: args.period_type as PeriodType,
        multiplier,
        start: args.start,
        weekendAdjust: args.weekend_adjust ?? "none",
      },
    },
    newGuid(),
  );
  return { budget_id: budget.guid };
}

export interface SetBudgetAmountArgs {
  readonly budget_id: string;
  readonly account_id: string;
  readonly period_index: number;
  readonly amount: string | null;
}

export function toolSetBudgetAmount(
  document: GncXmlDocument,
  args: SetBudgetAmountArgs,
): {
  budget_id: string;
  account_id: string;
  period_index: number;
  amount: string | null;
} {
  const budget = document.budget(args.budget_id);
  if (!budget) throw new GncXmlError(`unknown budget_id "${args.budget_id}"`);
  const account = document.account(args.account_id);
  if (!account) {
    throw new GncXmlError(
      `unknown account_id "${args.account_id}" (path: ${accountPathOrGuid(document, args.account_id)})`,
    );
  }
  if (!Number.isInteger(args.period_index) || args.period_index < 0) {
    throw new GncXmlError("periodIndex must be 0 or greater");
  }
  if (args.amount === null) {
    document.setBudgetAmount(budget.guid, args.account_id, args.period_index, null);
    return {
      budget_id: budget.guid,
      account_id: args.account_id,
      period_index: args.period_index,
      amount: null,
    };
  }
  const value = parseAmount("amount", args.amount);
  document.setBudgetAmount(budget.guid, args.account_id, args.period_index, value);
  return {
    budget_id: budget.guid,
    account_id: args.account_id,
    period_index: args.period_index,
    amount: args.amount,
  };
}

// MARK: - create_price / convert_money

export interface CreatePriceArgs {
  readonly commodity_space: string;
  readonly commodity_id: string;
  readonly currency_space: string;
  readonly currency_id: string;
  readonly time: string;
  readonly type?: string;
  readonly value: string;
}

export function toolCreatePrice(
  document: GncXmlDocument,
  args: CreatePriceArgs,
): { price_id: string } {
  if (!args.commodity_space || !args.commodity_id) {
    throw new GncXmlError("Enter the commodity.");
  }
  if (!args.currency_space || !args.currency_id) {
    throw new GncXmlError("Enter the currency.");
  }
  const value = parseAmount("value", args.value);
  const time = /^\d{4}-\d{2}-\d{2}$/.test(args.time)
    ? gncTimestamp(args.time)
    : args.time;
  const price = document.createPrice(
    {
      commodity: { space: args.commodity_space, id: args.commodity_id },
      currency: { space: args.currency_space, id: args.currency_id },
      time,
      ...(args.type !== undefined ? { type: args.type } : {}),
      value,
    },
    newGuid(),
  );
  return { price_id: price.guid };
}

export interface ConvertMoneyArgs {
  readonly amount: string;
  readonly from_space: string;
  readonly from_id: string;
  readonly to_space: string;
  readonly to_id: string;
  readonly as_of: string;
}

export function toolConvertMoney(
  document: GncXmlDocument,
  args: ConvertMoneyArgs,
): { amount: string; commodity: string } {
  const amount = parseAmount("amount", args.amount);
  const from = { space: args.from_space, id: args.from_id };
  const to = { space: args.to_space, id: args.to_id };
  const converted = document.convertMoney(amount, from, to, args.as_of);
  if (!converted) {
    throw new GncXmlError(
      `no price found for ${from.space}:${from.id} -> ${to.space}:${to.id}; use create_price first`,
    );
  }
  return {
    amount: formatMoney(converted, FRACTION),
    commodity: `${to.space}:${to.id}`,
  };
}

// MARK: - create_scheduled_transaction / approve_scheduled_instance / skip_scheduled_instance

const SCHEDULED_PERIOD_TYPES = [
  "once",
  "day",
  "week",
  "month",
  "end_of_month",
  "nth_weekday",
  "last_weekday",
  "year",
] as const;

export interface ScheduledSplitArg {
  readonly account_id: string;
  readonly amount: string;
}

function buildTemplateSplits(
  visibleRows: readonly AccountRowLike[],
  splits: readonly ScheduledSplitArg[],
): Array<{ accountGuid: string; value: Money }> {
  if (splits.length < 2) throw new GncXmlError("Use at least two splits.");
  const known = new Set(visibleRows.map((row) => row.guid));
  const built = splits.map((split) => {
    if (!known.has(split.account_id)) {
      throw new GncXmlError(`unknown account_id "${split.account_id}"`);
    }
    const value = parseAmount("a split", split.amount);
    if (equalsMoney(value, money(0n))) {
      throw new GncXmlError("A split's amount must not be zero.");
    }
    return { accountGuid: split.account_id, value };
  });
  const total = built.reduce((sum, split) => addMoney(sum, split.value), money(0n));
  if (!equalsMoney(total, money(0n))) {
    throw new GncXmlError("The splits must sum to zero.");
  }
  return built;
}

export interface CreateScheduledTransactionArgs {
  readonly name: string;
  readonly description: string;
  readonly currency?: string;
  readonly start: string;
  readonly period_type: string;
  readonly multiplier?: number;
  readonly weekend_adjust?: WeekendAdjust;
  readonly end_occurrences?: number;
  readonly end_date?: string;
  readonly auto_create?: boolean;
  readonly auto_create_notify?: boolean;
  readonly advance_create_days?: number;
  readonly advance_remind_days?: number;
  readonly splits: readonly ScheduledSplitArg[];
}

export function toolCreateScheduledTransaction(
  document: GncXmlDocument,
  visibleRows: readonly AccountRowLike[],
  defaultCurrency: string,
  args: CreateScheduledTransactionArgs,
): { scheduled_transaction_id: string } {
  if (!args.name.trim() || args.name.length > 200)
    throw new GncXmlError("Enter a name.");
  if (!args.description.trim() || args.description.length > 200) {
    throw new GncXmlError("Enter a description.");
  }
  requireIsoDate("start", args.start);
  if (!(SCHEDULED_PERIOD_TYPES as readonly string[]).includes(args.period_type)) {
    throw new GncXmlError("Choose how it recurs.");
  }
  const multiplier = args.multiplier ?? 1;
  if (!Number.isInteger(multiplier) || multiplier < 1) {
    throw new GncXmlError("Enter a whole number of 1 or more.");
  }
  if (args.end_occurrences !== undefined && args.end_date !== undefined) {
    throw new GncXmlError("end_occurrences and end_date are mutually exclusive");
  }
  const templateSplits = buildTemplateSplits(visibleRows, args.splits);
  const currency = { space: "CURRENCY", id: args.currency ?? defaultCurrency };
  const sx = document.createScheduledTransaction(
    {
      name: args.name,
      description: args.description,
      currency,
      enabled: true,
      ...(args.auto_create !== undefined ? { autoCreate: args.auto_create } : {}),
      ...(args.auto_create_notify !== undefined
        ? { autoCreateNotify: args.auto_create_notify }
        : {}),
      ...(args.advance_create_days !== undefined
        ? { advanceCreateDays: args.advance_create_days }
        : {}),
      ...(args.advance_remind_days !== undefined
        ? { advanceRemindDays: args.advance_remind_days }
        : {}),
      start: args.start,
      recurrence: {
        periodType: args.period_type as PeriodType,
        multiplier,
        start: args.start,
        weekendAdjust: args.weekend_adjust ?? "none",
      },
      templateSplits,
      ...(args.end_occurrences !== undefined
        ? { end: { occurrences: args.end_occurrences } }
        : {}),
      ...(args.end_date !== undefined ? { end: { date: args.end_date } } : {}),
    },
    {
      scheduledTransaction: newGuid(),
      templateAccount: newGuid(),
      templateTransaction: newGuid(),
      templateSplits: templateSplits.map(() => newGuid()),
      // Ignored by the engine if a Template Root already exists for this book.
      templateRoot: newGuid(),
    },
  );
  return { scheduled_transaction_id: sx.guid };
}

export interface ApproveScheduledInstanceArgs {
  readonly scheduled_transaction_id: string;
  readonly date: string;
}

export function toolApproveScheduledInstance(
  document: GncXmlDocument,
  args: ApproveScheduledInstanceArgs,
): { transaction_id: string } {
  const sx = document.scheduledTransaction(args.scheduled_transaction_id);
  if (!sx) {
    throw new GncXmlError(
      `unknown scheduled transaction ${args.scheduled_transaction_id}`,
    );
  }
  const posted = document.postScheduledInstance(
    args.scheduled_transaction_id,
    args.date,
    {
      transaction: newGuid(),
      splits: sx.templateSplits.map(() => newGuid()),
    },
  );
  return { transaction_id: posted.guid };
}

export interface SkipScheduledInstanceArgs {
  readonly scheduled_transaction_id: string;
  readonly date: string;
}

export function toolSkipScheduledInstance(
  document: GncXmlDocument,
  args: SkipScheduledInstanceArgs,
): { scheduled_transaction_id: string; date: string } {
  document.skipScheduledInstance(args.scheduled_transaction_id, args.date);
  return { scheduled_transaction_id: args.scheduled_transaction_id, date: args.date };
}
