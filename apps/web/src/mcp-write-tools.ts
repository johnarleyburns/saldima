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
  type BusinessEntryDiscountHow,
  type BusinessEntryDiscountType,
  businessPostingSplits,
  equalsMoney,
  evaluateScheduledFormula,
  formatDecimal,
  formatMoney,
  type GncXmlDocument,
  GncXmlError,
  type Guid,
  gncTimestamp,
  type Money,
  money,
  negateMoney,
  newGuid,
  type PeriodType,
  parseDecimal,
  parseMoneyHalfUp,
  subtractMoney,
  taxLineByCode,
  type UpdateTransactionSplitInput,
  type WeekendAdjust,
  type XmlScheduledTransaction,
} from "@saldima/gnucash";
import { accountPathOrGuid, hasDuplicateAccountPath } from "./account-view.ts";
import {
  type AccountRowLike,
  type BillDetailView,
  type BillLineView,
  billDetailView,
  billLineView,
  billOutstandingBalance,
  type CustomerView,
  type InvoiceDetailView,
  type InvoiceLineView,
  invoiceDetailView,
  invoiceLineView,
  invoiceOutstandingBalance,
  toCustomerView,
  toVendorView,
  type VendorView,
} from "./mcp-tools.ts";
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

interface BusinessLinePricingArgs {
  readonly tax_table_id?: string | null;
  readonly taxable?: boolean;
  readonly tax_included?: boolean;
  readonly discount?: string;
  readonly discount_type?: BusinessEntryDiscountType;
  readonly discount_how?: BusinessEntryDiscountHow;
}

function parseDiscountValue(text: string, type: BusinessEntryDiscountType): Money {
  let value: Money;
  try {
    value =
      type === "PERCENT"
        ? parseMoneyHalfUp(text, 10_000n)
        : parseMoneyHalfUp(text, FRACTION);
  } catch {
    throw new GncXmlError(`"${text}" is not a valid discount.`);
  }
  if (value.num < 0n) throw new GncXmlError("Discount cannot be negative.");
  if (type === "PERCENT" && value.num > value.denom * 100n) {
    throw new GncXmlError("Discount percentage cannot exceed 100.");
  }
  return value;
}

function validateBusinessDiscountType(value: string): BusinessEntryDiscountType {
  if (value !== "PERCENT" && value !== "AMOUNT") {
    throw new GncXmlError("Choose a valid discount type.");
  }
  return value;
}

function validateBusinessDiscountHow(value: string): BusinessEntryDiscountHow {
  if (value !== "PRETAX" && value !== "POSTTAX") {
    throw new GncXmlError("Choose a valid discount timing.");
  }
  return value;
}

function validateTaxTableId(
  document: GncXmlDocument,
  value: string | null,
): string | null {
  if (value === null || value === "") return null;
  if (!document.taxTable(value)) throw new GncXmlError("Choose a valid tax table.");
  return value;
}

// MARK: - create_account

export interface CreateAccountArgs {
  readonly name: string;
  readonly type: string;
  readonly parent_id?: string;
  readonly currency?: string;
  readonly commodity_space?: string;
  readonly commodity_id?: string;
  readonly code?: string;
  readonly description?: string;
  readonly hidden?: boolean;
  readonly placeholder?: boolean;
  readonly tax_us_code?: string | null;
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
  let commodity = { space: "CURRENCY", id: args.currency ?? defaultCurrency };
  if (args.commodity_space !== undefined || args.commodity_id !== undefined) {
    if (!args.commodity_space?.trim() || !args.commodity_id?.trim()) {
      throw new GncXmlError("Provide both commodity_space and commodity_id.");
    }
    commodity = { space: args.commodity_space.trim(), id: args.commodity_id.trim() };
    if (
      !document
        .commodities()
        .some((entry) => entry.space === commodity.space && entry.id === commodity.id)
    ) {
      throw new GncXmlError(`unknown commodity ${commodity.space}:${commodity.id}`);
    }
  }
  if (
    args.tax_us_code !== undefined &&
    args.tax_us_code !== null &&
    args.tax_us_code !== "" &&
    !taxLineByCode(args.tax_us_code)
  ) {
    throw new GncXmlError('Choose a valid tax line, or null for "Not tax-related".');
  }
  const account = document.createAccount(
    {
      name,
      type: args.type,
      parentGuid: args.parent_id ?? null,
      commodity,
      ...(args.code !== undefined ? { code: args.code } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.hidden !== undefined ? { hidden: args.hidden } : {}),
      ...(args.placeholder !== undefined ? { placeholder: args.placeholder } : {}),
    },
    newGuid(),
  );
  if (args.tax_us_code !== undefined) {
    document.updateAccount(account.guid, {
      taxUsCode: args.tax_us_code === "" ? null : args.tax_us_code,
    });
  }
  return { account_id: account.guid, path: accountPathOrGuid(document, account.guid) };
}

// MARK: - create_transaction / import_transaction

export interface TransactionSplitArg {
  readonly account_id: string;
  readonly amount: string;
  readonly memo?: string;
  readonly quantity?: string;
}

interface BuiltSplit {
  readonly accountGuid: string;
  readonly value: Money;
  readonly quantity?: Money;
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
    let quantity: Money | undefined;
    if (split.quantity !== undefined) {
      try {
        quantity = parseDecimal(split.quantity);
      } catch {
        throw new GncXmlError(`"${split.quantity}" is not a valid decimal quantity`);
      }
    }
    return {
      accountGuid: split.account_id,
      value,
      memo: split.memo ?? "",
      ...(quantity !== undefined ? { quantity } : {}),
    };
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
        ...(split.quantity !== undefined ? { quantity: split.quantity } : {}),
        memo: split.memo,
      })),
    },
    { transaction: newGuid(), splits: built.map(() => newGuid()) },
  );
}

