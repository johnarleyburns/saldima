// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A GnuCash XML document kept as a live, mutable, full-fidelity model.
 *
 * Unlike `book-file.ts`'s `BookSnapshot` (a narrow, lossy projection used for
 * one-shot import/export), this keeps the original parsed element tree and
 * mutates it in place: known objects (accounts, transactions, splits) are
 * read from and written back to their own nodes, and anything this engine
 * does not model (lots, unrelated slots) is never touched, so it
 * survives a parse/edit/serialize round trip untouched.
 */

import { AccountBalanceIndex } from "./account-balance-index.ts";
import { type AccountRecord, AccountTable } from "./account-table.ts";
import {
  BookFormatError,
  children,
  first,
  local,
  type ReadBookOptions,
  rational,
  readBookXmlChunks,
  text,
  type XmlNode,
} from "./book-file.ts";
import {
  type BusinessEntryDiscountHow,
  type BusinessEntryDiscountType,
  type BusinessEntryPricingFields,
  type BusinessEntryTotals,
  calculateBusinessEntry,
} from "./business-entry.ts";
import { type CommodityRecord, CommodityTable } from "./commodity-table.ts";
import { evaluateScheduledFormula } from "./formula.ts";
import { gncTimestamp } from "./gnc-date.ts";
import { type Guid, isGuid } from "./guid.ts";
import {
  addMoney,
  divideMoney,
  equalsMoney,
  formatMoney,
  type Money,
  money,
  multiplyMoney,
  negateMoney,
  normalizeMoney,
  parseDecimal,
  subtractMoney,
} from "./money.ts";
import { newGuid } from "./new-guid.ts";
import {
  addDays,
  daysBetween,
  nextInstance,
  type PeriodType,
  type Recurrence,
  type WeekendAdjust,
} from "./recurrence.ts";
import { type SplitRecord, SplitTable } from "./split-table.ts";
import { TransactionDateIndex } from "./transaction-date-index.ts";
import { type TransactionRecord, TransactionTable } from "./transaction-table.ts";
import { Uint32Column } from "./typed-columns.ts";
import {
  isStandardTransactionVersion,
  parseXmlAttributes,
  StreamingXmlParser,
} from "./xml-stream.ts";

export class GncXmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GncXmlError";
  }
}

export interface CommodityRef {
  readonly space: string;
  readonly id: string;
}

export interface XmlCommodity extends CommodityRef {
  readonly name: string | null;
  readonly fraction: number | null;
  /** ISIN, CUSIP or other security identifier (`<cmdty:xcode>`), or null. */
  readonly cusip: string | null;
  /** Whether desktop GnuCash should fetch online quotes (`<cmdty:get_quotes/>`). */
  readonly getQuotes: boolean;
  /** Quote source id (`<cmdty:quote_source>`), or null. */
  readonly quoteSource: string | null;
  /** Quote timezone (`<cmdty:quote_tz>`), or null. */
  readonly quoteTimezone: string | null;
  /** Security Editor display symbol (`user_symbol` KVP slot), or null. */
  readonly displaySymbol: string | null;
}

export interface CreateCommodityInput {
  readonly space: string;
  readonly id: string;
  readonly name?: string;
  readonly fraction?: number;
  readonly cusip?: string | null;
  readonly getQuotes?: boolean;
  readonly quoteSource?: string | null;
  readonly quoteTimezone?: string | null;
  readonly displaySymbol?: string | null;
}

export interface UpdateCommodityInput {
  readonly name?: string | null;
  readonly fraction?: number | null;
  readonly cusip?: string | null;
  readonly getQuotes?: boolean;
  readonly quoteSource?: string | null;
  readonly quoteTimezone?: string | null;
  readonly displaySymbol?: string | null;
}

/** A GnuCash `gnc:lot` under an account's `<act:lots>` (GnuCash's real lot tracking). */
export interface XmlLot {
  readonly guid: string;
  readonly accountGuid: string;
  readonly title: string;
  readonly notes: string;
  /** Set for the lot GnuCash creates when posting an invoice or bill (`gncInvoice` frame). */
  readonly invoiceGuid: string | null;
}

export const INVOICE_PRINT_STYLES = [
  "classic",
  "compact",
  "formal",
  "tax",
  "receipt",
] as const;
export type InvoicePrintStyle = (typeof INVOICE_PRINT_STYLES)[number];

/** GnuCash Book Options -> Business (plus Saldima's invoice print settings). */
export interface BookBusinessInfo {
  readonly companyName: string;
  readonly companyAddress: string;
  readonly companyId: string;
  readonly companyPhone: string;
  readonly companyFax: string;
  readonly companyWebsiteUrl: string;
  readonly companyEmail: string;
  readonly companyContactPerson: string;
  readonly invoiceStyle: InvoicePrintStyle;
  readonly invoiceFooter: string;
}

export interface UpdateBookBusinessInfoInput {
  /** `null` or `""` clears the entry. */
  readonly companyName?: string | null;
  readonly companyAddress?: string | null;
  readonly companyId?: string | null;
  readonly companyPhone?: string | null;
  readonly companyFax?: string | null;
  readonly companyWebsiteUrl?: string | null;
  readonly companyEmail?: string | null;
  readonly companyContactPerson?: string | null;
  readonly invoiceStyle?: InvoicePrintStyle | null;
  readonly invoiceFooter?: string | null;
}

/** GnuCash's fancy date formats (`gnc_date_dateformat_to_string`). */
export const FANCY_DATE_FORMATS = [
  "us",
  "uk",
  "ce",
  "iso",
  "locale",
  "utc",
  "custom",
] as const;
export type FancyDateFormatStyle = (typeof FANCY_DATE_FORMATS)[number];
export const FANCY_MONTH_FORMATS = ["number", "abbrev", "name"] as const;
export type FancyMonthFormat = (typeof FANCY_MONTH_FORMATS)[number];

export interface FancyDateFormat {
  readonly format: FancyDateFormatStyle;
  readonly months: FancyMonthFormat;
  readonly years: boolean;
  readonly custom: string;
}

export const BOOK_COUNTER_KINDS = [
  "customer",
  "vendor",
  "employee",
  "invoice",
  "bill",
  "expenseVoucher",
  "job",
  "order",
] as const;
export type BookCounterKind = (typeof BOOK_COUNTER_KINDS)[number];

export interface BookCounterState {
  readonly value: number;
  readonly format: string;
}

/** GnuCash's Income Tax Information -> Tax Entity Type choices (US). */
export const TAX_ENTITY_TYPES = ["F1040", "F1065", "F1120", "F1120S", "Other"] as const;
export type TaxEntityType = (typeof TAX_ENTITY_TYPES)[number];

/** GnuCash Book Options (Accounts, Business, Tax, Fancy Date, Counters). */
export interface BookOptions {
  readonly useTradingAccounts: boolean;
  readonly autoReadOnlyDays: number;
  readonly useSplitActionForNumber: boolean;
  readonly defaultCustomerTaxTableGuid: string | null;
  readonly defaultVendorTaxTableGuid: string | null;
  readonly fancyDateFormat: FancyDateFormat;
  readonly taxNumber: string;
  /** GnuCash Income Tax Identity (`tax_US/name` book slot). */
  readonly taxName: string;
  /** GnuCash Income Tax Identity type (`tax_US/type`: F1040/F1065/F1120/F1120S/Other). */
  readonly taxType: TaxEntityType | "";
  readonly counters: Readonly<Record<BookCounterKind, BookCounterState>>;
}

export interface UpdateBookOptionsInput {
  readonly useTradingAccounts?: boolean;
  readonly autoReadOnlyDays?: number;
  readonly useSplitActionForNumber?: boolean;
  readonly defaultCustomerTaxTableGuid?: string | null;
  readonly defaultVendorTaxTableGuid?: string | null;
  readonly fancyDateFormat?: Partial<FancyDateFormat>;
  readonly taxNumber?: string | null;
  readonly taxName?: string | null;
  readonly taxType?: TaxEntityType | "" | null;
}

export interface XmlAccount {
  readonly guid: string;
  readonly name: string;
  readonly type: string;
  readonly parentGuid: string | null;
  readonly commodity: CommodityRef | null;
  readonly commodityScu: number | null;
  readonly code: string;
  readonly description: string;
  /** GnuCash account notes (`notes` KVP slot); empty string when unset. */
  readonly notes: string;
  /** GnuCash account color (`color` KVP slot, e.g. "#rrggbb" or GnuCash's 48-bit hex form); `null` when default. */
  readonly color: string | null;
  readonly hidden: boolean;
  readonly placeholder: boolean;
  /**
   * GnuCash's `equity-type` KVP slot (e.g. `"opening-balance"` for the
   * dedicated equity account `gnc_account_create_opening_balance` posts
   * against). `null` when unset.
   */
  readonly equityType: string | null;
  /**
   * GnuCash 5's `balance-limit` KVP frame: the higher/lower balance
   * warnings shown on the chart of accounts, plus whether descendants are
   * included. Numeric slots are exact rational values; `null` when unset.
   */
  readonly higherBalanceLimit: Money | null;
  readonly lowerBalanceLimit: Money | null;
  readonly balanceLimitIncludesSubaccounts: boolean;
  /**
   * GnuCash's `reconcile-info/auto-interest-transfer` flag: prompt for an
   * interest transaction before reconciling. `false` when unset.
   */
  readonly autoInterestTransfer: boolean;
  /**
   * Real desktop GnuCash's own "Income Tax Info" flag (`tax-related`, a
   * flat KVP slot -- confirmed against `libgnucash/engine/Account.cpp`'s
   * `xaccAccountGetTaxRelated`/`SetTaxRelated`; see `tax-lines.ts`'s module
   * doc for the full research trail). Tracked separately from the tax code,
   * matching GnuCash (a tax-related account can carry no code yet).
   */
  readonly taxRelated: boolean;
  /**
   * The real `tax-US` KVP frame's `code` entry, e.g. `"N293"` -- see
   * `tax-lines.ts` for the Schedule C/E subset of codes this app
   * understands. `null` when the account has no tax-line mapping set.
   */
  readonly taxUsCode: string | null;
  /**
   * The `tax-US` frame's `payer-name-source` entry (GnuCash's Income Tax
   * Info dialog; typically `"current"` or `"parent"`). `null` when unset.
   */
  readonly taxUsPayerNameSource: string | null;
  /**
   * The `tax-US` frame's `copy-number` integer entry as its textual form,
   * e.g. `"2"`. `null` when unset.
   */
  readonly taxUsCopyNumber: string | null;
}

export interface XmlSplit {
  readonly guid: string;
  readonly accountGuid: string;
  readonly memo: string;
  readonly action: string;
  /** `"n"` not reconciled, `"c"` cleared, `"y"` reconciled, `"v"` voided -- GnuCash's own codes. */
  readonly reconcileState: string;
  /** Set once `reconcileState` is `"y"` or `"f"`; `YYYY-MM-DD HH:MM:SS +ZZZZ`. */
  readonly reconcileDate: string | null;
  readonly value: Money;
  readonly quantity: Money;
  /**
   * GnuCash's own `<split:lot>` assignment, when this split belongs to a
   * lot (invoice/bill payments and security lots); `null` otherwise.
   */
  readonly lotGuid: string | null;
  /** Pre-void value/quantity, set only while the parent transaction is voided. */
  readonly voidFormerValue: Money | null;
  readonly voidFormerQuantity: Money | null;
}

export interface XmlTransaction {
  readonly guid: string;
  readonly currency: CommodityRef | null;
  /** Full `YYYY-MM-DD HH:MM:SS +ZZZZ` timestamp, as GnuCash stores it. */
  readonly datePosted: string;
  readonly dateEntered: string;
  readonly num: string;
  readonly description: string;
  /** GnuCash transaction notes (`notes` KVP slot); empty string when unset. */
  readonly notes: string;
  readonly splits: readonly XmlSplit[];
  /**
   * GnuCash's "Associate File/Location": an `assoc_uri` slot. Saldima
   * writes a path relative to the book's own storage (so it never depends
   * on where that storage physically lives), but reads whatever is there.
   */
  readonly docLink: string | null;
  /**
   * The guid of the {@linkcode XmlStatement} this transaction was imported
   * under, if any (Saldima-specific, not a real GnuCash concept) -- see
   * {@linkcode GncXmlDocument.setTransactionStatementGuid}.
   */
  readonly statementGuid: string | null;
  /**
   * The id of the SimpleFIN transaction this transaction was imported from,
   * if any (Saldima-specific, not a real GnuCash concept) -- see
   * {@linkcode GncXmlDocument.setTransactionSimplefinId}. Lets a later sync
   * pass skip a SimpleFIN transaction it already posted, without relying on
   * an amount/date heuristic.
   */
  readonly simplefinId: string | null;
  /** True once `voidTransaction` has run; every split's value/quantity is zeroed. */
  readonly voided: boolean;
  readonly voidReason: string | null;
  /** `YYYY-MM-DD HH:MM:SS +ZZZZ`, set only while voided. */
  readonly voidTime: string | null;
  /**
   * GUID of the reversing transaction created by {@linkcode reverseTransaction}
   * (`reversed-by` KVP, desktop GnuCash's `xaccTransGetReversedBy`), or null.
   */
  readonly reversedBy: string | null;
}

/** See {@linkcode GncXmlDocument.transactionsMatching}. */
export interface TransactionQueryOptions {
  /** Only transactions with a split touching this account. */
  readonly accountGuid?: string;
  /** Inclusive lower bound, `YYYY-MM-DD`. */
  readonly from?: string;
  /** Inclusive upper bound, `YYYY-MM-DD`. */
  readonly to?: string;
  /** Materialize at most this many transactions (newest-first within the matched range). Omit for every match. */
  readonly limit?: number;
  /** Resume after a previous page's {@linkcode TransactionQueryPage.nextCursor}. */
  readonly cursor?: number;
}

/** See {@linkcode GncXmlDocument.transactionsMatching}. */
export interface TransactionQueryPage {
  /** Newest-first, capped at `limit` if given -- the same order `transactions()` filtered/sorted the same way would produce. */
  readonly transactions: readonly XmlTransaction[];
  /** How many transactions matched `accountGuid`/`from`/`to` in total, independent of `limit`. */
  readonly totalMatched: number;
  /** Present iff there are older matching transactions beyond this page -- pass back as `cursor` for the next page. */
  readonly nextCursor?: number;
}

/** One leg of a scheduled transaction's template. Signed: positive debits, negative credits. */
export interface XmlScheduledSplit {
  readonly accountGuid: string;
  readonly value: Money;
  /**
   * Optional arithmetic formula string (`debit-formula`/`credit-formula`)
   * evaluated when an instance posts. Its result is always a positive
   * magnitude; `value`'s sign decides which side (debit vs credit) it is.
   */
  readonly formula?: string;
  readonly memo?: string;
  readonly action?: string;
}

/**
 * A GnuCash `GncSchedXaction` (desktop's "Scheduled Transactions"): a
 * recurrence rule plus a template of splits that `postScheduledInstance`
 * turns into a real transaction when due. Template splits support fixed
 * amounts or arithmetic formulas, and instances may be postponed.
 */
export interface XmlScheduledTransaction {
  readonly guid: string;
  readonly name: string;
  readonly description: string;
  readonly currency: CommodityRef;
  readonly enabled: boolean;
  /** Silently post a due instance with no review. */
  readonly autoCreate: boolean;
  /** Only meaningful with `autoCreate`: still post silently, but flag it for review. */
  readonly autoCreateNotify: boolean;
  /** How many days before the due date an instance is created/posted. */
  readonly advanceCreateDays: number;
  /** How many further days before that an upcoming instance is shown as a reminder. */
  readonly advanceRemindDays: number;
  readonly start: string;
  /** `YYYY-MM-DD`; `null` if no instance has posted yet. */
  readonly lastOccurred: string | null;
  readonly instanceCount: number;
  /** Mutually exclusive end conditions, matching desktop GnuCash; `null` means it never ends. */
  readonly end: { readonly occurrences: number } | { readonly date: string } | null;
  readonly recurrence: Recurrence;
  readonly templateAccountGuid: string;
  readonly templateSplits: readonly XmlScheduledSplit[];
}

export interface CreateScheduledTransactionInput {
  readonly name: string;
  readonly description: string;
  readonly currency: CommodityRef;
  readonly enabled?: boolean;
  readonly autoCreate?: boolean;
  readonly autoCreateNotify?: boolean;
  readonly advanceCreateDays?: number;
  readonly advanceRemindDays?: number;
  readonly start: string;
  readonly end?: { readonly occurrences: number } | { readonly date: string };
  readonly recurrence: Recurrence;
  readonly templateSplits: readonly XmlScheduledSplit[];
}

export interface UpdateScheduledTransactionInput {
  readonly name?: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly autoCreate?: boolean;
  readonly autoCreateNotify?: boolean;
  readonly advanceCreateDays?: number;
  readonly advanceRemindDays?: number;
  readonly start?: string;
  readonly periodType?: PeriodType;
  readonly multiplier?: number;
  readonly weekendAdjust?: WeekendAdjust;
  /** `undefined` leaves the current end unchanged; `null` clears it. */
  readonly end?: { readonly occurrences: number } | { readonly date: string } | null;
  readonly currency?: CommodityRef;
  /** Replaces the complete template split set; see `ids.templateSplits` for added splits. */
  readonly templateSplits?: readonly XmlScheduledSplit[];
}

export interface UpdateScheduledTransactionIds {
  /** One GUID per split, indexed like `templateSplits`; existing split GUIDs are preserved. */
  readonly templateSplits?: readonly Guid[];
}

export interface CreateScheduledTransactionIds {
  readonly scheduledTransaction: Guid;
  readonly templateAccount: Guid;
  readonly templateTransaction: Guid;
  readonly templateSplits: readonly Guid[];
  /** Only used the first time ever -- the template root is shared across the whole book. */
  readonly templateRoot?: Guid;
}

export type DueInstanceAction =
  | "autoPost"
  | "autoPostNotify"
  | "needsApproval"
  | "reminder";

export interface DueScheduledInstance {
  readonly scheduledTransactionGuid: string;
  readonly name: string;
  readonly date: string;
  readonly action: DueInstanceAction;
}

/**
 * A GnuCash `GncBudget` (desktop's "Budgets"): a recurrence plus a count of
 * periods. Per-account-per-period budgeted amounts live on the budget's own
 * KVP frame (`budgetAmount`/`setBudgetAmount`), not here -- matching real
 * GnuCash, where an unset period is simply absent, never a zero. Per-period
 * notes and the book-level default-budget option live in their own KVP slots.
 */
export interface XmlBudget {
  readonly guid: string;
  readonly name: string;
  readonly description: string;
  readonly periodCount: number;
  readonly recurrence: Recurrence;
}

export interface CreateBudgetInput {
  readonly name: string;
  readonly description?: string;
  readonly periodCount: number;
  readonly recurrence: Recurrence;
}

export interface UpdateBudgetInput {
  readonly name?: string;
  readonly description?: string;
  readonly periodCount?: number;
  /** Replaces the whole budget recurrence (`bgt:recurrence`) in place. */
  readonly recurrence?: Recurrence;
}

export interface BudgetPeriodRange {
  readonly start: string;
  readonly end: string;
}

/**
 * A GnuCash `GNCPrice`: one entry in the book's price database, recording
 * `value` units of `currency` per unit of `commodity` as of `time`.
 * Manual prices use `source: "user:price-editor"`; online quote fetching
 * records the provider name (currently `"yahoo"`).
 */
export interface XmlPrice {
  readonly guid: string;
  readonly commodity: CommodityRef;
  readonly currency: CommodityRef;
  /** `YYYY-MM-DD HH:MM:SS +ZZZZ`, as GnuCash stores it. */
  readonly time: string;
  readonly source: string;
  /** Free text on the wire (desktop writes `last`/`bid`/`ask`/`nav`/etc.); `""` if unset. */
  readonly type: string;
  readonly value: Money;
}

export interface CreatePriceInput {
  readonly commodity: CommodityRef;
  readonly currency: CommodityRef;
  readonly time: string;
  readonly type?: string;
  readonly value: Money;
  /** Defaults to `"user:price-editor"`; quote fetching passes its provider name. */
  readonly source?: string;
}

export interface UpdatePriceInput {
  readonly time?: string;
  /** `""` removes it. */
  readonly type?: string;
  readonly value?: Money;
}

/**
 * A Saldima statement: **not a real GnuCash concept**. Desktop GnuCash's own
 * Reconcile dialog takes a statement date and ending balance but never
 * persists them past that one session. Saldima needs them to survive --
 * started by an MCP-connected assistant doing its own statement reading,
 * finished by a later reconciliation pass -- so this engine persists them
 * itself, as a KVP slot frame on the account the statement belongs to
 * (`saldima/statement/<guid>`, namespaced so it can never collide with a
 * real GnuCash key). Any platform that doesn't understand this slot still
 * round-trips it untouched, matching the "keep what we don't model"
 * invariant every other slot in this file relies on.
 */
export interface XmlStatement {
  readonly guid: string;
  readonly accountGuid: string;
  /** `YYYY-MM-DD`. */
  readonly periodStart: string;
  /** `YYYY-MM-DD`; never before `periodStart`. */
  readonly periodEnd: string;
  readonly beginningBalance: Money;
  readonly endingBalance: Money;
  /** Free text, e.g. `"mcp"`. */
  readonly source: string;
  /** ISO 8601 timestamp. */
  readonly createdAt: string;
  /** ISO 8601 timestamp, or `null` while reconciliation against this statement is still open. */
  readonly reconciledAt: string | null;
}

export interface CreateStatementInput {
  readonly accountGuid: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly beginningBalance: Money;
  readonly endingBalance: Money;
  readonly source?: string;
  readonly createdAt: string;
}

export interface UpdateStatementInput {
  readonly periodStart?: string;
  readonly periodEnd?: string;
  readonly beginningBalance?: Money;
  readonly endingBalance?: Money;
  readonly source?: string;
  /** `null` clears it back to "not yet reconciled". */
  readonly reconciledAt?: string | null;
}

/** GnuCash's per-customer/vendor tax-included override (`YES`, `NO` or the book default). */
export type TaxIncludedMode = "YES" | "NO" | "USEGLOBAL";

/** A GnuCash `GncCustomer` business object: a billing contact for invoices. */
export interface XmlCustomer {
  readonly guid: string;
  readonly name: string;
  readonly customerNumber: string;
  readonly addressName: string;
  readonly addressLine1: string;
  readonly addressLine2: string;
  readonly addressLine3: string;
  readonly addressLine4: string;
  readonly phone: string;
  readonly fax: string;
  readonly email: string;
  readonly shippingAddressName: string;
  readonly shippingAddressLine1: string;
  readonly shippingAddressLine2: string;
  readonly shippingAddressLine3: string;
  readonly shippingAddressLine4: string;
  readonly shippingPhone: string;
  readonly shippingFax: string;
  readonly shippingEmail: string;
  readonly notes: string;
  readonly active: boolean;
  readonly currency: CommodityRef | null;
  readonly termsGuid: string | null;
  readonly taxIncluded: TaxIncludedMode;
  readonly taxOverride: boolean;
  readonly taxTableGuid: string | null;
  /** Discount percentage as a GnuCash rational (e.g. `5/1` = 5%). */
  readonly discount: Money;
  readonly creditLimit: Money;
}

export interface CreateCustomerInput {
  readonly name: string;
  readonly customerNumber?: string;
  readonly addressName?: string;
  readonly addressLine1?: string;
  readonly addressLine2?: string;
  readonly addressLine3?: string;
  readonly addressLine4?: string;
  readonly phone?: string;
  readonly fax?: string;
  readonly email?: string;
  readonly shippingAddressName?: string;
  readonly shippingAddressLine1?: string;
  readonly shippingAddressLine2?: string;
  readonly shippingAddressLine3?: string;
  readonly shippingAddressLine4?: string;
  readonly shippingPhone?: string;
  readonly shippingFax?: string;
  readonly shippingEmail?: string;
  readonly notes?: string;
  readonly active?: boolean;
  readonly currency: CommodityRef;
  readonly termsGuid?: string | null;
  readonly taxIncluded?: TaxIncludedMode;
  readonly taxOverride?: boolean;
  readonly taxTableGuid?: string | null;
  readonly discount?: Money;
  readonly creditLimit?: Money;
}

export interface UpdateCustomerInput {
  readonly name?: string;
  readonly customerNumber?: string;
  readonly addressName?: string;
  readonly addressLine1?: string;
  readonly addressLine2?: string;
  readonly addressLine3?: string;
  readonly addressLine4?: string;
  readonly phone?: string;
  readonly fax?: string;
  readonly email?: string;
  readonly shippingAddressName?: string;
  readonly shippingAddressLine1?: string;
  readonly shippingAddressLine2?: string;
  readonly shippingAddressLine3?: string;
  readonly shippingAddressLine4?: string;
  readonly shippingPhone?: string;
  readonly shippingFax?: string;
  readonly shippingEmail?: string;
  readonly notes?: string;
  readonly active?: boolean;
  readonly currency?: CommodityRef;
  readonly termsGuid?: string | null;
  readonly taxIncluded?: TaxIncludedMode;
  readonly taxOverride?: boolean;
  readonly taxTableGuid?: string | null;
  readonly discount?: Money;
  readonly creditLimit?: Money;
}

/** One line on an invoice: a `GncEntry` business object. */
export interface XmlInvoiceEntry {
  readonly guid: string;
  readonly invoiceGuid: string;
  readonly date: string;
  readonly description: string;
  readonly action: string;
  readonly notes: string;
  readonly quantity: Money;
  readonly unitPrice: Money;
  readonly incomeAccountGuid: string;
  readonly discount: Money;
  readonly discountType: BusinessEntryDiscountType;
  readonly discountHow: BusinessEntryDiscountHow;
  readonly taxable: boolean;
  readonly taxIncluded: boolean;
  readonly taxTableGuid: string | null;
}

export interface CreateInvoiceEntryInput {
  readonly invoiceGuid: string;
  readonly date: string;
  readonly description: string;
  readonly action?: string;
  readonly notes?: string;
  readonly quantity: Money;
  readonly unitPrice: Money;
  readonly incomeAccountGuid: string;
  readonly discount?: Money;
  readonly discountType?: BusinessEntryDiscountType;
  readonly discountHow?: BusinessEntryDiscountHow;
  readonly taxable?: boolean;
  readonly taxIncluded?: boolean;
  readonly taxTableGuid?: string | null;
}

/**
 * A GnuCash `GncInvoice` business object. `datePosted === null` means it
 * is still a draft -- GnuCash's own distinction between an open and a
 * posted invoice; posting is the one-way action that creates the real
 * receivable/income transaction behind it.
 */
export interface XmlInvoice {
  readonly guid: string;
  readonly invoiceNumber: string;
  /** The owner's guid (customer, job or employee); same value as `ownerGuid`. */
  readonly customerGuid: string;
  /** GnuCash `owner:type`: `gncCustomer`, `gncJob`, `gncEmployee` (or `gncVendor` for bills). */
  readonly ownerType: string;
  readonly ownerGuid: string;
  readonly currency: CommodityRef | null;
  readonly dateOpened: string;
  readonly datePosted: string | null;
  readonly notes: string;
  readonly active: boolean;
  /** GnuCash's `credit_note` KVP slot: a customer credit note reverses posting signs. */
  readonly isCreditNote: boolean;
  readonly postedTransactionGuid: string | null;
  readonly receivableAccountGuid: string | null;
  /** Billing-terms guid referenced by `<invoice:terms>`, or `null`. */
  readonly termsGuid: string | null;
  /** Customer's purchase-order/reference (`<invoice:billing_id>`), or `""`. */
  readonly billingId: string;
  /** The lot created when this invoice was posted (`<invoice:postlot>`), or `null`. */
  readonly postLotGuid: string | null;
  /** GnuCash's `<invoice:billto>` default chargeback project owner, if set. */
  readonly chargebackOwnerType: string | null;
  readonly chargebackOwnerGuid: string | null;
  /** GnuCash's `<invoice:charge-amt>` chargeback amount, if set. */
  readonly chargeAmount: Money | null;
  /** GnuCash's `assoc_uri` document-link slot on the invoice, if set. */
  readonly docLink: string | null;
}

export interface CreateInvoiceInput {
  readonly customerGuid: string;
  readonly invoiceNumber: string;
  readonly dateOpened: string;
  readonly notes?: string;
  readonly currency: CommodityRef;
  readonly termsGuid?: string | null;
  readonly billingId?: string;
  /** Defaults to `gncCustomer`; pass `gncJob`/`gncEmployee` for job invoices and expense vouchers. */
  readonly ownerType?: string;
  readonly creditNote?: boolean;
  readonly active?: boolean;
  readonly docLink?: string | null;
  readonly chargebackOwnerType?: string;
  readonly chargebackOwnerGuid?: string;
  readonly chargeAmount?: Money;
}

/** Draft-only header edits for an open invoice. */
export interface UpdateInvoiceInput {
  readonly invoiceNumber?: string;
  readonly customerGuid?: string;
  readonly dateOpened?: string;
  readonly notes?: string;
  readonly termsGuid?: string | null;
  readonly billingId?: string;
  readonly ownerType?: string;
  readonly creditNote?: boolean;
  readonly active?: boolean;
  readonly docLink?: string | null;
  readonly currency?: CommodityRef;
  readonly chargebackOwnerType?: string | null;
  readonly chargebackOwnerGuid?: string | null;
  readonly chargeAmount?: Money | null;
}

/** Draft-only line edits for an open invoice. */
export interface UpdateInvoiceEntryInput {
  readonly date?: string;
  readonly description?: string;
  readonly action?: string;
  readonly notes?: string;
  readonly quantity?: Money;
  readonly unitPrice?: Money;
  readonly incomeAccountGuid?: string;
  readonly discount?: Money;
  readonly discountType?: BusinessEntryDiscountType;
  readonly discountHow?: BusinessEntryDiscountHow;
  readonly taxable?: boolean;
  readonly taxIncluded?: boolean;
  readonly taxTableGuid?: string | null;
}

/** A GnuCash `GncVendor` business object: who a bill is owed to. */
export interface XmlVendor {
  readonly guid: string;
  readonly name: string;
  readonly vendorNumber: string;
  readonly addressName: string;
  readonly addressLine1: string;
  readonly addressLine2: string;
  readonly addressLine3: string;
  readonly addressLine4: string;
  readonly phone: string;
  readonly fax: string;
  readonly email: string;
  readonly notes: string;
  readonly active: boolean;
  readonly currency: CommodityRef | null;
  readonly termsGuid: string | null;
  readonly taxIncluded: TaxIncludedMode;
  readonly taxOverride: boolean;
  readonly taxTableGuid: string | null;
}

export interface CreateVendorInput {
  readonly name: string;
  readonly vendorNumber?: string;
  readonly addressName?: string;
  readonly addressLine1?: string;
  readonly addressLine2?: string;
  readonly addressLine3?: string;
  readonly addressLine4?: string;
  readonly phone?: string;
  readonly fax?: string;
  readonly email?: string;
  readonly notes?: string;
  readonly active?: boolean;
  readonly currency: CommodityRef;
  readonly termsGuid?: string | null;
  readonly taxIncluded?: TaxIncludedMode;
  readonly taxOverride?: boolean;
  readonly taxTableGuid?: string | null;
}

export interface UpdateVendorInput {
  readonly name?: string;
  readonly vendorNumber?: string;
  readonly addressName?: string;
  readonly addressLine1?: string;
  readonly addressLine2?: string;
  readonly addressLine3?: string;
  readonly addressLine4?: string;
  readonly phone?: string;
  readonly fax?: string;
  readonly email?: string;
  readonly notes?: string;
  readonly active?: boolean;
  readonly currency?: CommodityRef;
  readonly termsGuid?: string | null;
  readonly taxIncluded?: TaxIncludedMode;
  readonly taxOverride?: boolean;
  readonly taxTableGuid?: string | null;
}

/**
 * One line on a bill: also a `GncEntry`, but using its bill-side fields
 * (`entry:bill`/`entry:b-acct`/`entry:b-price`) -- distinct from an
 * invoice line's `entry:invoice`/`entry:i-acct`/`entry:i-price`, even
 * though both share the same XML element.
 */
export interface XmlBillEntry {
  readonly guid: string;
  readonly billGuid: string;
  readonly date: string;
  readonly description: string;
  readonly action: string;
  readonly notes: string;
  readonly quantity: Money;
  readonly unitPrice: Money;
  readonly expenseAccountGuid: string;
  readonly discount: Money;
  readonly discountType: BusinessEntryDiscountType;
  readonly discountHow: BusinessEntryDiscountHow;
  readonly taxable: boolean;
  readonly taxIncluded: boolean;
  readonly taxTableGuid: string | null;
  /** GnuCash's `entry:billable` flag: can this line be charged back to a customer/job? */
  readonly billable: boolean;
  /** GnuCash's `entry:billto` owner (chargeback customer or job), if set. */
  readonly billToOwnerType: string | null;
  readonly billToOwnerGuid: string | null;
  /** Invoice this billable line has been pulled onto (Saldima bookkeeping slot), if any. */
  readonly pulledInvoiceGuid: string | null;
  /** GnuCash entry bill payment type (`entry:b-pay`: CASH or CARD), if set. */
  readonly paymentType: "CASH" | "CARD" | null;
}

export interface CreateBillEntryInput {
  readonly billGuid: string;
  readonly date: string;
  readonly description: string;
  readonly action?: string;
  readonly notes?: string;
  readonly quantity: Money;
  readonly unitPrice: Money;
  readonly expenseAccountGuid: string;
  readonly discount?: Money;
  readonly discountType?: BusinessEntryDiscountType;
  readonly discountHow?: BusinessEntryDiscountHow;
  readonly taxable?: boolean;
  readonly taxIncluded?: boolean;
  readonly taxTableGuid?: string | null;
  readonly billable?: boolean;
  readonly billToOwnerType?: string;
  readonly billToOwnerGuid?: string;
  readonly paymentType?: "CASH" | "CARD" | null;
}

/**
 * A vendor bill: GnuCash stores it as a `gnc:GncInvoice` exactly like a
 * customer invoice, distinguished only by `invoice:owner`'s
 * `owner:type` (`"gncVendor"` here, `"gncCustomer"` for an invoice).
 * `datePosted === null` means it is still a draft; posting is the
 * one-way action that creates the real payable/expense transaction.
 */
export interface XmlBill {
  readonly guid: string;
  readonly billNumber: string;
  /** The owner's guid (vendor, employee or job); same value as `ownerGuid`. */
  readonly vendorGuid: string;
  /** GnuCash `owner:type`: `gncVendor`, `gncEmployee` or `gncJob`. */
  readonly ownerType: string;
  readonly ownerGuid: string;
  readonly currency: CommodityRef | null;
  readonly dateOpened: string;
  readonly datePosted: string | null;
  readonly notes: string;
  readonly active: boolean;
  /** GnuCash's `credit_note` KVP slot: a vendor credit reverses posting signs. */
  readonly isCreditNote: boolean;
  readonly postedTransactionGuid: string | null;
  readonly payableAccountGuid: string | null;
  readonly termsGuid: string | null;
  readonly billingId: string;
  readonly postLotGuid: string | null;
  /** GnuCash's `<invoice:billto>` default chargeback project owner, if set. */
  readonly chargebackOwnerType: string | null;
  readonly chargebackOwnerGuid: string | null;
  /** GnuCash's `<invoice:charge-amt>` chargeback amount, if set. */
  readonly chargeAmount: Money | null;
  /** GnuCash's `assoc_uri` document-link slot on the bill, if set. */
  readonly docLink: string | null;
}

export interface CreateBillInput {
  readonly vendorGuid: string;
  readonly billNumber: string;
  readonly dateOpened: string;
  readonly notes?: string;
  readonly currency: CommodityRef;
  readonly termsGuid?: string | null;
  readonly billingId?: string;
  /** Defaults to `gncVendor`; pass `gncEmployee`/`gncJob` for employee expense vouchers/job bills. */
  readonly ownerType?: string;
  readonly creditNote?: boolean;
  readonly active?: boolean;
  readonly docLink?: string | null;
  readonly chargebackOwnerType?: string;
  readonly chargebackOwnerGuid?: string;
  readonly chargeAmount?: Money;
}

/** Draft-only header edits for an open bill. */
export interface UpdateBillInput {
  readonly billNumber?: string;
  readonly vendorGuid?: string;
  readonly dateOpened?: string;
  readonly notes?: string;
  readonly termsGuid?: string | null;
  readonly billingId?: string;
  readonly ownerType?: string;
  readonly creditNote?: boolean;
  readonly active?: boolean;
  readonly docLink?: string | null;
  readonly currency?: CommodityRef;
  readonly chargebackOwnerType?: string | null;
  readonly chargebackOwnerGuid?: string | null;
  readonly chargeAmount?: Money | null;
}

/** Draft-only line edits for an open bill. */
export interface UpdateBillEntryInput {
  readonly date?: string;
  readonly description?: string;
  readonly action?: string;
  readonly notes?: string;
  readonly quantity?: Money;
  readonly unitPrice?: Money;
  readonly expenseAccountGuid?: string;
  readonly discount?: Money;
  readonly discountType?: BusinessEntryDiscountType;
  readonly discountHow?: BusinessEntryDiscountHow;
  readonly taxable?: boolean;
  readonly taxIncluded?: boolean;
  readonly taxTableGuid?: string | null;
  readonly billable?: boolean;
  readonly billToOwnerType?: string | null;
  readonly billToOwnerGuid?: string | null;
  readonly paymentType?: "CASH" | "CARD" | null;
}

export interface ScrubAccountOptions {
  /** Optional income/expense account for capital gain/loss postings; defaults to Orphaned Gains-<CUR>. */
  readonly gainAccountGuid?: string | null;
}

export interface ScrubAccountResult {
  readonly account_id: string;
  readonly lots_created: number;
  readonly sales_linked: number;
  readonly splits_added: number;
  readonly gains_posted: number;
  readonly total_gain: Money;
  readonly created_lot_ids: readonly string[];
  readonly created_transaction_ids: readonly string[];
  readonly unlinked_sales: number;
}

/** Billing terms (`gnc:GncBillTerm`): due/discount days or a Proximo cutoff/due day. */
export interface XmlBillTerm {
  readonly guid: string;
  readonly name: string;
  readonly description: string;
  readonly invisible: boolean;
  readonly dueDays: number | null;
  readonly discountDays: number | null;
  /** GnuCash's percent rational (e.g. `2/1` = 2%); `null` if no discount. */
  readonly discount: Money | null;
  readonly cutoffDay: number | null;
  readonly dueDay: number | null;
}

export interface CreateBillTermInput {
  readonly name: string;
  readonly description?: string;
  readonly dueDays?: number;
  readonly discountDays?: number;
  readonly discount?: Money;
  readonly cutoffDay?: number;
  readonly dueDay?: number;
}

export interface UpdateBillTermInput {
  readonly name?: string;
  readonly description?: string;
  readonly dueDays?: number;
  readonly discountDays?: number;
  readonly discount?: Money;
  readonly cutoffDay?: number;
  readonly dueDay?: number;
}

export interface XmlTaxTableEntry {
  readonly accountGuid: string;
  /** GnuCash's rational amount: percent value for `PERCENT` (7/1 = 7%), fixed amount for `VALUE`. */
  readonly amount: Money;
  readonly type: "PERCENT" | "VALUE";
}

/** A GnuCash `gnc:GncTaxTable` and its per-account tax entries. */
export interface XmlTaxTable {
  readonly guid: string;
  readonly name: string;
  readonly invisible: boolean;
  readonly entries: readonly XmlTaxTableEntry[];
}

export interface CreateTaxTableInput {
  readonly name: string;
  readonly entries: readonly XmlTaxTableEntry[];
}

export interface UpdateTaxTableInput {
  readonly name?: string;
  readonly entries?: readonly XmlTaxTableEntry[];
}

/** A GnuCash `gnc:GncEmployee` (employee/vendor contact with rate and currency). */
export interface XmlEmployee {
  readonly guid: string;
  readonly username: string;
  readonly employeeId: string;
  readonly addressName: string;
  readonly addressLine1: string;
  readonly addressLine2: string;
  readonly addressLine3: string;
  readonly addressLine4: string;
  readonly phone: string;
  readonly fax: string;
  readonly email: string;
  readonly language: string;
  readonly acl: string;
  readonly active: boolean;
  readonly workday: Money;
  readonly rate: Money;
  readonly currency: CommodityRef | null;
  readonly termsGuid: string | null;
  readonly ccardGuid: string | null;
}

export interface CreateEmployeeInput {
  readonly username: string;
  readonly employeeId?: string;
  readonly addressName?: string;
  readonly addressLine1?: string;
  readonly addressLine2?: string;
  readonly addressLine3?: string;
  readonly addressLine4?: string;
  readonly phone?: string;
  readonly fax?: string;
  readonly email?: string;
  readonly language?: string;
  readonly acl?: string;
  readonly active?: boolean;
  readonly workday?: Money;
  readonly rate?: Money;
  readonly currency: CommodityRef;
  readonly termsGuid?: string | null;
  readonly ccardGuid?: string | null;
}

export interface UpdateEmployeeInput {
  readonly username?: string;
  readonly employeeId?: string;
  readonly addressName?: string;
  readonly addressLine1?: string;
  readonly addressLine2?: string;
  readonly addressLine3?: string;
  readonly addressLine4?: string;
  readonly phone?: string;
  readonly fax?: string;
  readonly email?: string;
  readonly language?: string;
  readonly acl?: string;
  readonly active?: boolean;
  readonly workday?: Money;
  readonly rate?: Money;
  readonly currency?: CommodityRef;
  readonly termsGuid?: string | null;
  readonly ccardGuid?: string | null;
}

/** A GnuCash `gnc:GncJob`, optionally attached to a customer/vendor owner. */
export interface XmlJob {
  readonly guid: string;
  readonly jobNumber: string;
  readonly name: string;
  readonly reference: string;
  readonly ownerType: string;
  readonly ownerGuid: string;
  readonly active: boolean;
  /** GnuCash job Rate (`job-rate` numeric KVP slot), `0` when unset. */
  readonly rate: Money;
}

export interface CreateJobInput {
  readonly jobNumber: string;
  readonly name: string;
  readonly reference?: string;
  readonly ownerType?: string;
  readonly ownerGuid?: string;
  readonly active?: boolean;
  readonly rate?: Money;
}

export interface UpdateJobInput {
  readonly jobNumber?: string;
  readonly name?: string;
  readonly reference?: string;
  readonly ownerType?: string;
  readonly ownerGuid?: string;
  readonly active?: boolean;
  readonly rate?: Money;
}

export interface CreateAccountInput {
  readonly name: string;
  readonly type: string;
  readonly parentGuid: string | null;
  readonly commodity: CommodityRef;
  readonly commodityScu?: number;
  readonly code?: string;
  readonly description?: string;
  readonly notes?: string;
  readonly color?: string;
  readonly hidden?: boolean;
  readonly placeholder?: boolean;
  readonly equityType?: string | null;
  readonly higherBalanceLimit?: Money | null;
  readonly lowerBalanceLimit?: Money | null;
  readonly balanceLimitIncludesSubaccounts?: boolean;
  readonly autoInterestTransfer?: boolean;
  readonly taxRelated?: boolean;
  readonly taxUsCode?: string | null;
  readonly taxUsPayerNameSource?: string | null;
  readonly taxUsCopyNumber?: string | null;
}

export interface UpdateAccountInput {
  readonly name?: string;
  readonly type?: string;
  readonly parentGuid?: string | null;
  readonly code?: string;
  readonly description?: string;
  /** Empty string or null clears the `notes` slot. */
  readonly notes?: string | null;
  /** Empty string or null clears the `color` slot. */
  readonly color?: string | null;
  readonly hidden?: boolean;
  readonly placeholder?: boolean;
  /**
   * Sets (`"opening-balance"` or another GnuCash equity type) or clears
   * (`null`) the account's `equity-type` slot.
   */
  readonly equityType?: string | null;
  /** Sets or clears the `balance-limit/higher-value` numeric frame entry. */
  readonly higherBalanceLimit?: Money | null;
  /** Sets or clears the `balance-limit/lower-value` numeric frame entry. */
  readonly lowerBalanceLimit?: Money | null;
  /** Sets GnuCash's `balance-limit/inlude-sub-accts` boolean frame entry. */
  readonly balanceLimitIncludesSubaccounts?: boolean;
  /** Sets GnuCash's `reconcile-info/auto-interest-transfer` boolean frame entry. */
  readonly autoInterestTransfer?: boolean;
  /**
   * Sets the flat `tax-related` flag independently of the tax code.
   * Passing `taxUsCode` without `taxRelated` keeps the convenience
   * behaviour of setting the flag to true when a code is set; clearing the
   * only remaining tax-US entry clears the flag unless this is passed
   * explicitly.
   */
  readonly taxRelated?: boolean;
  /**
   * Sets (a real TXF code string, e.g. `"N293"`) or clears (`null`) this
   * account's tax-line mapping -- see {@linkcode XmlAccount.taxUsCode}.
   * Other `tax-US` entries (`payer-name-source`, `copy-number`, or any
   * unknown slot desktop GnuCash stores) are preserved.
   */
  readonly taxUsCode?: string | null;
  /** Sets or clears the `tax-US` frame's `payer-name-source` entry. */
  readonly taxUsPayerNameSource?: string | null;
  /** Sets or clears the `tax-US` frame's integer `copy-number` entry. */
  readonly taxUsCopyNumber?: string | null;
}

export interface PostSplitInput {
  readonly accountGuid: string;
  readonly value: Money;
  readonly quantity?: Money;
  readonly memo?: string;
  readonly action?: string;
  readonly reconcileState?: string;
  /** Required when `reconcileState` is `"y"` or `"f"`. */
  readonly reconcileDate?: string;
  /** Optional GnuCash lot assignment (`<split:lot>`), e.g. paying a posted invoice. */
  readonly lotGuid?: string;
  /** GnuCash split type KVP (`<slot:key>split-type</slot:key>`); `"stock-split"` marks a stock split. */
  readonly splitType?: "stock-split";
}

export interface PostTransactionInput {
  readonly currency: CommodityRef;
  /** Full `YYYY-MM-DD HH:MM:SS +ZZZZ` timestamp for both posted and entered. */
  readonly datePosted: string;
  readonly dateEntered: string;
  readonly description: string;
  readonly num?: string;
  readonly notes?: string;
  readonly splits: readonly PostSplitInput[];
}

export interface PostTransactionIds {
  readonly transaction: Guid;
  readonly splits: readonly Guid[];
}

/**
 * One final split on an `updateTransaction` call. Unlike a brand-new
 * `PostSplitInput`, each split carries its own guid so an edit preserves
 * existing split identities (and any reconcile/lot/slot metadata) instead
 * of replacing them. A caller adding a new split supplies a fresh guid.
 */
export interface UpdateTransactionSplitInput {
  readonly splitGuid: Guid;
  readonly accountGuid: string;
  readonly value: Money;
  readonly quantity?: Money;
  readonly memo?: string;
  readonly action?: string;
  readonly reconcileState?: string;
  readonly reconcileDate?: string | null;
  readonly lotGuid?: string | null;
}

/** Fields omitted from {@linkcode GncXmlDocument.updateTransaction} keep their current value. */
export interface UpdateTransactionInput {
  readonly currency?: CommodityRef;
  readonly datePosted?: string;
  readonly dateEntered?: string;
  readonly description?: string;
  readonly num?: string;
  readonly notes?: string;
  /** Replaces the whole split set; omit to edit only transaction-level fields. */
  readonly splits?: readonly UpdateTransactionSplitInput[];
}

/** Optional overrides for {@linkcode GncXmlDocument.reverseTransaction}. */
export interface ReverseTransactionInput {
  /** Full timestamp; defaults to the original transaction's own date-posted. */
  readonly datePosted?: string;
  /** Full timestamp; defaults to the original transaction's own date-entered. */
  readonly dateEntered?: string;
  /** Defaults to the original transaction's own description. */
  readonly description?: string;
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

/** `text()` from book-file.ts returns raw (still-escaped) XML text; decode it. */
function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (match, body) => {
    if (match in ENTITIES) return ENTITIES[match] as string;
    if (body.startsWith("#x") || body.startsWith("#X")) {
      return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    }
    if (body.startsWith("#"))
      return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    return match;
  });
}

/**
 * Keeps `.text` fields consistently stored pre-escaped, matching parsed
 * nodes -- confirmed this session (step D, chasing a real runtime
 * fidelity failure on a transaction description containing a literal
 * `"`) against both the real GnuCash engine's own text-content writer
 * (`libgnucash/backend/xml/sixtp-dom-generators.cpp`'s `text_to_dom_tree`,
 * which calls libxml2's `xmlNodeSetContent` -- escapes only `&`/`<`/`>`
 * in element text content, never `"`/`'`, which libxml2 only escapes
 * inside an *attribute* value) and `fixtures/books/sqlite-fidelity.gnucash`
 * itself (a real desktop-GnuCash-written file with a `"` in one
 * transaction's description, never written as `&quot;`). Escaping `"`/`'`
 * here, as this function previously did, is valid XML but doesn't match
 * what a parsed node's `.text` ever actually contains, so re-escaping an
 * untouched value at `serialize()` time (every scalar field this phase's
 * columnar tables hold, not just ones a caller changed) silently
 * corrupted the exact bytes a book with such a character already had.
 */
function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function decoded(node: XmlNode | undefined): string {
  return decodeXmlEntities(text(node));
}

function nested(
  parent: XmlNode,
  outerTag: string,
  innerTag: string,
): XmlNode | undefined {
  const outer = first(parent, outerTag);
  return outer ? first(outer, innerTag) : undefined;
}

function rationalText(value: Money): string {
  return `${value.num}/${value.denom}`;
}

/** Builds a new leaf/branch node from scratch; children already carry escaped text. */
function node(
  name: string,
  attributes: Record<string, string> = {},
  childrenNodes: XmlNode[] = [],
  leafText = "",
): XmlNode {
  return { name, attributes, children: childrenNodes, text: leafText };
}

function leaf(
  name: string,
  value: string,
  attributes: Record<string, string> = {},
): XmlNode {
  return node(name, attributes, [], escapeXml(value));
}

function guidNode(name: string, guid: string): XmlNode {
  return leaf(name, guid, { type: "guid" });
}

function commodityNode(tag: string, ref: CommodityRef): XmlNode {
  return node(tag, {}, [leaf("cmdty:space", ref.space), leaf("cmdty:id", ref.id)]);
}

function readCommodityRef(parent: XmlNode, tag: string): CommodityRef | null {
  const commodityNode_ = first(parent, tag);
  if (!commodityNode_) return null;
  return {
    space: decoded(first(commodityNode_, "space")),
    id: decoded(first(commodityNode_, "id")),
  };
}

function setCommodityNode(parent: XmlNode, tag: string, ref: CommodityRef): void {
  const existing = first(parent, local(tag));
  const next = commodityNode(tag, ref);
  if (existing) {
    existing.children.splice(0, existing.children.length, ...next.children);
    existing.text = "";
    return;
  }
  parent.children.push(next);
}

function setOrCreateChild(
  parent: XmlNode,
  localName: string,
  build: () => XmlNode,
): XmlNode {
  const existing = first(parent, localName);
  if (existing) return existing;
  const created = build();
  parent.children.push(created);
  return created;
}

function removeChild(parent: XmlNode, child: XmlNode): void {
  const index = parent.children.indexOf(child);
  if (index !== -1) parent.children.splice(index, 1);
}

/**
 * Replaces `parent.children`'s contents in place with `replacement` --
 * `XmlNode.children` is a mutable array behind a `readonly` property, so it
 * can never be reassigned, only spliced.
 */
function replaceChildren(parent: XmlNode, replacement: readonly XmlNode[]): void {
  parent.children.splice(0, parent.children.length, ...replacement);
}

function setLeafText(parent: XmlNode, tag: string, value: string): void {
  const existing = first(parent, local(tag));
  if (existing) {
    existing.children.length = 0;
    existing.text = escapeXml(value);
    return;
  }
  parent.children.push(leaf(tag, value));
}

/** Sets a `ts:date` leaf inside an existing or new wrapper element. */
function setTimestampChild(
  parent: XmlNode,
  wrapperName: string,
  wrapperTag: string,
  value: string,
): void {
  const wrapper = setOrCreateChild(parent, wrapperName, () => node(wrapperTag, {}));
  const existing = first(wrapper, "date");
  if (existing) {
    existing.children.length = 0;
    existing.text = escapeXml(value);
    return;
  }
  wrapper.children.push(leaf("ts:date", value));
}

/** Replaces a guid leaf in place (preserving order) or appends one. */
function setGuidChild(parent: XmlNode, tag: string, guid: string): void {
  const existing = first(parent, local(tag));
  if (!existing) {
    parent.children.push(guidNode(tag, guid));
    return;
  }
  if (existing.attributes.type === "guid") {
    existing.children.length = 0;
    existing.text = escapeXml(guid);
    return;
  }
  const index = parent.children.indexOf(existing);
  if (index !== -1) parent.children[index] = guidNode(tag, guid);
}

/** Sets or removes an optional guid-typed child such as `<invoice:terms>`. */
function setOptionalGuidChild(parent: XmlNode, tag: string, guid: string | null): void {
  if (guid === null) {
    const existing = first(parent, local(tag));
    if (existing) removeChild(parent, existing);
    return;
  }
  setGuidChild(parent, tag, guid);
}

function booleanFlag(value: string): boolean {
  return value === "1" || value === "true" || value === "y";
}

function optionalGuidValue(parent: XmlNode, tag: string): string | null {
  const node_ = first(parent, tag);
  if (!node_) return null;
  return decoded(node_) || node_.attributes.guid || null;
}

function entryDiscountFields(entryNode: XmlNode): {
  discount: Money;
  discountType: BusinessEntryDiscountType;
  discountHow: BusinessEntryDiscountHow;
} {
  const discountNode = first(entryNode, "i-discount");
  const type = decoded(first(entryNode, "i-disc-type"));
  const how = decoded(first(entryNode, "i-disc-how"));
  return {
    discount: discountNode ? rational(text(discountNode)) : money(0n, 100n),
    discountType: type === "AMOUNT" ? "AMOUNT" : "PERCENT",
    discountHow: how === "POSTTAX" ? "POSTTAX" : "PRETAX",
  };
}

interface AddressFieldValues {
  readonly name: string;
  readonly line1: string;
  readonly line2: string;
  readonly line3: string;
  readonly line4: string;
  readonly phone: string;
  readonly fax: string;
  readonly email: string;
}

function readAddressFields(owner: XmlNode, wrapper: string): AddressFieldValues {
  const address = first(owner, wrapper);
  const field = (tag: string): string => (address ? decoded(first(address, tag)) : "");
  return {
    name: field("name"),
    line1: field("addr1"),
    line2: field("addr2"),
    line3: field("addr3"),
    line4: field("addr4"),
    phone: field("phone"),
    fax: field("fax"),
    email: field("email"),
  };
}

function addressNodeChildren(
  fields: {
    readonly [K in keyof AddressFieldValues]?: string | undefined;
  },
): XmlNode[] {
  const pairs: Array<[string, string | undefined]> = [
    ["addr:name", fields.name],
    ["addr:addr1", fields.line1],
    ["addr:addr2", fields.line2],
    ["addr:addr3", fields.line3],
    ["addr:addr4", fields.line4],
    ["addr:phone", fields.phone],
    ["addr:fax", fields.fax],
    ["addr:email", fields.email],
  ];
  return pairs.map(([tag, value]) => leaf(tag, value ?? ""));
}

function parseTaxIncludedMode(
  value: string,
  fallback: TaxIncludedMode = "USEGLOBAL",
): TaxIncludedMode {
  return value === "YES" || value === "NO" || value === "USEGLOBAL" ? value : fallback;
}

/** Reads GnuCash's `credit_note` boolean KVP slot on an invoice/bill node. */
function readCreditNoteSlot(invoiceNode: XmlNode): boolean {
  const slots = first(invoiceNode, "slots");
  if (!slots) return false;
  const slot = findSlot(slots, "credit_note");
  if (!slot) return false;
  const value = decoded(first(slot, "value")).trim().toLowerCase();
  return value === "1" || value === "true" || value === "y";
}

function normalizeDocumentOwnerType(
  value: string | undefined,
  fallback: "gncCustomer" | "gncVendor",
): string {
  return value === "gncCustomer" ||
    value === "gncVendor" ||
    value === "gncEmployee" ||
    value === "gncJob"
    ? value
    : fallback;
}

/** Reads an `<invoice:billto>`/`<entry:billto>` owner child. */
function readOwnerChild(
  parent: XmlNode,
  tag: string,
): { readonly type: string; readonly guid: string } | null {
  const owner = first(parent, tag);
  if (!owner) return null;
  const type = decoded(first(owner, "type"));
  const guid = decoded(first(owner, "id"));
  return guid ? { type: type || "gncCustomer", guid } : null;
}

/** Writes or removes an owner reference (`<*:billto>`) preserving unrelated children. */
function setOptionalOwnerChild(
  parent: XmlNode,
  tag: string,
  type: string | null | undefined,
  guid: string | null | undefined,
  fallbackType: string,
): void {
  if (type === undefined && guid === undefined) return;
  const current = readOwnerChild(parent, tag);
  const nextType = type === undefined ? (current?.type ?? fallbackType) : type;
  const nextGuid = guid === undefined ? (current?.guid ?? "") : guid;
  const existing = first(parent, local(tag));
  if (existing) removeChild(parent, existing);
  if (!nextGuid) return;
  const created = node(tag, { version: "2.0.0" }, [
    leaf("owner:type", nextType || fallbackType),
    guidNode("owner:id", nextGuid),
  ]);
  const owner = first(parent, "owner");
  const insertAt = owner ? parent.children.indexOf(owner) + 1 : parent.children.length;
  parent.children.splice(insertAt, 0, created);
}

/** Writes or removes `<invoice:charge-amt>` (zero/null clears it). */
function setOptionalChargeAmount(
  parent: XmlNode,
  amount: Money | null | undefined,
): void {
  if (amount === undefined) return;
  const existing = first(parent, "charge-amt");
  if (existing) removeChild(parent, existing);
  if (amount === null || amount.num === 0n) return;
  const billto = first(parent, "billto");
  const created = leaf("invoice:charge-amt", rationalText(amount));
  const insertAt = billto
    ? parent.children.indexOf(billto) + 1
    : parent.children.length;
  parent.children.splice(insertAt, 0, created);
}

/** Writes or removes GnuCash's `assoc_uri` document link slot on an invoice/bill. */
function setDocumentDocLink(documentNode: XmlNode, docLink: string | null): void {
  const existingSlots = first(documentNode, "slots");
  if (docLink === null || docLink === "") {
    if (!existingSlots) return;
    const existing = findSlot(existingSlots, "assoc_uri");
    if (existing) removeChild(existingSlots, existing);
    if (existingSlots.children.length === 0) removeChild(documentNode, existingSlots);
    return;
  }
  const slots = existingSlots ?? findOrCreateSlots(documentNode, "invoice");
  setStringSlot(slots, "assoc_uri", docLink);
}

function readEntryPaymentType(entryNode: XmlNode): "CASH" | "CARD" | null {
  const value = decoded(first(entryNode, "b-pay"));
  return value === "CASH" || value === "CARD" ? value : null;
}

function setEntryPaymentType(
  entryNode: XmlNode,
  paymentType: "CASH" | "CARD" | null,
): void {
  const existing = first(entryNode, "b-pay");
  if (paymentType === null) {
    if (existing) removeChild(entryNode, existing);
    return;
  }
  if (existing) {
    setLeafText(entryNode, "entry:b-pay", paymentType);
    return;
  }
  entryNode.children.push(leaf("entry:b-pay", paymentType));
}

function findOrCreateSlots(
  accountOrTransactionOrSplit: XmlNode,
  ownerTag:
    | "act"
    | "trn"
    | "split"
    | "bgt"
    | "book"
    | "sx"
    | "invoice"
    | "cmdty"
    | "entry"
    | "job",
): XmlNode {
  return setOrCreateChild(accountOrTransactionOrSplit, "slots", () =>
    node(`${ownerTag}:slots`),
  );
}

function findSlot(slots: XmlNode, key: string): XmlNode | undefined {
  return children(slots, "slot").find((slot) => decoded(first(slot, "key")) === key);
}

function readStringSlot(owner: XmlNode, key: string): string | null {
  const slots = first(owner, "slots");
  if (!slots) return null;
  const slot = findSlot(slots, key);
  return slot ? decoded(first(slot, "value")) : null;
}

function setStringSlot(slots: XmlNode, key: string, value: string | null): void {
  const existing = findSlot(slots, key);
  if (value === null) {
    if (existing) removeChild(slots, existing);
    return;
  }
  if (existing) {
    setLeafText(existing, "slot:value", value);
    return;
  }
  slots.children.push(
    node("slot", {}, [
      leaf("slot:key", key),
      leaf("slot:value", value, { type: "string" }),
    ]),
  );
}

/** Writes a `guid`-typed transaction/split KVP slot (e.g. GnuCash's `reversed-by`). */
function setGuidSlot(slots: XmlNode, key: string, value: string): void {
  const existing = findSlot(slots, key);
  if (existing) {
    setLeafText(existing, "slot:value", value);
    return;
  }
  slots.children.push(
    node("slot", {}, [
      leaf("slot:key", key),
      leaf("slot:value", value, { type: "guid" }),
    ]),
  );
}

/**
 * Reads a numeric KVP slot directly off a `<*:slots>` node (not its
 * owner): every call site now holds a split's retained `splitSlotsNode`
 * directly, not a node it's attached as a child of, since `SplitTable`
 * columnarizes the rest of what used to be the owning `<trn:split>`.
 */
function readNumericSlotDirect(slots: XmlNode | undefined, key: string): Money | null {
  if (!slots) return null;
  const slot = findSlot(slots, key);
  const valueNode = slot ? first(slot, "value") : undefined;
  return valueNode ? rational(text(valueNode)) : null;
}

function setNumericSlot(slots: XmlNode, key: string, value: Money | null): void {
  const existing = findSlot(slots, key);
  if (value === null) {
    if (existing) removeChild(slots, existing);
    return;
  }
  const valueText = rationalText(value);
  if (existing) {
    setLeafText(existing, "slot:value", valueText);
    return;
  }
  slots.children.push(
    node("slot", {}, [
      leaf("slot:key", key),
      leaf("slot:value", valueText, { type: "numeric" }),
    ]),
  );
}

function setBooleanSlot(slots: XmlNode, key: string, value: boolean): void {
  const existing = children(slots, "slot").find(
    (slot) => decoded(first(slot, "key")) === key,
  );
  if (!value) {
    if (existing) removeChild(slots, existing);
    return;
  }
  if (existing) {
    setLeafText(existing, "slot:value", "true");
    return;
  }
  slots.children.push(
    node("slot", {}, [
      leaf("slot:key", key),
      leaf("slot:value", "true", { type: "string" }),
    ]),
  );
}

function readBooleanSlot(account: XmlNode, key: string): boolean {
  const slots = first(account, "slots");
  if (!slots) return false;
  return children(slots, "slot").some(
    (slot) =>
      decoded(first(slot, "key")) === key && decoded(first(slot, "value")) === "true",
  );
}

/**
 * Desktop GnuCash's own `recurrencePeriodTypeToString`/`FromString`
 * (`libgnucash/engine/Recurrence.cpp`) -- note the spaces, not
 * underscores, in three of these: verified against real GnuCash source.
 */
const PERIOD_TYPE_TO_XML: Record<PeriodType, string> = {
  once: "once",
  day: "day",
  week: "week",
  month: "month",
  end_of_month: "end of month",
  nth_weekday: "nth weekday",
  last_weekday: "last weekday",
  year: "year",
};

const PERIOD_TYPE_FROM_XML: ReadonlyMap<string, PeriodType> = new Map(
  Object.entries(PERIOD_TYPE_TO_XML).map(([internal, xml]) => [
    xml,
    internal as PeriodType,
  ]),
);

/**
 * Builds a `recurrence_to_dom_tree`-shaped node (`Recurrence.cpp`'s real
 * writer, confirmed against `gnc-recurrence-xml-v2.cpp` source): the
 * `version="1.0.0"` attribute and the `recurrence:*` children sit directly
 * on the element named `tag` -- there is no further nesting. Scheduled
 * transactions wrap this in a separate, attribute-less `<sx:schedule>`
 * element (`tag` here is `"gnc:recurrence"`, a child of that wrapper);
 * budgets have no such wrapper at all (`tag` is `"bgt:recurrence"`
 * directly, confirmed against `gnc-budget-xml-v2.cpp`'s
 * `recurrence_to_dom_tree(bgt_recurrence_string, recurrence)` call).
 */
function buildRecurrenceNode(tag: string, recurrence: Recurrence): XmlNode {
  const children_: XmlNode[] = [
    leaf("recurrence:mult", String(recurrence.multiplier)),
    leaf("recurrence:period_type", PERIOD_TYPE_TO_XML[recurrence.periodType]),
    gdateNode("recurrence:start", recurrence.start),
  ];
  if (recurrence.weekendAdjust !== "none") {
    children_.push(leaf("recurrence:weekend_adj", recurrence.weekendAdjust));
  }
  return node(tag, { version: "1.0.0" }, children_);
}

/** Reads a recurrence node built by {@linkcode buildRecurrenceNode} (its caller locates it). */
function readRecurrenceNode(
  recurrenceNode: XmlNode | undefined,
  fallbackStart: string,
): Recurrence {
  const multiplier = recurrenceNode
    ? Number(decoded(first(recurrenceNode, "mult")) || "1")
    : 1;
  const periodTypeXml = recurrenceNode
    ? decoded(first(recurrenceNode, "period_type"))
    : "once";
  const periodType = PERIOD_TYPE_FROM_XML.get(periodTypeXml) ?? "once";
  const start =
    (recurrenceNode ? readGdate(recurrenceNode, "start") : null) ?? fallbackStart;
  const weekendAdjustText = recurrenceNode
    ? decoded(first(recurrenceNode, "weekend_adj"))
    : "";
  const weekendAdjust: WeekendAdjust =
    weekendAdjustText === "back" || weekendAdjustText === "forward"
      ? weekendAdjustText
      : "none";
  return { periodType, multiplier, start, weekendAdjust };
}

function gdateNode(tag: string, date: string): XmlNode {
  return node(tag, {}, [leaf("gdate", date)]);
}

function setGdate(parent: XmlNode, tag: string, date: string): void {
  const wrapper = first(parent, local(tag));
  if (wrapper) {
    setLeafText(wrapper, "gdate", date);
    return;
  }
  parent.children.push(gdateNode(tag, date));
}

function readGdate(parent: XmlNode, tag: string): string | null {
  const wrapper = first(parent, tag);
  if (!wrapper) return null;
  const inner = first(wrapper, "gdate");
  return inner ? decoded(inner) : null;
}

function isIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  try {
    return addDays(value, 0) === value;
  } catch {
    return false;
  }
}

function updateTemplateSplitNode(
  splitNode: XmlNode,
  split: XmlScheduledSplit,
  templateAccountGuid: string,
  currencyFraction: bigint,
): void {
  setLeafText(splitNode, "split:account", templateAccountGuid);
  setLeafText(
    splitNode,
    "split:value",
    rationalText({ num: 0n, denom: currencyFraction }),
  );
  for (const [tag, value] of [
    ["split:memo", split.memo],
    ["split:action", split.action],
  ] as const) {
    const existing = first(splitNode, local(tag));
    if (value === undefined) {
      if (existing) removeChild(splitNode, existing);
    } else if (existing) {
      setLeafText(splitNode, tag, value);
    } else {
      const accountNode = first(splitNode, "account");
      const insertAt = accountNode
        ? splitNode.children.indexOf(accountNode) + 1
        : splitNode.children.length;
      splitNode.children.splice(insertAt, 0, leaf(tag, value));
    }
  }
  const slots = findOrCreateSlots(splitNode, "split");
  const isDebit = split.value.num >= 0n;
  let magnitude: Money = isDebit ? split.value : negateMoney(split.value);
  if (split.formula !== undefined) {
    const evaluated = evaluateScheduledFormula(split.formula);
    magnitude = evaluated.num < 0n ? negateMoney(evaluated) : evaluated;
  }
  const formulaText = split.formula ?? formatMoney(magnitude, magnitude.denom);
  const debitFormula = isDebit ? formulaText : "";
  const creditFormula = isDebit ? "" : formulaText;
  const debitNumeric = isDebit ? rationalText(magnitude) : "0/1";
  const creditNumeric = isDebit ? "0/1" : rationalText(magnitude);
  const entries: ReadonlyArray<{ key: string; type: string; text: string }> = [
    { key: "account", type: "guid", text: split.accountGuid },
    { key: "credit-formula", type: "string", text: creditFormula },
    { key: "credit-numeric", type: "numeric", text: creditNumeric },
    { key: "debit-formula", type: "string", text: debitFormula },
    { key: "debit-numeric", type: "numeric", text: debitNumeric },
  ];
  let frameSlot = children(slots, "slot").find(
    (slot) => decoded(first(slot, "key")) === "sched-xaction",
  );
  if (!frameSlot) {
    frameSlot = node("slot", {}, [
      leaf("slot:key", "sched-xaction"),
      frameSlotValue(entries),
    ]);
    slots.children.push(frameSlot);
    return;
  }
  let frameValue = first(frameSlot, "value");
  if (!frameValue) {
    frameValue = frameSlotValue([]);
    frameSlot.children.push(frameValue);
  }
  for (const entry of entries) {
    setFrameEntry(frameValue, entry.key, entry.type, entry.text);
  }
}

/**
 * The signed amount a scheduled template split will actually post: a
 * formula's evaluated magnitude, carrying the sign of the stored split
 * value (GnuCash's debit/credit formulas are always positive magnitudes).
 */
export function effectiveScheduledSplitValue(split: XmlScheduledSplit): Money {
  if (split.formula === undefined) return split.value;
  const evaluated = evaluateScheduledFormula(split.formula);
  const magnitude = evaluated.num < 0n ? negateMoney(evaluated) : evaluated;
  return split.value.num >= 0n ? magnitude : negateMoney(magnitude);
}

function buildTemplateSplitNode(
  splitId: Guid,
  templateAccountGuid: string,
  split: XmlScheduledSplit,
  currencyFraction: bigint,
): XmlNode {
  const splitNode = node("trn:split", {}, [
    guidNode("split:id", splitId),
    leaf("split:reconciled-state", "n"),
    leaf("split:value", "0/1"),
    leaf("split:quantity", "0/1"),
    guidNode("split:account", templateAccountGuid),
  ]);
  updateTemplateSplitNode(splitNode, split, templateAccountGuid, currencyFraction);
  return splitNode;
}

function setTemplateTransactionDate(
  templateTransactionNode: XmlNode,
  outerTag: "trn:date-posted" | "trn:date-entered",
  date: string,
): void {
  const wrapper = first(templateTransactionNode, local(outerTag));
  if (wrapper) {
    setLeafText(wrapper, "ts:date", gncTimestamp(date));
    return;
  }
  templateTransactionNode.children.push(
    node(outerTag, {}, [leaf("ts:date", gncTimestamp(date))]),
  );
}

/** A KVP frame value: `<slot:value type="frame">` wrapping its own nested `<slot>` entries. */
function frameSlotValue(
  entries: ReadonlyArray<{ key: string; type: string; text: string }>,
): XmlNode {
  return node(
    "slot:value",
    { type: "frame" },
    entries.map((entry) =>
      node("slot", {}, [
        leaf("slot:key", entry.key),
        leaf("slot:value", entry.text, { type: entry.type }),
      ]),
    ),
  );
}

/** Parses a frame's numeric entry as an exact rational, or null when absent/malformed. */
function readFrameMoney(
  owner: XmlNode,
  frameKey: string,
  entryKey: string,
): Money | null {
  const raw = readFrameSlotEntries(owner, frameKey).get(entryKey)?.trim();
  if (!raw) return null;
  try {
    return raw.includes("/") ? rational(raw) : parseDecimal(raw);
  } catch {
    return null;
  }
}

/** Reads a frame's boolean entry (`true`/`1`), false when absent or malformed. */
function readFrameBoolean(owner: XmlNode, frameKey: string, entryKey: string): boolean {
  const raw = readFrameSlotEntries(owner, frameKey).get(entryKey)?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

/**
 * Updates only the named entries inside a KVP frame, preserving unknown
 * entries; removes the frame slot once it has no entries left.
 */
function updateKvpFrame(
  slots: XmlNode,
  frameKey: string,
  changes: ReadonlyArray<{
    readonly key: string;
    readonly type: string;
    readonly value: string | null;
  }>,
): void {
  const existingFrame = findFrameValue(slots, frameKey);
  const hasSet = changes.some((change) => change.value !== null);
  if (!existingFrame && !hasSet) return;
  const frame = existingFrame ?? findOrCreateFrameValue(slots, frameKey);
  for (const change of changes) {
    if (change.value === null) removeFrameEntry(frame, change.key);
    else setFrameEntry(frame, change.key, change.type, change.value);
  }
  pruneEmptyFrameSlot(slots, frameKey);
}

/** Reads a nested KVP frame slot (e.g. `sched-xaction`) as a flat key -> text map. */
function readFrameSlotEntries(owner: XmlNode, frameKey: string): Map<string, string> {
  const entries = new Map<string, string>();
  const slots = first(owner, "slots");
  if (!slots) return entries;
  const frameSlot = children(slots, "slot").find(
    (slot) => decoded(first(slot, "key")) === frameKey,
  );
  const frameValue = frameSlot ? first(frameSlot, "value") : undefined;
  if (!frameValue) return entries;
  for (const entry of children(frameValue, "slot")) {
    const key = decoded(first(entry, "key"));
    const valueNode = first(entry, "value");
    if (key && valueNode) entries.set(key, decoded(valueNode));
  }
  return entries;
}

/** Finds a frame entry's `<slot:value type="frame">` node inside a slots node. */
function findFrameValue(
  slots: XmlNode | undefined,
  frameKey: string,
): XmlNode | undefined {
  if (!slots) return undefined;
  const slot = findSlot(slots, frameKey);
  const value = slot ? first(slot, "value") : undefined;
  return value && value.attributes.type === "frame" ? value : undefined;
}

/** Finds or creates a frame entry's `<slot:value type="frame">` node; repairs malformed existing slots. */
function findOrCreateFrameValue(slots: XmlNode, frameKey: string): XmlNode {
  const existing = findSlot(slots, frameKey);
  if (existing) {
    const value = first(existing, "value");
    if (value && value.attributes.type === "frame") return value;
    removeChild(slots, existing);
  }
  const created = node("slot:value", { type: "frame" });
  slots.children.push(node("slot", {}, [leaf("slot:key", frameKey), created]));
  return created;
}

/** Removes a frame slot once it has no entries left, keeping other slots untouched. */
function pruneEmptyFrameSlot(slots: XmlNode, frameKey: string): void {
  const slot = findSlot(slots, frameKey);
  if (!slot) return;
  const value = first(slot, "value");
  if (
    !value ||
    value.attributes.type !== "frame" ||
    children(value, "slot").length === 0
  ) {
    removeChild(slots, slot);
  }
}

/** Finds one entry's own `<slot>` node (not its parent frame) inside a frame value. */
function findFrameEntry(frame: XmlNode, key: string): XmlNode | undefined {
  return children(frame, "slot").find((slot) => decoded(first(slot, "key")) === key);
}

/**
 * Sets one entry inside an already-located frame value, editing only its own
 * `<slot:value>` leaf when it exists -- the same "find the leaf, don't
 * confuse it with its own parent" discipline `setLeafText` enforces
 * everywhere else, so an update never clobbers the entry's `slot:key`.
 */
function setFrameEntry(frame: XmlNode, key: string, type: string, value: string): void {
  const existing = findFrameEntry(frame, key);
  if (existing) {
    setLeafText(existing, "slot:value", value);
    return;
  }
  frame.children.push(
    node("slot", {}, [leaf("slot:key", key), leaf("slot:value", value, { type })]),
  );
}

/** Sets one frame entry and forces its KVP `type` attribute, even when editing an existing entry. */
function setTypedFrameEntry(
  frame: XmlNode,
  key: string,
  type: string,
  value: string,
): void {
  const existing = findFrameEntry(frame, key);
  if (existing) {
    const valueNode = first(existing, "value");
    if (valueNode) {
      const index = existing.children.indexOf(valueNode);
      if (index !== -1) {
        existing.children[index] = leaf("slot:value", value, { type });
        return;
      }
    }
  }
  setFrameEntry(frame, key, type, value);
}

/** Reads a typed frame entry; returns null when absent. */
function readTypedFrameEntry(
  frame: XmlNode | undefined,
  key: string,
): { readonly text: string; readonly type: string; readonly value: XmlNode } | null {
  if (!frame) return null;
  const entry = findFrameEntry(frame, key);
  const value = entry ? first(entry, "value") : undefined;
  if (!value) return null;
  return { text: decoded(value), type: value.attributes.type ?? "", value };
}

const BOOK_COUNTER_PATHS: Readonly<Record<BookCounterKind, string>> = {
  customer: "gncCustomer",
  vendor: "gncVendor",
  employee: "gncEmployee",
  invoice: "gncInvoice",
  bill: "gncBill",
  expenseVoucher: "gncExpVoucher",
  job: "gncJob",
  order: "gncOrder",
};

function formatCounterValue(format: string, value: number): string {
  if (format === "") return String(value);
  let matched = false;
  const rendered = format.replace(
    /%%|%([#0 +'-]*)([0-9]+)?(?:\.([0-9]+))?(?:l|ll|I64)?([diuxXo])/g,
    (
      match,
      flagsRaw: string,
      widthRaw: string | undefined,
      precisionRaw: string | undefined,
      conversion: string,
    ) => {
      if (match === "%%") return "%";
      matched = true;
      const flags = flagsRaw ?? "";
      const width = widthRaw ? Number(widthRaw) : 0;
      const precision = precisionRaw === undefined ? null : Number(precisionRaw);
      const unsigned = conversion === "u";
      const valueToRender = unsigned ? Math.max(0, value) : value;
      let digits: string;
      if (conversion === "x") digits = (value >>> 0).toString(16);
      else if (conversion === "X") digits = (value >>> 0).toString(16).toUpperCase();
      else if (conversion === "o") digits = (value >>> 0).toString(8);
      else digits = String(valueToRender);
      if (precision !== null && digits.length < precision) {
        digits = digits.padStart(precision, "0");
      }
      let sign = "";
      if (conversion === "d" || conversion === "i") {
        if (value < 0) sign = "-";
        else if (flags.includes("+")) sign = "+";
        else if (flags.includes(" ")) sign = " ";
      }
      const padChar =
        flags.includes("0") && !flags.includes("-") && precision === null ? "0" : " ";
      const totalLength = sign.length + digits.length;
      if (width > totalLength) {
        const padding = padChar.repeat(width - totalLength);
        if (flags.includes("-")) return `${sign}${digits}${padding}`;
        if (padChar === "0") return `${sign}${padding}${digits}`;
        return `${padding}${sign}${digits}`;
      }
      return `${sign}${digits}`;
    },
  );
  return matched ? rendered : format;
}

const MONTH_ABBREVIATIONS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function formatFancyDateValue(fancy: FancyDateFormat, rawDate: string): string {
  const day = rawDate.slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const year = match[1] as string;
  const month = Number(match[2]);
  const date = Number(match[3]);
  const mm = String(month).padStart(2, "0");
  const dd = String(date).padStart(2, "0");
  const shortYear = fancy.years ? year : year.slice(2);
  switch (fancy.format) {
    case "us":
      return `${mm}/${dd}/${shortYear}`;
    case "uk":
      return `${dd}/${mm}/${shortYear}`;
    case "ce":
      return `${dd}.${mm}.${shortYear}`;
    case "iso":
    case "locale":
    case "utc":
      return `${year}-${mm}-${dd}`;
    case "custom":
      return fancy.custom
        .replace(/%%/g, "\u0000")
        .replace(/%[Yy]/g, shortYear)
        .replace(/%B/g, MONTH_NAMES[month - 1] ?? mm)
        .replace(/%b/g, MONTH_ABBREVIATIONS[month - 1] ?? mm)
        .replace(/%m/g, mm)
        .replace(/%d/g, dd)
        .replace(/%e/g, String(date))
        .split(String.fromCharCode(0))
        .join("%");
    default:
      return `${year}-${mm}-${dd}`;
  }
}

function removeFrameEntry(frame: XmlNode, key: string): void {
  const existing = findFrameEntry(frame, key);
  if (existing) removeChild(frame, existing);
}

/** Every Saldima-owned slot key lives under this prefix -- see {@linkcode XmlStatement}. */
const STATEMENT_SLOT_PREFIX = "saldima/statement/";

function statementSlotKey(guid: string): string {
  return `${STATEMENT_SLOT_PREFIX}${guid}`;
}

/**
 * A top-level (not frame-nested) transaction slot tagging which
 * {@linkcode XmlStatement} a transaction was imported under -- see
 * {@linkcode GncXmlDocument.setTransactionStatementGuid}. Deliberately
 * outside `STATEMENT_SLOT_PREFIX`, which namespaces slots stored on an
 * *account*, not a transaction.
 */
const STATEMENT_GUID_SLOT_KEY = "saldima/statement-guid";

/**
 * A top-level transaction slot recording the id of the SimpleFIN
 * transaction a transaction was imported from -- see
 * {@linkcode GncXmlDocument.setTransactionSimplefinId}. Same shape as
 * `STATEMENT_GUID_SLOT_KEY`; not a real GnuCash concept.
 */
const SIMPLEFIN_ID_SLOT_KEY = "saldima/simplefin-id";

/**
 * Desktop GnuCash's real `book_closing` transaction KVP slot
 * (`xaccTransSetIsClosingTxn`, INT64 `1`). Legacy reports use a description
 * convention instead, but modern/multicolumn reports and the Close Book
 * tool use this slot, so Saldima writes exactly it.
 */
const BOOK_CLOSING_SLOT_KEY = "book_closing";

/**
 * The direct children of a `<gnc:account>` node that {@linkcode AccountTable}
 * stores as columns (the rest -- `<act:slots>`, `<act:lots>`, and anything
 * else this engine never modelled -- are kept as a retained, untouched XML
 * fragment; see {@linkcode GncXmlDocument}'s own module doc).
 */
const ACCOUNT_SCALAR_LOCAL_NAMES = new Set([
  "name",
  "id",
  "type",
  "commodity",
  "commodity-scu",
  "parent",
  "code",
  "description",
]);

/**
 * The direct children of a `<gnc:commodity>` node that
 * {@linkcode CommodityTable} stores as columns (`<cmdty:get_quotes>`,
 * `<cmdty:quote_source>`, `<cmdty:quote_tz>`, `<cmdty:xcode>` and anything
 * else are kept as a retained, untouched XML fragment).
 */
const COMMODITY_SCALAR_LOCAL_NAMES = new Set(["space", "id", "name", "fraction"]);

/**
 * One position in an account's or commodity's original child order: either
 * one of its columnarized scalar fields (by local name, e.g. `"code"`), or a
 * retained "extra" `XmlNode` this engine never modelled (`<act:slots>`,
 * `<act:lots>`, `<act:non-standard-scu>`, `<cmdty:xcode>`, `<cmdty:slots>`,
 * and so on). Real GnuCash writers interleave these -- confirmed against
 * `fixtures/books/sqlite-fidelity.gnucash`, where an account's real order is
 * `name, id, type, commodity, commodity-scu, [non-standard-scu], [code],
 * [description], [slots], [parent], [lots]` and a commodity's is `space, id,
 * [name], [xcode], [fraction], [get_quotes], [quote_source], [quote_tz],
 * [slots]` -- so "columnarize every scalar, then append every extra" is not
 * enough to round-trip a real file byte-for-byte; each account/commodity
 * keeps its own order of these instead.
 */
type ChildSlot = { readonly scalar: string } | { readonly extra: XmlNode };

/**
 * Splits `parent.children` into a {@linkcode ChildSlot} order (recording,
 * for each child, whether it's a named scalar in `scalarNames` -- only its
 * first occurrence; a repeat is kept as a literal extra, same as `first()`
 * already only ever reading the first one -- or a retained extra node) and
 * the flat list of extra nodes alone (what the node's `.children` gets
 * truncated to). Called once per account/commodity during streamed parsing finalization.
 */
function buildChildOrder(
  parent: XmlNode,
  scalarNames: ReadonlySet<string>,
): { order: ChildSlot[]; extras: XmlNode[] } {
  const order: ChildSlot[] = [];
  const extras: XmlNode[] = [];
  const seen = new Set<string>();
  for (const child of parent.children) {
    const tag = local(child.name);
    if (scalarNames.has(tag) && !seen.has(tag)) {
      order.push({ scalar: tag });
      seen.add(tag);
    } else {
      order.push({ extra: child });
      extras.push(child);
    }
  }
  return { order, extras };
}

/**
 * A live, mutable GnuCash XML book. Known objects (accounts, transactions,
 * splits) are read from and written back to their own element in the parsed
 * tree; everything else in the document is left untouched.
 *
 * Accounts and commodities are the exception: their scalar fields (the ones
 * {@linkcode XmlAccount}/{@linkcode XmlCommodity} expose) are columnarized
 * into {@linkcode AccountTable}/{@linkcode CommodityTable} rather than kept
 * as XML leaves, to avoid retaining a full generic-DOM node per scalar field
 * for a book's entire lifetime (the memory problem this phase of work
 * fixes). Each account/commodity's OTHER content -- `<act:slots>`,
 * `<act:lots>`, unmodelled `<cmdty:*>` fields -- is kept exactly as parsed,
 * reusing the very same `XmlNode` object, just with its `.children` array
 * truncated (once, during streamed parsing finalization) to hold only those
 * extras; the existing slot-reading/writing helpers (`findOrCreateSlots`,
 * `readBooleanSlot`, etc.) keep working against it unchanged, since they
 * already just search for a child by local name regardless of what else is
 * present. A separate {@linkcode ChildSlot} order per account/commodity
 * (`accountOrder`/`commodityOrder`) remembers exactly where each scalar
 * field and each extra sat among the others; `serialize()` temporarily
 * rebuilds each tracked account's/commodity's full `.children` by walking
 * that order (substituting the live columnar value for each scalar slot)
 * only for the duration of that call, then restores the truncated form --
 * so no extra memory is retained between calls.
 */
export class GncXmlDocument {
  private readonly root: XmlNode;
  private readonly book: XmlNode;
  private readonly accountTable = new AccountTable();
  private readonly commodityTable = new CommodityTable();
  private readonly accountNodes = new Map<string, XmlNode>();
  /** Each account's original scalar-field/extra order -- see {@linkcode ChildSlot}. */
  private readonly accountOrder = new Map<string, ChildSlot[]>();
  /** Parallel to `commodityTable`: `commodityNodes[index]` is that row's retained-extras node. */
  private readonly commodityNodes: XmlNode[] = [];
  /** Parallel to `commodityTable`/`commodityNodes`: that row's original order -- see {@linkcode ChildSlot}. */
  private readonly commodityOrder: ChildSlot[][] = [];
  private readonly transactionTable = new TransactionTable();
  private readonly splitTable = new SplitTable();
  /** Parallel to `transactionTable`: `transactionNode[index]` is that row's retained-extras node. */
  private readonly transactionNode: XmlNode[] = [];
  /** Parallel to `transactionTable`: whether the original had a `<trn:splits>` wrapper. */
  private readonly transactionSplitsWrapped: boolean[] = [];
  /**
   * Parallel to `transactionTable`: each transaction's own split rows are
   * always a contiguous range in `SplitTable` (splits are only appended as a
   * whole transaction, never added to or removed from an existing one), so
   * storing `start` + `count` per transaction replaces 102k JS arrays and
   * 256k boxed number slots with two dense 32-bit columns.
   */
  private readonly transactionSplitStart = new Uint32Column();
  private readonly transactionSplitCount = new Uint32Column();
  /** Transaction index ranges represented by `#transactions` anchors in `book.children`. */
  private transactionRuns = new Map<XmlNode, { start: number; end: number }>();
  /**
   * Sparse, keyed by `splitTable` row index -- most splits have neither, so
   * these three maps stay empty for a book like `gronewald-gl-full.gnucash`
   * (256,232 splits, zero lots, zero split-level slots).
   */
  private readonly splitLotNode = new Map<number, XmlNode>();
  private readonly splitSlotsNode = new Map<number, XmlNode>();
  private readonly splitOtherExtras = new Map<number, XmlNode[]>();
  /**
   * Built wholesale by the streaming XML parser's finalization pass (via
   * `AccountBalanceIndex.builder`'s
   * incremental compact builder, never by calling `recordSplit` once per split --
   * see that method's own doc for why), then kept in sync incrementally
   * by `postTransaction`/`deleteTransaction`/`voidTransaction`/
   * `unvoidTransaction`. Serves only `accountBalanceAsOf` -- the "just
   * need a total" call sites (`get_account_balance` and friends), not
   * `transactions()`/`accounts()`, which still read every split fresh.
   */
  private accountBalanceIndex = new AccountBalanceIndex();
  /**
   * Built wholesale by the streaming XML parser's finalization pass (via
   * `TransactionDateIndex.builder`,
   * the same reason `accountBalanceIndex` above
   * uses its own builder), then kept in sync incrementally by
   * `postTransaction`/`deleteTransaction`. Serves `transactionsMatching` --
   * the list-shaped call sites (Journal/register, Transaction Report/GL
   * export, Cash Flow Statement, QIF/CSV register export, reconcile,
   * bank-import duplicate detection) that need actual transactions back,
   * not just a total. Unlike `accountBalanceIndex`, `voidTransaction`/
   * `unvoidTransaction` never touch this: voiding zeroes a split's value in
   * place without moving its date, guid, or account (confirmed by reading
   * both mutators), so a voided transaction keeps its exact position here.
   */
  private transactionIndex = new TransactionDateIndex();
  private readonly customerNodes = new Map<string, XmlNode>();
  private readonly billTermNodes = new Map<string, XmlNode>();
  private readonly taxTableNodes = new Map<string, XmlNode>();
  private readonly employeeNodes = new Map<string, XmlNode>();
  private readonly jobNodes = new Map<string, XmlNode>();
  private readonly invoiceNodes = new Map<string, XmlNode>();
  private readonly vendorNodes = new Map<string, XmlNode>();
  private readonly scheduledTransactionNodes = new Map<string, XmlNode>();
  private readonly budgetNodes = new Map<string, XmlNode>();
  private readonly priceNodes = new Map<string, XmlNode>();

  protected constructor() {
    const shellRoot = node("#document");
    const v2 = node("gnc-v2");
    const shellBook = node("gnc:book");
    shellRoot.children.push(v2);
    this.root = shellRoot;
    this.book = shellBook;
  }

  /**
   * Hook for storage backends that only implement a subset of the book
   * model (the Book DO's SQLite large-book mode, which stores a plain
   * ledger rather than rich business/scheduled/budget objects). The
   * default in-memory document supports everything; a constrained
   * subclass overrides this to refuse mutations it cannot persist.
   */
  protected assertRichFeature(_feature: string): void {}

  private static emptyDocument(): GncXmlDocument {
    return new GncXmlDocument();
  }

  static parse(xml: string): GncXmlDocument {
    return GncXmlDocument.parseChunks([xml]);
  }

  /**
   * Streams GnuCash XML chunks directly into the compact columnar tables,
   * without building a full DOM or requiring the whole XML text to be held
   * in memory. Unmodelled elements/slots/lots are captured as small
   * `XmlNode` subtrees on demand; transactions with no retained extras keep
   * no XML node at all (only a single `#transactions` anchor in
   * `book.children` per contiguous run).
   */
  static parseChunks(chunks: Iterable<string>): GncXmlDocument {
    const document = GncXmlDocument.emptyDocument();
    const { parser, finish } = document.createXmlStreamProcessor();
    for (const chunk of chunks) parser.feed(chunk);
    parser.end();
    finish();
    return document;
  }

  static async parseAsyncChunks(
    chunks: AsyncIterable<string>,
  ): Promise<GncXmlDocument> {
    const document = GncXmlDocument.emptyDocument();
    const { parser, finish } = document.createXmlStreamProcessor();
    for await (const chunk of chunks) parser.feed(chunk);
    parser.end();
    finish();
    return document;
  }

  private createXmlStreamProcessor(): {
    parser: StreamingXmlParser;
    finish: () => void;
  } {
    const root = this.root;
    const v2 = root.children[0] as XmlNode;
    const book = this.book;
    let foundBook = false;
    let inV2 = false;
    let inBook = false;

    const captureStack: XmlNode[] = [];
    let captureTarget: "root" | "v2" | "book" | "tx-extra" | "split-extra" | null =
      null;

    let inTx = false;
    let txAttributes: Record<string, string> | null = null;
    let txGuid = "";
    let txNum = "";
    let txDescription = "";
    let txDatePosted = "";
    let txDateEntered = "";
    let txCurrencySpace = "";
    let txCurrencyId = "";
    let txHasCurrency = false;
    let txCurrencySpaceSeen = false;
    let txCurrencyIdSeen = false;
    let txDatePostedSeen = false;
    let txDateEnteredSeen = false;
    let txSeenMask = 0;
    let txExtras: XmlNode[] | null = null;
    let txSplitsWrapped = false;
    let inSplitsWrapper = false;
    let txContainer: "currency" | "date-posted" | "date-entered" | null = null;
    let txSplitCount = 0;
    const txAccountGuids: string[] = [];
    let currentTxRun: { anchor: XmlNode; start: number; end: number } | null = null;
    const transactionRuns = new Map<XmlNode, { start: number; end: number }>();

    let inSplit = false;
    let splitGuid = "";
    let splitMemo = "";
    let splitAction = "";
    let splitState = "";
    let splitReconcileDate: string | null = null;
    let splitReconcileSeen = false;
    let splitValueText = "";
    let splitQuantityText = "";
    let splitAccountGuid = "";
    let splitContainer: "reconcile-date" | null = null;
    let splitSeenMask = 0;
    let splitLot: XmlNode | undefined;
    let splitSlots: XmlNode | undefined;
    let splitOther: XmlNode[] | null = null;

    let pendingKind: "tx" | "split" | null = null;
    let pendingField = "";
    let pendingText = "";

    const balanceBuilder = AccountBalanceIndex.builder();
    const dateBuilder = TransactionDateIndex.builder();

    const startCapture = (
      name: string,
      attributes: Record<string, string>,
      target: "root" | "v2" | "book" | "tx-extra" | "split-extra",
    ): void => {
      captureTarget = target;
      const captured = node(name, attributes);
      captureStack.push(captured);
    };

    const finishCapture = (captured: XmlNode): void => {
      const target = captureTarget;
      captureTarget = null;
      if (target === "tx-extra") {
        if (!txExtras) txExtras = [];
        txExtras.push(captured);
      } else if (target === "split-extra") {
        const tag = local(captured.name);
        if (tag === "lot" && splitLot === undefined) splitLot = captured;
        else if (tag === "slots" && splitSlots === undefined) splitSlots = captured;
        else {
          if (!splitOther) splitOther = [];
          splitOther.push(captured);
        }
      } else if (target === "v2") {
        v2.children.push(captured);
      } else if (target === "book") {
        book.children.push(captured);
        currentTxRun = null;
      } else if (target === "root") {
        root.children.push(captured);
      }
    };

    const ensureTxRun = (): { anchor: XmlNode; start: number; end: number } => {
      if (currentTxRun) return currentTxRun;
      const anchor = node("#transactions");
      const run = { anchor, start: -1, end: -1 };
      book.children.push(anchor);
      transactionRuns.set(anchor, run);
      currentTxRun = run;
      return run;
    };

    const beginSplit = (): void => {
      inSplit = true;
      splitGuid = "";
      splitMemo = "";
      splitAction = "";
      splitState = "";
      splitReconcileDate = null;
      splitReconcileSeen = false;
      splitValueText = "";
      splitQuantityText = "";
      splitAccountGuid = "";
      splitContainer = null;
      splitSeenMask = 0;
      splitLot = undefined;
      splitSlots = undefined;
      splitOther = null;
    };

    const finishSplit = (): void => {
      const value = rational(splitValueText);
      const quantity = splitQuantityText ? rational(splitQuantityText) : value;
      const splitIndex = this.splitTable.push({
        guid: splitGuid,
        accountGuid: splitAccountGuid,
        memo: splitMemo,
        action: splitAction,
        reconcileState: splitState || "n",
        reconcileDate: splitReconcileDate,
        value,
        quantity,
      });
      if (splitLot) this.splitLotNode.set(splitIndex, splitLot);
      if (splitSlots) this.splitSlotsNode.set(splitIndex, splitSlots);
      if (splitOther) this.splitOtherExtras.set(splitIndex, splitOther);
      txAccountGuids.push(splitAccountGuid);
      balanceBuilder.add(
        splitAccountGuid,
        splitIndex,
        txDatePosted.slice(0, 10),
        value,
      );
      txSplitCount += 1;
      inSplit = false;
    };

    const finishTx = (): void => {
      const guid = txGuid;
      const accountGuids = txAccountGuids.slice();
      const extras = txExtras ?? [];
      const attributes = txAttributes;
      const wrapped = txSplitsWrapped;
      const splitCount = txSplitCount;
      inTx = false;
      txContainer = null;
      inSplitsWrapper = false;
      if (!guid) return;
      const run = ensureTxRun();
      const record: TransactionRecord = {
        guid,
        currency: txHasCurrency ? { space: txCurrencySpace, id: txCurrencyId } : null,
        num: txNum,
        datePosted: txDatePosted,
        dateEntered: txDateEntered,
        description: txDescription,
      };
      const txIndex = this.transactionTable.push(record);
      if (run.start === -1) run.start = txIndex;
      run.end = txIndex;
      const splitStart = this.splitTable.size - splitCount;
      this.transactionSplitStart.push(splitStart);
      this.transactionSplitCount.push(splitCount);
      this.transactionSplitsWrapped[txIndex] = wrapped;
      if (extras.length > 0 || attributes !== null) {
        this.transactionNode[txIndex] = node(
          "gnc:transaction",
          attributes ?? { version: "2.0.0" },
          extras,
        );
      }
      dateBuilder.add(txIndex, guid, txDatePosted, accountGuids);
    };

    const handler = {
      open: (
        name: string,
        xml: string,
        attributeStart: number,
        attributeEnd: number,
        selfClosing: boolean,
      ): void => {
        if (captureStack.length > 0) {
          const child = node(
            name,
            parseXmlAttributes(xml, attributeStart, attributeEnd),
          );
          const parent = captureStack[captureStack.length - 1] as XmlNode;
          parent.children.push(child);
          void selfClosing;
          captureStack.push(child);
          return;
        }
        if (pendingKind !== null) {
          // Scalar fields are leaves; anything nested is retained as part of
          // the enclosing unknown fragment only when actually encountered.
          return;
        }
        if (inSplit) {
          if (name === "split:reconcile-date") {
            splitContainer = "reconcile-date";
            return;
          }
          if (
            name === "split:id" ||
            name === "split:memo" ||
            name === "split:action" ||
            name === "split:reconciled-state" ||
            name === "split:value" ||
            name === "split:quantity" ||
            name === "split:account"
          ) {
            const field = name.slice("split:".length);
            let bit = 0;
            switch (field) {
              case "id":
                bit = 1;
                break;
              case "memo":
                bit = 2;
                break;
              case "action":
                bit = 4;
                break;
              case "reconciled-state":
                bit = 8;
                break;
              case "value":
                bit = 16;
                break;
              case "quantity":
                bit = 32;
                break;
              case "account":
                bit = 64;
                break;
            }
            if ((splitSeenMask & bit) !== 0) {
              startCapture(
                name,
                parseXmlAttributes(xml, attributeStart, attributeEnd),
                "split-extra",
              );
            } else {
              splitSeenMask |= bit;
              pendingKind = "split";
              pendingField = field;
              pendingText = "";
            }
            return;
          }
          if (name === "ts:date" && splitContainer === "reconcile-date") {
            if (splitReconcileSeen) {
              // First ts:date wins, matching parseXml's nested()/first().
              return;
            }
            splitReconcileSeen = true;
            pendingKind = "split";
            pendingField = "reconcileDate";
            pendingText = "";
            return;
          }
          startCapture(
            name,
            parseXmlAttributes(xml, attributeStart, attributeEnd),
            "split-extra",
          );
          return;
        }
        if (inTx) {
          if (name === "trn:currency") {
            txHasCurrency = true;
            txContainer = "currency";
            return;
          }
          if (name === "trn:date-posted") {
            txContainer = "date-posted";
            return;
          }
          if (name === "trn:date-entered") {
            txContainer = "date-entered";
            return;
          }
          if (name === "trn:splits") {
            txSplitsWrapped = true;
            inSplitsWrapper = true;
            return;
          }
          if (name === "trn:split") {
            if (txSplitsWrapped && !inSplitsWrapper) {
              startCapture(
                name,
                parseXmlAttributes(xml, attributeStart, attributeEnd),
                "tx-extra",
              );
            } else {
              beginSplit();
            }
            return;
          }
          if (name === "trn:id" || name === "trn:num" || name === "trn:description") {
            const field = name.slice("trn:".length);
            let bit = 0;
            switch (field) {
              case "id":
                bit = 1;
                break;
              case "num":
                bit = 2;
                break;
              case "description":
                bit = 4;
                break;
            }
            if ((txSeenMask & bit) !== 0) {
              startCapture(
                name,
                parseXmlAttributes(xml, attributeStart, attributeEnd),
                "tx-extra",
              );
            } else {
              txSeenMask |= bit;
              pendingKind = "tx";
              pendingField = field;
              pendingText = "";
            }
            return;
          }
          if (
            txContainer === "currency" &&
            (name === "cmdty:space" || name === "cmdty:id")
          ) {
            if (name === "cmdty:space") {
              if (!txCurrencySpaceSeen) {
                txCurrencySpaceSeen = true;
                pendingKind = "tx";
                pendingField = "currencySpace";
                pendingText = "";
              }
            } else if (!txCurrencyIdSeen) {
              txCurrencyIdSeen = true;
              pendingKind = "tx";
              pendingField = "currencyId";
              pendingText = "";
            }
            return;
          }
          if (
            name === "ts:date" &&
            (txContainer === "date-posted" || txContainer === "date-entered")
          ) {
            if (txContainer === "date-posted") {
              if (!txDatePostedSeen) {
                txDatePostedSeen = true;
                pendingKind = "tx";
                pendingField = "datePosted";
                pendingText = "";
              }
            } else if (!txDateEnteredSeen) {
              txDateEnteredSeen = true;
              pendingKind = "tx";
              pendingField = "dateEntered";
              pendingText = "";
            }
            return;
          }
          startCapture(
            name,
            parseXmlAttributes(xml, attributeStart, attributeEnd),
            "tx-extra",
          );
          return;
        }
        if (inBook) {
          if (name === "gnc:transaction") {
            inTx = true;
            txAttributes = isStandardTransactionVersion(
              xml,
              attributeStart,
              attributeEnd,
            )
              ? null
              : parseXmlAttributes(xml, attributeStart, attributeEnd);
            txGuid = "";
            txNum = "";
            txDescription = "";
            txDatePosted = "";
            txDateEntered = "";
            txCurrencySpace = "";
            txCurrencyId = "";
            txHasCurrency = false;
            txCurrencySpaceSeen = false;
            txCurrencyIdSeen = false;
            txDatePostedSeen = false;
            txDateEnteredSeen = false;
            txSeenMask = 0;
            txExtras = null;
            txSplitsWrapped = false;
            inSplitsWrapper = false;
            txContainer = null;
            txSplitCount = 0;
            txAccountGuids.length = 0;
            return;
          }
          startCapture(
            name,
            parseXmlAttributes(xml, attributeStart, attributeEnd),
            "book",
          );
          return;
        }
        if (inV2) {
          if (name === "gnc:book") {
            (book as unknown as { attributes: Record<string, string> }).attributes =
              parseXmlAttributes(xml, attributeStart, attributeEnd);
            v2.children.push(book);
            inBook = true;
            foundBook = true;
            return;
          }
          startCapture(
            name,
            parseXmlAttributes(xml, attributeStart, attributeEnd),
            "v2",
          );
          return;
        }
        if (name === "gnc-v2") {
          (v2 as unknown as { attributes: Record<string, string> }).attributes =
            parseXmlAttributes(xml, attributeStart, attributeEnd);
          inV2 = true;
          return;
        }
        startCapture(
          name,
          parseXmlAttributes(xml, attributeStart, attributeEnd),
          "root",
        );
      },
      close: (name: string): void => {
        if (captureStack.length > 0) {
          const captured = captureStack.pop() as XmlNode;
          if (captureStack.length === 0) finishCapture(captured);
          return;
        }
        if (pendingKind !== null) {
          const value = decodeXmlEntities(pendingText.trim());
          if (pendingKind === "tx") {
            switch (pendingField) {
              case "id":
                txGuid = value;
                break;
              case "num":
                txNum = value;
                break;
              case "description":
                txDescription = value;
                break;
              case "currencySpace":
                txCurrencySpace = value;
                break;
              case "currencyId":
                txCurrencyId = value;
                break;
              case "datePosted":
                txDatePosted = value;
                break;
              case "dateEntered":
                txDateEntered = value;
                break;
            }
            if (name === "trn:date-posted" || name === "trn:date-entered") {
              txContainer = null;
            } else if (name === "trn:currency") {
              txContainer = null;
            }
          } else {
            switch (pendingField) {
              case "id":
                splitGuid = value;
                break;
              case "memo":
                splitMemo = value;
                break;
              case "action":
                splitAction = value;
                break;
              case "reconciled-state":
                splitState = value;
                break;
              case "value":
                splitValueText = value;
                break;
              case "quantity":
                splitQuantityText = value;
                break;
              case "account":
                splitAccountGuid = value;
                break;
              case "reconcileDate":
                splitReconcileDate = value;
                break;
            }
            if (name === "split:reconcile-date") splitContainer = null;
          }
          pendingKind = null;
          pendingField = "";
          pendingText = "";
          return;
        }
        if (inSplit) {
          if (name === "split:reconcile-date") {
            splitContainer = null;
            return;
          }
          if (name === "trn:split") {
            finishSplit();
            return;
          }
          return;
        }
        if (inTx) {
          if (name === "trn:splits") {
            inSplitsWrapper = false;
            return;
          }
          if (
            name === "trn:currency" ||
            name === "trn:date-posted" ||
            name === "trn:date-entered"
          ) {
            txContainer = null;
            return;
          }
          if (name === "gnc:transaction") {
            finishTx();
            return;
          }
          return;
        }
        if (name === "gnc:book") {
          inBook = false;
          return;
        }
        if (name === "gnc-v2") {
          inV2 = false;
          return;
        }
      },
      text: (xml: string, start: number, end: number): void => {
        if (captureStack.length > 0) {
          const current = captureStack[captureStack.length - 1] as XmlNode;
          current.text += xml.slice(start, end);
        } else if (pendingKind !== null) {
          pendingText += xml.slice(start, end);
        }
      },
    };

    const parser = new StreamingXmlParser(handler);
    return {
      parser,
      finish: () => {
        if (!foundBook) throw new BookFormatError("missing gnc:book");
        this.transactionRuns = transactionRuns;
        this.accountBalanceIndex = balanceBuilder.finish();
        this.transactionIndex = dateBuilder.finish();
        this.finalizeStreamedBook();
      },
    };
  }

  private finalizeStreamedBook(): void {
    for (const commodityNode_ of children(this.book, "commodity")) {
      this.commodityNodes.push(commodityNode_);
      this.commodityTable.push(this.readCommodityScalars(commodityNode_));
      const { order, extras } = buildChildOrder(
        commodityNode_,
        COMMODITY_SCALAR_LOCAL_NAMES,
      );
      this.commodityOrder.push(order);
      replaceChildren(commodityNode_, extras);
    }
    for (const accountNode of children(this.book, "account")) {
      const guid = decoded(first(accountNode, "id"));
      if (!guid) continue;
      this.accountNodes.set(guid, accountNode);
      this.accountTable.push(this.readAccountScalars(accountNode));
      const { order, extras } = buildChildOrder(
        accountNode,
        ACCOUNT_SCALAR_LOCAL_NAMES,
      );
      this.accountOrder.set(guid, order);
      replaceChildren(accountNode, extras);
    }
    for (const customerNode of children(this.book, "GncCustomer")) {
      const guid = decoded(first(customerNode, "guid"));
      if (guid) this.customerNodes.set(guid, customerNode);
    }
    for (const billTermNode of children(this.book, "GncBillTerm")) {
      const guid = decoded(first(billTermNode, "guid"));
      if (guid) this.billTermNodes.set(guid, billTermNode);
    }
    for (const taxTableNode of children(this.book, "GncTaxTable")) {
      const guid = decoded(first(taxTableNode, "guid"));
      if (guid) this.taxTableNodes.set(guid, taxTableNode);
    }
    for (const employeeNode of children(this.book, "GncEmployee")) {
      const guid = decoded(first(employeeNode, "guid"));
      if (guid) this.employeeNodes.set(guid, employeeNode);
    }
    for (const jobNode of children(this.book, "GncJob")) {
      const guid = decoded(first(jobNode, "guid"));
      if (guid) this.jobNodes.set(guid, jobNode);
    }
    for (const invoiceNode of children(this.book, "GncInvoice")) {
      const guid = decoded(first(invoiceNode, "guid"));
      if (guid) this.invoiceNodes.set(guid, invoiceNode);
    }
    for (const vendorNode of children(this.book, "GncVendor")) {
      const guid = decoded(first(vendorNode, "guid"));
      if (guid) this.vendorNodes.set(guid, vendorNode);
    }
    for (const sxNode of children(this.book, "schedxaction")) {
      const guid = decoded(first(sxNode, "id"));
      if (guid) this.scheduledTransactionNodes.set(guid, sxNode);
    }
    for (const budgetNode of children(this.book, "budget")) {
      const guid = decoded(first(budgetNode, "id"));
      if (guid) this.budgetNodes.set(guid, budgetNode);
    }
    const pricedbNode = first(this.book, "pricedb");
    if (pricedbNode) {
      for (const priceNode of children(pricedbNode, "price")) {
        const guid = decoded(first(priceNode, "id"));
        if (guid) this.priceNodes.set(guid, priceNode);
      }
    }
  }

  bookGuid(): string {
    return decoded(first(this.book, "id"));
  }

  /** Yields every live transaction's GUID without materializing transaction/split objects. */
  *transactionGuids(): Generator<string> {
    for (const [index] of this.transactionTable.entries()) {
      yield this.transactionRecordGuid(index);
    }
  }

  private transactionRecordGuid(index: number): string {
    return this.transactionTable.get(index).guid;
  }

  /** Reads a commodity node's columnar scalars, before its `.children` is truncated to extras. */
  private readCommodityScalars(commodityNode_: XmlNode): CommodityRecord {
    return {
      space: decoded(first(commodityNode_, "space")),
      id: decoded(first(commodityNode_, "id")),
      name: first(commodityNode_, "name")
        ? decoded(first(commodityNode_, "name"))
        : null,
      fraction: first(commodityNode_, "fraction")
        ? Number(decoded(first(commodityNode_, "fraction")))
        : null,
    };
  }

  commodities(): XmlCommodity[] {
    return [...this.commodityTable.entries()].map(([index]) =>
      this.readCommodity(index),
    );
  }

  /** Finds one retained extra child of a commodity by local tag name. */
  private commodityExtra(index: number, localName: string): XmlNode | undefined {
    const order = this.commodityOrder[index];
    if (!order) return undefined;
    for (const slot of order) {
      if ("extra" in slot && local(slot.extra.name) === localName) return slot.extra;
    }
    return undefined;
  }

  /** Adds, replaces or removes one retained extra child while keeping its serialization order. */
  private setCommodityExtra(
    index: number,
    localName: string,
    replacement: XmlNode | null,
  ): void {
    const order = this.commodityOrder[index];
    const container = this.commodityNodes[index];
    if (!order || !container) return;
    const existingSlotIndex = order.findIndex(
      (slot) => "extra" in slot && local(slot.extra.name) === localName,
    );
    if (replacement === null) {
      if (existingSlotIndex === -1) return;
      const [removed] = order.splice(existingSlotIndex, 1);
      if (removed && "extra" in removed) {
        const childIndex = container.children.indexOf(removed.extra);
        if (childIndex !== -1) container.children.splice(childIndex, 1);
      }
      return;
    }
    if (existingSlotIndex !== -1) {
      const previous = order[existingSlotIndex] as { readonly extra: XmlNode };
      order[existingSlotIndex] = { extra: replacement };
      const childIndex = container.children.indexOf(previous.extra);
      if (childIndex !== -1) container.children[childIndex] = replacement;
      else container.children.push(replacement);
      return;
    }
    // Put it just before the first scalar/extra that canonically follows it,
    // otherwise append (the same argument order GnuCash writes: xcode before
    // fraction, quote fields after fraction, slots last).
    const after: Record<string, readonly string[]> = {
      xcode: ["fraction", "get_quotes", "quote_source", "quote_tz", "slots"],
      get_quotes: ["quote_source", "quote_tz", "slots"],
      quote_source: ["quote_tz", "slots"],
      quote_tz: ["slots"],
      slots: [],
    };
    const followers = new Set(after[localName] ?? []);
    let insertAt = order.length;
    if (followers.size > 0) {
      const firstFollower = order.findIndex((slot) =>
        "extra" in slot
          ? followers.has(local(slot.extra.name))
          : slot.scalar === "fraction" || followers.has(slot.scalar),
      );
      if (firstFollower !== -1) insertAt = firstFollower;
    }
    order.splice(insertAt, 0, { extra: replacement });
    container.children.push(replacement);
  }

  private commoditySlots(index: number, create: boolean): XmlNode | undefined {
    const existing = this.commodityExtra(index, "slots");
    if (existing) return existing;
    if (!create) return undefined;
    const container = this.commodityNodes[index];
    if (!container) return undefined;
    const slots = findOrCreateSlots(container, "cmdty");
    const order = this.commodityOrder[index];
    if (order && !order.some((slot) => "extra" in slot && slot.extra === slots)) {
      order.push({ extra: slots });
    }
    return slots;
  }

  private readCommodity(index: number): XmlCommodity {
    const record = this.commodityTable.get(index);
    const textOf = (localName: string): string | null => {
      const node_ = this.commodityExtra(index, localName);
      if (!node_) return null;
      const value = decoded(node_);
      return value === "" ? null : value;
    };
    const container = this.commodityNodes[index];
    const displaySymbol =
      container && this.commodityExtra(index, "slots")
        ? readStringSlot(container, "user_symbol")
        : null;
    return {
      ...record,
      cusip: textOf("xcode"),
      getQuotes: this.commodityExtra(index, "get_quotes") !== undefined,
      quoteSource: textOf("quote_source"),
      quoteTimezone: textOf("quote_tz"),
      displaySymbol: displaySymbol || null,
    };
  }

  private applyCommodityFields(
    index: number,
    input: {
      readonly cusip?: string | null;
      readonly getQuotes?: boolean;
      readonly quoteSource?: string | null;
      readonly quoteTimezone?: string | null;
      readonly displaySymbol?: string | null;
    },
  ): void {
    const setOptionalText = (
      key: "xcode" | "quote_source" | "quote_tz",
      value: string | null | undefined,
    ): void => {
      if (value === undefined) return;
      const trimmed = (value ?? "").trim();
      this.setCommodityExtra(
        index,
        key === "xcode" ? "xcode" : key,
        trimmed ? leaf(`cmdty:${key}`, trimmed) : null,
      );
    };
    setOptionalText("xcode", input.cusip);
    if (input.getQuotes !== undefined) {
      this.setCommodityExtra(
        index,
        "get_quotes",
        input.getQuotes ? node("cmdty:get_quotes", {}, []) : null,
      );
    }
    setOptionalText("quote_source", input.quoteSource);
    setOptionalText("quote_tz", input.quoteTimezone);
    if (input.displaySymbol !== undefined) {
      const trimmed = (input.displaySymbol ?? "").trim();
      const container = this.commodityNodes[index];
      if (container) {
        const slots = this.commoditySlots(index, trimmed !== "");
        if (slots) {
          setStringSlot(slots, "user_symbol", trimmed || null);
          if (slots.children.length === 0) {
            this.setCommodityExtra(index, "slots", null);
          }
        }
      }
    }
  }

  /**
   * Adds the commodity if no commodity with the same space/id exists yet,
   * in desktop GnuCash's own field order for one it writes itself --
   * verified against `sqlite-book.ts`'s `readCommodities` (the same order
   * `fixtures/books/sqlite-fidelity.gnucash` shows for a currency):
   * `space, id, fraction`, no `name`.
   */
  ensureCommodity(ref: CommodityRef, fraction = 100): void {
    if (this.commodityTable.exists(ref.space, ref.id)) return;
    const lastCommodityNode = this.commodityNodes.at(-1);
    const fragment = node("gnc:commodity", { version: "2.0.0" }, []);
    const index = lastCommodityNode
      ? this.book.children.indexOf(lastCommodityNode) + 1
      : 0;
    this.book.children.splice(index, 0, fragment);
    this.commodityNodes.push(fragment);
    this.commodityOrder.push([
      { scalar: "space" },
      { scalar: "id" },
      { scalar: "fraction" },
    ]);
    this.commodityTable.push({ space: ref.space, id: ref.id, name: null, fraction });
  }

  /** Creates a security/currency commodity (Security Editor). Refuses duplicate space/id. */
  createCommodity(input: CreateCommodityInput): XmlCommodity {
    const space = input.space.trim();
    const id = input.id.trim();
    if (!space || !id)
      throw new GncXmlError("Commodity namespace and symbol are required.");
    if (this.commodityTable.exists(space, id)) {
      throw new GncXmlError(`commodity ${space}:${id} already exists`);
    }
    const name = input.name?.trim() ? input.name.trim() : null;
    const fraction = input.fraction ?? 100;
    if (!Number.isInteger(fraction) || fraction < 1) {
      throw new GncXmlError("fraction must be a whole number of 1 or more");
    }
    const fragment = node("gnc:commodity", { version: "2.0.0" }, []);
    const lastCommodityNode = this.commodityNodes.at(-1);
    const index = lastCommodityNode
      ? this.book.children.indexOf(lastCommodityNode) + 1
      : 0;
    this.book.children.splice(index, 0, fragment);
    const commodityIndex = this.commodityTable.size;
    this.commodityNodes.push(fragment);
    const order: ChildSlot[] = [{ scalar: "space" }, { scalar: "id" }];
    if (name !== null) order.push({ scalar: "name" });
    order.push({ scalar: "fraction" });
    this.commodityOrder.push(order);
    this.commodityTable.push({ space, id, name, fraction });
    this.applyCommodityFields(commodityIndex, input);
    return this.readCommodity(commodityIndex);
  }

  updateCommodity(
    space: string,
    id: string,
    patch: UpdateCommodityInput,
  ): XmlCommodity {
    const index = this.commodityTable.indexOf(space, id);
    if (index === undefined) throw new GncXmlError(`unknown commodity ${space}:${id}`);
    if (patch.fraction !== undefined && patch.fraction !== null) {
      if (!Number.isInteger(patch.fraction) || patch.fraction < 1) {
        throw new GncXmlError("fraction must be a whole number of 1 or more");
      }
      this.commodityTable.setFraction(index, patch.fraction);
    } else if (patch.fraction === null) {
      this.commodityTable.setFraction(index, null);
    }
    if (patch.name !== undefined) {
      const name = patch.name?.trim() ? patch.name.trim() : null;
      this.commodityTable.setName(index, name);
      const order = this.commodityOrder[index];
      if (
        order &&
        name !== null &&
        !order.some((slot) => "scalar" in slot && slot.scalar === "name")
      ) {
        const fractionIndex = order.findIndex(
          (slot) => "scalar" in slot && slot.scalar === "fraction",
        );
        if (fractionIndex === -1) order.push({ scalar: "name" });
        else order.splice(fractionIndex, 0, { scalar: "name" });
      }
    }
    this.applyCommodityFields(index, patch);
    return this.readCommodity(index);
  }

  commodityInUse(space: string, id: string): boolean {
    const same = (ref: CommodityRef | null | undefined): boolean =>
      Boolean(ref && ref.space === space && ref.id === id);
    if (
      this.accounts().some((account) => same(account.commodity)) ||
      this.transactions().some((transaction) => same(transaction.currency)) ||
      this.prices().some((price) => same(price.commodity) || same(price.currency)) ||
      this.scheduledTransactions().some((sx) => same(sx.currency)) ||
      this.customers().some((customer) =>
        same(this.rawCommodityRef(customer.guid, "customer")),
      ) ||
      this.vendors().some((vendor) =>
        same(this.rawCommodityRef(vendor.guid, "vendor")),
      ) ||
      this.employees().some((employee) => same(employee.currency))
    ) {
      return true;
    }
    return false;
  }

  private rawCommodityRef(
    guid: string,
    kind: "customer" | "vendor",
  ): CommodityRef | null {
    const node_ =
      kind === "customer" ? this.customerNodes.get(guid) : this.vendorNodes.get(guid);
    return node_ ? readCommodityRef(node_, "currency") : null;
  }

  deleteCommodity(space: string, id: string): void {
    const index = this.commodityTable.indexOf(space, id);
    if (index === undefined) return;
    if (this.commodityInUse(space, id)) {
      throw new GncXmlError(`commodity ${space}:${id} is in use and cannot be deleted`);
    }
    const fragment = this.commodityNodes[index];
    if (fragment) removeChild(this.book, fragment);
    this.commodityTable.delete(index);
  }

  accounts(): XmlAccount[] {
    return [...this.accountNodes.keys()].map((guid) => this.readAccount(guid));
  }

  account(guid: string): XmlAccount | undefined {
    return this.accountNodes.has(guid) ? this.readAccount(guid) : undefined;
  }

  /** Reads an account node's columnar scalars, before its `.children` is truncated to extras. */
  private readAccountScalars(accountNode: XmlNode): AccountRecord {
    const scuNode = first(accountNode, "commodity-scu");
    return {
      guid: decoded(first(accountNode, "id")),
      name: decoded(first(accountNode, "name")),
      type: decoded(first(accountNode, "type")),
      parentGuid: decoded(first(accountNode, "parent")) || null,
      commodity: readCommodityRef(accountNode, "commodity"),
      commodityScu: scuNode ? Number(decoded(scuNode)) : null,
      code: decoded(first(accountNode, "code")),
      description: decoded(first(accountNode, "description")),
    };
  }

  /** Combines `accountTable`'s columnar scalars with the retained node's slot-based fields. */
  private readAccount(guid: string): XmlAccount {
    const accountNode = this.accountNodes.get(guid);
    const index = this.accountTable.indexOf(guid);
    if (!accountNode || index === undefined) {
      throw new GncXmlError(`unknown account ${guid}`);
    }
    const record = this.accountTable.get(index);
    return {
      guid: record.guid,
      name: record.name,
      type: record.type,
      parentGuid: record.parentGuid,
      commodity: record.commodity,
      commodityScu: record.commodityScu,
      code: record.code,
      description: record.description,
      notes: readStringSlot(accountNode, "notes") ?? "",
      color: readStringSlot(accountNode, "color"),
      hidden: readBooleanSlot(accountNode, "hidden"),
      placeholder: readBooleanSlot(accountNode, "placeholder"),
      equityType: readStringSlot(accountNode, "equity-type"),
      higherBalanceLimit: readFrameMoney(accountNode, "balance-limit", "higher-value"),
      lowerBalanceLimit: readFrameMoney(accountNode, "balance-limit", "lower-value"),
      balanceLimitIncludesSubaccounts: readFrameBoolean(
        accountNode,
        "balance-limit",
        "inlude-sub-accts",
      ),
      autoInterestTransfer: readFrameBoolean(
        accountNode,
        "reconcile-info",
        "auto-interest-transfer",
      ),
      taxRelated: readBooleanSlot(accountNode, "tax-related"),
      taxUsCode: readFrameSlotEntries(accountNode, "tax-US").get("code") ?? null,
      taxUsPayerNameSource:
        readFrameSlotEntries(accountNode, "tax-US").get("payer-name-source") ?? null,
      taxUsCopyNumber:
        readFrameSlotEntries(accountNode, "tax-US").get("copy-number") ?? null,
    };
  }

  /**
   * In desktop GnuCash's own field order for an account it writes itself
   * from scratch (its SQLite backend's own, verified against
   * `sqlite-book.ts`'s `accountXml`): `name, id, type, commodity,
   * commodity-scu, [parent], code, description`, `slots` appended after if
   * `hidden`/`placeholder` is set.
   */
  createAccount(input: CreateAccountInput, guid: Guid): XmlAccount {
    if (this.accountNodes.has(guid)) {
      throw new GncXmlError(`duplicate account ${guid}`);
    }
    // Starts holding only extras (just a possible `slots` node below): its
    // scalar fields live solely in `accountTable`, materialized back onto
    // `.children` only for the duration of a `serialize()` call.
    const accountNode = node("gnc:account", { version: "2.0.0" }, []);
    const order: ChildSlot[] = [
      { scalar: "name" },
      { scalar: "id" },
      { scalar: "type" },
      { scalar: "commodity" },
      { scalar: "commodity-scu" },
    ];
    if (input.parentGuid) order.push({ scalar: "parent" });
    order.push({ scalar: "code" }, { scalar: "description" });
    this.accountOrder.set(guid, order);
    if (
      input.hidden ||
      input.placeholder ||
      input.notes ||
      input.color ||
      input.equityType
    ) {
      const slots = this.ensureAccountSlots(guid, accountNode);
      if (input.placeholder) setBooleanSlot(slots, "placeholder", true);
      if (input.hidden) setBooleanSlot(slots, "hidden", true);
      if (input.notes) setStringSlot(slots, "notes", input.notes);
      if (input.color) setStringSlot(slots, "color", input.color);
      if (input.equityType) setStringSlot(slots, "equity-type", input.equityType);
    }
    this.insertAccountNode(accountNode);
    this.accountNodes.set(guid, accountNode);
    const commodityFraction =
      input.commodityScu ??
      this.commodities().find(
        (commodity) =>
          commodity.space === input.commodity.space &&
          commodity.id === input.commodity.id,
      )?.fraction ??
      100;
    this.accountTable.push({
      guid,
      name: input.name,
      type: input.type,
      parentGuid: input.parentGuid,
      commodity: input.commodity,
      commodityScu: commodityFraction,
      code: input.code ?? "",
      description: input.description ?? "",
    });
    if (
      input.taxRelated !== undefined ||
      input.taxUsCode !== undefined ||
      input.taxUsPayerNameSource !== undefined ||
      input.taxUsCopyNumber !== undefined ||
      input.higherBalanceLimit !== undefined ||
      input.lowerBalanceLimit !== undefined ||
      input.balanceLimitIncludesSubaccounts !== undefined ||
      input.autoInterestTransfer !== undefined
    ) {
      this.updateAccount(guid, {
        ...(input.taxRelated !== undefined ? { taxRelated: input.taxRelated } : {}),
        ...(input.taxUsCode !== undefined ? { taxUsCode: input.taxUsCode } : {}),
        ...(input.taxUsPayerNameSource !== undefined
          ? { taxUsPayerNameSource: input.taxUsPayerNameSource }
          : {}),
        ...(input.taxUsCopyNumber !== undefined
          ? { taxUsCopyNumber: input.taxUsCopyNumber }
          : {}),
        ...(input.higherBalanceLimit !== undefined
          ? { higherBalanceLimit: input.higherBalanceLimit }
          : {}),
        ...(input.lowerBalanceLimit !== undefined
          ? { lowerBalanceLimit: input.lowerBalanceLimit }
          : {}),
        ...(input.balanceLimitIncludesSubaccounts !== undefined
          ? {
              balanceLimitIncludesSubaccounts: input.balanceLimitIncludesSubaccounts,
            }
          : {}),
        ...(input.autoInterestTransfer !== undefined
          ? { autoInterestTransfer: input.autoInterestTransfer }
          : {}),
      });
    }
    return this.readAccount(guid);
  }

  private insertAccountNode(accountNode: XmlNode): void {
    const firstTransaction = children(this.book, "transaction")[0];
    const index = firstTransaction
      ? this.book.children.indexOf(firstTransaction)
      : this.book.children.length;
    this.book.children.splice(index, 0, accountNode);
  }

  /**
   * `first(accountNode, "slots")`, creating and recording a new one in
   * `accountOrder` (appended at the end, matching the original generic-DOM
   * code's own `parent.children.push`) if the account never had one.
   */
  private ensureAccountSlots(guid: string, accountNode: XmlNode): XmlNode {
    const existing = first(accountNode, "slots");
    if (existing) return existing;
    const created = findOrCreateSlots(accountNode, "act");
    this.accountOrder.get(guid)?.push({ extra: created });
    return created;
  }

  /** Removes `slots` from the account (and `accountOrder`) once nothing is left in it. */
  private pruneAccountSlotsIfEmpty(
    guid: string,
    accountNode: XmlNode,
    slots: XmlNode,
  ): void {
    if (slots.children.length !== 0) return;
    removeChild(accountNode, slots);
    const order = this.accountOrder.get(guid);
    const index = order?.findIndex((slot) => "extra" in slot && slot.extra === slots);
    if (order && index !== undefined && index !== -1) order.splice(index, 1);
  }

  /**
   * Adds `tag` to the account's `accountOrder` (at the end, same place the
   * original generic-DOM `setLeafText`/`children.push` put a newly-set,
   * previously-absent leaf) if it isn't already present.
   */
  private ensureAccountScalarTag(guid: string, tag: string): void {
    const order = this.accountOrder.get(guid);
    if (!order) return;
    if (order.some((slot) => "scalar" in slot && slot.scalar === tag)) return;
    order.push({ scalar: tag });
  }

  /** Removes `tag` from the account's `accountOrder`, if present. */
  private removeAccountScalarTag(guid: string, tag: string): void {
    const order = this.accountOrder.get(guid);
    const index = order?.findIndex((slot) => "scalar" in slot && slot.scalar === tag);
    if (order && index !== undefined && index !== -1) order.splice(index, 1);
  }

  updateAccount(guid: string, patch: UpdateAccountInput): XmlAccount {
    const accountNode = this.accountNodes.get(guid);
    const index = this.accountTable.indexOf(guid);
    if (!accountNode || index === undefined) {
      throw new GncXmlError(`unknown account ${guid}`);
    }
    if (patch.name !== undefined) this.accountTable.setName(index, patch.name);
    if (patch.type !== undefined) this.accountTable.setType(index, patch.type);
    if (patch.code !== undefined) {
      this.ensureAccountScalarTag(guid, "code");
      this.accountTable.setCode(index, patch.code);
    }
    if (patch.description !== undefined) {
      this.ensureAccountScalarTag(guid, "description");
      this.accountTable.setDescription(index, patch.description);
    }
    if (patch.parentGuid !== undefined) {
      this.accountTable.setParentGuid(index, patch.parentGuid);
      if (patch.parentGuid === null) this.removeAccountScalarTag(guid, "parent");
      else this.ensureAccountScalarTag(guid, "parent");
    }
    if (
      patch.hidden !== undefined ||
      patch.placeholder !== undefined ||
      patch.equityType !== undefined ||
      patch.taxRelated !== undefined ||
      patch.taxUsCode !== undefined ||
      patch.taxUsPayerNameSource !== undefined ||
      patch.taxUsCopyNumber !== undefined ||
      patch.notes !== undefined ||
      patch.color !== undefined ||
      patch.higherBalanceLimit !== undefined ||
      patch.lowerBalanceLimit !== undefined ||
      patch.balanceLimitIncludesSubaccounts !== undefined ||
      patch.autoInterestTransfer !== undefined
    ) {
      const slots = this.ensureAccountSlots(guid, accountNode);
      if (patch.hidden !== undefined) setBooleanSlot(slots, "hidden", patch.hidden);
      if (patch.placeholder !== undefined)
        setBooleanSlot(slots, "placeholder", patch.placeholder);
      if (patch.equityType !== undefined) {
        setStringSlot(slots, "equity-type", patch.equityType ? patch.equityType : null);
      }
      if (
        patch.taxRelated !== undefined ||
        patch.taxUsCode !== undefined ||
        patch.taxUsPayerNameSource !== undefined ||
        patch.taxUsCopyNumber !== undefined
      ) {
        this.setTaxUsFields(slots, patch);
      }
      if (
        patch.higherBalanceLimit !== undefined ||
        patch.lowerBalanceLimit !== undefined ||
        patch.balanceLimitIncludesSubaccounts !== undefined
      ) {
        updateKvpFrame(slots, "balance-limit", [
          ...(patch.higherBalanceLimit !== undefined
            ? [
                {
                  key: "higher-value",
                  type: "numeric",
                  value:
                    patch.higherBalanceLimit === null
                      ? null
                      : rationalText(patch.higherBalanceLimit),
                },
              ]
            : []),
          ...(patch.lowerBalanceLimit !== undefined
            ? [
                {
                  key: "lower-value",
                  type: "numeric",
                  value:
                    patch.lowerBalanceLimit === null
                      ? null
                      : rationalText(patch.lowerBalanceLimit),
                },
              ]
            : []),
          ...(patch.balanceLimitIncludesSubaccounts !== undefined
            ? [
                {
                  key: "inlude-sub-accts",
                  type: "string",
                  value: patch.balanceLimitIncludesSubaccounts ? "true" : null,
                },
              ]
            : []),
        ]);
      }
      if (patch.autoInterestTransfer !== undefined) {
        updateKvpFrame(slots, "reconcile-info", [
          {
            key: "auto-interest-transfer",
            type: "string",
            value: patch.autoInterestTransfer ? "true" : null,
          },
        ]);
      }
      if (patch.notes !== undefined) {
        setStringSlot(slots, "notes", patch.notes ? patch.notes : null);
      }
      if (patch.color !== undefined) {
        setStringSlot(slots, "color", patch.color ? patch.color : null);
      }
      this.pruneAccountSlotsIfEmpty(guid, accountNode, slots);
    }
    return this.readAccount(guid);
  }

  /**
   * Writes GnuCash's real `tax-related` flat slot and the `tax-US` frame's
   * `code`, `payer-name-source` and `copy-number` entries. Unknown entries
   * desktop GnuCash (or a future version) stored in that frame are kept
   * verbatim -- only the requested entries are touched -- and the frame
   * disappears once its last entry is removed. `taxRelated` is honored
   * independently when supplied; otherwise setting a code turns it on and
   * removing the last tax-US entry turns it off.
   */
  private setTaxUsFields(
    slots: XmlNode,
    patch: {
      readonly taxRelated?: boolean;
      readonly taxUsCode?: string | null;
      readonly taxUsPayerNameSource?: string | null;
      readonly taxUsCopyNumber?: string | null;
    },
  ): void {
    const frameSlot = findSlot(slots, "tax-US");
    const frameValue = frameSlot ? first(frameSlot, "value") : undefined;
    const validFrame =
      frameValue && frameValue.attributes.type === "frame" ? frameValue : undefined;
    const changes: Array<[string, string | null | undefined, string]> = [
      ["code", patch.taxUsCode, "string"],
      ["payer-name-source", patch.taxUsPayerNameSource, "string"],
      ["copy-number", patch.taxUsCopyNumber, "integer"],
    ];
    let nextFrame = validFrame;
    for (const [key, raw, type] of changes) {
      if (raw === undefined) continue;
      const value = raw === null || raw === "" ? null : raw;
      if (value !== null && key === "copy-number" && !/^\d+$/.test(value)) {
        throw new GncXmlError("taxUsCopyNumber must be a whole number");
      }
      if (value === null) {
        if (nextFrame) {
          removeFrameEntry(nextFrame, key);
          // Drop malformed entries with the same key only when rebuilding.
        }
        continue;
      }
      if (!nextFrame) {
        if (frameSlot) removeChild(slots, frameSlot);
        const frameValueNode = frameSlotValue([{ key, type, text: value }]);
        const slotNode = node("slot", {}, [leaf("slot:key", "tax-US"), frameValueNode]);
        slots.children.push(slotNode);
        nextFrame = frameValueNode;
      } else {
        setFrameEntry(nextFrame, key, type, value);
      }
    }
    if (nextFrame && children(nextFrame, "slot").length === 0) {
      const currentSlot = findSlot(slots, "tax-US");
      if (currentSlot) removeChild(slots, currentSlot);
      nextFrame = undefined;
    } else if (frameSlot && !validFrame && nextFrame === undefined) {
      removeChild(slots, frameSlot);
    }
    const hasTaxEntries = Boolean(nextFrame && children(nextFrame, "slot").length > 0);
    if (patch.taxRelated !== undefined) {
      setBooleanSlot(slots, "tax-related", patch.taxRelated);
    } else if (patch.taxUsCode !== undefined) {
      // Preserve the long-standing convenience behaviour: setting a code
      // marks the account tax-related; clearing the only remaining tax-US
      // entry clears the flag. Other tax-US entries keep it set.
      setBooleanSlot(
        slots,
        "tax-related",
        patch.taxUsCode !== null && patch.taxUsCode !== "" ? true : hasTaxEntries,
      );
    } else if (
      patch.taxUsPayerNameSource !== undefined ||
      patch.taxUsCopyNumber !== undefined
    ) {
      if (hasTaxEntries) setBooleanSlot(slots, "tax-related", true);
    }
  }

  deleteAccount(guid: string): void {
    const accountNode = this.accountNodes.get(guid);
    if (!accountNode) return;
    removeChild(this.book, accountNode);
    this.accountNodes.delete(guid);
    this.accountOrder.delete(guid);
    const index = this.accountTable.indexOf(guid);
    if (index !== undefined) this.accountTable.delete(index);
  }

  transactions(): XmlTransaction[] {
    return [...this.transactionTable.entries()].map(([index]) =>
      this.readTransaction(index),
    );
  }

  transaction(guid: string): XmlTransaction | undefined {
    const index = this.transactionTable.indexOf(guid);
    return index === undefined ? undefined : this.readTransaction(index);
  }

  /**
   * The matching transactions for `options`, newest-first -- the same order
   * and filter semantics as calling `transactions()` and then filtering by
   * `accountGuid`/`from`/`to` and sorting newest-first in JS, but without
   * ever materializing a transaction this call doesn't return. It finds the
   * matching row range from `transactionIndex` first (binary search to
   * locate the range, then a walk of only `limit` rows, or every matching
   * row if `limit` is omitted), and only then calls `readTransaction` on
   * that subset -- never the whole book, unlike `transactions()`.
   *
   * There is no free-text search here (unlike `apps/web`'s own
   * `searchTransactions`, which also matches a query string against
   * description/memo/account name): a free-text query has no sorted index
   * to narrow against and must scan every transaction's text fields
   * regardless, so callers that need it still call `transactions()`.
   */
  transactionsMatching(options: TransactionQueryOptions = {}): TransactionQueryPage {
    const { txIndices, totalMatched, nextCursor } =
      this.transactionIndex.query(options);
    return {
      transactions: txIndices.map((index) => this.readTransaction(index)),
      totalMatched,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  /**
   * Every transaction with a non-null `docLink` (desktop GnuCash's
   * "Associate File/Location") -- feeds the receipts list. `docLink` has no
   * sorted index to narrow against (unlike `transactionsMatching`'s
   * date/account filters), so this still has to look at every transaction,
   * but it finds matches by checking only each one's lightweight
   * retained-extras node -- the same `assoc_uri` slot lookup
   * `readTransaction` itself does to build its own `docLink` field -- and
   * never materializes a transaction's splits (the dominant cost
   * `transactions()` pays for every row) just to test the predicate. Only
   * the matched subset is then passed to `readTransaction`.
   */
  transactionsWithDocLink(): XmlTransaction[] {
    const matches: number[] = [];
    for (const [index] of this.transactionTable.entries()) {
      if (this.hasDocLinkSlot(index)) matches.push(index);
    }
    return matches.map((index) => this.readTransaction(index));
  }

  /** Whether `index`'s retained-extras node carries an `assoc_uri` slot, without reading its value or any split. */
  private hasDocLinkSlot(index: number): boolean {
    const transactionNode = this.transactionNode[index];
    if (!transactionNode) return false;
    const slots = first(transactionNode, "slots");
    if (!slots) return false;
    return children(slots, "slot").some(
      (slot) => decoded(first(slot, "key")) === "assoc_uri",
    );
  }

  /**
   * Every transaction tagged under `statementGuid` (see
   * {@linkcode setTransactionStatementGuid}) -- feeds
   * `complete_statement_reconciliation`. Same shape as
   * {@linkcode transactionsWithDocLink}: `statementGuid` has no sorted
   * index either, so every transaction's retained-extras node is still
   * checked, but never its splits -- only the matched subset (typically a
   * small fraction of the book, one statement's worth of imported rows) is
   * materialized via `readTransaction`.
   */
  transactionsForStatement(statementGuid: string): XmlTransaction[] {
    const matches: number[] = [];
    for (const [index] of this.transactionTable.entries()) {
      if (this.statementGuidOf(index) === statementGuid) matches.push(index);
    }
    return matches.map((index) => this.readTransaction(index));
  }

  /** `index`'s own statement-guid slot, without reading any split. */
  private statementGuidOf(index: number): string | null {
    const transactionNode = this.transactionNode[index];
    return transactionNode
      ? readStringSlot(transactionNode, STATEMENT_GUID_SLOT_KEY)
      : null;
  }

  /**
   * `accountGuid`'s cumulative balance as of `asOf` (inclusive,
   * `YYYY-MM-DD`; a longer timestamp's first 10 characters are used,
   * matching every other date comparison in this class), or its
   * all-time balance if `asOf` is omitted. `money(0n)` for an unknown
   * account or one with no splits on or before `asOf`.
   *
   * Unlike `transactions()`/`accounts()`, this never reads a split or
   * transaction object -- it answers from `accountBalanceIndex`'s
   * per-account checkpoints in O(log n), for callers that only need a
   * total (`get_account_balance` and the reports built on top of it),
   * not the individual splits/transactions behind it.
   */
  accountBalanceAsOf(accountGuid: string, asOf?: string): Money {
    return this.accountBalanceIndex.balanceAsOf(accountGuid, asOf);
  }

  /** Reads one split row, combining `splitTable`'s columnar scalars with its retained extras. */
  private readSplit(splitIndex: number): XmlSplit {
    const record = this.splitTable.get(splitIndex);
    const slots = this.splitSlotsNode.get(splitIndex);
    return {
      guid: record.guid,
      accountGuid: record.accountGuid,
      memo: record.memo,
      action: record.action,
      reconcileState: record.reconcileState,
      reconcileDate: record.reconcileDate,
      value: record.value,
      quantity: record.quantity,
      lotGuid: (() => {
        const lotNode = this.splitLotNode.get(splitIndex);
        const guid = lotNode ? decoded(lotNode) : "";
        return guid || null;
      })(),
      voidFormerValue: readNumericSlotDirect(slots, "void-former-value"),
      voidFormerQuantity: readNumericSlotDirect(slots, "void-former-amount"),
    };
  }

  /** Combines `transactionTable`'s columnar scalars with the retained node's split rows and slot-based fields. */
  private readTransaction(index: number): XmlTransaction {
    const record = this.transactionTable.get(index);
    const start = this.transactionSplitStart.get(index);
    const count = this.transactionSplitCount.get(index);
    const splits: XmlSplit[] = [];
    for (let i = 0; i < count; i++) splits.push(this.readSplit(start + i));
    const transactionNode = this.transactionNode[index];
    const slots = transactionNode ? first(transactionNode, "slots") : undefined;
    const docLinkSlot = slots
      ? children(slots, "slot").find(
          (slot) => decoded(first(slot, "key")) === "assoc_uri",
        )
      : undefined;
    return {
      guid: record.guid,
      currency: record.currency,
      datePosted: record.datePosted,
      dateEntered: record.dateEntered,
      num: record.num,
      description: record.description,
      notes: transactionNode ? (readStringSlot(transactionNode, "notes") ?? "") : "",
      splits,
      docLink: docLinkSlot ? decoded(first(docLinkSlot, "value")) : null,
      statementGuid: transactionNode
        ? readStringSlot(transactionNode, STATEMENT_GUID_SLOT_KEY)
        : null,
      simplefinId: transactionNode
        ? readStringSlot(transactionNode, SIMPLEFIN_ID_SLOT_KEY)
        : null,
      voided: transactionNode
        ? readStringSlot(transactionNode, "void-time") !== null
        : false,
      voidReason: transactionNode
        ? readStringSlot(transactionNode, "void-reason")
        : null,
      voidTime: transactionNode ? readStringSlot(transactionNode, "void-time") : null,
      reversedBy: transactionNode
        ? readStringSlot(transactionNode, "reversed-by")
        : null,
    };
  }

  /** Registers a newly posted transaction in the last `#transactions` run (or a new one at the end of the book). */
  private registerTransactionRun(txIndex: number): void {
    const lastChild = this.book.children.at(-1);
    const lastRun = lastChild ? this.transactionRuns.get(lastChild) : undefined;
    if (lastRun) {
      if (lastRun.start === -1) lastRun.start = txIndex;
      lastRun.end = Math.max(lastRun.end, txIndex);
      return;
    }
    const anchor = node("#transactions");
    this.book.children.push(anchor);
    this.transactionRuns.set(anchor, { start: txIndex, end: txIndex });
  }

  /**
   * Applies the book's "Use Trading Accounts" option: when a transaction
   * touches more than one commodity and does not already balance each
   * commodity's quantities (and no explicit Trading split is present),
   * mirrors every split into its GnuCash Trading/<namespace>/<symbol>
   * account with the opposite value and quantity. Returns the original
   * input unchanged when trading accounts are off or not needed.
   */
  private expandTradingAccounts(
    input: PostTransactionInput,
    ids: PostTransactionIds,
  ): { input: PostTransactionInput; ids: PostTransactionIds } {
    if (!this.bookOptions().useTradingAccounts) return { input, ids };
    const accounts = new Map(
      this.accounts().map((account) => [account.guid, account] as const),
    );
    const commodities = new Map<string, CommodityRef>();
    for (const split of input.splits) {
      const account = accounts.get(split.accountGuid);
      if (!account) return { input, ids };
      if (account.type === "TRADING") return { input, ids };
      const commodity = account.commodity;
      if (!commodity) continue;
      commodities.set(`${commodity.space}\u0000${commodity.id}`, commodity);
    }
    if (commodities.size <= 1) return { input, ids };
    const quantityByCommodity = new Map<string, Money>();
    for (const split of input.splits) {
      const account = accounts.get(split.accountGuid);
      const commodity = account?.commodity;
      if (!commodity) continue;
      const key = `${commodity.space}\u0000${commodity.id}`;
      const quantity = split.quantity ?? split.value;
      quantityByCommodity.set(
        key,
        addMoney(quantityByCommodity.get(key) ?? money(0n), quantity),
      );
    }
    if (
      [...quantityByCommodity.values()].every((quantity) =>
        equalsMoney(quantity, money(0n)),
      )
    ) {
      return { input, ids };
    }
    const extraSplits: PostSplitInput[] = [];
    for (const split of input.splits) {
      const account = accounts.get(split.accountGuid);
      const commodity = account?.commodity ?? input.currency;
      const tradingAccountGuid = this.ensureTradingAccount(commodity, input.currency);
      const quantity = split.quantity ?? split.value;
      extraSplits.push({
        accountGuid: tradingAccountGuid,
        value: negateMoney(split.value),
        quantity: negateMoney(quantity),
        memo: split.memo ?? "",
        action: split.action ?? "",
      });
    }
    return {
      input: { ...input, splits: [...input.splits, ...extraSplits] },
      ids: {
        transaction: ids.transaction,
        splits: [...ids.splits, ...extraSplits.map(() => newGuid())],
      },
    };
  }

  /**
   * Refuses a posting split on a GnuCash placeholder account (which only
   * groups children and can never receive postings). `allowedPlaceholderAccounts`
   * is used only when an existing imported transaction that already carried
   * a placeholder split is being rewritten in place, so merely editing its
   * description does not strand or discard that historical split.
   */
  private assertNonPlaceholderSplitAccounts(
    splits: readonly { readonly accountGuid: string }[],
    allowedPlaceholderAccounts?: ReadonlySet<string>,
  ): void {
    const byGuid = new Map(this.accounts().map((account) => [account.guid, account]));
    for (const split of splits) {
      const account = byGuid.get(split.accountGuid);
      if (account?.placeholder && !allowedPlaceholderAccounts?.has(account.guid)) {
        throw new GncXmlError(
          `Placeholder account "${account.name}" cannot receive postings; choose a non-placeholder account.`,
        );
      }
    }
  }

  /** Splits must have at least two entries and sum to exactly zero. */
  postTransaction(
    input: PostTransactionInput,
    ids: PostTransactionIds,
    options: {
      readonly allowSingleZeroValueSplit?: boolean;
      readonly skipTradingAccounts?: boolean;
      readonly allowedPlaceholderAccounts?: ReadonlySet<string>;
    } = {},
  ): XmlTransaction {
    if (this.transactionTable.indexOf(ids.transaction) !== undefined) {
      throw new GncXmlError(`duplicate transaction ${ids.transaction}`);
    }
    if (input.splits.length < 2) {
      if (
        !(
          options.allowSingleZeroValueSplit &&
          input.splits.length === 1 &&
          input.splits[0]?.value.num === 0n &&
          input.splits[0]?.splitType === "stock-split"
        )
      ) {
        throw new GncXmlError("a transaction needs at least two splits");
      }
    }
    if (input.splits.length !== ids.splits.length) {
      throw new GncXmlError("one split id is required per split");
    }
    this.assertNonPlaceholderSplitAccounts(
      input.splits,
      options.allowedPlaceholderAccounts,
    );
    let total: Money = { num: 0n, denom: 1n };
    for (const split of input.splits) total = addMoney(total, split.value);
    if (!equalsMoney(total, { num: 0n, denom: 1n })) {
      throw new GncXmlError("split values must sum to zero");
    }
    const seenPrecheck = new Set<string>();
    for (const splitId of ids.splits) {
      if (seenPrecheck.has(splitId) || this.splitTable.indexOf(splitId) !== undefined) {
        throw new GncXmlError(`duplicate split ${splitId}`);
      }
      seenPrecheck.add(splitId);
    }
    if (!options.skipTradingAccounts) {
      const expanded = this.expandTradingAccounts(input, ids);
      input = expanded.input;
      ids = expanded.ids;
    }

    // Validate and build every split record as pure data first, so a bad
    // split id throws before anything below mutates the document -- the
    // same all-or-nothing guarantee the original node-building code had.
    const seenSplitIds = new Set<string>();
    const splitRecords: SplitRecord[] = input.splits.map((split, index) => {
      const splitId = ids.splits[index];
      if (!splitId) throw new GncXmlError("missing split id");
      if (seenSplitIds.has(splitId) || this.splitTable.indexOf(splitId) !== undefined) {
        throw new GncXmlError(`duplicate split ${splitId}`);
      }
      seenSplitIds.add(splitId);
      const reconcileState = split.reconcileState ?? "n";
      const reconcileDate = split.reconcileDate ?? null;
      return {
        guid: splitId,
        accountGuid: split.accountGuid,
        memo: split.memo ?? "",
        action: split.action ?? "",
        reconcileState,
        reconcileDate:
          reconcileState === "y" || reconcileState === "f" ? reconcileDate : null,
        value: split.value,
        quantity: split.quantity ?? split.value,
      };
    });

    const transactionNode = node("gnc:transaction", { version: "2.0.0" }, []);
    const txIndex = this.transactionTable.push({
      guid: ids.transaction,
      currency: input.currency,
      num: input.num ?? "",
      datePosted: input.datePosted,
      dateEntered: input.dateEntered,
      description: input.description,
    });
    this.transactionNode[txIndex] = transactionNode;
    this.transactionSplitsWrapped[txIndex] = true;
    if (input.notes) {
      const slots = findOrCreateSlots(transactionNode, "trn");
      setStringSlot(slots, "notes", input.notes);
    }
    this.registerTransactionRun(txIndex);
    const day = input.datePosted.slice(0, 10);
    const splitStart = this.splitTable.size;
    for (const [index, record] of splitRecords.entries()) {
      const splitIndex = this.splitTable.push(record);
      const sourceSplit = input.splits[index];
      const lotGuid = sourceSplit?.lotGuid;
      if (lotGuid) this.splitLotNode.set(splitIndex, guidNode("split:lot", lotGuid));
      if (sourceSplit?.splitType === "stock-split") {
        this.splitSlotsNode.set(
          splitIndex,
          node("split:slots", {}, [
            node("slot", {}, [
              leaf("slot:key", "split-type"),
              leaf("slot:value", "stock-split", { type: "string" }),
            ]),
          ]),
        );
      }
      this.accountBalanceIndex.recordSplit(
        record.accountGuid,
        splitIndex,
        day,
        record.value,
      );
    }
    this.transactionSplitStart.push(splitStart);
    this.transactionSplitCount.push(splitRecords.length);
    this.transactionIndex.insert({
      txIndex,
      guid: ids.transaction,
      datePosted: input.datePosted,
      accountGuids: splitRecords.map((record) => record.accountGuid),
    });

    return this.readTransaction(txIndex);
  }

  /**
   * Edits an existing posted transaction, keeping its guid and any
   * transaction-level/split-level retained metadata. Omitting `splits`
   * changes only the transaction scalars. Voided transactions are refused
   * (unvoid first) so the stored void-former values cannot be stranded.
   */
  updateTransaction(
    transactionGuid: string,
    input: UpdateTransactionInput,
  ): XmlTransaction {
    const existing = this.transaction(transactionGuid);
    if (!existing) throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    if (existing.voided) {
      throw new GncXmlError("A voided transaction cannot be edited; unvoid it first.");
    }
    const currency = input.currency ?? existing.currency;
    if (!currency) {
      throw new GncXmlError("This transaction has no currency to preserve.");
    }
    const datePosted = input.datePosted ?? existing.datePosted;
    const dateEntered = input.dateEntered ?? existing.dateEntered;
    const description = input.description ?? existing.description;
    const num = input.num ?? existing.num;

    const oldIndex = this.transactionTable.indexOf(transactionGuid) as number;
    const oldStart = this.transactionSplitStart.get(oldIndex);
    const oldCount = this.transactionSplitCount.get(oldIndex);
    const oldByGuid = new Map<
      string,
      {
        split: XmlSplit;
        lotNode: XmlNode | undefined;
        slotsNode: XmlNode | undefined;
        otherExtras: XmlNode[] | undefined;
      }
    >();
    for (let i = 0; i < oldCount; i++) {
      const splitIndex = oldStart + i;
      const split = this.readSplit(splitIndex);
      oldByGuid.set(split.guid, {
        split,
        lotNode: this.splitLotNode.get(splitIndex),
        slotsNode: this.splitSlotsNode.get(splitIndex),
        otherExtras: this.splitOtherExtras.get(splitIndex),
      });
    }
    const oldNode = this.transactionNode[oldIndex];
    const oldWrapped = this.transactionSplitsWrapped[oldIndex] ?? true;

    let finalSplits: UpdateTransactionSplitInput[];
    if (input.splits !== undefined) {
      if (input.splits.length < 2) {
        throw new GncXmlError("a transaction needs at least two splits");
      }
      let total = money(0n);
      const seen = new Set<string>();
      for (const split of input.splits) {
        if (!split.splitGuid || !isGuid(split.splitGuid) || seen.has(split.splitGuid)) {
          throw new GncXmlError(`duplicate split ${split.splitGuid}`);
        }
        const existingIndex = this.splitTable.indexOf(split.splitGuid);
        if (existingIndex !== undefined && !oldByGuid.has(split.splitGuid)) {
          throw new GncXmlError(`duplicate split ${split.splitGuid}`);
        }
        seen.add(split.splitGuid);
        total = addMoney(total, split.value);
      }
      if (!equalsMoney(total, money(0n))) {
        throw new GncXmlError("split values must sum to zero");
      }
      finalSplits = [...input.splits];
    } else {
      finalSplits = existing.splits.map((split) => ({
        splitGuid: split.guid as Guid,
        accountGuid: split.accountGuid,
        value: split.value,
        quantity: split.quantity,
        memo: split.memo,
        action: split.action,
        reconcileState: split.reconcileState,
        reconcileDate: split.reconcileDate,
        lotGuid: split.lotGuid,
      }));
    }

    const prepared = finalSplits.map((split) => {
      const old = oldByGuid.get(split.splitGuid)?.split;
      const reconcileState = split.reconcileState ?? old?.reconcileState ?? "n";
      const reconcileDate =
        split.reconcileDate !== undefined
          ? split.reconcileDate
          : (old?.reconcileDate ?? null);
      const lotGuid =
        split.lotGuid === undefined ? (old?.lotGuid ?? null) : split.lotGuid;
      return {
        splitGuid: split.splitGuid,
        accountGuid: split.accountGuid,
        value: split.value,
        quantity: split.quantity ?? split.value,
        memo: split.memo ?? "",
        action: split.action ?? "",
        reconcileState,
        reconcileDate:
          reconcileState === "y" || reconcileState === "f" ? reconcileDate : null,
        lotGuid,
      };
    });

    const oldPlaceholderAccounts = new Set<string>();
    for (const oldSplit of existing.splits) {
      if (this.account(oldSplit.accountGuid)?.placeholder) {
        oldPlaceholderAccounts.add(oldSplit.accountGuid);
      }
    }
    this.assertNonPlaceholderSplitAccounts(prepared, oldPlaceholderAccounts);
    this.deleteTransaction(transactionGuid);
    this.postTransaction(
      {
        currency,
        datePosted,
        dateEntered,
        description,
        num,
        splits: prepared.map((split) => ({
          accountGuid: split.accountGuid,
          value: split.value,
          quantity: split.quantity,
          memo: split.memo,
          action: split.action,
          reconcileState: split.reconcileState,
          ...(split.reconcileDate ? { reconcileDate: split.reconcileDate } : {}),
          ...(split.lotGuid ? { lotGuid: split.lotGuid } : {}),
        })),
      },
      {
        transaction: transactionGuid as Guid,
        splits: prepared.map((split) => split.splitGuid),
      },
      { allowedPlaceholderAccounts: oldPlaceholderAccounts },
    );
    const newIndex = this.transactionTable.indexOf(transactionGuid) as number;
    if (oldNode) this.transactionNode[newIndex] = oldNode;
    this.transactionSplitsWrapped[newIndex] = oldWrapped;
    if (input.notes !== undefined) {
      const txNode = this.resolveTransactionNode(transactionGuid);
      if (input.notes) {
        const slots = findOrCreateSlots(txNode, "trn");
        setStringSlot(slots, "notes", input.notes);
      } else {
        const slots = first(txNode, "slots");
        if (slots) {
          setStringSlot(slots, "notes", null);
          if (slots.children.length === 0) removeChild(txNode, slots);
        }
      }
    }
    const newStart = this.transactionSplitStart.get(newIndex);
    for (let i = 0; i < prepared.length; i++) {
      const split = prepared[i];
      if (!split) continue;
      const splitIndex = newStart + i;
      if (split.reconcileDate !== null) {
        this.splitTable.setReconcileDate(splitIndex, split.reconcileDate);
      }
      const old = oldByGuid.get(split.splitGuid);
      if (!old) continue;
      if (!split.lotGuid && old.lotNode) this.splitLotNode.delete(splitIndex);
      if (old.slotsNode) this.splitSlotsNode.set(splitIndex, old.slotsNode);
      if (old.otherExtras) this.splitOtherExtras.set(splitIndex, old.otherExtras);
    }
    return this.readTransaction(newIndex);
  }

  deleteTransaction(guid: string): void {
    const index = this.transactionTable.indexOf(guid);
    if (index === undefined) return;
    const transactionNode = this.transactionNode[index];
    if (transactionNode) removeChild(this.book, transactionNode);
    const accountGuids: string[] = [];
    const start = this.transactionSplitStart.get(index);
    const count = this.transactionSplitCount.get(index);
    for (let i = 0; i < count; i++) {
      const splitIndex = start + i;
      const { accountGuid } = this.splitTable.get(splitIndex);
      this.accountBalanceIndex.removeSplit(accountGuid, splitIndex);
      this.splitTable.delete(splitIndex);
      this.splitLotNode.delete(splitIndex);
      this.splitSlotsNode.delete(splitIndex);
      this.splitOtherExtras.delete(splitIndex);
      accountGuids.push(accountGuid);
    }
    this.transactionIndex.remove(index, accountGuids);
    this.transactionTable.delete(index);
  }

  /**
   * Sets one split's reconcile state, the same action as checking a row off
   * in GnuCash's Reconcile window. `reconcileDate` is required for `"y"`
   * (reconciled) and `"f"` (frozen, protected from bulk reconcile
   * changes) and cleared for any other state, matching desktop GnuCash.
   */
  setSplitReconcileState(
    transactionGuid: string,
    splitGuid: string,
    state: "n" | "c" | "y" | "f",
    reconcileDate?: string,
  ): void {
    const txIndex = this.transactionTable.indexOf(transactionGuid);
    if (txIndex === undefined) {
      throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    }
    const splitIndex = this.findSplitIndex(txIndex, splitGuid);
    if (splitIndex === undefined) throw new GncXmlError(`unknown split ${splitGuid}`);
    this.splitTable.setReconcileState(splitIndex, state);
    if (state === "y" || state === "f") {
      if (!reconcileDate) {
        throw new GncXmlError(
          "a reconcile date is required to mark a split reconciled or frozen",
        );
      }
      this.splitTable.setReconcileDate(splitIndex, reconcileDate);
    } else {
      this.splitTable.setReconcileDate(splitIndex, null);
    }
  }

  /** The last day each account was reconciled on, by account guid. */
  lastReconciled(): ReadonlyMap<string, string> {
    return this.splitTable.lastReconciled();
  }

  /** The `splitTable` row index of `splitGuid` among `txIndex`'s own splits, or `undefined`. */
  private findSplitIndex(txIndex: number, splitGuid: string): number | undefined {
    const start = this.transactionSplitStart.get(txIndex);
    const count = this.transactionSplitCount.get(txIndex);
    for (let i = 0; i < count; i++) {
      const index = start + i;
      if (this.splitTable.get(index).guid === splitGuid) return index;
    }
    return undefined;
  }

  /**
   * Sets or clears a transaction's "Associate File/Location" --
   * `assoc_uri`, the same slot desktop GnuCash's own right-click action
   * writes. `uri = null` removes it.
   */
  setTransactionDocLink(transactionGuid: string, uri: string | null): void {
    const transactionNode = this.resolveTransactionNode(transactionGuid);
    const slots = findOrCreateSlots(transactionNode, "trn");
    const existing = children(slots, "slot").find(
      (slot) => decoded(first(slot, "key")) === "assoc_uri",
    );
    if (uri) {
      if (existing) {
        setLeafText(existing, "slot:value", uri);
      } else {
        slots.children.push(
          node("slot", {}, [
            leaf("slot:key", "assoc_uri"),
            leaf("slot:value", uri, { type: "string" }),
          ]),
        );
      }
    } else if (existing) {
      removeChild(slots, existing);
    }
    if (slots.children.length === 0) removeChild(transactionNode, slots);
  }

  /**
   * Tags (or, with `statementGuid: null`, untags) a transaction as imported
   * under one {@linkcode XmlStatement}, by setting a `saldima/statement-guid`
   * slot -- Saldima-specific, not a real GnuCash concept, mirroring
   * {@linkcode setTransactionDocLink}'s shape. Built for saldima-mcp's
   * `import_transaction` tool, so a later reconciliation pass can find
   * every transaction imported under one statement via `transactions()`
   * without duplicating this slot logic in a sibling repo.
   */
  setTransactionStatementGuid(
    transactionGuid: string,
    statementGuid: string | null,
  ): void {
    const transactionNode = this.resolveTransactionNode(transactionGuid);
    const slots = findOrCreateSlots(transactionNode, "trn");
    setStringSlot(slots, STATEMENT_GUID_SLOT_KEY, statementGuid);
    if (slots.children.length === 0) removeChild(transactionNode, slots);
  }

  /**
   * Tags (or, with `simplefinId: null`, untags) a transaction with the id
   * of the SimpleFIN transaction it was imported from, by setting a
   * `saldima/simplefin-id` slot -- Saldima-specific, not a real GnuCash
   * concept, mirroring `setTransactionStatementGuid`'s shape. Built for
   * saldima-mcp's SimpleFIN import tool, so a later sync pass can dedup
   * against `transactions()` by a stable id instead of an amount/date
   * heuristic, without duplicating this slot logic in a sibling repo.
   */
  setTransactionSimplefinId(transactionGuid: string, simplefinId: string | null): void {
    const transactionNode = this.resolveTransactionNode(transactionGuid);
    const slots = findOrCreateSlots(transactionNode, "trn");
    setStringSlot(slots, SIMPLEFIN_ID_SLOT_KEY, simplefinId);
    if (slots.children.length === 0) removeChild(transactionNode, slots);
  }

  /**
   * Marks/unmarks a transaction as a GnuCash closing entry by writing the
   * real `book_closing` INT64 KVP slot (`xaccTransSetIsClosingTxn`).
   */
  setTransactionClosing(transactionGuid: string, closing: boolean): void {
    const transactionNode = this.resolveTransactionNode(transactionGuid);
    if (closing) {
      const slots = findOrCreateSlots(transactionNode, "trn");
      const existing = children(slots, "slot").find(
        (slot) => decoded(first(slot, "key")) === BOOK_CLOSING_SLOT_KEY,
      );
      if (existing) {
        setLeafText(existing, "slot:value", "1");
      } else {
        slots.children.push(
          node("slot", {}, [
            leaf("slot:key", BOOK_CLOSING_SLOT_KEY),
            leaf("slot:value", "1", { type: "int64" }),
          ]),
        );
      }
      return;
    }
    const slots = first(transactionNode, "slots");
    if (!slots) return;
    const existing = children(slots, "slot").find(
      (slot) => decoded(first(slot, "key")) === BOOK_CLOSING_SLOT_KEY,
    );
    if (existing) removeChild(slots, existing);
    if (slots.children.length === 0) removeChild(transactionNode, slots);
  }

  /** True when the transaction carries GnuCash's `book_closing` slot (value `1`). */
  transactionIsClosing(transactionGuid: string): boolean {
    const index = this.transactionTable.indexOf(transactionGuid);
    if (index === undefined) return false;
    const transactionNode = this.transactionNode[index];
    if (!transactionNode) return false;
    const slots = first(transactionNode, "slots");
    if (!slots) return false;
    const slot = children(slots, "slot").find(
      (candidate) => decoded(first(candidate, "key")) === BOOK_CLOSING_SLOT_KEY,
    );
    if (!slot) return false;
    return decoded(first(slot, "value")).trim() === "1";
  }

  /**
   * GnuCash Book Options -> Accounts -> Day Threshold for Read-Only
   * Transactions: transactions posted strictly before `today - threshold`
   * days are read-only and cannot be edited. A threshold of 0 disables it.
   */
  transactionReadOnly(transactionGuid: string, today: string): boolean {
    const transaction = this.transaction(transactionGuid);
    if (!transaction) {
      throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    }
    const days = this.bookOptions().autoReadOnlyDays;
    if (days <= 0) return false;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) {
      throw new GncXmlError("today must be YYYY-MM-DD");
    }
    return transaction.datePosted.slice(0, 10) < addDays(today, -days);
  }

  /** Throws the same read-only refusal every web route and MCP mutation uses. */
  assertTransactionEditable(transactionGuid: string, today: string): void {
    if (this.transactionReadOnly(transactionGuid, today)) {
      throw new GncXmlError(
        `Transaction ${transactionGuid} is read-only under this book's Day Threshold for Read-Only Transactions.`,
      );
    }
  }

  /**
   * The number shown in GnuCash's Num column. With Book Options -> Use
   * Split Action Field for Number, the anchor split's Action is used (the
   * split on `accountGuid` when a register is scoped to one account,
   * otherwise the first split), falling back to the transaction number
   * when that Action is blank; otherwise the transaction number itself.
   */
  transactionDisplayNumber(transactionGuid: string, accountGuid?: string): string {
    const transaction = this.transaction(transactionGuid);
    if (!transaction) {
      throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    }
    if (!this.bookOptions().useSplitActionForNumber) return transaction.num;
    const anchor =
      accountGuid !== undefined
        ? transaction.splits.find((split) => split.accountGuid === accountGuid)
        : transaction.splits[0];
    const action = anchor?.action.trim() ?? "";
    return action || transaction.num;
  }

  /** The retained-extras node for `transactionGuid`. Throws a `GncXmlError` for an unknown guid. */
  private resolveTransactionNode(transactionGuid: string): XmlNode {
    const index = this.transactionTable.indexOf(transactionGuid);
    if (index === undefined) {
      throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    }
    let transactionNode = this.transactionNode[index];
    if (!transactionNode) {
      transactionNode = node("gnc:transaction", { version: "2.0.0" }, []);
      this.transactionNode[index] = transactionNode;
    }
    return transactionNode;
  }

  /**
   * Voids a transaction exactly like desktop GnuCash's own `xaccTransVoid`:
   * every split's value and quantity is preserved in a `void-former-*`
   * slot, then zeroed (so the transaction stops affecting any balance
   * without being deleted), every split is marked `"v"`, and the
   * transaction's notes/void-reason/void-time/read-only slots record why
   * and when. Refuses to void an already-voided transaction.
   */
  voidTransaction(transactionGuid: string, reason: string, voidTime: string): void {
    const transactionNode = this.resolveTransactionNode(transactionGuid);
    if (!reason.trim()) {
      throw new GncXmlError("a reason is required to void a transaction");
    }
    if (readStringSlot(transactionNode, "void-time") !== null) {
      throw new GncXmlError(`transaction ${transactionGuid} is already voided`);
    }

    const slots = findOrCreateSlots(transactionNode, "trn");
    const existingNotes = readStringSlot(transactionNode, "notes");
    if (existingNotes !== null)
      setStringSlot(slots, "void-former-notes", existingNotes);
    setStringSlot(slots, "notes", "Voided transaction");
    setStringSlot(slots, "void-reason", reason);
    setStringSlot(slots, "void-time", voidTime);
    setStringSlot(slots, "trans-read-only", "Transaction Voided");

    const txIndex = this.transactionTable.indexOf(transactionGuid) as number;
    const voidStart = this.transactionSplitStart.get(txIndex);
    const voidCount = this.transactionSplitCount.get(txIndex);
    for (let i = 0; i < voidCount; i++) {
      const splitIndex = voidStart + i;
      const { accountGuid, value, quantity } = this.splitTable.get(splitIndex);
      const splitSlots = this.findOrCreateSplitSlots(splitIndex);
      setNumericSlot(splitSlots, "void-former-value", value);
      setNumericSlot(splitSlots, "void-former-amount", quantity);
      this.splitTable.setValue(splitIndex, { num: 0n, denom: value.denom });
      this.splitTable.setQuantity(splitIndex, { num: 0n, denom: quantity.denom });
      this.splitTable.setReconcileState(splitIndex, "v");
      this.accountBalanceIndex.adjustSplitValue(accountGuid, splitIndex, {
        num: 0n,
        denom: value.denom,
      });
    }
  }

  /** The retained `<split:slots>` node for `splitIndex`, creating an empty one if there is none yet. */
  private findOrCreateSplitSlots(splitIndex: number): XmlNode {
    const existing = this.splitSlotsNode.get(splitIndex);
    if (existing) return existing;
    const created = node("split:slots");
    this.splitSlotsNode.set(splitIndex, created);
    return created;
  }

  /** Drops `splitIndex`'s `<split:slots>` node once it holds nothing worth keeping. */
  private pruneSplitSlotsIfEmpty(splitIndex: number, slots: XmlNode): void {
    if (slots.children.length === 0) this.splitSlotsNode.delete(splitIndex);
  }

  /**
   * Reverses `voidTransaction`: restores every split's original
   * value/quantity and reconcile state (always back to `"n"`, matching
   * desktop GnuCash -- a split's reconciled state before voiding is not
   * preserved), restores the transaction's notes, and clears every
   * void-related slot. No-ops are not allowed: refuses a transaction that
   * isn't voided.
   */
  unvoidTransaction(transactionGuid: string): void {
    const transactionNode = this.resolveTransactionNode(transactionGuid);
    if (readStringSlot(transactionNode, "void-time") === null) {
      throw new GncXmlError(`transaction ${transactionGuid} is not voided`);
    }

    const slots = findOrCreateSlots(transactionNode, "trn");
    setStringSlot(slots, "notes", readStringSlot(transactionNode, "void-former-notes"));
    setStringSlot(slots, "void-former-notes", null);
    setStringSlot(slots, "void-reason", null);
    setStringSlot(slots, "void-time", null);
    setStringSlot(slots, "trans-read-only", null);
    if (slots.children.length === 0) removeChild(transactionNode, slots);

    const txIndex = this.transactionTable.indexOf(transactionGuid) as number;
    const unvoidStart = this.transactionSplitStart.get(txIndex);
    const unvoidCount = this.transactionSplitCount.get(txIndex);
    for (let i = 0; i < unvoidCount; i++) {
      const splitIndex = unvoidStart + i;
      const splitSlots = this.splitSlotsNode.get(splitIndex);
      const formerValue = readNumericSlotDirect(splitSlots, "void-former-value");
      const formerQuantity = readNumericSlotDirect(splitSlots, "void-former-amount");
      if (formerValue) {
        this.splitTable.setValue(splitIndex, formerValue);
        const { accountGuid } = this.splitTable.get(splitIndex);
        this.accountBalanceIndex.adjustSplitValue(accountGuid, splitIndex, formerValue);
      }
      if (formerQuantity) this.splitTable.setQuantity(splitIndex, formerQuantity);
      this.splitTable.setReconcileState(splitIndex, "n");
      if (splitSlots) {
        setNumericSlot(splitSlots, "void-former-value", null);
        setNumericSlot(splitSlots, "void-former-amount", null);
        this.pruneSplitSlotsIfEmpty(splitIndex, splitSlots);
      }
    }
  }

  /**
   * Reverses a posted transaction the way desktop GnuCash's `xaccTransReverse`
   * does: clones it into a new transaction (same currency, dates, number,
   * description and notes), negates every split's value/quantity, copies the
   * split memos/actions, sets reconciliation to `"n"`, and links the original
   * to the new transaction with a `reversed-by` GUID slot. Both transactions
   * remain posted and net to zero. Refuses unknown or voided transactions.
   */
  reverseTransaction(
    transactionGuid: string,
    overrides: ReverseTransactionInput,
    ids: PostTransactionIds,
  ): XmlTransaction {
    const original = this.transaction(transactionGuid);
    if (!original) throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    if (original.voided) {
      throw new GncXmlError(
        `transaction ${transactionGuid} is voided and cannot be reversed`,
      );
    }
    if (!original.currency) {
      throw new GncXmlError(`transaction ${transactionGuid} has no currency`);
    }
    const originalNode = this.resolveTransactionNode(transactionGuid);
    const originalNotes = readStringSlot(originalNode, "notes");
    const reversed = this.postTransaction(
      {
        currency: original.currency,
        datePosted: overrides.datePosted ?? original.datePosted,
        dateEntered: overrides.dateEntered ?? original.dateEntered,
        description: overrides.description ?? original.description,
        ...(original.num ? { num: original.num } : {}),
        splits: original.splits.map((split) => ({
          accountGuid: split.accountGuid,
          value: negateMoney(split.value),
          quantity: negateMoney(split.quantity),
          memo: split.memo,
          action: split.action,
          reconcileState: "n",
        })),
      },
      ids,
    );
    const originalSlots = findOrCreateSlots(originalNode, "trn");
    setGuidSlot(originalSlots, "reversed-by", reversed.guid);
    if (originalNotes !== null) {
      const reversedNode = this.resolveTransactionNode(reversed.guid);
      const reversedSlots = findOrCreateSlots(reversedNode, "trn");
      setStringSlot(reversedSlots, "notes", originalNotes);
      if (reversedSlots.children.length === 0) removeChild(reversedNode, reversedSlots);
    }
    return this.readTransaction(this.transactionTable.indexOf(reversed.guid) as number);
  }

  // MARK: scheduled transactions

  private findTemplateTransactionsNode(): XmlNode | undefined {
    return first(this.book, "template-transactions");
  }

  private findOrCreateTemplateTransactionsNode(): XmlNode {
    const existing = this.findTemplateTransactionsNode();
    if (existing) return existing;
    const created = node("gnc:template-transactions", {}, []);
    this.book.children.push(created);
    return created;
  }

  /**
   * The single, book-wide hidden "Template Root" account every scheduled
   * transaction's own template account lives under, matching desktop
   * GnuCash's `gnc_book_get_template_root` -- verified against a real
   * GnuCash test fixture (`bug-746937-sx-split-order.gnucash`), not
   * guessed. Created the first time any scheduled transaction is made;
   * `templateRootGuid` is only used then.
   */
  private findOrCreateTemplateRootNode(
    templateTransactionsNode: XmlNode,
    templateRootGuid: Guid | undefined,
  ): XmlNode {
    const existing = children(templateTransactionsNode, "account").find(
      (accountNode) => decoded(first(accountNode, "type")) === "ROOT",
    );
    if (existing) return existing;
    if (!templateRootGuid) {
      throw new GncXmlError(
        "creating the first scheduled transaction in this book requires ids.templateRoot",
      );
    }
    const created = node("gnc:account", { version: "2.0.0" }, [
      leaf("act:name", "Template Root"),
      guidNode("act:id", templateRootGuid),
      leaf("act:type", "ROOT"),
      commodityNode("act:commodity", { space: "template", id: "template" }),
      leaf("act:commodity-scu", "1"),
    ]);
    templateTransactionsNode.children.push(created);
    return created;
  }

  /** Named after its own guid, like real GnuCash -- never shown to a user. */
  private createTemplateAccountNode(guid: Guid, parentGuid: string): XmlNode {
    return node("gnc:account", { version: "2.0.0" }, [
      leaf("act:name", guid),
      guidNode("act:id", guid),
      leaf("act:type", "BANK"),
      commodityNode("act:commodity", { space: "template", id: "template" }),
      leaf("act:commodity-scu", "1"),
      guidNode("act:parent", parentGuid),
    ]);
  }

  private findTemplateTransactionNode(
    templateAccountGuid: string,
  ): XmlNode | undefined {
    const templateTransactionsNode = this.findTemplateTransactionsNode();
    if (!templateTransactionsNode) return undefined;
    return children(templateTransactionsNode, "transaction").find((transactionNode) => {
      const splitsContainer = first(transactionNode, "splits") ?? transactionNode;
      return children(splitsContainer, "split").some(
        (splitNode) => decoded(first(splitNode, "account")) === templateAccountGuid,
      );
    });
  }

  private currencyFraction(ref: CommodityRef): bigint {
    const match = this.commodities().find(
      (commodity) => commodity.space === ref.space && commodity.id === ref.id,
    );
    return match?.fraction ? BigInt(match.fraction) : 100n;
  }

  /**
   * Creates a scheduled transaction: a recurrence rule plus a template of
   * splits, matching desktop GnuCash's own on-disk shape exactly (verified
   * against a real GnuCash test fixture, not guessed) -- a hidden,
   * per-schedule template account (type `BANK`, named after its own guid)
   * under the one shared, book-wide "Template Root" account; a template
   * `gnc:transaction` whose splits point at that template account (never
   * the real one); and a `sched-xaction` KVP frame on each split carrying
   * the real account and amount. Both sides of every split's KVP
   * (`credit-*`/`debit-*`) are always written, matching real GnuCash --
   * the unused side is an empty formula and a zero numeric, never
   * omitted. Amount formulas are evaluated by the engine's arithmetic
   * formula evaluator when an instance posts.
   */
  createScheduledTransaction(
    input: CreateScheduledTransactionInput,
    ids: CreateScheduledTransactionIds,
  ): XmlScheduledTransaction {
    this.assertRichFeature("scheduled transactions");
    if (this.scheduledTransactionNodes.has(ids.scheduledTransaction)) {
      throw new GncXmlError(
        `duplicate scheduled transaction ${ids.scheduledTransaction}`,
      );
    }
    if (input.templateSplits.length < 2) {
      throw new GncXmlError(
        "a scheduled transaction needs at least two template splits",
      );
    }
    if (input.templateSplits.length !== ids.templateSplits.length) {
      throw new GncXmlError("one split id is required per template split");
    }
    let total: Money = { num: 0n, denom: 1n };
    for (const split of input.templateSplits)
      total = addMoney(total, effectiveScheduledSplitValue(split));
    if (!equalsMoney(total, { num: 0n, denom: 1n })) {
      throw new GncXmlError("template split values must sum to zero");
    }

    const templateTransactionsNode = this.findOrCreateTemplateTransactionsNode();
    const templateRootNode = this.findOrCreateTemplateRootNode(
      templateTransactionsNode,
      ids.templateRoot,
    );
    const templateRootGuid = decoded(first(templateRootNode, "id"));
    const templateAccountNode = this.createTemplateAccountNode(
      ids.templateAccount,
      templateRootGuid,
    );
    templateTransactionsNode.children.push(templateAccountNode);

    const currencyFraction = this.currencyFraction(input.currency);
    const splitNodes = input.templateSplits.map((split, index) => {
      const splitId = ids.templateSplits[index];
      if (!splitId) throw new GncXmlError("missing template split id");
      return buildTemplateSplitNode(
        splitId,
        ids.templateAccount,
        split,
        currencyFraction,
      );
    });

    const templateTransactionNode = node("gnc:transaction", { version: "2.0.0" }, [
      guidNode("trn:id", ids.templateTransaction),
      commodityNode("trn:currency", input.currency),
      node("trn:date-posted", {}, [leaf("ts:date", gncTimestamp(input.start))]),
      node("trn:date-entered", {}, [leaf("ts:date", gncTimestamp(input.start))]),
      leaf("trn:description", input.description),
      node("trn:splits", {}, splitNodes),
    ]);
    templateTransactionsNode.children.push(templateTransactionNode);

    const sxChildren: XmlNode[] = [
      guidNode("sx:id", ids.scheduledTransaction),
      leaf("sx:name", input.name),
      leaf("sx:enabled", input.enabled === false ? "n" : "y"),
      leaf("sx:autoCreate", input.autoCreate ? "y" : "n"),
      leaf("sx:autoCreateNotify", input.autoCreateNotify ? "y" : "n"),
      leaf("sx:advanceCreateDays", String(input.advanceCreateDays ?? 0)),
      leaf("sx:advanceRemindDays", String(input.advanceRemindDays ?? 0)),
      leaf("sx:instanceCount", "0"),
      gdateNode("sx:start", input.start),
    ];
    if (input.end) {
      if ("occurrences" in input.end) {
        sxChildren.push(leaf("sx:num-occur", String(input.end.occurrences)));
        sxChildren.push(leaf("sx:rem-occur", String(input.end.occurrences)));
      } else {
        sxChildren.push(gdateNode("sx:end", input.end.date));
      }
    }
    sxChildren.push(guidNode("sx:templ-acct", ids.templateAccount));
    sxChildren.push(
      node("sx:schedule", {}, [
        buildRecurrenceNode("gnc:recurrence", input.recurrence),
      ]),
    );

    const sxNode = node("gnc:schedxaction", { version: "2.0.0" }, sxChildren);
    this.book.children.push(sxNode);
    this.scheduledTransactionNodes.set(ids.scheduledTransaction, sxNode);
    return this.readScheduledTransaction(sxNode);
  }

  scheduledTransactions(): XmlScheduledTransaction[] {
    return [...this.scheduledTransactionNodes.values()].map((sxNode) =>
      this.readScheduledTransaction(sxNode),
    );
  }

  scheduledTransaction(guid: string): XmlScheduledTransaction | undefined {
    const sxNode = this.scheduledTransactionNodes.get(guid);
    return sxNode ? this.readScheduledTransaction(sxNode) : undefined;
  }

  private readScheduledTransaction(sxNode: XmlNode): XmlScheduledTransaction {
    const guid = decoded(first(sxNode, "id"));
    const name = decoded(first(sxNode, "name"));
    const enabled = decoded(first(sxNode, "enabled")) !== "n";
    const autoCreate = decoded(first(sxNode, "autoCreate")) === "y";
    const autoCreateNotify = decoded(first(sxNode, "autoCreateNotify")) === "y";
    const advanceCreateDays = Number(
      decoded(first(sxNode, "advanceCreateDays")) || "0",
    );
    const advanceRemindDays = Number(
      decoded(first(sxNode, "advanceRemindDays")) || "0",
    );
    const instanceCount = Number(decoded(first(sxNode, "instanceCount")) || "0");
    const start = readGdate(sxNode, "start") ?? "";
    const lastOccurred = readGdate(sxNode, "last");
    const numOccurNode = first(sxNode, "num-occur");
    const endDate = readGdate(sxNode, "end");
    const end = numOccurNode
      ? { occurrences: Number(decoded(numOccurNode)) }
      : endDate
        ? { date: endDate }
        : null;
    const templateAccountGuid = decoded(first(sxNode, "templ-acct"));

    const scheduleNode = first(sxNode, "schedule");
    const recurrenceNode = scheduleNode ? first(scheduleNode, "recurrence") : undefined;
    const recurrence = readRecurrenceNode(recurrenceNode, start);

    const templateTransactionNode =
      this.findTemplateTransactionNode(templateAccountGuid);
    let description = "";
    let currency: CommodityRef = { space: "CURRENCY", id: "USD" };
    const templateSplits: XmlScheduledSplit[] = [];
    if (templateTransactionNode) {
      description = decoded(first(templateTransactionNode, "description"));
      currency = readCommodityRef(templateTransactionNode, "currency") ?? currency;
      const splitsContainer =
        first(templateTransactionNode, "splits") ?? templateTransactionNode;
      for (const splitNode of children(splitsContainer, "split")) {
        const frame = readFrameSlotEntries(splitNode, "sched-xaction");
        const realAccountGuid = frame.get("account");
        if (!realAccountGuid) continue;
        const debitNumeric = frame.get("debit-numeric");
        const creditNumeric = frame.get("credit-numeric");
        const debitFormula = (frame.get("debit-formula") ?? "").trim();
        const creditFormula = (frame.get("credit-formula") ?? "").trim();
        const debitMoney = debitNumeric ? rational(debitNumeric) : null;
        const creditMoney = creditNumeric ? rational(creditNumeric) : null;
        const numericValue: Money =
          debitMoney && debitMoney.num !== 0n
            ? debitMoney
            : creditMoney && creditMoney.num !== 0n
              ? { num: -creditMoney.num, denom: creditMoney.denom }
              : { num: 0n, denom: 1n };
        let value = numericValue;
        let formula: string | undefined;
        if (debitFormula !== "" || creditFormula !== "") {
          const activeFormula = debitFormula !== "" ? debitFormula : creditFormula;
          const evaluated = evaluateScheduledFormula(activeFormula);
          const magnitude = evaluated.num < 0n ? negateMoney(evaluated) : evaluated;
          value = debitFormula !== "" ? magnitude : negateMoney(magnitude);
          const plainDecimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(activeFormula);
          if (!plainDecimal) formula = activeFormula;
        }
        const memo = decoded(first(splitNode, "memo"));
        const action = decoded(first(splitNode, "action"));
        templateSplits.push({
          accountGuid: realAccountGuid,
          value,
          ...(formula !== undefined ? { formula } : {}),
          ...(memo ? { memo } : {}),
          ...(action ? { action } : {}),
        });
      }
    }

    return {
      guid,
      name,
      description,
      currency,
      enabled,
      autoCreate,
      autoCreateNotify,
      advanceCreateDays,
      advanceRemindDays,
      start,
      lastOccurred,
      instanceCount,
      end,
      recurrence,
      templateAccountGuid,
      templateSplits,
    };
  }

  updateScheduledTransaction(
    guid: string,
    patch: UpdateScheduledTransactionInput,
    ids?: UpdateScheduledTransactionIds,
  ): XmlScheduledTransaction {
    this.assertRichFeature("scheduled transactions");
    const sxNode = this.scheduledTransactionNodes.get(guid);
    if (!sxNode) throw new GncXmlError(`unknown scheduled transaction ${guid}`);
    const current = this.readScheduledTransaction(sxNode);
    const templateAccountGuid =
      current.templateAccountGuid || decoded(first(sxNode, "templ-acct"));
    const templateTransactionNode = templateAccountGuid
      ? this.findTemplateTransactionNode(templateAccountGuid)
      : undefined;
    if (
      (patch.description !== undefined ||
        patch.currency !== undefined ||
        patch.templateSplits !== undefined) &&
      !templateTransactionNode
    ) {
      throw new GncXmlError(
        `scheduled transaction ${guid} has no template transaction to update`,
      );
    }

    // Validate everything before touching the live XML tree so a rejected
    // update never leaves a partially mutated schedule in the document.
    if (patch.start !== undefined && !isIsoCalendarDate(patch.start)) {
      throw new GncXmlError(`start must be YYYY-MM-DD, got "${patch.start}"`);
    }
    const hasRecurrenceUpdate =
      patch.start !== undefined ||
      patch.periodType !== undefined ||
      patch.multiplier !== undefined ||
      patch.weekendAdjust !== undefined;
    const nextRecurrence: Recurrence = {
      periodType: patch.periodType ?? current.recurrence.periodType,
      multiplier: patch.multiplier ?? current.recurrence.multiplier,
      start: patch.start ?? (current.recurrence.start || current.start),
      weekendAdjust: patch.weekendAdjust ?? current.recurrence.weekendAdjust,
    };
    if (hasRecurrenceUpdate) {
      if (!Object.hasOwn(PERIOD_TYPE_TO_XML, nextRecurrence.periodType)) {
        throw new GncXmlError(`unknown period_type "${nextRecurrence.periodType}"`);
      }
      if (
        !Number.isInteger(nextRecurrence.multiplier) ||
        nextRecurrence.multiplier < 1
      ) {
        throw new GncXmlError("multiplier must be a whole number of 1 or more");
      }
      if (!["none", "back", "forward"].includes(nextRecurrence.weekendAdjust)) {
        throw new GncXmlError(
          `unknown weekend_adjust "${nextRecurrence.weekendAdjust}"`,
        );
      }
    }
    if (patch.end !== undefined && patch.end !== null) {
      if ("occurrences" in patch.end) {
        if (!Number.isInteger(patch.end.occurrences) || patch.end.occurrences < 1) {
          throw new GncXmlError("end occurrences must be a whole number of 1 or more");
        }
      } else if ("date" in patch.end) {
        if (!isIsoCalendarDate(patch.end.date)) {
          throw new GncXmlError(`end date must be YYYY-MM-DD, got "${patch.end.date}"`);
        }
      } else {
        throw new GncXmlError("end must be occurrences or date");
      }
    }
    if (
      patch.currency !== undefined &&
      (!patch.currency.space.trim() || !patch.currency.id.trim())
    ) {
      throw new GncXmlError("currency space and id are required");
    }

    const existingSplitNodes = templateTransactionNode
      ? children(
          first(templateTransactionNode, "splits") ?? templateTransactionNode,
          "split",
        )
      : [];
    if (patch.templateSplits !== undefined) {
      const splits = patch.templateSplits;
      if (splits.length < 2) {
        throw new GncXmlError(
          "a scheduled transaction needs at least two template splits",
        );
      }
      let total: Money = { num: 0n, denom: 1n };
      for (const split of splits)
        total = addMoney(total, effectiveScheduledSplitValue(split));
      if (!equalsMoney(total, { num: 0n, denom: 1n })) {
        throw new GncXmlError("template split values must sum to zero");
      }
      if (splits.length > existingSplitNodes.length) {
        const providedIds = ids?.templateSplits ?? [];
        if (providedIds.length < splits.length) {
          throw new GncXmlError(
            "adding template splits requires one split id per template split",
          );
        }
        const usedIds = new Set(
          existingSplitNodes.map((node_) => decoded(first(node_, "id"))),
        );
        for (let index = existingSplitNodes.length; index < splits.length; index += 1) {
          const splitId = providedIds[index];
          if (!splitId || usedIds.has(splitId)) {
            throw new GncXmlError(
              "adding template splits requires a unique split id per added split",
            );
          }
          usedIds.add(splitId);
        }
      }
    }

    // Apply validated scalar edits.
    if (patch.name !== undefined) setLeafText(sxNode, "sx:name", patch.name);
    if (patch.description !== undefined && templateTransactionNode) {
      setLeafText(templateTransactionNode, "trn:description", patch.description);
    }
    if (patch.enabled !== undefined) {
      setLeafText(sxNode, "sx:enabled", patch.enabled ? "y" : "n");
    }
    if (patch.autoCreate !== undefined) {
      setLeafText(sxNode, "sx:autoCreate", patch.autoCreate ? "y" : "n");
    }
    if (patch.autoCreateNotify !== undefined) {
      setLeafText(sxNode, "sx:autoCreateNotify", patch.autoCreateNotify ? "y" : "n");
    }
    if (patch.advanceCreateDays !== undefined) {
      setLeafText(sxNode, "sx:advanceCreateDays", String(patch.advanceCreateDays));
    }
    if (patch.advanceRemindDays !== undefined) {
      setLeafText(sxNode, "sx:advanceRemindDays", String(patch.advanceRemindDays));
    }

    // Recurrence/start edits keep sx:start, sx:schedule/recurrence and the
    // template transaction's date fields aligned, as create writes them.
    if (patch.start !== undefined) {
      setGdate(sxNode, "sx:start", patch.start);
      if (templateTransactionNode) {
        setTemplateTransactionDate(
          templateTransactionNode,
          "trn:date-posted",
          patch.start,
        );
        setTemplateTransactionDate(
          templateTransactionNode,
          "trn:date-entered",
          patch.start,
        );
      }
    }
    if (hasRecurrenceUpdate) {
      let scheduleNode = first(sxNode, "schedule");
      if (!scheduleNode) {
        scheduleNode = node("sx:schedule", {}, []);
        const slotsNode = first(sxNode, "slots");
        if (slotsNode) {
          sxNode.children.splice(sxNode.children.indexOf(slotsNode), 0, scheduleNode);
        } else {
          sxNode.children.push(scheduleNode);
        }
      }
      const existingRecurrences = children(scheduleNode, "recurrence");
      const newRecurrenceNode = buildRecurrenceNode("gnc:recurrence", nextRecurrence);
      const firstExistingRecurrence = existingRecurrences[0];
      if (firstExistingRecurrence) {
        const insertAt = scheduleNode.children.indexOf(firstExistingRecurrence);
        for (const recurrenceNode of existingRecurrences) {
          removeChild(scheduleNode, recurrenceNode);
        }
        scheduleNode.children.splice(insertAt, 0, newRecurrenceNode);
      } else {
        scheduleNode.children.push(newRecurrenceNode);
      }
    }

    if (patch.end !== undefined) {
      for (const tag of ["num-occur", "rem-occur", "end"]) {
        for (const child of children(sxNode, tag)) removeChild(sxNode, child);
      }
      if (patch.end !== null) {
        const endNodes: XmlNode[] =
          "occurrences" in patch.end
            ? [
                leaf("sx:num-occur", String(patch.end.occurrences)),
                leaf(
                  "sx:rem-occur",
                  String(Math.max(0, patch.end.occurrences - current.instanceCount)),
                ),
              ]
            : [gdateNode("sx:end", patch.end.date)];
        const templateAccountNode = first(sxNode, "templ-acct");
        if (templateAccountNode) {
          sxNode.children.splice(
            sxNode.children.indexOf(templateAccountNode),
            0,
            ...endNodes,
          );
        } else {
          sxNode.children.push(...endNodes);
        }
      }
    }

    if (patch.currency !== undefined && templateTransactionNode) {
      const currencyNode = first(templateTransactionNode, "currency");
      if (currencyNode) {
        setLeafText(currencyNode, "cmdty:space", patch.currency.space);
        setLeafText(currencyNode, "cmdty:id", patch.currency.id);
      } else {
        templateTransactionNode.children.push(
          commodityNode("trn:currency", patch.currency),
        );
      }
    }

    if (patch.templateSplits !== undefined && templateTransactionNode) {
      let splitsContainer = first(templateTransactionNode, "splits");
      if (!splitsContainer) {
        splitsContainer =
          children(templateTransactionNode, "split").length > 0
            ? templateTransactionNode
            : node("trn:splits", {}, []);
        if (splitsContainer !== templateTransactionNode) {
          templateTransactionNode.children.push(splitsContainer);
        }
      }
      const moreSplitNodes = children(splitsContainer, "split");
      const fraction = this.currencyFraction(patch.currency ?? current.currency);
      const replacement = patch.templateSplits.map((split, index) => {
        const existing = moreSplitNodes[index];
        if (existing) {
          updateTemplateSplitNode(existing, split, templateAccountGuid, fraction);
          return existing;
        }
        const splitId = ids?.templateSplits?.[index];
        if (!splitId) {
          throw new GncXmlError("missing template split id");
        }
        const created = buildTemplateSplitNode(
          splitId,
          templateAccountGuid,
          split,
          fraction,
        );
        splitsContainer.children.push(created);
        return created;
      });
      for (const staleSplit of moreSplitNodes.slice(replacement.length)) {
        removeChild(splitsContainer, staleSplit);
      }
    }

    return this.readScheduledTransaction(sxNode);
  }

  /** Also removes its template account and template transaction. */
  deleteScheduledTransaction(guid: string): void {
    this.assertRichFeature("scheduled transactions");
    const sxNode = this.scheduledTransactionNodes.get(guid);
    if (!sxNode) return;
    const templateAccountGuid = decoded(first(sxNode, "templ-acct"));
    const templateTransactionsNode = this.findTemplateTransactionsNode();
    if (templateTransactionsNode) {
      const templateTransactionNode =
        this.findTemplateTransactionNode(templateAccountGuid);
      if (templateTransactionNode) {
        removeChild(templateTransactionsNode, templateTransactionNode);
      }
      const templateAccountNode = children(templateTransactionsNode, "account").find(
        (accountNode) => decoded(first(accountNode, "id")) === templateAccountGuid,
      );
      if (templateAccountNode)
        removeChild(templateTransactionsNode, templateAccountNode);
    }
    removeChild(this.book, sxNode);
    this.scheduledTransactionNodes.delete(guid);
  }

  /**
   * Every enabled schedule's due instances as of `asOf`, classified by what
   * should happen to them -- this is a pure read, it never posts or
   * mutates anything; the caller (the web route, when the book is opened)
   * is responsible for calling `postScheduledInstance` for every
   * `"autoPost"`/`"autoPostNotify"` result and surfacing `"needsApproval"`/
   * `"reminder"` ones for the owner to act on.
   */
  dueScheduledInstances(asOf: string): DueScheduledInstance[] {
    const results: DueScheduledInstance[] = [];
    for (const sx of this.scheduledTransactions()) {
      if (!sx.enabled) continue;
      if (sx.end && "occurrences" in sx.end && sx.instanceCount >= sx.end.occurrences)
        continue;
      const createBoundary = addDays(asOf, sx.advanceCreateDays);
      const remindBoundary = addDays(createBoundary, sx.advanceRemindDays);
      let current = sx.lastOccurred ?? "0001-01-01";
      for (let guard = 0; guard < 1000; guard += 1) {
        const next = nextInstance(sx.recurrence, current);
        if (next === null) break;
        if (sx.end && "date" in sx.end && next > sx.end.date) break;
        if (next > remindBoundary) break;
        const sxNode = this.scheduledTransactionNodes.get(sx.guid);
        const postponed = sxNode
          ? readStringSlot(sxNode, `saldima/postponed/${next}`) !== null
          : false;
        const action: DueInstanceAction = postponed
          ? "needsApproval"
          : next <= createBoundary
            ? sx.autoCreate
              ? sx.autoCreateNotify
                ? "autoPostNotify"
                : "autoPost"
              : "needsApproval"
            : "reminder";
        results.push({
          scheduledTransactionGuid: sx.guid,
          name: sx.name,
          date: next,
          action,
        });
        if (action === "reminder") break;
        current = next;
      }
    }
    return results;
  }

  /** Posts a real transaction from the template and advances `sx:last`. */
  postScheduledInstance(
    scheduledTransactionGuid: string,
    date: string,
    ids: PostTransactionIds,
  ): XmlTransaction {
    this.assertRichFeature("scheduled transactions");
    const sx = this.scheduledTransaction(scheduledTransactionGuid);
    if (!sx) {
      throw new GncXmlError(
        `unknown scheduled transaction ${scheduledTransactionGuid}`,
      );
    }
    const result = this.postTransaction(
      {
        currency: sx.currency,
        datePosted: gncTimestamp(date),
        dateEntered: gncTimestamp(date),
        description: sx.description,
        splits: sx.templateSplits.map((split) => ({
          accountGuid: split.accountGuid,
          value: effectiveScheduledSplitValue(split),
          ...(split.memo ? { memo: split.memo } : {}),
          ...(split.action ? { action: split.action } : {}),
        })),
      },
      ids,
    );
    this.clearPostponedDate(scheduledTransactionGuid, date);
    this.advanceScheduledTransaction(scheduledTransactionGuid, date);
    return result;
  }

  /**
   * Holds one due instance without posting or advancing past it -- desktop
   * GnuCash's "Postponed" Since Last Run state. The instance stays pending
   * (and will not auto-post) until approved, skipped or postponed again.
   */
  postponeScheduledInstance(scheduledTransactionGuid: string, date: string): void {
    this.assertRichFeature("scheduled transactions");
    const sxNode = this.scheduledTransactionNodes.get(scheduledTransactionGuid);
    if (!sxNode) {
      throw new GncXmlError(
        `unknown scheduled transaction ${scheduledTransactionGuid}`,
      );
    }
    if (!isIsoCalendarDate(date)) {
      throw new GncXmlError(`date must be YYYY-MM-DD, got "${date}"`);
    }
    const slots = findOrCreateSlots(sxNode, "sx");
    setStringSlot(slots, `saldima/postponed/${date}`, "true");
  }

  private clearPostponedDate(guid: string, date: string): void {
    const sxNode = this.scheduledTransactionNodes.get(guid);
    if (!sxNode) return;
    const slots = first(sxNode, "slots");
    if (!slots) return;
    setStringSlot(slots, `saldima/postponed/${date}`, null);
    if (slots.children.length === 0) removeChild(sxNode, slots);
  }

  /** Advances `sx:last` past this instance without posting anything -- Milestone 1's "skip". */
  skipScheduledInstance(scheduledTransactionGuid: string, date: string): void {
    this.assertRichFeature("scheduled transactions");
    if (!this.scheduledTransactionNodes.has(scheduledTransactionGuid)) {
      throw new GncXmlError(
        `unknown scheduled transaction ${scheduledTransactionGuid}`,
      );
    }
    this.clearPostponedDate(scheduledTransactionGuid, date);
    this.advanceScheduledTransaction(scheduledTransactionGuid, date);
  }

  private advanceScheduledTransaction(guid: string, date: string): void {
    const sxNode = this.scheduledTransactionNodes.get(guid);
    if (!sxNode) return;
    const existingLast = first(sxNode, "last");
    if (existingLast) {
      setLeafText(existingLast, "gdate", date);
    } else {
      const startNode = first(sxNode, "start");
      const insertAt = startNode
        ? sxNode.children.indexOf(startNode) + 1
        : sxNode.children.length;
      sxNode.children.splice(insertAt, 0, gdateNode("sx:last", date));
    }
    const instanceCount = Number(decoded(first(sxNode, "instanceCount")) || "0");
    setLeafText(sxNode, "sx:instanceCount", String(instanceCount + 1));
    const remainingNode = first(sxNode, "rem-occur");
    if (remainingNode) {
      const remaining = Number(decoded(remainingNode) || "0");
      if (remaining > 0) {
        setLeafText(sxNode, "sx:rem-occur", String(remaining - 1));
      }
    }
  }

  // MARK: budgets

  createBudget(input: CreateBudgetInput, guid: Guid): XmlBudget {
    this.assertRichFeature("budgets");
    if (this.budgetNodes.has(guid)) {
      throw new GncXmlError(`duplicate budget ${guid}`);
    }
    if (input.periodCount < 1) {
      throw new GncXmlError("a budget needs at least one period");
    }
    const budgetNode = node("gnc:budget", { version: "2.0.0" }, [
      guidNode("bgt:id", guid),
      leaf("bgt:name", input.name),
      leaf("bgt:description", input.description ?? ""),
      leaf("bgt:num-periods", String(input.periodCount)),
      buildRecurrenceNode("bgt:recurrence", input.recurrence),
    ]);
    this.book.children.push(budgetNode);
    this.budgetNodes.set(guid, budgetNode);
    return this.readBudget(budgetNode);
  }

  budgets(): XmlBudget[] {
    return [...this.budgetNodes.values()].map((budgetNode) =>
      this.readBudget(budgetNode),
    );
  }

  budget(guid: string): XmlBudget | undefined {
    const budgetNode = this.budgetNodes.get(guid);
    return budgetNode ? this.readBudget(budgetNode) : undefined;
  }

  private readBudget(budgetNode: XmlNode): XmlBudget {
    const guid = decoded(first(budgetNode, "id"));
    const name = decoded(first(budgetNode, "name"));
    const description = decoded(first(budgetNode, "description"));
    const periodCount = Number(decoded(first(budgetNode, "num-periods")) || "0");
    const recurrence = readRecurrenceNode(first(budgetNode, "recurrence"), "");
    return { guid, name, description, periodCount, recurrence };
  }

  updateBudget(guid: string, patch: UpdateBudgetInput): XmlBudget {
    this.assertRichFeature("budgets");
    const budgetNode = this.budgetNodes.get(guid);
    if (!budgetNode) throw new GncXmlError(`unknown budget ${guid}`);
    if (patch.name !== undefined) setLeafText(budgetNode, "bgt:name", patch.name);
    if (patch.description !== undefined) {
      setLeafText(budgetNode, "bgt:description", patch.description);
    }
    if (patch.periodCount !== undefined) {
      if (patch.periodCount < 1) {
        throw new GncXmlError("a budget needs at least one period");
      }
      setLeafText(budgetNode, "bgt:num-periods", String(patch.periodCount));
    }
    if (patch.recurrence !== undefined) {
      const recurrence = patch.recurrence;
      if (!(recurrence.periodType in PERIOD_TYPE_TO_XML)) {
        throw new GncXmlError(
          `unknown recurrence period type ${recurrence.periodType}`,
        );
      }
      if (!Number.isInteger(recurrence.multiplier) || recurrence.multiplier < 1) {
        throw new GncXmlError(
          "recurrence multiplier must be a whole number of 1 or more",
        );
      }
      if (!isIsoCalendarDate(recurrence.start)) {
        throw new GncXmlError(`invalid recurrence start date ${recurrence.start}`);
      }
      if (
        recurrence.weekendAdjust !== "none" &&
        recurrence.weekendAdjust !== "back" &&
        recurrence.weekendAdjust !== "forward"
      ) {
        throw new GncXmlError(`invalid weekend adjustment ${recurrence.weekendAdjust}`);
      }
      const existing = first(budgetNode, "recurrence");
      const replacement = buildRecurrenceNode("bgt:recurrence", recurrence);
      if (existing) {
        budgetNode.children[budgetNode.children.indexOf(existing)] = replacement;
      } else {
        const numPeriods = first(budgetNode, "num-periods");
        const insertAt = numPeriods
          ? budgetNode.children.indexOf(numPeriods) + 1
          : budgetNode.children.length;
        budgetNode.children.splice(insertAt, 0, replacement);
      }
    }
    return this.readBudget(budgetNode);
  }

  deleteBudget(guid: string): void {
    this.assertRichFeature("budgets");
    const budgetNode = this.budgetNodes.get(guid);
    if (!budgetNode) return;
    removeChild(this.book, budgetNode);
    this.budgetNodes.delete(guid);
  }

  /**
   * Period *N*'s `[start, end)` range: `instance(N)` to `instance(N+1)`,
   * where `instance(0)` is the recurrence's own start and `instance(k)` is
   * `nextInstance` applied `k` times -- matching desktop GnuCash's
   * `recurrenceGetPeriodTime`, confirmed against `gnc-budget.cpp`.
   */
  periodRange(budget: XmlBudget, periodIndex: number): BudgetPeriodRange {
    if (periodIndex < 0) {
      throw new GncXmlError("periodIndex must be 0 or greater");
    }
    return {
      start: this.nthRecurrenceInstance(budget.recurrence, periodIndex),
      end: this.nthRecurrenceInstance(budget.recurrence, periodIndex + 1),
    };
  }

  private nthRecurrenceInstance(recurrence: Recurrence, index: number): string {
    let date = recurrence.start;
    for (let step = 0; step < index; step++) {
      const next = nextInstance(recurrence, date);
      if (!next) throw new GncXmlError("recurrence has no further instances");
      date = next;
    }
    return date;
  }

  /**
   * The budget's own per-account KVP frame (`bgt:slots` -> one `slot`
   * keyed by `accountGuid`, `type="frame"`, holding one nested `slot` per
   * set period keyed by its number) -- the exact shape
   * `make_period_data_path` writes in `gnc-budget.cpp`. `create: false`
   * never creates anything, so it can return `undefined`; `create: true`
   * always returns a real frame.
   */
  private findBudgetAccountFrame(
    budgetNode: XmlNode,
    accountGuid: string,
    create: false,
  ): XmlNode | undefined;
  private findBudgetAccountFrame(
    budgetNode: XmlNode,
    accountGuid: string,
    create: true,
  ): XmlNode;
  private findBudgetAccountFrame(
    budgetNode: XmlNode,
    accountGuid: string,
    create: boolean,
  ): XmlNode | undefined {
    if (!create) {
      const slots = first(budgetNode, "slots");
      const accountSlot = slots ? findSlot(slots, accountGuid) : undefined;
      return accountSlot ? first(accountSlot, "value") : undefined;
    }
    const slots = findOrCreateSlots(budgetNode, "bgt");
    const accountSlot =
      findSlot(slots, accountGuid) ??
      (() => {
        const created = node("slot", {}, [
          leaf("slot:key", accountGuid),
          frameSlotValue([]),
        ]);
        slots.children.push(created);
        return created;
      })();
    const frame = first(accountSlot, "value");
    if (!frame) throw new GncXmlError("corrupt budget account frame");
    return frame;
  }

  /** Removes the whole per-account frame once its last period is cleared. */
  private removeBudgetAccountFrameIfEmpty(
    budgetNode: XmlNode,
    accountGuid: string,
  ): void {
    const slots = first(budgetNode, "slots");
    const accountSlot = slots ? findSlot(slots, accountGuid) : undefined;
    const frame = accountSlot ? first(accountSlot, "value") : undefined;
    if (slots && accountSlot && frame?.children.length === 0) {
      removeChild(slots, accountSlot);
    }
  }

  /**
   * Sets (or, with `amount: null`, removes) one account's budgeted amount
   * for one period. Matching real GnuCash: an unset period is simply
   * absent from the KVP tree, never a zero placeholder.
   */
  setBudgetAmount(
    budgetGuid: string,
    accountGuid: string,
    periodIndex: number,
    amount: Money | null,
  ): void {
    this.assertRichFeature("budgets");
    const budgetNode = this.budgetNodes.get(budgetGuid);
    if (!budgetNode) throw new GncXmlError(`unknown budget ${budgetGuid}`);
    if (periodIndex < 0) throw new GncXmlError("periodIndex must be 0 or greater");
    const periodKey = String(periodIndex);

    if (amount === null) {
      const frame = this.findBudgetAccountFrame(budgetNode, accountGuid, false);
      if (!frame) return;
      const existing = children(frame, "slot").find(
        (slot) => decoded(first(slot, "key")) === periodKey,
      );
      if (existing) removeChild(frame, existing);
      this.removeBudgetAccountFrameIfEmpty(budgetNode, accountGuid);
      return;
    }

    const frame = this.findBudgetAccountFrame(budgetNode, accountGuid, true);
    const existing = children(frame, "slot").find(
      (slot) => decoded(first(slot, "key")) === periodKey,
    );
    if (existing) {
      setLeafText(existing, "slot:value", rationalText(amount));
    } else {
      frame.children.push(
        node("slot", {}, [
          leaf("slot:key", periodKey),
          leaf("slot:value", rationalText(amount), { type: "numeric" }),
        ]),
      );
    }
  }

  /** `null` if this account's period has never been set -- never a zero placeholder. */
  budgetAmount(
    budgetGuid: string,
    accountGuid: string,
    periodIndex: number,
  ): Money | null {
    const budgetNode = this.budgetNodes.get(budgetGuid);
    if (!budgetNode) return null;
    const frame = this.findBudgetAccountFrame(budgetNode, accountGuid, false);
    if (!frame) return null;
    const periodKey = String(periodIndex);
    const slot = children(frame, "slot").find(
      (candidate) => decoded(first(candidate, "key")) === periodKey,
    );
    const valueNode = slot ? first(slot, "value") : undefined;
    return valueNode ? rational(text(valueNode)) : null;
  }

  /**
   * Sum of this account's split values whose transaction date falls in the
   * period's `[start, end)` range. Desktop GnuCash computes "actual" the
   * same way every time, live -- it's never stored.
   */
  budgetActual(budgetGuid: string, accountGuid: string, periodIndex: number): Money {
    const budget = this.budget(budgetGuid);
    if (!budget) throw new GncXmlError(`unknown budget ${budgetGuid}`);
    const { start, end } = this.periodRange(budget, periodIndex);
    let total: Money = { num: 0n, denom: 1n };
    for (const transaction of this.transactions()) {
      const day = transaction.datePosted.slice(0, 10);
      if (day < start || day >= end) continue;
      for (const split of transaction.splits) {
        if (split.accountGuid === accountGuid) total = addMoney(total, split.value);
      }
    }
    return total;
  }

  // MARK: lots (GnuCash `gnc:lot` under an account's `<act:lots>`)

  /** Every `gnc:lot` in the book, with its owning account guid and decoded slots. */
  lots(): XmlLot[] {
    const results: XmlLot[] = [];
    for (const [accountGuid, accountNode] of this.accountNodes) {
      const lotsNode = first(accountNode, "lots");
      if (!lotsNode) continue;
      for (const lotNode of children(lotsNode, "lot")) {
        results.push(this.readLot(lotNode, accountGuid));
      }
    }
    return results;
  }

  lot(guid: string): XmlLot | undefined {
    return this.lots().find((candidate) => candidate.guid === guid);
  }

  private readLot(lotNode: XmlNode, accountGuid: string): XmlLot {
    const slots = first(lotNode, "slots");
    const slotValue = (key: string): string => {
      if (!slots) return "";
      const slot = findSlot(slots, key);
      const valueNode = slot ? first(slot, "value") : undefined;
      return valueNode ? decoded(valueNode) : "";
    };
    const invoiceFrame = slots
      ? (() => {
          const slot = findSlot(slots, "gncInvoice");
          return slot ? first(slot, "value") : undefined;
        })()
      : undefined;
    const invoiceGuid = invoiceFrame
      ? (() => {
          const slot = children(invoiceFrame, "slot").find(
            (entry) => decoded(first(entry, "key")) === "invoice-guid",
          );
          const valueNode = slot ? first(slot, "value") : undefined;
          return valueNode ? decoded(valueNode) : null;
        })()
      : null;
    return {
      guid: decoded(first(lotNode, "id")),
      accountGuid,
      title: slotValue("title"),
      notes: slotValue("notes"),
      invoiceGuid: invoiceGuid || null,
    };
  }

  /**
   * Creates a `gnc:lot` under `accountGuid`'s `<act:lots>` (or returns the
   * existing lot with `guid`). Used for invoice/bill posting and security
   * lots, matching desktop GnuCash's own XML shape.
   */
  createLot(
    accountGuid: string,
    guid: string,
    options: {
      readonly title?: string;
      readonly notes?: string;
      readonly invoiceGuid?: string;
    } = {},
  ): XmlLot {
    this.assertRichFeature("lots");
    const existing = this.lot(guid);
    if (existing) return existing;
    const accountNode = this.accountNodes.get(accountGuid);
    if (!accountNode) throw new GncXmlError(`unknown account ${accountGuid}`);
    const entries: XmlNode[] = [];
    if (options.invoiceGuid) {
      entries.push(
        node("slot", {}, [
          leaf("slot:key", "gncInvoice"),
          node("slot:value", { type: "frame" }, [
            node("slot", {}, [
              leaf("slot:key", "invoice-guid"),
              leaf("slot:value", options.invoiceGuid, { type: "guid" }),
            ]),
          ]),
        ]),
      );
    }
    if (options.title !== undefined) {
      entries.push(
        node("slot", {}, [
          leaf("slot:key", "title"),
          leaf("slot:value", options.title, { type: "string" }),
        ]),
      );
    }
    if (options.notes !== undefined) {
      entries.push(
        node("slot", {}, [
          leaf("slot:key", "notes"),
          leaf("slot:value", options.notes, { type: "string" }),
        ]),
      );
    }
    const lotNode = node("gnc:lot", { version: "2.0.0" }, [
      guidNode("lot:id", guid),
      ...(entries.length > 0 ? [node("lot:slots", {}, entries)] : []),
    ]);
    const lotsNode = this.ensureAccountLots(accountGuid, accountNode);
    lotsNode.children.push(lotNode);
    return this.readLot(lotNode, accountGuid);
  }

  /**
   * `first(accountNode, "lots")`, creating and recording a new `<act:lots>`
   * in `accountOrder` when the account had none. Without recording it in
   * `accountOrder`, a lot created on a fresh account would be dropped by
   * `serializeChunks()`'s columnar account renderer.
   */
  private ensureAccountLots(guid: string, accountNode: XmlNode): XmlNode {
    const existing = first(accountNode, "lots");
    if (existing) return existing;
    const created = node("act:lots", {}, []);
    accountNode.children.push(created);
    this.accountOrder.get(guid)?.push({ extra: created });
    return created;
  }

  /**
   * Deletes an empty lot (desktop GnuCash's Lots editor delete action).
   * Refuses while any split still references the lot so book data is never
   * silently orphaned; callers unlink splits first. Removes the containing
   * `<act:lots>` wrapper once its last lot is gone.
   */
  deleteLot(guid: string): XmlLot {
    this.assertRichFeature("lots");
    for (const [accountGuid, accountNode] of this.accountNodes) {
      const lotsNode = first(accountNode, "lots");
      if (!lotsNode) continue;
      const lotNode = children(lotsNode, "lot").find(
        (candidate) => decoded(first(candidate, "id")) === guid,
      );
      if (!lotNode) continue;
      const lot = this.readLot(lotNode, accountGuid);
      for (const transaction of this.transactions()) {
        if (transaction.splits.some((split) => split.lotGuid === guid)) {
          throw new GncXmlError(
            `lot ${guid} still has splits assigned; unlink them before deleting it`,
          );
        }
      }
      removeChild(lotsNode, lotNode);
      if (children(lotsNode, "lot").length === 0) {
        removeChild(accountNode, lotsNode);
        const order = this.accountOrder.get(accountGuid);
        const index = order?.findIndex(
          (slot) => "extra" in slot && slot.extra === lotsNode,
        );
        if (order && index !== undefined && index !== -1) order.splice(index, 1);
      }
      return lot;
    }
    throw new GncXmlError(`unknown lot ${guid}`);
  }

  /**
   * Desktop GnuCash's Lots editor: edits a lot's title and/or notes in
   * place, preserving every other slot on the lot untouched. Returns the
   * updated lot; throws for an unknown guid.
   */
  updateLot(
    guid: string,
    patch: { readonly title?: string; readonly notes?: string },
  ): XmlLot {
    this.assertRichFeature("lots");
    if (patch.title !== undefined && patch.title.length > 200) {
      throw new GncXmlError("Lot title must be 200 characters or fewer.");
    }
    if (patch.notes !== undefined && patch.notes.length > 2000) {
      throw new GncXmlError("Lot notes must be 2000 characters or fewer.");
    }
    for (const [accountGuid, accountNode] of this.accountNodes) {
      const lotsNode = first(accountNode, "lots");
      if (!lotsNode) continue;
      const lotNode = children(lotsNode, "lot").find(
        (candidate) => decoded(first(candidate, "id")) === guid,
      );
      if (!lotNode) continue;
      const slots = setOrCreateChild(lotNode, "slots", () => node("lot:slots", {}, []));
      if (patch.title !== undefined) {
        setStringSlot(slots, "title", patch.title);
      }
      if (patch.notes !== undefined) {
        setStringSlot(slots, "notes", patch.notes);
      }
      return this.readLot(lotNode, accountGuid);
    }
    throw new GncXmlError(`unknown lot ${guid}`);
  }

  /** Assigns (or with `null`, clears) one split's `<split:lot>` assignment. */
  setSplitLot(
    transactionGuid: string,
    splitGuid: string,
    lotGuid: string | null,
  ): void {
    this.assertRichFeature("lots");
    const txIndex = this.transactionTable.indexOf(transactionGuid);
    if (txIndex === undefined) {
      throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    }
    const splitIndex = this.findSplitIndex(txIndex, splitGuid);
    if (splitIndex === undefined) throw new GncXmlError(`unknown split ${splitGuid}`);
    if (lotGuid === null) {
      this.splitLotNode.delete(splitIndex);
    } else {
      const lot = this.lot(lotGuid);
      if (!lot) throw new GncXmlError(`unknown lot ${lotGuid}`);
      const split = this.splitTable.get(splitIndex);
      if (split.accountGuid !== lot.accountGuid) {
        throw new GncXmlError(
          `lot ${lotGuid} belongs to a different account than split ${splitGuid}`,
        );
      }
      this.splitLotNode.set(splitIndex, guidNode("split:lot", lotGuid));
    }
  }

  /** Net balance of every split on `accountGuid` tagged with `lotGuid`. */
  lotBalance(accountGuid: string, lotGuid: string): Money {
    let total: Money = { num: 0n, denom: 1n };
    for (const transaction of this.transactions()) {
      for (const split of transaction.splits) {
        if (split.accountGuid === accountGuid && split.lotGuid === lotGuid) {
          total = addMoney(total, split.value);
        }
      }
    }
    return total;
  }

  /**
   * Desktop GnuCash's "Scrub Account" for a STOCK/MUTUAL account:
   * creates one lot per unlinked buy split, links sale splits to open lots
   * FIFO (splitting a sale into multiple sub-splits when it spans lots),
   * and posts a separate capital gain/loss transaction per lot when the
   * consumed basis differs from proceeds. Idempotent: already linked
   * buys/sales and already-posted gain transactions are left untouched, and
   * nothing is ever deleted.
   */
  scrubAccount(
    accountGuid: string,
    options: ScrubAccountOptions = {},
  ): ScrubAccountResult {
    this.assertRichFeature("lots");
    const account = this.account(accountGuid);
    if (!account) throw new GncXmlError(`unknown account ${accountGuid}`);
    if (account.type !== "STOCK" && account.type !== "MUTUAL") {
      throw new GncXmlError("Lot scrubbing only applies to STOCK or MUTUAL accounts.");
    }
    if (options.gainAccountGuid) {
      const gainAccount = this.account(options.gainAccountGuid);
      if (!gainAccount) {
        throw new GncXmlError(`unknown gainAccountGuid ${options.gainAccountGuid}`);
      }
    }
    const lessMoney = (left: Money, right: Money): boolean =>
      left.num * right.denom < right.num * left.denom;
    const minMoney = (left: Money, right: Money): Money =>
      lessMoney(left, right) ? left : right;

    interface BuyEvent {
      readonly kind: "buy";
      readonly tx: XmlTransaction;
      readonly split: XmlSplit;
      readonly order: number;
      readonly quantity: Money;
    }
    interface StockSplitEvent {
      readonly kind: "stockSplit";
      readonly tx: XmlTransaction;
      readonly split: XmlSplit;
      readonly order: number;
    }
    interface SaleRecordEvent {
      readonly kind: "sale";
      readonly tx: XmlTransaction;
      readonly split: XmlSplit;
      readonly order: number;
    }
    const events: Array<BuyEvent | StockSplitEvent | SaleRecordEvent> = [];
    let order = 0;
    for (const tx of this.transactions()) {
      if (tx.voided) continue;
      for (const split of tx.splits) {
        if (split.accountGuid !== accountGuid) continue;
        const splitIndex = this.splitTable.indexOf(split.guid);
        const slotsNode =
          splitIndex === undefined ? undefined : this.splitSlotsNode.get(splitIndex);
        const splitType =
          slotsNode && findSlot(slotsNode, "split-type")
            ? decoded(first(findSlot(slotsNode, "split-type") as XmlNode, "value"))
            : "";
        // Stock splits are identified by the GnuCash split-type slot, or a
        // zero-value share adjustment created by the stock-split helper.
        if (
          splitType === "stock-split" ||
          (split.value.num === 0n && split.quantity.num !== 0n)
        ) {
          events.push({ kind: "stockSplit", tx, split, order: order++ });
        } else if (split.quantity.num > 0n) {
          events.push({
            kind: "buy",
            tx,
            split,
            order: order++,
            quantity: split.quantity,
          });
        } else if (split.quantity.num < 0n) {
          events.push({ kind: "sale", tx, split, order: order++ });
        }
      }
    }
    events.sort((left, right) => {
      if (left.tx.datePosted !== right.tx.datePosted) {
        return left.tx.datePosted < right.tx.datePosted ? -1 : 1;
      }
      if (left.tx.dateEntered !== right.tx.dateEntered) {
        return left.tx.dateEntered < right.tx.dateEntered ? -1 : 1;
      }
      if (left.tx.guid !== right.tx.guid) return left.tx.guid < right.tx.guid ? -1 : 1;
      return left.order - right.order;
    });

    interface LiveLot {
      readonly guid: string;
      remainingQuantity: Money;
      remainingBasis: Money;
      readonly created: boolean;
    }
    const lots = new Map<string, LiveLot>();
    const createdLotIds: string[] = [];
    const createdTransactionIds: string[] = [];
    const saleReplacements = new Map<
      string,
      {
        readonly tx: XmlTransaction;
        readonly replacements: Array<{
          readonly originalGuid: string;
          readonly pieces: Array<{
            readonly splitGuid: Guid;
            readonly value: Money;
            readonly quantity: Money;
            readonly lotGuid: string;
          }>;
        }>;
      }
    >();
    const gainByLot = new Map<
      string,
      {
        gain: Money;
        proceeds: Money;
        basis: Money;
        saleDate: string;
        currency: CommodityRef;
      }
    >();
    let lotsCreated = 0;
    let salesLinked = 0;
    let splitsAdded = 0;
    let unlinkedSales = 0;

    const findLot = (lotGuid: string): LiveLot => {
      const existing = lots.get(lotGuid);
      if (existing) return existing;
      const lot = {
        guid: lotGuid,
        remainingQuantity: money(0n),
        remainingBasis: money(0n),
        created: false,
      };
      lots.set(lotGuid, lot);
      return lot;
    };

    for (const event of events) {
      if (event.kind === "stockSplit") {
        const lotGuid = event.split.lotGuid;
        const targets = lotGuid
          ? [findLot(lotGuid)].filter((lot) => lot.remainingQuantity.num > 0n)
          : [...lots.values()].filter((lot) => lot.remainingQuantity.num > 0n);
        if (targets.length === 0) continue;
        // A stock split adds shares proportionally, preserving total basis.
        const targetTotal = targets.reduce(
          (total, lot) => addMoney(total, lot.remainingQuantity),
          money(0n),
        );
        if (targetTotal.num === 0n) continue;
        // The split's own quantity is the added shares; infer ratio from the
        // total account quantity before/after where possible: for lot-linked
        // stock splits the recorded share adjustment is proportionally
        // applied to each matching lot using its own balance at that time.
        for (const lot of targets) {
          if (lotGuid) {
            // A lot-linked stock split stores its added shares directly.
            const ratio =
              lot.remainingQuantity.num === 0n
                ? money(1n)
                : divideMoney(
                    addMoney(lot.remainingQuantity, event.split.quantity),
                    lot.remainingQuantity,
                  );
            lot.remainingQuantity = multiplyMoney(lot.remainingQuantity, ratio);
          } else {
            const ratio = divideMoney(
              addMoney(targetTotal, event.split.quantity),
              targetTotal,
            );
            lot.remainingQuantity = multiplyMoney(lot.remainingQuantity, ratio);
          }
        }
        continue;
      }
      if (event.kind === "buy") {
        let lotGuid = event.split.lotGuid;
        if (!lotGuid) {
          lotGuid = newGuid();
          this.createLot(accountGuid, lotGuid, {
            title: `Buy ${event.split.quantity.num}/${event.split.quantity.denom} ${account.name} on ${event.tx.datePosted.slice(0, 10)}`,
          });
          this.setSplitLot(event.tx.guid, event.split.guid, lotGuid);
          lotsCreated += 1;
          createdLotIds.push(lotGuid);
        }
        const lot = findLot(lotGuid);
        lot.remainingQuantity = addMoney(lot.remainingQuantity, event.quantity);
        lot.remainingBasis = addMoney(lot.remainingBasis, event.split.value);
        continue;
      }
      // Sale split. Existing lot-linked sales still consume lot state so a
      // later unlinked sale cannot oversell; they are not relinked or taxed
      // again.
      if (event.split.lotGuid) {
        const lot = lots.get(event.split.lotGuid);
        if (lot && lot.remainingQuantity.num > 0n) {
          const consumed = minMoney(
            negateMoney(event.split.quantity),
            lot.remainingQuantity,
          );
          if (consumed.num > 0n) {
            const portion = divideMoney(consumed, lot.remainingQuantity);
            lot.remainingQuantity = subtractMoney(lot.remainingQuantity, consumed);
            lot.remainingBasis = subtractMoney(
              lot.remainingBasis,
              multiplyMoney(lot.remainingBasis, portion),
            );
          }
        }
        continue;
      }
      const totalSaleQuantity = negateMoney(event.split.quantity);
      if (totalSaleQuantity.num <= 0n) continue;
      let need = totalSaleQuantity;
      const pieces: Array<{
        readonly splitGuid: Guid;
        readonly value: Money;
        readonly quantity: Money;
        readonly lotGuid: string;
      }> = [];
      for (const lot of lots.values()) {
        if (need.num <= 0n) break;
        if (lot.remainingQuantity.num <= 0n) continue;
        if (lot.remainingBasis.num < 0n) continue;
        const consumed = minMoney(need, lot.remainingQuantity);
        const portion = divideMoney(consumed, lot.remainingQuantity);
        const basisConsumed = multiplyMoney(lot.remainingBasis, portion);
        const salePortionRatio = divideMoney(consumed, totalSaleQuantity);
        const valuePiece = multiplyMoney(event.split.value, salePortionRatio);
        pieces.push({
          splitGuid: newGuid(),
          value: valuePiece,
          quantity: negateMoney(consumed),
          lotGuid: lot.guid,
        });
        lot.remainingQuantity = subtractMoney(lot.remainingQuantity, consumed);
        lot.remainingBasis = subtractMoney(lot.remainingBasis, basisConsumed);
        need = subtractMoney(need, consumed);
        const proceeds = negateMoney(valuePiece);
        const currentGain = gainByLot.get(lot.guid) ?? {
          gain: money(0n),
          proceeds: money(0n),
          basis: money(0n),
          saleDate: event.tx.datePosted,
          currency: event.tx.currency ?? { space: "CURRENCY", id: "USD" },
        };
        gainByLot.set(lot.guid, {
          gain: addMoney(currentGain.gain, subtractMoney(proceeds, basisConsumed)),
          proceeds: addMoney(currentGain.proceeds, proceeds),
          basis: addMoney(currentGain.basis, basisConsumed),
          saleDate:
            event.tx.datePosted > currentGain.saleDate
              ? event.tx.datePosted
              : currentGain.saleDate,
          currency: event.tx.currency ?? currentGain.currency,
        });
      }
      if (pieces.length === 0) {
        unlinkedSales += 1;
        continue;
      }
      salesLinked += 1;
      // Preserve the original split GUID on the first piece so existing
      // metadata/reconcile state attaches there; extra pieces are new.
      const originalGuid = event.split.guid as Guid;
      const withOriginalGuid = pieces.map((piece, index) =>
        index === 0 ? { ...piece, splitGuid: originalGuid } : piece,
      );
      if (withOriginalGuid.length === 1) {
        const only = withOriginalGuid[0] as (typeof pieces)[number];
        this.setSplitLot(event.tx.guid, event.split.guid, only.lotGuid);
        if (
          event.split.quantity !== only.quantity ||
          event.split.value !== only.value
        ) {
          // Adjust the single linked split's allocation if sale quantity was
          // partially matched (the rest remains unlinked in a new split).
          const remainingQty = subtractMoney(
            totalSaleQuantity,
            negateMoney(only.quantity),
          );
          if (remainingQty.num > 0n) {
            const remainderValue = subtractMoney(event.split.value, only.value);
            const all: Array<{
              readonly splitGuid: Guid;
              readonly value: Money;
              readonly quantity: Money;
              readonly lotGuid?: string;
            }> = event.tx.splits.map((split) =>
              split.guid === event.split.guid
                ? {
                    splitGuid: split.guid as Guid,
                    value: only.value,
                    quantity: only.quantity,
                    lotGuid: only.lotGuid,
                  }
                : {
                    splitGuid: split.guid as Guid,
                    value: split.value,
                    quantity: split.quantity,
                    ...(split.lotGuid ? { lotGuid: split.lotGuid } : {}),
                  },
            );
            all.push({
              splitGuid: newGuid(),
              value: remainderValue,
              quantity: negateMoney(remainingQty),
            });
            splitsAdded += 1;
            const existing = saleReplacements.get(event.tx.guid);
            if (existing) {
              existing.replacements.push({
                originalGuid: event.split.guid,
                pieces: [
                  {
                    splitGuid: only.splitGuid,
                    value: only.value,
                    quantity: only.quantity,
                    lotGuid: only.lotGuid,
                  },
                  {
                    splitGuid: all[all.length - 1]!.splitGuid,
                    value: remainderValue,
                    quantity: negateMoney(remainingQty),
                    lotGuid: "",
                  },
                ],
              });
            } else {
              saleReplacements.set(event.tx.guid, {
                tx: event.tx,
                replacements: [
                  {
                    originalGuid: event.split.guid,
                    pieces: [
                      {
                        splitGuid: only.splitGuid,
                        value: only.value,
                        quantity: only.quantity,
                        lotGuid: only.lotGuid,
                      },
                      {
                        splitGuid: all[all.length - 1]!.splitGuid,
                        value: remainderValue,
                        quantity: negateMoney(remainingQty),
                        lotGuid: "",
                      },
                    ],
                  },
                ],
              });
            }
          }
        }
      } else {
        splitsAdded += withOriginalGuid.length - 1;
        const existing = saleReplacements.get(event.tx.guid);
        const replacement = {
          originalGuid: event.split.guid,
          pieces: withOriginalGuid,
        };
        if (existing) existing.replacements.push(replacement);
        else
          saleReplacements.set(event.tx.guid, {
            tx: event.tx,
            replacements: [replacement],
          });
      }
    }

    // Apply any sale-split splitting only after every event was planned.
    for (const { tx, replacements } of saleReplacements.values()) {
      const byOriginal = new Map(
        replacements.map((replacement) => [replacement.originalGuid, replacement]),
      );
      const newSplits: UpdateTransactionSplitInput[] = [];
      for (const split of tx.splits) {
        const replacement = byOriginal.get(split.guid);
        if (!replacement) {
          newSplits.push({
            splitGuid: split.guid as Guid,
            accountGuid: split.accountGuid,
            value: split.value,
            quantity: split.quantity,
            memo: split.memo,
            action: split.action,
            reconcileState: split.reconcileState,
            reconcileDate: split.reconcileDate,
            ...(split.lotGuid ? { lotGuid: split.lotGuid } : {}),
          });
          continue;
        }
        replacement.pieces.forEach((piece, index) => {
          newSplits.push({
            splitGuid: piece.splitGuid,
            accountGuid,
            value: piece.value,
            quantity: piece.quantity,
            ...(index === 0
              ? {
                  memo: split.memo,
                  action: split.action,
                  reconcileState: split.reconcileState,
                  reconcileDate: split.reconcileDate,
                }
              : {}),
            ...(piece.lotGuid ? { lotGuid: piece.lotGuid } : {}),
          });
        });
      }
      this.updateTransaction(tx.guid, { splits: newSplits });
    }

    // Resolve/create the capital gain/loss account now that mutations are
    // known, and post one balanced gain transaction per lot with a gain.
    let gainAccountGuid = options.gainAccountGuid ?? null;
    if (!gainAccountGuid) {
      const currencyCode =
        account.commodity?.space === "CURRENCY" ? account.commodity.id : "USD";
      const existing = this.accounts().find(
        (candidate) =>
          candidate.type === "INCOME" &&
          candidate.name === `Orphaned Gains-${currencyCode}`,
      );
      if (existing) gainAccountGuid = existing.guid;
    }
    let gainsPosted = 0;
    let totalGain = money(0n);
    for (const [lotGuid, gain] of gainByLot) {
      if (gain.gain.num === 0n) continue;
      if (!gainAccountGuid) {
        const root = this.accounts().find((candidate) => candidate.type === "ROOT");
        if (!root) throw new GncXmlError("Book has no root account.");
        const currencyName = gain.currency.id;
        const created = this.createAccount(
          {
            name: `Orphaned Gains-${currencyName}`,
            type: "INCOME",
            parentGuid: root.guid,
            commodity: { space: "CURRENCY", id: currencyName },
          },
          newGuid(),
        );
        gainAccountGuid = created.guid;
      }
      const txId = newGuid();
      this.postTransaction(
        {
          currency: gain.currency,
          datePosted: gain.saleDate,
          dateEntered: gain.saleDate,
          description: `Capital gain/loss on ${account.name} (lot ${lotGuid.slice(0, 8)})`,
          splits: [
            {
              accountGuid,
              value: gain.gain,
              quantity: money(0n),
              memo: `Lot ${lotGuid.slice(0, 8)} gain/loss`,
            },
            {
              accountGuid: gainAccountGuid,
              value: negateMoney(gain.gain),
            },
          ],
        },
        { transaction: txId, splits: [newGuid(), newGuid()] },
        { skipTradingAccounts: true },
      );
      gainsPosted += 1;
      createdTransactionIds.push(txId);
      totalGain = addMoney(totalGain, gain.gain);
    }

    return {
      account_id: accountGuid,
      lots_created: lotsCreated,
      sales_linked: salesLinked,
      splits_added: splitsAdded,
      gains_posted: gainsPosted,
      total_gain: totalGain,
      created_lot_ids: createdLotIds,
      created_transaction_ids: createdTransactionIds,
      unlinked_sales: unlinkedSales,
    };
  }

  // MARK: billing terms, tax tables, employees and jobs

  billTerms(): XmlBillTerm[] {
    return [...this.billTermNodes.values()].map((node_) => this.readBillTerm(node_));
  }

  billTerm(guid: string): XmlBillTerm | undefined {
    const node_ = this.billTermNodes.get(guid);
    return node_ ? this.readBillTerm(node_) : undefined;
  }

  private readBillTerm(node_: XmlNode): XmlBillTerm {
    const days = first(node_, "days");
    const proximo = first(node_, "proximo");
    const numberOrNull = (parent: XmlNode | undefined, tag: string): number | null => {
      if (!parent) return null;
      const value = decoded(first(parent, tag));
      return value === "" ? null : Number(value);
    };
    const discountNode = days
      ? first(days, "discount")
      : proximo
        ? first(proximo, "discount")
        : undefined;
    return {
      guid: decoded(first(node_, "guid")),
      name: decoded(first(node_, "name")),
      description: decoded(first(node_, "desc")),
      invisible: decoded(first(node_, "invisible")) === "1",
      dueDays: numberOrNull(days, "due-days"),
      discountDays: days
        ? numberOrNull(days, "disc-days")
        : numberOrNull(proximo, "disc-day"),
      discount: discountNode ? rational(decoded(discountNode)) : null,
      cutoffDay: numberOrNull(proximo, "cutoff-day"),
      dueDay: numberOrNull(proximo, "due-day"),
    };
  }

  createBillTerm(input: CreateBillTermInput, guid: Guid): XmlBillTerm {
    this.assertRichFeature("billing terms");
    if (this.billTermNodes.has(guid)) {
      throw new GncXmlError(`duplicate billing terms ${guid}`);
    }
    if (!input.name.trim()) throw new GncXmlError("Enter a billing terms name.");
    const children_: XmlNode[] = [
      guidNode("billterm:guid", guid),
      leaf("billterm:name", input.name.trim()),
      leaf("billterm:desc", input.description ?? ""),
      leaf("billterm:refcount", "0"),
      leaf("billterm:invisible", "0"),
    ];
    if (input.cutoffDay !== undefined || input.dueDay !== undefined) {
      if (input.cutoffDay === undefined || input.dueDay === undefined) {
        throw new GncXmlError("Proximo terms require both cutoffDay and dueDay.");
      }
      if (input.dueDays !== undefined) {
        throw new GncXmlError("Proximo terms cannot also specify day-based due days.");
      }
      const proximoChildren: XmlNode[] = [
        leaf("bt-prox:cutoff-day", String(input.cutoffDay)),
        leaf("bt-prox:due-day", String(input.dueDay)),
      ];
      if (input.discountDays !== undefined) {
        proximoChildren.push(leaf("bt-prox:disc-day", String(input.discountDays)));
      }
      if (input.discount !== undefined) {
        proximoChildren.push(leaf("bt-prox:discount", rationalText(input.discount)));
      }
      children_.push(node("billterm:proximo", {}, proximoChildren));
    } else {
      const daysChildren: XmlNode[] = [];
      if (input.dueDays !== undefined) {
        daysChildren.push(leaf("bt-days:due-days", String(input.dueDays)));
      }
      if (input.discountDays !== undefined) {
        daysChildren.push(leaf("bt-days:disc-days", String(input.discountDays)));
      }
      if (input.discount !== undefined) {
        daysChildren.push(leaf("bt-days:discount", rationalText(input.discount)));
      }
      if (daysChildren.length > 0) {
        children_.push(node("billterm:days", {}, daysChildren));
      }
    }
    const node_ = node("gnc:GncBillTerm", { version: "2.0.0" }, children_);
    this.book.children.push(node_);
    this.billTermNodes.set(guid, node_);
    return this.readBillTerm(node_);
  }

  updateBillTerm(guid: string, patch: UpdateBillTermInput): XmlBillTerm {
    this.assertRichFeature("billing terms");
    const node_ = this.billTermNodes.get(guid);
    if (!node_) throw new GncXmlError(`unknown billing terms ${guid}`);
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw new GncXmlError("Enter a billing terms name.");
      setLeafText(node_, "billterm:name", patch.name.trim());
    }
    if (patch.description !== undefined) {
      setLeafText(node_, "billterm:desc", patch.description);
    }
    const hasDaysDuePatch = patch.dueDays !== undefined;
    const hasProximoPatch = patch.cutoffDay !== undefined || patch.dueDay !== undefined;
    const hasDiscountPatch =
      patch.discountDays !== undefined || patch.discount !== undefined;
    if (hasDaysDuePatch && hasProximoPatch) {
      throw new GncXmlError(
        "Choose either day-based terms or Proximo terms, not both.",
      );
    }
    if (hasDaysDuePatch || hasProximoPatch || hasDiscountPatch) {
      const current = this.readBillTerm(node_);
      const useProximo =
        hasProximoPatch || (!hasDaysDuePatch && current.dueDay !== null);
      if (useProximo && hasDaysDuePatch) {
        throw new GncXmlError("Proximo terms cannot also specify day-based due days.");
      }
      for (const old of [...children(node_, "days"), ...children(node_, "proximo")]) {
        removeChild(node_, old);
      }
      if (useProximo) {
        const cutoff = patch.cutoffDay ?? current.cutoffDay;
        const due = patch.dueDay ?? current.dueDay;
        if (cutoff === null || due === null) {
          throw new GncXmlError("Proximo terms require both cutoffDay and dueDay.");
        }
        const discDays = patch.discountDays ?? current.discountDays;
        const discount = patch.discount ?? current.discount;
        const proximoChildren: XmlNode[] = [
          leaf("bt-prox:cutoff-day", String(cutoff)),
          leaf("bt-prox:due-day", String(due)),
        ];
        if (discDays !== null) {
          proximoChildren.push(leaf("bt-prox:disc-day", String(discDays)));
        }
        if (discount !== null) {
          proximoChildren.push(leaf("bt-prox:discount", rationalText(discount)));
        }
        node_.children.push(node("billterm:proximo", {}, proximoChildren));
      } else {
        const due = patch.dueDays ?? current.dueDays;
        const discDays = patch.discountDays ?? current.discountDays;
        const discount = patch.discount ?? current.discount;
        const daysChildren: XmlNode[] = [];
        if (due !== null) daysChildren.push(leaf("bt-days:due-days", String(due)));
        if (discDays !== null)
          daysChildren.push(leaf("bt-days:disc-days", String(discDays)));
        if (discount !== null) {
          daysChildren.push(leaf("bt-days:discount", rationalText(discount)));
        }
        if (daysChildren.length > 0) {
          node_.children.push(node("billterm:days", {}, daysChildren));
        }
      }
    }
    return this.readBillTerm(node_);
  }

  billTermInUse(guid: string): boolean {
    return (
      this.invoices().some((invoice) => invoice.termsGuid === guid) ||
      this.bills().some((bill) => bill.termsGuid === guid) ||
      [...this.customerNodes.values(), ...this.vendorNodes.values()].some((node_) => {
        const terms = first(node_, "terms");
        return terms
          ? decoded(terms) === guid || terms.attributes.guid === guid
          : false;
      })
    );
  }

  deleteBillTerm(guid: string): void {
    this.assertRichFeature("billing terms");
    const node_ = this.billTermNodes.get(guid);
    if (!node_) return;
    removeChild(this.book, node_);
    this.billTermNodes.delete(guid);
  }

  taxTables(): XmlTaxTable[] {
    return [...this.taxTableNodes.values()].map((node_) => this.readTaxTable(node_));
  }

  taxTable(guid: string): XmlTaxTable | undefined {
    const node_ = this.taxTableNodes.get(guid);
    return node_ ? this.readTaxTable(node_) : undefined;
  }

  private readTaxTable(node_: XmlNode): XmlTaxTable {
    const entries: XmlTaxTableEntry[] = [];
    const entriesContainer = first(node_, "entries");
    if (entriesContainer) {
      for (const entry of children(entriesContainer, "GncTaxTableEntry")) {
        const accountGuid = decoded(first(entry, "acct"));
        const amountText = decoded(first(entry, "amount"));
        if (!accountGuid || !amountText) continue;
        const type = decoded(first(entry, "type")) === "VALUE" ? "VALUE" : "PERCENT";
        entries.push({ accountGuid, amount: rational(amountText), type });
      }
    }
    return {
      guid: decoded(first(node_, "guid")),
      name: decoded(first(node_, "name")),
      invisible: decoded(first(node_, "invisible")) === "1",
      entries,
    };
  }

  private taxTableEntryNodes(entries: readonly XmlTaxTableEntry[]): XmlNode[] {
    return entries.map((entry) =>
      node("gnc:GncTaxTableEntry", {}, [
        guidNode("tte:acct", entry.accountGuid),
        leaf("tte:amount", rationalText(entry.amount)),
        leaf("tte:type", entry.type),
      ]),
    );
  }

  createTaxTable(input: CreateTaxTableInput, guid: Guid): XmlTaxTable {
    this.assertRichFeature("tax tables");
    if (this.taxTableNodes.has(guid)) {
      throw new GncXmlError(`duplicate tax table ${guid}`);
    }
    if (!input.name.trim()) throw new GncXmlError("Enter a tax table name.");
    const node_ = node("gnc:GncTaxTable", { version: "2.0.0" }, [
      guidNode("taxtable:guid", guid),
      leaf("taxtable:name", input.name.trim()),
      leaf("taxtable:refcount", "0"),
      leaf("taxtable:invisible", "0"),
      node("taxtable:entries", {}, this.taxTableEntryNodes(input.entries)),
    ]);
    this.book.children.push(node_);
    this.taxTableNodes.set(guid, node_);
    return this.readTaxTable(node_);
  }

  updateTaxTable(guid: string, patch: UpdateTaxTableInput): XmlTaxTable {
    this.assertRichFeature("tax tables");
    const node_ = this.taxTableNodes.get(guid);
    if (!node_) throw new GncXmlError(`unknown tax table ${guid}`);
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw new GncXmlError("Enter a tax table name.");
      setLeafText(node_, "taxtable:name", patch.name.trim());
    }
    if (patch.entries !== undefined) {
      const existing = first(node_, "entries");
      const replacement = node(
        "taxtable:entries",
        {},
        this.taxTableEntryNodes(patch.entries),
      );
      if (existing) {
        node_.children[node_.children.indexOf(existing)] = replacement;
      } else {
        node_.children.push(replacement);
      }
    }
    return this.readTaxTable(node_);
  }

  taxTableInUse(guid: string): boolean {
    const options = this.bookOptions();
    return (
      options.defaultCustomerTaxTableGuid === guid ||
      options.defaultVendorTaxTableGuid === guid ||
      this.customers().some((customer) => customer.taxTableGuid === guid) ||
      this.vendors().some((vendor) => vendor.taxTableGuid === guid) ||
      this.invoices().some((invoice) =>
        this.invoiceEntries(invoice.guid).some((entry) => entry.taxTableGuid === guid),
      ) ||
      this.bills().some((bill) =>
        this.billEntries(bill.guid).some((entry) => entry.taxTableGuid === guid),
      )
    );
  }

  deleteTaxTable(guid: string): void {
    this.assertRichFeature("tax tables");
    const node_ = this.taxTableNodes.get(guid);
    if (!node_) return;
    removeChild(this.book, node_);
    this.taxTableNodes.delete(guid);
  }

  employees(): XmlEmployee[] {
    return [...this.employeeNodes.values()].map((node_) => this.readEmployee(node_));
  }

  employee(guid: string): XmlEmployee | undefined {
    const node_ = this.employeeNodes.get(guid);
    return node_ ? this.readEmployee(node_) : undefined;
  }

  private readEmployee(node_: XmlNode): XmlEmployee {
    const address = first(node_, "addr");
    const addressField = (name: string): string =>
      address ? decoded(first(address, name)) : "";
    const workdayText = decoded(first(node_, "workday"));
    const rateText = decoded(first(node_, "rate"));
    const ccard = first(node_, "ccard");
    return {
      guid: decoded(first(node_, "guid")),
      username: decoded(first(node_, "username")),
      employeeId: decoded(first(node_, "id")),
      addressName: addressField("name"),
      addressLine1: addressField("addr1"),
      addressLine2: addressField("addr2"),
      addressLine3: addressField("addr3"),
      addressLine4: addressField("addr4"),
      phone: addressField("phone"),
      fax: addressField("fax"),
      email: addressField("email"),
      language: decoded(first(node_, "language")) || "en",
      acl: decoded(first(node_, "acl")) || "all",
      active: decoded(first(node_, "active")) !== "0",
      workday: workdayText ? rational(workdayText) : { num: 8n, denom: 1n },
      rate: rateText ? rational(rateText) : { num: 0n, denom: 1n },
      currency: readCommodityRef(node_, "currency"),
      termsGuid: optionalGuidValue(node_, "terms"),
      ccardGuid: ccard ? ccard.attributes.guid || decoded(ccard) || null : null,
    };
  }

  createEmployee(input: CreateEmployeeInput, guid: Guid): XmlEmployee {
    this.assertRichFeature("employees");
    if (this.employeeNodes.has(guid)) {
      throw new GncXmlError(`duplicate employee ${guid}`);
    }
    const username = input.username.trim();
    if (!username) throw new GncXmlError("Enter an employee username.");
    const node_ = node("gnc:GncEmployee", { version: "2.0.0" }, [
      guidNode("employee:guid", guid),
      leaf("employee:username", username),
      leaf("employee:id", input.employeeId ?? ""),
      node("employee:addr", { version: "2.0.0" }, [
        leaf("addr:name", input.addressName ?? ""),
        leaf("addr:addr1", input.addressLine1 ?? ""),
        leaf("addr:addr2", input.addressLine2 ?? ""),
        leaf("addr:addr3", input.addressLine3 ?? ""),
        leaf("addr:addr4", input.addressLine4 ?? ""),
        leaf("addr:phone", input.phone ?? ""),
        leaf("addr:fax", input.fax ?? ""),
        leaf("addr:email", input.email ?? ""),
      ]),
      leaf("employee:language", input.language ?? "en"),
      leaf("employee:acl", input.acl ?? "all"),
      leaf("employee:active", input.active === false ? "0" : "1"),
      leaf("employee:workday", rationalText(input.workday ?? { num: 8n, denom: 1n })),
      leaf("employee:rate", rationalText(input.rate ?? { num: 0n, denom: 1n })),
      commodityNode("employee:currency", input.currency),
      ...(input.termsGuid ? [guidNode("employee:terms", input.termsGuid)] : []),
      ...(input.ccardGuid ? [guidNode("employee:ccard", input.ccardGuid)] : []),
    ]);
    this.book.children.push(node_);
    this.employeeNodes.set(guid, node_);
    return this.readEmployee(node_);
  }

  updateEmployee(guid: string, patch: UpdateEmployeeInput): XmlEmployee {
    this.assertRichFeature("employees");
    const node_ = this.employeeNodes.get(guid);
    if (!node_) throw new GncXmlError(`unknown employee ${guid}`);
    if (patch.username !== undefined) {
      const username = patch.username.trim();
      if (!username) throw new GncXmlError("Enter an employee username.");
      setLeafText(node_, "employee:username", username);
    }
    if (patch.employeeId !== undefined) {
      setLeafText(node_, "employee:id", patch.employeeId);
    }
    if (patch.language !== undefined) {
      setLeafText(node_, "employee:language", patch.language || "en");
    }
    if (patch.acl !== undefined) setLeafText(node_, "employee:acl", patch.acl || "all");
    if (patch.active !== undefined) {
      setLeafText(node_, "employee:active", patch.active ? "1" : "0");
    }
    if (patch.workday !== undefined) {
      setLeafText(node_, "employee:workday", rationalText(patch.workday));
    }
    if (patch.rate !== undefined) {
      setLeafText(node_, "employee:rate", rationalText(patch.rate));
    }
    if (patch.currency !== undefined) {
      const currency = first(node_, "currency");
      if (currency) {
        setLeafText(currency, "cmdty:space", patch.currency.space);
        setLeafText(currency, "cmdty:id", patch.currency.id);
      } else {
        node_.children.push(commodityNode("employee:currency", patch.currency));
      }
    }
    if (patch.termsGuid !== undefined) {
      setOptionalGuidChild(node_, "terms", patch.termsGuid);
    }
    if (patch.ccardGuid !== undefined) {
      const existing = first(node_, "ccard");
      if (existing) removeChild(node_, existing);
      if (patch.ccardGuid) {
        node_.children.push(guidNode("employee:ccard", patch.ccardGuid));
      }
    }
    const addressFields: Array<[keyof UpdateEmployeeInput, string]> = [
      ["addressName", "addr:name"],
      ["addressLine1", "addr:addr1"],
      ["addressLine2", "addr:addr2"],
      ["addressLine3", "addr:addr3"],
      ["addressLine4", "addr:addr4"],
      ["phone", "addr:phone"],
      ["fax", "addr:fax"],
      ["email", "addr:email"],
    ];
    if (addressFields.some(([key]) => patch[key] !== undefined)) {
      const address =
        first(node_, "addr") ??
        setOrCreateChild(node_, "addr", () =>
          node("employee:addr", { version: "2.0.0" }, []),
        );
      for (const [key, tag] of addressFields) {
        const value = patch[key];
        if (value !== undefined) setLeafText(address, tag, String(value));
      }
    }
    return this.readEmployee(node_);
  }

  deleteEmployee(guid: string): void {
    this.assertRichFeature("employees");
    const node_ = this.employeeNodes.get(guid);
    if (!node_) return;
    removeChild(this.book, node_);
    this.employeeNodes.delete(guid);
  }

  employeeInUse(guid: string): boolean {
    return [...this.invoiceNodes.values()].some((node_) => {
      const owner = first(node_, "owner");
      return owner ? decoded(first(owner, "id")) === guid : false;
    });
  }

  jobs(): XmlJob[] {
    return [...this.jobNodes.values()].map((node_) => this.readJob(node_));
  }

  job(guid: string): XmlJob | undefined {
    const node_ = this.jobNodes.get(guid);
    return node_ ? this.readJob(node_) : undefined;
  }

  private readJob(node_: XmlNode): XmlJob {
    const owner = first(node_, "owner");
    return {
      guid: decoded(first(node_, "guid")),
      jobNumber: decoded(first(node_, "id")),
      name: decoded(first(node_, "name")),
      reference: decoded(first(node_, "reference")),
      ownerType: owner ? decoded(first(owner, "type")) : "",
      ownerGuid: owner ? decoded(first(owner, "id")) : "",
      active: decoded(first(node_, "active")) !== "0",
      rate: readNumericSlotDirect(first(node_, "slots"), "job-rate") ?? money(0n),
    };
  }

  createJob(input: CreateJobInput, guid: Guid): XmlJob {
    this.assertRichFeature("jobs");
    if (this.jobNodes.has(guid)) throw new GncXmlError(`duplicate job ${guid}`);
    const name = input.name.trim();
    if (!name) throw new GncXmlError("Enter a job name.");
    const children_: XmlNode[] = [
      guidNode("job:guid", guid),
      leaf("job:id", input.jobNumber),
      leaf("job:name", name),
      leaf("job:reference", input.reference ?? ""),
    ];
    if (input.ownerGuid) {
      children_.push(
        node("job:owner", { version: "2.0.0" }, [
          leaf("owner:type", input.ownerType ?? "gncCustomer"),
          guidNode("owner:id", input.ownerGuid),
        ]),
      );
    }
    children_.push(leaf("job:active", input.active === false ? "0" : "1"));
    const node_ = node("gnc:GncJob", { version: "2.0.0" }, children_);
    if (input.rate && input.rate.num !== 0n) {
      setNumericSlot(findOrCreateSlots(node_, "job"), "job-rate", input.rate);
    }
    this.book.children.push(node_);
    this.jobNodes.set(guid, node_);
    return this.readJob(node_);
  }

  updateJob(guid: string, patch: UpdateJobInput): XmlJob {
    this.assertRichFeature("jobs");
    const node_ = this.jobNodes.get(guid);
    if (!node_) throw new GncXmlError(`unknown job ${guid}`);
    if (patch.jobNumber !== undefined) setLeafText(node_, "job:id", patch.jobNumber);
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name) throw new GncXmlError("Enter a job name.");
      setLeafText(node_, "job:name", name);
    }
    if (patch.reference !== undefined) {
      setLeafText(node_, "job:reference", patch.reference);
    }
    if (patch.active !== undefined) {
      setLeafText(node_, "job:active", patch.active ? "1" : "0");
    }
    if (patch.rate !== undefined) {
      const slots = first(node_, "slots");
      if (patch.rate.num === 0n) {
        if (slots) {
          setNumericSlot(slots, "job-rate", null);
          if (slots.children.length === 0) removeChild(node_, slots);
        }
      } else {
        setNumericSlot(
          slots ?? findOrCreateSlots(node_, "job"),
          "job-rate",
          patch.rate,
        );
      }
    }
    if (patch.ownerType !== undefined || patch.ownerGuid !== undefined) {
      const current = this.readJob(node_);
      const ownerType = patch.ownerType ?? current.ownerType;
      const ownerGuid = patch.ownerGuid ?? current.ownerGuid;
      const existing = first(node_, "owner");
      if (existing) removeChild(node_, existing);
      if (ownerGuid) {
        node_.children.push(
          node("job:owner", { version: "2.0.0" }, [
            leaf("owner:type", ownerType || "gncCustomer"),
            guidNode("owner:id", ownerGuid),
          ]),
        );
      }
    }
    return this.readJob(node_);
  }

  jobInUse(guid: string): boolean {
    return [...this.invoices(), ...this.bills()].some(
      (document) => document.ownerType === "gncJob" && document.ownerGuid === guid,
    );
  }

  deleteJob(guid: string): void {
    this.assertRichFeature("jobs");
    const node_ = this.jobNodes.get(guid);
    if (!node_) return;
    if (this.jobInUse(guid)) {
      throw new GncXmlError(
        "This job is referenced by an invoice or bill and cannot be deleted.",
      );
    }
    removeChild(this.book, node_);
    this.jobNodes.delete(guid);
  }

  // MARK: budget notes and default budget

  private budgetNotesFrame(budgetNode: XmlNode, create: boolean): XmlNode | undefined {
    if (!create) {
      const slots = first(budgetNode, "slots");
      const slot = slots ? findSlot(slots, "notes") : undefined;
      const value = slot ? first(slot, "value") : undefined;
      return value?.attributes.type === "frame" ? value : undefined;
    }
    const slots = findOrCreateSlots(budgetNode, "bgt");
    let slot = findSlot(slots, "notes");
    if (!slot) {
      slot = node("slot", {}, [
        leaf("slot:key", "notes"),
        node("slot:value", { type: "frame" }, []),
      ]);
      slots.children.push(slot);
    }
    let value = first(slot, "value");
    if (!value) {
      value = node("slot:value", { type: "frame" }, []);
      slot.children.push(value);
    }
    return value;
  }

  private budgetAccountNotesFrame(
    budgetNode: XmlNode,
    accountGuid: string,
    create: boolean,
  ): XmlNode | undefined {
    const notesFrame = this.budgetNotesFrame(budgetNode, create);
    if (!notesFrame) return undefined;
    let slot = findSlot(notesFrame, accountGuid);
    if (!slot) {
      if (!create) return undefined;
      slot = node("slot", {}, [
        leaf("slot:key", accountGuid),
        node("slot:value", { type: "frame" }, []),
      ]);
      notesFrame.children.push(slot);
    }
    let value = first(slot, "value");
    if (!value) {
      if (!create) return undefined;
      value = node("slot:value", { type: "frame" }, []);
      slot.children.push(value);
    }
    return value;
  }

  /**
   * Desktop GnuCash's Budget Notes: a string stored on the budget at KVP
   * path `notes/<account-guid>/<period-index>` (`gnc_budget_set_account_period_note`
   * uses the frame path `notes`, account GUID, period). Returns `null`
   * when no note has been set for that cell.
   */
  budgetNote(
    budgetGuid: string,
    accountGuid: string,
    periodIndex: number,
  ): string | null {
    const budgetNode = this.budgetNodes.get(budgetGuid);
    if (!budgetNode) throw new GncXmlError(`unknown budget ${budgetGuid}`);
    if (periodIndex < 0) throw new GncXmlError("periodIndex must be 0 or greater");
    const frame = this.budgetAccountNotesFrame(budgetNode, accountGuid, false);
    if (!frame) return null;
    const slot = children(frame, "slot").find(
      (candidate) => decoded(first(candidate, "key")) === String(periodIndex),
    );
    const value = slot ? first(slot, "value") : undefined;
    return value ? decoded(value) : null;
  }

  /** Sets (or with `null`/empty text clears) one account-period's budget note. */
  setBudgetNote(
    budgetGuid: string,
    accountGuid: string,
    periodIndex: number,
    note: string | null,
  ): void {
    this.assertRichFeature("budgets");
    const budgetNode = this.budgetNodes.get(budgetGuid);
    if (!budgetNode) throw new GncXmlError(`unknown budget ${budgetGuid}`);
    if (periodIndex < 0) throw new GncXmlError("periodIndex must be 0 or greater");
    if (note === null || note === "") {
      const frame = this.budgetAccountNotesFrame(budgetNode, accountGuid, false);
      if (!frame) return;
      const existing = children(frame, "slot").find(
        (candidate) => decoded(first(candidate, "key")) === String(periodIndex),
      );
      if (existing) removeChild(frame, existing);
      return;
    }
    const frame = this.budgetAccountNotesFrame(
      budgetNode,
      accountGuid,
      true,
    ) as XmlNode;
    const existing = children(frame, "slot").find(
      (candidate) => decoded(first(candidate, "key")) === String(periodIndex),
    );
    if (existing) {
      const valueNode = first(existing, "value");
      if (valueNode) {
        valueNode.children.length = 0;
        valueNode.text = escapeXml(note);
      } else {
        existing.children.push(leaf("slot:value", note, { type: "string" }));
      }
    } else {
      frame.children.push(
        node("slot", {}, [
          leaf("slot:key", String(periodIndex)),
          leaf("slot:value", note, { type: "string" }),
        ]),
      );
    }
  }

  /**
   * The book's default budget guid. Desktop GnuCash 5 stores it at
   * `book:slots/options/Budgeting/Default Budget` (GUID KVP), while older
   * Saldima files used the flat `book:slots/default-budget` slot; both are
   * read, with the real GnuCash option taking precedence.
   */
  defaultBudgetGuid(): string | null {
    const slots = first(this.book, "slots");
    if (!slots) return null;
    const options = findFrameValue(slots, "options");
    const budgeting = findFrameValue(options, "Budgeting");
    const option = readTypedFrameEntry(budgeting, "Default Budget");
    if (option && option.text.trim()) return option.text.trim();
    const slot = findSlot(slots, "default-budget");
    const value = slot ? first(slot, "value") : undefined;
    const guid = value ? decoded(value) : "";
    return guid || null;
  }

  /** Sets or clears the book's default budget in GnuCash's real option path plus the legacy slot. */
  setDefaultBudget(guid: string | null): void {
    this.assertRichFeature("budgets");
    if (guid !== null && !this.budgetNodes.has(guid)) {
      throw new GncXmlError(`unknown budget ${guid}`);
    }
    const slots = findOrCreateSlots(this.book, "book");
    if (guid === null) {
      const existing = findSlot(slots, "default-budget");
      if (existing) removeChild(slots, existing);
      const options = findFrameValue(slots, "options");
      const budgeting = findFrameValue(options, "Budgeting");
      if (budgeting) {
        removeFrameEntry(budgeting, "Default Budget");
        pruneEmptyFrameSlot(options as XmlNode, "Budgeting");
        pruneEmptyFrameSlot(slots, "options");
      }
      if (slots.children.length === 0) removeChild(this.book, slots);
      return;
    }
    setGuidSlot(slots, "default-budget", guid);
    const options = findOrCreateFrameValue(slots, "options");
    const budgeting = findOrCreateFrameValue(options, "Budgeting");
    setTypedFrameEntry(budgeting, "Default Budget", "guid", guid);
  }

  // MARK: book options / business info

  /**
   * Reads desktop GnuCash's Book Options -> Business values from the real
   * slot path `book:slots/options/Business/<key>` (`gnc:book-get-option-value`),
   * plus Saldima's invoice print style/footer stored in the same frame.
   */
  bookBusinessInfo(): BookBusinessInfo {
    const slots = first(this.book, "slots");
    const options = findFrameValue(slots, "options");
    const business = findFrameValue(options, "Business");
    const entries = new Map<string, string>();
    if (business) {
      for (const entry of children(business, "slot")) {
        const key = decoded(first(entry, "key"));
        const value = first(entry, "value");
        if (key && value) entries.set(key, decoded(value));
      }
    }
    const text = (key: string): string => entries.get(key) ?? "";
    const styleRaw = entries.get("Invoice Style") ?? "classic";
    const invoiceStyle: InvoicePrintStyle = (
      INVOICE_PRINT_STYLES as readonly string[]
    ).includes(styleRaw)
      ? (styleRaw as InvoicePrintStyle)
      : "classic";
    return {
      companyName: text("Company Name"),
      companyAddress: text("Company Address"),
      companyId: text("Company ID"),
      companyPhone: text("Company Phone Number"),
      companyFax: text("Company Fax Number"),
      companyWebsiteUrl: text("Company Website URL"),
      companyEmail: text("Company Email Address"),
      companyContactPerson: text("Company Contact Person"),
      invoiceStyle,
      invoiceFooter: text("Invoice Footer"),
    };
  }

  /**
   * Updates only the supplied Business options, preserving every other
   * book/options slot and unknown option entry. Empty/null values remove
   * their entry; empty frames and an empty `book:slots` node are pruned.
   */
  updateBookBusinessInfo(patch: UpdateBookBusinessInfoInput): BookBusinessInfo {
    if (patch.invoiceStyle !== undefined && patch.invoiceStyle !== null) {
      if (!(INVOICE_PRINT_STYLES as readonly string[]).includes(patch.invoiceStyle)) {
        throw new GncXmlError(
          `Invoice style must be one of ${INVOICE_PRINT_STYLES.join(", ")}`,
        );
      }
    }
    const keys: Array<[keyof UpdateBookBusinessInfoInput, string]> = [
      ["companyName", "Company Name"],
      ["companyAddress", "Company Address"],
      ["companyId", "Company ID"],
      ["companyPhone", "Company Phone Number"],
      ["companyFax", "Company Fax Number"],
      ["companyWebsiteUrl", "Company Website URL"],
      ["companyEmail", "Company Email Address"],
      ["companyContactPerson", "Company Contact Person"],
      ["invoiceStyle", "Invoice Style"],
      ["invoiceFooter", "Invoice Footer"],
    ];
    const hasChange = keys.some(([field]) => patch[field] !== undefined);
    if (!hasChange) return this.bookBusinessInfo();
    const slots = findOrCreateSlots(this.book, "book");
    const options = findOrCreateFrameValue(slots, "options");
    const business = findOrCreateFrameValue(options, "Business");
    for (const [field, key] of keys) {
      const raw = patch[field];
      if (raw === undefined) continue;
      const value = raw === null ? null : String(raw);
      if (value === null || value === "") {
        removeFrameEntry(business, key);
      } else {
        setFrameEntry(business, key, "string", value);
      }
    }
    pruneEmptyFrameSlot(options, "Business");
    pruneEmptyFrameSlot(slots, "options");
    if (slots.children.length === 0) removeChild(this.book, slots);
    return this.bookBusinessInfo();
  }

  /** Reads GnuCash's full Book Options: Accounts, Business defaults, Tax and Counters. */
  bookOptions(): BookOptions {
    const slots = first(this.book, "slots");
    const options = findFrameValue(slots, "options");
    const accounts = findFrameValue(options, "Accounts");
    const business = findFrameValue(options, "Business");
    const tax = findFrameValue(options, "Tax");
    const booleanValue = (frame: XmlNode | undefined, key: string): boolean => {
      const entry = readTypedFrameEntry(frame, key);
      if (!entry) return false;
      const value = entry.text.trim().toLowerCase();
      return value === "t" || value === "true" || value === "1" || value === "yes";
    };
    const guidValue = (frame: XmlNode | undefined, key: string): string | null => {
      const entry = readTypedFrameEntry(frame, key);
      return entry && entry.text.trim() ? entry.text.trim() : null;
    };
    const daysEntry = readTypedFrameEntry(
      accounts,
      "Day Threshold for Read-Only Transactions (red line)",
    );
    const parsedDays = daysEntry ? Number(daysEntry.text.trim()) : 0;
    const autoReadOnlyDays =
      Number.isFinite(parsedDays) && parsedDays >= 0
        ? Math.min(3650, Math.trunc(parsedDays))
        : 0;
    const fancyEntry = readTypedFrameEntry(business, "Fancy Date Format");
    const fancyFrame =
      fancyEntry?.value.attributes.type === "frame" ? fancyEntry.value : undefined;
    const fancyFormatRaw = readTypedFrameEntry(fancyFrame, "fmt")?.text.trim() ?? "";
    const fancyFormat: FancyDateFormatStyle = (
      FANCY_DATE_FORMATS as readonly string[]
    ).includes(fancyFormatRaw)
      ? (fancyFormatRaw as FancyDateFormatStyle)
      : "us";
    const fancyMonthsRaw = readTypedFrameEntry(fancyFrame, "month")?.text.trim() ?? "";
    const fancyMonths: FancyMonthFormat = (
      FANCY_MONTH_FORMATS as readonly string[]
    ).includes(fancyMonthsRaw)
      ? (fancyMonthsRaw as FancyMonthFormat)
      : "number";
    const fancyYearsRaw = readTypedFrameEntry(fancyFrame, "years")?.text.trim();
    const fancyYears =
      fancyYearsRaw === undefined
        ? true
        : !(
            fancyYearsRaw === "0" ||
            fancyYearsRaw.toLowerCase() === "false" ||
            fancyYearsRaw.toLowerCase() === "f"
          );
    const fancyCustom = readTypedFrameEntry(fancyFrame, "custom")?.text ?? "";
    // GnuCash's Tax Report Options identity lives directly under book slots
    // in the `tax_US` frame (`tax_US/name`, `tax_US/type`). Older book
    // versions nested it under a `book` frame, which GnuCash still migrates
    // on read; read both so either round-trips without losing the identity.
    const taxUsFrame =
      findFrameValue(slots, "tax_US") ??
      findFrameValue(findFrameValue(slots, "book"), "tax_US");
    const taxTypeRaw = readTypedFrameEntry(taxUsFrame, "type")?.text.trim() ?? "";
    const taxType = (TAX_ENTITY_TYPES as readonly string[]).includes(taxTypeRaw)
      ? (taxTypeRaw as TaxEntityType)
      : "";
    const counterValues = findFrameValue(slots, "counters");
    const counterFormats = findFrameValue(slots, "counter_formats");
    const counters = {} as Record<BookCounterKind, BookCounterState>;
    for (const kind of BOOK_COUNTER_KINDS) {
      const path = BOOK_COUNTER_PATHS[kind];
      const valueEntry = readTypedFrameEntry(counterValues, path);
      const rawValue = valueEntry ? Number(valueEntry.text.trim()) : 0;
      const value =
        Number.isFinite(rawValue) && rawValue > 0
          ? Math.min(999999999, Math.trunc(rawValue))
          : 0;
      const format = readTypedFrameEntry(counterFormats, path)?.text ?? "";
      counters[kind] = { value, format };
    }
    return {
      useTradingAccounts: booleanValue(accounts, "Use Trading Accounts"),
      autoReadOnlyDays,
      useSplitActionForNumber: booleanValue(
        accounts,
        "Use Split Action Field for Number",
      ),
      defaultCustomerTaxTableGuid: guidValue(business, "Default Customer Tax Table"),
      defaultVendorTaxTableGuid: guidValue(business, "Default Vendor Tax Table"),
      fancyDateFormat: {
        format: fancyFormat,
        months: fancyMonths,
        years: fancyYears,
        custom: fancyCustom,
      },
      taxNumber: readTypedFrameEntry(tax, "Tax Number")?.text ?? "",
      taxName: readTypedFrameEntry(taxUsFrame, "name")?.text ?? "",
      taxType,
      counters,
    };
  }

  /**
   * Updates the supplied Book Options, preserving every unknown option,
   * frame entry and unrelated book slot. Validates every supplied value
   * before mutating anything, so a bad option never leaves a partial write.
   */
  updateBookOptions(patch: UpdateBookOptionsInput): BookOptions {
    const current = this.bookOptions();
    if (patch.autoReadOnlyDays !== undefined) {
      if (
        !Number.isInteger(patch.autoReadOnlyDays) ||
        patch.autoReadOnlyDays < 0 ||
        patch.autoReadOnlyDays > 3650
      ) {
        throw new GncXmlError(
          "autoReadOnlyDays must be a whole number from 0 to 3650.",
        );
      }
    }
    if (patch.defaultCustomerTaxTableGuid !== undefined) {
      const guid = patch.defaultCustomerTaxTableGuid?.trim() ?? "";
      if (guid && !this.taxTableNodes.has(guid)) {
        throw new GncXmlError(`unknown default customer tax table ${guid}`);
      }
    }
    if (patch.defaultVendorTaxTableGuid !== undefined) {
      const guid = patch.defaultVendorTaxTableGuid?.trim() ?? "";
      if (guid && !this.taxTableNodes.has(guid)) {
        throw new GncXmlError(`unknown default vendor tax table ${guid}`);
      }
    }
    if (patch.taxNumber !== undefined && patch.taxNumber !== null) {
      if (patch.taxNumber.length > 120 || containsControlCharacter(patch.taxNumber)) {
        throw new GncXmlError("Tax number must be 120 characters or fewer.");
      }
    }
    if (patch.taxName !== undefined && patch.taxName !== null) {
      if (patch.taxName.length > 200 || containsControlCharacter(patch.taxName)) {
        throw new GncXmlError("Tax name must be 200 characters or fewer.");
      }
    }
    if (
      patch.taxType !== undefined &&
      patch.taxType !== null &&
      patch.taxType !== "" &&
      !(TAX_ENTITY_TYPES as readonly string[]).includes(patch.taxType)
    ) {
      throw new GncXmlError(
        `taxType must be one of ${TAX_ENTITY_TYPES.join(", ")} or empty.`,
      );
    }
    const fancy: FancyDateFormat = {
      ...current.fancyDateFormat,
      ...(patch.fancyDateFormat ?? {}),
    };
    if (patch.fancyDateFormat !== undefined) {
      if (!(FANCY_DATE_FORMATS as readonly string[]).includes(fancy.format)) {
        throw new GncXmlError(
          `fancyDateFormat.format must be one of ${FANCY_DATE_FORMATS.join(", ")}`,
        );
      }
      if (!(FANCY_MONTH_FORMATS as readonly string[]).includes(fancy.months)) {
        throw new GncXmlError(
          `fancyDateFormat.months must be one of ${FANCY_MONTH_FORMATS.join(", ")}`,
        );
      }
      if (fancy.custom.length > 120 || containsControlCharacter(fancy.custom)) {
        throw new GncXmlError("Fancy date format must be 120 characters or fewer.");
      }
    }

    const hasAccountsChange =
      patch.useTradingAccounts !== undefined ||
      patch.autoReadOnlyDays !== undefined ||
      patch.useSplitActionForNumber !== undefined;
    const hasBusinessChange =
      patch.defaultCustomerTaxTableGuid !== undefined ||
      patch.defaultVendorTaxTableGuid !== undefined ||
      patch.fancyDateFormat !== undefined;
    const hasTaxChange =
      patch.taxNumber !== undefined ||
      patch.taxName !== undefined ||
      patch.taxType !== undefined;
    if (!hasAccountsChange && !hasBusinessChange && !hasTaxChange) {
      return current;
    }

    let slots = first(this.book, "slots");
    const ensureSlots = (): XmlNode => {
      const created = findOrCreateSlots(this.book, "book");
      slots = created;
      return created;
    };
    const ensureSection = (section: string): { frame: XmlNode; options: XmlNode } => {
      const parentSlots = ensureSlots();
      const options = findOrCreateFrameValue(parentSlots, "options");
      const frame = findOrCreateFrameValue(options, section);
      return { frame, options };
    };
    const pruneSections = (options: XmlNode, sections: string[]): void => {
      for (const section of sections) pruneEmptyFrameSlot(options, section);
      pruneEmptyFrameSlot(slots as XmlNode, "options");
      if (slots && slots.children.length === 0) removeChild(this.book, slots);
    };

    if (hasAccountsChange) {
      const { frame, options } = ensureSection("Accounts");
      if (patch.useTradingAccounts !== undefined) {
        setTypedFrameEntry(
          frame,
          "Use Trading Accounts",
          "string",
          patch.useTradingAccounts ? "t" : "f",
        );
      }
      if (patch.autoReadOnlyDays !== undefined) {
        setTypedFrameEntry(
          frame,
          "Day Threshold for Read-Only Transactions (red line)",
          "double",
          String(patch.autoReadOnlyDays),
        );
      }
      if (patch.useSplitActionForNumber !== undefined) {
        setTypedFrameEntry(
          frame,
          "Use Split Action Field for Number",
          "string",
          patch.useSplitActionForNumber ? "t" : "f",
        );
      }
      pruneSections(options, ["Accounts"]);
    }
    if (hasBusinessChange) {
      const { frame, options } = ensureSection("Business");
      for (const [field, key] of [
        ["defaultCustomerTaxTableGuid", "Default Customer Tax Table"],
        ["defaultVendorTaxTableGuid", "Default Vendor Tax Table"],
      ] as const) {
        if (patch[field] === undefined) continue;
        const guid = patch[field]?.trim() ?? "";
        if (guid) setTypedFrameEntry(frame, key, "guid", guid);
        else removeFrameEntry(frame, key);
      }
      if (patch.fancyDateFormat !== undefined) {
        const fancyFrame = findOrCreateFrameValue(frame, "Fancy Date Format");
        setTypedFrameEntry(fancyFrame, "fmt", "string", fancy.format);
        setTypedFrameEntry(fancyFrame, "month", "string", fancy.months);
        setTypedFrameEntry(fancyFrame, "years", "int64", fancy.years ? "1" : "0");
        setTypedFrameEntry(fancyFrame, "custom", "string", fancy.custom);
      }
      pruneSections(options, ["Business"]);
    }
    if (hasTaxChange) {
      const { frame, options } = ensureSection("Tax");
      const taxNumber = patch.taxNumber ?? "";
      if (taxNumber) setTypedFrameEntry(frame, "Tax Number", "string", taxNumber);
      else removeFrameEntry(frame, "Tax Number");
      pruneSections(options, ["Tax"]);
      if (patch.taxName !== undefined || patch.taxType !== undefined) {
        const taxUs = findOrCreateFrameValue(ensureSlots(), "tax_US");
        if (patch.taxName !== undefined) {
          const taxName = patch.taxName ?? "";
          if (taxName) setTypedFrameEntry(taxUs, "name", "string", taxName);
          else removeFrameEntry(taxUs, "name");
        }
        if (patch.taxType !== undefined) {
          const taxType = patch.taxType ?? "";
          if (taxType) setTypedFrameEntry(taxUs, "type", "string", taxType);
          else removeFrameEntry(taxUs, "type");
        }
        pruneEmptyFrameSlot(ensureSlots(), "tax_US");
        if (slots && slots.children.length === 0) removeChild(this.book, slots);
      }
    }
    return this.bookOptions();
  }

  /** Updates one GnuCash document counter's current value and/or printf-style format. */
  updateBookCounter(
    kind: BookCounterKind,
    patch: { readonly value?: number; readonly format?: string },
  ): BookCounterState {
    const path = BOOK_COUNTER_PATHS[kind];
    if (!path) throw new GncXmlError(`unknown book counter "${String(kind)}"`);
    if (patch.value !== undefined) {
      if (
        !Number.isInteger(patch.value) ||
        patch.value < 0 ||
        patch.value > 999999999
      ) {
        throw new GncXmlError(
          "Counter value must be a whole number from 0 to 999999999.",
        );
      }
    }
    if (patch.format !== undefined) {
      if (patch.format.length > 64 || containsControlCharacter(patch.format)) {
        throw new GncXmlError("Counter format must be 64 characters or fewer.");
      }
    }
    const slots = findOrCreateSlots(this.book, "book");
    if (patch.value !== undefined) {
      const counters = findOrCreateFrameValue(slots, "counters");
      setTypedFrameEntry(counters, path, "int64", String(patch.value));
    }
    if (patch.format !== undefined) {
      const formats = findOrCreateFrameValue(slots, "counter_formats");
      setTypedFrameEntry(formats, path, "string", patch.format);
    }
    return this.bookOptions().counters[kind];
  }

  /** Increments one GnuCash document counter, persists it, and returns the formatted value. */
  nextCounterFormatted(kind: BookCounterKind): string {
    const state = this.bookOptions().counters[kind];
    if (state.value >= 999999999) {
      throw new GncXmlError("Counter is at GnuCash's maximum value (999999999).");
    }
    const next = state.value + 1;
    this.updateBookCounter(kind, { value: next });
    return formatCounterValue(state.format, next);
  }

  /** Formats a date using the book's GnuCash Fancy Date Format option. */
  formatFancyDate(date: string): string {
    return formatFancyDateValue(this.bookOptions().fancyDateFormat, date);
  }

  /**
   * Finds or creates the GnuCash-style Trading account for `commodity` under
   * Trading/<namespace>/<symbol>, creating placeholder parents as needed.
   */
  ensureTradingAccount(
    commodity: CommodityRef,
    transactionCurrency: CommodityRef,
  ): string {
    const existing = this.accounts().find(
      (account) =>
        account.type === "TRADING" &&
        !account.placeholder &&
        account.commodity?.space === commodity.space &&
        account.commodity.id === commodity.id,
    );
    if (existing) return existing.guid;
    const root = this.accounts().find((account) => account.type === "ROOT");
    if (!root) throw new GncXmlError("Book has no root account.");
    const bookRef =
      transactionCurrency.space === "CURRENCY"
        ? transactionCurrency
        : { space: "CURRENCY", id: "USD" };
    const findOrCreatePlaceholder = (name: string, parentGuid: string): string => {
      const parent = this.account(parentGuid);
      const existingChild = this.accounts().find(
        (account) =>
          account.parentGuid === parentGuid &&
          account.name === name &&
          account.type === "TRADING",
      );
      if (existingChild) return existingChild.guid;
      const created = this.createAccount(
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
    return this.createAccount(
      {
        name: commodity.id,
        type: "TRADING",
        parentGuid: namespaceGuid,
        commodity: { space: commodity.space, id: commodity.id },
      },
      newGuid(),
    ).guid;
  }

  // MARK: price database

  private findPricedbNode(): XmlNode | undefined {
    return first(this.book, "pricedb");
  }

  /**
   * `<gnc:pricedb>` sits right after the last commodity -- before any
   * account/transaction. Falls back to right after `book:id` on the
   * (unrealistic in practice, every real book declares a currency) case
   * of a book with no commodities at all, rather than before it.
   */
  private findOrCreatePricedbNode(): XmlNode {
    const existing = this.findPricedbNode();
    if (existing) return existing;
    const created = node("gnc:pricedb", { version: "1" }, []);
    const anchor = children(this.book, "commodity").at(-1) ?? first(this.book, "id");
    const index = anchor ? this.book.children.indexOf(anchor) + 1 : 0;
    this.book.children.splice(index, 0, created);
    return created;
  }

  createPrice(input: CreatePriceInput, guid: Guid): XmlPrice {
    if (this.priceNodes.has(guid)) {
      throw new GncXmlError(`duplicate price ${guid}`);
    }
    const pricedbNode = this.findOrCreatePricedbNode();
    const priceChildren: XmlNode[] = [
      guidNode("price:id", guid),
      commodityNode("price:commodity", input.commodity),
      commodityNode("price:currency", input.currency),
      node("price:time", {}, [leaf("ts:date", input.time)]),
      leaf("price:source", input.source ?? "user:price-editor"),
    ];
    if (input.type) priceChildren.push(leaf("price:type", input.type));
    priceChildren.push(leaf("price:value", rationalText(input.value)));
    const priceNode = node("price", {}, priceChildren);
    pricedbNode.children.push(priceNode);
    this.priceNodes.set(guid, priceNode);
    return this.readPrice(priceNode);
  }

  prices(): XmlPrice[] {
    return [...this.priceNodes.values()].map((priceNode) => this.readPrice(priceNode));
  }

  price(guid: string): XmlPrice | undefined {
    const priceNode = this.priceNodes.get(guid);
    return priceNode ? this.readPrice(priceNode) : undefined;
  }

  private readPrice(priceNode: XmlNode): XmlPrice {
    const guid = decoded(first(priceNode, "id"));
    const fallbackRef: CommodityRef = { space: "ISO4217", id: "USD" };
    const commodity = readCommodityRef(priceNode, "commodity") ?? fallbackRef;
    const currency = readCommodityRef(priceNode, "currency") ?? fallbackRef;
    const time = nested(priceNode, "time", "date")
      ? decoded(nested(priceNode, "time", "date"))
      : "";
    const sourceNode = first(priceNode, "source");
    const typeNode = first(priceNode, "type");
    const valueNode = first(priceNode, "value");
    return {
      guid,
      commodity,
      currency,
      time,
      source: sourceNode ? decoded(sourceNode) : "",
      type: typeNode ? decoded(typeNode) : "",
      value: valueNode ? rational(text(valueNode)) : { num: 0n, denom: 1n },
    };
  }

  updatePrice(guid: string, patch: UpdatePriceInput): XmlPrice {
    const priceNode = this.priceNodes.get(guid);
    if (!priceNode) throw new GncXmlError(`unknown price ${guid}`);
    if (patch.time !== undefined) {
      const timeWrapper = first(priceNode, "time");
      if (timeWrapper) setLeafText(timeWrapper, "ts:date", patch.time);
    }
    if (patch.type !== undefined) {
      const existingType = first(priceNode, "type");
      if (existingType) {
        if (patch.type === "") removeChild(priceNode, existingType);
        else setLeafText(priceNode, "price:type", patch.type);
      } else if (patch.type !== "") {
        const valueNode = first(priceNode, "value");
        const insertAt = valueNode
          ? priceNode.children.indexOf(valueNode)
          : priceNode.children.length;
        priceNode.children.splice(insertAt, 0, leaf("price:type", patch.type));
      }
    }
    if (patch.value !== undefined) {
      setLeafText(priceNode, "price:value", rationalText(patch.value));
    }
    return this.readPrice(priceNode);
  }

  deletePrice(guid: string): void {
    const priceNode = this.priceNodes.get(guid);
    const pricedbNode = this.findPricedbNode();
    if (!priceNode || !pricedbNode) return;
    removeChild(pricedbNode, priceNode);
    this.priceNodes.delete(guid);
    // Real GnuCash omits <gnc:pricedb> entirely once it holds no prices.
    if (pricedbNode.children.length === 0) removeChild(this.book, pricedbNode);
  }

  /**
   * The price for `commodity`/`currency` closest in time to `asOf`
   * (desktop GnuCash's `gnc_pricedb_lookup_nearest_in_time`), or `null` if
   * none exists for that exact pair.
   */
  nearestPrice(
    commodity: CommodityRef,
    currency: CommodityRef,
    asOf: string,
  ): XmlPrice | null {
    const candidates = this.prices().filter(
      (candidate) =>
        candidate.commodity.space === commodity.space &&
        candidate.commodity.id === commodity.id &&
        candidate.currency.space === currency.space &&
        candidate.currency.id === currency.id,
    );
    let best: XmlPrice | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
      const distance = daysBetween(candidate.time.slice(0, 10), asOf);
      if (distance < bestDistance) {
        best = candidate;
        bestDistance = distance;
      }
    }
    return best;
  }

  /**
   * Converts `value` (in `from`'s commodity) to `to`'s commodity using the
   * nearest price as of `asOf`. `null` -- never a silent 1:1 guess -- when
   * no price exists for the pair and the commodities aren't identical.
   */
  convertMoney(
    value: Money,
    from: CommodityRef,
    to: CommodityRef,
    asOf: string,
  ): Money | null {
    if (from.space === to.space && from.id === to.id) return value;
    const price = this.nearestPrice(from, to, asOf);
    if (price) return multiplyMoney(value, price.value);
    // Desktop GnuCash's nearest-in-time lookup searches the reciprocal pair
    // too (`gnc_pricedb_lookup_nearest_in_time_any_direction`): a stored
    // USD->EUR price answers an EUR->USD conversion with its inverse.
    const inverse = this.nearestPrice(to, from, asOf);
    if (!inverse || inverse.value.num === 0n) return null;
    return divideMoney(value, inverse.value);
  }

  // MARK: statements (Saldima-specific; see XmlStatement)

  /**
   * Locates a statement's own `<slot>` (keyed `saldima/statement/<guid>`)
   * and the account node carrying it, searching every account since a
   * statement's guid alone doesn't say which one it lives on. `undefined`
   * if no statement with this guid exists anywhere in the book.
   */
  private locateStatementSlot(
    guid: string,
  ): { accountGuid: string; accountNode: XmlNode; slot: XmlNode } | undefined {
    const key = statementSlotKey(guid);
    for (const [accountGuid, accountNode] of this.accountNodes) {
      const slots = first(accountNode, "slots");
      const slot = slots ? findSlot(slots, key) : undefined;
      if (slot) return { accountGuid, accountNode, slot };
    }
    return undefined;
  }

  private statementFrame(
    guid: string,
  ): { accountGuid: string; accountNode: XmlNode; frame: XmlNode } | undefined {
    const located = this.locateStatementSlot(guid);
    if (!located) return undefined;
    const frame = first(located.slot, "value");
    if (!frame) return undefined;
    return {
      accountGuid: located.accountGuid,
      accountNode: located.accountNode,
      frame,
    };
  }

  private readStatement(
    accountGuid: string,
    guid: string,
    frame: XmlNode,
  ): XmlStatement {
    const get = (key: string): string | undefined => {
      const entry = findFrameEntry(frame, key);
      const valueNode = entry ? first(entry, "value") : undefined;
      return valueNode ? decoded(valueNode) : undefined;
    };
    const reconciledAt = get("reconciledAt");
    return {
      guid,
      accountGuid,
      periodStart: get("periodStart") ?? "",
      periodEnd: get("periodEnd") ?? "",
      beginningBalance: rational(get("beginningBalance") ?? "0/1"),
      endingBalance: rational(get("endingBalance") ?? "0/1"),
      source: get("source") ?? "",
      createdAt: get("createdAt") ?? "",
      reconciledAt: reconciledAt ?? null,
    };
  }

  /**
   * `value`'s denominator must divide evenly into the account's commodity
   * fraction (`act:commodity-scu`, default 100) -- i.e. it must be
   * expressible exactly in that commodity's smallest unit, the same
   * constraint a real split's `quantity` is held to.
   */
  private assertMoneyMatchesAccountFraction(
    value: Money,
    accountGuid: string,
    label: string,
  ): void {
    const account = this.account(accountGuid);
    if (!account) throw new GncXmlError(`unknown account ${accountGuid}`);
    const fraction = BigInt(account.commodityScu ?? 100);
    const normalized = normalizeMoney(value);
    if (fraction % normalized.denom !== 0n) {
      throw new GncXmlError(
        `statement ${label} does not match account ${accountGuid}'s commodity fraction`,
      );
    }
  }

  /**
   * Records a statement's beginning/ending balance against one account, as
   * a KVP slot frame on that account (see {@linkcode XmlStatement}). Not a
   * real GnuCash object: there is no `gnc:statement` element, no indexed
   * node map, just this one namespaced slot.
   */
  createStatement(input: CreateStatementInput, guid: Guid): XmlStatement {
    const accountNode = this.accountNodes.get(input.accountGuid);
    if (!accountNode) throw new GncXmlError(`unknown account ${input.accountGuid}`);
    if (this.locateStatementSlot(guid)) {
      throw new GncXmlError(`duplicate statement ${guid}`);
    }
    if (input.periodEnd < input.periodStart) {
      throw new GncXmlError(
        "a statement's period end cannot be before its period start",
      );
    }
    this.assertMoneyMatchesAccountFraction(
      input.beginningBalance,
      input.accountGuid,
      "beginning balance",
    );
    this.assertMoneyMatchesAccountFraction(
      input.endingBalance,
      input.accountGuid,
      "ending balance",
    );

    const slots = this.ensureAccountSlots(input.accountGuid, accountNode);
    slots.children.push(
      node("slot", {}, [
        leaf("slot:key", statementSlotKey(guid)),
        frameSlotValue([
          { key: "accountGuid", type: "guid", text: input.accountGuid },
          { key: "periodStart", type: "string", text: input.periodStart },
          { key: "periodEnd", type: "string", text: input.periodEnd },
          {
            key: "beginningBalance",
            type: "numeric",
            text: rationalText(input.beginningBalance),
          },
          {
            key: "endingBalance",
            type: "numeric",
            text: rationalText(input.endingBalance),
          },
          { key: "source", type: "string", text: input.source ?? "" },
          { key: "createdAt", type: "string", text: input.createdAt },
        ]),
      ]),
    );
    const statement = this.statement(guid);
    if (!statement) throw new GncXmlError("failed to build statement");
    return statement;
  }

  /** Every statement in the book, or (with `accountGuid`) only that account's. */
  statements(accountGuid?: string): XmlStatement[] {
    const accountEntries: Array<readonly [string, XmlNode]> = accountGuid
      ? (() => {
          const accountNode = this.accountNodes.get(accountGuid);
          return accountNode ? [[accountGuid, accountNode] as const] : [];
        })()
      : [...this.accountNodes.entries()];
    const results: XmlStatement[] = [];
    for (const [ownerGuid, accountNode] of accountEntries) {
      const slots = first(accountNode, "slots");
      if (!slots) continue;
      for (const slot of children(slots, "slot")) {
        const key = decoded(first(slot, "key"));
        if (!key.startsWith(STATEMENT_SLOT_PREFIX)) continue;
        const frame = first(slot, "value");
        if (!frame) continue;
        const statementGuid = key.slice(STATEMENT_SLOT_PREFIX.length);
        results.push(this.readStatement(ownerGuid, statementGuid, frame));
      }
    }
    return results;
  }

  statement(guid: string): XmlStatement | undefined {
    const located = this.statementFrame(guid);
    if (!located) return undefined;
    return this.readStatement(located.accountGuid, guid, located.frame);
  }

  /** Mutates the one leaf that changed; e.g. setting `reconciledAt` touches nothing else. */
  updateStatement(guid: string, patch: UpdateStatementInput): XmlStatement {
    const located = this.statementFrame(guid);
    if (!located) throw new GncXmlError(`unknown statement ${guid}`);
    const { accountGuid, frame } = located;
    const current = this.readStatement(accountGuid, guid, frame);

    const periodStart = patch.periodStart ?? current.periodStart;
    const periodEnd = patch.periodEnd ?? current.periodEnd;
    if (periodEnd < periodStart) {
      throw new GncXmlError(
        "a statement's period end cannot be before its period start",
      );
    }
    if (patch.beginningBalance !== undefined) {
      this.assertMoneyMatchesAccountFraction(
        patch.beginningBalance,
        accountGuid,
        "beginning balance",
      );
    }
    if (patch.endingBalance !== undefined) {
      this.assertMoneyMatchesAccountFraction(
        patch.endingBalance,
        accountGuid,
        "ending balance",
      );
    }

    if (patch.periodStart !== undefined) {
      setFrameEntry(frame, "periodStart", "string", patch.periodStart);
    }
    if (patch.periodEnd !== undefined) {
      setFrameEntry(frame, "periodEnd", "string", patch.periodEnd);
    }
    if (patch.beginningBalance !== undefined) {
      setFrameEntry(
        frame,
        "beginningBalance",
        "numeric",
        rationalText(patch.beginningBalance),
      );
    }
    if (patch.endingBalance !== undefined) {
      setFrameEntry(
        frame,
        "endingBalance",
        "numeric",
        rationalText(patch.endingBalance),
      );
    }
    if (patch.source !== undefined) {
      setFrameEntry(frame, "source", "string", patch.source);
    }
    if (patch.reconciledAt !== undefined) {
      if (patch.reconciledAt === null) removeFrameEntry(frame, "reconciledAt");
      else setFrameEntry(frame, "reconciledAt", "string", patch.reconciledAt);
    }

    return this.readStatement(accountGuid, guid, frame);
  }

  deleteStatement(guid: string): void {
    const located = this.locateStatementSlot(guid);
    if (!located) return;
    const slots = first(located.accountNode, "slots");
    if (!slots) return;
    removeChild(slots, located.slot);
    this.pruneAccountSlotsIfEmpty(located.accountGuid, located.accountNode, slots);
  }

  // MARK: customers

  customers(): XmlCustomer[] {
    return [...this.customerNodes.values()].map((node) => this.readCustomer(node));
  }

  customer(guid: string): XmlCustomer | undefined {
    const customerNode = this.customerNodes.get(guid);
    return customerNode ? this.readCustomer(customerNode) : undefined;
  }

  private readCustomer(customerNode: XmlNode): XmlCustomer {
    const address = readAddressFields(customerNode, "addr");
    const shipping = readAddressFields(customerNode, "shipaddr");
    const discountNode = first(customerNode, "discount");
    const creditNode = first(customerNode, "credit");
    return {
      guid: decoded(first(customerNode, "guid")),
      name: decoded(first(customerNode, "name")),
      customerNumber: decoded(first(customerNode, "id")),
      addressName: address.name,
      addressLine1: address.line1,
      addressLine2: address.line2,
      addressLine3: address.line3,
      addressLine4: address.line4,
      phone: address.phone,
      fax: address.fax,
      email: address.email,
      shippingAddressName: shipping.name,
      shippingAddressLine1: shipping.line1,
      shippingAddressLine2: shipping.line2,
      shippingAddressLine3: shipping.line3,
      shippingAddressLine4: shipping.line4,
      shippingPhone: shipping.phone,
      shippingFax: shipping.fax,
      shippingEmail: shipping.email,
      notes: decoded(first(customerNode, "notes")),
      active: decoded(first(customerNode, "active")) !== "0",
      currency: readCommodityRef(customerNode, "currency"),
      termsGuid: optionalGuidValue(customerNode, "terms"),
      taxIncluded: parseTaxIncludedMode(decoded(first(customerNode, "taxincluded"))),
      taxOverride: booleanFlag(decoded(first(customerNode, "use-tt"))),
      taxTableGuid: optionalGuidValue(customerNode, "taxtable"),
      discount: discountNode ? rational(text(discountNode)) : money(0n),
      creditLimit: creditNode ? rational(text(creditNode)) : money(0n),
    };
  }

  createCustomer(input: CreateCustomerInput, guid: Guid): XmlCustomer {
    this.assertRichFeature("customers");
    if (this.customerNodes.has(guid)) {
      throw new GncXmlError(`duplicate customer ${guid}`);
    }
    const taxTableGuid =
      input.taxTableGuid !== undefined
        ? input.taxTableGuid
        : this.bookOptions().defaultCustomerTaxTableGuid;
    const customerNode = node("gnc:GncCustomer", { version: "2.0.0" }, [
      guidNode("cust:guid", guid),
      leaf("cust:name", input.name),
      leaf("cust:id", input.customerNumber ?? ""),
      node(
        "cust:addr",
        { version: "2.0.0" },
        addressNodeChildren({
          name: input.addressName,
          line1: input.addressLine1,
          line2: input.addressLine2,
          line3: input.addressLine3,
          line4: input.addressLine4,
          phone: input.phone,
          fax: input.fax,
          email: input.email,
        }),
      ),
      node(
        "cust:shipaddr",
        { version: "2.0.0" },
        addressNodeChildren({
          name: input.shippingAddressName,
          line1: input.shippingAddressLine1,
          line2: input.shippingAddressLine2,
          line3: input.shippingAddressLine3,
          line4: input.shippingAddressLine4,
          phone: input.shippingPhone,
          fax: input.shippingFax,
          email: input.shippingEmail,
        }),
      ),
      leaf("cust:notes", input.notes ?? ""),
      ...(input.termsGuid ? [guidNode("cust:terms", input.termsGuid)] : []),
      leaf("cust:taxincluded", input.taxIncluded ?? "USEGLOBAL"),
      leaf("cust:active", input.active === false ? "0" : "1"),
      leaf("cust:discount", rationalText(input.discount ?? money(0n))),
      leaf("cust:credit", rationalText(input.creditLimit ?? money(0n))),
      commodityNode("cust:currency", input.currency),
      leaf("cust:use-tt", input.taxOverride ? "1" : "0"),
      ...(taxTableGuid ? [guidNode("cust:taxtable", taxTableGuid)] : []),
    ]);
    this.book.children.push(customerNode);
    this.customerNodes.set(guid, customerNode);
    return this.readCustomer(customerNode);
  }

  updateCustomer(guid: string, patch: UpdateCustomerInput): XmlCustomer {
    this.assertRichFeature("customers");
    const customerNode = this.customerNodes.get(guid);
    if (!customerNode) throw new GncXmlError(`unknown customer ${guid}`);
    if (patch.name !== undefined) setLeafText(customerNode, "cust:name", patch.name);
    if (patch.customerNumber !== undefined) {
      setLeafText(customerNode, "cust:id", patch.customerNumber);
    }
    if (patch.notes !== undefined) setLeafText(customerNode, "cust:notes", patch.notes);
    if (patch.active !== undefined) {
      setLeafText(customerNode, "cust:active", patch.active ? "1" : "0");
    }
    const addressFields: Array<[keyof UpdateCustomerInput, string]> = [
      ["addressName", "addr:name"],
      ["addressLine1", "addr:addr1"],
      ["addressLine2", "addr:addr2"],
      ["addressLine3", "addr:addr3"],
      ["addressLine4", "addr:addr4"],
      ["phone", "addr:phone"],
      ["fax", "addr:fax"],
      ["email", "addr:email"],
    ];
    if (addressFields.some(([key]) => patch[key] !== undefined)) {
      const hasAddress = first(customerNode, "addr") !== undefined;
      const created = hasAddress ? [] : addressNodeChildren({});
      const address = hasAddress
        ? (first(customerNode, "addr") as XmlNode)
        : (setOrCreateChild(customerNode, "addr", () =>
            node("cust:addr", { version: "2.0.0" }, created),
          ) as XmlNode);
      for (const [key, tag] of addressFields) {
        const value = patch[key];
        if (value !== undefined) setLeafText(address, tag, String(value));
      }
    }
    const shippingFields: Array<[keyof UpdateCustomerInput, string]> = [
      ["shippingAddressName", "addr:name"],
      ["shippingAddressLine1", "addr:addr1"],
      ["shippingAddressLine2", "addr:addr2"],
      ["shippingAddressLine3", "addr:addr3"],
      ["shippingAddressLine4", "addr:addr4"],
      ["shippingPhone", "addr:phone"],
      ["shippingFax", "addr:fax"],
      ["shippingEmail", "addr:email"],
    ];
    if (shippingFields.some(([key]) => patch[key] !== undefined)) {
      const hasShipping = first(customerNode, "shipaddr") !== undefined;
      const created = hasShipping ? [] : addressNodeChildren({});
      const shipping = hasShipping
        ? (first(customerNode, "shipaddr") as XmlNode)
        : (setOrCreateChild(customerNode, "shipaddr", () =>
            node("cust:shipaddr", { version: "2.0.0" }, created),
          ) as XmlNode);
      for (const [key, tag] of shippingFields) {
        const value = patch[key];
        if (value !== undefined) setLeafText(shipping, tag, String(value));
      }
    }
    if (patch.currency !== undefined) {
      setCommodityNode(customerNode, "currency", patch.currency);
    }
    if (patch.termsGuid !== undefined) {
      setOptionalGuidChild(customerNode, "terms", patch.termsGuid);
    }
    if (patch.taxIncluded !== undefined) {
      setLeafText(customerNode, "taxincluded", patch.taxIncluded);
    }
    if (patch.taxOverride !== undefined) {
      setLeafText(customerNode, "use-tt", patch.taxOverride ? "1" : "0");
    }
    if (patch.taxTableGuid !== undefined) {
      setOptionalGuidChild(customerNode, "taxtable", patch.taxTableGuid);
    }
    if (patch.discount !== undefined) {
      setLeafText(customerNode, "discount", rationalText(patch.discount));
    }
    if (patch.creditLimit !== undefined) {
      setLeafText(customerNode, "credit", rationalText(patch.creditLimit));
    }
    return this.readCustomer(customerNode);
  }

  deleteCustomer(guid: string): void {
    this.assertRichFeature("customers");
    const customerNode = this.customerNodes.get(guid);
    if (!customerNode) return;
    removeChild(this.book, customerNode);
    this.customerNodes.delete(guid);
  }

  customerInUse(guid: string): boolean {
    return this.invoices().some((invoice) => invoice.customerGuid === guid);
  }

  // MARK: invoices and entries

  /**
   * Exact line pricing (quantity x price, discount, tax table with
   * tax-included/excluded handling) for any invoice/bill entry, using this
   * document's own tax tables.
   */
  calculateEntryTotals(entry: BusinessEntryPricingFields): BusinessEntryTotals {
    const table = entry.taxTableGuid ? this.taxTable(entry.taxTableGuid) : undefined;
    return calculateBusinessEntry(entry, table);
  }

  private ownerType(invoiceOrBillNode: XmlNode): string {
    const owner = first(invoiceOrBillNode, "owner");
    return owner ? decoded(first(owner, "type")) : "";
  }

  /**
   * GnuCash's own split between invoice-like documents (customer invoices
   * and customer job invoices) and bill-like documents (vendor bills,
   * employee expense vouchers, and vendor job bills). Job documents follow
   * their owning job's owner type; an unknown/missing job owner stays
   * invoice-like.
   */
  private isBillDocument(invoiceOrBillNode: XmlNode): boolean {
    const type = this.ownerType(invoiceOrBillNode);
    if (type === "gncVendor" || type === "gncEmployee") return true;
    if (type !== "gncJob") return false;
    const owner = first(invoiceOrBillNode, "owner");
    const jobGuid = owner ? decoded(first(owner, "id")) : "";
    const jobNode = this.jobNodes.get(jobGuid);
    const jobOwner = jobNode ? first(jobNode, "owner") : undefined;
    return jobOwner ? decoded(first(jobOwner, "type")) === "gncVendor" : false;
  }

  invoices(): XmlInvoice[] {
    return [...this.invoiceNodes.values()]
      .filter((node) => !this.isBillDocument(node))
      .map((node) => this.readInvoice(node));
  }

  invoice(guid: string): XmlInvoice | undefined {
    const invoiceNode = this.invoiceNodes.get(guid);
    return invoiceNode && !this.isBillDocument(invoiceNode)
      ? this.readInvoice(invoiceNode)
      : undefined;
  }

  private readInvoice(invoiceNode: XmlNode): XmlInvoice {
    const owner = first(invoiceNode, "owner");
    const ownerGuid = owner ? decoded(first(owner, "id")) : "";
    return {
      guid: decoded(first(invoiceNode, "guid")),
      invoiceNumber: decoded(first(invoiceNode, "id")),
      customerGuid: ownerGuid,
      ownerType: owner ? decoded(first(owner, "type")) : "",
      ownerGuid,
      currency: readCommodityRef(invoiceNode, "currency"),
      dateOpened: decoded(nested(invoiceNode, "opened", "date")),
      datePosted: first(invoiceNode, "posted")
        ? decoded(nested(invoiceNode, "posted", "date"))
        : null,
      notes: decoded(first(invoiceNode, "notes")),
      active: decoded(first(invoiceNode, "active")) !== "0",
      isCreditNote: readCreditNoteSlot(invoiceNode),
      postedTransactionGuid: first(invoiceNode, "posttxn")
        ? decoded(first(invoiceNode, "posttxn"))
        : null,
      receivableAccountGuid: first(invoiceNode, "postacc")
        ? decoded(first(invoiceNode, "postacc"))
        : null,
      termsGuid: (() => {
        const terms = first(invoiceNode, "terms");
        return terms ? terms.attributes.guid || decoded(terms) || null : null;
      })(),
      billingId: decoded(first(invoiceNode, "billing_id")),
      postLotGuid: first(invoiceNode, "postlot")
        ? decoded(first(invoiceNode, "postlot"))
        : null,
      ...(() => {
        const billto = readOwnerChild(invoiceNode, "billto");
        const charge = first(invoiceNode, "charge-amt");
        return {
          chargebackOwnerType: billto ? billto.type : null,
          chargebackOwnerGuid: billto ? billto.guid : null,
          chargeAmount: charge ? rational(text(charge)) : null,
        };
      })(),
      docLink: readStringSlot(invoiceNode, "assoc_uri"),
    };
  }

  /** Every line on one invoice, oldest first. */
  invoiceEntries(invoiceGuid: string): XmlInvoiceEntry[] {
    return children(this.book, "GncEntry")
      .map((entryNode) => this.readEntry(entryNode))
      .filter((entry): entry is XmlInvoiceEntry => entry?.invoiceGuid === invoiceGuid)
      .sort((a, b) =>
        a.date === b.date ? (a.guid < b.guid ? -1 : 1) : a.date < b.date ? -1 : 1,
      );
  }

  private readEntry(entryNode: XmlNode): XmlInvoiceEntry | null {
    const invoiceGuid = decoded(first(entryNode, "invoice"));
    const incomeAccountGuid = decoded(first(entryNode, "i-acct"));
    if (!invoiceGuid || !incomeAccountGuid) return null;
    return {
      guid: decoded(first(entryNode, "guid")),
      invoiceGuid,
      date: decoded(nested(entryNode, "date", "date")),
      description: decoded(first(entryNode, "description")),
      action: decoded(first(entryNode, "action")),
      notes: decoded(first(entryNode, "notes")),
      quantity: rational(text(first(entryNode, "qty"))),
      unitPrice: rational(text(first(entryNode, "i-price"))),
      incomeAccountGuid,
      ...entryDiscountFields(entryNode),
      taxable: booleanFlag(decoded(first(entryNode, "i-taxable"))),
      taxIncluded: booleanFlag(decoded(first(entryNode, "i-taxincluded"))),
      taxTableGuid: optionalGuidValue(entryNode, "i-taxtable"),
    };
  }

  createInvoice(input: CreateInvoiceInput, guid: Guid): XmlInvoice {
    this.assertRichFeature("invoices");
    if (this.invoiceNodes.has(guid)) {
      throw new GncXmlError(`duplicate invoice ${guid}`);
    }
    const ownerType = normalizeDocumentOwnerType(input.ownerType, "gncCustomer");
    const owner = node("invoice:owner", { version: "2.0.0" }, [
      leaf("owner:type", ownerType),
      guidNode("owner:id", input.customerGuid),
    ]);
    const invoiceNode = node("gnc:GncInvoice", { version: "2.0.0" }, [
      guidNode("invoice:guid", guid),
      leaf("invoice:id", input.invoiceNumber),
      owner,
      node("invoice:opened", {}, [leaf("ts:date", input.dateOpened)]),
      ...(input.termsGuid ? [guidNode("invoice:terms", input.termsGuid)] : []),
      ...(input.billingId ? [leaf("invoice:billing_id", input.billingId)] : []),
      leaf("invoice:notes", input.notes ?? ""),
      leaf("invoice:active", input.active === false ? "0" : "1"),
      commodityNode("invoice:currency", input.currency),
    ]);
    if (input.chargebackOwnerGuid) {
      invoiceNode.children.push(
        node("invoice:billto", { version: "2.0.0" }, [
          leaf("owner:type", input.chargebackOwnerType ?? "gncCustomer"),
          guidNode("owner:id", input.chargebackOwnerGuid),
        ]),
      );
    }
    if (input.chargeAmount && input.chargeAmount.num !== 0n) {
      invoiceNode.children.push(
        leaf("invoice:charge-amt", rationalText(input.chargeAmount)),
      );
    }
    this.book.children.push(invoiceNode);
    this.invoiceNodes.set(guid, invoiceNode);
    if (input.docLink) setDocumentDocLink(invoiceNode, input.docLink);
    if (input.creditNote) this.setDocumentCreditNote(invoiceNode, true);
    return this.readInvoice(invoiceNode);
  }

  /** Sets/clears GnuCash's `credit_note` KVP slot and its book feature flag. */
  private setDocumentCreditNote(invoiceNode: XmlNode, creditNote: boolean): void {
    if (creditNote) {
      const slots = findOrCreateSlots(invoiceNode, "invoice");
      const existing = children(slots, "slot").find(
        (slot) => decoded(first(slot, "key")) === "credit_note",
      );
      if (existing) {
        setLeafText(existing, "slot:value", "1");
      } else {
        slots.children.push(
          node("slot", {}, [
            leaf("slot:key", "credit_note"),
            leaf("slot:value", "1", { type: "integer" }),
          ]),
        );
      }
      this.setBookFeature(
        "Credit Notes",
        "Customer and vendor credit notes (requires at least GnuCash 2.5.0)",
      );
      return;
    }
    const slots = first(invoiceNode, "slots");
    if (!slots) return;
    const existing = children(slots, "slot").find(
      (slot) => decoded(first(slot, "key")) === "credit_note",
    );
    if (existing) removeChild(slots, existing);
    if (slots.children.length === 0) removeChild(invoiceNode, slots);
  }

  private setBookFeature(feature: string, description: string): void {
    const slots = findOrCreateSlots(this.book, "book");
    let featuresSlot = children(slots, "slot").find(
      (slot) => decoded(first(slot, "key")) === "features",
    );
    if (!featuresSlot) {
      featuresSlot = node("slot", {}, [
        leaf("slot:key", "features"),
        frameSlotValue([]),
      ]);
      slots.children.push(featuresSlot);
    }
    let frame = first(featuresSlot, "value");
    if (!frame) {
      frame = frameSlotValue([]);
      featuresSlot.children.push(frame);
    }
    setFrameEntry(frame, feature, "string", description);
  }

  /**
   * Drafts only: a posted invoice is part of ledger history until explicitly
   * unposted (see {@linkcode unpostInvoice}).
   */
  deleteInvoice(guid: string): void {
    this.assertRichFeature("invoices");
    const invoiceNode = this.invoiceNodes.get(guid);
    if (!invoiceNode) return;
    if (this.isBillDocument(invoiceNode)) return;
    if (this.readInvoice(invoiceNode).datePosted) {
      throw new GncXmlError("A posted invoice cannot be deleted; unpost it first.");
    }
    for (const entryNode of children(this.book, "GncEntry")) {
      if (decoded(first(entryNode, "invoice")) === guid)
        removeChild(this.book, entryNode);
    }
    removeChild(this.book, invoiceNode);
    this.invoiceNodes.delete(guid);
  }

  /** Updates a draft invoice's header fields; posted invoices are immutable. */
  updateInvoice(guid: string, patch: UpdateInvoiceInput): XmlInvoice {
    this.assertRichFeature("invoices");
    const invoiceNode = this.invoiceNodes.get(guid);
    if (!invoiceNode || this.isBillDocument(invoiceNode)) {
      throw new GncXmlError(`unknown invoice ${guid}`);
    }
    if (this.readInvoice(invoiceNode).datePosted) {
      throw new GncXmlError("A posted invoice cannot be edited.");
    }
    if (patch.invoiceNumber !== undefined) {
      setLeafText(invoiceNode, "id", patch.invoiceNumber);
    }
    if (patch.customerGuid !== undefined) {
      const owner = first(invoiceNode, "owner");
      if (owner) setLeafText(owner, "id", patch.customerGuid);
      else {
        invoiceNode.children.push(
          node("invoice:owner", { version: "2.0.0" }, [
            leaf("owner:type", this.ownerType(invoiceNode) || "gncCustomer"),
            guidNode("owner:id", patch.customerGuid),
          ]),
        );
      }
    }
    if (patch.ownerType !== undefined) {
      const ownerType = normalizeDocumentOwnerType(patch.ownerType, "gncCustomer");
      const owner = first(invoiceNode, "owner");
      if (owner) setLeafText(owner, "type", ownerType);
      else {
        invoiceNode.children.push(
          node("invoice:owner", { version: "2.0.0" }, [
            leaf("owner:type", ownerType),
            guidNode("owner:id", this.readInvoice(invoiceNode).ownerGuid),
          ]),
        );
      }
    }
    if (patch.creditNote !== undefined) {
      this.setDocumentCreditNote(invoiceNode, patch.creditNote);
    }
    if (patch.active !== undefined) {
      setLeafText(invoiceNode, "invoice:active", patch.active ? "1" : "0");
    }
    if (patch.docLink !== undefined) {
      setDocumentDocLink(invoiceNode, patch.docLink);
    }
    if (patch.dateOpened !== undefined) {
      setTimestampChild(invoiceNode, "opened", "invoice:opened", patch.dateOpened);
    }
    if (patch.termsGuid !== undefined) {
      setOptionalGuidChild(invoiceNode, "terms", patch.termsGuid);
    }
    if (patch.billingId !== undefined) {
      setLeafText(invoiceNode, "billing_id", patch.billingId);
    }
    if (patch.notes !== undefined) {
      setLeafText(invoiceNode, "notes", patch.notes);
    }
    if (patch.currency !== undefined) {
      setCommodityNode(invoiceNode, "invoice:currency", patch.currency);
    }
    setOptionalOwnerChild(
      invoiceNode,
      "invoice:billto",
      patch.chargebackOwnerType,
      patch.chargebackOwnerGuid,
      "gncCustomer",
    );
    setOptionalChargeAmount(invoiceNode, patch.chargeAmount);
    return this.readInvoice(invoiceNode);
  }

  addInvoiceEntry(input: CreateInvoiceEntryInput, guid: Guid): XmlInvoiceEntry {
    this.assertRichFeature("invoices");
    const entryNode = node("gnc:GncEntry", { version: "2.0.0" }, [
      guidNode("entry:guid", guid),
      node("entry:date", {}, [leaf("ts:date", input.date)]),
      node("entry:entered", {}, [leaf("ts:date", input.date)]),
      leaf("entry:description", input.description),
      leaf("entry:action", input.action ?? ""),
      leaf("entry:notes", input.notes ?? ""),
      leaf("entry:qty", rationalText(input.quantity)),
      guidNode("entry:i-acct", input.incomeAccountGuid),
      leaf("entry:i-price", rationalText(input.unitPrice)),
      leaf("entry:i-discount", rationalText(input.discount ?? money(0n, 100n))),
      guidNode("entry:invoice", input.invoiceGuid),
      leaf("entry:i-disc-type", input.discountType ?? "PERCENT"),
      leaf("entry:i-disc-how", input.discountHow ?? "PRETAX"),
      leaf("entry:i-taxable", input.taxable ? "1" : "0"),
      leaf("entry:i-taxincluded", input.taxIncluded ? "1" : "0"),
      ...(input.taxTableGuid ? [guidNode("entry:i-taxtable", input.taxTableGuid)] : []),
    ]);
    this.book.children.push(entryNode);
    const entry = this.readEntry(entryNode);
    if (!entry) throw new GncXmlError("failed to build invoice entry");
    return entry;
  }

  deleteInvoiceEntry(guid: string): void {
    this.assertRichFeature("invoices");
    const entryNode = children(this.book, "GncEntry").find(
      (candidate) => decoded(first(candidate, "guid")) === guid,
    );
    if (entryNode) removeChild(this.book, entryNode);
  }

  /** Updates a draft invoice line; posted invoices are immutable. */
  updateInvoiceEntry(guid: string, patch: UpdateInvoiceEntryInput): XmlInvoiceEntry {
    this.assertRichFeature("invoices");
    const entryNode = children(this.book, "GncEntry").find(
      (candidate) =>
        decoded(first(candidate, "guid")) === guid &&
        first(candidate, "invoice") !== undefined,
    );
    if (!entryNode) throw new GncXmlError(`unknown invoice line ${guid}`);
    const invoiceGuid = decoded(first(entryNode, "invoice"));
    const invoiceNode = this.invoiceNodes.get(invoiceGuid);
    if (!invoiceNode || this.isBillDocument(invoiceNode)) {
      throw new GncXmlError(`unknown invoice line ${guid}`);
    }
    if (this.readInvoice(invoiceNode).datePosted) {
      throw new GncXmlError("A posted invoice cannot be edited.");
    }
    if (patch.date !== undefined) {
      setTimestampChild(entryNode, "date", "entry:date", patch.date);
    }
    if (patch.description !== undefined) {
      setLeafText(entryNode, "description", patch.description);
    }
    if (patch.action !== undefined) {
      setLeafText(entryNode, "action", patch.action);
    }
    if (patch.notes !== undefined) {
      setLeafText(entryNode, "notes", patch.notes);
    }
    if (patch.quantity !== undefined) {
      setLeafText(entryNode, "qty", rationalText(patch.quantity));
    }
    if (patch.unitPrice !== undefined) {
      setLeafText(entryNode, "i-price", rationalText(patch.unitPrice));
    }
    if (patch.incomeAccountGuid !== undefined) {
      setGuidChild(entryNode, "i-acct", patch.incomeAccountGuid);
    }
    if (patch.discount !== undefined) {
      setLeafText(entryNode, "i-discount", rationalText(patch.discount));
    }
    if (patch.discountType !== undefined) {
      setLeafText(entryNode, "i-disc-type", patch.discountType);
    }
    if (patch.discountHow !== undefined) {
      setLeafText(entryNode, "i-disc-how", patch.discountHow);
    }
    if (patch.taxable !== undefined) {
      setLeafText(entryNode, "i-taxable", patch.taxable ? "1" : "0");
    }
    if (patch.taxIncluded !== undefined) {
      setLeafText(entryNode, "i-taxincluded", patch.taxIncluded ? "1" : "0");
    }
    if (patch.taxTableGuid !== undefined) {
      setOptionalGuidChild(entryNode, "i-taxtable", patch.taxTableGuid);
    }
    const entry = this.readEntry(entryNode);
    if (!entry) throw new GncXmlError(`failed to update invoice line ${guid}`);
    return entry;
  }

  /**
   * Marks a draft invoice posted: stamps the posted date, the real ledger
   * transaction behind it, and the receivable account used -- matching
   * desktop GnuCash's own "Post Invoice" action. The caller creates that
   * transaction separately via `postTransaction`.
   */
  markInvoicePosted(
    guid: string,
    postedDate: string,
    transactionGuid: string,
    receivableAccountGuid: string,
    options: { readonly lotGuid?: string } = {},
  ): void {
    this.assertRichFeature("invoices");
    const invoiceNode = this.invoiceNodes.get(guid);
    if (!invoiceNode) throw new GncXmlError(`unknown invoice ${guid}`);
    const invoiceId = decoded(first(invoiceNode, "id"));
    invoiceNode.children.push(
      node("invoice:posted", {}, [leaf("ts:date", postedDate)]),
      guidNode("invoice:posttxn", transactionGuid),
    );
    if (options.lotGuid) {
      this.createLot(receivableAccountGuid, options.lotGuid, {
        title: `Invoice ${invoiceId}`,
        invoiceGuid: guid,
      });
      this.assignLotToPostingSplit(
        transactionGuid,
        receivableAccountGuid,
        options.lotGuid,
      );
      invoiceNode.children.push(guidNode("invoice:postlot", options.lotGuid));
    }
    invoiceNode.children.push(guidNode("invoice:postacc", receivableAccountGuid));
  }

  private assignLotToPostingSplit(
    transactionGuid: string,
    accountGuid: string,
    lotGuid: string,
  ): void {
    const txIndex = this.transactionTable.indexOf(transactionGuid);
    if (txIndex === undefined) return;
    const start = this.transactionSplitStart.get(txIndex);
    const count = this.transactionSplitCount.get(txIndex);
    for (let i = 0; i < count; i++) {
      const splitIndex = start + i;
      if (this.splitTable.get(splitIndex).accountGuid === accountGuid) {
        this.splitLotNode.set(splitIndex, guidNode("split:lot", lotGuid));
        return;
      }
    }
  }

  private deleteLotNode(accountGuid: string, lotGuid: string): void {
    const accountNode = this.accountNodes.get(accountGuid);
    if (!accountNode) return;
    const lotsNode = first(accountNode, "lots");
    if (!lotsNode) return;
    const lotNode = children(lotsNode, "lot").find(
      (candidate) => decoded(first(candidate, "id")) === lotGuid,
    );
    if (lotNode) removeChild(lotsNode, lotNode);
    if (lotsNode.children.length === 0) removeChild(accountNode, lotsNode);
  }

  /**
   * Reverses a posted invoice/bill's ledger effect and returns the document
   * to draft state, matching desktop GnuCash's "Unpost": refuses while any
   * payment or credit has been applied to the document's lot, then removes
   * the posting transaction, its lot and the posted/posttxn/postlot/postacc
   * fields. The document's own lines are untouched.
   */
  private clearDocumentPosting(
    documentNode: XmlNode,
    accountGuid: string | null,
    lotGuid: string | null,
    transactionGuid: string | null,
  ): void {
    if (transactionGuid) {
      const txIndex = this.transactionTable.indexOf(transactionGuid);
      if (txIndex !== undefined) {
        if (lotGuid && accountGuid) {
          let postedAmount: Money = money(0n);
          const start = this.transactionSplitStart.get(txIndex);
          const count = this.transactionSplitCount.get(txIndex);
          for (let i = 0; i < count; i++) {
            const splitIndex = start + i;
            const split = this.splitTable.get(splitIndex);
            if (split.accountGuid === accountGuid) {
              postedAmount = addMoney(postedAmount, split.value);
            }
          }
          const currentBalance = this.lotBalance(accountGuid, lotGuid);
          if (!equalsMoney(currentBalance, postedAmount)) {
            throw new GncXmlError(
              "Cannot unpost: payments or credits have already been applied to this document.",
            );
          }
        }
        this.deleteTransaction(transactionGuid);
      }
    }
    if (lotGuid && accountGuid) this.deleteLotNode(accountGuid, lotGuid);
    for (const tag of ["posted", "posttxn", "postlot", "postacc"] as const) {
      const child = first(documentNode, tag);
      if (child) removeChild(documentNode, child);
    }
  }

  /** Unposts a posted invoice back to an editable draft; see {@linkcode clearDocumentPosting}. */
  unpostInvoice(guid: string): XmlInvoice {
    this.assertRichFeature("invoices");
    const invoiceNode = this.invoiceNodes.get(guid);
    if (!invoiceNode || this.isBillDocument(invoiceNode)) {
      throw new GncXmlError(`unknown invoice ${guid}`);
    }
    const invoice = this.readInvoice(invoiceNode);
    if (!invoice.datePosted) {
      throw new GncXmlError("This invoice is not posted.");
    }
    this.clearDocumentPosting(
      invoiceNode,
      invoice.receivableAccountGuid,
      invoice.postLotGuid,
      invoice.postedTransactionGuid,
    );
    return this.readInvoice(invoiceNode);
  }

  // MARK: vendors

  vendors(): XmlVendor[] {
    return [...this.vendorNodes.values()].map((node) => this.readVendor(node));
  }

  vendor(guid: string): XmlVendor | undefined {
    const vendorNode = this.vendorNodes.get(guid);
    return vendorNode ? this.readVendor(vendorNode) : undefined;
  }

  private readVendor(vendorNode: XmlNode): XmlVendor {
    const address = readAddressFields(vendorNode, "addr");
    return {
      guid: decoded(first(vendorNode, "guid")),
      name: decoded(first(vendorNode, "name")),
      vendorNumber: decoded(first(vendorNode, "id")),
      addressName: address.name,
      addressLine1: address.line1,
      addressLine2: address.line2,
      addressLine3: address.line3,
      addressLine4: address.line4,
      phone: address.phone,
      fax: address.fax,
      email: address.email,
      notes: decoded(first(vendorNode, "notes")),
      active: decoded(first(vendorNode, "active")) !== "0",
      currency: readCommodityRef(vendorNode, "currency"),
      termsGuid: optionalGuidValue(vendorNode, "terms"),
      taxIncluded: parseTaxIncludedMode(
        decoded(first(vendorNode, "taxincluded")),
        "YES",
      ),
      taxOverride: booleanFlag(decoded(first(vendorNode, "use-tt"))),
      taxTableGuid: optionalGuidValue(vendorNode, "taxtable"),
    };
  }

  createVendor(input: CreateVendorInput, guid: Guid): XmlVendor {
    this.assertRichFeature("vendors");
    if (this.vendorNodes.has(guid)) {
      throw new GncXmlError(`duplicate vendor ${guid}`);
    }
    const taxTableGuid =
      input.taxTableGuid !== undefined
        ? input.taxTableGuid
        : this.bookOptions().defaultVendorTaxTableGuid;
    const vendorNode = node("gnc:GncVendor", { version: "2.0.0" }, [
      guidNode("vendor:guid", guid),
      leaf("vendor:name", input.name),
      leaf("vendor:id", input.vendorNumber ?? ""),
      node(
        "vendor:addr",
        { version: "2.0.0" },
        addressNodeChildren({
          name: input.addressName,
          line1: input.addressLine1,
          line2: input.addressLine2,
          line3: input.addressLine3,
          line4: input.addressLine4,
          phone: input.phone,
          fax: input.fax,
          email: input.email,
        }),
      ),
      leaf("vendor:notes", input.notes ?? ""),
      ...(input.termsGuid ? [guidNode("vendor:terms", input.termsGuid)] : []),
      leaf("vendor:taxincluded", input.taxIncluded ?? "USEGLOBAL"),
      leaf("vendor:active", input.active === false ? "0" : "1"),
      commodityNode("vendor:currency", input.currency),
      leaf("vendor:use-tt", input.taxOverride ? "1" : "0"),
      ...(taxTableGuid ? [guidNode("vendor:taxtable", taxTableGuid)] : []),
    ]);
    this.book.children.push(vendorNode);
    this.vendorNodes.set(guid, vendorNode);
    return this.readVendor(vendorNode);
  }

  updateVendor(guid: string, patch: UpdateVendorInput): XmlVendor {
    this.assertRichFeature("vendors");
    const vendorNode = this.vendorNodes.get(guid);
    if (!vendorNode) throw new GncXmlError(`unknown vendor ${guid}`);
    if (patch.name !== undefined) setLeafText(vendorNode, "vendor:name", patch.name);
    if (patch.vendorNumber !== undefined) {
      setLeafText(vendorNode, "vendor:id", patch.vendorNumber);
    }
    if (patch.notes !== undefined) setLeafText(vendorNode, "vendor:notes", patch.notes);
    if (patch.active !== undefined) {
      setLeafText(vendorNode, "vendor:active", patch.active ? "1" : "0");
    }
    const addressFields: Array<[keyof UpdateVendorInput, string]> = [
      ["addressName", "addr:name"],
      ["addressLine1", "addr:addr1"],
      ["addressLine2", "addr:addr2"],
      ["addressLine3", "addr:addr3"],
      ["addressLine4", "addr:addr4"],
      ["phone", "addr:phone"],
      ["fax", "addr:fax"],
      ["email", "addr:email"],
    ];
    if (addressFields.some(([key]) => patch[key] !== undefined)) {
      const hasAddress = first(vendorNode, "addr") !== undefined;
      const created = hasAddress ? [] : addressNodeChildren({});
      const address = hasAddress
        ? (first(vendorNode, "addr") as XmlNode)
        : (setOrCreateChild(vendorNode, "addr", () =>
            node("vendor:addr", { version: "2.0.0" }, created),
          ) as XmlNode);
      for (const [key, tag] of addressFields) {
        const value = patch[key];
        if (value !== undefined) setLeafText(address, tag, String(value));
      }
    }
    if (patch.currency !== undefined) {
      setCommodityNode(vendorNode, "currency", patch.currency);
    }
    if (patch.termsGuid !== undefined) {
      setOptionalGuidChild(vendorNode, "terms", patch.termsGuid);
    }
    if (patch.taxIncluded !== undefined) {
      setLeafText(vendorNode, "taxincluded", patch.taxIncluded);
    }
    if (patch.taxOverride !== undefined) {
      setLeafText(vendorNode, "use-tt", patch.taxOverride ? "1" : "0");
    }
    if (patch.taxTableGuid !== undefined) {
      setOptionalGuidChild(vendorNode, "taxtable", patch.taxTableGuid);
    }
    return this.readVendor(vendorNode);
  }

  deleteVendor(guid: string): void {
    this.assertRichFeature("vendors");
    const vendorNode = this.vendorNodes.get(guid);
    if (!vendorNode) return;
    removeChild(this.book, vendorNode);
    this.vendorNodes.delete(guid);
  }

  vendorInUse(guid: string): boolean {
    return this.bills().some((bill) => bill.vendorGuid === guid);
  }

  // MARK: bills and bill entries

  bills(): XmlBill[] {
    return [...this.invoiceNodes.values()]
      .filter((node) => this.isBillDocument(node))
      .map((node) => this.readBill(node));
  }

  bill(guid: string): XmlBill | undefined {
    const billNode = this.invoiceNodes.get(guid);
    return billNode && this.isBillDocument(billNode)
      ? this.readBill(billNode)
      : undefined;
  }

  private readBill(billNode: XmlNode): XmlBill {
    const owner = first(billNode, "owner");
    const ownerGuid = owner ? decoded(first(owner, "id")) : "";
    return {
      guid: decoded(first(billNode, "guid")),
      billNumber: decoded(first(billNode, "id")),
      vendorGuid: ownerGuid,
      ownerType: owner ? decoded(first(owner, "type")) : "",
      ownerGuid,
      currency: readCommodityRef(billNode, "currency"),
      dateOpened: decoded(nested(billNode, "opened", "date")),
      datePosted: first(billNode, "posted")
        ? decoded(nested(billNode, "posted", "date"))
        : null,
      notes: decoded(first(billNode, "notes")),
      active: decoded(first(billNode, "active")) !== "0",
      isCreditNote: readCreditNoteSlot(billNode),
      postedTransactionGuid: first(billNode, "posttxn")
        ? decoded(first(billNode, "posttxn"))
        : null,
      payableAccountGuid: first(billNode, "postacc")
        ? decoded(first(billNode, "postacc"))
        : null,
      termsGuid: (() => {
        const terms = first(billNode, "terms");
        return terms ? terms.attributes.guid || decoded(terms) || null : null;
      })(),
      billingId: decoded(first(billNode, "billing_id")),
      postLotGuid: first(billNode, "postlot")
        ? decoded(first(billNode, "postlot"))
        : null,
      ...(() => {
        const billto = readOwnerChild(billNode, "billto");
        const charge = first(billNode, "charge-amt");
        return {
          chargebackOwnerType: billto ? billto.type : null,
          chargebackOwnerGuid: billto ? billto.guid : null,
          chargeAmount: charge ? rational(text(charge)) : null,
        };
      })(),
      docLink: readStringSlot(billNode, "assoc_uri"),
    };
  }

  /** Every line on one bill, oldest first. */
  billEntries(billGuid: string): XmlBillEntry[] {
    return children(this.book, "GncEntry")
      .map((entryNode) => this.readBillEntry(entryNode))
      .filter((entry): entry is XmlBillEntry => entry?.billGuid === billGuid)
      .sort((a, b) =>
        a.date === b.date ? (a.guid < b.guid ? -1 : 1) : a.date < b.date ? -1 : 1,
      );
  }

  private readBillEntry(entryNode: XmlNode): XmlBillEntry | null {
    const billGuid = decoded(first(entryNode, "bill"));
    const expenseAccountGuid = decoded(first(entryNode, "b-acct"));
    if (!billGuid || !expenseAccountGuid) return null;
    return {
      guid: decoded(first(entryNode, "guid")),
      billGuid,
      date: decoded(nested(entryNode, "date", "date")),
      description: decoded(first(entryNode, "description")),
      action: decoded(first(entryNode, "action")),
      notes: decoded(first(entryNode, "notes")),
      quantity: rational(text(first(entryNode, "qty"))),
      unitPrice: rational(text(first(entryNode, "b-price"))),
      expenseAccountGuid,
      ...entryDiscountFields(entryNode),
      taxable: booleanFlag(decoded(first(entryNode, "b-taxable"))),
      taxIncluded: booleanFlag(decoded(first(entryNode, "b-taxincluded"))),
      taxTableGuid: optionalGuidValue(entryNode, "b-taxtable"),
      ...(() => {
        const billto = readOwnerChild(entryNode, "billto");
        return {
          billable: booleanFlag(decoded(first(entryNode, "billable"))),
          billToOwnerType: billto ? billto.type : null,
          billToOwnerGuid: billto ? billto.guid : null,
          pulledInvoiceGuid: readStringSlot(entryNode, "saldima/billable-invoice"),
          paymentType: readEntryPaymentType(entryNode),
        };
      })(),
    };
  }

  createBill(input: CreateBillInput, guid: Guid): XmlBill {
    this.assertRichFeature("bills");
    if (this.invoiceNodes.has(guid)) {
      throw new GncXmlError(`duplicate bill ${guid}`);
    }
    const ownerType = normalizeDocumentOwnerType(input.ownerType, "gncVendor");
    const owner = node("invoice:owner", { version: "2.0.0" }, [
      leaf("owner:type", ownerType),
      guidNode("owner:id", input.vendorGuid),
    ]);
    const billNode = node("gnc:GncInvoice", { version: "2.0.0" }, [
      guidNode("invoice:guid", guid),
      leaf("invoice:id", input.billNumber),
      owner,
      node("invoice:opened", {}, [leaf("ts:date", input.dateOpened)]),
      ...(input.termsGuid ? [guidNode("invoice:terms", input.termsGuid)] : []),
      ...(input.billingId ? [leaf("invoice:billing_id", input.billingId)] : []),
      leaf("invoice:notes", input.notes ?? ""),
      leaf("invoice:active", input.active === false ? "0" : "1"),
      commodityNode("invoice:currency", input.currency),
    ]);
    if (input.chargebackOwnerGuid) {
      billNode.children.push(
        node("invoice:billto", { version: "2.0.0" }, [
          leaf("owner:type", input.chargebackOwnerType ?? "gncCustomer"),
          guidNode("owner:id", input.chargebackOwnerGuid),
        ]),
      );
    }
    if (input.chargeAmount && input.chargeAmount.num !== 0n) {
      billNode.children.push(
        leaf("invoice:charge-amt", rationalText(input.chargeAmount)),
      );
    }
    this.book.children.push(billNode);
    this.invoiceNodes.set(guid, billNode);
    if (input.docLink) setDocumentDocLink(billNode, input.docLink);
    if (input.creditNote) this.setDocumentCreditNote(billNode, true);
    return this.readBill(billNode);
  }

  /**
   * Drafts only: a posted bill is part of ledger history until explicitly
   * unposted (see {@linkcode unpostBill}).
   */
  deleteBill(guid: string): void {
    this.assertRichFeature("bills");
    const billNode = this.invoiceNodes.get(guid);
    if (!billNode) return;
    if (this.readBill(billNode).datePosted) {
      throw new GncXmlError("A posted bill cannot be deleted; unpost it first.");
    }
    for (const entryNode of children(this.book, "GncEntry")) {
      if (decoded(first(entryNode, "bill")) === guid) removeChild(this.book, entryNode);
    }
    removeChild(this.book, billNode);
    this.invoiceNodes.delete(guid);
  }

  /** Updates a draft bill's header fields; posted bills are immutable. */
  updateBill(guid: string, patch: UpdateBillInput): XmlBill {
    this.assertRichFeature("bills");
    const billNode = this.invoiceNodes.get(guid);
    if (!billNode || !this.isBillDocument(billNode)) {
      throw new GncXmlError(`unknown bill ${guid}`);
    }
    if (this.readBill(billNode).datePosted) {
      throw new GncXmlError("A posted bill cannot be edited.");
    }
    if (patch.billNumber !== undefined) {
      setLeafText(billNode, "id", patch.billNumber);
    }
    if (patch.vendorGuid !== undefined) {
      const owner = first(billNode, "owner");
      if (owner) setLeafText(owner, "id", patch.vendorGuid);
      else {
        billNode.children.push(
          node("invoice:owner", { version: "2.0.0" }, [
            leaf("owner:type", this.ownerType(billNode) || "gncVendor"),
            guidNode("owner:id", patch.vendorGuid),
          ]),
        );
      }
    }
    if (patch.ownerType !== undefined) {
      const ownerType = normalizeDocumentOwnerType(patch.ownerType, "gncVendor");
      const owner = first(billNode, "owner");
      if (owner) setLeafText(owner, "type", ownerType);
      else {
        billNode.children.push(
          node("invoice:owner", { version: "2.0.0" }, [
            leaf("owner:type", ownerType),
            guidNode("owner:id", this.readBill(billNode).ownerGuid),
          ]),
        );
      }
    }
    if (patch.creditNote !== undefined) {
      this.setDocumentCreditNote(billNode, patch.creditNote);
    }
    if (patch.active !== undefined) {
      setLeafText(billNode, "invoice:active", patch.active ? "1" : "0");
    }
    if (patch.docLink !== undefined) {
      setDocumentDocLink(billNode, patch.docLink);
    }
    if (patch.dateOpened !== undefined) {
      setTimestampChild(billNode, "opened", "invoice:opened", patch.dateOpened);
    }
    if (patch.termsGuid !== undefined) {
      setOptionalGuidChild(billNode, "terms", patch.termsGuid);
    }
    if (patch.billingId !== undefined) {
      setLeafText(billNode, "billing_id", patch.billingId);
    }
    if (patch.notes !== undefined) {
      setLeafText(billNode, "notes", patch.notes);
    }
    if (patch.currency !== undefined) {
      setCommodityNode(billNode, "invoice:currency", patch.currency);
    }
    setOptionalOwnerChild(
      billNode,
      "invoice:billto",
      patch.chargebackOwnerType,
      patch.chargebackOwnerGuid,
      "gncCustomer",
    );
    setOptionalChargeAmount(billNode, patch.chargeAmount);
    return this.readBill(billNode);
  }

  addBillEntry(input: CreateBillEntryInput, guid: Guid): XmlBillEntry {
    this.assertRichFeature("bills");
    const entryNode = node("gnc:GncEntry", { version: "2.0.0" }, [
      guidNode("entry:guid", guid),
      node("entry:date", {}, [leaf("ts:date", input.date)]),
      node("entry:entered", {}, [leaf("ts:date", input.date)]),
      leaf("entry:description", input.description),
      leaf("entry:action", input.action ?? ""),
      leaf("entry:notes", input.notes ?? ""),
      leaf("entry:qty", rationalText(input.quantity)),
      guidNode("entry:b-acct", input.expenseAccountGuid),
      leaf("entry:b-price", rationalText(input.unitPrice)),
      leaf("entry:i-discount", rationalText(input.discount ?? money(0n, 100n))),
      guidNode("entry:bill", input.billGuid),
      leaf("entry:i-disc-type", input.discountType ?? "PERCENT"),
      leaf("entry:i-disc-how", input.discountHow ?? "PRETAX"),
      leaf("entry:billable", input.billable ? "1" : "0"),
      ...(input.billToOwnerGuid
        ? [
            node("entry:billto", { version: "2.0.0" }, [
              leaf("owner:type", input.billToOwnerType ?? "gncCustomer"),
              guidNode("owner:id", input.billToOwnerGuid),
            ]),
          ]
        : []),
      leaf("entry:b-taxable", input.taxable ? "1" : "0"),
      leaf("entry:b-taxincluded", input.taxIncluded ? "1" : "0"),
      ...(input.taxTableGuid ? [guidNode("entry:b-taxtable", input.taxTableGuid)] : []),
      ...(input.paymentType ? [leaf("entry:b-pay", input.paymentType)] : []),
    ]);
    this.book.children.push(entryNode);
    const entry = this.readBillEntry(entryNode);
    if (!entry) throw new GncXmlError("failed to build bill entry");
    return entry;
  }

  deleteBillEntry(guid: string): void {
    this.assertRichFeature("bills");
    const entryNode = children(this.book, "GncEntry").find(
      (candidate) => decoded(first(candidate, "guid")) === guid,
    );
    if (entryNode) removeChild(this.book, entryNode);
  }

  /** Updates a draft bill line; posted bills are immutable. */
  updateBillEntry(guid: string, patch: UpdateBillEntryInput): XmlBillEntry {
    this.assertRichFeature("bills");
    const entryNode = children(this.book, "GncEntry").find(
      (candidate) =>
        decoded(first(candidate, "guid")) === guid &&
        first(candidate, "bill") !== undefined,
    );
    if (!entryNode) throw new GncXmlError(`unknown bill line ${guid}`);
    const billGuid = decoded(first(entryNode, "bill"));
    const billNode = this.invoiceNodes.get(billGuid);
    if (!billNode || !this.isBillDocument(billNode)) {
      throw new GncXmlError(`unknown bill line ${guid}`);
    }
    if (this.readBill(billNode).datePosted) {
      throw new GncXmlError("A posted bill cannot be edited.");
    }
    if (patch.date !== undefined) {
      setTimestampChild(entryNode, "date", "entry:date", patch.date);
    }
    if (patch.description !== undefined) {
      setLeafText(entryNode, "description", patch.description);
    }
    if (patch.action !== undefined) {
      setLeafText(entryNode, "action", patch.action);
    }
    if (patch.notes !== undefined) {
      setLeafText(entryNode, "notes", patch.notes);
    }
    if (patch.quantity !== undefined) {
      setLeafText(entryNode, "qty", rationalText(patch.quantity));
    }
    if (patch.unitPrice !== undefined) {
      setLeafText(entryNode, "b-price", rationalText(patch.unitPrice));
    }
    if (patch.expenseAccountGuid !== undefined) {
      setGuidChild(entryNode, "b-acct", patch.expenseAccountGuid);
    }
    if (patch.discount !== undefined) {
      setLeafText(entryNode, "i-discount", rationalText(patch.discount));
    }
    if (patch.discountType !== undefined) {
      setLeafText(entryNode, "i-disc-type", patch.discountType);
    }
    if (patch.discountHow !== undefined) {
      setLeafText(entryNode, "i-disc-how", patch.discountHow);
    }
    if (patch.taxable !== undefined) {
      setLeafText(entryNode, "b-taxable", patch.taxable ? "1" : "0");
    }
    if (patch.taxIncluded !== undefined) {
      setLeafText(entryNode, "b-taxincluded", patch.taxIncluded ? "1" : "0");
    }
    if (patch.taxTableGuid !== undefined) {
      setOptionalGuidChild(entryNode, "b-taxtable", patch.taxTableGuid);
    }
    if (patch.billable !== undefined) {
      setLeafText(entryNode, "billable", patch.billable ? "1" : "0");
    }
    setOptionalOwnerChild(
      entryNode,
      "entry:billto",
      patch.billToOwnerType,
      patch.billToOwnerGuid,
      "gncCustomer",
    );
    if (patch.paymentType !== undefined) {
      setEntryPaymentType(entryNode, patch.paymentType);
    }
    const entry = this.readBillEntry(entryNode);
    if (!entry) throw new GncXmlError(`failed to update bill line ${guid}`);
    return entry;
  }

  /**
   * Every bill line marked billable, optionally filtered to one chargeback
   * customer/job and/or excluding lines already pulled onto an invoice.
   */
  billableBillEntries(
    filter: {
      readonly ownerType?: string;
      readonly ownerGuid?: string;
      readonly includePulled?: boolean;
    } = {},
  ): XmlBillEntry[] {
    this.assertRichFeature("bills");
    return children(this.book, "GncEntry")
      .map((entryNode) => this.readBillEntry(entryNode))
      .filter((entry): entry is XmlBillEntry =>
        Boolean(
          entry &&
            entry.billable &&
            (filter.includePulled || !entry.pulledInvoiceGuid) &&
            (filter.ownerGuid === undefined ||
              entry.billToOwnerGuid === filter.ownerGuid ||
              entry.billToOwnerGuid === null) &&
            (filter.ownerType === undefined ||
              entry.billToOwnerType === filter.ownerType ||
              entry.billToOwnerType === null),
        ),
      )
      .sort((a, b) =>
        a.date === b.date ? (a.guid < b.guid ? -1 : 1) : a.date < b.date ? -1 : 1,
      );
  }

  /**
   * Pulls billable bill/expense lines onto a draft invoice by creating
   * matching invoice lines (same account, quantity, price, tax/discount
   * fields) and marking each source line with the target invoice GUID so a
   * later pull cannot duplicate it.
   */
  pullBillableEntries(
    invoiceGuid: string,
    entryGuids: readonly string[],
    options: { readonly incomeAccountGuid?: string | null } = {},
  ): {
    readonly invoiceId: string;
    readonly pulled: XmlInvoiceEntry[];
  } {
    this.assertRichFeature("invoices");
    const invoiceNode = this.invoiceNodes.get(invoiceGuid);
    if (!invoiceNode || this.isBillDocument(invoiceNode)) {
      throw new GncXmlError(`unknown invoice ${invoiceGuid}`);
    }
    const invoice = this.readInvoice(invoiceNode);
    if (invoice.datePosted) {
      throw new GncXmlError("A posted invoice cannot be edited.");
    }
    if (entryGuids.length === 0) {
      throw new GncXmlError("Choose at least one billable entry to pull.");
    }
    const incomeAccountGuid = options.incomeAccountGuid?.trim() || null;
    if (incomeAccountGuid && !this.account(incomeAccountGuid)) {
      throw new GncXmlError(`unknown income_account_id "${incomeAccountGuid}"`);
    }
    const entryNodes = new Map<string, XmlNode>();
    for (const entryNode of children(this.book, "GncEntry")) {
      const guid = decoded(first(entryNode, "guid"));
      if (guid && first(entryNode, "bill")) entryNodes.set(guid, entryNode);
    }
    // Validate the whole batch first so an invalid line never leaves a
    // partially-pulled invoice.
    const plans: Array<{ entry: XmlBillEntry; node: XmlNode }> = [];
    const seen = new Set<string>();
    for (const entryGuid of entryGuids) {
      if (seen.has(entryGuid)) continue;
      seen.add(entryGuid);
      const entryNode = entryNodes.get(entryGuid);
      const entry = entryNode ? this.readBillEntry(entryNode) : null;
      if (!entryNode || !entry) {
        throw new GncXmlError(`unknown bill entry "${entryGuid}"`);
      }
      if (!entry.billable) {
        throw new GncXmlError(`bill entry "${entryGuid}" is not marked billable.`);
      }
      if (entry.pulledInvoiceGuid) {
        throw new GncXmlError(
          `bill entry "${entryGuid}" is already pulled onto invoice ${entry.pulledInvoiceGuid}.`,
        );
      }
      if (
        entry.billToOwnerGuid &&
        (entry.billToOwnerGuid !== invoice.ownerGuid ||
          (entry.billToOwnerType && entry.billToOwnerType !== invoice.ownerType))
      ) {
        throw new GncXmlError(
          `bill entry "${entryGuid}" is billable to a different customer/job.`,
        );
      }
      if (incomeAccountGuid && !this.account(incomeAccountGuid)) {
        throw new GncXmlError(`unknown income_account_id "${incomeAccountGuid}"`);
      }
      plans.push({ entry, node: entryNode });
    }
    const pulled: XmlInvoiceEntry[] = [];
    for (const { entry, node: entryNode } of plans) {
      const incomeAccount = incomeAccountGuid ?? entry.expenseAccountGuid;
      if (!this.account(incomeAccount)) {
        throw new GncXmlError(
          `unknown income account "${incomeAccount}" for bill entry ${entry.guid}`,
        );
      }
      const created = this.addInvoiceEntry(
        {
          invoiceGuid,
          date: entry.date,
          description: entry.description,
          quantity: entry.quantity,
          unitPrice: entry.unitPrice,
          incomeAccountGuid: incomeAccount,
          discount: entry.discount,
          discountType: entry.discountType,
          discountHow: entry.discountHow,
          taxable: entry.taxable,
          taxIncluded: entry.taxIncluded,
          taxTableGuid: entry.taxTableGuid,
        },
        newGuid(),
      );
      const slots = findOrCreateSlots(entryNode, "entry");
      setStringSlot(slots, "saldima/billable-invoice", invoiceGuid);
      pulled.push(created);
    }
    return { invoiceId: invoiceGuid, pulled };
  }

  /** Unposts a posted bill/voucher back to an editable draft. */
  unpostBill(guid: string): XmlBill {
    this.assertRichFeature("bills");
    const billNode = this.invoiceNodes.get(guid);
    if (!billNode || !this.isBillDocument(billNode)) {
      throw new GncXmlError(`unknown bill ${guid}`);
    }
    const bill = this.readBill(billNode);
    if (!bill.datePosted) {
      throw new GncXmlError("This bill is not posted.");
    }
    this.clearDocumentPosting(
      billNode,
      bill.payableAccountGuid,
      bill.postLotGuid,
      bill.postedTransactionGuid,
    );
    return this.readBill(billNode);
  }

  /**
   * Marks a draft bill posted: stamps the posted date, the real ledger
   * transaction behind it, and the payable account used -- matching
   * desktop GnuCash's own "Post Bill" action. The caller creates that
   * transaction separately via `postTransaction`.
   */
  markBillPosted(
    guid: string,
    postedDate: string,
    transactionGuid: string,
    payableAccountGuid: string,
    options: { readonly lotGuid?: string } = {},
  ): void {
    this.assertRichFeature("bills");
    const billNode = this.invoiceNodes.get(guid);
    if (!billNode) throw new GncXmlError(`unknown bill ${guid}`);
    const billId = decoded(first(billNode, "id"));
    billNode.children.push(
      node("invoice:posted", {}, [leaf("ts:date", postedDate)]),
      guidNode("invoice:posttxn", transactionGuid),
    );
    if (options.lotGuid) {
      this.createLot(payableAccountGuid, options.lotGuid, {
        title: `Bill ${billId}`,
        invoiceGuid: guid,
      });
      this.assignLotToPostingSplit(
        transactionGuid,
        payableAccountGuid,
        options.lotGuid,
      );
      billNode.children.push(guidNode("invoice:postlot", options.lotGuid));
    }
    billNode.children.push(guidNode("invoice:postacc", payableAccountGuid));
  }

  /**
   * Renders the (possibly mutated) document back to XML. Nodes this engine
   * never touched are emitted exactly as parsed; mutated/created nodes carry
   * pre-escaped text (see `escapeXml`/`decoded`), so no node is ever escaped
   * twice.
   */
  serialize(): string {
    let output = "";
    for (const chunk of this.serializeChunks()) output += chunk;
    return output;
  }

  /**
   * Desktop GnuCash's File -> Export -> Export Accounts: a new, openable
   * `.gnucash` XML book containing only the chart of accounts and the
   * commodities they reference -- no transactions, scheduled transactions,
   * budgets, prices, lots, business objects or other ledger data. Account
   * slots (notes, color, tax info, balance limits, equity type) and
   * commodity metadata (quote source/timezone, CUSIP, display symbol)
   * are preserved; `<gnc:count-data>` counts are recomputed for the
   * accounts-only book.
   */
  exportAccountsXml(): string {
    const clone = GncXmlDocument.parse(this.serialize());
    const keepAccounts = new Set(clone.accountNodes.values());
    const keepCommodities = new Set(clone.commodityNodes);
    const accountCount = clone.accountNodes.size;
    const commodityCount = clone.commodityNodes.length;
    for (const [guid, order] of clone.accountOrder) {
      clone.accountOrder.set(
        guid,
        order.filter((slot) => !("extra" in slot) || local(slot.extra.name) !== "lots"),
      );
    }
    const kept = clone.book.children.filter((child) => {
      if (keepAccounts.has(child) || keepCommodities.has(child)) return true;
      if (local(child.name) === "id") return true;
      if (local(child.name) !== "count-data") return false;
      const typeKey = Object.keys(child.attributes).find(
        (key) => key === "type" || key.endsWith(":type"),
      );
      const type = typeKey ? (child.attributes[typeKey] ?? "") : "";
      if (type === "book") {
        child.text = "1";
        return true;
      }
      if (type === "account") {
        child.text = String(accountCount);
        return true;
      }
      if (type === "commodity") {
        child.text = String(commodityCount);
        return true;
      }
      if (type === "transaction") {
        child.text = "0";
        return true;
      }
      return false;
    });
    clone.book.children.length = 0;
    clone.book.children.push(...kept);
    clone.transactionRuns.clear();
    return clone.serialize();
  }

  /**
   * Streaming form of {@linkcode serialize}: yields bounded string chunks
   * (roughly 64 KiB each) without materializing a full XML string or a
   * temporary node tree for every transaction/split. This is what
   * `BookXmlStore.save` and `/app/export/xml` feed through
   * `CompressionStream`, avoiding the ~125 MB XML string and ~24s
   * serialization peak the full Gronewald book used to require.
   */
  *serializeChunks(): Generator<string> {
    const FLUSH = 64 * 1024;
    let buffer = '<?xml version="1.0" encoding="utf-8" ?>\n';
    const renderAccount = (accountGuid: string, accountNode: XmlNode): string => {
      const index = this.accountTable.indexOf(accountGuid);
      const order = this.accountOrder.get(accountGuid);
      if (index === undefined || !order) return serializeNode(accountNode);
      const record = this.accountTable.get(index);
      const children = order
        .map((slot) =>
          "extra" in slot
            ? serializeNode(slot.extra)
            : serializeNode(this.materializeAccountScalar(slot.scalar, record)),
        )
        .join("");
      const attrs = serializeAttributes(accountNode.attributes);
      if (children === "") return `<${accountNode.name}${attrs}/>`;
      return `<${accountNode.name}${attrs}>${children}</${accountNode.name}>`;
    };
    const renderCommodity = (
      commodityIndex: number,
      commodityNode_: XmlNode,
    ): string => {
      const record = this.commodityTable.get(commodityIndex);
      const order = this.commodityOrder[commodityIndex];
      if (!order) return serializeNode(commodityNode_);
      const children = order
        .map((slot) =>
          "extra" in slot
            ? serializeNode(slot.extra)
            : serializeNode(this.materializeCommodityScalar(slot.scalar, record)),
        )
        .join("");
      const attrs = serializeAttributes(commodityNode_.attributes);
      if (children === "") return `<${commodityNode_.name}${attrs}/>`;
      return `<${commodityNode_.name}${attrs}>${children}</${commodityNode_.name}>`;
    };
    const renderSplit = (splitIndex: number): string => {
      const record = this.splitTable.get(splitIndex);
      let out = "<trn:split>";
      out += `<split:id type="guid">${escapeXml(record.guid)}</split:id>`;
      if (record.memo) out += renderLeaf("split:memo", record.memo);
      if (record.action) out += renderLeaf("split:action", record.action);
      out += renderLeaf("split:reconciled-state", record.reconcileState);
      if (record.reconcileDate) {
        out += `<split:reconcile-date><ts:date>${escapeXml(record.reconcileDate)}</ts:date></split:reconcile-date>`;
      }
      out += `<split:value>${rationalText(record.value)}</split:value>`;
      out += `<split:quantity>${rationalText(record.quantity)}</split:quantity>`;
      out += `<split:account type="guid">${escapeXml(record.accountGuid)}</split:account>`;
      const lot = this.splitLotNode.get(splitIndex);
      if (lot) out += serializeNode(lot);
      const slots = this.splitSlotsNode.get(splitIndex);
      if (slots) out += serializeNode(slots);
      const other = this.splitOtherExtras.get(splitIndex);
      if (other) for (const extra of other) out += serializeNode(extra);
      return `${out}</trn:split>`;
    };
    const renderTransaction = (index: number, record: TransactionRecord): string => {
      const transactionNode = this.transactionNode[index];
      const attributes = transactionNode?.attributes ?? { version: "2.0.0" };
      let out = `<gnc:transaction${serializeAttributes(attributes)}>`;
      out += `<trn:id type="guid">${escapeXml(record.guid)}</trn:id>`;
      if (record.currency) {
        out += `<trn:currency><cmdty:space>${escapeXml(record.currency.space)}</cmdty:space><cmdty:id>${escapeXml(record.currency.id)}</cmdty:id></trn:currency>`;
      }
      if (record.num) out += renderLeaf("trn:num", record.num);
      out += `<trn:date-posted><ts:date>${escapeXml(record.datePosted)}</ts:date></trn:date-posted>`;
      out += `<trn:date-entered><ts:date>${escapeXml(record.dateEntered)}</ts:date></trn:date-entered>`;
      out += renderLeaf("trn:description", record.description);
      if (transactionNode) {
        for (const extra of transactionNode.children) out += serializeNode(extra);
      }
      const start = this.transactionSplitStart.get(index);
      const count = this.transactionSplitCount.get(index);
      const splitParts: string[] = [];
      for (let i = 0; i < count; i++) splitParts.push(renderSplit(start + i));
      if (this.transactionSplitsWrapped[index] ?? true) {
        out += `<trn:splits>${splitParts.join("")}</trn:splits>`;
      } else {
        out += splitParts.join("");
      }
      return `${out}</gnc:transaction>`;
    };

    for (const [rootIndex, rootChild] of this.root.children.entries()) {
      if (rootIndex > 0) buffer += "\n";
      const renderRoot = rootChild.children.includes(this.book);
      if (!renderRoot) {
        buffer += serializeNode(rootChild);
        continue;
      }
      const v2 = rootChild;
      buffer += `<${v2.name}${serializeAttributes(v2.attributes)}>`;
      for (const v2Child of v2.children) {
        if (v2Child !== this.book) {
          buffer += serializeNode(v2Child);
          continue;
        }
        if (this.book.children.length === 0) {
          buffer += `<${this.book.name}${serializeAttributes(this.book.attributes)}/>`;
          continue;
        }
        buffer += `<${this.book.name}${serializeAttributes(this.book.attributes)}>`;
        for (const bookChild of this.book.children) {
          const run = this.transactionRuns.get(bookChild);
          if (run) {
            for (let index = run.start; index <= run.end; index++) {
              if (this.transactionTable.isDeleted(index)) continue;
              buffer += renderTransaction(index, this.transactionTable.get(index));
              if (buffer.length >= FLUSH) {
                yield buffer;
                buffer = "";
              }
            }
            continue;
          }
          let rendered: string | undefined;
          for (const [guid, accountNode] of this.accountNodes) {
            if (accountNode === bookChild) {
              rendered = renderAccount(guid, accountNode);
              break;
            }
          }
          if (rendered === undefined) {
            const commodityIndex = this.commodityNodes.indexOf(bookChild);
            if (commodityIndex !== -1) {
              rendered = renderCommodity(commodityIndex, bookChild);
            }
          }
          buffer += rendered ?? serializeNode(bookChild);
          if (buffer.length >= FLUSH) {
            yield buffer;
            buffer = "";
          }
        }
        buffer += `</${this.book.name}>`;
      }
      buffer += `</${v2.name}>`;
    }
    buffer += "\n";
    yield buffer;
  }

  /** Builds the one real leaf a `ChildSlot`'s `scalar` tag names, from the account's current columnar record. */
  private materializeAccountScalar(tag: string, record: AccountRecord): XmlNode {
    switch (tag) {
      case "name":
        return leaf("act:name", record.name);
      case "id":
        return guidNode("act:id", record.guid);
      case "type":
        return leaf("act:type", record.type);
      case "commodity":
        // Only ever a slot tag when `record.commodity` was non-null at the
        // time it was recorded (streamed parse/createAccount); `as` documents that
        // invariant rather than re-deriving a fallback that can't occur.
        return commodityNode("act:commodity", record.commodity as CommodityRef);
      case "commodity-scu":
        return leaf("act:commodity-scu", String(record.commodityScu ?? 100));
      case "parent":
        return guidNode("act:parent", record.parentGuid as string);
      case "code":
        return leaf("act:code", record.code);
      case "description":
        return leaf("act:description", record.description);
      default:
        throw new GncXmlError(`unknown account scalar tag ${tag}`);
    }
  }

  /** Same idea as {@linkcode materializeAccountScalar}, for a commodity's tags. */
  private materializeCommodityScalar(tag: string, record: CommodityRecord): XmlNode {
    switch (tag) {
      case "space":
        return leaf("cmdty:space", record.space);
      case "id":
        return leaf("cmdty:id", record.id);
      case "name":
        // Only ever a slot tag when `record.name` was non-null; see `materializeAccountScalar`.
        return leaf("cmdty:name", record.name as string);
      case "fraction":
        return leaf("cmdty:fraction", String(record.fraction));
      default:
        throw new GncXmlError(`unknown commodity scalar tag ${tag}`);
    }
  }
}

/**
 * Reads a whole uploaded XML book file (plain or gzip) as a live
 * {@linkcode GncXmlDocument}, keeping every element exactly as desktop
 * GnuCash wrote it -- scheduled transactions, budgets, prices, commodities,
 * business objects, lots and every KVP slot, modelled or not -- rather than
 * rebuilding a new book from the narrow `BookSnapshot` projection.
 * Every account and transaction is read once up front, so a malformed book
 * is rejected here with a {@linkcode BookFormatError} instead of failing
 * later on some page that happens to read the bad element. With
 * `options.maxXmlBytes`, a book whose XML text is larger is refused with
 * {@linkcode BookTooLargeError} before it is parsed.
 */
export async function readBookDocument(
  bytes: Uint8Array,
  options: ReadBookOptions = {},
): Promise<GncXmlDocument> {
  return GncXmlDocument.parseAsyncChunks(readBookXmlChunks(bytes, options));
}

function renderLeaf(name: string, value: string): string {
  const escaped = escapeXml(value);
  return escaped === "" ? `<${name}/>` : `<${name}>${escaped}</${name}>`;
}

function serializeAttributes(attributes: Readonly<Record<string, string>>): string {
  let out = "";
  for (const [key, value] of Object.entries(attributes)) {
    out += ` ${key}="${value}"`;
  }
  return out;
}

function attributesOf(nodeToRender: XmlNode): string {
  return Object.entries(nodeToRender.attributes)
    .map(([key, value]) => ` ${key}="${value}"`)
    .join("");
}

function serializeNode(nodeToRender: XmlNode): string {
  const attrs = attributesOf(nodeToRender);
  if (nodeToRender.children.length > 0) {
    return `<${nodeToRender.name}${attrs}>${nodeToRender.children
      .map((child) => serializeNode(child))
      .join("")}</${nodeToRender.name}>`;
  }
  if (nodeToRender.text === "") return `<${nodeToRender.name}${attrs}/>`;
  return `<${nodeToRender.name}${attrs}>${nodeToRender.text}</${nodeToRender.name}>`;
}
