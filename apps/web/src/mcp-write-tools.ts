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
  applyBudgetAllPeriods,
  autoClearAccount,
  type BookCounterKind,
  type BusinessEntryDiscountHow,
  type BusinessEntryDiscountType,
  businessPostingSplits,
  type CascadeProperty,
  cascadeAccountProperties,
  checkAndRepairDocument,
  copyBudget,
  createOpeningBalance,
  equalsMoney,
  estimateBudget,
  evaluateScheduledFormula,
  type FancyDateFormat,
  formatDecimal,
  formatMoney,
  formatRational,
  type GncXmlDocument,
  GncXmlError,
  type Guid,
  gncTimestamp,
  INVOICE_PRINT_STYLES,
  type InvoicePrintStyle,
  type Money,
  money,
  multiplyMoney,
  negateMoney,
  newGuid,
  type PeriodType,
  parseDecimal,
  parseMoneyHalfUp,
  renumberSubaccounts,
  subtractMoney,
  taxLineByCode,
  type UpdateTransactionSplitInput,
  type WeekendAdjust,
  type XmlScheduledTransaction,
} from "@saldima/gnucash";
import { accountPathOrGuid, hasDuplicateAccountPath } from "./account-view.ts";
import { importBillsInvoicesCsv } from "./business-csv-import.ts";
import {
  importAccountsCsv,
  importCustomersVendorsCsv,
  importPricesCsv,
} from "./csv-imports.ts";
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

/**
 * GnuCash per-user Business preferences that affect new documents and
 * posting. Defaults match GnuCash's own preferences schema: tax is included
 * in invoice/bill pricing by default, and multiple lines posting to the same
 * account are accumulated into one split.
 */
export interface BusinessPreferences {
  readonly invoiceTaxIncluded: boolean;
  readonly billTaxIncluded: boolean;
  readonly accumulateSplits: boolean;
}

const DEFAULT_BUSINESS_PREFERENCES: BusinessPreferences = {
  invoiceTaxIncluded: true,
  billTaxIncluded: true,
  accumulateSplits: true,
};

function parseAmount(label: string, text: string): Money {
  try {
    return parseMoneyHalfUp(text, FRACTION);
  } catch {
    throw new GncXmlError(`"${text}" is not a valid decimal amount for ${label}`);
  }
}

function parseExactAmount(label: string, text: string): Money {
  try {
    return parseDecimal(text.trim());
  } catch {
    throw new GncXmlError(`"${text}" is not a valid decimal amount for ${label}`);
  }
}

/**
 * Formats an exact rational without losing precision: values that fit in
 * 2 decimal places keep the usual 2-place display, while higher-precision
 * results (e.g. reciprocal prices) keep every exact decimal digit.
 */
function formatMoneyExact(value: Money): string {
  const precise = formatRational(value);
  const decimalIndex = precise.indexOf(".");
  const places = decimalIndex === -1 ? 0 : precise.length - decimalIndex - 1;
  return places <= 2 ? formatMoney(value, FRACTION) : precise;
}

function requireIsoDate(label: string, value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new GncXmlError(`${label} must be YYYY-MM-DD, got "${value}"`);
  }
  return value;
}

/**
 * Whether a tax-US code is one this app maps to a Schedule C/E line or a
 * valid GnuCash-style code (`N` followed by digits); GnuCash's full US tax
 * catalogue uses the same `N###` code shape, so other codes from desktop
 * GnuCash files can be entered and preserved too.
 */
export function isSupportedTaxCode(code: string): boolean {
  if (taxLineByCode(code)) return true;
  return /^[A-Za-z]\d{1,5}$/.test(code.trim());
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
  readonly notes?: string;
  readonly color?: string;
  readonly hidden?: boolean;
  readonly placeholder?: boolean;
  readonly equity_type?: string | null;
  readonly higher_balance_limit?: string | null;
  readonly lower_balance_limit?: string | null;
  readonly balance_limit_includes_subaccounts?: boolean;
  readonly auto_interest_transfer?: boolean;
  readonly tax_related?: boolean;
  readonly tax_us_code?: string | null;
  readonly tax_us_payer_name_source?: string | null;
  readonly tax_us_copy_number?: string | null;
}

function parseBalanceLimit(
  label: string,
  value: string | null | undefined,
): Money | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value.trim() === "") return null;
  try {
    return parseDecimal(value.trim());
  } catch {
    throw new GncXmlError(
      `${label} must be a decimal number like 1000.00, or null to clear.`,
    );
  }
}

function normalizeCurrencyCode(value: string, label = "currency"): string {
  const code = value.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    throw new GncXmlError(`Enter a 3-letter ISO 4217 ${label}.`);
  }
  return code;
}

function validateWeekendAdjust(value: string | undefined): WeekendAdjust | undefined {
  if (value === undefined) return undefined;
  if (value !== "none" && value !== "back" && value !== "forward") {
    throw new GncXmlError("weekend_adjust must be none, back or forward.");
  }
  return value;
}

function validateNonNegativeWholeNumber(
  label: string,
  value: number | undefined,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0) {
    throw new GncXmlError(`${label} must be a whole number of 0 or more.`);
  }
  return value;
}

function validateTaxUsCopyNumber(
  value: string | null | undefined,
): string | null | undefined {
  if (value === undefined || value === null || value === "")
    return value === undefined ? undefined : null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new GncXmlError("tax_us_copy_number must be a whole number.");
  }
  return trimmed;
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
    !isSupportedTaxCode(args.tax_us_code)
  ) {
    throw new GncXmlError(
      'Choose a valid tax line (GnuCash tax-US code, e.g. N293), or null for "Not tax-related".',
    );
  }
  const copyNumber = validateTaxUsCopyNumber(args.tax_us_copy_number);
  const higherBalanceLimit = parseBalanceLimit(
    "higher_balance_limit",
    args.higher_balance_limit,
  );
  const lowerBalanceLimit = parseBalanceLimit(
    "lower_balance_limit",
    args.lower_balance_limit,
  );
  const equityType =
    args.equity_type === undefined
      ? undefined
      : args.equity_type === null || args.equity_type.trim() === ""
        ? null
        : args.equity_type.trim();
  const account = document.createAccount(
    {
      name,
      type: args.type,
      parentGuid: args.parent_id ?? null,
      commodity,
      ...(args.code !== undefined ? { code: args.code } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      ...(args.color !== undefined ? { color: args.color } : {}),
      ...(args.hidden !== undefined ? { hidden: args.hidden } : {}),
      ...(args.placeholder !== undefined ? { placeholder: args.placeholder } : {}),
      ...(equityType !== undefined ? { equityType } : {}),
      ...(higherBalanceLimit !== undefined
        ? { higherBalanceLimit: higherBalanceLimit }
        : {}),
      ...(lowerBalanceLimit !== undefined
        ? { lowerBalanceLimit: lowerBalanceLimit }
        : {}),
      ...(args.balance_limit_includes_subaccounts !== undefined
        ? {
            balanceLimitIncludesSubaccounts: args.balance_limit_includes_subaccounts,
          }
        : {}),
      ...(args.auto_interest_transfer !== undefined
        ? { autoInterestTransfer: args.auto_interest_transfer }
        : {}),
      ...(args.tax_related !== undefined ? { taxRelated: args.tax_related } : {}),
      ...(args.tax_us_code !== undefined
        ? { taxUsCode: args.tax_us_code === "" ? null : args.tax_us_code }
        : {}),
      ...(args.tax_us_payer_name_source !== undefined
        ? {
            taxUsPayerNameSource:
              args.tax_us_payer_name_source === ""
                ? null
                : args.tax_us_payer_name_source,
          }
        : {}),
      ...(copyNumber !== undefined ? { taxUsCopyNumber: copyNumber } : {}),
    },
    newGuid(),
  );
  return { account_id: account.guid, path: accountPathOrGuid(document, account.guid) };
}

// MARK: - create_opening_balance

export interface CreateOpeningBalanceArgs {
  readonly account_id: string;
  readonly date: string;
  readonly amount: string;
  readonly description?: string;
}

export function toolCreateOpeningBalance(
  document: GncXmlDocument,
  visibleRows: readonly AccountRowLike[],
  args: CreateOpeningBalanceArgs,
): {
  transaction_id: string;
  account_id: string;
  equity_account_id: string;
  equity_account_name: string;
  created_equity_account: boolean;
  date: string;
  amount: string;
} {
  const account = document.account(args.account_id);
  if (!account || !visibleRows.some((row) => row.guid === args.account_id)) {
    throw new GncXmlError("Choose a valid account.");
  }
  requireIsoDate("date", args.date);
  const amount = parseAmount("amount", args.amount);
  const result = createOpeningBalance(
    document,
    {
      accountGuid: args.account_id,
      date: args.date,
      amount,
      ...(args.description !== undefined ? { description: args.description } : {}),
    },
    {
      transaction: newGuid(),
      targetSplit: newGuid(),
      equitySplit: newGuid(),
      equityAccount: newGuid(),
    },
  );
  return {
    transaction_id: result.transactionGuid,
    account_id: args.account_id,
    equity_account_id: result.equityAccountGuid,
    equity_account_name: result.equityAccountName,
    created_equity_account: result.createdEquityAccount,
    date: args.date,
    amount: formatMoney(amount, FRACTION),
  };
}

// MARK: - update_book_options

export interface UpdateBookOptionsArgs {
  readonly company_name?: string | null;
  readonly company_address?: string | null;
  readonly company_id?: string | null;
  readonly company_phone?: string | null;
  readonly company_fax?: string | null;
  readonly company_website_url?: string | null;
  readonly company_email?: string | null;
  readonly company_contact_person?: string | null;
  readonly invoice_style?: string | null;
  readonly invoice_footer?: string | null;
  readonly use_trading_accounts?: boolean;
  readonly auto_read_only_days?: number;
  readonly use_split_action_for_number?: boolean;
  readonly default_customer_tax_table_id?: string | null;
  readonly default_vendor_tax_table_id?: string | null;
  readonly fancy_date_format?: string;
  readonly fancy_date_months?: string;
  readonly fancy_date_years?: boolean;
  readonly fancy_date_custom?: string;
  readonly tax_number?: string | null;
  readonly tax_name?: string | null;
  readonly tax_type?: string | null;
  readonly counters?: Partial<
    Record<BookCounterKind, { readonly value?: number; readonly format?: string }>
  >;
}

export function toolUpdateBookOptions(
  document: GncXmlDocument,
  args: UpdateBookOptionsArgs,
): ReturnType<GncXmlDocument["bookBusinessInfo"]> & {
  readonly bookOptions: ReturnType<GncXmlDocument["bookOptions"]>;
} {
  const style = args.invoice_style;
  if (style !== undefined && style !== null && style !== "") {
    if (!(INVOICE_PRINT_STYLES as readonly string[]).includes(style)) {
      throw new GncXmlError(
        `invoice_style must be one of ${INVOICE_PRINT_STYLES.join(", ")}`,
      );
    }
  }
  const businessPatch = {
    ...(args.company_name !== undefined ? { companyName: args.company_name } : {}),
    ...(args.company_address !== undefined
      ? { companyAddress: args.company_address }
      : {}),
    ...(args.company_id !== undefined ? { companyId: args.company_id } : {}),
    ...(args.company_phone !== undefined ? { companyPhone: args.company_phone } : {}),
    ...(args.company_fax !== undefined ? { companyFax: args.company_fax } : {}),
    ...(args.company_website_url !== undefined
      ? { companyWebsiteUrl: args.company_website_url }
      : {}),
    ...(args.company_email !== undefined ? { companyEmail: args.company_email } : {}),
    ...(args.company_contact_person !== undefined
      ? { companyContactPerson: args.company_contact_person }
      : {}),
    ...(args.invoice_style !== undefined
      ? {
          invoiceStyle:
            args.invoice_style === null || args.invoice_style === ""
              ? null
              : (args.invoice_style as InvoicePrintStyle),
        }
      : {}),
    ...(args.invoice_footer !== undefined
      ? { invoiceFooter: args.invoice_footer }
      : {}),
  };
  const fancyPatch =
    args.fancy_date_format !== undefined ||
    args.fancy_date_months !== undefined ||
    args.fancy_date_years !== undefined ||
    args.fancy_date_custom !== undefined
      ? {
          ...(args.fancy_date_format !== undefined
            ? {
                format: args.fancy_date_format as FancyDateFormat["format"],
              }
            : {}),
          ...(args.fancy_date_months !== undefined
            ? {
                months: args.fancy_date_months as FancyDateFormat["months"],
              }
            : {}),
          ...(args.fancy_date_years !== undefined
            ? { years: args.fancy_date_years }
            : {}),
          ...(args.fancy_date_custom !== undefined
            ? { custom: args.fancy_date_custom }
            : {}),
        }
      : undefined;
  const optionsPatch = {
    ...(args.use_trading_accounts !== undefined
      ? { useTradingAccounts: args.use_trading_accounts }
      : {}),
    ...(args.auto_read_only_days !== undefined
      ? { autoReadOnlyDays: args.auto_read_only_days }
      : {}),
    ...(args.use_split_action_for_number !== undefined
      ? { useSplitActionForNumber: args.use_split_action_for_number }
      : {}),
    ...(args.default_customer_tax_table_id !== undefined
      ? { defaultCustomerTaxTableGuid: args.default_customer_tax_table_id }
      : {}),
    ...(args.default_vendor_tax_table_id !== undefined
      ? { defaultVendorTaxTableGuid: args.default_vendor_tax_table_id }
      : {}),
    ...(fancyPatch !== undefined
      ? { fancyDateFormat: fancyPatch as FancyDateFormat }
      : {}),
    ...(args.tax_number !== undefined ? { taxNumber: args.tax_number } : {}),
    ...(args.tax_name !== undefined ? { taxName: args.tax_name } : {}),
    ...(args.tax_type !== undefined ? { taxType: args.tax_type as never } : {}),
  };
  const hasBusiness = Object.keys(businessPatch).length > 0;
  const hasOptions = Object.keys(optionsPatch).length > 0;
  const counters = args.counters ?? {};
  const counterEntries = Object.entries(counters).filter(
    ([, value]) => value !== undefined,
  );
  if (!hasBusiness && !hasOptions && counterEntries.length === 0) {
    throw new GncXmlError("Provide at least one book option to update.");
  }
  if (hasBusiness) document.updateBookBusinessInfo(businessPatch);
  if (hasOptions) document.updateBookOptions(optionsPatch);
  for (const [kind, patch] of counterEntries) {
    if (!patch) continue;
    if (patch.value === undefined && patch.format === undefined) {
      throw new GncXmlError("Provide a counter value and/or format.");
    }
    document.updateBookCounter(kind as BookCounterKind, {
      ...(patch.value !== undefined ? { value: patch.value } : {}),
      ...(patch.format !== undefined ? { format: patch.format } : {}),
    });
  }
  return { ...document.bookBusinessInfo(), bookOptions: document.bookOptions() };
}

// MARK: - create_transaction / import_transaction

export interface TransactionSplitArg {
  readonly account_id: string;
  readonly amount: string;
  readonly memo?: string;
  readonly action?: string;
  readonly quantity?: string;
}

interface BuiltSplit {
  readonly accountGuid: string;
  readonly value: Money;
  readonly quantity?: Money;
  readonly memo: string;
  readonly action?: string;
}