export interface TransactionPreview {
  readonly currency: string;
  readonly splits: ReadonlyArray<{
    accountPath: string;
    amount: string;
    quantity?: string;
  }>;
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
      ...(split.quantity !== undefined
        ? { quantity: formatDecimal(split.quantity, 6) }
        : {}),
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

export interface UpdateTransactionArgs {
  readonly transaction_id: string;
  readonly date?: string;
  readonly description?: string;
  readonly currency?: string;
  readonly num?: string;
  readonly splits?: readonly TransactionSplitArg[];
}

export function toolUpdateTransaction(
  document: GncXmlDocument,
  visibleRows: readonly AccountRowLike[],
  defaultCurrency: string,
  args: UpdateTransactionArgs,
  dryRun: boolean,
):
  | { transaction_id: string; preview: TransactionPreview }
  | { transaction_id: string } {
  const existing = document.transaction(args.transaction_id);
  if (!existing) {
    throw new GncXmlError(`unknown transaction_id "${args.transaction_id}"`);
  }
  const hasField =
    args.date !== undefined ||
    args.description !== undefined ||
    args.currency !== undefined ||
    args.num !== undefined ||
    args.splits !== undefined;
  if (!hasField) throw new GncXmlError("Provide at least one field to update.");
  if (args.date !== undefined) requireIsoDate("date", args.date);
  if (args.description !== undefined && !args.description.trim()) {
    throw new GncXmlError("Enter a description.");
  }
  const currency = args.currency ?? existing.currency?.id ?? defaultCurrency;
  const built =
    args.splits !== undefined
      ? buildTransactionSplits(visibleRows, args.splits)
      : existing.splits.map((split) => ({
          accountGuid: split.accountGuid,
          value: split.value,
          ...(equalsMoney(split.quantity, split.value)
            ? {}
            : { quantity: split.quantity }),
          memo: split.memo,
        }));
  if (dryRun) {
    return {
      transaction_id: existing.guid,
      preview: previewTransaction(document, currency, built),
    };
  }
  const patch: {
    currency?: { space: string; id: string };
    datePosted?: string;
    dateEntered?: string;
    description?: string;
    num?: string;
    splits?: UpdateTransactionSplitInput[];
  } = {};
  if (args.currency !== undefined) patch.currency = { space: "CURRENCY", id: currency };
  if (args.date !== undefined) {
    patch.datePosted = gncTimestamp(args.date);
    patch.dateEntered = gncTimestamp(args.date);
  }
  if (args.description !== undefined) patch.description = args.description;
  if (args.num !== undefined) patch.num = args.num;
  if (args.splits !== undefined) {
    const usedExisting = new Set<string>();
    patch.splits = built.map((split, index) => {
      let old = existing.splits[index];
      if (old && usedExisting.has(old.guid)) old = undefined;
      if (old) usedExisting.add(old.guid);
      return {
        splitGuid: (old?.guid ?? newGuid()) as Guid,
        accountGuid: split.accountGuid,
        value: split.value,
        ...(split.quantity !== undefined ? { quantity: split.quantity } : {}),
        memo: split.memo,
        ...(old?.action !== undefined ? { action: old.action } : {}),
        ...(old?.reconcileState !== undefined
          ? { reconcileState: old.reconcileState }
          : {}),
        ...(old?.reconcileDate !== undefined
          ? { reconcileDate: old.reconcileDate }
          : {}),
        ...(old?.lotGuid !== undefined ? { lotGuid: old.lotGuid } : {}),
      };
    });
  }
  const updated = document.updateTransaction(args.transaction_id, patch);
  return { transaction_id: updated.guid };
}

export function toolDeleteTransaction(
  document: GncXmlDocument,
  args: { readonly transaction_id: string },
): { transaction_id: string; description: string; deleted: true } {
  const transaction = document.transaction(args.transaction_id);
  if (!transaction) {
    throw new GncXmlError(`unknown transaction_id "${args.transaction_id}"`);
  }
  document.deleteTransaction(transaction.guid);
  return {
    transaction_id: transaction.guid,
    description: transaction.description,
    deleted: true,
  };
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
  // `GncXmlDocument.accountBalanceAsOf` answers from `accountBalanceIndex`'s
  // per-account checkpoints in O(log n) (Lever 2) -- never materializing a
  // single split, let alone the whole book's, the way the old
  // `datedSplitsOf(document)` + `./balances.ts`'s linear-scan
  // `accountBalanceAsOf` did.
  const liveBalance = document.accountBalanceAsOf(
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
  readonly formula?: string;
  readonly memo?: string;
  readonly action?: string;
}

function buildTemplateSplits(
  visibleRows: readonly AccountRowLike[],
  splits: readonly ScheduledSplitArg[],
): Array<{
  accountGuid: string;
  value: Money;
  formula?: string;
  memo?: string;
  action?: string;
}> {
  if (splits.length < 2) throw new GncXmlError("Use at least two splits.");
  const known = new Set(visibleRows.map((row) => row.guid));
  const built = splits.map((split) => {
    if (!known.has(split.account_id)) {
      throw new GncXmlError(`unknown account_id "${split.account_id}"`);
    }
    const rawValue = parseAmount("a split", split.amount);
    if (equalsMoney(rawValue, money(0n))) {
      throw new GncXmlError("A split's amount must not be zero.");
    }
    let value = rawValue;
    let formula: string | undefined;
    if (split.formula !== undefined && split.formula.trim() !== "") {
      formula = split.formula.trim();
      let evaluated: Money;
      try {
        evaluated = evaluateScheduledFormula(formula);
      } catch {
        throw new GncXmlError(`Invalid split formula "${split.formula}".`);
      }
      const magnitude = evaluated.num < 0n ? negateMoney(evaluated) : evaluated;
      if (equalsMoney(magnitude, money(0n))) {
        throw new GncXmlError("A split's formula must not evaluate to zero.");
      }
      value = rawValue.num >= 0n ? magnitude : negateMoney(magnitude);
    }
    return {
      accountGuid: split.account_id,
      value,
      ...(formula !== undefined ? { formula } : {}),
      ...(split.memo !== undefined && split.memo !== "" ? { memo: split.memo } : {}),
      ...(split.action !== undefined && split.action !== ""
        ? { action: split.action }
        : {}),
    };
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

// MARK: - update/delete/enable/disable scheduled transaction

export interface ScheduledTransactionSettingsView {
  readonly scheduled_transaction_id: string;
  readonly name: string;
  readonly description: string;
  readonly currency: string;
  readonly enabled: boolean;
  readonly auto_create: boolean;
  readonly auto_create_notify: boolean;
  readonly advance_create_days: number;
  readonly advance_remind_days: number;
  readonly start: string;
  readonly last_occurred: string | null;
  readonly recurrence: XmlScheduledTransaction["recurrence"];
  readonly end: XmlScheduledTransaction["end"];
  readonly template_splits: Array<{
    readonly account_id: string;
    readonly account_path: string;
    readonly amount: string;
    readonly formula: string | null;
    readonly memo: string;
    readonly action: string;
  }>;
}

function scheduledSettingsView(
  document: GncXmlDocument,
  sx: XmlScheduledTransaction,
): ScheduledTransactionSettingsView {
  return {
    scheduled_transaction_id: sx.guid,
    name: sx.name,
    description: sx.description,
    currency: sx.currency.id,
    enabled: sx.enabled,
    auto_create: sx.autoCreate,
    auto_create_notify: sx.autoCreateNotify,
    advance_create_days: sx.advanceCreateDays,
    advance_remind_days: sx.advanceRemindDays,
    start: sx.start,
    last_occurred: sx.lastOccurred,
    recurrence: sx.recurrence,
    end: sx.end,
    template_splits: sx.templateSplits.map((split) => ({
      account_id: split.accountGuid,
      account_path: accountPathOrGuid(document, split.accountGuid),
      amount: formatMoney(split.value, FRACTION),
      formula: split.formula ?? null,
      memo: split.memo ?? "",
      action: split.action ?? "",
    })),
  };
}

function requireScheduledTransaction(
  document: GncXmlDocument,
  scheduledTransactionId: string,
): XmlScheduledTransaction {
  const sx = document.scheduledTransaction(scheduledTransactionId);
  if (!sx) {
    throw new GncXmlError(`unknown scheduled transaction ${scheduledTransactionId}`);
  }
  return sx;
}

function requireNonNegativeInteger(label: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new GncXmlError(`${label} must be a whole number of 0 or more`);
  }
  return value;
}

export interface UpdateScheduledTransactionArgs {
  readonly scheduled_transaction_id: string;
  readonly name?: string;
  readonly description?: string;
  readonly currency?: string;
  readonly enabled?: boolean;
  readonly auto_create?: boolean;
  readonly auto_create_notify?: boolean;
  readonly advance_create_days?: number;
  readonly advance_remind_days?: number;
  readonly start?: string;
  readonly period_type?: string;
  readonly multiplier?: number;
  readonly weekend_adjust?: WeekendAdjust;
  readonly end_occurrences?: number;
  readonly end_date?: string;
  readonly clear_end?: boolean;
  readonly splits?: readonly ScheduledSplitArg[];
}

export function toolUpdateScheduledTransaction(
  document: GncXmlDocument,
  args: UpdateScheduledTransactionArgs,
  visibleRows?: readonly AccountRowLike[],
): ScheduledTransactionSettingsView {
  requireScheduledTransaction(document, args.scheduled_transaction_id);
  const patch: {
    name?: string;
    description?: string;
    enabled?: boolean;
    autoCreate?: boolean;
    autoCreateNotify?: boolean;
    advanceCreateDays?: number;
    advanceRemindDays?: number;
    start?: string;
    periodType?: PeriodType;
    multiplier?: number;
    weekendAdjust?: WeekendAdjust;
    end?: { readonly occurrences: number } | { readonly date: string } | null;
    currency?: { readonly space: string; readonly id: string };
    templateSplits?: Array<{
      readonly accountGuid: string;
      readonly value: Money;
      readonly formula?: string;
      readonly memo?: string;
      readonly action?: string;
    }>;
  } = {};
  if (args.name !== undefined) {
    const name = args.name.trim();
    if (!name || name.length > 200) throw new GncXmlError("Enter a name.");
    patch.name = name;
  }
  if (args.description !== undefined) {
    const description = args.description.trim();
    if (!description || description.length > 200) {
      throw new GncXmlError("Enter a description.");
    }
    patch.description = description;
  }
  if (args.enabled !== undefined) patch.enabled = args.enabled;
  if (args.auto_create !== undefined) patch.autoCreate = args.auto_create;
  if (args.auto_create_notify !== undefined) {
    patch.autoCreateNotify = args.auto_create_notify;
  }
  if (args.advance_create_days !== undefined) {
    patch.advanceCreateDays = requireNonNegativeInteger(
      "advance_create_days",
      args.advance_create_days,
    );
  }
  if (args.advance_remind_days !== undefined) {
    patch.advanceRemindDays = requireNonNegativeInteger(
      "advance_remind_days",
      args.advance_remind_days,
    );
  }
  if (args.start !== undefined) {
    requireIsoDate("start", args.start);
    patch.start = args.start;
  }
  if (args.period_type !== undefined) {
    if (!(SCHEDULED_PERIOD_TYPES as readonly string[]).includes(args.period_type)) {
      throw new GncXmlError("Choose how it recurs.");
    }
    patch.periodType = args.period_type as PeriodType;
  }
  if (args.multiplier !== undefined) {
    if (!Number.isInteger(args.multiplier) || args.multiplier < 1) {
      throw new GncXmlError("Enter a whole number of 1 or more.");
    }
    patch.multiplier = args.multiplier;
  }
  if (args.weekend_adjust !== undefined) {
    if (!["none", "back", "forward"].includes(args.weekend_adjust)) {
      throw new GncXmlError("Choose a valid weekend adjustment.");
    }
    patch.weekendAdjust = args.weekend_adjust;
  }
  if (args.end_occurrences !== undefined && args.end_date !== undefined) {
    throw new GncXmlError("end_occurrences and end_date are mutually exclusive");
  }
  if (
    args.clear_end === true &&
    (args.end_occurrences !== undefined || args.end_date !== undefined)
  ) {
    throw new GncXmlError(
      "clear_end is mutually exclusive with end_occurrences and end_date",
    );
  }
  if (args.end_occurrences !== undefined) {
    if (!Number.isInteger(args.end_occurrences) || args.end_occurrences < 1) {
      throw new GncXmlError("Enter a whole number of 1 or more.");
    }
    patch.end = { occurrences: args.end_occurrences };
  } else if (args.end_date !== undefined) {
    requireIsoDate("end_date", args.end_date);
    patch.end = { date: args.end_date };
  } else if (args.clear_end === true) {
    patch.end = null;
  }
  if (args.currency !== undefined) {
    const currency = args.currency.trim();
    if (!currency) throw new GncXmlError("Enter a currency.");
    patch.currency = { space: "CURRENCY", id: currency };
  }
  let templateSplitIds: Array<ReturnType<typeof newGuid>> | undefined;
  if (args.splits !== undefined) {
    const splits = buildTemplateSplits(visibleRows ?? [], args.splits);
    patch.templateSplits = splits;
    templateSplitIds = splits.map(() => newGuid());
  }
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  const updated = document.updateScheduledTransaction(
    args.scheduled_transaction_id,
    patch,
    templateSplitIds ? { templateSplits: templateSplitIds } : undefined,
  );
  return scheduledSettingsView(document, updated);
}

export function toolEnableScheduledTransaction(
  document: GncXmlDocument,
  args: { readonly scheduled_transaction_id: string },
): ScheduledTransactionSettingsView {
  return toolUpdateScheduledTransaction(document, {
    scheduled_transaction_id: args.scheduled_transaction_id,
    enabled: true,
  });
}

export function toolDisableScheduledTransaction(
  document: GncXmlDocument,
  args: { readonly scheduled_transaction_id: string },
): ScheduledTransactionSettingsView {
  return toolUpdateScheduledTransaction(document, {
    scheduled_transaction_id: args.scheduled_transaction_id,
    enabled: false,
  });
}

export interface DeleteScheduledTransactionArgs {
  readonly scheduled_transaction_id: string;
}

export function toolDeleteScheduledTransaction(
  document: GncXmlDocument,
  args: DeleteScheduledTransactionArgs,
): {
  scheduled_transaction_id: string;
  name: string;
  deleted: true;
} {
  const sx = requireScheduledTransaction(document, args.scheduled_transaction_id);
  document.deleteScheduledTransaction(sx.guid);
  return { scheduled_transaction_id: sx.guid, name: sx.name, deleted: true };
}

// MARK: - void/unvoid/reverse transaction

export interface VoidTransactionArgs {
  readonly transaction_id: string;
  readonly reason: string;
}

export function toolVoidTransaction(
  document: GncXmlDocument,
  voidTime: string,
  args: VoidTransactionArgs,
): { transaction_id: string; voided: true; reason: string } {
  if (!document.transaction(args.transaction_id)) {
    throw new GncXmlError(`unknown transaction_id "${args.transaction_id}"`);
  }
  const reason = args.reason.trim();
  if (!reason) {
    throw new GncXmlError("a reason is required to void a transaction");
  }
  document.voidTransaction(args.transaction_id, reason, voidTime);
  return { transaction_id: args.transaction_id, voided: true, reason };
}

export function toolUnvoidTransaction(
  document: GncXmlDocument,
  args: { readonly transaction_id: string },
): { transaction_id: string; voided: false } {
  if (!document.transaction(args.transaction_id)) {
    throw new GncXmlError(`unknown transaction_id "${args.transaction_id}"`);
  }
  document.unvoidTransaction(args.transaction_id);
  return { transaction_id: args.transaction_id, voided: false };
}

export interface ReverseTransactionArgs {
  readonly transaction_id: string;
  readonly date?: string;
  readonly description?: string;
}

export function toolReverseTransaction(
  document: GncXmlDocument,
  args: ReverseTransactionArgs,
): {
  transaction_id: string;
  reverses_transaction_id: string;
  date: string;
  description: string;
} {
  const original = document.transaction(args.transaction_id);
  if (!original) {
    throw new GncXmlError(`unknown transaction_id "${args.transaction_id}"`);
  }
  if (args.date !== undefined) requireIsoDate("date", args.date);
  let descriptionOverride: string | undefined;
  if (args.description !== undefined) {
    descriptionOverride = args.description.trim();
    if (!descriptionOverride) throw new GncXmlError("Enter a description.");
  }
  const reversed = document.reverseTransaction(
    args.transaction_id,
    {
      ...(args.date !== undefined
        ? {
            datePosted: gncTimestamp(args.date),
            dateEntered: gncTimestamp(args.date),
          }
        : {}),
      ...(descriptionOverride !== undefined
        ? { description: descriptionOverride }
        : {}),
    },
    {
      transaction: newGuid(),
      splits: original.splits.map(() => newGuid()),
    },
  );
  return {
    transaction_id: reversed.guid,
    reverses_transaction_id: args.transaction_id,
    date: reversed.datePosted.slice(0, 10),
    description: reversed.description,
  };
}

// MARK: - update/delete account, budget, price, statement

export interface UpdateAccountArgs {
  readonly account_id: string;
  readonly name?: string;
  readonly type?: string;
  readonly parent_id?: string | null;
  readonly code?: string;
  readonly description?: string;
  readonly hidden?: boolean;
  readonly placeholder?: boolean;
  readonly tax_us_code?: string | null;
}

export function toolUpdateAccount(
  document: GncXmlDocument,
  visibleRows: readonly AccountRowLike[],
  accountTypes: readonly string[],
  args: UpdateAccountArgs,
): { account_id: string; path: string } {
  const account = document.account(args.account_id);
  if (!account) throw new GncXmlError(`unknown account_id "${args.account_id}"`);
  if (!visibleRows.some((row) => row.guid === args.account_id)) {
    throw new GncXmlError(`account "${args.account_id}" is not editable`);
  }
  const patch: {
    name?: string;
    type?: string;
    parentGuid?: string | null;
    code?: string;
    description?: string;
    hidden?: boolean;
    placeholder?: boolean;
    taxUsCode?: string | null;
  } = {};
  let finalName = account.name;
  if (args.name !== undefined) {
    const name = args.name.trim();
    if (!name || name.length > 200) {
      throw new GncXmlError("Enter a name and choose a valid account type.");
    }
    patch.name = name;
    finalName = name;
  }
  if (args.type !== undefined) {
    if (!accountTypes.includes(args.type)) {
      throw new GncXmlError("Enter a name and choose a valid account type.");
    }
    patch.type = args.type;
  }
  let finalParent = account.parentGuid;
  if (args.parent_id !== undefined) {
    const parentId =
      args.parent_id === null || args.parent_id === "" ? null : args.parent_id;
    if (parentId !== null) {
      if (!visibleRows.some((row) => row.guid === parentId)) {
        throw new GncXmlError(
          "Choose a parent that is not this account or one of its children.",
        );
      }
      const descendants = new Set<string>([args.account_id]);
      let added = true;
      while (added) {
        added = false;
        for (const candidate of document.accounts()) {
          if (
            candidate.parentGuid &&
            descendants.has(candidate.parentGuid) &&
            !descendants.has(candidate.guid)
          ) {
            descendants.add(candidate.guid);
            added = true;
          }
        }
      }
      if (descendants.has(parentId)) {
        throw new GncXmlError(
          "Choose a parent that is not this account or one of its children.",
        );
      }
    }
    patch.parentGuid = parentId;
    finalParent = parentId;
  }
  if (args.name !== undefined || args.parent_id !== undefined) {
    if (hasDuplicateAccountPath(document, finalParent, finalName, args.account_id)) {
      throw new GncXmlError(
        `An account named "${finalName}" already exists under that parent.`,
      );
    }
  }
  if (args.code !== undefined) patch.code = args.code;
  if (args.description !== undefined) patch.description = args.description;
  if (args.hidden !== undefined) patch.hidden = args.hidden;
  if (args.placeholder !== undefined) patch.placeholder = args.placeholder;
  if (args.tax_us_code !== undefined) {
    if (
      args.tax_us_code !== null &&
      args.tax_us_code !== "" &&
      !taxLineByCode(args.tax_us_code) &&
      args.tax_us_code !== account.taxUsCode
    ) {
      throw new GncXmlError('Choose a valid tax line, or null for "Not tax-related".');
    }
    patch.taxUsCode = args.tax_us_code === "" ? null : args.tax_us_code;
  }
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  const updated = document.updateAccount(args.account_id, patch);
  return {
    account_id: updated.guid,
    path: accountPathOrGuid(document, updated.guid),
  };
}

export function toolDeleteAccount(
  document: GncXmlDocument,
  visibleRows: readonly AccountRowLike[],
  args: { readonly account_id: string },
): { account_id: string; deleted: true } {
  const account = document.account(args.account_id);
  if (!account) throw new GncXmlError(`unknown account_id "${args.account_id}"`);
  if (!visibleRows.some((row) => row.guid === args.account_id)) {
    throw new GncXmlError(`account "${args.account_id}" is not editable`);
  }
  if (
    document.accounts().some((candidate) => candidate.parentGuid === args.account_id)
  ) {
    throw new GncXmlError("Move or delete this account's children before deleting it.");
  }
  if (
    document.transactionsMatching({ accountGuid: args.account_id, limit: 1 })
      .totalMatched > 0
  ) {
    throw new GncXmlError("This account has transactions and cannot be deleted.");
  }
  document.deleteAccount(args.account_id);
  return { account_id: args.account_id, deleted: true };
}

export interface UpdateBudgetArgs {
  readonly budget_id: string;
  readonly name?: string;
  readonly description?: string;
  readonly period_count?: number;
  readonly start?: string;
  readonly period_type?: string;
  readonly multiplier?: number;
  readonly weekend_adjust?: WeekendAdjust;
}

const BUDGET_UPDATE_PERIOD_TYPES = [
  "day",
  "week",
  "month",
  "end_of_month",
  "nth_weekday",
  "last_weekday",
  "year",
] as const;

export function toolUpdateBudget(
  document: GncXmlDocument,
  args: UpdateBudgetArgs,
): {
  budget_id: string;
  name: string;
  description: string;
  period_count: number;
  recurrence: unknown;
} {
  const budget = document.budget(args.budget_id);
  if (!budget) throw new GncXmlError(`unknown budget_id "${args.budget_id}"`);
  const patch: {
    name?: string;
    description?: string;
    periodCount?: number;
    recurrence?: {
      periodType: PeriodType;
      multiplier: number;
      start: string;
      weekendAdjust: WeekendAdjust;
    };
  } = {};
  if (args.name !== undefined) {
    const name = args.name.trim();
    if (!name || name.length > 200) throw new GncXmlError("Enter a name.");
    patch.name = name;
  }
  if (args.description !== undefined) {
    if (args.description.length > 200) {
      throw new GncXmlError("Description must be 200 characters or fewer.");
    }
    patch.description = args.description;
  }
  if (args.period_count !== undefined) {
    if (!Number.isInteger(args.period_count) || args.period_count < 1) {
      throw new GncXmlError("Enter a whole number of periods, 1 or more.");
    }
    patch.periodCount = args.period_count;
  }
  const recurrenceTouched =
    args.start !== undefined ||
    args.period_type !== undefined ||
    args.multiplier !== undefined ||
    args.weekend_adjust !== undefined;
  if (recurrenceTouched) {
    if (args.start !== undefined) requireIsoDate("start", args.start);
    if (
      args.period_type !== undefined &&
      !(BUDGET_UPDATE_PERIOD_TYPES as readonly string[]).includes(args.period_type)
    ) {
      throw new GncXmlError("Choose how each period recurs.");
    }
    if (
      args.multiplier !== undefined &&
      (!Number.isInteger(args.multiplier) || args.multiplier < 1)
    ) {
      throw new GncXmlError("Enter a whole number of 1 or more.");
    }
    if (
      args.weekend_adjust !== undefined &&
      !["none", "back", "forward"].includes(args.weekend_adjust)
    ) {
      throw new GncXmlError("Choose a valid weekend adjustment.");
    }
    patch.recurrence = {
      periodType:
        (args.period_type as PeriodType | undefined) ?? budget.recurrence.periodType,
      multiplier: args.multiplier ?? budget.recurrence.multiplier,
      start: args.start ?? budget.recurrence.start,
      weekendAdjust: args.weekend_adjust ?? budget.recurrence.weekendAdjust,
    };
  }
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  const updated = document.updateBudget(args.budget_id, patch);
  return {
    budget_id: updated.guid,
    name: updated.name,
    description: updated.description,
    period_count: updated.periodCount,
    recurrence: updated.recurrence,
  };
}

export function toolDeleteBudget(
  document: GncXmlDocument,
  args: { readonly budget_id: string },
): { budget_id: string; name: string; deleted: true } {
  const budget = document.budget(args.budget_id);
  if (!budget) throw new GncXmlError(`unknown budget_id "${args.budget_id}"`);
  document.deleteBudget(budget.guid);
  return { budget_id: budget.guid, name: budget.name, deleted: true };
}

function priceResult(price: {
  readonly guid: string;
  readonly commodity: { readonly space: string; readonly id: string };
  readonly currency: { readonly space: string; readonly id: string };
  readonly time: string;
  readonly source: string;
  readonly type: string;
  readonly value: Money;
}) {
  return {
    price_id: price.guid,
    commodity: `${price.commodity.space}:${price.commodity.id}`,
    currency: `${price.currency.space}:${price.currency.id}`,
    time: price.time,
    source: price.source,
    type: price.type,
    value: formatMoney(price.value, FRACTION),
  };
}

export interface UpdatePriceArgs {
  readonly price_id: string;
  readonly time?: string;
  readonly type?: string;
  readonly value?: string;
}

export function toolUpdatePrice(
  document: GncXmlDocument,
  args: UpdatePriceArgs,
): ReturnType<typeof priceResult> {
  const price = document.price(args.price_id);
  if (!price) throw new GncXmlError(`unknown price_id "${args.price_id}"`);
  const patch: { time?: string; type?: string; value?: Money } = {};
  if (args.time !== undefined) {
    const time = args.time.trim();
    if (!time) throw new GncXmlError("Enter a valid time.");
    patch.time = /^\d{4}-\d{2}-\d{2}$/.test(time) ? gncTimestamp(time) : time;
  }
  if (args.type !== undefined) patch.type = args.type;
  if (args.value !== undefined) patch.value = parseAmount("value", args.value);
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  return priceResult(document.updatePrice(args.price_id, patch));
}

export function toolDeletePrice(
  document: GncXmlDocument,
  args: { readonly price_id: string },
): { price_id: string; deleted: true } {
  const price = document.price(args.price_id);
  if (!price) throw new GncXmlError(`unknown price_id "${args.price_id}"`);
  document.deletePrice(price.guid);
  return { price_id: price.guid, deleted: true };
}

export interface UpdateStatementArgs {
  readonly statement_id: string;
  readonly period_start?: string;
  readonly period_end?: string;
  readonly beginning_balance?: string;
  readonly ending_balance?: string;
  readonly source?: string;
  readonly reconciled_at?: string | null;
}

export function toolUpdateStatement(
  document: GncXmlDocument,
  args: UpdateStatementArgs,
): StatementView {
  if (!document.statement(args.statement_id)) {
    throw new GncXmlError(`unknown statement_id "${args.statement_id}"`);
  }
  const patch: {
    periodStart?: string;
    periodEnd?: string;
    beginningBalance?: Money;
    endingBalance?: Money;
    source?: string;
    reconciledAt?: string | null;
  } = {};
  if (args.period_start !== undefined) {
    requireIsoDate("period_start", args.period_start);
    patch.periodStart = args.period_start;
  }
  if (args.period_end !== undefined) {
    requireIsoDate("period_end", args.period_end);
    patch.periodEnd = args.period_end;
  }
  if (args.beginning_balance !== undefined) {
    patch.beginningBalance = parseAmount("beginning_balance", args.beginning_balance);
  }
  if (args.ending_balance !== undefined) {
    patch.endingBalance = parseAmount("ending_balance", args.ending_balance);
  }
  if (args.source !== undefined) patch.source = args.source;
  if (args.reconciled_at !== undefined) patch.reconciledAt = args.reconciled_at;
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  return toStatementView(document.updateStatement(args.statement_id, patch));
}

export function toolDeleteStatement(
  document: GncXmlDocument,
  args: { readonly statement_id: string },
): { statement_id: string; deleted: true } {
  const statement = document.statement(args.statement_id);
  if (!statement) throw new GncXmlError(`unknown statement_id "${args.statement_id}"`);
  document.deleteStatement(statement.guid);
  return { statement_id: statement.guid, deleted: true };
}

// MARK: - customers and vendors

export interface CreateCustomerArgs {
  readonly name: string;
  readonly customer_number?: string;
  readonly address_name?: string;
  readonly address_line1?: string;
  readonly address_line2?: string;
  readonly phone?: string;
  readonly email?: string;
  readonly notes?: string;
  readonly currency?: string;
}

export function toolCreateCustomer(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: CreateCustomerArgs,
): CustomerView {
  const name = args.name.trim();
  if (!name || name.length > 200) throw new GncXmlError("Enter a name.");
  const currency = (args.currency ?? defaultCurrency).trim();
  if (!currency) throw new GncXmlError("Enter a valid currency.");
  const customer = document.createCustomer(
    {
      name,
      ...(args.customer_number !== undefined
        ? { customerNumber: args.customer_number }
        : {}),
      ...(args.address_name !== undefined ? { addressName: args.address_name } : {}),
      ...(args.address_line1 !== undefined ? { addressLine1: args.address_line1 } : {}),
      ...(args.address_line2 !== undefined ? { addressLine2: args.address_line2 } : {}),
      ...(args.phone !== undefined ? { phone: args.phone } : {}),
      ...(args.email !== undefined ? { email: args.email } : {}),
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      currency: { space: "CURRENCY", id: currency },
    },
    newGuid(),
  );
  return toCustomerView(customer);
}

export interface UpdateCustomerArgs {
  readonly customer_id: string;
  readonly name?: string;
  readonly customer_number?: string;
  readonly address_name?: string;
  readonly address_line1?: string;
  readonly address_line2?: string;
  readonly phone?: string;
  readonly email?: string;
  readonly notes?: string;
  readonly active?: boolean;
  readonly currency?: string;
}

export function toolUpdateCustomer(
  document: GncXmlDocument,
  args: UpdateCustomerArgs,
): CustomerView {
  if (!document.customer(args.customer_id)) {
    throw new GncXmlError(`unknown customer_id "${args.customer_id}"`);
  }
  const patch: {
    name?: string;
    customerNumber?: string;
    addressName?: string;
    addressLine1?: string;
    addressLine2?: string;
    phone?: string;
    email?: string;
    notes?: string;
    active?: boolean;
    currency?: { space: string; id: string };
  } = {};
  if (args.name !== undefined) {
    const name = args.name.trim();
    if (!name || name.length > 200) throw new GncXmlError("Enter a name.");
    patch.name = name;
  }
  if (args.customer_number !== undefined) patch.customerNumber = args.customer_number;
  if (args.address_name !== undefined) patch.addressName = args.address_name;
  if (args.address_line1 !== undefined) patch.addressLine1 = args.address_line1;
  if (args.address_line2 !== undefined) patch.addressLine2 = args.address_line2;
  if (args.phone !== undefined) patch.phone = args.phone;
  if (args.email !== undefined) patch.email = args.email;
  if (args.notes !== undefined) patch.notes = args.notes;
  if (args.active !== undefined) patch.active = args.active;
  if (args.currency !== undefined) {
    const currency = args.currency.trim();
    if (!currency) throw new GncXmlError("Enter a valid currency.");
    patch.currency = { space: "CURRENCY", id: currency };
  }
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  return toCustomerView(document.updateCustomer(args.customer_id, patch));
}

export function toolDeleteCustomer(
  document: GncXmlDocument,
  args: { readonly customer_id: string },
): { customer_id: string; deleted: true } {
  const customer = document.customer(args.customer_id);
  if (!customer) throw new GncXmlError(`unknown customer_id "${args.customer_id}"`);
  if (document.customerInUse(customer.guid)) {
    throw new GncXmlError("This client has invoices and cannot be deleted.");
  }
  document.deleteCustomer(customer.guid);
  return { customer_id: customer.guid, deleted: true };
}

export interface CreateVendorArgs {
  readonly name: string;
  readonly vendor_number?: string;
  readonly address_name?: string;
  readonly address_line1?: string;
  readonly address_line2?: string;
  readonly phone?: string;
  readonly email?: string;
  readonly notes?: string;
  readonly currency?: string;
}

export function toolCreateVendor(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: CreateVendorArgs,
): VendorView {
  const name = args.name.trim();
  if (!name || name.length > 200) throw new GncXmlError("Enter a name.");
  const currency = (args.currency ?? defaultCurrency).trim();
  if (!currency) throw new GncXmlError("Enter a valid currency.");
  const vendor = document.createVendor(
    {
      name,
      ...(args.vendor_number !== undefined ? { vendorNumber: args.vendor_number } : {}),
      ...(args.address_name !== undefined ? { addressName: args.address_name } : {}),
      ...(args.address_line1 !== undefined ? { addressLine1: args.address_line1 } : {}),
      ...(args.address_line2 !== undefined ? { addressLine2: args.address_line2 } : {}),
      ...(args.phone !== undefined ? { phone: args.phone } : {}),
      ...(args.email !== undefined ? { email: args.email } : {}),
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      currency: { space: "CURRENCY", id: currency },
    },
    newGuid(),
  );
  return toVendorView(vendor);
}

export interface UpdateVendorArgs {
  readonly vendor_id: string;
  readonly name?: string;
  readonly vendor_number?: string;
  readonly address_name?: string;
  readonly address_line1?: string;
  readonly address_line2?: string;
  readonly phone?: string;
  readonly email?: string;
  readonly notes?: string;
  readonly active?: boolean;
  readonly currency?: string;
}

export function toolUpdateVendor(
  document: GncXmlDocument,
  args: UpdateVendorArgs,
): VendorView {
  if (!document.vendor(args.vendor_id)) {
    throw new GncXmlError(`unknown vendor_id "${args.vendor_id}"`);
  }
  const patch: {
    name?: string;
    vendorNumber?: string;
    addressName?: string;
    addressLine1?: string;
    addressLine2?: string;
    phone?: string;
    email?: string;
    notes?: string;
    active?: boolean;
    currency?: { space: string; id: string };
  } = {};
  if (args.name !== undefined) {
    const name = args.name.trim();
    if (!name || name.length > 200) throw new GncXmlError("Enter a name.");
    patch.name = name;
  }
  if (args.vendor_number !== undefined) patch.vendorNumber = args.vendor_number;
  if (args.address_name !== undefined) patch.addressName = args.address_name;
  if (args.address_line1 !== undefined) patch.addressLine1 = args.address_line1;
  if (args.address_line2 !== undefined) patch.addressLine2 = args.address_line2;
  if (args.phone !== undefined) patch.phone = args.phone;
  if (args.email !== undefined) patch.email = args.email;
  if (args.notes !== undefined) patch.notes = args.notes;
  if (args.active !== undefined) patch.active = args.active;
  if (args.currency !== undefined) {
    const currency = args.currency.trim();
    if (!currency) throw new GncXmlError("Enter a valid currency.");
    patch.currency = { space: "CURRENCY", id: currency };
  }
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  return toVendorView(document.updateVendor(args.vendor_id, patch));
}

export function toolDeleteVendor(
  document: GncXmlDocument,
  args: { readonly vendor_id: string },
): { vendor_id: string; deleted: true } {
  const vendor = document.vendor(args.vendor_id);
  if (!vendor) throw new GncXmlError(`unknown vendor_id "${args.vendor_id}"`);
  if (document.vendorInUse(vendor.guid)) {
    throw new GncXmlError("This vendor has bills and cannot be deleted.");
  }
  document.deleteVendor(vendor.guid);
  return { vendor_id: vendor.guid, deleted: true };
}

// MARK: - invoices and bills

export interface CreateInvoiceArgs {
  readonly customer_id: string;
  readonly invoice_number: string;
  readonly date_opened: string;
  readonly notes?: string;
  readonly terms_id?: string | null;
  readonly billing_id?: string;
  readonly currency?: string;
}

export function toolCreateInvoice(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: CreateInvoiceArgs,
): InvoiceDetailView {
  if (!document.customer(args.customer_id)) {
    throw new GncXmlError(`unknown customer_id "${args.customer_id}"`);
  }
  const invoiceNumber = args.invoice_number.trim();
  if (!invoiceNumber) throw new GncXmlError("Enter an invoice number.");
  requireIsoDate("date_opened", args.date_opened);
  const currency = (args.currency ?? defaultCurrency).trim();
  if (!currency) throw new GncXmlError("Enter a valid currency.");
  if (args.terms_id !== undefined && args.terms_id !== null && args.terms_id !== "") {
    if (!document.billTerm(args.terms_id)) {
      throw new GncXmlError("Choose a valid billing term.");
    }
  }
  const termsGuid =
    args.terms_id === undefined || args.terms_id === "" ? null : args.terms_id;
  const invoice = document.createInvoice(
    {
      customerGuid: args.customer_id,
      invoiceNumber,
      dateOpened: args.date_opened,
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      ...(termsGuid !== null ? { termsGuid } : {}),
      ...(args.billing_id !== undefined ? { billingId: args.billing_id } : {}),
      currency: { space: "CURRENCY", id: currency },
    },
    newGuid(),
  );
  return invoiceDetailView(document, invoice);
}

export interface AddInvoiceLineArgs extends BusinessLinePricingArgs {
  readonly invoice_id: string;
  readonly date: string;
  readonly description: string;
  readonly quantity: string;
  readonly unit_price: string;
  readonly income_account_id: string;
}

export function toolAddInvoiceLine(
  document: GncXmlDocument,
  args: AddInvoiceLineArgs,
): InvoiceLineView {
  const invoice = document.invoice(args.invoice_id);
  if (!invoice) throw new GncXmlError(`unknown invoice_id "${args.invoice_id}"`);
  if (invoice.datePosted) throw new GncXmlError("A posted invoice cannot be edited.");
  const description = args.description.trim();
  if (!description) throw new GncXmlError("Enter a description.");
  requireIsoDate("date", args.date);
  const account = document.account(args.income_account_id);
  if (!account) throw new GncXmlError("Choose a valid income account.");
  if (account.type !== "INCOME" || account.placeholder) {
    throw new GncXmlError("Choose a valid income account.");
  }
  let quantity: Money;
  let unitPrice: Money;
  try {
    quantity = parseMoneyHalfUp(args.quantity, 10_000n);
    unitPrice = parseAmount("unit_price", args.unit_price);
  } catch {
    throw new GncXmlError("Enter a valid quantity and unit price.");
  }
  if (equalsMoney(quantity, money(0n)) || equalsMoney(unitPrice, money(0n))) {
    throw new GncXmlError("Quantity and unit price must not be zero.");
  }
  const discountType = validateBusinessDiscountType(args.discount_type ?? "PERCENT");
  const discountHow = validateBusinessDiscountHow(args.discount_how ?? "PRETAX");
  const discount =
    args.discount !== undefined
      ? parseDiscountValue(args.discount, discountType)
      : money(0n);
  const taxTableGuid = validateTaxTableId(
    document,
    args.tax_table_id === undefined ? null : args.tax_table_id,
  );
  const entry = document.addInvoiceEntry(
    {
      invoiceGuid: invoice.guid,
      date: args.date,
      description,
      quantity,
      unitPrice,
      incomeAccountGuid: account.guid,
      discount,
      discountType,
      discountHow,
      taxable: args.taxable ?? false,
      taxIncluded: args.tax_included ?? false,
      taxTableGuid,
    },
    newGuid(),
  );
  return invoiceLineView(document, entry);
}

export function toolDeleteInvoiceLine(
  document: GncXmlDocument,
  args: { readonly invoice_id: string; readonly line_id: string },
): { invoice_id: string; line_id: string; deleted: true } {
  const invoice = document.invoice(args.invoice_id);
  if (!invoice) throw new GncXmlError(`unknown invoice_id "${args.invoice_id}"`);
  if (invoice.datePosted) throw new GncXmlError("A posted invoice cannot be edited.");
  if (
    !document.invoiceEntries(invoice.guid).some((entry) => entry.guid === args.line_id)
  ) {
    throw new GncXmlError(`unknown invoice line "${args.line_id}"`);
  }
  document.deleteInvoiceEntry(args.line_id);
  return { invoice_id: invoice.guid, line_id: args.line_id, deleted: true };
}

export function toolPostInvoice(
  document: GncXmlDocument,
  args: {
    readonly invoice_id: string;
    readonly receivable_account_id: string;
    readonly posted_date: string;
  },
  defaultCurrency: string,
): {
  invoice_id: string;
  transaction_id: string;
  total: string;
  posted_date: string;
  receivable_account_id: string;
} {
  const invoice = document.invoice(args.invoice_id);
  if (!invoice) throw new GncXmlError(`unknown invoice_id "${args.invoice_id}"`);
  if (invoice.datePosted) throw new GncXmlError("This invoice is already posted.");
  const receivable = document.account(args.receivable_account_id);
  if (!receivable || receivable.placeholder) {
    throw new GncXmlError("Choose a valid receivable account.");
  }
  requireIsoDate("posted_date", args.posted_date);
  const entries = document.invoiceEntries(invoice.guid);
  if (entries.length === 0) {
    throw new GncXmlError("Add at least one line before posting.");
  }
  const posting = businessPostingSplits(
    entries.map((entry) => {
      const totals = document.calculateEntryTotals(entry);
      return {
        accountGuid: entry.incomeAccountGuid,
        net: totals.net,
        total: totals.total,
        taxComponents: totals.taxComponents,
      };
    }),
    "invoice",
    receivable.guid,
  );
  const txGuid = newGuid();
  document.postTransaction(
    {
      currency: {
        space: "CURRENCY",
        id: invoice.currency?.id ?? defaultCurrency,
      },
      datePosted: gncTimestamp(args.posted_date),
      dateEntered: gncTimestamp(args.posted_date),
      description: `Invoice ${invoice.invoiceNumber}`,
      splits: posting.splits,
    },
    { transaction: txGuid, splits: posting.splits.map(() => newGuid()) },
  );
  document.markInvoicePosted(invoice.guid, args.posted_date, txGuid, receivable.guid, {
    lotGuid: newGuid(),
  });
  return {
    invoice_id: invoice.guid,
    transaction_id: txGuid,
    total: formatMoney(posting.total, FRACTION),
    posted_date: args.posted_date,
    receivable_account_id: receivable.guid,
  };
}

export function toolDeleteInvoice(
  document: GncXmlDocument,
  args: { readonly invoice_id: string },
): { invoice_id: string; invoice_number: string; deleted: true } {
  const invoice = document.invoice(args.invoice_id);
  if (!invoice) throw new GncXmlError(`unknown invoice_id "${args.invoice_id}"`);
  if (invoice.datePosted) throw new GncXmlError("A posted invoice cannot be deleted.");
  document.deleteInvoice(invoice.guid);
  return {
    invoice_id: invoice.guid,
    invoice_number: invoice.invoiceNumber,
    deleted: true,
  };
}

export interface UpdateInvoiceArgs {
  readonly invoice_id: string;
  readonly invoice_number?: string;
  readonly customer_id?: string;
  readonly date_opened?: string;
  readonly notes?: string;
  readonly terms_id?: string | null;
  readonly billing_id?: string;
}

export function toolUpdateInvoice(
  document: GncXmlDocument,
  args: UpdateInvoiceArgs,
): InvoiceDetailView {
  const invoice = document.invoice(args.invoice_id);
  if (!invoice) throw new GncXmlError(`unknown invoice_id "${args.invoice_id}"`);
  if (invoice.datePosted) throw new GncXmlError("A posted invoice cannot be edited.");
  const hasField =
    args.invoice_number !== undefined ||
    args.customer_id !== undefined ||
    args.date_opened !== undefined ||
    args.notes !== undefined ||
    args.terms_id !== undefined ||
    args.billing_id !== undefined;
  if (!hasField) throw new GncXmlError("Provide at least one field to update.");
  const patch: {
    invoiceNumber?: string;
    customerGuid?: string;
    dateOpened?: string;
    notes?: string;
    termsGuid?: string | null;
    billingId?: string;
  } = {};
  if (args.invoice_number !== undefined) {
    const invoiceNumber = args.invoice_number.trim();
    if (!invoiceNumber) throw new GncXmlError("Enter an invoice number.");
    patch.invoiceNumber = invoiceNumber;
  }
  if (args.customer_id !== undefined) {
    if (!document.customer(args.customer_id)) {
      throw new GncXmlError(`unknown customer_id "${args.customer_id}"`);
    }
    patch.customerGuid = args.customer_id;
  }
  if (args.date_opened !== undefined) {
    requireIsoDate("date_opened", args.date_opened);
    patch.dateOpened = args.date_opened;
  }
  if (args.notes !== undefined) patch.notes = args.notes;
  if (args.terms_id !== undefined) {
    if (
      args.terms_id !== null &&
      args.terms_id !== "" &&
      !document.billTerm(args.terms_id)
    ) {
      throw new GncXmlError("Choose a valid billing term.");
    }
    patch.termsGuid = args.terms_id === "" ? null : args.terms_id;
  }
  if (args.billing_id !== undefined) patch.billingId = args.billing_id;
  return invoiceDetailView(document, document.updateInvoice(args.invoice_id, patch));
}

export interface UpdateInvoiceLineArgs extends BusinessLinePricingArgs {
  readonly invoice_id: string;
  readonly line_id: string;
  readonly date?: string;
  readonly description?: string;
  readonly quantity?: string;
  readonly unit_price?: string;
  readonly income_account_id?: string;
}

export function toolUpdateInvoiceLine(
  document: GncXmlDocument,
  args: UpdateInvoiceLineArgs,
): InvoiceLineView {
  const invoice = document.invoice(args.invoice_id);
  if (!invoice) throw new GncXmlError(`unknown invoice_id "${args.invoice_id}"`);
  if (invoice.datePosted) throw new GncXmlError("A posted invoice cannot be edited.");
  const existing = document
    .invoiceEntries(invoice.guid)
    .find((entry) => entry.guid === args.line_id);
  if (!existing) {
    throw new GncXmlError(`unknown invoice line "${args.line_id}"`);
  }
  const hasField =
    args.date !== undefined ||
    args.description !== undefined ||
    args.quantity !== undefined ||
    args.unit_price !== undefined ||
    args.income_account_id !== undefined ||
    args.discount !== undefined ||
    args.discount_type !== undefined ||
    args.discount_how !== undefined ||
    args.taxable !== undefined ||
    args.tax_included !== undefined ||
    args.tax_table_id !== undefined;
  if (!hasField) throw new GncXmlError("Provide at least one field to update.");
  const patch: {
    date?: string;
    description?: string;
    quantity?: Money;
    unitPrice?: Money;
    incomeAccountGuid?: string;
    discount?: Money;
    discountType?: BusinessEntryDiscountType;
    discountHow?: BusinessEntryDiscountHow;
    taxable?: boolean;
    taxIncluded?: boolean;
    taxTableGuid?: string | null;
  } = {};
  if (args.date !== undefined) {
    requireIsoDate("date", args.date);
    patch.date = args.date;
  }
  if (args.description !== undefined) {
    const description = args.description.trim();
    if (!description) throw new GncXmlError("Enter a description.");
    patch.description = description;
  }
  if (args.quantity !== undefined) {
    let quantity: Money;
    try {
      quantity = parseMoneyHalfUp(args.quantity, 10_000n);
    } catch {
      throw new GncXmlError("Enter a valid quantity and unit price.");
    }
    if (equalsMoney(quantity, money(0n))) {
      throw new GncXmlError("Quantity and unit price must not be zero.");
    }
    patch.quantity = quantity;
  }
  if (args.unit_price !== undefined) {
    let unitPrice: Money;
    try {
      unitPrice = parseAmount("unit_price", args.unit_price);
    } catch {
      throw new GncXmlError("Enter a valid quantity and unit price.");
    }
    if (equalsMoney(unitPrice, money(0n))) {
      throw new GncXmlError("Quantity and unit price must not be zero.");
    }
    patch.unitPrice = unitPrice;
  }
  if (args.income_account_id !== undefined) {
    const account = document.account(args.income_account_id);
    if (account?.type !== "INCOME" || account.placeholder) {
      throw new GncXmlError("Choose a valid income account.");
    }
    patch.incomeAccountGuid = account.guid;
  }
  const discountType =
    args.discount_type !== undefined
      ? validateBusinessDiscountType(args.discount_type)
      : existing.discountType;
  const discountHow =
    args.discount_how !== undefined
      ? validateBusinessDiscountHow(args.discount_how)
      : existing.discountHow;
  if (args.discount !== undefined) {
    patch.discount = parseDiscountValue(args.discount, discountType);
    patch.discountType = discountType;
  } else if (args.discount_type !== undefined) {
    patch.discountType = discountType;
  }
  if (args.discount_how !== undefined) patch.discountHow = discountHow;
  if (args.taxable !== undefined) patch.taxable = args.taxable;
  if (args.tax_included !== undefined) patch.taxIncluded = args.tax_included;
  if (args.tax_table_id !== undefined) {
    patch.taxTableGuid = validateTaxTableId(document, args.tax_table_id);
  }
  return invoiceLineView(document, document.updateInvoiceEntry(args.line_id, patch));
}

export interface CreateBillArgs {
  readonly vendor_id: string;
  readonly bill_number: string;
  readonly date_opened: string;
  readonly notes?: string;
  readonly terms_id?: string | null;
  readonly billing_id?: string;
  readonly currency?: string;
}

export function toolCreateBill(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: CreateBillArgs,
): BillDetailView {
  if (!document.vendor(args.vendor_id)) {
    throw new GncXmlError(`unknown vendor_id "${args.vendor_id}"`);
  }
  const billNumber = args.bill_number.trim();
  if (!billNumber) throw new GncXmlError("Enter a bill number.");
  requireIsoDate("date_opened", args.date_opened);
  const currency = (args.currency ?? defaultCurrency).trim();
  if (!currency) throw new GncXmlError("Enter a valid currency.");
  if (args.terms_id !== undefined && args.terms_id !== null && args.terms_id !== "") {
    if (!document.billTerm(args.terms_id)) {
      throw new GncXmlError("Choose a valid billing term.");
    }
  }
  const termsGuid =
    args.terms_id === undefined || args.terms_id === "" ? null : args.terms_id;
  const bill = document.createBill(
    {
      vendorGuid: args.vendor_id,
      billNumber,
      dateOpened: args.date_opened,
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      ...(termsGuid !== null ? { termsGuid } : {}),
      ...(args.billing_id !== undefined ? { billingId: args.billing_id } : {}),
      currency: { space: "CURRENCY", id: currency },
    },
    newGuid(),
  );
  return billDetailView(document, bill);
}

export interface AddBillLineArgs extends BusinessLinePricingArgs {
  readonly bill_id: string;
  readonly date: string;
  readonly description: string;
  readonly quantity: string;
  readonly unit_price: string;
  readonly expense_account_id: string;
}

export function toolAddBillLine(
  document: GncXmlDocument,
  args: AddBillLineArgs,
): BillLineView {
  const bill = document.bill(args.bill_id);
  if (!bill) throw new GncXmlError(`unknown bill_id "${args.bill_id}"`);
  if (bill.datePosted) throw new GncXmlError("A posted bill cannot be edited.");
  const description = args.description.trim();
  if (!description) throw new GncXmlError("Enter a description.");
  requireIsoDate("date", args.date);
  const account = document.account(args.expense_account_id);
  if (!account) throw new GncXmlError("Choose a valid expense account.");
  if (account.type !== "EXPENSE" || account.placeholder) {
    throw new GncXmlError("Choose a valid expense account.");
  }
  let quantity: Money;
  let unitPrice: Money;
  try {
    quantity = parseMoneyHalfUp(args.quantity, 10_000n);
    unitPrice = parseAmount("unit_price", args.unit_price);
  } catch {
    throw new GncXmlError("Enter a valid quantity and unit price.");
  }
  if (equalsMoney(quantity, money(0n)) || equalsMoney(unitPrice, money(0n))) {
    throw new GncXmlError("Quantity and unit price must not be zero.");
  }
  const discountType = validateBusinessDiscountType(args.discount_type ?? "PERCENT");
  const discountHow = validateBusinessDiscountHow(args.discount_how ?? "PRETAX");
  const discount =
    args.discount !== undefined
      ? parseDiscountValue(args.discount, discountType)
      : money(0n);
  const taxTableGuid = validateTaxTableId(
    document,
    args.tax_table_id === undefined ? null : args.tax_table_id,
  );
  const entry = document.addBillEntry(
    {
      billGuid: bill.guid,
      date: args.date,
      description,
      quantity,
      unitPrice,
      expenseAccountGuid: account.guid,
      discount,
      discountType,
      discountHow,
      taxable: args.taxable ?? false,
      taxIncluded: args.tax_included ?? false,
      taxTableGuid: taxTableGuid,
    },
    newGuid(),
  );
  return billLineView(document, entry);
}

export function toolDeleteBillLine(
  document: GncXmlDocument,
  args: { readonly bill_id: string; readonly line_id: string },
): { bill_id: string; line_id: string; deleted: true } {
  const bill = document.bill(args.bill_id);
  if (!bill) throw new GncXmlError(`unknown bill_id "${args.bill_id}"`);
  if (bill.datePosted) throw new GncXmlError("A posted bill cannot be edited.");
  if (!document.billEntries(bill.guid).some((entry) => entry.guid === args.line_id)) {
    throw new GncXmlError(`unknown bill line "${args.line_id}"`);
  }
  document.deleteBillEntry(args.line_id);
  return { bill_id: bill.guid, line_id: args.line_id, deleted: true };
}

export function toolPostBill(
  document: GncXmlDocument,
  args: {
    readonly bill_id: string;
    readonly payable_account_id: string;
    readonly posted_date: string;
  },
  defaultCurrency: string,
): {
  bill_id: string;
  transaction_id: string;
  total: string;
  posted_date: string;
  payable_account_id: string;
} {
  const bill = document.bill(args.bill_id);
  if (!bill) throw new GncXmlError(`unknown bill_id "${args.bill_id}"`);
  if (bill.datePosted) throw new GncXmlError("This bill is already posted.");
  const payable = document.account(args.payable_account_id);
  if (!payable || payable.placeholder) {
    throw new GncXmlError("Choose a valid payable account.");
  }
  requireIsoDate("posted_date", args.posted_date);
  const entries = document.billEntries(bill.guid);
  if (entries.length === 0) {
    throw new GncXmlError("Add at least one line before posting.");
  }
  const posting = businessPostingSplits(
    entries.map((entry) => {
      const totals = document.calculateEntryTotals(entry);
      return {
        accountGuid: entry.expenseAccountGuid,
        net: totals.net,
        total: totals.total,
        taxComponents: totals.taxComponents,
      };
    }),
    "bill",
    payable.guid,
  );
  const txGuid = newGuid();
  document.postTransaction(
    {
      currency: {
        space: "CURRENCY",
        id: bill.currency?.id ?? defaultCurrency,
      },
      datePosted: gncTimestamp(args.posted_date),
      dateEntered: gncTimestamp(args.posted_date),
      description: `Bill ${bill.billNumber}`,
      splits: posting.splits,
    },
    { transaction: txGuid, splits: posting.splits.map(() => newGuid()) },
  );
  document.markBillPosted(bill.guid, args.posted_date, txGuid, payable.guid, {
    lotGuid: newGuid(),
  });
  return {
    bill_id: bill.guid,
    transaction_id: txGuid,
    total: formatMoney(posting.total, FRACTION),
    posted_date: args.posted_date,
    payable_account_id: payable.guid,
  };
}

export function toolDeleteBill(
  document: GncXmlDocument,
  args: { readonly bill_id: string },
): { bill_id: string; bill_number: string; deleted: true } {
  const bill = document.bill(args.bill_id);
  if (!bill) throw new GncXmlError(`unknown bill_id "${args.bill_id}"`);
  if (bill.datePosted) throw new GncXmlError("A posted bill cannot be deleted.");
  document.deleteBill(bill.guid);
  return { bill_id: bill.guid, bill_number: bill.billNumber, deleted: true };
}

export interface UpdateBillArgs {
  readonly bill_id: string;
  readonly bill_number?: string;
  readonly vendor_id?: string;
  readonly date_opened?: string;
  readonly notes?: string;
  readonly terms_id?: string | null;
  readonly billing_id?: string;
}

export function toolUpdateBill(
  document: GncXmlDocument,
  args: UpdateBillArgs,
): BillDetailView {
  const bill = document.bill(args.bill_id);
  if (!bill) throw new GncXmlError(`unknown bill_id "${args.bill_id}"`);
  if (bill.datePosted) throw new GncXmlError("A posted bill cannot be edited.");
  const hasField =
    args.bill_number !== undefined ||
    args.vendor_id !== undefined ||
    args.date_opened !== undefined ||
    args.notes !== undefined ||
    args.terms_id !== undefined ||
    args.billing_id !== undefined;
  if (!hasField) throw new GncXmlError("Provide at least one field to update.");
  const patch: {
    billNumber?: string;
    vendorGuid?: string;
    dateOpened?: string;
    notes?: string;
    termsGuid?: string | null;
    billingId?: string;
  } = {};
  if (args.bill_number !== undefined) {
    const billNumber = args.bill_number.trim();
    if (!billNumber) throw new GncXmlError("Enter a bill number.");
    patch.billNumber = billNumber;
  }
  if (args.vendor_id !== undefined) {
    if (!document.vendor(args.vendor_id)) {
      throw new GncXmlError(`unknown vendor_id "${args.vendor_id}"`);
    }
    patch.vendorGuid = args.vendor_id;
  }
  if (args.date_opened !== undefined) {
    requireIsoDate("date_opened", args.date_opened);
    patch.dateOpened = args.date_opened;
  }
  if (args.notes !== undefined) patch.notes = args.notes;
  if (args.terms_id !== undefined) {
    if (
      args.terms_id !== null &&
      args.terms_id !== "" &&
      !document.billTerm(args.terms_id)
    ) {
      throw new GncXmlError("Choose a valid billing term.");
    }
    patch.termsGuid = args.terms_id === "" ? null : args.terms_id;
  }
  if (args.billing_id !== undefined) patch.billingId = args.billing_id;
  return billDetailView(document, document.updateBill(args.bill_id, patch));
}

export interface UpdateBillLineArgs extends BusinessLinePricingArgs {
  readonly bill_id: string;
  readonly line_id: string;
  readonly date?: string;
  readonly description?: string;
  readonly quantity?: string;
  readonly unit_price?: string;
  readonly expense_account_id?: string;
}

export function toolUpdateBillLine(
  document: GncXmlDocument,
  args: UpdateBillLineArgs,
): BillLineView {
  const bill = document.bill(args.bill_id);
  if (!bill) throw new GncXmlError(`unknown bill_id "${args.bill_id}"`);
  if (bill.datePosted) throw new GncXmlError("A posted bill cannot be edited.");
  const existing = document
    .billEntries(bill.guid)
    .find((entry) => entry.guid === args.line_id);
  if (!existing) {
    throw new GncXmlError(`unknown bill line "${args.line_id}"`);
  }
  const hasField =
    args.date !== undefined ||
    args.description !== undefined ||
    args.quantity !== undefined ||
    args.unit_price !== undefined ||
    args.expense_account_id !== undefined ||
    args.discount !== undefined ||
    args.discount_type !== undefined ||
    args.discount_how !== undefined ||
    args.taxable !== undefined ||
    args.tax_included !== undefined ||
    args.tax_table_id !== undefined;
  if (!hasField) throw new GncXmlError("Provide at least one field to update.");
  const patch: {
    date?: string;
    description?: string;
    quantity?: Money;
    unitPrice?: Money;
    expenseAccountGuid?: string;
    discount?: Money;
    discountType?: BusinessEntryDiscountType;
    discountHow?: BusinessEntryDiscountHow;
    taxable?: boolean;
    taxIncluded?: boolean;
    taxTableGuid?: string | null;
  } = {};
  if (args.date !== undefined) {
    requireIsoDate("date", args.date);
    patch.date = args.date;
  }
  if (args.description !== undefined) {
    const description = args.description.trim();
    if (!description) throw new GncXmlError("Enter a description.");
    patch.description = description;
  }
  if (args.quantity !== undefined) {
    let quantity: Money;
    try {
      quantity = parseMoneyHalfUp(args.quantity, 10_000n);
    } catch {
      throw new GncXmlError("Enter a valid quantity and unit price.");
    }
    if (equalsMoney(quantity, money(0n))) {
      throw new GncXmlError("Quantity and unit price must not be zero.");
    }
    patch.quantity = quantity;
  }
  if (args.unit_price !== undefined) {
    let unitPrice: Money;
    try {
      unitPrice = parseAmount("unit_price", args.unit_price);
    } catch {
      throw new GncXmlError("Enter a valid quantity and unit price.");
    }
    if (equalsMoney(unitPrice, money(0n))) {
      throw new GncXmlError("Quantity and unit price must not be zero.");
    }
    patch.unitPrice = unitPrice;
  }
  if (args.expense_account_id !== undefined) {
    const account = document.account(args.expense_account_id);
    if (account?.type !== "EXPENSE" || account.placeholder) {
      throw new GncXmlError("Choose a valid expense account.");
    }
    patch.expenseAccountGuid = account.guid;
  }
  const discountType =
    args.discount_type !== undefined
      ? validateBusinessDiscountType(args.discount_type)
      : existing.discountType;
  const discountHow =
    args.discount_how !== undefined
      ? validateBusinessDiscountHow(args.discount_how)
      : existing.discountHow;
  if (args.discount !== undefined) {
    patch.discount = parseDiscountValue(args.discount, discountType);
    patch.discountType = discountType;
  } else if (args.discount_type !== undefined) {
    patch.discountType = discountType;
  }
  if (args.discount_how !== undefined) patch.discountHow = discountHow;
  if (args.taxable !== undefined) patch.taxable = args.taxable;
  if (args.tax_included !== undefined) patch.taxIncluded = args.tax_included;
  if (args.tax_table_id !== undefined) {
    patch.taxTableGuid = validateTaxTableId(document, args.tax_table_id);
  }
  return billLineView(document, document.updateBillEntry(args.line_id, patch));
}

// MARK: - close_book

export interface CloseBookArgs {
  readonly date: string;
  readonly income_equity_account_id: string;
  readonly expense_equity_account_id: string;
  readonly description?: string;
}

export interface CloseBookResult {
  readonly date: string;
  readonly description: string;
  readonly accounts_closed: number;
  readonly closing_transactions: Array<{
    readonly transaction_id: string;
    readonly type: "income" | "expense";
    readonly currency: string;
    readonly accounts_closed: number;
    readonly equity_split: string;
  }>;
}

export function toolCloseBook(
  document: GncXmlDocument,
  args: CloseBookArgs,
): CloseBookResult {
  requireIsoDate("date", args.date);
  const description = (args.description ?? "Closing Entries").trim();
  if (!description || description.length > 200) {
    throw new GncXmlError("Enter a closing description of 200 characters or fewer.");
  }
  const equityAccount = (
    id: string,
    label: string,
  ): NonNullable<ReturnType<GncXmlDocument["account"]>> => {
    const account = document.account(id);
    if (!account) throw new GncXmlError(`unknown ${label} "${id}"`);
    if (account.type !== "EQUITY") {
      throw new GncXmlError(`${label} must be an EQUITY account.`);
    }
    if (account.placeholder) {
      throw new GncXmlError(`${label} cannot be a placeholder account.`);
    }
    return account;
  };
  const incomeEquity = equityAccount(
    args.income_equity_account_id,
    "income_equity_account_id",
  );
  const expenseEquity = equityAccount(
    args.expense_equity_account_id,
    "expense_equity_account_id",
  );
  interface Group {
    readonly type: "income" | "expense";
    readonly currency: { readonly space: string; readonly id: string };
    readonly accounts: Array<{
      readonly guid: string;
      readonly name: string;
      readonly balance: Money;
    }>;
  }
  const groups = new Map<string, Group>();
  for (const account of document.accounts()) {
    if (account.type !== "INCOME" && account.type !== "EXPENSE") continue;
    if (account.placeholder) continue;
    const balance = document.accountBalanceAsOf(account.guid, args.date);
    if (balance.num === 0n) continue;
    const type = account.type === "INCOME" ? "income" : "expense";
    const equity = type === "income" ? incomeEquity : expenseEquity;
    const currency = account.commodity ??
      equity.commodity ?? {
        space: "CURRENCY",
        id: "USD",
      };
    const key = `${type}:${currency.space}:${currency.id}`;
    const group = groups.get(key) ?? { type, currency, accounts: [] };
    group.accounts.push({ guid: account.guid, name: account.name, balance });
    groups.set(key, group);
  }
  const orderedGroups = [...groups.values()].sort((left, right) => {
    if (left.type !== right.type) return left.type === "income" ? -1 : 1;
    const leftKey = `${left.currency.space}:${left.currency.id}`;
    const rightKey = `${right.currency.space}:${right.currency.id}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  const closingTransactions: CloseBookResult["closing_transactions"][number][] = [];
  let accountsClosed = 0;
  for (const group of orderedGroups) {
    const equity = group.type === "income" ? incomeEquity : expenseEquity;
    const sortedAccounts = [...group.accounts].sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    let total = money(0n);
    const splits = sortedAccounts.map((account) => {
      total = addMoney(total, account.balance);
      return {
        accountGuid: account.guid,
        value: negateMoney(account.balance),
      };
    });
    splits.push({ accountGuid: equity.guid, value: total });
    const transactionId = newGuid();
    document.postTransaction(
      {
        currency: group.currency,
        datePosted: gncTimestamp(args.date),
        dateEntered: gncTimestamp(args.date),
        description,
        splits,
      },
      { transaction: transactionId, splits: splits.map(() => newGuid()) },
    );
    document.setTransactionClosing(transactionId, true);
    accountsClosed += sortedAccounts.length;
    closingTransactions.push({
      transaction_id: transactionId,
      type: group.type,
      currency: `${group.currency.space}:${group.currency.id}`,
      accounts_closed: sortedAccounts.length,
      equity_split: formatMoney(total, FRACTION),
    });
  }
  return {
    date: args.date,
    description,
    accounts_closed: accountsClosed,
    closing_transactions: closingTransactions,
  };
}

// MARK: - invoice and bill payments, billing terms, tax tables, employees and jobs

export function toolPayInvoice(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: {
    readonly invoice_id: string;
    readonly account_id: string;
    readonly amount?: string;
    readonly date: string;
    readonly description?: string;
  },
): {
  invoice_id: string;
  transaction_id: string;
  amount: string;
  outstanding: string;
  date: string;
} {
  const invoice = document.invoice(args.invoice_id);
  if (!invoice) throw new GncXmlError(`unknown invoice_id "${args.invoice_id}"`);
  if (!invoice.datePosted || !invoice.postLotGuid || !invoice.receivableAccountGuid) {
    throw new GncXmlError("Post the invoice before recording a payment.");
  }
  const account = document.account(args.account_id);
  if (!account || account.placeholder) {
    throw new GncXmlError("Choose a valid payment account.");
  }
  requireIsoDate("date", args.date);
  const outstanding = invoiceOutstandingBalance(document, invoice);
  const amount = parseAmount(
    "amount",
    args.amount ?? formatMoney(outstanding, FRACTION),
  );
  if (
    amount.num <= 0n ||
    amount.num * outstanding.denom > outstanding.num * amount.denom
  ) {
    throw new GncXmlError(
      "Payment must be greater than zero and no more than the outstanding balance.",
    );
  }
  const transactionId = newGuid();
  document.postTransaction(
    {
      currency: { space: "CURRENCY", id: defaultCurrency },
      datePosted: gncTimestamp(args.date),
      dateEntered: gncTimestamp(args.date),
      description: args.description ?? `Payment for Invoice ${invoice.invoiceNumber}`,
      splits: [
        { accountGuid: account.guid, value: amount },
        {
          accountGuid: invoice.receivableAccountGuid,
          value: negateMoney(amount),
          lotGuid: invoice.postLotGuid,
        },
      ],
    },
    { transaction: transactionId, splits: [newGuid(), newGuid()] },
  );
  return {
    invoice_id: invoice.guid,
    transaction_id: transactionId,
    amount: formatMoney(amount, FRACTION),
    outstanding: formatMoney(subtractMoney(outstanding, amount), FRACTION),
    date: args.date,
  };
}

export function toolPayBill(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: {
    readonly bill_id: string;
    readonly account_id: string;
    readonly amount?: string;
    readonly date: string;
    readonly description?: string;
  },
): {
  bill_id: string;
  transaction_id: string;
  amount: string;
  outstanding: string;
  date: string;
} {
  const bill = document.bill(args.bill_id);
  if (!bill) throw new GncXmlError(`unknown bill_id "${args.bill_id}"`);
  if (!bill.datePosted || !bill.postLotGuid || !bill.payableAccountGuid) {
    throw new GncXmlError("Post the bill before recording a payment.");
  }
  const account = document.account(args.account_id);
  if (!account || account.placeholder) {
    throw new GncXmlError("Choose a valid payment account.");
  }
  requireIsoDate("date", args.date);
  const outstanding = billOutstandingBalance(document, bill);
  const amount = parseAmount(
    "amount",
    args.amount ?? formatMoney(outstanding, FRACTION),
  );
  if (
    amount.num <= 0n ||
    amount.num * outstanding.denom > outstanding.num * amount.denom
  ) {
    throw new GncXmlError(
      "Payment must be greater than zero and no more than the outstanding balance.",
    );
  }
  const transactionId = newGuid();
  document.postTransaction(
    {
      currency: { space: "CURRENCY", id: defaultCurrency },
      datePosted: gncTimestamp(args.date),
      dateEntered: gncTimestamp(args.date),
      description: args.description ?? `Payment for Bill ${bill.billNumber}`,
      splits: [
        {
          accountGuid: bill.payableAccountGuid,
          value: amount,
          lotGuid: bill.postLotGuid,
        },
        { accountGuid: account.guid, value: negateMoney(amount) },
      ],
    },
    { transaction: transactionId, splits: [newGuid(), newGuid()] },
  );
  return {
    bill_id: bill.guid,
    transaction_id: transactionId,
    amount: formatMoney(amount, FRACTION),
    outstanding: formatMoney(subtractMoney(outstanding, amount), FRACTION),
    date: args.date,
  };
}

export function toolCreateBillTerm(
  document: GncXmlDocument,
  args: {
    readonly name: string;
    readonly description?: string | undefined;
    readonly due_days?: number | undefined;
    readonly discount_days?: number | undefined;
    readonly discount?: string | undefined;
    readonly cutoff_day?: number | undefined;
    readonly due_day?: number | undefined;
  },
): { billing_term_id: string; name: string } {
  if (!args.name.trim()) throw new GncXmlError("Enter a billing terms name.");
  if ((args.cutoff_day !== undefined) !== (args.due_day !== undefined)) {
    throw new GncXmlError("Proximo terms require both cutoff_day and due_day.");
  }
  if (
    (args.cutoff_day !== undefined || args.due_day !== undefined) &&
    args.due_days !== undefined
  ) {
    throw new GncXmlError("Proximo terms cannot also specify day-based due days.");
  }
  const term = document.createBillTerm(
    {
      name: args.name,
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.due_days !== undefined ? { dueDays: args.due_days } : {}),
      ...(args.discount_days !== undefined ? { discountDays: args.discount_days } : {}),
      ...(args.discount !== undefined ? { discount: parseDecimal(args.discount) } : {}),
      ...(args.cutoff_day !== undefined ? { cutoffDay: args.cutoff_day } : {}),
      ...(args.due_day !== undefined ? { dueDay: args.due_day } : {}),
    },
    newGuid(),
  );
  return { billing_term_id: term.guid, name: term.name };
}

export function toolUpdateBillTerm(
  document: GncXmlDocument,
  args: {
    readonly billing_term_id: string;
    readonly name?: string | undefined;
    readonly description?: string | undefined;
    readonly due_days?: number | undefined;
    readonly discount_days?: number | undefined;
    readonly discount?: string | undefined;
    readonly cutoff_day?: number | undefined;
    readonly due_day?: number | undefined;
  },
): { billing_term_id: string; name: string } {
  if (!document.billTerm(args.billing_term_id)) {
    throw new GncXmlError(`unknown billing_term_id "${args.billing_term_id}"`);
  }
  const hasDays = args.due_days !== undefined;
  const hasProximo = args.cutoff_day !== undefined || args.due_day !== undefined;
  if (hasDays && hasProximo) {
    throw new GncXmlError("Proximo terms cannot also specify day-based due days.");
  }
  const patch: {
    name?: string;
    description?: string;
    dueDays?: number;
    discountDays?: number;
    discount?: Money;
    cutoffDay?: number;
    dueDay?: number;
  } = {};
  if (args.name !== undefined) patch.name = args.name;
  if (args.description !== undefined) patch.description = args.description;
  if (args.due_days !== undefined) patch.dueDays = args.due_days;
  if (args.discount_days !== undefined) patch.discountDays = args.discount_days;
  if (args.discount !== undefined) patch.discount = parseDecimal(args.discount);
  if (args.cutoff_day !== undefined) patch.cutoffDay = args.cutoff_day;
  if (args.due_day !== undefined) patch.dueDay = args.due_day;
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  const term = document.updateBillTerm(args.billing_term_id, patch);
  return { billing_term_id: term.guid, name: term.name };
}

export function toolDeleteBillTerm(
  document: GncXmlDocument,
  args: { readonly billing_term_id: string },
): { billing_term_id: string; deleted: true } {
  if (!document.billTerm(args.billing_term_id)) {
    throw new GncXmlError(`unknown billing_term_id "${args.billing_term_id}"`);
  }
  if (document.billTermInUse(args.billing_term_id)) {
    throw new GncXmlError(
      "This billing term is used by an invoice, bill, customer or vendor and cannot be deleted.",
    );
  }
  document.deleteBillTerm(args.billing_term_id);
  return { billing_term_id: args.billing_term_id, deleted: true };
}

export interface TaxTableEntryArg {
  readonly account_id: string;
  readonly type?: "PERCENT" | "VALUE" | undefined;
  readonly amount: string;
}

function parseTaxTableEntries(
  document: GncXmlDocument,
  entries: readonly TaxTableEntryArg[],
): Array<{ accountGuid: string; type: "PERCENT" | "VALUE"; amount: Money }> {
  return entries.map((entry) => {
    if (!document.account(entry.account_id)) {
      throw new GncXmlError(`unknown tax-table account "${entry.account_id}"`);
    }
    if (
      entry.type !== undefined &&
      entry.type !== "PERCENT" &&
      entry.type !== "VALUE"
    ) {
      throw new GncXmlError(`invalid tax-table type "${String(entry.type)}"`);
    }
    let amount: Money;
    try {
      amount = parseDecimal(entry.amount);
    } catch {
      throw new GncXmlError(`invalid tax-table amount "${entry.amount}"`);
    }
    if (amount.num < 0n) {
      throw new GncXmlError("Tax-table amounts cannot be negative.");
    }
    return {
      accountGuid: entry.account_id,
      type: entry.type ?? "PERCENT",
      amount,
    };
  });
}

export function toolCreateTaxTable(
  document: GncXmlDocument,
  args: { readonly name: string; readonly entries: readonly TaxTableEntryArg[] },
): {
  tax_table_id: string;
  name: string;
  entries: Array<{ account_id: string; type: "PERCENT" | "VALUE"; amount: string }>;
} {
  if (!args.name.trim()) throw new GncXmlError("Enter a tax table name.");
  const table = document.createTaxTable(
    { name: args.name, entries: parseTaxTableEntries(document, args.entries) },
    newGuid(),
  );
  return {
    tax_table_id: table.guid,
    name: table.name,
    entries: table.entries.map((entry) => ({
      account_id: entry.accountGuid,
      type: entry.type,
      amount: formatDecimal(entry.amount, 6),
    })),
  };
}

export function toolUpdateTaxTable(
  document: GncXmlDocument,
  args: {
    readonly tax_table_id: string;
    readonly name?: string | undefined;
    readonly entries?: readonly TaxTableEntryArg[] | undefined;
  },
): { tax_table_id: string; name: string } {
  if (!document.taxTable(args.tax_table_id)) {
    throw new GncXmlError(`unknown tax_table_id "${args.tax_table_id}"`);
  }
  if (args.name === undefined && args.entries === undefined) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  const table = document.updateTaxTable(args.tax_table_id, {
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.entries !== undefined
      ? { entries: parseTaxTableEntries(document, args.entries) }
      : {}),
  });
  return { tax_table_id: table.guid, name: table.name };
}

export function toolDeleteTaxTable(
  document: GncXmlDocument,
  args: { readonly tax_table_id: string },
): { tax_table_id: string; deleted: true } {
  if (!document.taxTable(args.tax_table_id)) {
    throw new GncXmlError(`unknown tax_table_id "${args.tax_table_id}"`);
  }
  if (document.taxTableInUse(args.tax_table_id)) {
    throw new GncXmlError(
      "This tax table is used by an invoice or bill line and cannot be deleted.",
    );
  }
  document.deleteTaxTable(args.tax_table_id);
  return { tax_table_id: args.tax_table_id, deleted: true };
}

function parseOptionalDecimal(
  label: string,
  text: string | undefined,
): Money | undefined {
  if (text === undefined) return undefined;
  try {
    return parseDecimal(text);
  } catch {
    throw new GncXmlError(`"${text}" is not a valid decimal for ${label}`);
  }
}

function validateEmployeeCcardAccount(document: GncXmlDocument, guid: string): void {
  const account = document.account(guid);
  if (!account) throw new GncXmlError(`unknown ccard_account_id "${guid}"`);
  if (
    account.type !== "CREDIT" &&
    account.type !== "CREDITLINE" &&
    account.type !== "LIABILITY"
  ) {
    throw new GncXmlError(
      "Choose a credit card or liability account for the employee's credit card.",
    );
  }
}

export function toolCreateEmployee(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: {
    readonly username: string;
    readonly employee_number?: string | undefined;
    readonly address_name?: string | undefined;
    readonly address_line1?: string | undefined;
    readonly address_line2?: string | undefined;
    readonly phone?: string | undefined;
    readonly email?: string | undefined;
    readonly language?: string | undefined;
    readonly acl?: string | undefined;
    readonly active?: boolean | undefined;
    readonly workday?: string | undefined;
    readonly rate?: string | undefined;
    readonly currency?: string | undefined;
    readonly ccard_account_id?: string | undefined;
  },
): { employee_id: string; username: string } {
  if (!args.username.trim()) throw new GncXmlError("Enter an employee username.");
  if (args.ccard_account_id) {
    validateEmployeeCcardAccount(document, args.ccard_account_id);
  }
  const workday = parseOptionalDecimal("workday", args.workday);
  const rate = parseOptionalDecimal("rate", args.rate);
  const employee = document.createEmployee(
    {
      username: args.username,
      employeeId: args.employee_number ?? "",
      ...(args.address_name !== undefined ? { addressName: args.address_name } : {}),
      ...(args.address_line1 !== undefined ? { addressLine1: args.address_line1 } : {}),
      ...(args.address_line2 !== undefined ? { addressLine2: args.address_line2 } : {}),
      ...(args.phone !== undefined ? { phone: args.phone } : {}),
      ...(args.email !== undefined ? { email: args.email } : {}),
      ...(args.language !== undefined ? { language: args.language } : {}),
      ...(args.acl !== undefined ? { acl: args.acl } : {}),
      ...(args.active !== undefined ? { active: args.active } : {}),
      ...(workday !== undefined ? { workday } : {}),
      ...(rate !== undefined ? { rate } : {}),
      currency: { space: "CURRENCY", id: args.currency ?? defaultCurrency },
      ccardGuid: args.ccard_account_id ?? null,
    },
    newGuid(),
  );
  return { employee_id: employee.guid, username: employee.username };
}

export function toolUpdateEmployee(
  document: GncXmlDocument,
  args: {
    readonly employee_id: string;
    readonly username?: string | undefined;
    readonly employee_number?: string | undefined;
    readonly address_name?: string | undefined;
    readonly address_line1?: string | undefined;
    readonly address_line2?: string | undefined;
    readonly phone?: string | undefined;
    readonly email?: string | undefined;
    readonly language?: string | undefined;
    readonly acl?: string | undefined;
    readonly active?: boolean | undefined;
    readonly workday?: string | undefined;
    readonly rate?: string | undefined;
    readonly currency?: string | undefined;
    readonly ccard_account_id?: string | null | undefined;
  },
): { employee_id: string; username: string } {
  if (!document.employee(args.employee_id)) {
    throw new GncXmlError(`unknown employee_id "${args.employee_id}"`);
  }
  const workday = parseOptionalDecimal("workday", args.workday);
  const rate = parseOptionalDecimal("rate", args.rate);
  const patch: {
    username?: string;
    employeeId?: string;
    addressName?: string;
    addressLine1?: string;
    addressLine2?: string;
    phone?: string;
    email?: string;
    language?: string;
    acl?: string;
    active?: boolean;
    workday?: Money;
    rate?: Money;
    currency?: { readonly space: string; readonly id: string };
    ccardGuid?: string | null;
  } = {};
  if (args.username !== undefined) patch.username = args.username;
  if (args.employee_number !== undefined) patch.employeeId = args.employee_number;
  if (args.address_name !== undefined) patch.addressName = args.address_name;
  if (args.address_line1 !== undefined) patch.addressLine1 = args.address_line1;
  if (args.address_line2 !== undefined) patch.addressLine2 = args.address_line2;
  if (args.phone !== undefined) patch.phone = args.phone;
  if (args.email !== undefined) patch.email = args.email;
  if (args.language !== undefined) patch.language = args.language;
  if (args.acl !== undefined) patch.acl = args.acl;
  if (args.active !== undefined) patch.active = args.active;
  if (workday !== undefined) patch.workday = workday;
  if (rate !== undefined) patch.rate = rate;
  if (args.currency !== undefined) {
    const currency = args.currency.trim();
    if (!currency) throw new GncXmlError("Enter a valid currency.");
    patch.currency = { space: "CURRENCY", id: currency };
  }
  if (args.ccard_account_id !== undefined) {
    if (args.ccard_account_id !== null) {
      validateEmployeeCcardAccount(document, args.ccard_account_id);
    }
    patch.ccardGuid = args.ccard_account_id;
  }
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  const employee = document.updateEmployee(args.employee_id, patch);
  return { employee_id: employee.guid, username: employee.username };
}

export function toolDeleteEmployee(
  document: GncXmlDocument,
  args: { readonly employee_id: string },
): { employee_id: string; deleted: true } {
  if (!document.employee(args.employee_id)) {
    throw new GncXmlError(`unknown employee_id "${args.employee_id}"`);
  }
  if (document.employeeInUse(args.employee_id)) {
    throw new GncXmlError(
      "This employee is used by a voucher/invoice and cannot be deleted.",
    );
  }
  document.deleteEmployee(args.employee_id);
  return { employee_id: args.employee_id, deleted: true };
}

export function toolCreateJob(
  document: GncXmlDocument,
  args: {
    readonly job_number: string;
    readonly name: string;
    readonly reference?: string | undefined;
    readonly owner_id?: string | undefined;
    readonly owner_type?: "gncCustomer" | "gncVendor" | undefined;
    readonly active?: boolean | undefined;
  },
): { job_id: string; name: string } {
  if (!args.name.trim()) throw new GncXmlError("Enter a job name.");
  if (args.owner_id) {
    const type =
      args.owner_type ??
      (document.customer(args.owner_id)
        ? "gncCustomer"
        : document.vendor(args.owner_id)
          ? "gncVendor"
          : null);
    if (!type) throw new GncXmlError(`unknown job owner "${args.owner_id}"`);
  }
  const job = document.createJob(
    {
      jobNumber: args.job_number,
      name: args.name,
      ...(args.reference !== undefined ? { reference: args.reference } : {}),
      ...(args.owner_id ? { ownerGuid: args.owner_id } : {}),
      ...(args.owner_type ? { ownerType: args.owner_type } : {}),
      ...(args.active !== undefined ? { active: args.active } : {}),
    },
    newGuid(),
  );
  return { job_id: job.guid, name: job.name };
}

export function toolUpdateJob(
  document: GncXmlDocument,
  args: {
    readonly job_id: string;
    readonly job_number?: string | undefined;
    readonly name?: string | undefined;
    readonly reference?: string | undefined;
    readonly owner_id?: string | undefined;
    readonly owner_type?: "gncCustomer" | "gncVendor" | undefined;
    readonly active?: boolean | undefined;
  },
): { job_id: string; name: string } {
  if (!document.job(args.job_id))
    throw new GncXmlError(`unknown job_id "${args.job_id}"`);
  const patch: {
    jobNumber?: string;
    name?: string;
    reference?: string;
    ownerGuid?: string;
    ownerType?: string;
    active?: boolean;
  } = {};
  if (args.job_number !== undefined) patch.jobNumber = args.job_number;
  if (args.name !== undefined) patch.name = args.name;
  if (args.reference !== undefined) patch.reference = args.reference;
  if (args.owner_id !== undefined) patch.ownerGuid = args.owner_id;
  if (args.owner_type !== undefined) patch.ownerType = args.owner_type;
  if (args.active !== undefined) patch.active = args.active;
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  const job = document.updateJob(args.job_id, patch);
  return { job_id: job.guid, name: job.name };
}

export function toolDeleteJob(
  document: GncXmlDocument,
  args: { readonly job_id: string },
): { job_id: string; deleted: true } {
  if (!document.job(args.job_id))
    throw new GncXmlError(`unknown job_id "${args.job_id}"`);
  document.deleteJob(args.job_id);
  return { job_id: args.job_id, deleted: true };
}

export function toolSetBudgetNote(
  document: GncXmlDocument,
  args: {
    readonly budget_id: string;
    readonly account_id: string;
    readonly period_index: number;
    readonly note: string | null;
  },
): {
  budget_id: string;
  account_id: string;
  period_index: number;
  note: string | null;
} {
  if (!document.budget(args.budget_id)) {
    throw new GncXmlError(`unknown budget_id "${args.budget_id}"`);
  }
  document.setBudgetNote(args.budget_id, args.account_id, args.period_index, args.note);
  return {
    budget_id: args.budget_id,
    account_id: args.account_id,
    period_index: args.period_index,
    note: args.note,
  };
}

export function toolSetDefaultBudget(
  document: GncXmlDocument,
  args: { readonly budget_id: string | null },
): { budget_id: string | null } {
  document.setDefaultBudget(args.budget_id);
  return { budget_id: args.budget_id };
}

export function toolCreateSecurity(
  document: GncXmlDocument,
  args: {
    readonly space: string;
    readonly id: string;
    readonly name?: string | undefined;
    readonly fraction?: number | undefined;
  },
): { space: string; id: string; name: string | null; fraction: number | null } {
  const commodity = document.createCommodity({
    space: args.space,
    id: args.id,
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.fraction !== undefined ? { fraction: args.fraction } : {}),
  });
  return {
    space: commodity.space,
    id: commodity.id,
    name: commodity.name,
    fraction: commodity.fraction,
  };
}

export function toolUpdateSecurity(
  document: GncXmlDocument,
  args: {
    readonly space: string;
    readonly id: string;
    readonly name?: string | undefined;
    readonly fraction?: number | undefined;
  },
): { space: string; id: string; name: string | null; fraction: number | null } {
  const commodity = document.updateCommodity(args.space, args.id, {
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.fraction !== undefined ? { fraction: args.fraction } : {}),
  });
  return {
    space: commodity.space,
    id: commodity.id,
    name: commodity.name,
    fraction: commodity.fraction,
  };
}

export function toolDeleteSecurity(
  document: GncXmlDocument,
  args: { readonly space: string; readonly id: string },
): { space: string; id: string; deleted: true } {
  document.deleteCommodity(args.space, args.id);
  return { space: args.space, id: args.id, deleted: true };
}