function buildTransactionSplits(
  visibleRows: readonly AccountRowLike[],
  splits: readonly TransactionSplitArg[],
): BuiltSplit[] {
  if (splits.length < 2) throw new GncXmlError("Use at least two splits.");
  const rowByGuid = new Map(visibleRows.map((row) => [row.guid, row]));
  const built = splits.map((split) => {
    const row = rowByGuid.get(split.account_id);
    if (!row) {
      throw new GncXmlError(`unknown account_id "${split.account_id}"`);
    }
    if (row.placeholder) {
      throw new GncXmlError(
        `Placeholder account "${split.account_id}" cannot receive postings; choose a non-placeholder account.`,
      );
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
      ...(split.action !== undefined ? { action: split.action } : {}),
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
  input: {
    date: string;
    description: string;
    currency: string;
    num?: string;
    notes?: string;
  },
  built: readonly BuiltSplit[],
): { guid: string } {
  return document.postTransaction(
    {
      currency: { space: "CURRENCY", id: input.currency },
      datePosted: gncTimestamp(input.date),
      dateEntered: gncTimestamp(input.date),
      description: input.description,
      ...(input.num !== undefined ? { num: input.num } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      splits: built.map((split) => ({
        accountGuid: split.accountGuid,
        value: split.value,
        ...(split.quantity !== undefined ? { quantity: split.quantity } : {}),
        memo: split.memo,
        ...(split.action !== undefined ? { action: split.action } : {}),
      })),
    },
    { transaction: newGuid(), splits: built.map(() => newGuid()) },
  );
}

function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function normalizeDocLink(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2048) {
    throw new GncXmlError("doc_link must be at most 2048 characters.");
  }
  if (containsControlCharacter(trimmed)) {
    throw new GncXmlError("doc_link cannot contain control characters.");
  }
  return trimmed;
}

export interface TransactionPreview {
  readonly currency: string;
  readonly doc_link?: string | null;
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
  docLink?: string | null,
): TransactionPreview {
  return {
    currency,
    ...(docLink !== undefined ? { doc_link: docLink } : {}),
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
  readonly notes?: string;
  readonly doc_link?: string | null;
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
  const docLink = normalizeDocLink(args.doc_link);
  const currency = args.currency ?? defaultCurrency;
  if (dryRun) {
    return {
      preview: previewTransaction(
        document,
        currency,
        built,
        args.doc_link !== undefined ? docLink : undefined,
      ),
    };
  }
  const posted = postBuiltSplits(
    document,
    {
      date: args.date,
      description: args.description,
      currency,
      ...(args.num !== undefined ? { num: args.num } : {}),
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
    },
    built,
  );
  if (docLink !== null) document.setTransactionDocLink(posted.guid, docLink);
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
  const docLink = normalizeDocLink(args.doc_link);
  const currency = args.currency ?? defaultCurrency;
  if (dryRun) {
    return {
      statement_id: args.statement_id,
      preview: previewTransaction(
        document,
        currency,
        built,
        args.doc_link !== undefined ? docLink : undefined,
      ),
    };
  }
  const posted = postBuiltSplits(
    document,
    {
      date: args.date,
      description: args.description,
      currency,
      ...(args.num !== undefined ? { num: args.num } : {}),
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
    },
    built,
  );
  if (docLink !== null) document.setTransactionDocLink(posted.guid, docLink);
  document.setTransactionStatementGuid(posted.guid, args.statement_id);
  return { transaction_id: posted.guid, statement_id: args.statement_id };
}

export interface UpdateTransactionArgs {
  readonly transaction_id: string;
  readonly date?: string;
  readonly description?: string;
  readonly currency?: string;
  readonly num?: string;
  readonly notes?: string;
  readonly doc_link?: string | null;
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
    args.notes !== undefined ||
    args.doc_link !== undefined ||
    args.splits !== undefined;
  if (!hasField) throw new GncXmlError("Provide at least one field to update.");
  if (args.date !== undefined) requireIsoDate("date", args.date);
  if (args.description !== undefined && !args.description.trim()) {
    throw new GncXmlError("Enter a description.");
  }
  const docLink =
    args.doc_link !== undefined ? normalizeDocLink(args.doc_link) : undefined;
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
          ...(split.action !== undefined ? { action: split.action } : {}),
        }));
  if (dryRun) {
    return {
      transaction_id: existing.guid,
      preview: previewTransaction(
        document,
        currency,
        built,
        docLink !== undefined ? docLink : undefined,
      ),
    };
  }
  const patch: {
    currency?: { space: string; id: string };
    datePosted?: string;
    dateEntered?: string;
    description?: string;
    num?: string;
    notes?: string;
    splits?: UpdateTransactionSplitInput[];
  } = {};
  if (args.currency !== undefined) patch.currency = { space: "CURRENCY", id: currency };
  if (args.date !== undefined) {
    patch.datePosted = gncTimestamp(args.date);
    patch.dateEntered = gncTimestamp(args.date);
  }
  if (args.description !== undefined) patch.description = args.description;
  if (args.num !== undefined) patch.num = args.num;
  if (args.notes !== undefined) patch.notes = args.notes;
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
        ...(split.action !== undefined
          ? { action: split.action }
          : old?.action !== undefined
            ? { action: old.action }
            : {}),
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
  if (docLink !== undefined) {
    document.setTransactionDocLink(updated.guid, docLink);
  }
  return { transaction_id: updated.guid };
}

export interface DuplicateTransactionArgs {
  readonly transaction_id: string;
  readonly date?: string;
  readonly num?: string;
  readonly description?: string;
}

/**
 * Desktop GnuCash's Edit > Duplicate Transaction: copies a posted
 * transaction's accounts, exact split values/quantities, memos, actions and
 * transaction notes into a brand-new transaction with fresh GUIDs. Optional date/num/
 * description override the header (GnuCash prompts for new Date and Num).
 * Reconcile state/date, lot assignments and link metadata are deliberately
 * not copied: the duplicate starts unreconciled and cannot double-apply to
 * an invoice/bill lot.
 */
export function toolDuplicateTransaction(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: DuplicateTransactionArgs,
): {
  transaction_id: string;
  duplicated_from: string;
  date: string;
  num: string;
  description: string;
} {
  const existing = document.transaction(args.transaction_id);
  if (!existing) {
    throw new GncXmlError(`unknown transaction_id "${args.transaction_id}"`);
  }
  if (existing.voided) {
    throw new GncXmlError(
      "A voided transaction cannot be duplicated; unvoid it first.",
    );
  }
  const date = args.date ?? existing.datePosted.slice(0, 10);
  requireIsoDate("date", date);
  const description = args.description ?? existing.description;
  if (!description.trim()) throw new GncXmlError("Enter a description.");
  const num = args.num ?? existing.num;
  const currency = existing.currency ?? {
    space: "CURRENCY",
    id: defaultCurrency,
  };
  const posted = document.postTransaction(
    {
      currency,
      datePosted: gncTimestamp(date),
      dateEntered: gncTimestamp(date),
      description,
      num,
      ...(existing.notes ? { notes: existing.notes } : {}),
      splits: existing.splits.map((split) => ({
        accountGuid: split.accountGuid,
        value: split.value,
        quantity: split.quantity,
        memo: split.memo,
        ...(split.action !== undefined ? { action: split.action } : {}),
      })),
    },
    { transaction: newGuid(), splits: existing.splits.map(() => newGuid()) },
    existing.splits.length === 1 ? { allowSingleZeroValueSplit: true } : {},
  );
  return {
    transaction_id: posted.guid,
    duplicated_from: existing.guid,
    date,
    num: posted.num,
    description: posted.description,
  };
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
  readonly state: "n" | "c" | "y" | "f";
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
  readonly include_subaccounts?: boolean;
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
  // GnuCash Reconcile's Include Sub-accounts option: the statement account
  // and every descendant form one reconciliation family. Descendants are
  // collected through the account tree without mutating anything.
  const includedAccounts = new Set<string>([statement.accountGuid]);
  if (args.include_subaccounts === true) {
    const children = new Map<string, string[]>();
    for (const account of document.accounts()) {
      if (!account.parentGuid) continue;
      const list = children.get(account.parentGuid) ?? [];
      list.push(account.guid);
      children.set(account.parentGuid, list);
    }
    const queue = [statement.accountGuid];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      for (const child of children.get(current) ?? []) {
        if (includedAccounts.has(child)) continue;
        includedAccounts.add(child);
        queue.push(child);
      }
    }
  }
  // `GncXmlDocument.accountBalanceAsOf` answers from `accountBalanceIndex`'s
  // per-account checkpoints in O(log n) (Lever 2) -- never materializing a
  // single split, let alone the whole book's, the way the old
  // `datedSplitsOf(document)` + `./balances.ts`'s linear-scan
  // `accountBalanceAsOf` did.
  let liveBalance = money(0n);
  for (const accountGuid of includedAccounts) {
    liveBalance = addMoney(
      liveBalance,
      document.accountBalanceAsOf(accountGuid, statement.periodEnd),
    );
  }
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
  let targetTransactions = document.transactionsForStatement(args.statement_id);
  if (targetTransactions.length === 0) {
    // Manual/web-posted transactions are not tagged with a statement guid
    // unless a web import matched a recorded statement; reconcile the
    // account family's unreconciled splits through the period end as a fallback.
    const byGuid = new Map<string, (typeof targetTransactions)[number]>();
    for (const accountGuid of includedAccounts) {
      for (const transaction of document.transactionsMatching({
        accountGuid,
        to: statement.periodEnd,
      }).transactions) {
        byGuid.set(transaction.guid, transaction);
      }
    }
    targetTransactions = [...byGuid.values()].filter(
      (transaction) =>
        !transaction.voided &&
        transaction.splits.some(
          (split) =>
            includedAccounts.has(split.accountGuid) &&
            split.reconcileState !== "y" &&
            split.reconcileState !== "f",
        ),
    );
  }
  const reconcileDate = gncTimestamp(today);
  let splitsReconciled = 0;
  let transactionsReconciled = 0;
  for (const transaction of targetTransactions) {
    if (transaction.voided) continue;
    const reconcilable = transaction.splits.filter(
      (split) =>
        includedAccounts.has(split.accountGuid) && split.reconcileState !== "f",
    );
    if (reconcilable.length === 0) continue;
    if (document.transactionReadOnly(transaction.guid, today)) {
      throw new GncXmlError(
        "This transaction is read-only under this book's Day Threshold for Read-Only Transactions.",
      );
    }
    for (const split of reconcilable) {
      document.setSplitReconcileState(transaction.guid, split.guid, "y", reconcileDate);
      splitsReconciled += 1;
    }
    transactionsReconciled += 1;
  }
  document.updateStatement(args.statement_id, { reconciledAt });

  return {
    reconciled: true,
    statement_id: args.statement_id,
    transactions_reconciled: transactionsReconciled,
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
  const weekendAdjust = validateWeekendAdjust(args.weekend_adjust) ?? "none";
  const budget = document.createBudget(
    {
      name: args.name,
      ...(args.description !== undefined ? { description: args.description } : {}),
      periodCount: args.period_count,
      recurrence: {
        periodType: args.period_type as PeriodType,
        multiplier,
        start: args.start,
        weekendAdjust,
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
  if (
    !Number.isInteger(args.period_index) ||
    args.period_index < 0 ||
    args.period_index >= budget.periodCount
  ) {
    throw new GncXmlError(
      `period_index must be between 0 and ${budget.periodCount - 1}.`,
    );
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

export interface CopyBudgetArgs {
  readonly budget_id: string;
}

export function toolCopyBudget(
  document: GncXmlDocument,
  args: CopyBudgetArgs,
): { budget_id: string; name: string; copied_from: string } {
  const original = document.budget(args.budget_id);
  if (!original) throw new GncXmlError(`unknown budget_id "${args.budget_id}"`);
  const copied = copyBudget(document, original.guid, newGuid());
  return {
    budget_id: copied.guid,
    name: copied.name,
    copied_from: original.guid,
  };
}

export interface EstimateBudgetToolArgs {
  readonly budget_id: string;
  readonly account_ids: readonly string[];
  readonly start_date?: string;
  readonly use_average?: boolean;
  readonly round_digits?: number;
}

export function toolEstimateBudget(
  document: GncXmlDocument,
  args: EstimateBudgetToolArgs,
): {
  budget_id: string;
  start_date: string;
  use_average: boolean;
  round_digits: number;
  updated: Array<{ account_id: string; amounts: string[] }>;
} {
  for (const accountId of args.account_ids) {
    if (!document.account(accountId)) {
      throw new GncXmlError(
        `unknown account_id "${accountId}" (path: ${accountPathOrGuid(document, accountId)})`,
      );
    }
  }
  const result = estimateBudget(document, {
    budget_id: args.budget_id,
    account_ids: args.account_ids,
    ...(args.start_date !== undefined ? { start_date: args.start_date } : {}),
    ...(args.use_average !== undefined ? { use_average: args.use_average } : {}),
    ...(args.round_digits !== undefined ? { round_digits: args.round_digits } : {}),
  });
  return {
    budget_id: result.budget_id,
    start_date: result.start_date,
    use_average: result.use_average,
    round_digits: result.round_digits,
    updated: result.updated.map((entry) => ({
      account_id: entry.accountId,
      amounts: [...entry.amounts],
    })),
  };
}

export interface SetBudgetAmountsToolArgs {
  readonly budget_id: string;
  readonly account_ids: readonly string[];
  readonly mode: "set" | "add" | "multiply" | "unset";
  readonly value?: string;
}

export function toolSetBudgetAmounts(
  document: GncXmlDocument,
  args: SetBudgetAmountsToolArgs,
): {
  budget_id: string;
  mode: "set" | "add" | "multiply" | "unset";
  value: string | null;
  account_ids: string[];
  periods: number;
} {
  for (const accountId of args.account_ids) {
    if (!document.account(accountId)) {
      throw new GncXmlError(
        `unknown account_id "${accountId}" (path: ${accountPathOrGuid(document, accountId)})`,
      );
    }
  }
  const result = applyBudgetAllPeriods(document, {
    budget_id: args.budget_id,
    account_ids: args.account_ids,
    mode: args.mode,
    ...(args.value !== undefined ? { value: args.value } : {}),
  });
  return {
    budget_id: result.budget_id,
    mode: result.mode,
    value: result.value,
    account_ids: [...result.account_ids],
    periods: result.periods,
  };
}

export interface AutoClearAccountToolArgs {
  readonly account_id: string;
  readonly ending_balance: string;
}

export function toolAutoClearAccount(
  document: GncXmlDocument,
  args: AutoClearAccountToolArgs,
): {
  account_id: string;
  ending_balance: string;
  already_cleared: string;
  cleared: Array<{
    split_id: string;
    transaction_id: string;
    date: string;
    description: string;
    amount: string;
  }>;
  count: number;
} {
  if (!document.account(args.account_id)) {
    throw new GncXmlError(
      `unknown account_id "${args.account_id}" (path: ${accountPathOrGuid(document, args.account_id)})`,
    );
  }
  const endingBalance = parseAmount("ending_balance", args.ending_balance);
  const result = autoClearAccount(document, args.account_id, endingBalance);
  return {
    account_id: result.accountId,
    ending_balance: formatMoney(endingBalance, FRACTION),
    already_cleared: result.alreadyCleared,
    cleared: result.cleared.map((entry) => ({
      split_id: entry.splitGuid,
      transaction_id: entry.transactionGuid,
      date: entry.date,
      description: entry.description,
      amount: formatMoney(entry.amount, FRACTION),
    })),
    count: result.count,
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
  readonly source?: string;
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
  const value = parseExactAmount("value", args.value);
  const time = /^\d{4}-\d{2}-\d{2}$/.test(args.time)
    ? gncTimestamp(args.time)
    : args.time;
  const price = document.createPrice(
    {
      commodity: { space: args.commodity_space, id: args.commodity_id },
      currency: { space: args.currency_space, id: args.currency_id },
      time,
      ...(args.type !== undefined ? { type: args.type } : {}),
      ...(args.source !== undefined ? { source: args.source } : {}),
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
  const amount = parseExactAmount("amount", args.amount);
  const from = { space: args.from_space, id: args.from_id };
  const to = { space: args.to_space, id: args.to_id };
  const converted = document.convertMoney(amount, from, to, args.as_of);
  if (!converted) {
    throw new GncXmlError(
      `no price found for ${from.space}:${from.id} -> ${to.space}:${to.id}; use create_price first`,
    );
  }
  return {
    amount: formatMoneyExact(converted),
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
  const rowByGuid = new Map(visibleRows.map((row) => [row.guid, row]));
  const built = splits.map((split) => {
    const row = rowByGuid.get(split.account_id);
    if (!row) {
      throw new GncXmlError(`unknown account_id "${split.account_id}"`);
    }
    if (row.placeholder) {
      throw new GncXmlError(
        `Placeholder account "${split.account_id}" cannot receive postings; choose a non-placeholder account.`,
      );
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
  const weekendAdjust = validateWeekendAdjust(args.weekend_adjust) ?? "none";
  validateNonNegativeWholeNumber("advance_create_days", args.advance_create_days);
  validateNonNegativeWholeNumber("advance_remind_days", args.advance_remind_days);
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
        weekendAdjust,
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
    const currency = normalizeCurrencyCode(args.currency, "currency");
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
  readonly notes?: string | null;
  readonly color?: string | null;
  readonly hidden?: boolean;
  readonly placeholder?: boolean;
  readonly equity_type?: string | null;
  readonly higher_balance_limit?: string | null;
  readonly lower_balance_limit?: string | null;
  readonly balance_limit_includes_subaccounts?: boolean;
  readonly auto_interest_transfer?: boolean;
  readonly tax_related?: boolean;
  readonly tax_us_code?: string | null;
  readonly tax_us_payer_name_source?: string | null;
  readonly tax_us_copy_number?: string | null;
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
    notes?: string | null;
    color?: string | null;
    hidden?: boolean;
    placeholder?: boolean;
    equityType?: string | null;
    higherBalanceLimit?: Money | null;
    lowerBalanceLimit?: Money | null;
    balanceLimitIncludesSubaccounts?: boolean;
    autoInterestTransfer?: boolean;
    taxRelated?: boolean;
    taxUsCode?: string | null;
    taxUsPayerNameSource?: string | null;
    taxUsCopyNumber?: string | null;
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
  if (args.notes !== undefined) patch.notes = args.notes;
  if (args.color !== undefined) patch.color = args.color;
  if (args.hidden !== undefined) patch.hidden = args.hidden;
  if (args.placeholder !== undefined) patch.placeholder = args.placeholder;
  if (args.equity_type !== undefined) {
    patch.equityType =
      args.equity_type === null || args.equity_type.trim() === ""
        ? null
        : args.equity_type.trim();
  }
  const higherBalanceLimit = parseBalanceLimit(
    "higher_balance_limit",
    args.higher_balance_limit,
  );
  if (higherBalanceLimit !== undefined) patch.higherBalanceLimit = higherBalanceLimit;
  const lowerBalanceLimit = parseBalanceLimit(
    "lower_balance_limit",
    args.lower_balance_limit,
  );
  if (lowerBalanceLimit !== undefined) patch.lowerBalanceLimit = lowerBalanceLimit;
  if (args.balance_limit_includes_subaccounts !== undefined) {
    patch.balanceLimitIncludesSubaccounts = args.balance_limit_includes_subaccounts;
  }
  if (args.auto_interest_transfer !== undefined) {
    patch.autoInterestTransfer = args.auto_interest_transfer;
  }
  if (args.tax_related !== undefined) patch.taxRelated = args.tax_related;
  if (args.tax_us_code !== undefined) {
    if (
      args.tax_us_code !== null &&
      args.tax_us_code !== "" &&
      !isSupportedTaxCode(args.tax_us_code) &&
      args.tax_us_code !== account.taxUsCode
    ) {
      throw new GncXmlError(
        'Choose a valid tax line (GnuCash tax-US code, e.g. N293), or null for "Not tax-related".',
      );
    }
    patch.taxUsCode = args.tax_us_code === "" ? null : args.tax_us_code;
  }
  if (args.tax_us_payer_name_source !== undefined) {
    patch.taxUsPayerNameSource =
      args.tax_us_payer_name_source === "" ? null : args.tax_us_payer_name_source;
  }
  const copyNumber = validateTaxUsCopyNumber(args.tax_us_copy_number);
  if (copyNumber !== undefined) patch.taxUsCopyNumber = copyNumber;
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  const updated = document.updateAccount(args.account_id, patch);
  return {
    account_id: updated.guid,
    path: accountPathOrGuid(document, updated.guid),
  };
}

/** Why an account still cannot be deleted, or null when it is safe. */
export function accountDeleteBlocker(
  document: GncXmlDocument,
  accountGuid: string,
): string | null {
  if (document.accounts().some((candidate) => candidate.parentGuid === accountGuid)) {
    return "Move or delete this account's children before deleting it.";
  }
  if (document.transactionsMatching({ accountGuid, limit: 1 }).totalMatched > 0) {
    return "This account has transactions and cannot be deleted.";
  }
  if (document.statements(accountGuid).length > 0) {
    return "This account is referenced by a recorded statement and cannot be deleted.";
  }
  if (document.lots().some((lot) => lot.accountGuid === accountGuid)) {
    return "This account has lots assigned and cannot be deleted.";
  }
  if (
    document
      .scheduledTransactions()
      .some(
        (sx) =>
          sx.templateAccountGuid === accountGuid ||
          sx.templateSplits.some((split) => split.accountGuid === accountGuid),
      )
  ) {
    return "This account is used by a scheduled transaction and cannot be deleted.";
  }
  if (
    document
      .invoices()
      .some(
        (invoice) =>
          invoice.receivableAccountGuid === accountGuid ||
          document
            .invoiceEntries(invoice.guid)
            .some((entry) => entry.incomeAccountGuid === accountGuid),
      )
  ) {
    return "This account is used by an invoice line and cannot be deleted.";
  }
  if (
    document
      .bills()
      .some(
        (bill) =>
          bill.payableAccountGuid === accountGuid ||
          document
            .billEntries(bill.guid)
            .some((entry) => entry.expenseAccountGuid === accountGuid),
      )
  ) {
    return "This account is used by a bill line and cannot be deleted.";
  }
  if (
    document
      .taxTables()
      .some((table) => table.entries.some((entry) => entry.accountGuid === accountGuid))
  ) {
    return "This account is used by a tax table and cannot be deleted.";
  }
  if (document.employees().some((employee) => employee.ccardGuid === accountGuid)) {
    return "This account is used as an employee credit card and cannot be deleted.";
  }
  for (const budget of document.budgets()) {
    for (let index = 0; index < budget.periodCount; index += 1) {
      if (
        document.budgetAmount(budget.guid, accountGuid, index) !== null ||
        document.budgetNote(budget.guid, accountGuid, index) !== null
      ) {
        return "This account is used in a budget and cannot be deleted.";
      }
    }
  }
  return null;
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
  const blocker = accountDeleteBlocker(document, args.account_id);
  if (blocker) throw new GncXmlError(blocker);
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
    value: formatRational(price.value),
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
  if (args.value !== undefined) patch.value = parseExactAmount("value", args.value);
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

type TaxIncludedArg = "YES" | "NO" | "USEGLOBAL";

function parseTaxIncludedArg(value: string, label: string): TaxIncludedArg {
  if (value === "YES" || value === "NO" || value === "USEGLOBAL") return value;
  throw new GncXmlError(`${label} must be YES, NO or USEGLOBAL.`);
}

function validateOptionalTerms(
  document: GncXmlDocument,
  value: string | null,
): string | null {
  if (value === null || value === "") return null;
  if (!document.billTerm(value)) throw new GncXmlError("Choose a valid billing term.");
  return value;
}

function validateOptionalTaxTable(
  document: GncXmlDocument,
  value: string | null,
): string | null {
  if (value === null || value === "") return null;
  if (!document.taxTable(value)) throw new GncXmlError("Choose a valid tax table.");
  return value;
}

function parseOptionalDiscountPercent(value: string): Money {
  let parsed: Money;
  try {
    parsed = parseDecimal(value);
  } catch {
    throw new GncXmlError(`"${value}" is not a valid discount percentage.`);
  }
  if (parsed.num < 0n || parsed.num > parsed.denom * 100n) {
    throw new GncXmlError("Discount percentage must be between 0 and 100.");
  }
  return parsed;
}

function parseOptionalNonNegativeAmount(label: string, value: string): Money {
  const parsed = parseAmount(label, value);
  if (parsed.num < 0n) throw new GncXmlError(`${label} cannot be negative.`);
  return parsed;
}

export interface CustomerFieldsArgs {
  readonly address_line3?: string;
  readonly address_line4?: string;
  readonly fax?: string;
  readonly shipping_address_name?: string;
  readonly shipping_address_line1?: string;
  readonly shipping_address_line2?: string;
  readonly shipping_address_line3?: string;
  readonly shipping_address_line4?: string;
  readonly shipping_phone?: string;
  readonly shipping_fax?: string;
  readonly shipping_email?: string;
  readonly terms_id?: string | null;
  readonly tax_included?: TaxIncludedArg;
  readonly tax_override?: boolean;
  readonly tax_table_id?: string | null;
  readonly discount?: string;
  readonly credit_limit?: string;
}

export interface CreateCustomerArgs extends CustomerFieldsArgs {
  readonly name: string;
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

export function toolCreateCustomer(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: CreateCustomerArgs,
): CustomerView {
  const name = args.name.trim();
  if (!name || name.length > 200) throw new GncXmlError("Enter a name.");
  const currency = normalizeCurrencyCode(args.currency ?? defaultCurrency);
  const customerNumber = args.customer_number?.trim();
  const input = {
    name,
    ...(args.address_name !== undefined ? { addressName: args.address_name } : {}),
    ...(args.address_line1 !== undefined ? { addressLine1: args.address_line1 } : {}),
    ...(args.address_line2 !== undefined ? { addressLine2: args.address_line2 } : {}),
    ...(args.address_line3 !== undefined ? { addressLine3: args.address_line3 } : {}),
    ...(args.address_line4 !== undefined ? { addressLine4: args.address_line4 } : {}),
    ...(args.phone !== undefined ? { phone: args.phone } : {}),
    ...(args.fax !== undefined ? { fax: args.fax } : {}),
    ...(args.email !== undefined ? { email: args.email } : {}),
    ...(args.shipping_address_name !== undefined
      ? { shippingAddressName: args.shipping_address_name }
      : {}),
    ...(args.shipping_address_line1 !== undefined
      ? { shippingAddressLine1: args.shipping_address_line1 }
      : {}),
    ...(args.shipping_address_line2 !== undefined
      ? { shippingAddressLine2: args.shipping_address_line2 }
      : {}),
    ...(args.shipping_address_line3 !== undefined
      ? { shippingAddressLine3: args.shipping_address_line3 }
      : {}),
    ...(args.shipping_address_line4 !== undefined
      ? { shippingAddressLine4: args.shipping_address_line4 }
      : {}),
    ...(args.shipping_phone !== undefined
      ? { shippingPhone: args.shipping_phone }
      : {}),
    ...(args.shipping_fax !== undefined ? { shippingFax: args.shipping_fax } : {}),
    ...(args.shipping_email !== undefined
      ? { shippingEmail: args.shipping_email }
      : {}),
    ...(args.notes !== undefined ? { notes: args.notes } : {}),
    ...(args.active !== undefined ? { active: args.active } : {}),
    ...(args.terms_id !== undefined
      ? { termsGuid: validateOptionalTerms(document, args.terms_id) }
      : {}),
    ...(args.tax_included !== undefined
      ? { taxIncluded: parseTaxIncludedArg(args.tax_included, "tax_included") }
      : {}),
    ...(args.tax_override !== undefined ? { taxOverride: args.tax_override } : {}),
    ...(args.tax_table_id !== undefined
      ? { taxTableGuid: validateOptionalTaxTable(document, args.tax_table_id) }
      : {}),
    ...(args.discount !== undefined
      ? { discount: parseOptionalDiscountPercent(args.discount) }
      : {}),
    ...(args.credit_limit !== undefined
      ? {
          creditLimit: parseOptionalNonNegativeAmount(
            "credit_limit",
            args.credit_limit,
          ),
        }
      : {}),
    currency: { space: "CURRENCY", id: currency },
  };
  const customer = document.createCustomer(
    {
      ...input,
      customerNumber: customerNumber || document.nextCounterFormatted("customer"),
    },
    newGuid(),
  );
  return toCustomerView(customer);
}

export interface UpdateCustomerArgs extends CustomerFieldsArgs {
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
    addressLine3?: string;
    addressLine4?: string;
    phone?: string;
    fax?: string;
    email?: string;
    shippingAddressName?: string;
    shippingAddressLine1?: string;
    shippingAddressLine2?: string;
    shippingAddressLine3?: string;
    shippingAddressLine4?: string;
    shippingPhone?: string;
    shippingFax?: string;
    shippingEmail?: string;
    notes?: string;
    active?: boolean;
    currency?: { space: string; id: string };
    termsGuid?: string | null;
    taxIncluded?: TaxIncludedArg;
    taxOverride?: boolean;
    taxTableGuid?: string | null;
    discount?: Money;
    creditLimit?: Money;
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
  if (args.address_line3 !== undefined) patch.addressLine3 = args.address_line3;
  if (args.address_line4 !== undefined) patch.addressLine4 = args.address_line4;
  if (args.phone !== undefined) patch.phone = args.phone;
  if (args.fax !== undefined) patch.fax = args.fax;
  if (args.email !== undefined) patch.email = args.email;
  if (args.shipping_address_name !== undefined) {
    patch.shippingAddressName = args.shipping_address_name;
  }
  if (args.shipping_address_line1 !== undefined) {
    patch.shippingAddressLine1 = args.shipping_address_line1;
  }
  if (args.shipping_address_line2 !== undefined) {
    patch.shippingAddressLine2 = args.shipping_address_line2;
  }
  if (args.shipping_address_line3 !== undefined) {
    patch.shippingAddressLine3 = args.shipping_address_line3;
  }
  if (args.shipping_address_line4 !== undefined) {
    patch.shippingAddressLine4 = args.shipping_address_line4;
  }
  if (args.shipping_phone !== undefined) patch.shippingPhone = args.shipping_phone;
  if (args.shipping_fax !== undefined) patch.shippingFax = args.shipping_fax;
  if (args.shipping_email !== undefined) patch.shippingEmail = args.shipping_email;
  if (args.notes !== undefined) patch.notes = args.notes;
  if (args.active !== undefined) patch.active = args.active;
  if (args.currency !== undefined) {
    const currency = normalizeCurrencyCode(args.currency);
    patch.currency = { space: "CURRENCY", id: currency };
  }
  if (args.terms_id !== undefined) {
    patch.termsGuid = validateOptionalTerms(document, args.terms_id);
  }
  if (args.tax_included !== undefined) {
    patch.taxIncluded = parseTaxIncludedArg(args.tax_included, "tax_included");
  }
  if (args.tax_override !== undefined) patch.taxOverride = args.tax_override;
  if (args.tax_table_id !== undefined) {
    patch.taxTableGuid = validateOptionalTaxTable(document, args.tax_table_id);
  }
  if (args.discount !== undefined) {
    patch.discount = parseOptionalDiscountPercent(args.discount);
  }
  if (args.credit_limit !== undefined) {
    patch.creditLimit = parseOptionalNonNegativeAmount(
      "credit_limit",
      args.credit_limit,
    );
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

export interface VendorFieldsArgs {
  readonly address_line3?: string;
  readonly address_line4?: string;
  readonly fax?: string;
  readonly terms_id?: string | null;
  readonly tax_included?: TaxIncludedArg;
  readonly tax_override?: boolean;
  readonly tax_table_id?: string | null;
}

export interface CreateVendorArgs extends VendorFieldsArgs {
  readonly name: string;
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

export function toolCreateVendor(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: CreateVendorArgs,
): VendorView {
  const name = args.name.trim();
  if (!name || name.length > 200) throw new GncXmlError("Enter a name.");
  const currency = normalizeCurrencyCode(args.currency ?? defaultCurrency);
  const vendorNumber = args.vendor_number?.trim();
  const input = {
    name,
    ...(args.address_name !== undefined ? { addressName: args.address_name } : {}),
    ...(args.address_line1 !== undefined ? { addressLine1: args.address_line1 } : {}),
    ...(args.address_line2 !== undefined ? { addressLine2: args.address_line2 } : {}),
    ...(args.address_line3 !== undefined ? { addressLine3: args.address_line3 } : {}),
    ...(args.address_line4 !== undefined ? { addressLine4: args.address_line4 } : {}),
    ...(args.phone !== undefined ? { phone: args.phone } : {}),
    ...(args.fax !== undefined ? { fax: args.fax } : {}),
    ...(args.email !== undefined ? { email: args.email } : {}),
    ...(args.notes !== undefined ? { notes: args.notes } : {}),
    ...(args.active !== undefined ? { active: args.active } : {}),
    ...(args.terms_id !== undefined
      ? { termsGuid: validateOptionalTerms(document, args.terms_id) }
      : {}),
    ...(args.tax_included !== undefined
      ? { taxIncluded: parseTaxIncludedArg(args.tax_included, "tax_included") }
      : {}),
    ...(args.tax_override !== undefined ? { taxOverride: args.tax_override } : {}),
    ...(args.tax_table_id !== undefined
      ? { taxTableGuid: validateOptionalTaxTable(document, args.tax_table_id) }
      : {}),
    currency: { space: "CURRENCY", id: currency },
  };
  const vendor = document.createVendor(
    {
      ...input,
      vendorNumber: vendorNumber || document.nextCounterFormatted("vendor"),
    },
    newGuid(),
  );
  return toVendorView(vendor);
}

export interface UpdateVendorArgs extends VendorFieldsArgs {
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
    addressLine3?: string;
    addressLine4?: string;
    phone?: string;
    fax?: string;
    email?: string;
    notes?: string;
    active?: boolean;
    currency?: { space: string; id: string };
    termsGuid?: string | null;
    taxIncluded?: TaxIncludedArg;
    taxOverride?: boolean;
    taxTableGuid?: string | null;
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
  if (args.address_line3 !== undefined) patch.addressLine3 = args.address_line3;
  if (args.address_line4 !== undefined) patch.addressLine4 = args.address_line4;
  if (args.phone !== undefined) patch.phone = args.phone;
  if (args.fax !== undefined) patch.fax = args.fax;
  if (args.email !== undefined) patch.email = args.email;
  if (args.notes !== undefined) patch.notes = args.notes;
  if (args.active !== undefined) patch.active = args.active;
  if (args.currency !== undefined) {
    const currency = normalizeCurrencyCode(args.currency);
    patch.currency = { space: "CURRENCY", id: currency };
  }
  if (args.terms_id !== undefined) {
    patch.termsGuid = validateOptionalTerms(document, args.terms_id);
  }
  if (args.tax_included !== undefined) {
    patch.taxIncluded = parseTaxIncludedArg(args.tax_included, "tax_included");
  }
  if (args.tax_override !== undefined) patch.taxOverride = args.tax_override;
  if (args.tax_table_id !== undefined) {
    patch.taxTableGuid = validateOptionalTaxTable(document, args.tax_table_id);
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

export interface CreateInvoiceArgs extends ChargebackFields {
  readonly customer_id: string;
  readonly invoice_number?: string;
  readonly date_opened: string;
  readonly notes?: string;
  readonly terms_id?: string | null;
  readonly billing_id?: string;
  readonly currency?: string;
  readonly owner_type?: "gncCustomer" | "gncJob";
  readonly credit_note?: boolean;
  readonly active?: boolean;
  readonly doc_link?: string | null;
}

function validateInvoiceOwner(
  document: GncXmlDocument,
  ownerType: "gncCustomer" | "gncJob",
  ownerId: string,
): void {
  if (ownerType === "gncCustomer") {
    if (!document.customer(ownerId)) {
      throw new GncXmlError(`unknown customer_id "${ownerId}"`);
    }
  } else if (!document.job(ownerId)) {
    throw new GncXmlError(`unknown job "${ownerId}"`);
  }
}

function invoiceOwnerDefaults(
  document: GncXmlDocument,
  ownerType: "gncCustomer" | "gncJob",
  ownerId: string,
  preferences: BusinessPreferences = DEFAULT_BUSINESS_PREFERENCES,
): {
  currency?: string | undefined;
  termsGuid: string | null;
  billingId: string;
  taxTableGuid: string | null;
  taxIncluded: boolean;
  discount: Money;
} {
  const job = ownerType === "gncJob" ? document.job(ownerId) : undefined;
  const customer =
    ownerType === "gncCustomer"
      ? document.customer(ownerId)
      : job?.ownerType === "gncCustomer"
        ? document.customer(job.ownerGuid)
        : undefined;
  return {
    ...(customer?.currency?.id ? { currency: customer.currency.id } : {}),
    termsGuid: customer?.termsGuid ?? null,
    billingId: job?.reference.trim() ?? "",
    taxTableGuid: customer?.taxTableGuid ?? null,
    taxIncluded:
      customer?.taxIncluded === "USEGLOBAL"
        ? preferences.invoiceTaxIncluded
        : customer?.taxIncluded === "NO"
          ? false
          : customer?.taxIncluded === "YES"
            ? true
            : preferences.invoiceTaxIncluded,
    discount: customer?.discount ?? money(0n, 10_000n),
  };
}

function billOwnerDefaults(
  document: GncXmlDocument,
  ownerType: "gncVendor" | "gncEmployee" | "gncJob",
  ownerId: string,
  preferences: BusinessPreferences = DEFAULT_BUSINESS_PREFERENCES,
): {
  currency?: string | undefined;
  termsGuid: string | null;
  billingId: string;
  taxTableGuid: string | null;
  taxIncluded: boolean;
} {
  const job = ownerType === "gncJob" ? document.job(ownerId) : undefined;
  const vendor =
    ownerType === "gncVendor"
      ? document.vendor(ownerId)
      : job?.ownerType === "gncVendor"
        ? document.vendor(job.ownerGuid)
        : undefined;
  const employee = ownerType === "gncEmployee" ? document.employee(ownerId) : undefined;
  return {
    ...(vendor?.currency?.id || employee?.currency?.id
      ? { currency: vendor?.currency?.id ?? employee?.currency?.id }
      : {}),
    termsGuid: vendor?.termsGuid ?? employee?.termsGuid ?? null,
    billingId: job?.reference.trim() ?? "",
    taxTableGuid: vendor?.taxTableGuid ?? null,
    taxIncluded:
      vendor?.taxIncluded === "USEGLOBAL"
        ? preferences.billTaxIncluded
        : vendor?.taxIncluded === "NO"
          ? false
          : vendor?.taxIncluded === "YES"
            ? true
            : preferences.billTaxIncluded,
  };
}

export function toolCreateInvoice(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: CreateInvoiceArgs,
  preferences: BusinessPreferences = DEFAULT_BUSINESS_PREFERENCES,
): InvoiceDetailView {
  const ownerType = args.owner_type ?? "gncCustomer";
  if (ownerType !== "gncCustomer" && ownerType !== "gncJob") {
    throw new GncXmlError('owner_type must be "gncCustomer" or "gncJob".');
  }
  validateInvoiceOwner(document, ownerType, args.customer_id);
  requireIsoDate("date_opened", args.date_opened);
  const defaults = invoiceOwnerDefaults(
    document,
    ownerType,
    args.customer_id,
    preferences,
  );
  const currency = (args.currency ?? defaults.currency ?? defaultCurrency)
    .trim()
    .toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new GncXmlError("Enter a 3-letter ISO 4217 currency code.");
  }
  if (args.terms_id !== undefined && args.terms_id !== null && args.terms_id !== "") {
    if (!document.billTerm(args.terms_id)) {
      throw new GncXmlError("Choose a valid billing term.");
    }
  }
  const termsGuid =
    args.terms_id === undefined
      ? defaults.termsGuid
      : args.terms_id === ""
        ? null
        : args.terms_id;
  const billingId = args.billing_id ?? (defaults.billingId || undefined);
  let chargebackOwnerType: string | undefined;
  let chargebackOwnerGuid: string | undefined;
  if (args.chargeback_owner_id) {
    const owner = validateChargebackOwner(
      document,
      args.chargeback_owner_type,
      args.chargeback_owner_id,
    );
    chargebackOwnerType = owner.type;
    chargebackOwnerGuid = owner.guid;
  }
  const chargeAmount =
    args.charge_amount === undefined ||
    args.charge_amount === null ||
    args.charge_amount === ""
      ? undefined
      : parseAmount("charge_amount", args.charge_amount);
  const invoiceNumber =
    args.invoice_number?.trim() || document.nextCounterFormatted("invoice");
  const invoice = document.createInvoice(
    {
      customerGuid: args.customer_id,
      invoiceNumber,
      dateOpened: args.date_opened,
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      ...(termsGuid !== null ? { termsGuid } : {}),
      ...(billingId !== undefined ? { billingId } : {}),
      ...(ownerType !== "gncCustomer" ? { ownerType } : {}),
      ...(args.credit_note ? { creditNote: true } : {}),
      ...(args.active !== undefined ? { active: args.active } : {}),
      ...(args.doc_link !== undefined
        ? { docLink: normalizeDocLink(args.doc_link) }
        : {}),
      ...(chargebackOwnerGuid
        ? {
            chargebackOwnerType: chargebackOwnerType ?? "gncCustomer",
            chargebackOwnerGuid,
          }
        : {}),
      ...(chargeAmount ? { chargeAmount } : {}),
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
  readonly action?: string;
  readonly notes?: string;
}

export function toolAddInvoiceLine(
  document: GncXmlDocument,
  args: AddInvoiceLineArgs,
  preferences: BusinessPreferences = DEFAULT_BUSINESS_PREFERENCES,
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
  const defaults = invoiceOwnerDefaults(
    document,
    invoice.ownerType === "gncJob" ? "gncJob" : "gncCustomer",
    invoice.ownerGuid,
    preferences,
  );
  const discountType = validateBusinessDiscountType(args.discount_type ?? "PERCENT");
  const discountHow = validateBusinessDiscountHow(args.discount_how ?? "PRETAX");
  const discount =
    args.discount !== undefined
      ? parseDiscountValue(args.discount, discountType)
      : parseMoneyHalfUp(formatRational(defaults.discount), 10_000n);
  const taxTableGuid =
    args.tax_table_id === undefined
      ? validateTaxTableId(document, defaults.taxTableGuid)
      : validateTaxTableId(document, args.tax_table_id);
  const taxable = args.taxable ?? taxTableGuid !== null;
  const taxIncluded = args.tax_included ?? defaults.taxIncluded;
  const entry = document.addInvoiceEntry(
    {
      invoiceGuid: invoice.guid,
      date: args.date,
      description,
      ...(args.action !== undefined ? { action: args.action } : {}),
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      quantity,
      unitPrice,
      incomeAccountGuid: account.guid,
      discount,
      discountType,
      discountHow,
      taxable,
      taxIncluded,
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
    readonly accumulate_splits?: boolean;
  },
  defaultCurrency: string,
  options: { readonly accumulateSplits?: boolean } = {},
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
  if (!receivable || receivable.placeholder || receivable.type !== "RECEIVABLE") {
    throw new GncXmlError("Choose a valid RECEIVABLE account.");
  }
  const invoiceCurrency = invoice.currency?.id ?? defaultCurrency;
  const receivableCurrency = receivable.commodity?.id ?? defaultCurrency;
  if (receivableCurrency !== invoiceCurrency) {
    throw new GncXmlError(
      `Receivable account currency ${receivableCurrency} does not match invoice currency ${invoiceCurrency}.`,
    );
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
    {
      creditNote: invoice.isCreditNote,
      accumulate: args.accumulate_splits ?? options.accumulateSplits ?? true,
    },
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
      description: `${invoice.isCreditNote ? "Credit Note" : "Invoice"} ${invoice.invoiceNumber}`,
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

/** Reverses a posted invoice's posting transaction/lot and returns it to draft. */
export function toolUnpostInvoice(
  document: GncXmlDocument,
  args: { readonly invoice_id: string },
): InvoiceDetailView & { unposted: true } {
  const invoice = document.unpostInvoice(args.invoice_id);
  return { ...invoiceDetailView(document, invoice), unposted: true };
}

export interface UpdateInvoiceArgs extends ChargebackFields {
  readonly invoice_id: string;
  readonly invoice_number?: string;
  readonly customer_id?: string;
  readonly date_opened?: string;
  readonly notes?: string;
  readonly terms_id?: string | null;
  readonly billing_id?: string;
  readonly currency?: string;
  readonly owner_type?: "gncCustomer" | "gncJob";
  readonly credit_note?: boolean;
  readonly active?: boolean;
  readonly doc_link?: string | null;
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
    args.billing_id !== undefined ||
    args.currency !== undefined ||
    args.owner_type !== undefined ||
    args.credit_note !== undefined ||
    args.active !== undefined ||
    args.doc_link !== undefined ||
    args.chargeback_owner_type !== undefined ||
    args.chargeback_owner_id !== undefined ||
    args.charge_amount !== undefined;
  if (!hasField) throw new GncXmlError("Provide at least one field to update.");
  const patch: {
    invoiceNumber?: string;
    customerGuid?: string;
    dateOpened?: string;
    notes?: string;
    termsGuid?: string | null;
    billingId?: string;
    ownerType?: "gncCustomer" | "gncJob";
    creditNote?: boolean;
    active?: boolean;
    docLink?: string | null;
    currency?: { space: string; id: string };
    chargebackOwnerType?: string | null;
    chargebackOwnerGuid?: string | null;
    chargeAmount?: Money | null;
  } = {};
  if (args.owner_type !== undefined) {
    if (args.owner_type !== "gncCustomer" && args.owner_type !== "gncJob") {
      throw new GncXmlError('owner_type must be "gncCustomer" or "gncJob".');
    }
    patch.ownerType = args.owner_type;
  }
  const effectiveOwnerType =
    patch.ownerType ?? (invoice.ownerType === "gncJob" ? "gncJob" : "gncCustomer");
  if (args.customer_id !== undefined) {
    validateInvoiceOwner(document, effectiveOwnerType, args.customer_id);
  } else if (args.owner_type !== undefined) {
    validateInvoiceOwner(document, effectiveOwnerType, invoice.ownerGuid);
  }
  if (args.credit_note !== undefined) patch.creditNote = args.credit_note;
  if (args.active !== undefined) patch.active = args.active;
  if (args.doc_link !== undefined) patch.docLink = normalizeDocLink(args.doc_link);
  if (args.invoice_number !== undefined) {
    const invoiceNumber = args.invoice_number.trim();
    if (!invoiceNumber) throw new GncXmlError("Enter an invoice number.");
    patch.invoiceNumber = invoiceNumber;
  }
  if (args.customer_id !== undefined) {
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
  if (args.currency !== undefined) {
    const currency = args.currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new GncXmlError("Enter a 3-letter ISO 4217 currency code.");
    }
    patch.currency = { space: "CURRENCY", id: currency };
  }
  if (args.chargeback_owner_id !== undefined) {
    if (args.chargeback_owner_id === null || args.chargeback_owner_id === "") {
      patch.chargebackOwnerType = null;
      patch.chargebackOwnerGuid = null;
    } else {
      const owner = validateChargebackOwner(
        document,
        args.chargeback_owner_type,
        args.chargeback_owner_id,
      );
      patch.chargebackOwnerType = owner.type;
      patch.chargebackOwnerGuid = owner.guid;
    }
  } else if (args.chargeback_owner_type !== undefined) {
    if (!args.chargeback_owner_type) {
      patch.chargebackOwnerType = null;
      patch.chargebackOwnerGuid = null;
    } else if (
      args.chargeback_owner_type !== "gncCustomer" &&
      args.chargeback_owner_type !== "gncJob"
    ) {
      throw new GncXmlError('chargeback_owner_type must be "gncCustomer" or "gncJob".');
    } else {
      patch.chargebackOwnerType = args.chargeback_owner_type;
    }
  }
  if (args.charge_amount !== undefined) {
    patch.chargeAmount =
      args.charge_amount === null || args.charge_amount === ""
        ? null
        : parseAmount("charge_amount", args.charge_amount);
  }
  return invoiceDetailView(document, document.updateInvoice(args.invoice_id, patch));
}

export interface UpdateInvoiceLineArgs extends BusinessLinePricingArgs {
  readonly invoice_id: string;
  readonly line_id: string;
  readonly date?: string;
  readonly description?: string;
  readonly action?: string;
  readonly notes?: string;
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
    args.action !== undefined ||
    args.notes !== undefined ||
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
    action?: string;
    notes?: string;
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
  if (args.action !== undefined) patch.action = args.action;
  if (args.notes !== undefined) patch.notes = args.notes;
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

export interface ChargebackFields {
  readonly chargeback_owner_type?: "gncCustomer" | "gncJob" | null;
  readonly chargeback_owner_id?: string | null;
  readonly charge_amount?: string | null;
}

function validateChargebackOwner(
  document: GncXmlDocument,
  ownerType: "gncCustomer" | "gncJob" | null | undefined,
  ownerId: string,
): { readonly type: "gncCustomer" | "gncJob"; readonly guid: string } {
  const type = ownerType ?? "gncCustomer";
  if (type === "gncCustomer") {
    if (!document.customer(ownerId)) {
      throw new GncXmlError(`unknown customer_id "${ownerId}"`);
    }
  } else if (type === "gncJob") {
    if (!document.job(ownerId)) {
      throw new GncXmlError(`unknown job "${ownerId}"`);
    }
  } else {
    throw new GncXmlError('chargeback_owner_type must be "gncCustomer" or "gncJob".');
  }
  return { type, guid: ownerId };
}

export interface CreateBillArgs extends ChargebackFields {
  readonly vendor_id: string;
  readonly bill_number?: string;
  readonly date_opened: string;
  readonly notes?: string;
  readonly terms_id?: string | null;
  readonly billing_id?: string;
  readonly currency?: string;
  readonly owner_type?: "gncVendor" | "gncEmployee" | "gncJob";
  readonly credit_note?: boolean;
  readonly active?: boolean;
  readonly doc_link?: string | null;
}

function validateBillOwner(
  document: GncXmlDocument,
  ownerType: "gncVendor" | "gncEmployee" | "gncJob",
  ownerId: string,
): void {
  if (ownerType === "gncVendor") {
    if (!document.vendor(ownerId)) {
      throw new GncXmlError(`unknown vendor_id "${ownerId}"`);
    }
  } else if (ownerType === "gncEmployee") {
    if (!document.employee(ownerId)) {
      throw new GncXmlError(`unknown employee "${ownerId}"`);
    }
  } else {
    const job = document.job(ownerId);
    if (!job) throw new GncXmlError(`unknown job "${ownerId}"`);
    if (job.ownerType !== "gncVendor") {
      throw new GncXmlError("Job bills require a vendor-owned job.");
    }
  }
}

export function toolCreateBill(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: CreateBillArgs,
  preferences: BusinessPreferences = DEFAULT_BUSINESS_PREFERENCES,
): BillDetailView {
  const ownerType = args.owner_type ?? "gncVendor";
  if (
    ownerType !== "gncVendor" &&
    ownerType !== "gncEmployee" &&
    ownerType !== "gncJob"
  ) {
    throw new GncXmlError('owner_type must be "gncVendor", "gncEmployee" or "gncJob".');
  }
  validateBillOwner(document, ownerType, args.vendor_id);
  requireIsoDate("date_opened", args.date_opened);
  const defaults = billOwnerDefaults(document, ownerType, args.vendor_id, preferences);
  const currency = (args.currency ?? defaults.currency ?? defaultCurrency)
    .trim()
    .toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new GncXmlError("Enter a 3-letter ISO 4217 currency code.");
  }
  if (args.terms_id !== undefined && args.terms_id !== null && args.terms_id !== "") {
    if (!document.billTerm(args.terms_id)) {
      throw new GncXmlError("Choose a valid billing term.");
    }
  }
  const termsGuid =
    args.terms_id === undefined
      ? defaults.termsGuid
      : args.terms_id === ""
        ? null
        : args.terms_id;
  const billingId = args.billing_id ?? (defaults.billingId || undefined);
  let chargebackOwnerType: string | undefined;
  let chargebackOwnerGuid: string | undefined;
  if (args.chargeback_owner_id) {
    const owner = validateChargebackOwner(
      document,
      args.chargeback_owner_type,
      args.chargeback_owner_id,
    );
    chargebackOwnerType = owner.type;
    chargebackOwnerGuid = owner.guid;
  }
  const chargeAmount =
    args.charge_amount === undefined ||
    args.charge_amount === null ||
    args.charge_amount === ""
      ? undefined
      : parseAmount("charge_amount", args.charge_amount);
  const billNumber =
    args.bill_number?.trim() ||
    document.nextCounterFormatted(
      ownerType === "gncEmployee" ? "expenseVoucher" : "bill",
    );
  const bill = document.createBill(
    {
      vendorGuid: args.vendor_id,
      billNumber,
      dateOpened: args.date_opened,
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      ...(termsGuid !== null ? { termsGuid } : {}),
      ...(billingId !== undefined ? { billingId } : {}),
      ...(ownerType !== "gncVendor" ? { ownerType } : {}),
      ...(args.credit_note ? { creditNote: true } : {}),
      ...(args.active !== undefined ? { active: args.active } : {}),
      ...(args.doc_link !== undefined
        ? { docLink: normalizeDocLink(args.doc_link) }
        : {}),
      ...(chargebackOwnerGuid
        ? {
            chargebackOwnerType: chargebackOwnerType ?? "gncCustomer",
            chargebackOwnerGuid,
          }
        : {}),
      ...(chargeAmount ? { chargeAmount } : {}),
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
  readonly billable?: boolean;
  readonly bill_to_owner_type?: "gncCustomer" | "gncJob";
  readonly bill_to_owner_id?: string | null;
  readonly action?: string;
  readonly notes?: string;
  readonly payment_type?: "CASH" | "CARD" | null;
}

export function toolAddBillLine(
  document: GncXmlDocument,
  args: AddBillLineArgs,
  preferences: BusinessPreferences = DEFAULT_BUSINESS_PREFERENCES,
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
  const defaults = billOwnerDefaults(
    document,
    bill.ownerType === "gncEmployee"
      ? "gncEmployee"
      : bill.ownerType === "gncJob"
        ? "gncJob"
        : "gncVendor",
    bill.ownerGuid,
    preferences,
  );
  const discountType = validateBusinessDiscountType(args.discount_type ?? "PERCENT");
  const discountHow = validateBusinessDiscountHow(args.discount_how ?? "PRETAX");
  const discount =
    args.discount !== undefined
      ? parseDiscountValue(args.discount, discountType)
      : money(0n);
  const taxTableGuid =
    args.tax_table_id === undefined
      ? validateTaxTableId(document, defaults.taxTableGuid)
      : validateTaxTableId(document, args.tax_table_id);
  const taxable = args.taxable ?? taxTableGuid !== null;
  const taxIncluded = args.tax_included ?? defaults.taxIncluded;
  let billToOwnerType: string | undefined;
  let billToOwnerGuid: string | undefined;
  if (args.bill_to_owner_id) {
    const owner = validateChargebackOwner(
      document,
      args.bill_to_owner_type,
      args.bill_to_owner_id,
    );
    billToOwnerType = owner.type;
    billToOwnerGuid = owner.guid;
  } else if (args.billable && bill.chargebackOwnerGuid) {
    billToOwnerType = bill.chargebackOwnerType ?? "gncCustomer";
    billToOwnerGuid = bill.chargebackOwnerGuid;
  }
  const entry = document.addBillEntry(
    {
      billGuid: bill.guid,
      date: args.date,
      description,
      ...(args.action !== undefined ? { action: args.action } : {}),
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      quantity,
      unitPrice,
      expenseAccountGuid: account.guid,
      discount,
      discountType,
      discountHow,
      taxable,
      taxIncluded,
      taxTableGuid: taxTableGuid,
      billable: args.billable ?? false,
      ...(args.payment_type !== undefined
        ? { paymentType: validateBillPaymentType(args.payment_type) }
        : {}),
      ...(billToOwnerGuid
        ? { billToOwnerType: billToOwnerType ?? "gncCustomer", billToOwnerGuid }
        : {}),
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
    readonly accumulate_splits?: boolean;
  },
  defaultCurrency: string,
  options: { readonly accumulateSplits?: boolean } = {},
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
  if (!payable || payable.placeholder || payable.type !== "PAYABLE") {
    throw new GncXmlError("Choose a valid PAYABLE account.");
  }
  const billCurrency = bill.currency?.id ?? defaultCurrency;
  const payableCurrency = payable.commodity?.id ?? defaultCurrency;
  if (payableCurrency !== billCurrency) {
    throw new GncXmlError(
      `Payable account currency ${payableCurrency} does not match bill currency ${billCurrency}.`,
    );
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
    {
      creditNote: bill.isCreditNote,
      accumulate: args.accumulate_splits ?? options.accumulateSplits ?? true,
    },
  );
  const txGuid = newGuid();
  const label = bill.isCreditNote
    ? "Vendor Credit"
    : bill.ownerType === "gncEmployee"
      ? "Expense Voucher"
      : "Bill";
  document.postTransaction(
    {
      currency: {
        space: "CURRENCY",
        id: bill.currency?.id ?? defaultCurrency,
      },
      datePosted: gncTimestamp(args.posted_date),
      dateEntered: gncTimestamp(args.posted_date),
      description: `${label} ${bill.billNumber}`,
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

/** Reverses a posted bill/voucher's posting transaction/lot and returns it to draft. */
export function toolUnpostBill(
  document: GncXmlDocument,
  args: { readonly bill_id: string },
): BillDetailView & { unposted: true } {
  const bill = document.unpostBill(args.bill_id);
  return { ...billDetailView(document, bill), unposted: true };
}

export interface UpdateBillArgs extends ChargebackFields {
  readonly bill_id: string;
  readonly bill_number?: string;
  readonly vendor_id?: string;
  readonly date_opened?: string;
  readonly notes?: string;
  readonly terms_id?: string | null;
  readonly billing_id?: string;
  readonly currency?: string;
  readonly owner_type?: "gncVendor" | "gncEmployee" | "gncJob";
  readonly credit_note?: boolean;
  readonly active?: boolean;
  readonly doc_link?: string | null;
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
    args.billing_id !== undefined ||
    args.currency !== undefined ||
    args.owner_type !== undefined ||
    args.credit_note !== undefined ||
    args.active !== undefined ||
    args.doc_link !== undefined ||
    args.chargeback_owner_type !== undefined ||
    args.chargeback_owner_id !== undefined ||
    args.charge_amount !== undefined;
  if (!hasField) throw new GncXmlError("Provide at least one field to update.");
  const patch: {
    billNumber?: string;
    vendorGuid?: string;
    dateOpened?: string;
    notes?: string;
    termsGuid?: string | null;
    billingId?: string;
    ownerType?: "gncVendor" | "gncEmployee" | "gncJob";
    creditNote?: boolean;
    active?: boolean;
    docLink?: string | null;
    currency?: { space: string; id: string };
    chargebackOwnerType?: string | null;
    chargebackOwnerGuid?: string | null;
    chargeAmount?: Money | null;
  } = {};
  if (args.owner_type !== undefined) {
    if (
      args.owner_type !== "gncVendor" &&
      args.owner_type !== "gncEmployee" &&
      args.owner_type !== "gncJob"
    ) {
      throw new GncXmlError(
        'owner_type must be "gncVendor", "gncEmployee" or "gncJob".',
      );
    }
    patch.ownerType = args.owner_type;
  }
  const effectiveOwnerType =
    patch.ownerType ??
    (bill.ownerType === "gncEmployee"
      ? "gncEmployee"
      : bill.ownerType === "gncJob"
        ? "gncJob"
        : "gncVendor");
  if (args.vendor_id !== undefined) {
    validateBillOwner(document, effectiveOwnerType, args.vendor_id);
  } else if (args.owner_type !== undefined) {
    validateBillOwner(document, effectiveOwnerType, bill.ownerGuid);
  }
  if (args.credit_note !== undefined) patch.creditNote = args.credit_note;
  if (args.active !== undefined) patch.active = args.active;
  if (args.doc_link !== undefined) patch.docLink = normalizeDocLink(args.doc_link);
  if (args.bill_number !== undefined) {
    const billNumber = args.bill_number.trim();
    if (!billNumber) throw new GncXmlError("Enter a bill number.");
    patch.billNumber = billNumber;
  }
  if (args.vendor_id !== undefined) {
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
  if (args.currency !== undefined) {
    const currency = args.currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new GncXmlError("Enter a 3-letter ISO 4217 currency code.");
    }
    patch.currency = { space: "CURRENCY", id: currency };
  }
  if (args.chargeback_owner_id !== undefined) {
    if (args.chargeback_owner_id === null || args.chargeback_owner_id === "") {
      patch.chargebackOwnerType = null;
      patch.chargebackOwnerGuid = null;
    } else {
      const owner = validateChargebackOwner(
        document,
        args.chargeback_owner_type,
        args.chargeback_owner_id,
      );
      patch.chargebackOwnerType = owner.type;
      patch.chargebackOwnerGuid = owner.guid;
    }
  } else if (args.chargeback_owner_type !== undefined) {
    if (!args.chargeback_owner_type) {
      patch.chargebackOwnerType = null;
    } else if (
      args.chargeback_owner_type !== "gncCustomer" &&
      args.chargeback_owner_type !== "gncJob"
    ) {
      throw new GncXmlError('chargeback_owner_type must be "gncCustomer" or "gncJob".');
    } else {
      patch.chargebackOwnerType = args.chargeback_owner_type;
    }
  }
  if (args.charge_amount !== undefined) {
    patch.chargeAmount =
      args.charge_amount === null || args.charge_amount === ""
        ? null
        : parseAmount("charge_amount", args.charge_amount);
  }
  return billDetailView(document, document.updateBill(args.bill_id, patch));
}

export interface UpdateBillLineArgs extends BusinessLinePricingArgs {
  readonly bill_id: string;
  readonly line_id: string;
  readonly date?: string;
  readonly description?: string;
  readonly action?: string;
  readonly notes?: string;
  readonly quantity?: string;
  readonly unit_price?: string;
  readonly expense_account_id?: string;
  readonly billable?: boolean;
  readonly bill_to_owner_type?: "gncCustomer" | "gncJob" | null;
  readonly bill_to_owner_id?: string | null;
  readonly payment_type?: "CASH" | "CARD" | null;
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
    args.action !== undefined ||
    args.notes !== undefined ||
    args.quantity !== undefined ||
    args.unit_price !== undefined ||
    args.expense_account_id !== undefined ||
    args.discount !== undefined ||
    args.discount_type !== undefined ||
    args.discount_how !== undefined ||
    args.taxable !== undefined ||
    args.tax_included !== undefined ||
    args.tax_table_id !== undefined ||
    args.billable !== undefined ||
    args.bill_to_owner_type !== undefined ||
    args.bill_to_owner_id !== undefined ||
    args.payment_type !== undefined;
  if (!hasField) throw new GncXmlError("Provide at least one field to update.");
  const patch: {
    date?: string;
    description?: string;
    action?: string;
    notes?: string;
    quantity?: Money;
    unitPrice?: Money;
    expenseAccountGuid?: string;
    discount?: Money;
    discountType?: BusinessEntryDiscountType;
    discountHow?: BusinessEntryDiscountHow;
    taxable?: boolean;
    taxIncluded?: boolean;
    taxTableGuid?: string | null;
    billable?: boolean;
    billToOwnerType?: string | null;
    billToOwnerGuid?: string | null;
    paymentType?: "CASH" | "CARD" | null;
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
  if (args.action !== undefined) patch.action = args.action;
  if (args.notes !== undefined) patch.notes = args.notes;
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
  if (args.billable !== undefined) patch.billable = args.billable;
  if (args.bill_to_owner_id !== undefined) {
    if (args.bill_to_owner_id === null || args.bill_to_owner_id === "") {
      patch.billToOwnerType = null;
      patch.billToOwnerGuid = null;
    } else {
      const owner = validateChargebackOwner(
        document,
        args.bill_to_owner_type ?? undefined,
        args.bill_to_owner_id,
      );
      patch.billToOwnerType = owner.type;
      patch.billToOwnerGuid = owner.guid;
    }
  } else if (args.bill_to_owner_type !== undefined) {
    if (args.bill_to_owner_type === null) {
      patch.billToOwnerType = null;
      patch.billToOwnerGuid = null;
    } else {
      patch.billToOwnerType = args.bill_to_owner_type;
    }
  }
  if (args.payment_type !== undefined) {
    patch.paymentType = validateBillPaymentType(args.payment_type);
  }
  return billLineView(document, document.updateBillEntry(args.line_id, patch));
}

function validateBillPaymentType(
  value: "CASH" | "CARD" | null | undefined,
): "CASH" | "CARD" | null {
  if (value === undefined || value === null) return null;
  if (value !== "CASH" && value !== "CARD") {
    throw new GncXmlError('payment_type must be "CASH", "CARD" or null.');
  }
  return value;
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
    readonly allow_overpayment?: boolean;
  },
): {
  invoice_id: string;
  transaction_id: string;
  amount: string;
  outstanding: string;
  date: string;
  overpayment?: string;
  overpayment_lot_id?: string;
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
  const exceeds = amount.num * outstanding.denom > outstanding.num * amount.denom;
  if (amount.num <= 0n || (exceeds && !args.allow_overpayment)) {
    throw new GncXmlError(
      "Payment must be greater than zero and no more than the outstanding balance.",
    );
  }
  const applied = exceeds ? (outstanding.num > 0n ? outstanding : money(0n)) : amount;
  const excess = subtractMoney(amount, applied);
  const currency = invoice.currency?.id ?? defaultCurrency;
  const transactionId = newGuid();
  let overpaymentLotId: string | undefined;
  const splits: Array<{ accountGuid: string; value: Money; lotGuid?: string }> = [
    { accountGuid: account.guid, value: amount },
  ];
  if (applied.num > 0n) {
    splits.push({
      accountGuid: invoice.receivableAccountGuid,
      value: negateMoney(applied),
      lotGuid: invoice.postLotGuid,
    });
  }
  if (excess.num > 0n) {
    overpaymentLotId = newGuid();
    document.createLot(invoice.receivableAccountGuid, overpaymentLotId, {
      title: `Customer prepayment: ${invoice.invoiceNumber}`,
      notes: "Overpayment held as customer credit",
    });
    splits.push({
      accountGuid: invoice.receivableAccountGuid,
      value: negateMoney(excess),
      lotGuid: overpaymentLotId,
    });
  }
  document.postTransaction(
    {
      currency: { space: "CURRENCY", id: currency },
      datePosted: gncTimestamp(args.date),
      dateEntered: gncTimestamp(args.date),
      description: args.description ?? `Payment for Invoice ${invoice.invoiceNumber}`,
      splits,
    },
    { transaction: transactionId, splits: splits.map(() => newGuid()) },
  );
  return {
    invoice_id: invoice.guid,
    transaction_id: transactionId,
    amount: formatMoney(amount, FRACTION),
    outstanding: formatMoney(
      excess.num > 0n ? money(0n) : subtractMoney(outstanding, applied),
      FRACTION,
    ),
    date: args.date,
    ...(excess.num > 0n && overpaymentLotId
      ? {
          overpayment: formatMoney(excess, FRACTION),
          overpayment_lot_id: overpaymentLotId,
        }
      : {}),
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
    readonly allow_overpayment?: boolean;
  },
): {
  bill_id: string;
  transaction_id: string;
  amount: string;
  outstanding: string;
  date: string;
  overpayment?: string;
  overpayment_lot_id?: string;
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
  const exceeds = amount.num * outstanding.denom > outstanding.num * amount.denom;
  if (amount.num <= 0n || (exceeds && !args.allow_overpayment)) {
    throw new GncXmlError(
      "Payment must be greater than zero and no more than the outstanding balance.",
    );
  }
  const applied = exceeds ? (outstanding.num > 0n ? outstanding : money(0n)) : amount;
  const excess = subtractMoney(amount, applied);
  const currency = bill.currency?.id ?? defaultCurrency;
  const transactionId = newGuid();
  let overpaymentLotId: string | undefined;
  const splits: Array<{ accountGuid: string; value: Money; lotGuid?: string }> = [];
  if (applied.num > 0n) {
    splits.push({
      accountGuid: bill.payableAccountGuid,
      value: applied,
      lotGuid: bill.postLotGuid,
    });
  }
  if (excess.num > 0n) {
    overpaymentLotId = newGuid();
    document.createLot(bill.payableAccountGuid, overpaymentLotId, {
      title: `Vendor prepayment: ${bill.billNumber}`,
      notes: "Overpayment held as vendor credit",
    });
    splits.push({
      accountGuid: bill.payableAccountGuid,
      value: excess,
      lotGuid: overpaymentLotId,
    });
  }
  splits.push({ accountGuid: account.guid, value: negateMoney(amount) });
  document.postTransaction(
    {
      currency: { space: "CURRENCY", id: currency },
      datePosted: gncTimestamp(args.date),
      dateEntered: gncTimestamp(args.date),
      description: args.description ?? `Payment for Bill ${bill.billNumber}`,
      splits,
    },
    { transaction: transactionId, splits: splits.map(() => newGuid()) },
  );
  return {
    bill_id: bill.guid,
    transaction_id: transactionId,
    amount: formatMoney(amount, FRACTION),
    outstanding: formatMoney(
      excess.num > 0n ? money(0n) : subtractMoney(outstanding, applied),
      FRACTION,
    ),
    date: args.date,
    ...(excess.num > 0n && overpaymentLotId
      ? {
          overpayment: formatMoney(excess, FRACTION),
          overpayment_lot_id: overpaymentLotId,
        }
      : {}),
  };
}

export interface RecordPrepaymentArgs {
  readonly kind: "customer" | "vendor";
  readonly party_id: string;
  readonly account_id: string;
  readonly control_account_id: string;
  readonly amount: string;
  readonly date: string;
  readonly description?: string;
}

/** Records a customer or vendor prepayment as cash/bank plus a real control-account lot. */
export function toolRecordPrepayment(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: RecordPrepaymentArgs,
): {
  transaction_id: string;
  lot_id: string;
  kind: "customer" | "vendor";
  party_id: string;
  account_id: string;
  control_account_id: string;
  amount: string;
  date: string;
} {
  if (args.kind !== "customer" && args.kind !== "vendor") {
    throw new GncXmlError('kind must be "customer" or "vendor".');
  }
  const party =
    args.kind === "customer"
      ? document.customer(args.party_id)
      : document.vendor(args.party_id);
  if (!party) {
    throw new GncXmlError(`unknown ${args.kind}_id "${args.party_id}"`);
  }
  const account = document.account(args.account_id);
  if (!account || account.placeholder) {
    throw new GncXmlError("Choose a valid cash/bank account.");
  }
  const control = document.account(args.control_account_id);
  if (
    !control ||
    control.placeholder ||
    (args.kind === "customer"
      ? control.type !== "RECEIVABLE"
      : control.type !== "PAYABLE")
  ) {
    throw new GncXmlError(
      args.kind === "customer"
        ? "Choose a RECEIVABLE control account."
        : "Choose a PAYABLE control account.",
    );
  }
  requireIsoDate("date", args.date);
  const amount = parseAmount("amount", args.amount);
  if (amount.num <= 0n) throw new GncXmlError("Amount must be greater than zero.");
  const lotId = newGuid();
  document.createLot(control.guid, lotId, {
    title: `${args.kind === "customer" ? "Customer" : "Vendor"} prepayment: ${party.name}`,
    notes: "Prepayment held as credit",
  });
  const currency = party.currency?.id ?? defaultCurrency;
  const transactionId = newGuid();
  const splits =
    args.kind === "customer"
      ? [
          { accountGuid: account.guid, value: amount },
          { accountGuid: control.guid, value: negateMoney(amount), lotGuid: lotId },
        ]
      : [
          { accountGuid: control.guid, value: amount, lotGuid: lotId },
          { accountGuid: account.guid, value: negateMoney(amount) },
        ];
  document.postTransaction(
    {
      currency: { space: "CURRENCY", id: currency },
      datePosted: gncTimestamp(args.date),
      dateEntered: gncTimestamp(args.date),
      description:
        args.description ??
        `${args.kind === "customer" ? "Customer" : "Vendor"} prepayment: ${party.name}`,
      splits,
    },
    { transaction: transactionId, splits: splits.map(() => newGuid()) },
  );
  return {
    transaction_id: transactionId,
    lot_id: lotId,
    kind: args.kind,
    party_id: args.party_id,
    account_id: account.guid,
    control_account_id: control.guid,
    amount: formatMoney(amount, FRACTION),
    date: args.date,
  };
}

export interface ApplyCreditArgs {
  readonly target_kind: "invoice" | "bill";
  readonly target_id: string;
  readonly credit_note_id?: string;
  readonly credit_lot_id?: string;
  readonly amount?: string;
  readonly date: string;
  readonly description?: string;
}

/** Applies a posted credit note or prepayment/overpayment lot balance to an invoice or bill. */
export function toolApplyCredit(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: ApplyCreditArgs,
): {
  transaction_id: string;
  target_kind: "invoice" | "bill";
  target_id: string;
  credit_lot_id: string;
  applied: string;
  remaining_credit: string;
  remaining_outstanding: string;
  date: string;
} {
  if (args.target_kind !== "invoice" && args.target_kind !== "bill") {
    throw new GncXmlError('target_kind must be "invoice" or "bill".');
  }
  if ((args.credit_note_id === undefined) === (args.credit_lot_id === undefined)) {
    throw new GncXmlError("Provide exactly one of credit_note_id or credit_lot_id.");
  }
  requireIsoDate("date", args.date);
  const target =
    args.target_kind === "invoice"
      ? document.invoice(args.target_id)
      : document.bill(args.target_id);
  if (!target) {
    throw new GncXmlError(`unknown ${args.target_kind}_id "${args.target_id}"`);
  }
  if (target.isCreditNote) {
    throw new GncXmlError(
      "The target document must be an invoice or bill, not a credit note.",
    );
  }
  const targetAccountGuid =
    args.target_kind === "invoice"
      ? (target as { receivableAccountGuid: string | null }).receivableAccountGuid
      : (target as { payableAccountGuid: string | null }).payableAccountGuid;
  const targetLotGuid = target.postLotGuid;
  if (!target.datePosted || !targetLotGuid || !targetAccountGuid) {
    throw new GncXmlError("Post the target document before applying credit.");
  }
  let creditLotGuid: string;
  let creditAccountGuid: string;
  if (args.credit_note_id !== undefined) {
    const creditNote =
      document.invoice(args.credit_note_id) ?? document.bill(args.credit_note_id);
    if (!creditNote?.isCreditNote) {
      throw new GncXmlError(`unknown credit note "${args.credit_note_id}"`);
    }
    if (!creditNote.datePosted || !creditNote.postLotGuid) {
      throw new GncXmlError("Post the credit note before applying it.");
    }
    creditLotGuid = creditNote.postLotGuid;
    creditAccountGuid =
      "receivableAccountGuid" in creditNote && creditNote.receivableAccountGuid
        ? creditNote.receivableAccountGuid
        : ((creditNote as { payableAccountGuid: string | null }).payableAccountGuid ??
          "");
  } else {
    const lot = document.lot(args.credit_lot_id as string);
    if (!lot) throw new GncXmlError(`unknown credit_lot_id "${args.credit_lot_id}"`);
    creditLotGuid = lot.guid;
    creditAccountGuid = lot.accountGuid;
  }
  if (!creditAccountGuid || creditAccountGuid !== targetAccountGuid) {
    throw new GncXmlError(
      "The credit and target document must use the same control account.",
    );
  }
  const targetBalance = document.lotBalance(targetAccountGuid, targetLotGuid);
  const creditBalance = document.lotBalance(creditAccountGuid, creditLotGuid);
  if (targetBalance.num === 0n) {
    throw new GncXmlError("The target document has no outstanding balance.");
  }
  if (creditBalance.num === 0n) {
    throw new GncXmlError("That credit has no remaining balance.");
  }
  const availableCredit =
    creditBalance.num < 0n ? negateMoney(creditBalance) : creditBalance;
  const targetOutstanding =
    targetBalance.num < 0n ? negateMoney(targetBalance) : targetBalance;
  const maxApplicable =
    availableCredit.num * targetOutstanding.denom <=
    targetOutstanding.num * availableCredit.denom
      ? availableCredit
      : targetOutstanding;
  const requested =
    args.amount === undefined ? maxApplicable : parseAmount("amount", args.amount);
  if (
    requested.num <= 0n ||
    requested.num * maxApplicable.denom > maxApplicable.num * requested.denom
  ) {
    throw new GncXmlError(
      `Amount must be greater than zero and no more than ${formatMoney(maxApplicable, FRACTION)}.`,
    );
  }
  const targetChange = targetBalance.num > 0n ? negateMoney(requested) : requested;
  const creditChange = creditBalance.num > 0n ? negateMoney(requested) : requested;
  const currency = target.currency?.id ?? defaultCurrency;
  const transactionId = newGuid();
  document.postTransaction(
    {
      currency: { space: "CURRENCY", id: currency },
      datePosted: gncTimestamp(args.date),
      dateEntered: gncTimestamp(args.date),
      description:
        args.description ?? `Apply credit to ${args.target_kind} ${args.target_id}`,
      splits: [
        { accountGuid: targetAccountGuid, value: targetChange, lotGuid: targetLotGuid },
        { accountGuid: creditAccountGuid, value: creditChange, lotGuid: creditLotGuid },
      ],
    },
    { transaction: transactionId, splits: [newGuid(), newGuid()] },
  );
  return {
    transaction_id: transactionId,
    target_kind: args.target_kind,
    target_id: args.target_id,
    credit_lot_id: creditLotGuid,
    applied: formatMoney(requested, FRACTION),
    remaining_credit: formatMoney(addMoney(creditBalance, creditChange), FRACTION),
    remaining_outstanding: formatMoney(addMoney(targetBalance, targetChange), FRACTION),
    date: args.date,
  };
}

export interface RefundPrepaymentArgs {
  readonly lot_id: string;
  readonly account_id: string;
  readonly amount?: string;
  readonly date: string;
  readonly description?: string;
}

/** Refunds remaining prepayment/overpayment credit back through a cash/bank account. */
export function toolRefundPrepayment(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: RefundPrepaymentArgs,
): {
  transaction_id: string;
  lot_id: string;
  amount: string;
  remaining_credit: string;
  date: string;
} {
  requireIsoDate("date", args.date);
  const lot = document.lot(args.lot_id);
  if (!lot) throw new GncXmlError(`unknown lot_id "${args.lot_id}"`);
  const control = document.account(lot.accountGuid);
  if (!control || (control.type !== "RECEIVABLE" && control.type !== "PAYABLE")) {
    throw new GncXmlError(
      "Only customer or vendor prepayment/credit lots can be refunded.",
    );
  }
  const account = document.account(args.account_id);
  if (!account || account.placeholder) {
    throw new GncXmlError("Choose a valid cash/bank account.");
  }
  const controlCurrency =
    control.commodity?.space === "CURRENCY" ? control.commodity.id : null;
  const bankCurrency =
    account.commodity?.space === "CURRENCY" ? account.commodity.id : null;
  if (controlCurrency && bankCurrency && controlCurrency !== bankCurrency) {
    throw new GncXmlError(
      `Refund account currency ${bankCurrency} does not match the lot account currency ${controlCurrency}.`,
    );
  }
  const currency = controlCurrency ?? defaultCurrency;
  const current = document.lotBalance(lot.accountGuid, lot.guid);
  if (current.num === 0n) throw new GncXmlError("That lot has no remaining balance.");
  const available = current.num < 0n ? negateMoney(current) : current;
  const amount =
    args.amount === undefined ? available : parseAmount("amount", args.amount);
  if (amount.num <= 0n || amount.num * available.denom > available.num * amount.denom) {
    throw new GncXmlError(
      `Amount must be greater than zero and no more than ${formatMoney(available, FRACTION)}.`,
    );
  }
  // Negative lot (customer credit / A/R credit): debit A/R, credit cash.
  // Positive lot (vendor prepayment / A/P debit): credit A/P, debit cash.
  const controlChange = current.num < 0n ? amount : negateMoney(amount);
  const bankChange = negateMoney(controlChange);
  const transactionId = newGuid();
  document.postTransaction(
    {
      currency: { space: "CURRENCY", id: currency },
      datePosted: gncTimestamp(args.date),
      dateEntered: gncTimestamp(args.date),
      description: args.description ?? `Refund prepayment: ${lot.title || lot.guid}`,
      splits: [
        {
          accountGuid: lot.accountGuid,
          value: controlChange,
          lotGuid: lot.guid,
        },
        { accountGuid: account.guid, value: bankChange },
      ],
    },
    { transaction: transactionId, splits: [newGuid(), newGuid()] },
  );
  return {
    transaction_id: transactionId,
    lot_id: lot.guid,
    amount: formatMoney(amount, FRACTION),
    remaining_credit: formatMoney(addMoney(current, controlChange), FRACTION),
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
      "This tax table is used by a customer, vendor, book default, invoice line or bill line and cannot be deleted.",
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
    readonly address_line3?: string | undefined;
    readonly address_line4?: string | undefined;
    readonly phone?: string | undefined;
    readonly fax?: string | undefined;
    readonly email?: string | undefined;
    readonly language?: string | undefined;
    readonly acl?: string | undefined;
    readonly active?: boolean | undefined;
    readonly workday?: string | undefined;
    readonly rate?: string | undefined;
    readonly currency?: string | undefined;
    readonly terms_id?: string | null | undefined;
    readonly ccard_account_id?: string | undefined;
  },
): { employee_id: string; username: string } {
  if (!args.username.trim()) throw new GncXmlError("Enter an employee username.");
  if (args.ccard_account_id) {
    validateEmployeeCcardAccount(document, args.ccard_account_id);
  }
  const termsGuid =
    args.terms_id === undefined ? null : validateOptionalTerms(document, args.terms_id);
  const workday = parseOptionalDecimal("workday", args.workday);
  const rate = parseOptionalDecimal("rate", args.rate);
  const employeeId =
    args.employee_number?.trim() || document.nextCounterFormatted("employee");
  const employee = document.createEmployee(
    {
      username: args.username,
      employeeId,
      ...(args.address_name !== undefined ? { addressName: args.address_name } : {}),
      ...(args.address_line1 !== undefined ? { addressLine1: args.address_line1 } : {}),
      ...(args.address_line2 !== undefined ? { addressLine2: args.address_line2 } : {}),
      ...(args.address_line3 !== undefined ? { addressLine3: args.address_line3 } : {}),
      ...(args.address_line4 !== undefined ? { addressLine4: args.address_line4 } : {}),
      ...(args.phone !== undefined ? { phone: args.phone } : {}),
      ...(args.fax !== undefined ? { fax: args.fax } : {}),
      ...(args.email !== undefined ? { email: args.email } : {}),
      ...(args.language !== undefined ? { language: args.language } : {}),
      ...(args.acl !== undefined ? { acl: args.acl } : {}),
      ...(args.active !== undefined ? { active: args.active } : {}),
      ...(workday !== undefined ? { workday } : {}),
      ...(rate !== undefined ? { rate } : {}),
      currency: { space: "CURRENCY", id: args.currency ?? defaultCurrency },
      termsGuid,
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
    readonly address_line3?: string | undefined;
    readonly address_line4?: string | undefined;
    readonly phone?: string | undefined;
    readonly fax?: string | undefined;
    readonly email?: string | undefined;
    readonly language?: string | undefined;
    readonly acl?: string | undefined;
    readonly active?: boolean | undefined;
    readonly workday?: string | undefined;
    readonly rate?: string | undefined;
    readonly currency?: string | undefined;
    readonly terms_id?: string | null | undefined;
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
    addressLine3?: string;
    addressLine4?: string;
    phone?: string;
    fax?: string;
    email?: string;
    language?: string;
    acl?: string;
    active?: boolean;
    workday?: Money;
    rate?: Money;
    currency?: { readonly space: string; readonly id: string };
    termsGuid?: string | null;
    ccardGuid?: string | null;
  } = {};
  if (args.username !== undefined) {
    const username = args.username.trim();
    if (!username) throw new GncXmlError("Enter a username.");
    patch.username = username;
  }
  if (args.employee_number !== undefined) patch.employeeId = args.employee_number;
  if (args.address_name !== undefined) patch.addressName = args.address_name;
  if (args.address_line1 !== undefined) patch.addressLine1 = args.address_line1;
  if (args.address_line2 !== undefined) patch.addressLine2 = args.address_line2;
  if (args.address_line3 !== undefined) patch.addressLine3 = args.address_line3;
  if (args.address_line4 !== undefined) patch.addressLine4 = args.address_line4;
  if (args.phone !== undefined) patch.phone = args.phone;
  if (args.fax !== undefined) patch.fax = args.fax;
  if (args.email !== undefined) patch.email = args.email;
  if (args.language !== undefined) patch.language = args.language;
  if (args.acl !== undefined) patch.acl = args.acl;
  if (args.active !== undefined) patch.active = args.active;
  if (workday !== undefined) patch.workday = workday;
  if (rate !== undefined) patch.rate = rate;
  if (args.currency !== undefined) {
    const currency = normalizeCurrencyCode(args.currency);
    patch.currency = { space: "CURRENCY", id: currency };
  }
  if (args.terms_id !== undefined) {
    patch.termsGuid = validateOptionalTerms(document, args.terms_id);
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

function parseJobRate(raw: string | undefined): Money | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  let rate: Money;
  try {
    rate = parseDecimal(raw.trim());
  } catch {
    throw new GncXmlError("Enter a valid decimal job rate.");
  }
  if (rate.num < 0n) throw new GncXmlError("Job rate cannot be negative.");
  return rate;
}

export function toolCreateJob(
  document: GncXmlDocument,
  args: {
    readonly job_number?: string;
    readonly name: string;
    readonly reference?: string | undefined;
    readonly owner_id?: string | undefined;
    readonly owner_type?: "gncCustomer" | "gncVendor" | undefined;
    readonly active?: boolean | undefined;
    readonly rate?: string | undefined;
  },
): { job_id: string; name: string; rate: string } {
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
  const jobNumber = args.job_number?.trim();
  const rate = parseJobRate(args.rate);
  const job = document.createJob(
    {
      jobNumber: jobNumber || document.nextCounterFormatted("job"),
      name: args.name,
      ...(args.reference !== undefined ? { reference: args.reference } : {}),
      ...(args.owner_id ? { ownerGuid: args.owner_id } : {}),
      ...(args.owner_type ? { ownerType: args.owner_type } : {}),
      ...(args.active !== undefined ? { active: args.active } : {}),
      ...(rate !== undefined ? { rate } : {}),
    },
    newGuid(),
  );
  return { job_id: job.guid, name: job.name, rate: formatMoney(job.rate, FRACTION) };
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
    readonly rate?: string | undefined;
  },
): { job_id: string; name: string; rate: string } {
  if (!document.job(args.job_id))
    throw new GncXmlError(`unknown job_id "${args.job_id}"`);
  const patch: {
    jobNumber?: string;
    name?: string;
    reference?: string;
    ownerGuid?: string;
    ownerType?: string;
    active?: boolean;
    rate?: Money;
  } = {};
  if (args.job_number !== undefined) patch.jobNumber = args.job_number;
  if (args.name !== undefined) {
    const name = args.name.trim();
    if (!name) throw new GncXmlError("Enter a job name.");
    patch.name = name;
  }
  if (args.reference !== undefined) patch.reference = args.reference;
  if (args.owner_id !== undefined) {
    const owner = document.job(args.job_id);
    const type =
      args.owner_type ??
      (owner?.ownerType === "gncVendor" ? "gncVendor" : "gncCustomer");
    if (
      type === "gncVendor"
        ? !document.vendor(args.owner_id)
        : !document.customer(args.owner_id)
    ) {
      throw new GncXmlError(`unknown job owner "${args.owner_id}"`);
    }
    patch.ownerGuid = args.owner_id;
  }
  if (args.owner_type !== undefined) {
    if (args.owner_type !== "gncCustomer" && args.owner_type !== "gncVendor") {
      throw new GncXmlError('owner_type must be "gncCustomer" or "gncVendor".');
    }
    patch.ownerType = args.owner_type;
  }
  if (args.active !== undefined) patch.active = args.active;
  const rate = parseJobRate(args.rate);
  if (rate !== undefined) patch.rate = rate;
  if (Object.keys(patch).length === 0) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  const job = document.updateJob(args.job_id, patch);
  return { job_id: job.guid, name: job.name, rate: formatMoney(job.rate, FRACTION) };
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

export interface StockSplitArgs {
  readonly account_id: string;
  readonly date: string;
  readonly ratio: string;
  readonly description?: string;
}

/**
 * Records a GnuCash-style stock split: zero-value `stock-split` splits
 * increasing (ratio > 1) or decreasing (0 < ratio < 1, reverse split) the
 * share quantity of each open lot in a Stock/Mutual Fund account, leaving
 * total cost basis and account value unchanged.
 */
export function toolStockSplit(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: StockSplitArgs,
): {
  transaction_id: string;
  account_id: string;
  ratio: string;
  shares_before: string;
  shares_after: string;
  splits_created: number;
  date: string;
} {
  const account = document.account(args.account_id);
  if (!account || account.placeholder) {
    throw new GncXmlError("Choose a valid stock or mutual fund account.");
  }
  if (account.type !== "STOCK" && account.type !== "MUTUAL") {
    throw new GncXmlError("Stock splits only apply to STOCK or MUTUAL accounts.");
  }
  requireIsoDate("date", args.date);
  let ratio: Money;
  try {
    ratio = parseDecimal(args.ratio);
  } catch {
    throw new GncXmlError("ratio must be a positive decimal, e.g. 2 or 0.5.");
  }
  if (ratio.num <= 0n) throw new GncXmlError("ratio must be positive.");
  if (ratio.num === ratio.denom) {
    throw new GncXmlError("ratio must not be 1 (no split).");
  }
  const byLot = new Map<string, Money>();
  let total = money(0n);
  for (const transaction of document.transactions()) {
    if (transaction.voided) continue;
    for (const split of transaction.splits) {
      if (split.accountGuid !== account.guid) continue;
      total = addMoney(total, split.quantity);
      const key = split.lotGuid ?? "";
      byLot.set(key, addMoney(byLot.get(key) ?? money(0n), split.quantity));
    }
  }
  if (total.num === 0n) {
    throw new GncXmlError("This account has no shares to split.");
  }
  const factorMinusOne = subtractMoney(ratio, money(1n));
  const splitPlans: Array<{ lotGuid: string | null; addQuantity: Money }> = [];
  for (const [lotGuid, quantity] of byLot) {
    const addQuantity = multiplyMoney(quantity, factorMinusOne);
    if (addQuantity.num === 0n) continue;
    splitPlans.push({ lotGuid: lotGuid === "" ? null : lotGuid, addQuantity });
  }
  if (splitPlans.length === 0) {
    throw new GncXmlError("The split would not change any share quantities.");
  }
  const transactionId = newGuid();
  document.postTransaction(
    {
      currency: { space: "CURRENCY", id: defaultCurrency },
      datePosted: gncTimestamp(args.date),
      dateEntered: gncTimestamp(args.date),
      description:
        args.description ??
        `Stock split ${formatDecimal(ratio, 6).replace(/0+$/, "").replace(/\.$/, "")}:1`,
      splits: splitPlans.map((plan) => ({
        accountGuid: account.guid,
        value: money(0n),
        quantity: plan.addQuantity,
        action: "Split",
        ...(plan.lotGuid ? { lotGuid: plan.lotGuid } : {}),
        splitType: "stock-split" as const,
      })),
    },
    {
      transaction: transactionId,
      splits: splitPlans.map(() => newGuid()),
    },
    { allowSingleZeroValueSplit: true },
  );
  const sharesAfter = addMoney(total, multiplyMoney(total, factorMinusOne));
  return {
    transaction_id: transactionId,
    account_id: account.guid,
    ratio: formatDecimal(ratio, 6).replace(/0+$/, "").replace(/\.$/, ""),
    shares_before: formatDecimal(total, 6).replace(/0+$/, "").replace(/\.$/, ""),
    shares_after: formatDecimal(sharesAfter, 6).replace(/0+$/, "").replace(/\.$/, ""),
    splits_created: splitPlans.length,
    date: args.date,
  };
}

export interface StockAssistantArgs {
  readonly account_id: string;
  readonly type:
    | "buy"
    | "sell"
    | "dividend"
    | "return-of-capital"
    | "notional-distribution"
    | "stock-split"
    | "reverse-split";
  readonly date: string;
  readonly description?: string;
  readonly shares?: string;
  readonly price?: string;
  readonly amount?: string;
  readonly cash_account_id?: string;
  readonly fee_account_id?: string;
  readonly fee_amount?: string;
  readonly capitalize_fees?: boolean;
  readonly income_account_id?: string;
  readonly capital_gain_account_id?: string;
  readonly capital_gain?: string;
  readonly memo?: string;
  readonly ratio?: string;
}

/**
 * GnuCash's Stock Transaction Assistant for STOCK/MUTUAL accounts: Buy,
 * Sell, Dividend, Return of Capital, Notional Distribution, Stock Split and
 * Reverse Split, with optional capitalized or expensed commissions/fees and
 * an optional separate capital gain/loss transaction on a sale.
 */
export function toolStockTransactionAssistant(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: StockAssistantArgs,
): {
  readonly account_id: string;
  readonly type: StockAssistantArgs["type"];
  readonly date: string;
  readonly transaction_ids: readonly string[];
  readonly splits_created: number;
  readonly shares: string | null;
  readonly amount: string;
  readonly fee: string;
  readonly capital_gain_transaction_id: string | null;
} {
  const account = document.account(args.account_id);
  if (!account || account.placeholder) {
    throw new GncXmlError("Choose a valid stock or mutual fund account.");
  }
  if (account.type !== "STOCK" && account.type !== "MUTUAL") {
    throw new GncXmlError(
      "The Stock Transaction Assistant only applies to STOCK or MUTUAL accounts.",
    );
  }
  requireIsoDate("date", args.date);
  const memo = args.memo?.trim() ?? "";
  const description = args.description?.trim() ?? "";
  if (args.type === "stock-split" || args.type === "reverse-split") {
    if (!args.ratio?.trim()) {
      throw new GncXmlError("ratio is required for a stock split.");
    }
    let ratio = parseDecimal(args.ratio);
    if (args.type === "reverse-split" && ratio.num > ratio.denom) {
      // GnuCash's Reverse Split option takes "new shares per old share" too,
      // but accept a conventional "2-for-1 reverse" ratio by inverting it.
      ratio = { num: ratio.denom, denom: ratio.num };
    }
    const result = toolStockSplit(document, defaultCurrency, {
      account_id: args.account_id,
      date: args.date,
      ratio: formatDecimal(ratio, 6).replace(/0+$/, "").replace(/\.$/, ""),
      ...(description ? { description } : {}),
    });
    return {
      account_id: args.account_id,
      type: args.type,
      date: args.date,
      transaction_ids: [result.transaction_id],
      splits_created: result.splits_created,
      shares: result.shares_after,
      amount: "0.00",
      fee: "0.00",
      capital_gain_transaction_id: null,
    };
  }
  const cash = args.cash_account_id
    ? document.account(args.cash_account_id)
    : undefined;
  if (!cash || cash.placeholder) {
    throw new GncXmlError("Choose a valid cash account for this transaction.");
  }
  const parsePositive = (label: string, raw: string | undefined): Money | null => {
    if (raw === undefined || raw.trim() === "") return null;
    let value: Money;
    try {
      value = parseDecimal(raw.trim());
    } catch {
      throw new GncXmlError(`"${raw}" is not a valid decimal for ${label}.`);
    }
    if (value.num <= 0n) throw new GncXmlError(`${label} must be greater than zero.`);
    return value;
  };
  const fee = parsePositive("fee_amount", args.fee_amount) ?? money(0n);
  const feeAccount = args.fee_account_id
    ? document.account(args.fee_account_id)
    : undefined;
  if (
    fee.num > 0n &&
    !args.capitalize_fees &&
    (!feeAccount || feeAccount.placeholder)
  ) {
    throw new GncXmlError(
      "Choose a valid fee_account_id for expensed commissions/fees, or set capitalize_fees to true.",
    );
  }
  const transactionIds: string[] = [];
  const post = (
    splits: Array<{
      accountGuid: string;
      value: Money;
      quantity?: Money;
      memo?: string;
      action?: string;
    }>,
  ): string => {
    const txId = newGuid();
    document.postTransaction(
      {
        currency: cash.commodity ?? { space: "CURRENCY", id: defaultCurrency },
        datePosted: gncTimestamp(args.date),
        dateEntered: gncTimestamp(args.date),
        description: description || `${args.type.replaceAll("-", " ")} ${account.name}`,
        splits,
      },
      { transaction: txId, splits: splits.map(() => newGuid()) },
    );
    transactionIds.push(txId);
    return txId;
  };
  if (args.type === "buy" || args.type === "sell") {
    const shares = parsePositive("shares", args.shares);
    if (!shares) throw new GncXmlError("shares is required.");
    const price = parsePositive("price", args.price);
    const amount = parsePositive("amount", args.amount);
    if (!price && !amount) {
      throw new GncXmlError("Provide price and/or amount for the trade value.");
    }
    const tradeValue = amount ?? multiplyMoney(shares, price as Money);
    const capitalized = args.capitalize_fees === true;
    const feePortion = capitalized ? fee : money(0n);
    if (args.type === "buy") {
      const cashOut = addMoney(tradeValue, fee);
      const splits: Array<{
        accountGuid: string;
        value: Money;
        quantity?: Money;
        memo?: string;
        action?: string;
      }> = [
        {
          accountGuid: account.guid,
          value: addMoney(tradeValue, feePortion),
          quantity: shares,
          ...(memo ? { memo } : {}),
          action: "Buy",
        },
        { accountGuid: cash.guid, value: negateMoney(cashOut), action: "Buy" },
      ];
      if (fee.num > 0n && !capitalized) {
        splits.splice(1, 0, {
          accountGuid: (feeAccount as { guid: string }).guid,
          value: fee,
          action: "Commission",
        });
      }
      post(splits);
      return {
        account_id: args.account_id,
        type: args.type,
        date: args.date,
        transaction_ids: transactionIds,
        splits_created: splits.length,
        shares: formatDecimal(shares, 6).replace(/0+$/, "").replace(/\.$/, ""),
        amount: formatMoneyExact(tradeValue),
        fee: formatMoneyExact(fee),
        capital_gain_transaction_id: null,
      };
    }
    // Sell: cash received is proceeds net of fees; expensed fees are a
    // separate debit, capitalized fees reduce the stock split's value.
    const cashIn = subtractMoney(tradeValue, fee);
    const stockValue = capitalized ? negateMoney(cashIn) : negateMoney(tradeValue);
    const splits: Array<{
      accountGuid: string;
      value: Money;
      quantity?: Money;
      memo?: string;
      action?: string;
    }> = [
      {
        accountGuid: account.guid,
        value: stockValue,
        quantity: negateMoney(shares),
        ...(memo ? { memo } : {}),
        action: "Sell",
      },
      { accountGuid: cash.guid, value: cashIn, action: "Sell" },
    ];
    if (fee.num > 0n && !capitalized) {
      splits.splice(1, 0, {
        accountGuid: (feeAccount as { guid: string }).guid,
        value: fee,
        action: "Commission",
      });
    }
    post(splits);
    let gainTxId: string | null = null;
    if (args.capital_gain !== undefined && args.capital_gain.trim() !== "") {
      let gain: Money;
      try {
        gain = parseDecimal(args.capital_gain.trim());
      } catch {
        throw new GncXmlError("capital_gain must be a valid decimal amount.");
      }
      if (gain.num !== 0n) {
        const gainAccount = args.capital_gain_account_id
          ? document.account(args.capital_gain_account_id)
          : document
              .accounts()
              .find(
                (candidate) => candidate.type === "INCOME" && !candidate.placeholder,
              );
        if (!gainAccount || gainAccount.placeholder) {
          throw new GncXmlError(
            "Choose a valid capital_gain_account_id for the gain/loss posting.",
          );
        }
        const gainId = newGuid();
        document.postTransaction(
          {
            currency: cash.commodity ?? { space: "CURRENCY", id: defaultCurrency },
            datePosted: gncTimestamp(args.date),
            dateEntered: gncTimestamp(args.date),
            description: `Capital gain/loss on ${account.name}`,
            splits: [
              {
                accountGuid: account.guid,
                value: gain,
                quantity: money(0n),
                ...(memo ? { memo } : {}),
                action: "Capital Gain",
              },
              { accountGuid: gainAccount.guid, value: negateMoney(gain) },
            ],
          },
          { transaction: gainId, splits: [newGuid(), newGuid()] },
          { skipTradingAccounts: true },
        );
        transactionIds.push(gainId);
        gainTxId = gainId;
      }
    }
    return {
      account_id: args.account_id,
      type: args.type,
      date: args.date,
      transaction_ids: transactionIds,
      splits_created: splits.length,
      shares: formatDecimal(shares, 6).replace(/0+$/, "").replace(/\.$/, ""),
      amount: formatMoneyExact(tradeValue),
      fee: formatMoneyExact(fee),
      capital_gain_transaction_id: gainTxId,
    };
  }
  const amount = parsePositive("amount", args.amount);
  if (!amount) throw new GncXmlError("amount is required.");
  if (args.type === "dividend") {
    const income = args.income_account_id
      ? document.account(args.income_account_id)
      : document
          .accounts()
          .find((candidate) => candidate.type === "INCOME" && !candidate.placeholder);
    if (!income || income.placeholder) {
      throw new GncXmlError("Choose a valid income_account_id for the dividend.");
    }
    post([
      { accountGuid: cash.guid, value: amount, action: "Dividend" },
      {
        accountGuid: income.guid,
        value: negateMoney(amount),
        ...(memo ? { memo } : {}),
        action: "Dividend",
      },
    ]);
    return {
      account_id: args.account_id,
      type: args.type,
      date: args.date,
      transaction_ids: transactionIds,
      splits_created: 2,
      shares: null,
      amount: formatMoneyExact(amount),
      fee: "0.00",
      capital_gain_transaction_id: null,
    };
  }
  // Return of capital / notional distribution reduce the security's cost basis.
  post([
    { accountGuid: cash.guid, value: amount, action: args.type },
    {
      accountGuid: account.guid,
      value: negateMoney(amount),
      quantity: money(0n),
      ...(memo ? { memo } : {}),
      action:
        args.type === "return-of-capital"
          ? "Return of Capital"
          : "Notional Distribution",
    },
  ]);
  return {
    account_id: args.account_id,
    type: args.type,
    date: args.date,
    transaction_ids: transactionIds,
    splits_created: 2,
    shares: null,
    amount: formatMoneyExact(amount),
    fee: "0.00",
    capital_gain_transaction_id: null,
  };
}

export interface ScrubAccountArgs {
  readonly account_id: string;
  readonly gain_account_id?: string | null;
}

/** Wrapper over `GncXmlDocument.scrubAccount` returning formatted MCP JSON. */
export function toolScrubAccount(
  document: GncXmlDocument,
  args: ScrubAccountArgs,
): {
  readonly account_id: string;
  readonly lots_created: number;
  readonly sales_linked: number;
  readonly splits_added: number;
  readonly gains_posted: number;
  readonly total_gain: string;
  readonly created_lot_ids: readonly string[];
  readonly created_transaction_ids: readonly string[];
  readonly unlinked_sales: number;
} {
  const result = document.scrubAccount(args.account_id, {
    ...(args.gain_account_id !== undefined
      ? { gainAccountGuid: args.gain_account_id }
      : {}),
  });
  return {
    account_id: result.account_id,
    lots_created: result.lots_created,
    sales_linked: result.sales_linked,
    splits_added: result.splits_added,
    gains_posted: result.gains_posted,
    total_gain: formatMoneyExact(result.total_gain),
    created_lot_ids: result.created_lot_ids,
    created_transaction_ids: result.created_transaction_ids,
    unlinked_sales: result.unlinked_sales,
  };
}

export function toolPullBillableEntries(
  document: GncXmlDocument,
  args: {
    readonly invoice_id: string;
    readonly entry_ids: readonly string[];
    readonly income_account_id?: string | null;
  },
): { readonly invoice_id: string; readonly pulled: readonly unknown[] } {
  const result = document.pullBillableEntries(args.invoice_id, args.entry_ids, {
    ...(args.income_account_id !== undefined
      ? { incomeAccountGuid: args.income_account_id }
      : {}),
  });
  return {
    invoice_id: result.invoiceId,
    pulled: result.pulled.map((entry) => invoiceLineView(document, entry)),
  };
}

export function toolImportBillsInvoices(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: { readonly csv: string },
): ReturnType<typeof importBillsInvoicesCsv> {
  if (!args.csv.trim()) {
    throw new GncXmlError("Provide the CSV text to import.");
  }
  return importBillsInvoicesCsv(document, args.csv, {
    defaultCurrency,
  });
}

function ensureTradingAccount(
  document: GncXmlDocument,
  commodity: { readonly space: string; readonly id: string },
  bookCurrency: string,
): string {
  const existing = document
    .accounts()
    .find(
      (account) =>
        account.type === "TRADING" &&
        !account.placeholder &&
        account.commodity?.space === commodity.space &&
        account.commodity.id === commodity.id,
    );
  if (existing) return existing.guid;
  const root = document.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new GncXmlError("Book has no root account.");
  const bookRef = { space: "CURRENCY", id: bookCurrency };
  const findOrCreatePlaceholder = (name: string, parentGuid: string): string => {
    const parent = document.account(parentGuid);
    const existingChild = document
      .accounts()
      .find(
        (account) =>
          account.parentGuid === parentGuid &&
          account.name === name &&
          account.type === "TRADING",
      );
    if (existingChild) return existingChild.guid;
    const created = document.createAccount(
      {
        name,
        type: "TRADING",
        parentGuid: parent?.guid ?? parentGuid,
        commodity: bookRef,
        placeholder: true,
      },
      newGuid(),
    );
    return created.guid;
  };
  const tradingGuid = findOrCreatePlaceholder("Trading", root.guid);
  const namespaceGuid = findOrCreatePlaceholder(commodity.space, tradingGuid);
  const leaf = document.createAccount(
    {
      name: commodity.id,
      type: "TRADING",
      parentGuid: namespaceGuid,
      commodity: { space: commodity.space, id: commodity.id },
    },
    newGuid(),
  );
  return leaf.guid;
}

export interface RecordExchangeArgs {
  readonly from_account_id: string;
  readonly to_account_id: string;
  readonly from_amount: string;
  readonly to_amount: string;
  readonly value?: string;
  readonly date: string;
  readonly description?: string;
}

/**
 * Posts a multi-commodity exchange through GnuCash-style Trading accounts:
 * four balanced, commodity-cancelling splits (source/destination plus one
 * Trading account per commodity) so every commodity nets to zero while the
 * transaction balances in the book currency.
 */
export function toolRecordExchange(
  document: GncXmlDocument,
  bookCurrency: string,
  args: RecordExchangeArgs,
): {
  transaction_id: string;
  from_account_id: string;
  to_account_id: string;
  from_trading_account_id: string;
  to_trading_account_id: string;
  from_amount: string;
  to_amount: string;
  value: string;
  date: string;
} {
  const fromAccount = document.account(args.from_account_id);
  const toAccount = document.account(args.to_account_id);
  if (!fromAccount || fromAccount.placeholder) {
    throw new GncXmlError("Choose a valid From account.");
  }
  if (!toAccount || toAccount.placeholder) {
    throw new GncXmlError("Choose a valid To account.");
  }
  if (fromAccount.guid === toAccount.guid) {
    throw new GncXmlError("From and To accounts must be different.");
  }
  const fromCommodity = fromAccount.commodity ?? {
    space: "CURRENCY",
    id: bookCurrency,
  };
  const toCommodity = toAccount.commodity ?? { space: "CURRENCY", id: bookCurrency };
  if (
    fromCommodity.space === toCommodity.space &&
    fromCommodity.id === toCommodity.id
  ) {
    throw new GncXmlError("From and To accounts must use different commodities.");
  }
  requireIsoDate("date", args.date);
  let fromAmount: Money;
  let toAmount: Money;
  try {
    fromAmount = parseDecimal(args.from_amount);
    toAmount = parseDecimal(args.to_amount);
  } catch {
    throw new GncXmlError("Enter valid decimal from_amount and to_amount.");
  }
  if (fromAmount.num <= 0n || toAmount.num <= 0n) {
    throw new GncXmlError("from_amount and to_amount must be greater than zero.");
  }
  let value: Money;
  if (args.value !== undefined) {
    value = parseAmount("value", args.value);
    if (value.num <= 0n) throw new GncXmlError("value must be greater than zero.");
  } else if (fromCommodity.space === "CURRENCY" && fromCommodity.id === bookCurrency) {
    value = fromAmount;
  } else if (toCommodity.space === "CURRENCY" && toCommodity.id === bookCurrency) {
    value = toAmount;
  } else {
    const converted = document.convertMoney(
      fromAmount,
      fromCommodity,
      { space: "CURRENCY", id: bookCurrency },
      args.date,
    );
    if (!converted) {
      throw new GncXmlError(
        "Provide value (the total in book currency); no stored price converts these commodities.",
      );
    }
    value = converted;
  }
  const fromTrading = ensureTradingAccount(document, fromCommodity, bookCurrency);
  const toTrading = ensureTradingAccount(document, toCommodity, bookCurrency);
  const transactionId = newGuid();
  document.postTransaction(
    {
      currency: { space: "CURRENCY", id: bookCurrency },
      datePosted: gncTimestamp(args.date),
      dateEntered: gncTimestamp(args.date),
      description:
        args.description ??
        `Exchange ${formatDecimal(fromAmount, 6)} ${fromCommodity.id} for ${formatDecimal(toAmount, 6)} ${toCommodity.id}`,
      splits: [
        {
          accountGuid: fromAccount.guid,
          value: negateMoney(value),
          quantity: negateMoney(fromAmount),
        },
        {
          accountGuid: fromTrading,
          value,
          quantity: fromAmount,
        },
        {
          accountGuid: toAccount.guid,
          value,
          quantity: toAmount,
        },
        {
          accountGuid: toTrading,
          value: negateMoney(value),
          quantity: negateMoney(toAmount),
        },
      ],
    },
    {
      transaction: transactionId,
      splits: [newGuid(), newGuid(), newGuid(), newGuid()],
    },
  );
  return {
    transaction_id: transactionId,
    from_account_id: fromAccount.guid,
    to_account_id: toAccount.guid,
    from_trading_account_id: fromTrading,
    to_trading_account_id: toTrading,
    from_amount: formatDecimal(fromAmount, 6),
    to_amount: formatDecimal(toAmount, 6),
    value: formatMoney(value, FRACTION),
    date: args.date,
  };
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
  const budget = document.budget(args.budget_id);
  if (!budget) throw new GncXmlError(`unknown budget_id "${args.budget_id}"`);
  const account = document.account(args.account_id);
  if (!account) {
    throw new GncXmlError(
      `unknown account_id "${args.account_id}" (path: ${accountPathOrGuid(document, args.account_id)})`,
    );
  }
  if (
    !Number.isInteger(args.period_index) ||
    args.period_index < 0 ||
    args.period_index >= budget.periodCount
  ) {
    throw new GncXmlError(
      `period_index must be between 0 and ${budget.periodCount - 1}.`,
    );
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

type SecurityFields = {
  readonly cusip?: string | null | undefined;
  readonly get_quotes?: boolean | undefined;
  readonly quote_source?: string | null | undefined;
  readonly quote_timezone?: string | null | undefined;
  readonly display_symbol?: string | null | undefined;
};

function securityView(commodity: {
  space: string;
  id: string;
  name: string | null;
  fraction: number | null;
  cusip: string | null;
  getQuotes: boolean;
  quoteSource: string | null;
  quoteTimezone: string | null;
  displaySymbol: string | null;
}) {
  return {
    space: commodity.space,
    id: commodity.id,
    name: commodity.name,
    fraction: commodity.fraction,
    cusip: commodity.cusip,
    get_quotes: commodity.getQuotes,
    quote_source: commodity.quoteSource,
    quote_timezone: commodity.quoteTimezone,
    display_symbol: commodity.displaySymbol,
  };
}

export function toolCreateSecurity(
  document: GncXmlDocument,
  args: {
    readonly space: string;
    readonly id: string;
    readonly name?: string | undefined;
    readonly fraction?: number | undefined;
  } & SecurityFields,
): ReturnType<typeof securityView> {
  const commodity = document.createCommodity({
    space: args.space,
    id: args.id,
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.fraction !== undefined ? { fraction: args.fraction } : {}),
    ...(args.cusip !== undefined ? { cusip: args.cusip } : {}),
    ...(args.get_quotes !== undefined ? { getQuotes: args.get_quotes } : {}),
    ...(args.quote_source !== undefined ? { quoteSource: args.quote_source } : {}),
    ...(args.quote_timezone !== undefined
      ? { quoteTimezone: args.quote_timezone }
      : {}),
    ...(args.display_symbol !== undefined
      ? { displaySymbol: args.display_symbol }
      : {}),
  });
  return securityView(commodity);
}

export function toolUpdateSecurity(
  document: GncXmlDocument,
  args: {
    readonly space: string;
    readonly id: string;
    readonly name?: string | undefined;
    readonly fraction?: number | undefined;
  } & SecurityFields,
): ReturnType<typeof securityView> {
  if (
    args.name === undefined &&
    args.fraction === undefined &&
    args.cusip === undefined &&
    args.get_quotes === undefined &&
    args.quote_source === undefined &&
    args.quote_timezone === undefined &&
    args.display_symbol === undefined
  ) {
    throw new GncXmlError("Provide at least one field to update.");
  }
  const commodity = document.updateCommodity(args.space, args.id, {
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.fraction !== undefined ? { fraction: args.fraction } : {}),
    ...(args.cusip !== undefined ? { cusip: args.cusip } : {}),
    ...(args.get_quotes !== undefined ? { getQuotes: args.get_quotes } : {}),
    ...(args.quote_source !== undefined ? { quoteSource: args.quote_source } : {}),
    ...(args.quote_timezone !== undefined
      ? { quoteTimezone: args.quote_timezone }
      : {}),
    ...(args.display_symbol !== undefined
      ? { displaySymbol: args.display_symbol }
      : {}),
  });
  return securityView(commodity);
}

export function toolDeleteSecurity(
  document: GncXmlDocument,
  args: { readonly space: string; readonly id: string },
): { space: string; id: string; deleted: true } {
  if (
    !document
      .commodities()
      .some((commodity) => commodity.space === args.space && commodity.id === args.id)
  ) {
    throw new GncXmlError(`unknown security ${args.space}:${args.id}`);
  }
  document.deleteCommodity(args.space, args.id);
  return { space: args.space, id: args.id, deleted: true };
}

// MARK: - GnuCash account maintenance / CSV assistants / interest payment

export interface CheckAndRepairArgs {
  readonly account_id?: string;
  readonly include_subaccounts?: boolean;
  readonly repair: boolean;
}

export function toolCheckAndRepair(document: GncXmlDocument, args: CheckAndRepairArgs) {
  return checkAndRepairDocument(document, {
    ...(args.account_id !== undefined ? { accountGuid: args.account_id } : {}),
    ...(args.include_subaccounts !== undefined
      ? { includeSubaccounts: args.include_subaccounts }
      : {}),
    repair: args.repair,
    ...(args.repair ? { nextAccountGuid: newGuid, nextSplitGuid: newGuid } : {}),
  });
}

export interface RenumberSubaccountsArgs {
  readonly account_id: string;
  readonly prefix?: string;
  readonly interval?: number;
  readonly digits?: number;
}

export function toolRenumberSubaccounts(
  document: GncXmlDocument,
  args: RenumberSubaccountsArgs,
) {
  return renumberSubaccounts(document, {
    accountGuid: args.account_id,
    ...(args.prefix !== undefined ? { prefix: args.prefix } : {}),
    ...(args.interval !== undefined ? { interval: args.interval } : {}),
    ...(args.digits !== undefined ? { digits: args.digits } : {}),
  });
}

export interface CascadeAccountPropertiesArgs {
  readonly account_id: string;
  readonly properties?: readonly CascadeProperty[];
  readonly replace_existing_color?: boolean;
}

export function toolCascadeAccountProperties(
  document: GncXmlDocument,
  args: CascadeAccountPropertiesArgs,
) {
  return cascadeAccountProperties(document, {
    accountGuid: args.account_id,
    ...(args.properties !== undefined ? { properties: args.properties } : {}),
    ...(args.replace_existing_color !== undefined
      ? { replaceExistingColor: args.replace_existing_color }
      : {}),
  });
}

export interface UpdateLotArgs {
  readonly lot_id: string;
  readonly title?: string;
  readonly notes?: string;
}

export function toolUpdateLot(
  document: GncXmlDocument,
  args: UpdateLotArgs,
): {
  lot_id: string;
  account_id: string;
  title: string;
  notes: string;
  invoice_id: string | null;
} {
  if (args.title === undefined && args.notes === undefined) {
    throw new GncXmlError("Provide title and/or notes to update.");
  }
  const title = args.title === undefined ? undefined : args.title.trim();
  if (title !== undefined && title.length > 200) {
    throw new GncXmlError("Lot title must be 200 characters or fewer.");
  }
  if (args.notes !== undefined && args.notes.length > 2000) {
    throw new GncXmlError("Lot notes must be 2000 characters or fewer.");
  }
  const lot = document.updateLot(args.lot_id, {
    ...(title !== undefined ? { title } : {}),
    ...(args.notes !== undefined ? { notes: args.notes } : {}),
  });
  return {
    lot_id: lot.guid,
    account_id: lot.accountGuid,
    title: lot.title,
    notes: lot.notes,
    invoice_id: lot.invoiceGuid,
  };
}

export interface CreateLotArgs {
  readonly account_id: string;
  readonly title?: string;
  readonly notes?: string;
}

export function toolCreateLot(
  document: GncXmlDocument,
  visibleRows: readonly AccountRowLike[],
  args: CreateLotArgs,
): {
  lot_id: string;
  account_id: string;
  title: string;
  notes: string;
  invoice_id: string | null;
} {
  const account = document.account(args.account_id);
  if (!account) throw new GncXmlError(`unknown account_id "${args.account_id}"`);
  if (!visibleRows.some((row) => row.guid === args.account_id)) {
    throw new GncXmlError(`account "${args.account_id}" is not editable`);
  }
  if (account.type === "ROOT" || account.placeholder) {
    throw new GncXmlError("Choose a valid non-placeholder account for this lot.");
  }
  const title = args.title?.trim() ?? "";
  const notes = args.notes ?? "";
  if (title.length > 200)
    throw new GncXmlError("Lot title must be 200 characters or fewer.");
  if (notes.length > 2000)
    throw new GncXmlError("Lot notes must be 2000 characters or fewer.");
  const lot = document.createLot(account.guid, newGuid(), { title, notes });
  return {
    lot_id: lot.guid,
    account_id: lot.accountGuid,
    title: lot.title,
    notes: lot.notes,
    invoice_id: lot.invoiceGuid,
  };
}

export function toolDeleteLot(
  document: GncXmlDocument,
  args: { readonly lot_id: string },
): { lot_id: string; account_id: string; title: string } {
  if (!document.lot(args.lot_id)) {
    throw new GncXmlError(`unknown lot_id "${args.lot_id}"`);
  }
  const deleted = document.deleteLot(args.lot_id);
  return {
    lot_id: deleted.guid,
    account_id: deleted.accountGuid,
    title: deleted.title,
  };
}

export interface AssignSplitLotArgs {
  readonly transaction_id: string;
  readonly split_id: string;
  readonly lot_id: string | null;
}

export function toolAssignSplitLot(
  document: GncXmlDocument,
  args: AssignSplitLotArgs,
): {
  transaction_id: string;
  split_id: string;
  account_id: string;
  lot_id: string | null;
  lot_title: string | null;
} {
  const transaction = document.transaction(args.transaction_id);
  if (!transaction) {
    throw new GncXmlError(`unknown transaction_id "${args.transaction_id}"`);
  }
  if (transaction.voided) {
    throw new GncXmlError("Voided transactions cannot have lot assignments changed.");
  }
  const split = transaction.splits.find(
    (candidate) => candidate.guid === args.split_id,
  );
  if (!split) {
    throw new GncXmlError(
      `split "${args.split_id}" does not belong to transaction "${args.transaction_id}"`,
    );
  }
  if (args.lot_id !== null) {
    const lot = document.lot(args.lot_id);
    if (!lot) throw new GncXmlError(`unknown lot_id "${args.lot_id}"`);
    if (lot.accountGuid !== split.accountGuid) {
      throw new GncXmlError("That lot belongs to a different account than this split.");
    }
  }
  document.setSplitLot(transaction.guid, split.guid, args.lot_id);
  const lot = args.lot_id === null ? undefined : document.lot(args.lot_id);
  return {
    transaction_id: transaction.guid,
    split_id: split.guid,
    account_id: split.accountGuid,
    lot_id: args.lot_id,
    lot_title: lot?.title ?? null,
  };
}

export function toolImportAccounts(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: { readonly csv: string },
) {
  return importAccountsCsv(document, args.csv, { defaultCurrency });
}

export function toolImportPrices(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: { readonly csv: string },
) {
  return importPricesCsv(document, args.csv, { defaultCurrency });
}

export function toolImportCustomersVendors(
  document: GncXmlDocument,
  defaultCurrency: string,
  args: { readonly kind: "customer" | "vendor"; readonly csv: string },
) {
  return importCustomersVendorsCsv(document, args.kind, args.csv, {
    defaultCurrency,
  });
}

export interface RecordInterestPaymentArgs {
  readonly account_id: string;
  readonly other_account_id: string;
  readonly amount: string;
  readonly date: string;
  readonly num?: string;
  readonly description?: string;
  readonly memo?: string;
}

/**
 * Desktop GnuCash's Reconcile -> Enter Interest Payment: posts a balanced
 * two-split transaction between the reconciled Bank account and the
 * selected income/expense account. A positive amount increases the bank
 * account (interest earned, counter-split to income); a negative amount
 * decreases it (interest charged, counter-split to expense).
 */
export function toolRecordInterestPayment(
  document: GncXmlDocument,
  bookCurrency: string,
  args: RecordInterestPaymentArgs,
): {
  transaction_id: string;
  account_id: string;
  other_account_id: string;
  amount: string;
  date: string;
  description: string;
} {
  const account = document.account(args.account_id);
  const other = document.account(args.other_account_id);
  const bankCreditTypes = new Set([
    "BANK",
    "CHECKING",
    "SAVINGS",
    "MONEYMRKT",
    "CASH",
    "CREDIT",
    "CREDITLINE",
    "ASSET",
    "LIABILITY",
  ]);
  if (
    !account ||
    account.type === "ROOT" ||
    account.placeholder ||
    !bankCreditTypes.has(account.type)
  ) {
    throw new GncXmlError("Choose a valid bank/credit account.");
  }
  if (
    !other ||
    other.type === "ROOT" ||
    other.placeholder ||
    (other.type !== "INCOME" && other.type !== "EXPENSE")
  ) {
    throw new GncXmlError("Choose a valid income/expense account.");
  }
  if (account.guid === other.guid) {
    throw new GncXmlError("Choose two different accounts.");
  }
  requireIsoDate("date", args.date);
  const amount = parseAmount("amount", args.amount);
  if (amount.num === 0n) throw new GncXmlError("Enter a non-zero interest amount.");
  const accountCommodity = account.commodity ?? {
    space: "CURRENCY",
    id: bookCurrency,
  };
  const otherCommodity = other.commodity ?? {
    space: "CURRENCY",
    id: bookCurrency,
  };
  if (
    accountCommodity.space !== otherCommodity.space ||
    accountCommodity.id !== otherCommodity.id
  ) {
    throw new GncXmlError(
      "The reconciled account and income/expense account must use the same currency.",
    );
  }
  const description = args.description?.trim() || "Interest Payment";
  const transactionId = newGuid();
  document.postTransaction(
    {
      currency: accountCommodity,
      datePosted: gncTimestamp(args.date),
      dateEntered: gncTimestamp(args.date),
      description,
      ...(args.num ? { num: args.num } : {}),
      splits: [
        {
          accountGuid: account.guid,
          value: amount,
          quantity: amount,
          ...(args.memo ? { memo: args.memo } : {}),
        },
        {
          accountGuid: other.guid,
          value: negateMoney(amount),
          quantity: negateMoney(amount),
          ...(args.memo ? { memo: args.memo } : {}),
        },
      ],
    },
    {
      transaction: transactionId,
      splits: [newGuid(), newGuid()],
    },
  );
  return {
    transaction_id: transactionId,
    account_id: account.guid,
    other_account_id: other.guid,
    amount: formatMoney(amount, FRACTION),
    date: args.date,
    description,
  };
}
