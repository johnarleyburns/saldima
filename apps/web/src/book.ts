// SPDX-License-Identifier: AGPL-3.0-only

import {
  ACCOUNT_TYPES,
  type AccountType,
  accountTypeLabel,
  addDays,
  addMoney,
  amountInWords,
  type BookFormat,
  BookFormatError,
  type BookTemplate,
  BookTooLargeError,
  buildIifImportPlan,
  businessDueDate,
  businessPostingSplits,
  type DueScheduledInstance,
  daysBetween,
  decodeParsedIif,
  defaultTaxLineForAccount,
  detectBookFormat,
  encodeParsedIif,
  equalsMoney,
  existingIifAccountPaths,
  financialCalculator,
  flattenTemplate,
  formatDecimal,
  formatMoney,
  formatRational,
  type GeneralLedgerAccount,
  type GeneralLedgerReport,
  GncXmlDocument,
  GncXmlError,
  gncTimestamp,
  type IifImportPlan,
  IifParseError,
  isAssetAccountType,
  isCashAccountType,
  isCreatableAccountType,
  isLiabilityAccountType,
  isZeroMoney,
  loanRepaymentSchedule,
  MAX_BOOK_IMPORT_BYTES,
  MAX_BOOK_XML_BYTES,
  MAX_IMPORTED_TRANSACTIONS,
  MAX_SQLITE_IMPORT_BYTES,
  MAX_SQLITE_XML_BYTES,
  MAX_STATEMENT_IMPORT_BYTES,
  type Money,
  money,
  multiplyMoney,
  negateMoney,
  newGuid,
  nextInstance,
  normalizeIifAccountPathKey,
  type PeriodType,
  type PlannedNewIifAccount,
  parseDecimal,
  parseIif,
  parseMoneyHalfUp,
  type Recurrence,
  readBookDocument,
  readBookXmlChunks,
  readSqliteBookDocument,
  type ScheduleExportRow,
  serializeGeneralLedgerCsv,
  serializeGeneralLedgerXlsx,
  serializeIif,
  serializeQuickbooksOnlineAccountsCsv,
  serializeQuickbooksOnlineAccountsXlsx,
  serializeQuickbooksOnlineJournalCsv,
  serializeQuickbooksOnlineJournalXlsx,
  serializeScheduleCsv,
  serializeScheduleXlsx,
  serializeSqliteBook,
  serializeTaxTxf,
  subtractMoney,
  TEMPLATE_IDS,
  type TemplateId,
  type TxfAccountEntry,
  taxLineByCode,
  taxLinesForSchedule,
  templateById,
  templateLabel,
  type WeekendAdjust,
  type XmlAccount,
  type XmlCustomer,
  type XmlPrice,
  type XmlScheduledTransaction,
  type XmlSplit,
  type XmlTransaction,
  type XmlVendor,
} from "@saldima/gnucash";
import {
  categoryKey,
  claimSetupToken,
  decodeImportRows,
  encodeImportRows,
  fetchSimplefinAccounts,
  guessDateRangeCapDays,
  ImportFormatError,
  type ImportResult,
  type ImportRow,
  isLikelyDuplicate,
  type MonthSegment,
  mapSimplefinTransactionsToImportRows,
  parseImportFile,
  planImport,
  type SimplefinAccount,
  type SimplefinAccountsResult,
  SimplefinError,
  serializeCsv,
  serializeQif,
  splitIntoCalendarMonths,
} from "@saldima/importers";
import { type Context, Hono } from "hono";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm";
import {
  accountPath,
  accountRowPaths,
  hasDuplicateAccountPath,
} from "./account-view.ts";
import {
  bearerSecretMatches,
  clearedSessionCookie,
  decryptSimplefinAccessUrl,
  decryptTotpSecret,
  dummyPasswordHash,
  encryptSimplefinAccessUrl,
  encryptTotpSecret,
  escapeHtml,
  hashPassword,
  isSameOrigin,
  isValidMasterKey,
  MIN_PASSWORD_LENGTH,
  newSessionToken,
  newTotpSecret,
  readCookie,
  sessionCookie,
  sessionCookieName,
  sha256Base64Url,
  sha256Hex,
  timingSafeStringEqual,
  totpMatchedCounter,
  totpUri,
  verifyPassword,
} from "./auth.ts";
import { bookTotals, rolledUpTotals } from "./balances.ts";
import {
  applyBillingUpdate,
  billingExemptPath,
  createBillingPortalSession,
  createResubscribeCheckout,
  parseBillingUpdate,
  subscriptionGrantsAccess,
} from "./billing.ts";
import {
  BookBackupWriter,
  type WriteOnlyR2BucketLike,
  writeOnlyBucket,
} from "./book-backups.ts";
import { BookXmlStore, gzipTextChunks } from "./book-xml-store.ts";
import {
  BOOK_COOKIE,
  BOOK_CURRENCIES,
  bookCookie,
  bookExportFilename,
  clearedBookCookie,
  DEFAULT_BOOK_ID,
  DEFAULT_BOOK_NAME,
  resolveBookId,
  signInBookName,
  validateBookInput,
} from "./books.ts";
import { ownerReport } from "./business-reports.ts";
import { connectAiGuideBody } from "./connect-ai-guide.ts";
import {
  AUDIT_ACTIONS,
  type AuditAction,
  type AuditActor,
  type AuditLogRow,
  buildAuditLogQuery,
  insertAuditLogEntry,
} from "./data-access/audit-log.ts";
import {
  AUDIT_LOG_EXPORT_LIMIT,
  serializeAuditLogCsv,
} from "./data-access/audit-log-export.ts";
import {
  deleteAllSessionsForUser,
  deleteLoginAttempts,
  deleteOtherSessions,
  deleteSession,
  deleteSetupToken,
  setUserPasswordHash,
  touchSessionLastActive,
} from "./data-access/auth-store.ts";
import {
  type BackfillJob,
  type BackfillJobRow,
  type BackfillMonthResult,
  backfillJobFromRow,
  deleteStaleBackfillJobs,
  insertBackfillJob,
  recordBackfillMonthResult,
} from "./data-access/backfill-jobs.ts";
import {
  type BankLink,
  deleteBankLink,
  deleteSimplefinConnectionIfOrphaned,
  insertBankLink,
  insertSimplefinConnection,
  type SimplefinConnection,
  updateBankLinkEarliestSyncedAt,
  updateBankLinkSyncedAt,
} from "./data-access/bank-links.ts";
import {
  CREATE_BILLING_TABLE,
  readBillingState,
  writeBillingState,
} from "./data-access/billing.ts";
import { deleteBook } from "./data-access/books.ts";
import {
  deleteIifImportBatch,
  deleteStaleIifImportBatches,
  insertIifImportBatch,
  type StagedIifImport,
} from "./data-access/iif-imports.ts";
import {
  deleteImportBatch,
  deleteStaleImportBatches,
  insertImportBatch,
  type StagedImport,
  updateImportBatchPayload,
} from "./data-access/imports.ts";
import {
  deleteOauthCode,
  deleteOauthToken,
  deleteOauthTokensForClient,
  deletePendingAuthorization,
  deleteUnauthorizedOauthClientsOlderThan,
  markOauthClientAuthorized,
  setTokenCurrentBookId,
  touchOauthTokenLastUsed,
} from "./data-access/oauth-store.ts";
import {
  insertPasswordResetToken,
  markPasswordResetTokenUsed,
  upsertPasswordResetAttempt,
} from "./data-access/password-resets.ts";
import { deleteSavedReport } from "./data-access/saved-reports.ts";
import {
  insertStatementImport,
  markStatementImportCommitted,
  type StatementImportRow,
} from "./data-access/statement-imports.ts";
import {
  clearTotpCredential,
  insertTotpResetToken,
  markTotpResetTokenUsed,
  upsertTotpResetAttempt,
} from "./data-access/totp-resets.ts";
import {
  insertTransactionProvenance,
  insertTransactionProvenanceBatch,
  type TransactionProvenanceEntry,
  type TransactionProvenanceRow,
} from "./data-access/transaction-provenance.ts";
import { designCss } from "./design.ts";
import { sendSmtpEmail } from "./email/smtp.ts";
import { isAllowedOauthRedirectUri } from "./mcp-gateway-shared.ts";
import {
  MCP_TOOL_DEFINITIONS,
  toolAccountSummary,
  toolAgingReport,
  toolBalanceSheet,
  toolBudgetReport,
  toolCashFlowStatement,
  toolEquityStatement,
  toolFinancialCalculator,
  toolFindAccount,
  toolFutureScheduledTransactionsSummary,
  toolGetAccountBalance,
  toolGetBill,
  toolGetBudget,
  toolGetCustomer,
  toolGetInvoice,
  toolGetStatement,
  toolGetTransaction,
  toolGetVendor,
  toolIncomeStatement,
  toolListAccounts,
  toolListBillingTerms,
  toolListBills,
  toolListBooks,
  toolListBudgets,
  toolListCustomers,
  toolListEmployees,
  toolListInvoices,
  toolListJobs,
  toolListPrices,
  toolListScheduledTransactions,
  toolListSecurities,
  toolListStatements,
  toolListTaxTables,
  toolListVendors,
  toolLoanRepaymentSchedule,
  toolOwnerReport,
  toolPortfolioReport,
  toolReconciliationReport,
  toolSearchTransactions,
  toolTaxSchedule,
  toolTransactionReport,
  toolTrialBalance,
  toolTxfExport,
} from "./mcp-tools.ts";
import {
  toolAddBillLine,
  toolAddInvoiceLine,
  toolApproveScheduledInstance,
  toolCloseBook,
  toolCompleteStatementReconciliation,
  toolConvertMoney,
  toolCreateAccount,
  toolCreateBill,
  toolCreateBillTerm,
  toolCreateBudget,
  toolCreateCustomer,
  toolCreateEmployee,
  toolCreateInvoice,
  toolCreateJob,
  toolCreatePrice,
  toolCreateScheduledTransaction,
  toolCreateSecurity,
  toolCreateStatement,
  toolCreateTaxTable,
  toolCreateTransaction,
  toolCreateVendor,
  toolDeleteAccount,
  toolDeleteBill,
  toolDeleteBillLine,
  toolDeleteBillTerm,
  toolDeleteBudget,
  toolDeleteCustomer,
  toolDeleteEmployee,
  toolDeleteInvoice,
  toolDeleteInvoiceLine,
  toolDeleteJob,
  toolDeletePrice,
  toolDeleteScheduledTransaction,
  toolDeleteSecurity,
  toolDeleteStatement,
  toolDeleteTaxTable,
  toolDeleteTransaction,
  toolDeleteVendor,
  toolDisableScheduledTransaction,
  toolEnableScheduledTransaction,
  toolImportTransaction,
  toolPayBill,
  toolPayInvoice,
  toolPostBill,
  toolPostInvoice,
  toolReconcileSplit,
  toolReverseTransaction,
  toolSetBudgetAmount,
  toolSetBudgetNote,
  toolSetDefaultBudget,
  toolSkipScheduledInstance,
  toolUnvoidTransaction,
  toolUpdateAccount,
  toolUpdateBill,
  toolUpdateBillLine,
  toolUpdateBillTerm,
  toolUpdateBudget,
  toolUpdateCustomer,
  toolUpdateEmployee,
  toolUpdateInvoice,
  toolUpdateInvoiceLine,
  toolUpdateJob,
  toolUpdatePrice,
  toolUpdateScheduledTransaction,
  toolUpdateSecurity,
  toolUpdateStatement,
  toolUpdateTaxTable,
  toolUpdateTransaction,
  toolUpdateVendor,
  toolVoidTransaction,
} from "./mcp-write-tools.ts";
import {
  confirmPasswordReset,
  type PasswordResetDeps,
  type PasswordResetEmailPort,
  requestPasswordReset,
} from "./password-reset.ts";
import type { R2BucketLike } from "./ports/cloudflare-r2.ts";
import { totpQrSvg } from "./qr.ts";
import { ReceiptStore } from "./receipt-store.ts";
import {
  agingReport,
  budgetReport,
  equityStatement,
  futureScheduledTransactionsSummary,
  portfolioReport,
  reconciliationReport,
} from "./report-extras.ts";
import {
  type AccountSummaryRow,
  accountSummaryFromTotals,
  balanceSheetFromTotals,
  cashFlowStatement,
  incomeStatementFromTotals,
  type ReportAccount,
  type ReportPeriod,
  type ReportSplit,
  type ScheduleReport,
  scheduleCReport,
  scheduleEReport,
  transactionReport,
  trialBalanceFromTotals,
} from "./reports.ts";
import type { SignupPlan } from "./signup.ts";
import {
  type BookSqlLike,
  bookXmlByteLength,
  ensureSqliteBookSchema,
  SQLITE_BOOK_THRESHOLD_BYTES,
  SqliteBookDocument,
  SqliteBookStore,
  UnsupportedLargeBookError,
} from "./sqlite-book-store.ts";
import { StatementStore } from "./statement-store.ts";
import {
  epochMs,
  epochMsOf,
  isoAfter,
  isoAfterSeconds,
  isoFromEpochMs,
  localDateFor,
  nowIso,
} from "./time/system-clock.ts";
import {
  confirmTotpReset,
  requestTotpReset,
  type TotpResetDeps,
  type TotpResetEmailPort,
} from "./totp-reset.ts";
import { searchTransactions } from "./transaction-search.ts";
import { VaultStore } from "./vault-store.ts";

// MARK: - Report period presets
//
// Pure calendar math on an already-known `YYYY-MM-DD` string (never `new
// Date`, which the lint gate reserves for clock adapters) so Reports can
// offer "This month/quarter/year" without reading wall-clock time itself.

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function monthRange(today: string): { from: string; to: string } {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  return {
    from: `${year}-${pad2(month)}-01`,
    to: `${year}-${pad2(month)}-${pad2(daysInMonth(year, month))}`,
  };
}

export function quarterRange(today: string): { from: string; to: string } {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const startMonth = Math.floor((month - 1) / 3) * 3 + 1;
  const endMonth = startMonth + 2;
  return {
    from: `${year}-${pad2(startMonth)}-01`,
    to: `${year}-${pad2(endMonth)}-${pad2(daysInMonth(year, endMonth))}`,
  };
}

export function yearRange(today: string): { from: string; to: string } {
  const year = today.slice(0, 4);
  return { from: `${year}-01-01`, to: `${year}-12-31` };
}

/** "This month/quarter/year/All time" links for a period-ranged report (income statement, cash flow, transaction report). */
function periodPresetLinks(
  basePath: string,
  today: string,
  fromRaw: string,
  toRaw: string,
  extraParams: Record<string, string> = {},
): string {
  const presetLink = (
    label: string,
    range: { from: string; to: string } | null,
  ): string => {
    const params = new URLSearchParams(extraParams);
    params.set("from", range?.from ?? "");
    params.set("to", range?.to ?? "");
    const active =
      range === null
        ? !fromRaw && !toRaw
        : range.from === fromRaw && range.to === toRaw;
    return `<a class="button secondary${active ? " active" : ""}" href="${basePath}?${params.toString()}">${escapeHtml(label)}</a>`;
  };
  return `${presetLink("This month", monthRange(today))}
${presetLink("This quarter", quarterRange(today))}
${presetLink("This year", yearRange(today))}
${presetLink("All time", null)}`;
}

/**
 * `from`/`to` for a date-range report (income statement, cash flow,
 * transaction report): an explicit `from`/`to` query param -- even an empty
 * one, e.g. the "All time" preset link's own `from=&to=` -- always wins and
 * is passed straight through to the underlying report function unchanged
 * (empty means "no bound" there). Only when *neither* param is present at
 * all -- a fresh visit to the report with no query string -- does this
 * default to year-to-date (`yearRange`) instead of the report function's
 * own "no bound at all means all time" default.
 *
 * Takes the two raw query values (`undefined` when the param is absent from
 * the URL at all, `""` when present but empty) and an already-known `today`
 * rather than a request/context, so it's pure calendar-string math with no
 * clock of its own to fake -- the same shape `monthRange`/`quarterRange`/
 * `yearRange` already use. The one call to the real wall clock stays where
 * every report page already makes it, `nowIso().slice(0, 10)`.
 *
 * Year-to-date means January 1 of the current year *through today*, not
 * through year end: `yearRange(today).to` is December 31 (the "This year"
 * preset's full calendar year, including dates that haven't happened yet),
 * so only `yearRange`'s `from` is reused here -- `to` is `today` itself.
 */
export function resolveDateRange(
  fromParam: string | undefined,
  toParam: string | undefined,
  today: string,
): { from: string; to: string } {
  const noParamsGiven = fromParam === undefined && toParam === undefined;
  const fallback = noParamsGiven
    ? { from: yearRange(today).from, to: today }
    : { from: "", to: "" };
  return {
    from: (fromParam ?? fallback.from).trim(),
    to: (toParam ?? fallback.to).trim(),
  };
}

/** Indentation for a hierarchical report row (account summary, balance sheet detail); capped so deep trees don't run off the printed page. */
export function indentClass(depth: number): string {
  return depth > 0 ? ` class="indent-${Math.min(depth, 4)}"` : "";
}

/**
 * GAAP-style amount for a financial-statement table cell: a negative value
 * is parenthesized (e.g. "(1,234.56)"), never shown with a bare minus sign
 * -- the standard convention real financial statements (and GnuCash's own
 * reports) use. `formatMoney` itself stays sign-agnostic (minus sign) since
 * it's also used for plain data entry/display outside a statement (the
 * register, forms, the API); this wrapper is report-table-only.
 */
export function formatReportMoney(value: Money, fraction: bigint = 100n): string {
  const negative = value.num < 0n;
  const formatted = formatMoney(negative ? negateMoney(value) : value, fraction);
  return negative ? `(${formatted})` : formatted;
}

/** Which breakdown level a report with a real account hierarchy to roll up (balance sheet, income statement, account summary) shows. Reports with no hierarchy (trial balance, cash flow, transaction report) don't offer this toggle and are always "detailed". */
export type ReportView = "summary" | "detailed";

/** `?view=summary|detailed`, defaulting to "detailed" (today's existing, only) behaviour so this toggle never changes what an existing link/bookmark shows. */
export function resolveReportView(viewParam: string | undefined): ReportView {
  return viewParam === "summary" ? "summary" : "detailed";
}

/** "Summary / Detailed" toggle links for a report with a real account hierarchy, following `periodPresetLinks`' own query-param-driven toggle pattern. */
export function viewToggleLinks(
  basePath: string,
  view: ReportView,
  extraParams: Record<string, string> = {},
): string {
  const link = (label: string, value: ReportView): string => {
    const params = new URLSearchParams(extraParams);
    params.set("view", value);
    const active = value === view;
    return `<a class="button secondary${active ? " active" : ""}" href="${basePath}?${params.toString()}">${escapeHtml(label)}</a>`;
  };
  return `${link("Summary", "summary")}${link("Detailed", "detailed")}`;
}

/**
 * A report's own date window, threaded through to the register drill-down
 * link below: `to` alone for a single-date snapshot (balance sheet, trial
 * balance, account summary -- "cumulative through this date", the same
 * semantics those reports already compute with), or both `from`/`to` for a
 * range report (income statement, cash flow, transaction report). Either
 * side absent/empty means that bound stays open in the register, exactly
 * matching how `resolveDateRange`'s own empty string already means "no
 * bound" rather than guessing a default.
 */
export interface RegisterLinkPeriod {
  readonly from?: string;
  readonly to?: string;
}

/**
 * The account-name cell for a report row: a link to the General Journal --
 * this app's register-equivalent on web today (`docs/plans/STATUS.md`'s
 * "Journal / register" row) -- filtered to this account and the report's
 * own period, the same convention real desktop GnuCash uses to let a user
 * double-click a report amount and land on that account's register (see
 * `gnucash`'s `report-register-hooks.scm` and the `balsheet-eg` report's
 * `gnc-register:acct-guid=` anchors, read for behaviour only). Falls back
 * to a plain escaped label with no link when there's no real account to
 * jump to: no guid at all, or a placeholder account, which can never
 * receive a posting (`docs/spec/INTERFACE.md` section 3) so its register
 * is always empty.
 */
export function accountRegisterLink(
  name: string,
  guid: string | undefined,
  placeholder: boolean | undefined,
  period: RegisterLinkPeriod = {},
): string {
  if (!guid || placeholder) return escapeHtml(name);
  const params = new URLSearchParams({ account: guid });
  if (period.from) params.set("from", period.from);
  if (period.to) params.set("to", period.to);
  return `<a href="/app/journal?${params.toString()}">${escapeHtml(name)}</a>`;
}

/**
 * Renders one financial-statement section's rows (e.g. a balance sheet's
 * "Assets", an income statement's "Revenue") from `accountSummary`'s
 * rolled-up tree -- the one account-rollup algorithm every hierarchical
 * report here shares, never a second tree-walk. In "detailed" view (today's
 * existing behaviour), every matching account at its own indented depth. In
 * "summary" view, collapsed to just the section's top-level accounts (depth
 * 0 -- the account(s) with no parent among the ones shown) with their full
 * rolled-up total; no child account breakdown.
 *
 * `negate` flips the stored, credit-normal sign to the natural-positive
 * display sign a liability/equity/income section shows -- the same
 * convention `balanceSheet()`/`incomeStatement()` already apply to their
 * own section totals, so each row's sign matches the total below it.
 *
 * `accountSummary()` itself carries every account in the chart regardless
 * of activity (by design -- it's also the whole-tree Account Summary
 * report); a row with a zero rolled-up total (itself and every descendant
 * inactive) is dropped here so an unused account/placeholder doesn't show
 * up as new noise on a statement that, before this hierarchy existed,
 * never listed an inactive account (income statement) or already read a
 * row's own total either way (balance sheet) -- a nonzero *total* (not
 * just an account's own balance) still shows a placeholder whose only
 * activity is in a descendant.
 *
 * `period` carries the report's own date window through to each row's
 * register drill-down link (see `accountRegisterLink`); it defaults to no
 * bound at all only for callers (tests) that don't care about the link.
 */
export function reportSectionRows(
  rows: readonly AccountSummaryRow[],
  types: ReadonlySet<string>,
  view: ReportView,
  negate = false,
  period: RegisterLinkPeriod = {},
): string {
  const matched = rows.filter(
    (row) => types.has(row.accountType) && row.total.num !== 0n,
  );
  const shown = view === "summary" ? matched.filter((row) => row.depth === 0) : matched;
  return shown
    .map((row) => {
      const amount = negate ? negateMoney(row.total) : row.total;
      const label = accountRegisterLink(row.name, row.guid, row.placeholder, period);
      return `<tr><td${indentClass(row.depth)}>${label}</td><td class="amount">${formatReportMoney(amount)}</td></tr>`;
    })
    .join("");
}

/**
 * A standalone, chrome-free HTML page for one report, printable as-is or
 * via the browser's own "Print to PDF" -- the same zero-dependency
 * approach `printCheckPage` already uses for printing a check. There is
 * no pure-JS PDF library this app can add without either a GPL/AGPL
 * license (ruled out by CLAUDE.md) or Node-native dependencies this
 * Workers runtime can't load; a real downloadable-PDF button is tracked
 * separately (see the Reports PR description).
 */
function reportPrintPage(title: string, metaLine: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 2rem; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; color: #17171d; background: #fff; }
  .no-print { margin-bottom: 1.5rem; font-family: inherit; }
  .no-print button { font: inherit; padding: .5rem 1rem; border-radius: 10px; border: 1px solid #c7c7d6; background: #f6f6fb; cursor: pointer; }
  h1 { font-size: 1.4rem; margin: 0 0 .15rem; }
  .meta { color: #5d5d6b; font-size: .9rem; margin: 0 0 1.25rem; }
  table { width: 100%; border-collapse: collapse; font-size: .92rem; }
  th, td { text-align: left; padding: .35rem .6rem; border-bottom: 1px solid #d8d8e0; vertical-align: top; }
  th.amount, td.amount { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  tr.total td { font-weight: 700; border-top: 2px solid #17171d; border-bottom: none; }
  tr.total.grand-total td { border-bottom: 3px double #17171d; }
  td.indent-1 { padding-left: 1.75rem; }
  td.indent-2 { padding-left: 3.25rem; }
  td.indent-3 { padding-left: 4.75rem; }
  td.indent-4 { padding-left: 6.25rem; }
  @media print { .no-print { display: none; } @page { margin: 1.5cm; } }
</style>
</head>
<body>
<div class="no-print"><button onclick="window.print()">Print / Save as PDF</button></div>
<h1>${escapeHtml(title)}</h1>
<p class="meta">${metaLine}</p>
${bodyHtml}
</body>
</html>`;
}

export interface BookEnv {
  ENVIRONMENT?: string;
  SETUP_TOKEN?: string;
  PROVISION_SECRET?: string;
  MASTER_KEY?: string;
  /** Same Worker secret app.ts's Checkout uses; here for Settings -> Manage
   * billing's Customer Portal session (`billingPortal`) and a lapsed
   * book's own Resubscribe Checkout Session (`resubscribeCheckout`). */
  STRIPE_SECRET_KEY?: string;
  /** Same two Price ids app.ts's signup Checkout uses, needed here so a
   * resubscribe can start a real subscription-mode Checkout Session for
   * this same book without going back through the edge. */
  STRIPE_PRICE_MONTHLY?: string;
  STRIPE_PRICE_YEARLY?: string;
  FETCH?: typeof fetch;
  R2: R2BucketLike;
  /** Regular rotating encrypted book backup bucket; only `put` is used here. */
  BOOK_BACKUPS?: WriteOnlyR2BucketLike;
  /** Canonical universal MCP URL shown in the app's Connect AI UI. */
  MCP_PUBLIC_URL?: string;
  /**
   * Isolated reviewer/demo tenant hostname allowed to complete gateway
   * password-only login for marketplace review (never a real customer host).
   */
  REVIEWER_DEMO_HOST?: string;
  /**
   * Isolated public demo tenant hostname allowed to start a one-click
   * (credential-free, TOTP-verified) web session and gateway login. Must be
   * the exact dedicated demo tenant host, never a customer host.
   */
  DEMO_HOST?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  FROM_EMAIL?: string;
}

interface SqlCursorLike {
  toArray(): Array<Record<string, unknown>>;
}

interface SqlStorageLike {
  exec(query: string, ...bindings: Array<string | number | null>): SqlCursorLike;
}

interface DurableObjectStateLike {
  readonly id: { toString(): string };
  readonly blockConcurrencyWhile?: <T>(closure: () => Promise<T>) => Promise<T>;
  readonly storage: {
    readonly sql: SqlStorageLike;
    readonly transactionSync?: <T>(closure: () => T) => T;
    setAlarm(scheduledTime: number | Date): Promise<void>;
  };
}

/**
 * Schema evolution for a column added after a table first shipped: this
 * SQLite build has no `ADD COLUMN IF NOT EXISTS`, and `CREATE TABLE IF NOT
 * EXISTS` is a no-op against a table that already exists without the new
 * column, so the only way to add it to an existing DO is `ALTER TABLE ...
 * ADD COLUMN`, which throws "duplicate column name" when run against a
 * brand-new table that already has the column from its own `CREATE TABLE`.
 * That one error is swallowed here; any other failure still surfaces. Same
 * pattern already used inline for `gcw_sessions.last_active_at`,
 * `gcw_bank_links.earliest_synced_at` and `gcw_oauth_tokens.current_book_id`
 * -- factored out here for the new columns this change adds, without
 * touching those existing call sites.
 */
function addColumnIfMissing(sql: SqlStorageLike, alterStatement: string): void {
  try {
    sql.exec(alterStatement);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("duplicate column name")) {
      throw error;
    }
  }
}

/**
 * How long the Book DO lets its decrypted-book cache (`BookXmlStore`) sit
 * idle before an alarm clears it, bounding how long decrypted data stays
 * reachable in memory instead of leaving that only to Cloudflare's own
 * incidental DO eviction (observed ~70-140s of inactivity). 150s sits just
 * above that observed window, so in the common case natural eviction (which
 * tears down the whole DO instance) already beat the alarm to it -- this
 * alarm is the explicit backstop that guarantees the bound even when the
 * instance happens to stay resident longer than that.
 */
const IDLE_CACHE_EVICTION_MS = 150_000;

type BookVariables = { tenantId: string; bookId: string };
type BookContext = Context<{ Bindings: BookEnv; Variables: BookVariables }>;
type BookApp = Hono<{ Bindings: BookEnv; Variables: BookVariables }>;

interface BookRow {
  id: string;
  name: string;
  template_id: string;
  currency: string;
  created_at: string;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  password_hash: string;
}

interface SessionRow {
  token_hash: string;
  user_id: string;
  expires_at: string;
  totp_verified: number;
  pending_totp: string | null;
  /**
   * Null only for a session row written before this column existed, which
   * `currentSession` treats as "active right now" (see its comment) rather
   * than forcing an immediate logout as a side effect of the migration.
   */
  last_active_at: string | null;
  /** Consecutive wrong TOTP codes since the last success (or the last
   * lockout) on this session; reset to 0 on a correct code. */
  totp_failed_count: number;
  /** Set once `totp_failed_count` reaches `TOTP_MAX_CONSECUTIVE_FAILURES`;
   * null, or in the past, means this session isn't currently locked out. */
  totp_locked_until: string | null;
}

interface CredentialRow {
  secret: string;
  /** The last 30-second counter a code was successfully verified at for
   * this credential, across every session -- null before first use. See
   * `totp()`'s replay check. */
  totp_last_counter: number | null;
}

interface LoginAttemptRow {
  bucket_key: string;
  failed_count: number;
  locked_until: string | null;
}

interface OauthRegisterAttemptRow {
  bucket_key: string;
  window_started_at: string;
  request_count: number;
}

interface TotpResetAttemptRow {
  user_id: string;
  window_started_at: string;
  request_count: number;
}

interface TotpResetTokenRow {
  token_hash: string;
  user_id: string;
  expires_at: string;
  used_at: string | null;
}

interface SetupTokenRow {
  token_hash: string;
  email: string;
  expires_at: string;
}

interface PasswordResetAttemptRow {
  email_key_hash: string;
  window_started_at: string;
  request_count: number;
}

interface PasswordResetTokenRow {
  token_hash: string;
  user_id: string;
  expires_at: string;
  used_at: string | null;
}

interface OauthClientRow {
  client_id: string;
  client_name: string;
  redirect_uris: string;
}

interface OauthClient {
  client_id: string;
  client_name: string;
  redirectUris: string[];
}

interface PendingAuthorizationRow {
  handle_hash: string;
  client_id: string;
  redirect_uri: string;
  scope: string;
  state: string | null;
  code_challenge: string;
  user_id: string;
  expires_at: string;
}

interface OauthCodeRow {
  code_hash: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  user_id: string;
  scope: string;
  /**
   * The browser's currently-open book (`currentBookId`'s `book` cookie
   * read) at the moment this grant was approved -- see
   * `oauthAuthorizeDecision`. Null only for a code row written before this
   * column existed, or for a code-exchange error page hit with no browser
   * session at all.
   */
  book_id: string | null;
  expires_at: string;
}

interface OauthTokenRow {
  access_token_hash: string;
  refresh_token_hash: string;
  client_id: string;
  user_id: string;
  scope: string;
  current_book_id: string | null;
  access_expires_at: string;
  refresh_expires_at: string;
  /**
   * When this connection was first approved, carried forward unchanged
   * across every later refresh rotation -- unlike `created_at`, which is
   * rewritten on every rotation. `issueOauthTokens` anchors the refresh
   * token's absolute lifetime ceiling to this, never to `created_at`. Null
   * only for a row written before this column existed; backfilled from
   * `created_at` in `migrate()`.
   */
  first_granted_at: string;
  /** Null until this access token is first presented to `/mcp`. */
  last_used_at: string | null;
}

/** One row per approved MCP connection, for the "MCP connections" settings page. */
interface McpConnectionRow {
  client_id: string;
  client_name: string;
  user_id: string;
  first_granted_at: string;
  last_used_at: string | null;
}

/**
 * A minimal JSON-RPC 2.0 request/notification shape -- just enough of the
 * MCP wire format to drive `initialize`/`tools/list`/`tools/call`. Not a
 * general JSON-RPC parser.
 */
interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: Record<string, unknown>;
}

/** A `tools/call` request named a tool `tools/list` never advertised. */
class UnknownMcpToolError extends Error {}

/**
 * What `tools/call`'s catch-all shows an MCP client for a thrown error.
 * `GncXmlError` is this codebase's own typed, intentional validation
 * error -- every argument check and domain-rule check `callMcpTool`
 * itself and the pure tool functions it calls throw is one of these
 * (`missing required argument "name"`, `unknown book_id "..."`, and so
 * on), so its `.message` is always safe and useful to show verbatim.
 * Anything else reaching this catch -- a crypto decrypt failure from a
 * corrupted or wrong-tenant R2 object, a raw SQLite error, a bug -- is
 * exactly the kind of internal detail `handleUnhandledError` already
 * keeps server-side-only for every other route in this file; `tools/call`
 * had its own separate catch block and had grown its own separate way to
 * leak that, which this closes by routing every other error through the
 * same generic message instead of its own `.message`.
 */
export function mcpToolErrorMessage(error: unknown): string {
  if (error instanceof GncXmlError) return error.message;
  return "Internal error processing this tool call.";
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

function requiredStringArg(args: Record<string, unknown>, key: string): string {
  const value = stringArg(args, key);
  if (value === undefined) throw new GncXmlError(`missing required argument "${key}"`);
  return value;
}

function numberArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" ? value : undefined;
}

function requiredNumberArg(args: Record<string, unknown>, key: string): number {
  const value = numberArg(args, key);
  if (value === undefined) throw new GncXmlError(`missing required argument "${key}"`);
  return value;
}

function booleanArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  return typeof value === "boolean" ? value : undefined;
}

/** `amount: string | null` (`set_budget_amount`): present and either a string or an explicit `null`. */
function nullableStringArg(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  if (value === null) return null;
  if (typeof value === "string") return value;
  throw new GncXmlError(`missing required argument "${key}"`);
}

/** A tool's `splits` array argument: each entry needs at least a string `account_id` and `amount`. */
function splitArgs(
  args: Record<string, unknown>,
  key: string,
): Array<{
  account_id: string;
  amount: string;
  memo?: string;
  quantity?: string;
  formula?: string;
  action?: string;
}> {
  const value = args[key];
  if (!Array.isArray(value))
    throw new GncXmlError(`missing required argument "${key}"`);
  return value.map((item, index) => {
    if (typeof item !== "object" || item === null) {
      throw new GncXmlError(`${key}[${index}] must be an object`);
    }
    const record = item as Record<string, unknown>;
    const accountId = record.account_id;
    const amount = record.amount;
    if (typeof accountId !== "string" || typeof amount !== "string") {
      throw new GncXmlError(
        `${key}[${index}] must have a string account_id and amount`,
      );
    }
    const memo = record.memo;
    const quantity = record.quantity;
    const formula = record.formula;
    const action = record.action;
    return {
      account_id: accountId,
      amount,
      ...(typeof memo === "string" ? { memo } : {}),
      ...(typeof quantity === "string" ? { quantity } : {}),
      ...(typeof formula === "string" ? { formula } : {}),
      ...(typeof action === "string" ? { action } : {}),
    };
  });
}

function taxTableEntriesArg(
  args: Record<string, unknown>,
): Array<{ account_id: string; type?: "PERCENT" | "VALUE"; amount: string }> {
  const value = args.entries;
  if (!Array.isArray(value)) {
    throw new GncXmlError('missing required argument "entries"');
  }
  return value.map((item, index) => {
    if (typeof item !== "object" || item === null) {
      throw new GncXmlError(`entries[${index}] must be an object`);
    }
    const record = item as Record<string, unknown>;
    const accountId = record.account_id;
    const amount = record.amount;
    if (typeof accountId !== "string" || typeof amount !== "string") {
      throw new GncXmlError(
        `entries[${index}] must have a string account_id and amount`,
      );
    }
    const typeRaw = record.type;
    if (typeRaw !== undefined && typeRaw !== "PERCENT" && typeRaw !== "VALUE") {
      throw new GncXmlError(`entries[${index}].type must be PERCENT or VALUE`);
    }
    return {
      account_id: accountId,
      ...(typeRaw !== undefined ? { type: typeRaw as "PERCENT" | "VALUE" } : {}),
      amount,
    };
  });
}

interface AccountRow {
  guid: string;
  name: string;
  account_type: string;
  parent_guid: string | null;
  code: string;
  description: string;
  hidden: boolean;
  placeholder: boolean;
  /** The account's own commodity (`space`/`id`) for multi-currency reporting. */
  commodity: { space: string; id: string } | null;
  /** The real `tax-US/code` slot -- see `@saldima/gnucash`'s `tax-lines.ts`. `null` when unset. */
  taxLineCode: string | null;
}

interface AccountNode extends AccountRow {
  children: AccountNode[];
}

function toAccountRow(account: XmlAccount): AccountRow {
  return {
    guid: account.guid,
    name: account.name,
    account_type: account.type,
    parent_guid: account.parentGuid,
    code: account.code,
    description: account.description,
    hidden: account.hidden,
    placeholder: account.placeholder,
    commodity: account.commodity,
    taxLineCode: account.taxUsCode,
  };
}

const SESSION_SECONDS = 30 * 24 * 60 * 60;
/**
 * A session is also treated as expired once this long has passed since its
 * last authenticated request, independent of (and shorter than) the
 * absolute `SESSION_SECONDS` lifetime above -- the "leave the tab open and
 * walk away" timeout, not the "this link is only good for 30 days" one.
 */
const INACTIVITY_SECONDS = 60 * 60;
/**
 * `last_active_at` is only rewritten when at least this long has passed
 * since the value we already have, so a user clicking around quickly
 * doesn't turn every single request into a SQLite write.
 */
const LAST_ACTIVE_TOUCH_THROTTLE_SECONDS = 60;
/**
 * Import size caps (`MAX_BOOK_IMPORT_BYTES`, `MAX_BOOK_XML_BYTES`,
 * `MAX_STATEMENT_IMPORT_BYTES`, `MAX_IMPORTED_TRANSACTIONS`) live in
 * `packages/gnucash/src/memory-budget.ts`, derived from measured memory use
 * against the Durable Object's 128 MB limit. Shown to people in MB.
 */
function megabytes(bytes: number): string {
  return `${bytes / (1024 * 1024)} MB`;
}

/** The refusal for a statement or IIF upload with more rows than one import may add. */
function tooManyTransactions(count: number, source: string): string {
  return `That file has ${count.toLocaleString("en-US")} transactions; Saldima can import at most ${MAX_IMPORTED_TRANSACTIONS.toLocaleString("en-US")} at once. Export a shorter date range from ${source} and import it in parts.`;
}
/**
 * Why there is a size limit at all, said plainly: the limit is Saldima's
 * for now (see `memory-budget.ts`), not something wrong with the book.
 */
const BOOK_TOO_LARGE_DETAIL = `Saldima can import books of up to ${megabytes(MAX_BOOK_XML_BYTES)} of GnuCash XML (gzip-compressed uploads up to ${megabytes(MAX_BOOK_IMPORT_BYTES)}); larger books are refused without changing your current book.`;
const BOOK_XML_TOO_LARGE = `That book is too large to import: its GnuCash XML is over ${megabytes(MAX_BOOK_XML_BYTES)} once decompressed (a compressed file can be much smaller than the book inside it). ${BOOK_TOO_LARGE_DETAIL}`;
const SQLITE_XML_TOO_LARGE = `That SQLite book is too large to import: its GnuCash XML would be over ${megabytes(MAX_SQLITE_XML_BYTES)} once converted (SQLite book uploads are limited to ${megabytes(MAX_SQLITE_IMPORT_BYTES)} for now). Larger books can be exported from GnuCash as gzip XML instead. ${BOOK_TOO_LARGE_DETAIL}`;
/**
 * Desktop GnuCash's own "Save As..." dialog has a "Data Format" list with
 * `xml` and `sqlite3` entries (see the GnuCash guide's "Saving Files"
 * section); switching it to `xml` writes a new copy of the same book in
 * XML. SQLite books are read in the Worker itself (`readSqliteBookDocument`),
 * but one this import refuses -- a schema outside the tested GnuCash
 * releases, or data GnuCash's own XML could not hold -- can still come in
 * that way, so the refusal says how.
 */
const SQLITE_IMPORT_FALLBACK =
  "In desktop GnuCash, open the file, use File → Save As…, choose xml from the Data Format list, then upload the resulting file here.";
const IMPORT_TARGET_TYPES = new Set<string>(
  ACCOUNT_TYPES.filter(
    (type) => isAssetAccountType(type) || isLiabilityAccountType(type),
  ),
);
const ASSET_REPORT_TYPES = new Set<string>(ACCOUNT_TYPES.filter(isAssetAccountType));
const LIABILITY_REPORT_TYPES = new Set<string>(
  ACCOUNT_TYPES.filter(isLiabilityAccountType),
);
/**
 * SimpleFIN linking is bank accounts only this round (owner's explicit
 * decision) -- no credit-card linking, unlike the broader file-based
 * importer above.
 */
const SIMPLEFIN_TARGET_TYPES = new Set(["BANK"]);

/**
 * `start-date` lookback for a bank link's first-ever sync. SimpleFIN's own
 * protocol spec (simplefin.org/protocol.html) never defines what a real
 * bridge does when `start-date` is omitted entirely -- confirmed (both by
 * reading real SimpleFIN client implementations and by this app's own fake
 * testkit, written to match) that real bridges return no transaction
 * history at all without it, even for an account with real history. 90 days
 * had matched what other real SimpleFIN clients (Actual Budget, Firefly III)
 * request on a first sync, but a real owner wanted their full year's
 * history pulled in on first link, so this now requests 365 days instead.
 *
 * This is a request, not a promise: SimpleFIN itself and real bank bridges
 * do not guarantee returning a full year of history just because a wider
 * `start-date` was sent -- some bridges only retain or sync a shorter real
 * history regardless of what's requested. What we send here is an upper
 * bound on how far back we ask, never a guarantee of what comes back.
 */
const SIMPLEFIN_FIRST_SYNC_LOOKBACK_SECONDS = 365 * 24 * 60 * 60;

/**
 * Overlap requested on every sync after the first, so a transaction that
 * posts with a lag (bank-side settlement delay) relative to when it was
 * last synced is never permanently missed.
 */
const SIMPLEFIN_SYNC_OVERLAP_SECONDS = 24 * 60 * 60;

/**
 * Real external constraint confirmed by a real owner incident right after
 * PR #156 shipped the adjustable "Resync history" lookback: a real, live
 * SimpleFIN-linked account's own bank bridge rejected (by silently
 * narrowing, with an honest `errlist` entry -- see PR #163) a single
 * request wider than 90 days: "Requested date range exceeds limit of 90
 * days and was capped." There is no protocol-level pagination to request
 * around this with (simplefin.org/protocol.html defines no date-range
 * limit and no pagination at all), so a wide lookback must be split into
 * multiple sequential requests, each within a safe width, rather than
 * trusting one bridge to honour an arbitrarily wide single request.
 *
 * 90 is not a safety-margin guess: it is the *exact* cap this real bridge
 * reported, so a chunk at exactly this width should never even trigger
 * that bridge's own capping in the first place. A different institution's
 * bridge may still cap tighter -- `stageBankLinkSync` watches every
 * chunk's own response for a fresh capped-range signal (see
 * `guessDateRangeCapDays`) and narrows every chunk *after* that one
 * accordingly, rather than assuming 90 is safe forever.
 *
 * This chunking engine still backs the plain "Sync now" and bulk "Sync all
 * linked bank accounts" actions (a brand-new link's first sync defaults to
 * a 365-day lookback -- see `SIMPLEFIN_FIRST_SYNC_LOOKBACK_SECONDS` -- wide
 * enough to hit this exact cap on its very first click), but it is no
 * longer used for owner-directed history backfills: PR #167's "Pull back
 * further" day-count input and its own narrow-and-continue loop have been
 * replaced entirely by the dedicated Backfill page below
 * (`backfillNewPage`/`backfillStep`), after a real owner incident where a
 * backfill attempt against this exact engine returned only 52 records and a
 * bare ">45 day date range" warning with no further explanation -- the
 * narrow-and-continue loop evidently never actually kept going past that
 * tighter-than-expected real-world cap. The Backfill page sidesteps needing
 * to guess or detect a bridge's exact cap at all: a calendar month (28-31
 * days) already sits safely under every real cap seen so far (90, then 45),
 * so it walks forward one real month at a time instead of one wide,
 * narrowing chunk at a time. See `splitIntoCalendarMonths` and
 * `fetchBackfillMonthRows`.
 */
const SIMPLEFIN_BACKFILL_CHUNK_DAYS = 90;

/**
 * Floor on how narrow a single backfill request is ever allowed to shrink
 * to, even after a bridge keeps reporting a tighter and tighter cap.
 * Below this, narrowing further mostly just multiplies the number of
 * requests for little benefit -- a bridge still capping this tight is a
 * hard limit worth living with (and, via `warning`, reporting honestly),
 * not chasing down to zero. Also the floor `fetchBackfillMonthRows` uses
 * when even one calendar month's own request needs to narrow further.
 */
const SIMPLEFIN_BACKFILL_MIN_CHUNK_DAYS = 7;

/**
 * How many sequential chunk requests one single sync/sync-all click will
 * issue before stopping and reporting partial progress, so a wide
 * first-sync lookback against a bridge that keeps capping down toward the
 * floor above can never turn one click into 100+ sequential subrequests in
 * a single Worker invocation. Whatever was already fetched and staged stays
 * staged (see `earliestSyncedAt` on `BankLink`), and the owner's own
 * Backfill page (not a second click of the same button -- that input no
 * longer exists) can always continue reaching further back afterward.
 */
const SIMPLEFIN_BACKFILL_MAX_CHUNKS_PER_CALL = 20;

/** Shown on a sync result page when a wide first sync stops before fully
 * reaching its target, whatever the reason -- a chunk's own network error,
 * SimpleFIN no longer listing the account partway through, or simply
 * running out of this call's own chunk budget above. Points at the
 * dedicated Backfill page, the only remaining way to keep pulling further
 * back once this has happened. */
const SIMPLEFIN_BACKFILL_CONTINUE_HINT =
  'Use "Backfill" on the linked bank accounts page to pull further back.';

/**
 * Bounds on the owner-chosen date range for the Backfill page below. 1095
 * days (3 years) end to end is a sane ceiling so the range can't be pointed
 * at an absurd span in one job; same honest caveat as everywhere else in
 * this file applies -- this is the upper bound we request, never a
 * guarantee of what a real bridge actually returns.
 */
const BACKFILL_MIN_RANGE_DAYS = 1;
const BACKFILL_MAX_RANGE_DAYS = 1095;

/**
 * Bound on how many sub-requests `fetchBackfillMonthRows` will issue for a
 * single calendar month, should an unusually strict bridge cap even one
 * month's own request (at most 31 days) tighter than
 * `SIMPLEFIN_BACKFILL_MIN_CHUNK_DAYS`. Reuses the same cap-detection and
 * narrowing technique `stageBankLinkSync`'s wider loop uses (see
 * `guessDateRangeCapDays`), just bounded much tighter -- a single month
 * should essentially never need more than one or two sub-requests in
 * practice, so this is a safety ceiling, not an expected case.
 */
const BACKFILL_MONTH_MAX_SUBCHUNKS = 5;

/**
 * Result of `Book.stageBankLinkSync`: fetched SimpleFIN, mapped its rows and
 * staged them into `gcw_import_batches`, or didn't. Deliberately carries no
 * `Response` -- it's shared by the single-link "Sync now" route (which
 * redirects straight to the new batch's mapping screen) and the "sync all
 * linked bank accounts" bulk action (which stages every link in a loop and
 * then renders one summary page), so the actual SimpleFIN-talking and
 * staging logic exists exactly once regardless of which route triggered it.
 */
type BankLinkSyncOutcome =
  | {
      readonly ok: true;
      readonly batchId: string;
      readonly rowCount: number;
      /**
       * Set only when SimpleFIN's own real `errlist` (simplefin.org/
       * protocol.html) reported something relevant to this link's account
       * or connection on this fetch -- most importantly `act.missingdata`
       * ("Incomplete transaction listing. Try again later."), the real
       * bridge's own documented signal that it returned less history than
       * asked for. Surfaced honestly instead of silently showing a shorter
       * history with no explanation; see `stageBankLinkSync`.
       */
      readonly warning?: string;
    }
  | { readonly ok: false; readonly message: string };

/**
 * MCP connector OAuth 2.1 (RFC 6749/7636/7591/8414/9728), hand-rolled per
 * owner decision rather than a third-party OAuth/MCP package -- this repo's
 * crypto is already hand-rolled (see auth.ts), and `agents`/`@cloudflare/
 * workers-oauth-provider` either don't fit this Hono-in-a-Durable-Object
 * shape cleanly or (confirmed empirically via `pnpm check:licenses`) pull in
 * non-allowlisted transitive licenses (MPL-2.0 `lightningcss`, CC-BY-4.0
 * `caniuse-lite`) through `agents`' required `@rolldown/plugin-babel`
 * dependency. These tables and routes live entirely inside this tenant's
 * own Book DO SQLite, so tokens/codes/clients for one tenant are physically
 * unreachable from another tenant's Book DO instance -- there is no shared
 * KV or cross-tenant storage to isolate.
 */
const OAUTH_PENDING_AUTHORIZATION_SECONDS = 10 * 60;
const OAUTH_CODE_SECONDS = 60;
const OAUTH_ACCESS_TOKEN_SECONDS = 60 * 60;
const OAUTH_REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;
/**
 * TOTP brute-force lockout (per session -- see `recordTotpFailure`/
 * `totp()`). An audit measured 300 wrong guesses taking 3.8s locally with
 * no slowdown at all, making full compromise practical in under an hour
 * for anyone who already has the account password. After this many
 * *consecutive* wrong codes on one session, further attempts on that
 * session are rejected for `TOTP_LOCKOUT_SECONDS` regardless of whether
 * the next code offered would otherwise be correct. The threshold
 * mirrors the shape of the existing TOTP-reset request limit
 * (`RESET_MAX_REQUESTS_PER_WINDOW`/`RESET_WINDOW_SECONDS` in
 * totp-reset.ts, 3 requests/hour) for consistency; both are reasonable,
 * industry-standard defaults chosen here, not dictated by the issue --
 * adjust if the owner wants a different shape.
 */
const TOTP_MAX_CONSECUTIVE_FAILURES = 5;
/** How long a lockout triggered by the above lasts. */
const TOTP_LOCKOUT_SECONDS = 15 * 60;
/**
 * The fix for a real audit finding: before this, every refresh rotation
 * reset `refresh_expires_at` to `now + OAUTH_REFRESH_TOKEN_SECONDS` with
 * nothing anchored to the original grant, so a connector that happened to
 * refresh at least once every 30 days never expired on its own, no matter
 * how long ago the owner actually approved it. `issueOauthTokens` now
 * computes `refresh_expires_at` as `min(now + OAUTH_REFRESH_TOKEN_SECONDS,
 * first_granted_at + OAUTH_REFRESH_ABSOLUTE_CEILING_SECONDS)`: the sliding
 * 30-day window still renews on every use, but it can never slide past 180
 * days from the original approval. Once that ceiling is reached, the
 * stored `refresh_expires_at` is itself in the past, so the existing
 * `refresh_expires_at <= nowIso()` check in `oauthTokenFromRefresh` already
 * rejects the next refresh attempt with `invalid_grant` -- the connector's
 * only way back in is a fresh `/oauth/authorize` approval, which is exactly
 * the point: real, periodic owner re-approval instead of silent forever-
 * access. Chosen over an unconditional "always stop refreshing after N
 * days of total validity, even mid-active-use" cutoff, which would force a
 * re-approval mid-session for a connector in daily use; a connection the
 * owner is actually using keeps sliding (bounded), one that's never used
 * again or stops refreshing simply lapses within 180 days either way.
 */
const OAUTH_REFRESH_ABSOLUTE_CEILING_SECONDS = 180 * 24 * 60 * 60;
/**
 * Login brute-force lockout (see `login()`), checked and updated against
 * both an `ip:<address>` and an `email:<address>` bucket -- either one
 * locking out blocks the attempt. An audit found three separate gaps here:
 * unlimited password attempts, a timing side-channel (an unknown email
 * returned immediately while a known one ran a full PBKDF2 first, letting
 * a caller learn whether an email has an account from response time
 * alone -- see `dummyPasswordHash` in auth.ts), and a cheap CPU-cost DoS
 * (each attempt against a real email costs a real PBKDF2 round in the
 * tenant's single-threaded DO). The lockout closes the first directly and
 * the third as a side effect (once locked, further attempts short-circuit
 * before running any PBKDF2 at all); the dummy hash closes the second.
 * Same consecutive-failure/cooldown shape as `TOTP_MAX_CONSECUTIVE_
 * FAILURES`/`TOTP_LOCKOUT_SECONDS` above, for consistency -- a reasonable,
 * industry-standard default, not dictated by the issue.
 *
 * Known, accepted trade-off: locking a bucket by *email* means an
 * attacker who only wants to deny a specific known owner access can do so
 * by deliberately failing their login a few times -- the standard
 * trade-off of any account-lockout defense, not something this specific
 * threshold introduces. The *IP* bucket bounds the cost of that to one
 * account per attacking IP, and a real owner locked out this way can
 * still use "lost access"-style recovery flows unaffected by this table.
 */
const LOGIN_MAX_CONSECUTIVE_FAILURES = 5;
/** How long a lockout triggered by the above lasts. */
const LOGIN_LOCKOUT_SECONDS = 15 * 60;
/**
 * DCR (`POST /oauth/register`) abuse-resistant caps. An audit found this
 * route fully unauthenticated (by design -- see below) with no caps at
 * all: no limit on the number or length of `redirect_uris`, no per-caller
 * rate limit, and no cleanup of clients that register and never finish a
 * real authorization. DCR itself deliberately stays unauthenticated --
 * requiring login here would break the standard MCP connector flow
 * (Claude/ChatGPT self-register before the human ever signs in) -- so
 * these are abuse-resistant *caps*, not an auth requirement; the actual
 * access-granting step (`/oauth/authorize`) already requires a real
 * TOTP-verified session.
 */
const OAUTH_REGISTER_MAX_REDIRECT_URIS = 10;
/** 2KB per URI -- generous for any real redirect URI, cheap to enforce. */
const OAUTH_REGISTER_MAX_REDIRECT_URI_LENGTH = 2048;
/**
 * Per-IP rolling window, same shape as the existing TOTP-reset request
 * limiter (`RESET_MAX_REQUESTS_PER_WINDOW`/`RESET_WINDOW_SECONDS` in
 * totp-reset.ts). Chosen generously: a real self-registering MCP client
 * (Claude, ChatGPT, or any other connector) registers once per
 * install/reconnect, rarely more than a handful of times an hour even
 * across several people behind the same office IP -- this bounds sustained
 * abuse without breaking that legitimate flow.
 */
const OAUTH_REGISTER_MAX_REQUESTS_PER_WINDOW = 20;
const OAUTH_REGISTER_WINDOW_SECONDS = 60 * 60;
/**
 * A DCR-registered client that never completes a real `/oauth/authorize`
 * approval within this long is deleted on the next registration
 * (`cleanupUnauthorizedOauthClients`) -- bounds total storage under
 * sustained registration abuse without a separate scheduled job. Chosen
 * at the upper end of a reasonable 24-48h window: long enough that a
 * legitimate connector mid-setup (e.g. a human who registered, got
 * distracted, and comes back the next day to actually approve it) is
 * never affected, short enough to actually bound abuse.
 */
const OAUTH_CLIENT_UNAUTHORIZED_EXPIRY_SECONDS = 48 * 60 * 60;
// This server is dual-era: it answers the classic initialize-handshake MCP
// surface (legacy: 2024-11-05 through 2025-11-25) and also serves modern
// 2026-07-28 stateless requests (server/discover + per-request `_meta`
// version/capabilities), which ChatGPT's connector probes first and does
// not fall back from. Legacy `initialize` must keep answering with a legacy
// supported version (never 2026-07-28), because handshake clients reject a
// protocolVersion they do not recognize as legacy-compatible.
const MCP_PROTOCOL_VERSION = "2025-11-25";
const MCP_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);
const MCP_MODERN_PROTOCOL_VERSION = "2026-07-28";
const MCP_SERVER_INFO = { name: "Saldima", version: "1.0.0" } as const;
const MCP_SERVER_META = {
  "io.modelcontextprotocol/serverInfo": MCP_SERVER_INFO,
} as const;
const MCP_SERVER_INSTRUCTIONS =
  "Saldima is a GnuCash-compatible accounting book. Read-only tools are safe to call freely; write tools support dry_run where available, and destructive or irreversible changes should be confirmed with the user first.";

function modernMcpRequest(c: BookContext, request: JsonRpcRequest): boolean {
  if (request.method === "server/discover") return true;
  const paramsMeta = request.params?._meta;
  if (typeof paramsMeta === "object" && paramsMeta !== null) {
    const version = (paramsMeta as Record<string, unknown>)[
      "io.modelcontextprotocol/protocolVersion"
    ];
    if (typeof version === "string" && version.startsWith("2026-")) return true;
  }
  const headerVersion = c.req.header("mcp-protocol-version");
  return typeof headerVersion === "string" && headerVersion.startsWith("2026-");
}

function modernMcpResult(result: Record<string, unknown>): Record<string, unknown> {
  return { resultType: "complete", ...result, _meta: MCP_SERVER_META };
}

/** Only a same-host `/oauth/authorize?...` target may ride the `continue` param. */
export function oauthContinueTarget(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.startsWith("/oauth/authorize?") && !raw.includes("\n") ? raw : "";
}

export { isAllowedOauthRedirectUri };

export function oauthErrorRedirect(
  redirectUri: string,
  error: string,
  state: string | null,
  description?: string,
): string | null {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return null;
  }
  url.searchParams.set("error", error);
  if (description) url.searchParams.set("error_description", description);
  if (state) url.searchParams.set("state", state);
  return url.toString();
}

function oauthConsentBody(
  clientName: string,
  scope: string,
  redirectUri: string,
  handle: string,
): string {
  let redirectHost = redirectUri;
  try {
    redirectHost = new URL(redirectUri).host;
  } catch {
    // redirectUri was already checked against the registered client's list.
  }
  return `<h1>Approve MCP access</h1>
<p><strong>${escapeHtml(clientName)}</strong> wants to connect to your Saldima book over MCP.</p>
<p class="muted">Requested access: ${escapeHtml(scope)}. Approving redirects to <code>${escapeHtml(redirectHost)}</code>.</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<div class="actions">
<button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button>
</div>
</form>`;
}

/** Stripe's subscription status as an owner would say it. */
function billingStatusLabel(status: string): string {
  switch (status) {
    case "canceled":
      return "cancelled";
    case "incomplete_expired":
      return "expired";
    default:
      return status.replaceAll("_", " ");
  }
}

/**
 * `narrow` (default true) picks the page's own width explicitly, rather
 * than the CSS guessing it from whether the body happens to contain a
 * bare `<form>`: that heuristic (`main:has(> form)`, since removed from
 * design.ts) used to also match any `appPage()` route whose body put a
 * form directly under the heading instead of inside a `.card` -- Settings,
 * Add account, every dedicated report page, Audit, the Journal page and
 * more -- squeezing the *entire app shell*, nav included, down to the
 * 28rem width meant only for a standalone login/signup-style card. The nav
 * itself stayed in its desktop (horizontal, unwrapped) form the whole
 * time, because its own breakpoint is keyed to the viewport, not to
 * `<main>`'s now-tiny rendered width -- so the nav rendered as a full
 * desktop row forced into a 28rem box: exactly the "scrunched, narrow"
 * look reported on real desktop windows. The 9 pre-auth call sites below
 * (login, setup, TOTP enrol/reset, OAuth authorize) are real single-form
 * cards and keep `narrow: true` unchanged; `appPage()` is the one caller
 * that passes `narrow: false` for the full-width app shell.
 */
function page(
  title: string,
  body: string,
  options: { narrow?: boolean; htmx?: boolean } = {},
): string {
  const narrow = options.narrow ?? true;
  // `htmx` (default false): loads the self-hosted htmx bundle (see
  // `pnpm build:client`/`scripts/build-client.mjs`, served by Workers
  // Assets, never a CDN -- this app loads no third-party scripts at all)
  // only on the one page that currently needs it, the Backfill progress
  // page (`backfillProgressPage`/`backfillStep`). This is the stack's own
  // declared tool for exactly this shape of work (CLAUDE.md: "Hono + JSX +
  // htmx") -- a response fragment chains the next month's request via
  // `hx-trigger="load"` and updates the progress bar/status text with an
  // out-of-band swap, so a multi-month backfill drives itself one real
  // htmx request per month without a second hand-rolled client-JS bundle
  // (the only other one is the zero-knowledge vault's, for an unrelated,
  // genuinely JS-requiring reason -- see TECHNICAL-DESIGN.md §8).
  const htmxScript = options.htmx ? '<script src="/htmx.min.js" defer></script>' : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)} — Saldima</title>
<style>${designCss}</style>
${htmxScript}
</head>
<body><main${narrow ? ' class="narrow"' : ""}>${body}</main></body>
</html>`;
}

function formValue(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The real client address Cloudflare's own edge sets on every request
 * reaching a Worker -- never attacker-controlled the way `X-Forwarded-For`
 * would be on its own, since Cloudflare overwrites this header rather than
 * trusting whatever the inbound connection sent. Falls back to a shared
 * `"unknown"` bucket outside that environment (local dev, and this file's
 * own tests), which simply means every such request shares one IP-keyed
 * login-lockout bucket -- harmless locally, since nothing internet-facing
 * ever reaches this fallback in production.
 */
function clientIp(c: BookContext): string {
  return c.req.header("CF-Connecting-IP") ?? "unknown";
}

/**
 * Pure epoch-seconds -> ISO-8601 instant conversion, for persisting a
 * SimpleFIN `start-date`/`end-date` chunk boundary (already plain Unix
 * seconds -- see `stageBankLinkSync`'s chunked backfill) as the same
 * ISO-instant shape every other timestamp column in this file uses (e.g.
 * `nowIso()`). Deliberately never uses `new Date` (the AST gate only
 * allows that construct in `time/system-clock.ts`): reuses the same pure
 * civil-calendar arithmetic (`addDays`) that `mapSimplefinTransactionsToImportRows`
 * in `@saldima/importers` already uses for the identical conversion.
 */
function isoInstantFromEpochSeconds(seconds: number): string {
  const wholeSeconds = Math.floor(seconds);
  const days = Math.floor(wholeSeconds / 86400);
  const secondsOfDay = wholeSeconds - days * 86400;
  const hours = Math.floor(secondsOfDay / 3600);
  const minutes = Math.floor((secondsOfDay % 3600) / 60);
  const secs = secondsOfDay % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${addDays("1970-01-01", days)}T${pad(hours)}:${pad(minutes)}:${pad(secs)}.000Z`;
}

/**
 * The inverse conversion the Backfill page needs: a plain `YYYY-MM-DD`
 * calendar date (a `MonthSegment`'s own `startDate`/`endDate`, see
 * `splitIntoCalendarMonths` in `@saldima/importers`) to the epoch-seconds
 * boundary SimpleFIN's `start-date`/`end-date` expect, treating the date as
 * midnight UTC. Pure -- never `new Date` directly (gated to
 * `time/system-clock.ts`) -- by routing through `epochMsOf` on an explicit
 * UTC instant string instead, same convention as `isoInstantFromEpochSeconds`
 * above.
 */
function dateToEpochSecondsUtc(date: string): number {
  return Math.floor(epochMsOf(`${date}T00:00:00.000Z`) / 1000);
}

/** The tag `fetchBackfillMonthRows` logs alongside the JSON payload
 * `buildZeroResultBackfillDiagnostics` returns, matching the
 * `simplefin_sync_accounts_list_failed`-style naming already used for the
 * other `console.error` diagnostics in this file. */
export const ZERO_RESULT_BACKFILL_DIAGNOSTIC_TAG =
  "simplefin_backfill_month_zero_result";

/**
 * Real diagnostic visibility for exactly the shape a real owner incident
 * exposed had none at all: a backfill month that comes back a plain,
 * technically-"successful" zero transactions with no `errlist` entry to
 * explain it. `fetchBackfillMonthRows` logs this via `console.error` --
 * visible to the owner through `wrangler tail`, the same surface
 * `simplefin_sync_accounts_list_failed`/`simplefin_sync_transactions_map_failed`
 * already use -- rather than only asserting a conclusion, so a future
 * investigation into "why is there nothing before month X" starts from the
 * real raw response SimpleFIN actually sent for that exact window instead
 * of nothing.
 *
 * Kept as a pure function (never calling `console.error` itself) so its
 * exact payload shape is unit-testable in Node without a Durable Object --
 * a workerd Durable Object's own `console` binding is a separate object
 * from a runtime test file's, so `vi.spyOn(console, "error")` cannot
 * reliably observe a call made from inside one; see
 * `book-backfill-diagnostics.test.ts`.
 *
 * Dug into the real protocol (simplefin.org/protocol.html v2.0.0) for
 * every field it defines that this app doesn't otherwise read or store
 * anywhere, on the chance one of them carries a real signal for this exact
 * question: `balance-date` (when the reported balance became current),
 * `available-balance`, `extra` (server-optional; its only documented key is
 * `account-open-date`), and the top-level `connections` array (see
 * `SimplefinProtocolConnection` in `@saldima/importers`). None of those is
 * documented as a "connection established" timestamp -- confirmed directly
 * against the spec's own wording -- but all are logged anyway since this
 * app previously read none of them at all. Never includes the Access URL
 * or any credential: only the already-credential-free fields above, the
 * window this call requested, and the link's own non-secret ids.
 *
 * Never includes money either (TECHNICAL-DESIGN.md §18.2, "Never log: ...
 * account balances"): `wrangler.jsonc` sets `observability.enabled`, so
 * this line is persisted to Workers Logs, not just streamed to `wrangler
 * tail`. `balance`/`available-balance` are logged only as whether the
 * bridge sent them ("present"/"absent"), and `extra` -- a server-defined
 * bag that may hold amounts under keys this app has never seen -- only as
 * its key names plus the one documented date, `account-open-date`.
 */
export function buildZeroResultBackfillDiagnostics(
  link: Pick<BankLink, "id" | "simplefinAccountId">,
  windowStartSeconds: number,
  windowEndSeconds: number,
  account: SimplefinAccount,
  fetched: Pick<SimplefinAccountsResult, "errlist" | "connections">,
): Record<string, unknown> {
  const raw = account as unknown as Record<string, unknown>;
  const presence = (value: unknown) => (value === undefined ? "absent" : "present");
  const extra = raw.extra;
  const extraObject =
    typeof extra === "object" && extra !== null && !Array.isArray(extra)
      ? (extra as Record<string, unknown>)
      : null;
  return {
    linkId: link.id,
    simplefinAccountId: link.simplefinAccountId,
    windowStart: isoInstantFromEpochSeconds(windowStartSeconds),
    windowEnd: isoInstantFromEpochSeconds(windowEndSeconds),
    transactionsField: Array.isArray(account.transactions)
      ? `array of ${account.transactions.length}`
      : account.transactions === undefined
        ? "absent"
        : typeof account.transactions,
    balance: presence(raw.balance),
    balanceDate: raw["balance-date"],
    availableBalance: presence(raw["available-balance"]),
    extraKeys: extraObject
      ? Object.keys(extraObject).sort()
      : extra === undefined
        ? "absent"
        : typeof extra,
    accountOpenDate: extraObject?.["account-open-date"],
    errlist: fetched.errlist,
    connections: fetched.connections,
  };
}

/**
 * Pages that can send the user to `/app/accounts/new` with a `return_to` so
 * account creation can hand them straight back (e.g. the "Add receipt"
 * form's inline "New expense account" link). A strict allowlist, rather
 * than trusting whatever `return_to` a request supplies, rules out an open
 * redirect through this param.
 */
const ACCOUNT_RETURN_TARGETS = new Set(["/app/receipts/new"]);

function allowedAccountReturnTo(value: string | undefined): string {
  return value && ACCOUNT_RETURN_TARGETS.has(value) ? value : "";
}

/**
 * The shape of Cloudflare's `request.cf` property this file cares about.
 * This workspace's `tsconfig` types the DOM `Request`, with no `cf` at all
 * (only test files that opt into `@cloudflare/workers-types` see it), so a
 * duck-typed cast -- the same approach `DurableObjectStateLike` and
 * `SqlStorageLike` already use for other Workers-only bindings -- reads it
 * without widening `Request` itself.
 */
interface RequestWithCfLike {
  readonly cf?: { readonly timezone?: unknown };
}

/**
 * The IANA zone name Cloudflare derives from the request's own IP
 * geolocation (`request.cf.timezone`, e.g. "America/Chicago") -- undefined
 * off the Workers edge (local dev, or a request `cf` never populated).
 */
function requestTimezone(request: Request): string | undefined {
  const timezone = (request as unknown as RequestWithCfLike).cf?.timezone;
  return typeof timezone === "string" ? timezone : undefined;
}

/**
 * Remembers the expense/payment accounts last used on "Add receipt" so the
 * form can default to them next time, the same per-browser cookie approach
 * `BOOK_COOKIE` already uses for "last active book" -- a bare account guid,
 * honoured only when it still names an account of the right kind in the
 * current book (same "cookie wins only when it still resolves" rule
 * `resolveBookId` applies to `BOOK_COOKIE`).
 */
const RECEIPT_EXPENSE_ACCOUNT_COOKIE = "receipt_expense_account";
const RECEIPT_PAYMENT_ACCOUNT_COOKIE = "receipt_payment_account";
const RECEIPT_PREFERENCE_COOKIE_SECONDS = 365 * 24 * 60 * 60;

// A real policy for every page this DO renders itself -- the signed-in app,
// the OAuth consent/login/setup pages, everything under `/app`, `/oauth`
// and `/mcp`. #178 gave these pages only `frame-ancestors 'none'` (plus
// `X-Frame-Options: DENY`); #185 then gave app.ts's own public pages a real
// `default-src 'none'` CSP and `X-Content-Type-Options: nosniff`, but never
// touched book.ts. This brings book.ts up to the same bar, tuned for what
// this app's signed-in pages actually load (see the inventory below) rather
// than copied from app.ts verbatim, since book.ts -- unlike app.ts -- really
// does load scripts and make same-origin XHR/fetch calls:
//   - script-src 'self': the self-hosted `/htmx.min.js` (every `page()`
//     call with `{htmx: true}`, currently only the Backfill progress page)
//     and `/vault.js` (`type="module"`, the zero-knowledge vault's
//     client-side JS, see `TECHNICAL-DESIGN.md` Sec8) -- both same-origin,
//     bundled by `pnpm build:client` and served by Workers Assets, never a
//     CDN.
//   - script-src 'unsafe-inline': only for the two
//     `onclick="window.print()"` buttons (`reportPrintPage`,
//     `printCheckPage`) -- there is no nonce/hash infrastructure anywhere in
//     this app, the same tradeoff `style-src 'unsafe-inline'` below already
//     makes.
//   - style-src 'unsafe-inline': every page's shared `designCss` `<style>`
//     block, plus the print pages' own `<style>` blocks and the many inline
//     `style="..."` attributes (card layout, dynamic check-print
//     positioning). No external stylesheets or fonts anywhere.
//   - img-src 'self': the same-origin receipt thumbnails
//     (`/app/receipts/image/<guid>`), the only `<img>` tags in the app.
//   - connect-src 'self': the Backfill page's own `hx-post`/`hx-get`
//     requests and `vault.js`'s `fetch()` calls (`/app/vault/keys`, etc.) --
//     `connect-src` governs fetch/XHR targets and defaults to `default-src`,
//     which is `'none'` here.
//   - base-uri 'none': no page needs a `<base>` tag.
// Deliberately no `form-action`: `/oauth/authorize`'s own POST "Approve"
// handler 302-redirects to the MCP client's cross-origin `redirect_uri` by
// design -- exactly the kind of real post-redirect destination that broke
// `form-action 'self'` for app.ts's own `/signin/go` in #185 (Chrome
// enforces that directive against a form submission's final destination,
// not just its `action` URL). `default-src 'none'` already blocks the
// script injection `form-action` would otherwise guard against.
const BOOK_TS_CSP =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

export class Book {
  private readonly app: BookApp;
  private readonly store: BookXmlStore;
  private readonly sqliteBooks: SqliteBookStore;
  private readonly receipts: ReceiptStore;
  private readonly statements: StatementStore;
  private readonly vault: VaultStore;

  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env: BookEnv,
  ) {
    this.migrate();
    const regularBackup = this.env.BOOK_BACKUPS
      ? new BookBackupWriter(writeOnlyBucket(this.env.BOOK_BACKUPS))
      : undefined;
    this.sqliteBooks = new SqliteBookStore(this.sqliteBookSql());
    this.store = new BookXmlStore(
      this.env.R2,
      this.state.id.toString(),
      this.env.MASTER_KEY ?? "",
      regularBackup,
      this.sqliteBooks,
    );
    this.receipts = new ReceiptStore(
      this.env.R2,
      this.state.id.toString(),
      this.env.MASTER_KEY ?? "",
    );
    this.statements = new StatementStore(
      this.env.R2,
      this.state.id.toString(),
      this.env.MASTER_KEY ?? "",
    );
    this.vault = new VaultStore(this.env.R2, this.state.id.toString());
    this.app = this.buildApp();
  }

  private get sql(): SqlStorageLike {
    return this.state.storage.sql;
  }

  private sqliteBookSql(): BookSqlLike {
    const storage = this.state.storage;
    const state = this.state;
    return {
      exec: (query, ...bindings) => storage.sql.exec(query, ...bindings),
      transactionSync<U>(closure: () => U): U {
        return storage.transactionSync ? storage.transactionSync(closure) : closure();
      },
      blockConcurrencyWhile<U>(closure: () => Promise<U>): Promise<U> {
        return state.blockConcurrencyWhile
          ? state.blockConcurrencyWhile(closure)
          : closure();
      },
    };
  }

  private rows<T>(query: string, ...bindings: Array<string | number | null>): T[] {
    return this.sql.exec(query, ...bindings).toArray() as T[];
  }

  private migrate(): void {
    ensureSqliteBookSchema(this.sqliteBookSql());
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    // Set once the owner dismisses the one-time "New here?" nudge on the
    // Books page (see `dismissOnboardingNudge`/`booksPage`). Same
    // schema-evolution shape as `gcw_sessions.last_active_at` above, for DOs
    // created before this column existed.
    addColumnIfMissing(
      this.sql,
      "ALTER TABLE gcw_users ADD COLUMN onboarding_dismissed_at TEXT",
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        totp_verified INTEGER NOT NULL DEFAULT 0,
        pending_totp TEXT,
        created_at TEXT NOT NULL,
        last_active_at TEXT,
        totp_failed_count INTEGER NOT NULL DEFAULT 0,
        totp_locked_until TEXT
      )`,
    );
    // Schema evolution for a `gcw_sessions` table that already existed
    // before `last_active_at` (the 1-hour inactivity timeout) was added:
    // the `CREATE TABLE IF NOT EXISTS` above is a no-op against it, so add
    // the column here instead. This SQLite build has no `ADD COLUMN IF NOT
    // EXISTS`, so a brand-new table (which already has the column from the
    // `CREATE TABLE` above) makes this throw "duplicate column name" --
    // the one error this swallows; any other failure still surfaces.
    try {
      this.sql.exec("ALTER TABLE gcw_sessions ADD COLUMN last_active_at TEXT");
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.includes("duplicate column name")
      ) {
        throw error;
      }
    }
    // Per-session TOTP brute-force lockout (see `totp()`): a consecutive
    // wrong-code counter and the timestamp a lockout, once triggered, lasts
    // until. Same schema-evolution shape as `last_active_at` above, for
    // DOs created before these columns existed.
    addColumnIfMissing(
      this.sql,
      "ALTER TABLE gcw_sessions ADD COLUMN totp_failed_count INTEGER NOT NULL DEFAULT 0",
    );
    addColumnIfMissing(
      this.sql,
      "ALTER TABLE gcw_sessions ADD COLUMN totp_locked_until TEXT",
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_credentials (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        secret TEXT NOT NULL,
        created_at TEXT NOT NULL,
        totp_last_counter INTEGER
      )`,
    );
    // Replay prevention: the 30-second TOTP counter last *accepted* for
    // this credential, so the same code can never be consumed twice (see
    // `totp()`) even though RFC 6238's own ±1-step window would otherwise
    // still consider it valid for up to ~90 seconds after first use.
    addColumnIfMissing(
      this.sql,
      "ALTER TABLE gcw_credentials ADD COLUMN totp_last_counter INTEGER",
    );
    // Reset tokens: one row per request, never deleted (used_at marks
    // completion), so the table also serves as the audit trail for "lost
    // access to authenticator" recovery.
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_totp_resets (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      )`,
    );
    // One row per account: a rolling-window request counter that rate-limits
    // how many reset emails an account can trigger.
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_totp_reset_attempts (
        user_id TEXT PRIMARY KEY,
        window_started_at TEXT NOT NULL,
        request_count INTEGER NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_setup_tokens (
        token_hash TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    // A real check-and-set for the signup race described on
    // `internalClaimHost` below: a singleton row (`id = 1`), present on
    // only the one real "claim lock" DO this table's own real tenant book
    // DOs never otherwise touch. The `INSERT ... WHERE NOT EXISTS` in
    // `internalClaimHost` is what makes the claim atomic; this table only
    // needs to exist everywhere `migrate()` runs, including on every
    // ordinary tenant book DO, since there's no cheap way to create it
    // lazily only for `idFromName("claim:"+host)` instances.
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_host_claims (
        id INTEGER PRIMARY KEY,
        host TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        claimed_at TEXT NOT NULL
      )`,
    );
    // The tenant's Stripe subscription state, written only by the webhook
    // through `/internal/billing`; `billingGate` reads it on every request.
    this.sql.exec(CREATE_BILLING_TABLE);
    // Forgot-password reset tokens for a visitor who is NOT signed in --
    // same shape and never-deleted-rows convention as `gcw_totp_resets`
    // above, see `password-reset.ts`'s file doc comment for why this is a
    // separate table/flow rather than reusing that one (no password
    // re-check is possible here, and the request side must never reveal
    // whether `email` matched an account).
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_password_resets (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      )`,
    );
    // Rolling-window request counter keyed by a hash of the *submitted
    // email*, not a user id -- so the limiter behaves identically for a
    // real account and a made-up one (see `password-reset.ts`).
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_password_reset_attempts (
        email_key_hash TEXT PRIMARY KEY,
        window_started_at TEXT NOT NULL,
        request_count INTEGER NOT NULL
      )`,
    );
    // Login brute-force lockout (see `login()`): one row per bucket --
    // `ip:<address>` and `email:<lowercased email>` are both checked and
    // updated on every attempt, so either one locking out blocks further
    // attempts. Same consecutive-failure/cooldown shape as the TOTP
    // lockout above.
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_login_attempts (
        bucket_key TEXT PRIMARY KEY,
        failed_count INTEGER NOT NULL DEFAULT 0,
        locked_until TEXT
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_books (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        template_id TEXT NOT NULL,
        currency TEXT NOT NULL DEFAULT 'USD',
        created_at TEXT NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_import_batches (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL,
        target_account_guid TEXT NOT NULL,
        source TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS import_batches_book_idx ON gcw_import_batches(book_id)",
    );
    // Original uploaded statement files and committed imports are retained
    // after the staging row is deleted, so every imported transaction can
    // link back to its source statement/account/file from the journal.
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_statement_imports (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL,
        target_account_guid TEXT NOT NULL,
        source TEXT NOT NULL,
        original_filename TEXT,
        file_path TEXT,
        created_at TEXT NOT NULL,
        committed_at TEXT
      )`,
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS statement_imports_book_idx ON gcw_statement_imports(book_id)",
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_saved_reports (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL,
        name TEXT NOT NULL,
        report_type TEXT NOT NULL,
        params TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS saved_reports_book_idx ON gcw_saved_reports(book_id)",
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_import_maps (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        mapping_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS import_maps_book_idx ON gcw_import_maps(book_id)",
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_transaction_provenance (
        book_id TEXT NOT NULL,
        transaction_guid TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_label TEXT NOT NULL,
        source_ref TEXT,
        statement_import_id TEXT,
        entered_at TEXT NOT NULL,
        entered_by_kind TEXT NOT NULL,
        entered_by_label TEXT NOT NULL,
        entered_by_user_id TEXT,
        entered_by_client_id TEXT,
        PRIMARY KEY (book_id, transaction_guid)
      )`,
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS transaction_provenance_book_idx ON gcw_transaction_provenance(book_id)",
    );
    this.sql.exec(
      // A QuickBooks Desktop `.iif` upload staged between the upload and
      // preview/confirm screens (`/app/import/quickbooks`) -- see
      // `data-access/iif-imports.ts`'s own doc comment for why this isn't
      // just another `gcw_import_batches` row.
      `CREATE TABLE IF NOT EXISTS gcw_iif_imports (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS iif_imports_book_idx ON gcw_iif_imports(book_id)",
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_simplefin_connections (
        id TEXT PRIMARY KEY,
        encrypted_access_url TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_bank_links (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        simplefin_account_id TEXT NOT NULL,
        simplefin_account_name TEXT NOT NULL,
        target_account_guid TEXT NOT NULL,
        last_synced_at TEXT,
        earliest_synced_at TEXT,
        created_at TEXT NOT NULL
      )`,
    );
    // Schema evolution for a `gcw_bank_links` table that already existed
    // before `earliest_synced_at` (the chunked-backfill progress marker)
    // was added -- same pattern as `gcw_sessions`' `last_active_at` above:
    // `CREATE TABLE IF NOT EXISTS` is a no-op against an existing table, so
    // add the column here instead, swallowing only the one error a
    // brand-new table (which already has it from the `CREATE TABLE` above)
    // throws.
    try {
      this.sql.exec("ALTER TABLE gcw_bank_links ADD COLUMN earliest_synced_at TEXT");
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.includes("duplicate column name")
      ) {
        throw error;
      }
    }
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS bank_links_book_idx ON gcw_bank_links(book_id)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS bank_links_connection_idx ON gcw_bank_links(connection_id)",
    );
    // The dedicated Backfill page's own job state (see `backfillNewPage`/
    // `createBackfillJob`/`backfillStep`): an owner-chosen date range split
    // into calendar-month segments, processed one month per request (one
    // htmx-driven step) rather than one wide server-side loop, with
    // `results` (JSON, `BackfillMonthResult[]`) tracking each month's own
    // success/error so an interrupted or failing job never loses what it
    // already found. Replaces PR #167's "Pull back further" day-count
    // input entirely -- see `SIMPLEFIN_BACKFILL_CHUNK_DAYS`'s doc comment
    // for why.
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_backfill_jobs (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL,
        link_id TEXT NOT NULL,
        from_date TEXT NOT NULL,
        to_date TEXT NOT NULL,
        total_months INTEGER NOT NULL,
        current_index INTEGER NOT NULL DEFAULT 0,
        batch_id TEXT,
        results TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS backfill_jobs_book_idx ON gcw_backfill_jobs(book_id)",
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_name TEXT NOT NULL,
        redirect_uris TEXT NOT NULL,
        created_at TEXT NOT NULL,
        authorized_at TEXT
      )`,
    );
    // Schema evolution: `authorized_at` (set once this client completes a
    // real `/oauth/authorize` approval -- see `markOauthClientAuthorized`)
    // for a `gcw_oauth_clients` table that already existed before it did.
    // Same pattern as `gcw_sessions.last_active_at` above.
    addColumnIfMissing(
      this.sql,
      "ALTER TABLE gcw_oauth_clients ADD COLUMN authorized_at TEXT",
    );
    // DCR per-IP rate limiting (see `oauthRegisterClient`): a rolling
    // window, same shape as `gcw_totp_reset_attempts`.
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_oauth_register_attempts (
        bucket_key TEXT PRIMARY KEY,
        window_started_at TEXT NOT NULL,
        request_count INTEGER NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_oauth_pending_authorizations (
        handle_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        scope TEXT NOT NULL,
        state TEXT,
        code_challenge TEXT NOT NULL,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_oauth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        user_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        book_id TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    // `book_id` -- the browser's currently-open book (the `book` cookie,
    // see `currentBookId`) at the exact moment the owner approved this
    // grant -- was added after this table first shipped. SQLite has no
    // `ADD COLUMN IF NOT EXISTS`, so a DO whose `gcw_oauth_codes` predates
    // the column gets it backfilled here, same convention as
    // `gcw_oauth_tokens.current_book_id` below. `/oauth/token` is a
    // cookie-less back-channel request from the MCP client's own
    // infrastructure, so this is the only hop in the whole
    // authorization-code flow where a real browser session is available to
    // read -- see `oauthAuthorizeDecision`/`oauthTokenFromCode`.
    try {
      this.sql.exec("ALTER TABLE gcw_oauth_codes ADD COLUMN book_id TEXT");
    } catch (error) {
      if (!(error instanceof Error) || !/duplicate column/i.test(error.message)) {
        throw error;
      }
    }
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_oauth_tokens (
        access_token_hash TEXT PRIMARY KEY,
        refresh_token_hash TEXT NOT NULL UNIQUE,
        client_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        current_book_id TEXT,
        access_expires_at TEXT NOT NULL,
        refresh_expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS oauth_tokens_refresh_idx ON gcw_oauth_tokens(refresh_token_hash)",
    );
    // The write-only mutation audit trail: who (human session or MCP
    // client) did what, to what, and when. See `./data-access/audit-log.ts`
    // for the full column/action vocabulary and `logAudit`/`auditLogEntries`
    // below for the only read/write entry points. actor_user_id is always
    // set (the session's user, or an MCP token's owning/approving user);
    // actor_client_id is set only for actor_kind = 'mcp'.
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS gcw_audit_log (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        actor_kind TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        actor_client_id TEXT,
        actor_label TEXT NOT NULL,
        action TEXT NOT NULL,
        description TEXT NOT NULL,
        ref_guid TEXT
      )`,
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS audit_log_book_created_idx ON gcw_audit_log(book_id, created_at DESC)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS audit_log_ref_idx ON gcw_audit_log(book_id, ref_guid)",
    );
    // Write-only, enforced at the SQL layer, not just by convention: no
    // code path in this app ever issues UPDATE/DELETE against this table
    // (see `data-access/audit-log.ts`'s doc comment and
    // `audit-log.test.ts`'s static check), and these triggers mean even a
    // future caller that reaches the table directly cannot change that --
    // any UPDATE or DELETE aborts the whole statement.
    this.sql.exec(
      `CREATE TRIGGER IF NOT EXISTS gcw_audit_log_no_update
       BEFORE UPDATE ON gcw_audit_log
       BEGIN
         SELECT RAISE(ABORT, 'gcw_audit_log is write-only: UPDATE is not permitted');
       END`,
    );
    this.sql.exec(
      `CREATE TRIGGER IF NOT EXISTS gcw_audit_log_no_delete
       BEFORE DELETE ON gcw_audit_log
       BEGIN
         SELECT RAISE(ABORT, 'gcw_audit_log is write-only: DELETE is not permitted');
       END`,
    );
    // `current_book_id` (which book this access token's MCP tool calls
    // operate on, independent of any human session's `book` cookie --
    // see `switch_book`/`resolveMcpBookId`) was added after this table
    // first shipped. SQLite has no `ADD COLUMN IF NOT EXISTS`, so a DO
    // whose `gcw_oauth_tokens` predates the column gets it backfilled here
    // by swallowing the "already exists" error on every later boot, since
    // the `CREATE TABLE IF NOT EXISTS` above is a no-op against a table
    // that already exists without it.
    try {
      this.sql.exec("ALTER TABLE gcw_oauth_tokens ADD COLUMN current_book_id TEXT");
    } catch (error) {
      if (!(error instanceof Error) || !/duplicate column/i.test(error.message)) {
        throw error;
      }
    }
    // `first_granted_at` (when this connection was first approved, carried
    // forward unchanged across refresh rotation -- see `OauthTokenRow`'s
    // doc comment and `issueOauthTokens`) and `last_used_at` (last real
    // `/mcp` call, see `touchOauthTokenLastUsed`) were added once the MCP
    // connections settings page and the refresh-token absolute-lifetime
    // ceiling shipped. Same backfill convention as `current_book_id` above.
    try {
      this.sql.exec("ALTER TABLE gcw_oauth_tokens ADD COLUMN first_granted_at TEXT");
    } catch (error) {
      if (!(error instanceof Error) || !/duplicate column/i.test(error.message)) {
        throw error;
      }
    }
    try {
      this.sql.exec("ALTER TABLE gcw_oauth_tokens ADD COLUMN last_used_at TEXT");
    } catch (error) {
      if (!(error instanceof Error) || !/duplicate column/i.test(error.message)) {
        throw error;
      }
    }
    // A row written before `first_granted_at` existed has no real "first
    // approved" instant on file -- its own `created_at` is the closest
    // available fact, so backfill from that rather than leaving existing
    // connections with a null ceiling anchor (which would otherwise exempt
    // them from the absolute refresh-token lifetime entirely). Idempotent:
    // a no-op once every row has the column set.
    this.sql.exec(
      "UPDATE gcw_oauth_tokens SET first_granted_at = created_at WHERE first_granted_at IS NULL",
    );
    this.sql.exec(
      `INSERT INTO gcw_books (id, name, template_id, currency, created_at)
       SELECT ?, ?, 'personal', 'USD', ?
       WHERE NOT EXISTS (SELECT 1 FROM gcw_books)`,
      DEFAULT_BOOK_ID,
      DEFAULT_BOOK_NAME,
      nowIso(),
    );
  }

  private buildApp(): BookApp {
    const app = new Hono<{ Bindings: BookEnv; Variables: BookVariables }>();
    app.use("*", async (c, next) => {
      c.set("tenantId", this.state.id.toString());
      c.set("bookId", this.currentBookId(c));
      // Push the idle-eviction alarm forward on every real request so the
      // decrypted-book cache only goes dark after a stretch of inactivity,
      // not partway through active use. See `alarm()` and
      // `IDLE_CACHE_EVICTION_MS`.
      await this.state.storage.setAlarm(epochMs() + IDLE_CACHE_EVICTION_MS);
      // A lapsed subscription pauses the hosted app (see `billingGate`);
      // the blocked response still gets every header below.
      const blocked = await this.billingGate(c);
      if (blocked) {
        c.res = blocked;
      } else {
        await next();
      }
      // `currentSession`'s 1-hour inactivity timeout (and session validity
      // generally) is a server-side check that only ever runs when a real
      // request reaches this DO. A browser's back/forward cache -- and, for
      // a plain GET with no caching headers at all, its disk cache on a
      // history navigation -- is free to replay an already-rendered
      // response, including one that shows signed-in content, without
      // making a network request at all, unless the response explicitly
      // says not to. Every response from this app (signed in or not: the
      // login page itself must never let a logged-out replay land on a
      // stale signed-in page underneath it) disables that, on every route,
      // including ones that redirect -- this is a blanket response header,
      // not something each route has to remember.
      c.header("Cache-Control", "no-store");
      // No Book page may render inside another site's frame: the OAuth
      // consent page's one-click "Approve" grants an MCP client full
      // read/write access to the book, and every other signed-in page has
      // its own one-click actions. SameSite=Lax keeps the session cookie
      // out of a cross-site iframe but not out of a same-site one, and
      // every tenant subdomain is same-site with every other.
      c.header("X-Frame-Options", "DENY");
      // A browser that sniffs content-type on a response this app never
      // intended to be interpreted as something else (e.g. a receipt
      // upload reflected somewhere) must not be given the chance to.
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Content-Security-Policy", BOOK_TS_CSP);
    });

    app.onError((error, c) => this.handleUnhandledError(error, c));
    app.post("/internal/provision", (c) => this.internalProvision(c));
    app.post("/internal/claim-host", (c) => this.internalClaimHost(c));
    app.post("/internal/billing", (c) => this.internalBilling(c));
    app.post("/internal/mcp-gateway/authenticate", (c) =>
      this.internalMcpGatewayAuthenticate(c),
    );
    app.post("/internal/mcp-gateway/demo-authenticate", (c) =>
      this.internalMcpGatewayDemoAuthenticate(c),
    );
    app.post("/internal/mcp-gateway/issue-token", (c) =>
      this.internalMcpGatewayIssueToken(c),
    );
    app.get("/internal/audit-log", (c) => this.internalAuditLog(c));
    // Secret-gated, same convention as `internalProvision`/`internalAuditLog`
    // above -- exists only so a runtime test can make a real request throw
    // a real, uncaught error and check how `handleUnhandledError` reacts,
    // without needing to hand-construct a Hono `Context`. Never linked from
    // any page; unconditionally throws once past the bearer-secret check.
    app.post("/internal/test-support/throw", (c) => {
      const secret = this.env.PROVISION_SECRET;
      if (!bearerSecretMatches(c.req.header("authorization"), secret)) {
        return c.text("Forbidden", 403);
      }
      throw new Error("deliberate test-support failure");
    });
    app.get("/health", (c) =>
      c.json({
        ok: true,
        tenant: c.get("tenantId"),
        runtime: "durable-object",
      }),
    );
    app.get("/app", (c) => c.redirect("/app/books"));
    app.get("/app/login", (c) =>
      this.loginPage(c, "", "", oauthContinueTarget(c.req.query("continue"))),
    );
    app.get("/app/demo", (c) => this.demoLogin(c));
    app.post("/app/login", (c) => this.login(c));
    app.get("/app/login/forgot", (c) => this.loginForgotPage(c));
    app.post("/app/login/forgot", (c) => this.loginForgotRequest(c));
    app.get("/app/login/forgot/confirm", (c) =>
      this.loginForgotConfirmPage(c, c.req.query("token") ?? ""),
    );
    app.post("/app/login/forgot/confirm", (c) => this.loginForgotConfirm(c));
    app.post("/app/logout", (c) => this.logout(c));
    app.get("/app/setup", (c) => this.setupPage(c, "", c.req.query("token") ?? ""));
    app.post("/app/setup", (c) => this.setup(c));
    app.get("/app/settings", (c) => this.settingsPage(c));
    app.post("/app/settings/password", (c) => this.changePassword(c));
    app.post("/app/settings/billing/portal", (c) => this.billingPortal(c));
    app.post("/app/settings/billing/resubscribe", (c) => this.resubscribeCheckout(c));
    app.get("/app/settings/mcp-connections", (c) => this.mcpConnectionsPage(c));
    app.post("/app/settings/mcp-connections/:clientId/revoke", (c) =>
      this.revokeMcpConnection(c),
    );
    app.get("/app/settings/versions", (c) => this.versionsPage(c));
    app.post("/app/settings/versions/:id/restore", (c) => this.restoreVersion(c));
    app.get("/app/settings/bank-accounts", (c) => this.bankAccountsPage(c));
    app.get("/app/settings/bank-accounts/new", (c) =>
      this.newBankAccountPage(c, "", c.req.query("target") ?? ""),
    );
    app.post("/app/settings/bank-accounts/new", (c) => this.claimOrLinkBankAccount(c));
    app.post("/app/settings/bank-accounts/:id/sync", (c) =>
      this.syncBankAccountLink(c),
    );
    app.get("/app/settings/bank-accounts/:id/backfill", (c) => this.backfillNewPage(c));
    app.post("/app/settings/bank-accounts/:id/backfill", (c) =>
      this.createBackfillJob(c),
    );
    app.get("/app/settings/bank-accounts/:id/backfill/:jobId", (c) =>
      this.backfillProgressPage(c),
    );
    app.post("/app/settings/bank-accounts/:id/backfill/:jobId/step", (c) =>
      this.backfillStep(c),
    );
    app.post("/app/settings/bank-accounts/:id/delete", (c) =>
      this.deleteBankAccountLink(c),
    );
    app.get("/app/books", (c) => this.booksPage(c));
    app.post("/app/books", (c) => this.createBook(c));
    app.post("/app/onboarding/dismiss", (c) => this.dismissOnboardingNudge(c));
    app.post("/app/books/:id/select", (c) => this.selectBook(c));
    app.post("/app/books/:id/rename", (c) => this.renameBook(c));
    app.get("/app/books/:id/delete/confirm", (c) => this.confirmDeleteBookPage(c));
    app.post("/app/books/:id/delete", (c) => this.deleteBook(c));
    app.get("/app/accounts", (c) => this.accountsPage(c));
    app.post("/app/accounts/bank-links/sync", (c) => this.syncAllBankLinks(c));
    app.get("/app/accounts/new", (c) => this.newAccountPage(c));
    app.post("/app/accounts", (c) => this.createAccount(c));
    app.get("/app/accounts/:guid/edit", (c) =>
      this.editAccountPage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/accounts/:guid", (c) => this.updateAccount(c));
    app.post("/app/accounts/:guid/delete", (c) => this.deleteAccount(c));
    app.get("/app/accounts/:guid/export/qif", (c) =>
      this.exportAccountQif(c, c.req.param("guid") ?? ""),
    );
    app.get("/app/accounts/:guid/export/csv", (c) =>
      this.exportAccountCsv(c, c.req.param("guid") ?? ""),
    );
    app.get("/app/accounts/:guid/reconcile", (c) =>
      this.reconcilePage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/accounts/:guid/reconcile", (c) => this.reconcileUpdate(c));
    app.get("/app/customers", (c) => this.customersPage(c));
    app.get("/app/customers/new", (c) => this.newCustomerPage(c));
    app.post("/app/customers", (c) => this.createCustomer(c));
    app.get("/app/customers/:guid/edit", (c) =>
      this.editCustomerPage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/customers/:guid", (c) => this.updateCustomer(c));
    app.post("/app/customers/:guid/delete", (c) => this.deleteCustomer(c));
    app.get("/app/employees", (c) => this.employeesPage(c));
    app.get("/app/employees/new", (c) => this.newEmployeePage(c));
    app.post("/app/employees", (c) => this.createEmployeeRoute(c));
    app.get("/app/employees/:guid/edit", (c) =>
      this.editEmployeePage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/employees/:guid", (c) => this.updateEmployeeRoute(c));
    app.post("/app/employees/:guid/delete", (c) => this.deleteEmployeeRoute(c));
    app.get("/app/jobs", (c) => this.jobsPage(c));
    app.get("/app/jobs/new", (c) => this.newJobPage(c));
    app.post("/app/jobs", (c) => this.createJobRoute(c));
    app.get("/app/jobs/:guid/edit", (c) =>
      this.editJobPage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/jobs/:guid", (c) => this.updateJobRoute(c));
    app.post("/app/jobs/:guid/delete", (c) => this.deleteJobRoute(c));
    app.get("/app/billing-terms", (c) => this.billingTermsPage(c));
    app.post("/app/billing-terms", (c) => this.createBillingTermRoute(c));
    app.get("/app/billing-terms/:guid/edit", (c) =>
      this.editBillingTermPage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/billing-terms/:guid", (c) => this.updateBillingTermRoute(c));
    app.post("/app/billing-terms/:guid/delete", (c) => this.deleteBillingTermRoute(c));
    app.get("/app/tax-tables", (c) => this.taxTablesPage(c));
    app.post("/app/tax-tables", (c) => this.createTaxTableRoute(c));
    app.get("/app/tax-tables/:guid/edit", (c) =>
      this.editTaxTablePage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/tax-tables/:guid", (c) => this.updateTaxTableRoute(c));
    app.post("/app/tax-tables/:guid/delete", (c) => this.deleteTaxTableRoute(c));
    app.get("/app/invoices", (c) => this.invoicesPage(c));
    app.get("/app/invoices/new", (c) => this.newInvoicePage(c));
    app.post("/app/invoices", (c) => this.createInvoice(c));
    app.get("/app/invoices/:guid", (c) =>
      this.invoiceDetailPage(c, c.req.param("guid") ?? ""),
    );
    app.get("/app/invoices/:guid/edit", (c) =>
      this.editInvoicePage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/invoices/:guid", (c) => this.updateInvoiceRoute(c));
    app.get("/app/invoices/:guid/print", (c) =>
      this.businessDocumentPrintPage(c, "invoice"),
    );
    app.get("/app/invoices/:guid/lines/:lineGuid/edit", (c) =>
      this.editInvoiceLinePage(
        c,
        c.req.param("guid") ?? "",
        c.req.param("lineGuid") ?? "",
      ),
    );
    app.post("/app/invoices/:guid/lines", (c) => this.addInvoiceLine(c));
    app.post("/app/invoices/:guid/lines/:lineGuid", (c) =>
      this.updateInvoiceLineRoute(c),
    );
    app.post("/app/invoices/:guid/lines/:lineGuid/delete", (c) =>
      this.deleteInvoiceLine(c),
    );
    app.post("/app/invoices/:guid/post", (c) => this.postInvoice(c));
    app.post("/app/invoices/:guid/pay", (c) => this.payInvoiceRoute(c));
    app.post("/app/invoices/:guid/delete", (c) => this.deleteInvoiceDraft(c));
    app.get("/app/vendors", (c) => this.vendorsPage(c));
    app.get("/app/vendors/new", (c) => this.newVendorPage(c));
    app.post("/app/vendors", (c) => this.createVendor(c));
    app.get("/app/vendors/:guid/edit", (c) =>
      this.editVendorPage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/vendors/:guid", (c) => this.updateVendorRoute(c));
    app.post("/app/vendors/:guid/delete", (c) => this.deleteVendorRoute(c));
    app.get("/app/bills", (c) => this.billsPage(c));
    app.get("/app/bills/new", (c) => this.newBillPage(c));
    app.post("/app/bills", (c) => this.createBillRoute(c));
    app.get("/app/bills/:guid", (c) =>
      this.billDetailPage(c, c.req.param("guid") ?? ""),
    );
    app.get("/app/bills/:guid/edit", (c) =>
      this.editBillPage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/bills/:guid", (c) => this.updateBillRoute(c));
    app.get("/app/bills/:guid/print", (c) => this.businessDocumentPrintPage(c, "bill"));
    app.get("/app/bills/:guid/lines/:lineGuid/edit", (c) =>
      this.editBillLinePage(
        c,
        c.req.param("guid") ?? "",
        c.req.param("lineGuid") ?? "",
      ),
    );
    app.post("/app/bills/:guid/lines", (c) => this.addBillLine(c));
    app.post("/app/bills/:guid/lines/:lineGuid", (c) => this.updateBillLineRoute(c));
    app.post("/app/bills/:guid/lines/:lineGuid/delete", (c) => this.deleteBillLine(c));
    app.post("/app/bills/:guid/post", (c) => this.postBillRoute(c));
    app.post("/app/bills/:guid/pay", (c) => this.payBillRoute(c));
    app.post("/app/bills/:guid/delete", (c) => this.deleteBillDraft(c));
    app.get("/app/receipts", (c) => this.receiptsPage(c));
    app.get("/app/receipts/new", (c) => this.newReceiptPage(c));
    app.post("/app/receipts", (c) => this.createReceiptExpense(c));
    app.get("/app/receipts/image/:txGuid", (c) => this.receiptImage(c));
    app.get("/app/receipts/:txGuid", (c) =>
      this.receiptDetailPage(c, c.req.param("txGuid") ?? ""),
    );
    app.get("/app/export/xml", (c) => this.exportXml(c));
    app.get("/app/export/sqlite.gnucash", (c) => this.exportSqlite(c));
    app.get("/app/export/quickbooks.iif", (c) => this.exportQuickbooksIif(c));
    app.get("/app/export/quickbooks-coa.csv", (c) => this.exportQuickbooksCoaCsv(c));
    app.get("/app/export/quickbooks-coa.xlsx", (c) => this.exportQuickbooksCoaXlsx(c));
    app.get("/app/export/quickbooks-journal.csv", (c) =>
      this.exportQuickbooksJournalCsv(c),
    );
    app.get("/app/export/quickbooks-journal.xlsx", (c) =>
      this.exportQuickbooksJournalXlsx(c),
    );
    app.get("/app/import", (c) => this.importPage(c));
    app.post("/app/import", (c) => this.importBook(c));
    app.get("/app/import/transactions", (c) => this.importTransactionsPage(c));
    app.post("/app/import/transactions", (c) => this.uploadTransactions(c));
    app.get("/app/import/transactions/:id", (c) =>
      this.importMappingPage(c, "", c.req.query("warning") ?? ""),
    );
    app.post("/app/import/transactions/:id", (c) => this.commitTransactions(c));
    app.post("/app/import/transactions/:id/cancel", (c) =>
      this.cancelTransactionImport(c),
    );
    app.get("/app/import/quickbooks", (c) => this.importQuickbooksIifPage(c));
    app.post("/app/import/quickbooks", (c) => this.uploadQuickbooksIif(c));
    app.get("/app/import/quickbooks/:id", (c) =>
      this.importQuickbooksIifPreviewPage(c),
    );
    app.post("/app/import/quickbooks/:id", (c) => this.commitQuickbooksIifImport(c));
    app.post("/app/import/quickbooks/:id/cancel", (c) =>
      this.cancelQuickbooksIifImport(c),
    );
    app.get("/app/reports", (c) => this.reportsPage(c));
    app.get("/app/reports/saved", (c) => this.savedReportsPage(c));
    app.post("/app/reports/saved", (c) => this.createSavedReportRoute(c));
    app.post("/app/reports/saved/:id/delete", (c) => this.deleteSavedReportRoute(c));
    app.get("/app/reports/multicolumn", (c) => this.multicolumnReportPage(c));
    app.get("/app/reports/multicolumn/print", (c) =>
      this.multicolumnReportPage(c, true),
    );
    app.get("/app/reports/equity-statement", (c) => this.equityStatementPage(c));
    app.get("/app/reports/equity-statement/print", (c) =>
      this.equityStatementPage(c, true),
    );
    app.get("/app/reports/balance-sheet", (c) => this.balanceSheetPage(c));
    app.get("/app/reports/balance-sheet/print", (c) => this.balanceSheetPage(c, true));
    app.get("/app/reports/income-statement", (c) => this.incomeStatementPage(c));
    app.get("/app/reports/income-statement/print", (c) =>
      this.incomeStatementPage(c, true),
    );
    app.get("/app/reports/trial-balance", (c) => this.trialBalancePage(c));
    app.get("/app/reports/trial-balance/print", (c) => this.trialBalancePage(c, true));
    app.get("/app/reports/cash-flow", (c) => this.cashFlowPage(c));
    app.get("/app/reports/cash-flow/print", (c) => this.cashFlowPage(c, true));
    app.get("/app/reports/account-summary", (c) => this.accountSummaryPage(c));
    app.get("/app/reports/account-summary/print", (c) =>
      this.accountSummaryPage(c, true),
    );
    app.get("/app/reports/transaction", (c) => this.transactionReportPage(c));
    app.get("/app/reports/transaction/print", (c) =>
      this.transactionReportPage(c, true),
    );
    app.get("/app/reports/transaction/csv", (c) => this.generalLedgerCsv(c));
    app.get("/app/reports/transaction/xlsx", (c) => this.generalLedgerXlsx(c));
    app.get("/app/reports/reconciliation", (c) => this.reconciliationReportPage(c));
    app.get("/app/reports/reconciliation/print", (c) =>
      this.reconciliationReportPage(c, true),
    );
    app.get("/app/reports/owner", (c) => this.ownerReportPage(c));
    app.get("/app/reports/owner/print", (c) => this.ownerReportPage(c, true));
    app.get("/app/reports/ar-aging", (c) => this.agingReportPage(c, "receivable"));
    app.get("/app/reports/ar-aging/print", (c) =>
      this.agingReportPage(c, "receivable", true),
    );
    app.get("/app/reports/ap-aging", (c) => this.agingReportPage(c, "payable"));
    app.get("/app/reports/ap-aging/print", (c) =>
      this.agingReportPage(c, "payable", true),
    );
    app.get("/app/reports/portfolio", (c) => this.portfolioReportPage(c));
    app.get("/app/reports/portfolio/print", (c) => this.portfolioReportPage(c, true));
    app.get("/app/reports/future-scheduled", (c) => this.futureScheduledPage(c));
    app.get("/app/reports/future-scheduled/print", (c) =>
      this.futureScheduledPage(c, true),
    );
    app.get("/app/reports/schedule-c", (c) => this.scheduleTaxPage(c, "C"));
    app.get("/app/reports/schedule-c/print", (c) => this.scheduleTaxPage(c, "C", true));
    app.get("/app/reports/schedule-e", (c) => this.scheduleTaxPage(c, "E"));
    app.get("/app/reports/schedule-e/print", (c) => this.scheduleTaxPage(c, "E", true));
    app.get("/app/vault/setup", (c) => this.vaultSetupPage(c));
    app.get("/app/vault/keys", (c) => this.vaultGetKeys(c));
    app.put("/app/vault/keys", (c) => this.vaultPutKeys(c));
    app.get("/app/vault/snapshots/:id", (c) => this.vaultGetSnapshot(c));
    app.put("/app/vault/snapshots/:id", (c) => this.vaultPutSnapshot(c));
    app.get("/app/vault/bundle-check", (c) => this.vaultBundleCheckPage(c));
    app.get("/app/help", (c) => this.helpPage(c));
    app.get("/app/help/connect-ai", (c) => this.connectAiGuidePage(c));
    app.get("/app/audit", (c) => this.auditPage(c));
    app.get("/app/audit/export/csv", (c) => this.auditExportCsv(c));
    app.get("/app/journal", (c) => this.journalPage(c));
    app.get("/app/journal/new", (c) => this.newTransactionPage(c));
    app.get("/app/journal/:guid/edit", (c) =>
      this.editTransactionPage(c, c.req.param("guid") ?? ""),
    );
    app.get("/app/journal/:guid/delete/confirm", (c) =>
      this.deleteTransactionConfirmPage(c, c.req.param("guid") ?? ""),
    );
    app.get("/app/journal/:guid", (c) =>
      this.transactionDetailPage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/journal", (c) => this.createTransaction(c));
    app.post("/app/journal/:guid", (c) => this.updateTransactionRoute(c));
    app.post("/app/journal/:guid/delete", (c) => this.deleteTransactionRoute(c));
    app.post("/app/journal/:guid/void", (c) => this.voidTransactionRoute(c));
    app.post("/app/journal/:guid/unvoid", (c) => this.unvoidTransactionRoute(c));
    app.post("/app/journal/:guid/reverse", (c) => this.reverseTransactionRoute(c));
    app.get("/app/journal/:guid/print-check", (c) => this.printCheckPage(c));
    app.get("/app/statements/:importId/file", (c) => this.statementFile(c));
    app.get("/app/tools/close-book", (c) => this.closeBookPage(c));
    app.post("/app/tools/close-book", (c) => this.closeBookSubmit(c));
    app.get("/app/tools/calculator", (c) => this.financialCalculatorPage(c));
    app.get("/app/tools/loan", (c) => this.loanRepaymentPage(c));
    app.get("/app/securities", (c) => this.securitiesPage(c));
    app.post("/app/securities", (c) => this.createSecurityRoute(c));
    app.get("/app/securities/:space/:id/edit", (c) =>
      this.editSecurityPage(c, c.req.param("space") ?? "", c.req.param("id") ?? ""),
    );
    app.post("/app/securities/:space/:id", (c) =>
      this.updateSecurityRoute(c, c.req.param("space") ?? "", c.req.param("id") ?? ""),
    );
    app.post("/app/securities/:space/:id/delete", (c) =>
      this.deleteSecurityRoute(c, c.req.param("space") ?? "", c.req.param("id") ?? ""),
    );
    app.get("/app/scheduled", (c) => this.scheduledTransactionsPage(c));
    app.get("/app/scheduled/new", (c) => this.newScheduledTransactionPage(c));
    app.post("/app/scheduled", (c) => this.createScheduledTransactionRoute(c));
    app.get("/app/scheduled/:guid/edit", (c) => this.editScheduledTransactionPage(c));
    app.post("/app/scheduled/:guid/edit", (c) =>
      this.updateScheduledTransactionRoute(c),
    );
    app.post("/app/scheduled/:guid/delete", (c) =>
      this.deleteScheduledTransactionRoute(c),
    );
    app.post("/app/scheduled/:guid/approve", (c) =>
      this.approveScheduledInstanceRoute(c),
    );
    app.post("/app/scheduled/:guid/skip", (c) => this.skipScheduledInstanceRoute(c));
    app.post("/app/scheduled/:guid/postpone", (c) =>
      this.postponeScheduledInstanceRoute(c),
    );
    app.get("/app/budgets", (c) => this.budgetsPage(c));
    app.get("/app/budgets/new", (c) => this.newBudgetPage(c));
    app.post("/app/budgets", (c) => this.createBudgetRoute(c));
    app.get("/app/budgets/:guid/edit", (c) => this.editBudgetPage(c));
    app.post("/app/budgets/:guid/edit", (c) => this.updateBudgetRoute(c));
    app.post("/app/budgets/:guid/delete", (c) => this.deleteBudgetRoute(c));
    app.post("/app/budgets/:guid/default", (c) => this.setDefaultBudgetRoute(c));
    app.get("/app/budgets/:guid/notes", (c) => this.budgetNotesPage(c));
    app.post("/app/budgets/:guid/notes", (c) => this.updateBudgetNotesRoute(c));
    app.get("/app/budgets/:guid/report", (c) => this.budgetReportPage(c));
    app.get("/app/budgets/:guid/report/print", (c) => this.budgetReportPage(c, true));
    app.get("/app/budgets/:guid", (c) => this.budgetGridPage(c));
    app.post("/app/budgets/:guid", (c) => this.updateBudgetAmountsRoute(c));
    app.get("/app/prices", (c) => this.pricesPage(c));
    app.get("/app/prices/convert", (c) => this.convertMoneyPage(c));
    app.get("/app/prices/new", (c) => this.newPricePage(c));
    app.post("/app/prices", (c) => this.createPriceRoute(c));
    app.get("/app/prices/:guid/edit", (c) =>
      this.editPricePage(c, c.req.param("guid") ?? ""),
    );
    app.post("/app/prices/:guid/edit", (c) => this.updatePriceRoute(c));
    app.post("/app/prices/:guid/delete", (c) => this.deletePriceRoute(c));
    app.get("/app/security/totp", (c) =>
      this.totpPage(c, "", oauthContinueTarget(c.req.query("continue"))),
    );
    app.post("/app/security/totp", (c) => this.totp(c));
    app.get("/app/security/totp/reset", (c) =>
      this.totpResetPage(c, "", oauthContinueTarget(c.req.query("continue"))),
    );
    app.post("/app/security/totp/reset", (c) => this.totpResetRequest(c));
    app.get("/app/security/totp/reset/confirm", (c) =>
      this.totpResetConfirmPage(
        c,
        c.req.query("token") ?? "",
        "",
        oauthContinueTarget(c.req.query("continue")),
      ),
    );
    app.post("/app/security/totp/reset/confirm", (c) => this.totpResetConfirm(c));

    // OAuth 2.1 authorization server + MCP endpoint for the remote MCP
    // connector (Claude/ChatGPT). These never use the TOTP session cookie
    // as the resource-access credential -- only as the identity-proving
    // step inside /oauth/authorize. /mcp itself is gated entirely by its
    // own bearer-token check in `mcp()`.
    app.get("/.well-known/oauth-authorization-server", (c) =>
      this.oauthAuthorizationServerMetadata(c),
    );
    app.get("/.well-known/oauth-protected-resource", (c) =>
      this.oauthProtectedResourceMetadata(c),
    );
    app.get("/oauth/authorize", (c) => this.oauthAuthorizePage(c));
    app.post("/oauth/authorize", (c) => this.oauthAuthorizeDecision(c));
    app.post("/oauth/register", (c) => this.oauthRegisterClient(c));
    app.post("/oauth/token", (c) => this.oauthToken(c));
    app.all("/oauth/userinfo", (c) => this.oauthUserinfo(c));
    app.all("/mcp", (c) => this.mcp(c));
    return app;
  }

  private userCount(): number {
    const rows = this.rows<{ count: number }>(
      "SELECT count(*) AS count FROM gcw_users",
    );
    return Number(rows[0]?.count ?? 0);
  }

  private userByEmail(email: string): UserRow | null {
    return (
      this.rows<UserRow>(
        "SELECT id, email, name, role, password_hash FROM gcw_users WHERE email = ? LIMIT 1",
        email.toLowerCase(),
      )[0] ?? null
    );
  }

  private userById(id: string): UserRow | null {
    return (
      this.rows<UserRow>(
        "SELECT id, email, name, role, password_hash FROM gcw_users WHERE id = ? LIMIT 1",
        id,
      )[0] ?? null
    );
  }

  private credential(userId: string): CredentialRow | null {
    return (
      this.rows<CredentialRow>(
        `SELECT secret, totp_last_counter FROM gcw_credentials
         WHERE user_id = ? AND kind = 'totp' LIMIT 1`,
        userId,
      )[0] ?? null
    );
  }

  /**
   * `buildApp`'s `app.onError` handler: the one place every unhandled
   * exception from any route -- today's or a future one -- ends up,
   * regardless of which one of this file's ~190 routes threw it. Every
   * route already guards its own session explicitly before doing anything
   * else, so in today's code this mostly can't fire for a session reason;
   * it exists as a backstop against exactly that failure mode for whatever
   * route is added next and forgets to. When the request's own session
   * turns out to be missing/expired, that's treated as the likely cause
   * and answered the same clean way an explicit guard would (redirect to
   * `/app/login?continue=...`) instead of showing "Internal Server
   * Error" -- a session-less request has no state worth preserving, so
   * swallowing the original error here and redirecting is the right
   * trade. A real bug hit by a request with a genuinely valid session
   * still surfaces as a logged 500, unchanged from before.
   */
  private async handleUnhandledError(
    error: unknown,
    c: BookContext,
  ): Promise<Response> {
    console.error("book_error", error instanceof Error ? error.message : String(error));
    if (error instanceof Error && error.stack) console.error(error.stack);
    // Checking the session here is itself best-effort: if that check fails
    // too, fall back to the plain 500 rather than let a second error
    // escape this handler.
    try {
      const session = await this.currentSession(c);
      if (!session) {
        const url = new URL(c.req.url);
        const continueTarget = `${url.pathname}${url.search}`;
        return c.redirect(`/app/login?continue=${encodeURIComponent(continueTarget)}`);
      }
    } catch (sessionCheckError) {
      console.error(
        "book_error_during_error_handling",
        sessionCheckError instanceof Error
          ? sessionCheckError.message
          : String(sessionCheckError),
      );
    }
    return c.text("Internal Server Error", 500);
  }

  /**
   * The single chokepoint every route in this file goes through to read
   * (and, implicitly, to keep alive) the current session: besides the
   * absolute `expires_at` lifetime, a session idle for more than
   * `INACTIVITY_SECONDS` is also treated as expired here, so every one of
   * this app's ~190 routes gets the 1-hour inactivity timeout for free
   * rather than needing its own check. A session that passes both checks
   * has its `last_active_at` touched (throttled -- see
   * `LAST_ACTIVE_TOUCH_THROTTLE_SECONDS`) so normal continued use keeps
   * pushing the inactivity window forward.
   */
  private async currentSession(c: BookContext): Promise<SessionRow | null> {
    const secure = new URL(c.req.url).protocol === "https:";
    const name = sessionCookieName(secure);
    const token = readCookie(c.req.header("cookie") ?? null, name);
    if (!token) return null;
    const hash = await sha256Hex(token);
    const row =
      this.rows<SessionRow>(
        `SELECT token_hash, user_id, expires_at, totp_verified, pending_totp, last_active_at,
                totp_failed_count, totp_locked_until
         FROM gcw_sessions WHERE token_hash = ? LIMIT 1`,
        hash,
      )[0] ?? null;
    if (!row) return null;
    const now = nowIso();
    if (row.expires_at <= now) {
      deleteSession(this.sql, hash);
      return null;
    }
    // A row written before `last_active_at` existed has no value yet --
    // treat that as "active right now" rather than forcing an immediate,
    // migration-triggered logout (see the field's own doc comment). That
    // "now" is only a default for *this* comparison, though: it must still
    // be written back unconditionally below, not left gated behind the
    // throttle check, which -- comparing "now" against "now" -- would never
    // see enough elapsed time to fire and so would never actually backfill
    // the column, leaving it NULL (and the inactivity timeout permanently
    // bypassed for this session) forever.
    const lastActiveMs = row.last_active_at ? epochMsOf(row.last_active_at) : epochMs();
    if (epochMs() - lastActiveMs > INACTIVITY_SECONDS * 1000) {
      deleteSession(this.sql, hash);
      return null;
    }
    if (
      !row.last_active_at ||
      epochMs() - lastActiveMs >= LAST_ACTIVE_TOUCH_THROTTLE_SECONDS * 1000
    ) {
      touchSessionLastActive(this.sql, hash, now);
    }
    return row;
  }

  private async startSession(
    c: BookContext,
    userId: string,
    totpVerified = false,
  ): Promise<void> {
    const secure = new URL(c.req.url).protocol === "https:";
    const token = await newSessionToken();
    const hash = await sha256Hex(token);
    const now = nowIso();
    this.sql.exec(
      `INSERT INTO gcw_sessions
       (token_hash, user_id, expires_at, totp_verified, pending_totp, created_at, last_active_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      hash,
      userId,
      isoAfterSeconds(SESSION_SECONDS),
      totpVerified ? 1 : 0,
      now,
      now,
    );
    c.header("Set-Cookie", sessionCookie(sessionCookieName(secure), token, secure));
  }

  private finishSession(tokenHash: string): void {
    this.sql.exec(
      `UPDATE gcw_sessions
       SET totp_verified = 1, pending_totp = NULL, totp_failed_count = 0, totp_locked_until = NULL
       WHERE token_hash = ?`,
      tokenHash,
    );
  }

  /** The audit actor for a signed-in human web session. */
  private actorForSession(session: SessionRow): AuditActor {
    const user = this.userById(session.user_id);
    return {
      kind: "user",
      userId: session.user_id,
      label: user?.email ?? session.user_id,
    };
  }

  /**
   * The audit actor for an MCP-authenticated request: the calling client
   * (its registered name, falling back to the raw `client_id`) acting on
   * behalf of whichever user approved that OAuth grant -- distinct from
   * `actorForSession` so a `gcw_audit_log` row's `actor_kind` always says
   * which kind of request performed the mutation.
   */
  private actorForMcpToken(userId: string, clientId: string): AuditActor {
    const client = this.rows<{ client_name: string }>(
      "SELECT client_name FROM gcw_oauth_clients WHERE client_id = ? LIMIT 1",
      clientId,
    )[0];
    return {
      kind: "mcp",
      userId,
      clientId,
      label: `${client?.client_name ?? clientId} (MCP)`,
    };
  }

  /**
   * Appends one row to the write-only `gcw_audit_log` trail. This is the
   * only place in `Book` that calls `insertAuditLogEntry` -- every
   * instrumented route/MCP tool goes through this method rather than
   * reaching the data-access function directly, so a given mutation is
   * never logged half-built (missing id/timestamp) and the "never after a
   * failed mutation" rule has exactly one place to hold.
   */
  private logAudit(
    bookId: string,
    actor: AuditActor,
    action: AuditAction,
    description: string,
    refGuid: string | null,
  ): void {
    insertAuditLogEntry(this.sql, {
      id: newGuid(),
      bookId,
      createdAt: nowIso(),
      actor,
      action,
      description,
      refGuid,
    });
  }

  /**
   * Read side for the `/app/audit` page (added in a later PR) and for
   * `internalAuditLog` below: newest-first rows for one book, with
   * optional actor/action/free-text filters.
   */
  private auditLogEntries(options: {
    bookId: string;
    actor?: string;
    action?: string;
    text?: string;
    refGuid?: string;
    limit?: number;
    offset?: number;
  }): AuditLogRow[] {
    const { sql, bindings } = buildAuditLogQuery(options);
    return this.rows<AuditLogRow>(sql, ...bindings);
  }

  private statementImportById(id: string, bookId: string): StatementImportRow | null {
    return (
      this.rows<StatementImportRow>(
        `SELECT id, book_id, target_account_guid, source, original_filename,
                file_path, created_at, committed_at
         FROM gcw_statement_imports
         WHERE id = ? AND book_id = ? LIMIT 1`,
        id,
        bookId,
      )[0] ?? null
    );
  }

  private transactionProvenance(
    transactionGuid: string,
    bookId: string,
  ): TransactionProvenanceRow | null {
    return (
      this.rows<TransactionProvenanceRow>(
        `SELECT book_id, transaction_guid, source_kind, source_label, source_ref,
                statement_import_id, entered_at, entered_by_kind, entered_by_label,
                entered_by_user_id, entered_by_client_id
         FROM gcw_transaction_provenance
         WHERE book_id = ? AND transaction_guid = ? LIMIT 1`,
        bookId,
        transactionGuid,
      )[0] ?? null
    );
  }

  private statementImportMap(bookId: string): Map<string, StatementImportRow> {
    const rows = this.rows<StatementImportRow>(
      `SELECT id, book_id, target_account_guid, source, original_filename,
              file_path, created_at, committed_at
       FROM gcw_statement_imports
       WHERE book_id = ?`,
      bookId,
    );
    return new Map(rows.map((row) => [row.id, row]));
  }

  private transactionProvenanceMapFor(
    bookId: string,
    transactionGuids: readonly string[],
  ): Map<string, TransactionProvenanceRow> {
    const rows = new Map<string, TransactionProvenanceRow>();
    const guids = [...new Set(transactionGuids)];
    for (let start = 0; start < guids.length; start += 80) {
      const chunk = guids.slice(start, start + 80);
      const placeholders = chunk.map(() => "?").join(", ");
      const found = this.rows<TransactionProvenanceRow>(
        `SELECT book_id, transaction_guid, source_kind, source_label, source_ref,
                statement_import_id, entered_at, entered_by_kind, entered_by_label,
                entered_by_user_id, entered_by_client_id
         FROM gcw_transaction_provenance
         WHERE book_id = ? AND transaction_guid IN (${placeholders})`,
        bookId,
        ...chunk,
      );
      for (const row of found) rows.set(row.transaction_guid, row);
    }
    return rows;
  }

  private recordTransactionProvenance(
    bookId: string,
    transactionGuid: string,
    actor: AuditActor,
    source: {
      kind: string;
      label: string;
      ref?: string | null;
      statementImportId?: string | null;
      enteredAt?: string;
    },
  ): void {
    insertTransactionProvenance(this.sql, {
      bookId,
      transactionGuid,
      sourceKind: source.kind,
      sourceLabel: source.label,
      sourceRef: source.ref ?? null,
      statementImportId: source.statementImportId ?? null,
      enteredAt: source.enteredAt ?? nowIso(),
      enteredByKind: actor.kind,
      enteredByLabel: actor.label,
      enteredByUserId: actor.userId,
      enteredByClientId: actor.kind === "mcp" ? actor.clientId : null,
    });
  }

  /**
   * Secret-gated introspection of `gcw_audit_log`, the same trust boundary
   * and bearer-secret convention as `internalProvision` above (anyone
   * holding `PROVISION_SECRET` is already a fully trusted operator). Lets
   * this PR's runtime tests -- and later, ops tooling without a browser
   * session -- read the audit trail before the `/app/audit` page (a later
   * PR) exists. `Book` is a plain class, not a `DurableObject` subclass,
   * so it has no Workers-RPC surface; every cross-boundary read in this
   * app, test or production, goes through `fetch()` like this.
   */
  private internalAuditLog(c: BookContext): Response {
    const secret = this.env.PROVISION_SECRET;
    if (!bearerSecretMatches(c.req.header("authorization"), secret)) {
      return c.text("Forbidden", 403);
    }
    const query = c.req.query();
    const limit = query.limit ? Number(query.limit) : undefined;
    const offset = query.offset ? Number(query.offset) : undefined;
    const rows = this.auditLogEntries({
      bookId: query.book_id || this.currentBookId(c),
      ...(query.actor ? { actor: query.actor } : {}),
      ...(query.action ? { action: query.action } : {}),
      ...(query.text ? { text: query.text } : {}),
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
      ...(offset !== undefined && Number.isFinite(offset) ? { offset } : {}),
    });
    return c.json({ rows });
  }

  private async sessionTokenHash(c: BookContext): Promise<string | null> {
    const secure = new URL(c.req.url).protocol === "https:";
    const token = readCookie(c.req.header("cookie") ?? null, sessionCookieName(secure));
    return token ? sha256Hex(token) : null;
  }

  /** True only on the exact configured public demo tenant host. */
  private isConfiguredDemoHost(c: BookContext): boolean {
    const configured =
      typeof this.env.DEMO_HOST === "string"
        ? this.env.DEMO_HOST.trim().toLowerCase()
        : "";
    return (
      configured !== "" && new URL(c.req.url).hostname.toLowerCase() === configured
    );
  }

  /**
   * One-click demo login: starts a TOTP-verified owner session for the
   * isolated public demo tenant. Rejected on every non-demo host, including
   * every customer tenant, even if someone invokes the route directly there.
   */
  private async demoLogin(c: BookContext): Promise<Response> {
    if (!this.isConfiguredDemoHost(c)) return c.text("Not found", 404);
    const user =
      this.rows<UserRow>(
        "SELECT id, email, name, role, password_hash FROM gcw_users ORDER BY created_at, id LIMIT 1",
      )[0] ?? null;
    if (!user) return c.text("The demo book is not ready yet.", 503);
    await this.startSession(c, user.id, true);
    return c.redirect("/app");
  }

  private loginPage(
    c: BookContext,
    error = "",
    email = "",
    continueTarget = "",
  ): Response {
    const tenantId = c.get("tenantId");
    const bookName = signInBookName(this.activeBook(c).name, tenantId);
    const demo = this.isConfiguredDemoHost(c);
    return c.html(
      page(
        "Sign in",
        `<h1>Sign in</h1>
<p class="muted">Book ${escapeHtml(bookName)}</p>
<details><summary>Show book ID</summary><code>${escapeHtml(tenantId)}</code></details>
${
  demo
    ? `<div class="card"><h2>Try the demo book</h2><p class="muted">No account needed — open the shared sample book and explore Saldima with sample accounts and transactions.</p><a class="button" href="/app/demo">Open the demo book</a></div>`
    : ""
}
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/login">
${continueTarget ? `<input type="hidden" name="continue" value="${escapeHtml(continueTarget)}">` : ""}
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="username" required value="${escapeHtml(email)}">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button>
</form>
<p class="muted"><a href="/app/login/forgot">Forgot password?</a></p>`,
      ),
      200,
    );
  }

  private async login(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const body = await c.req.parseBody();
    const email = formValue(body, "email").toLowerCase();
    const password = formValue(body, "password");
    const continueTarget = oauthContinueTarget(formValue(body, "continue"));

    const ipKey = `ip:${clientIp(c)}`;
    const emailKey = `email:${email}`;
    if (this.loginLocked(ipKey) || this.loginLocked(emailKey)) {
      return this.loginPage(
        c,
        "Too many attempts. Try again later.",
        email,
        continueTarget,
      );
    }

    const user = this.userByEmail(email);
    // Always run one real PBKDF2 computation, known email or not: a dummy
    // hash of the same cost when the email doesn't match any account, so
    // an unauthenticated caller can't learn whether an email has an
    // account from how fast this request fails (see `dummyPasswordHash`
    // in auth.ts). The dummy check's own result is discarded -- it can
    // never be "correct", there's no real password to match.
    let passwordOk: boolean;
    if (user) {
      passwordOk = await verifyPassword(password, user.password_hash);
    } else {
      await verifyPassword(password, await this.dummyLoginHash());
      passwordOk = false;
    }
    if (!user || !passwordOk) {
      this.recordLoginFailure(ipKey);
      this.recordLoginFailure(emailKey);
      return this.loginPage(
        c,
        "Email or password is incorrect.",
        email,
        continueTarget,
      );
    }
    this.clearLoginFailures(ipKey);
    this.clearLoginFailures(emailKey);
    await this.startSession(c, user.id);
    return c.redirect(
      continueTarget
        ? `/app/security/totp?continue=${encodeURIComponent(continueTarget)}`
        : "/app/security/totp",
    );
  }

  /**
   * Memoized per DO instance: the dummy hash itself costs one real PBKDF2
   * computation to build, so computing it fresh on every unknown-email
   * login would make *that* request slower than a real one instead of
   * the same speed. Cached after the first call for this DO's lifetime,
   * matching how a real user's stored hash is computed once (at signup)
   * and merely checked against on every login thereafter.
   */
  private dummyLoginHashPromise: Promise<string> | null = null;
  private dummyLoginHash(): Promise<string> {
    this.dummyLoginHashPromise ??= dummyPasswordHash();
    return this.dummyLoginHashPromise;
  }

  /**
   * Verifies a customer's email/password/TOTP for the universal MCP gateway
   * entirely inside this tenant's own Book DO. No gateway code ever holds
   * password hashes or TOTP secrets. Secret-gated because only the gateway
   * Worker/DO calls it over the in-process DO binding.
   */
  private async internalMcpGatewayAuthenticate(c: BookContext): Promise<Response> {
    if (
      !bearerSecretMatches(c.req.header("authorization"), this.env.PROVISION_SECRET)
    ) {
      return c.text("Forbidden", 403);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const totpCode = typeof body.totpCode === "string" ? body.totpCode.trim() : "";
    if (!email || !password) {
      return c.json({ error: "invalid_credentials" }, 401);
    }
    const host = new URL(c.req.url).hostname.toLowerCase();
    const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
    const ipKey = `ip:${ip}`;
    const emailKey = `email:${email}`;
    const totpKey = `mcp-totp:${email}`;
    if (
      this.loginLocked(ipKey) ||
      this.loginLocked(emailKey) ||
      this.loginLocked(totpKey)
    ) {
      return c.json({ error: "locked" }, 429);
    }
    const user = this.userByEmail(email);
    let passwordOk: boolean;
    if (user) {
      passwordOk = await verifyPassword(password, user.password_hash);
    } else {
      await verifyPassword(password, await this.dummyLoginHash());
      passwordOk = false;
    }
    if (!user || !passwordOk) {
      this.recordLoginFailure(ipKey);
      this.recordLoginFailure(emailKey);
      return c.json({ error: "invalid_credentials" }, 401);
    }
    this.clearLoginFailures(ipKey);
    this.clearLoginFailures(emailKey);
    const reviewerDemo =
      typeof this.env.REVIEWER_DEMO_HOST === "string" &&
      this.env.REVIEWER_DEMO_HOST.toLowerCase() === host;
    if (!reviewerDemo) {
      const credential = this.credential(user.id);
      if (!credential) return c.json({ error: "totp_not_enrolled" }, 409);
      if (!isValidMasterKey(this.env.MASTER_KEY)) {
        return c.text("Server is not configured for TOTP.", 503);
      }
      if (!/^\d{6}$/.test(totpCode)) {
        this.recordLoginFailure(totpKey);
        return c.json({ error: "invalid_totp" }, 401);
      }
      const secret = await decryptTotpSecret(
        this.env.MASTER_KEY,
        c.get("tenantId"),
        credential.secret,
      );
      const matchedCounter = await totpMatchedCounter(secret, totpCode, epochMs());
      const replayed =
        matchedCounter !== null &&
        credential.totp_last_counter !== null &&
        matchedCounter <= credential.totp_last_counter;
      if (matchedCounter === null || replayed) {
        this.recordLoginFailure(totpKey);
        return c.json({ error: "invalid_totp" }, 401);
      }
      this.sql.exec(
        "UPDATE gcw_credentials SET totp_last_counter = ? WHERE user_id = ? AND kind = 'totp'",
        matchedCounter,
        user.id,
      );
      this.clearLoginFailures(totpKey);
    }
    const book = this.rows<{ name: string }>(
      "SELECT name FROM gcw_books ORDER BY created_at, id LIMIT 1",
    )[0];
    return c.json({
      ok: true,
      user: { id: user.id, email: user.email, name: user.name },
      bookName: book?.name ?? "My book",
    });
  }

  /**
   * Gateway-only one-click demo authentication: returns the isolated demo
   * tenant's owner identity without credentials. Double-gated on both the
   * provision secret and this DO's exact configured `DEMO_HOST`, so a
   * misrouted or forged gateway call to any real customer tenant fails 404.
   */
  private internalMcpGatewayDemoAuthenticate(c: BookContext): Response {
    if (
      !bearerSecretMatches(c.req.header("authorization"), this.env.PROVISION_SECRET)
    ) {
      return c.text("Forbidden", 403);
    }
    if (!this.isConfiguredDemoHost(c)) return c.text("Not found", 404);
    const user =
      this.rows<UserRow>(
        "SELECT id, email, name, role, password_hash FROM gcw_users ORDER BY created_at, id LIMIT 1",
      )[0] ?? null;
    if (!user) return c.json({ error: "demo_not_ready" }, 409);
    const book = this.rows<{ name: string }>(
      "SELECT name FROM gcw_books ORDER BY created_at, id LIMIT 1",
    )[0];
    return c.json({
      ok: true,
      user: { id: user.id, email: user.email, name: user.name },
      bookName: book?.name ?? "My book",
    });
  }

  /**
   * Issues a tenant-scoped OAuth token pair for an already-authenticated
   * gateway user. The tenant-side client row uses a deterministic id derived
   * from the gateway's DCR client id, so Settings -> MCP connections lists
   * and revokes each assistant separately and the gateway never holds
   * long-lived tokens.
   */
  private async internalMcpGatewayIssueToken(c: BookContext): Promise<Response> {
    if (
      !bearerSecretMatches(c.req.header("authorization"), this.env.PROVISION_SECRET)
    ) {
      return c.text("Forbidden", 403);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
    const userId = typeof body.userId === "string" ? body.userId : "";
    const clientId =
      typeof body.clientId === "string" ? body.clientId.slice(0, 200) : "";
    const clientName =
      typeof body.clientName === "string" && body.clientName.trim()
        ? body.clientName.trim().slice(0, 200)
        : "Saldima MCP client";
    const scope =
      typeof body.scope === "string" && body.scope.trim()
        ? body.scope.trim().slice(0, 200)
        : "mcp";
    if (!userId || !clientId) return c.json({ error: "invalid_request" }, 400);
    if (!this.userById(userId)) return c.json({ error: "unknown_user" }, 404);
    const existing = this.oauthClientById(clientId);
    if (!existing) {
      const now = nowIso();
      this.sql.exec(
        `INSERT INTO gcw_oauth_clients
         (client_id, client_name, redirect_uris, created_at, authorized_at)
         VALUES (?, ?, ?, ?, ?)`,
        clientId,
        clientName,
        "[]",
        now,
        now,
      );
    } else {
      markOauthClientAuthorized(this.sql, clientId, nowIso());
    }
    return this.issueOauthTokens(c, clientId, userId, scope, null);
  }

  private async oauthUserinfo(c: BookContext): Promise<Response> {
    const match = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
    const token = match?.[1]?.trim() ?? "";
    if (!token) return c.json({ error: "invalid_token" }, 401);
    const tokenHash = await sha256Hex(token);
    const row = this.rows<{ id: string; email: string; name: string }>(
      `SELECT u.id AS id, u.email AS email, u.name AS name
       FROM gcw_oauth_tokens t
       JOIN gcw_users u ON u.id = t.user_id
       WHERE t.access_token_hash = ? AND t.access_expires_at > ?
       LIMIT 1`,
      tokenHash,
      nowIso(),
    )[0];
    if (!row) return c.json({ error: "invalid_token" }, 401);
    return c.json({
      sub: row.id,
      email: row.email,
      email_verified: true,
      name: row.name,
    });
  }

  private async internalProvision(c: BookContext): Promise<Response> {
    const secret = this.env.PROVISION_SECRET;
    if (!bearerSecretMatches(c.req.header("authorization"), secret)) {
      return c.text("Forbidden", 403);
    }
    const body = (await c.req.json()) as { email?: unknown };
    if (
      typeof body.email !== "string" ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)
    ) {
      return c.json({ error: "valid email required" }, 400);
    }
    const token = await newSessionToken();
    const hash = await sha256Hex(token);
    this.sql.exec(
      `INSERT INTO gcw_setup_tokens (token_hash, email, expires_at, created_at)
       VALUES (?, ?, ?, ?)`,
      hash,
      body.email.toLowerCase(),
      isoAfterSeconds(24 * 60 * 60),
      nowIso(),
    );
    return c.json({ token });
  }

  /**
   * A real check-and-set for a book address, fixing a real signup race:
   * `provisionTenant` (provision.ts) used to check `host:<host>` in KV
   * for availability, then write it, as two separate steps -- a KV read
   * that can be stale and a later KV write with no atomicity between
   * them. Two near-simultaneous signups for the same name could both
   * pass the read, both provision a real book, and then race on the
   * write, with the second write silently repointing that address at the
   * second book and orphaning the first owner's -- not cross-tenant data
   * exposure (each book is still only ever reachable from its own
   * caller's own request), but a real lost-access incident for whichever
   * signup lost the race.
   *
   * The fix reuses the one piece of real infrastructure this app already
   * has for "exactly one thing happens at a time": a Durable Object,
   * which Cloudflare guarantees processes one request at a time. Calling
   * this on a *second*, purpose-built identity on the very same `Book`
   * class -- `idFromName("claim:"+host)`, never a real tenant id (those
   * are `randomTenantId()`'s `"tenant-"+32 hex chars`, so the two
   * namespaces can never collide) -- gets a real, serialized
   * check-and-set with no new infrastructure: whichever caller's request
   * reaches this DO instance first wins the claim; every other caller for
   * the same host, ever, gets told who already holds it.
   *
   * This DO instance never serves a real book through any other route;
   * `gcw_host_claims` existing on every ordinary tenant DO too (via
   * `migrate()`) is just this table happening to be declared where every
   * other `gcw_` table is, not a sign this DO is otherwise special.
   */
  private async internalClaimHost(c: BookContext): Promise<Response> {
    const secret = this.env.PROVISION_SECRET;
    if (!bearerSecretMatches(c.req.header("authorization"), secret)) {
      return c.text("Forbidden", 403);
    }
    const body = (await c.req.json()) as { host?: unknown; tenantId?: unknown };
    if (typeof body.host !== "string" || !body.host) {
      return c.json({ error: "host required" }, 400);
    }
    if (typeof body.tenantId !== "string" || !body.tenantId) {
      return c.json({ error: "tenantId required" }, 400);
    }
    const host = body.host;
    const tenantId = body.tenantId;
    // Atomic: `this.sql.exec` runs synchronously within this single
    // request, which Cloudflare already guarantees is the only request
    // this DO instance is processing right now -- no other call to this
    // same method, for this same host, can interleave between the check
    // and the set below.
    this.sql.exec(
      `INSERT INTO gcw_host_claims (id, host, tenant_id, claimed_at)
       SELECT 1, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM gcw_host_claims WHERE id = 1)`,
      host,
      tenantId,
      nowIso(),
    );
    const claim = this.rows<{ tenant_id: string }>(
      "SELECT tenant_id FROM gcw_host_claims WHERE id = 1",
    )[0];
    const claimedBy = claim?.tenant_id ?? tenantId;
    const claimed = claimedBy === tenantId;
    return c.json({ claimed, tenantId: claimedBy }, claimed ? 200 : 409);
  }

  /**
   * Records a Stripe subscription state change pushed by the edge's webhook
   * handler (app.ts's `billingRecorder`). Same bearer-secret gate as
   * `internalProvision`. `applyBillingUpdate` drops out-of-order and
   * would-revive-a-cancellation deliveries, so Stripe's unordered retries
   * can't flip access back and forth. Never touches book data.
   */
  private async internalBilling(c: BookContext): Promise<Response> {
    if (
      !bearerSecretMatches(c.req.header("authorization"), this.env.PROVISION_SECRET)
    ) {
      return c.text("Forbidden", 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    const update = parseBillingUpdate(body);
    if (!update) return c.json({ error: "invalid billing update" }, 400);
    const current = readBillingState(this.sql);
    const next = applyBillingUpdate(current, update);
    if (next) writeBillingState(this.sql, next, nowIso());
    const stored = next ?? current ?? update;
    return c.json({
      applied: next !== null,
      status: stored.status,
      access: subscriptionGrantsAccess(stored.status),
    });
  }

  /**
   * What "access revoked" means for this app: once the tenant's Stripe
   * subscription is no longer in an access-granting status (see
   * `subscriptionGrantsAccess`), every route outside `billingExemptPath`
   * answers 402 -- the app's pages, every mutation, and the MCP/OAuth
   * connector. Nothing is deleted: the encrypted book versions in R2 and
   * every `gcw_` row stay exactly as they were, sign-in, Settings ->
   * Manage billing and every export keep working, and a later
   * reactivation restores access to the same data. A book with no billing
   * record (local dev, self-hosted, pre-billing tenants) is never gated.
   *
   * Only a signed-in, two-factor-verified owner sees the lapsed page; any
   * other visitor falls through to the route's own sign-in redirect, so
   * the book's billing status isn't announced to whoever knows its
   * address. MCP/OAuth requests carry no session cookie and get a JSON
   * 402 instead.
   */
  private async billingGate(c: BookContext): Promise<Response | null> {
    const pathname = new URL(c.req.url).pathname;
    if (billingExemptPath(c.req.method, pathname)) return null;
    const state = readBillingState(this.sql);
    if (!state || subscriptionGrantsAccess(state.status)) return null;
    if (pathname !== "/app" && !pathname.startsWith("/app/")) {
      return c.json(
        {
          error: "subscription_inactive",
          error_description:
            "This book's Saldima subscription isn't active. Sign in on the web to export your data or manage billing.",
        },
        402,
      );
    }
    const session = await this.currentSession(c);
    if (session?.totp_verified !== 1) return null;
    // The quickest way back for the owner who's already standing here
    // locked out: one click, defaulting to the cheaper monthly plan.
    // Settings -> Billing has the full plan choice; this is the win-back
    // shortcut from the page that's actually blocking them.
    const resubscribe = this.env.STRIPE_SECRET_KEY
      ? `<form method="post" action="/app/settings/billing/resubscribe" class="inline"><input type="hidden" name="plan" value="monthly"><button type="submit" class="button">Resubscribe</button></form> `
      : "";
    return c.html(
      page(
        "Subscription inactive",
        `<a class="brand" href="/app/books">Saldima</a>
<h1>This book's subscription isn't active</h1>
<p>Stripe reports this book's Saldima subscription as <strong>${escapeHtml(billingStatusLabel(state.status))}</strong>, so the hosted app is paused.</p>
<div class="card">
<p><strong>Nothing has been deleted.</strong> Every company, account, transaction and receipt is still stored, encrypted, exactly as you left it. You can download a complete .gnucash file of each company &mdash; desktop GnuCash opens it directly &mdash; with or without a subscription.</p>
<div class="actions">${resubscribe}<a class="button" href="/app/export/xml">Download .gnucash file</a> <a class="button secondary" href="/app/books">Choose company</a> <a class="button secondary" href="/app/settings">Manage billing</a></div>
</div>
<form method="post" action="/app/logout" class="form-card"><button type="submit" class="secondary">Sign out</button></form>`,
      ),
      402,
    );
  }

  /**
   * Settings -> Manage billing: a Stripe Customer Portal session for this
   * tenant's linked customer, then a redirect there. Stripe hosts
   * cancelling, plan changes, card updates and invoices; each change
   * returns here as a `customer.subscription.*` webhook. Owner-only by
   * construction (a book has exactly one user, its owner), behind the same
   * same-origin + two-factor session checks as every other POST.
   */
  private async billingPortal(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const state = readBillingState(this.sql);
    const secretKey = this.env.STRIPE_SECRET_KEY;
    if (!state?.customerId || !secretKey) {
      return this.settingsPage(
        c,
        "",
        "",
        "No Stripe subscription is linked to this book, so there's no billing to manage here.",
        409,
      );
    }
    try {
      const portal = await createBillingPortalSession(
        c.env.FETCH ?? fetch,
        secretKey,
        state.customerId,
        `${new URL(c.req.url).origin}/app/settings`,
      );
      return c.redirect(portal.url, 303);
    } catch (error) {
      console.error("stripe_billing_portal_failed", error);
      const message = error instanceof Error ? error.message : String(error);
      return this.settingsPage(
        c,
        "",
        "",
        `Couldn't open the billing page: ${message}`,
        502,
      );
    }
  }

  /**
   * Starts a brand-new subscription Checkout Session for THIS SAME book --
   * reachable from the 402 page (`billingGate`) and Settings -> Billing,
   * the one real way back once a subscription is fully cancelled (Stripe's
   * own Customer Portal can't restart one). Its own hostname goes into
   * `metadata[resubscribeHost]` so `app.ts`'s webhook can resolve the same
   * `host:<host>` -> tenant id mapping that already routes every normal
   * request here, and restore this exact book on `checkout.session.
   * completed`, through the same code every Checkout Session completes
   * through -- never a new book, a new `gcw_billing` row, or (when one is
   * already on record) a second Stripe customer. Same same-origin +
   * two-factor session gate as `billingPortal`.
   */
  private async resubscribeCheckout(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const user = this.userById(session.user_id);
    if (!user) return c.redirect("/app/login");
    const secretKey = this.env.STRIPE_SECRET_KEY;
    const priceMonthly = this.env.STRIPE_PRICE_MONTHLY;
    const priceYearly = this.env.STRIPE_PRICE_YEARLY;
    if (!secretKey || !priceMonthly || !priceYearly) {
      return this.settingsPage(c, "", "", "Billing is not configured yet.", 503);
    }
    const body = await c.req.parseBody();
    const plan: SignupPlan =
      formValue(body, "plan") === "monthly" ? "monthly" : "yearly";
    const state = readBillingState(this.sql);
    try {
      const url = new URL(c.req.url);
      const checkout = await createResubscribeCheckout(
        c.env.FETCH ?? fetch,
        secretKey,
        {
          // The book's own real hostname, not `c.get("tenantId")`: that is
          // this DO's own internal self id, never the string `app.ts`
          // hashes through `idFromName()` to address a tenant (see
          // `ResubscribeInput`'s doc comment in billing.ts).
          host: url.hostname.toLowerCase(),
          customerId: state?.customerId ?? null,
          email: user.email,
          plan,
        },
        url.origin,
        { monthly: priceMonthly, yearly: priceYearly },
      );
      return c.redirect(checkout.url, 303);
    } catch (error) {
      console.error("stripe_resubscribe_checkout_failed", error);
      const message = error instanceof Error ? error.message : String(error);
      return this.settingsPage(c, "", "", `Could not start checkout: ${message}`, 502);
    }
  }

  /** The Settings page's Billing card (empty for a self-hosted, Stripe-less book). */
  private billingSection(billingError: string): string {
    const state = readBillingState(this.sql);
    const stripeConfigured = Boolean(this.env.STRIPE_SECRET_KEY);
    const error = billingError
      ? `<p class="error">${escapeHtml(billingError)}</p>`
      : "";
    if (!state) {
      if (!stripeConfigured && !billingError) return "";
      return `<section class="card form-card"><h2>Billing</h2>${error}
<p class="muted">No Stripe subscription is linked to this book.</p></section>`;
    }
    let summary: string;
    let resubscribe = "";
    if (!subscriptionGrantsAccess(state.status)) {
      const ended =
        state.status === "canceled" || state.status === "incomplete_expired";
      summary = `<p class="error">${
        ended
          ? "Your subscription has ended."
          : `Your subscription isn't active (${escapeHtml(billingStatusLabel(state.status))}).`
      } The hosted app is paused, but nothing has been deleted: you can still <a href="/app/export/xml">download a full .gnucash file</a> of each company any time.</p>`;
      if (stripeConfigured) {
        resubscribe = `<form method="post" action="/app/settings/billing/resubscribe">
<label for="resubscribe-plan">Plan</label>
<select id="resubscribe-plan" name="plan"><option value="yearly">$50/year — 2 months free</option><option value="monthly">$5/month</option></select>
<button type="submit">Resubscribe</button>
</form>`;
      }
    } else if (state.status === "past_due") {
      summary = `<p class="error">Your last payment failed. Stripe will retry it; update your card under Manage billing to keep using Saldima.</p>`;
    } else if (state.cancelAt !== null) {
      summary = `<p>Your subscription is set to end on ${escapeHtml(isoFromEpochMs(state.cancelAt * 1000).slice(0, 10))}. You can keep using Saldima until then, and your data stays exportable afterwards.</p>`;
    } else if (state.cancelAtPeriodEnd) {
      summary = `<p>Your subscription is set to end when the current billing period closes. Your data stays exportable afterwards.</p>`;
    } else {
      summary = `<p>Your subscription is ${state.status === "trialing" ? "in its trial period" : "active"}.</p>`;
    }
    const manage =
      state.customerId && stripeConfigured
        ? `<form method="post" action="/app/settings/billing/portal"><button type="submit" class="secondary">Manage billing</button></form>
<p class="muted">Opens Stripe's secure billing page, where you can update your card, see invoices, or cancel. Cancelling pauses the hosted app once the subscription ends; your data is never deleted and stays exportable.</p>`
        : "";
    return `<section class="card form-card"><h2>Billing</h2>${error}${summary}${resubscribe}${manage}</section>`;
  }

  /** A one-line, app-wide notice while billing needs the owner's attention. */
  private billingBanner(): string {
    const state = readBillingState(this.sql);
    if (!state) return "";
    if (state.status === "past_due") {
      return `<p class="error" role="status">Your last payment failed. <a href="/app/settings">Update your card in Settings &rarr; Billing</a> to keep using Saldima.</p>`;
    }
    if (!subscriptionGrantsAccess(state.status)) {
      return `<p class="error" role="status">This book's subscription isn't active. <a href="/app/export/xml">Download your .gnucash file</a> or <a href="/app/settings">manage billing</a>.</p>`;
    }
    return "";
  }

  private async setupTokenFor(raw: string): Promise<SetupTokenRow | null> {
    if (!raw) return null;
    const hash = await sha256Hex(raw);
    const row =
      this.rows<SetupTokenRow>(
        `SELECT token_hash, email, expires_at FROM gcw_setup_tokens
         WHERE token_hash = ? LIMIT 1`,
        hash,
      )[0] ?? null;
    if (!row) return null;
    if (row.expires_at <= nowIso()) {
      deleteSetupToken(this.sql, hash);
      return null;
    }
    return row;
  }

  private async setupPage(
    c: BookContext,
    error = "",
    incomingToken = "",
  ): Promise<Response> {
    if (this.userCount() > 0) return c.text("Not found", 404);
    const record = await this.setupTokenFor(incomingToken);
    const allowed =
      record !== null ||
      Boolean(this.env.SETUP_TOKEN) ||
      this.env.ENVIRONMENT === "local";
    if (!allowed) return c.text("Not found", 404);
    const tokenField = record
      ? `<input type="hidden" name="token" value="${escapeHtml(incomingToken)}">`
      : this.env.SETUP_TOKEN
        ? `<label for="token">Setup token</label>
<input id="token" name="token" type="password" autocomplete="one-time-code" required>`
        : "";
    return c.html(
      page(
        "Set up",
        `<h1>Set up this book</h1>
<p class="muted">Create the owner account for ${escapeHtml(c.get("tenantId"))}.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/setup">
${tokenField}
<label for="template">Chart of accounts</label>
<select id="template" name="template">
${TEMPLATE_IDS.map((id) => `<option value="${id}">${escapeHtml(templateById(id).name)}</option>`).join("")}
</select>
<label for="name">Name</label>
<input id="name" name="name" type="text" autocomplete="name" required>
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="username" required value="${escapeHtml(record?.email ?? "")}"${record ? " readonly" : ""}>
<label for="password">Password (at least ${MIN_PASSWORD_LENGTH} characters)</label>
<input id="password" name="password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required>
<button type="submit">Create owner</button>
</form>`,
      ),
      200,
    );
  }

  private async setup(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    if (this.userCount() > 0) return c.text("Not found", 404);
    const body = await c.req.parseBody();
    const rawToken = formValue(body, "token");
    const record = await this.setupTokenFor(rawToken);
    const envTokenOk =
      Boolean(this.env.SETUP_TOKEN) &&
      timingSafeStringEqual(rawToken, this.env.SETUP_TOKEN ?? "");
    if (!record && !envTokenOk && this.env.ENVIRONMENT !== "local") {
      return record
        ? this.setupPage(c, "The setup token is invalid.")
        : c.text("Not found", 404);
    }
    if (this.env.SETUP_TOKEN && !record && !envTokenOk) {
      return this.setupPage(c, "The setup token is incorrect.");
    }
    const name = formValue(body, "name");
    const email = (record?.email ?? formValue(body, "email")).toLowerCase();
    const password = formValue(body, "password");
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return this.setupPage(c, "Enter a name and a valid email address.");
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return this.setupPage(
        c,
        `Use at least ${MIN_PASSWORD_LENGTH} characters for the password.`,
      );
    }
    const userId = newGuid();
    this.sql.exec(
      `INSERT INTO gcw_users (id, email, name, role, password_hash, created_at)
       VALUES (?, ?, ?, 'owner', ?, ?)`,
      userId,
      email,
      name,
      await hashPassword(password),
      nowIso(),
    );
    const template = templateById(formValue(body, "template"));
    const bookId = c.get("bookId");
    await this.seedAccounts(template, bookId);
    this.sql.exec(
      "UPDATE gcw_books SET template_id = ? WHERE id = ?",
      template.id,
      bookId,
    );
    if (record) deleteSetupToken(this.sql, record.token_hash);
    await this.startSession(c, userId);
    return c.redirect("/app/security/totp");
  }

  private async totpPage(
    c: BookContext,
    error = "",
    continueTarget = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) {
      return c.redirect(
        continueTarget
          ? `/app/login?continue=${encodeURIComponent(continueTarget)}`
          : "/app/login",
      );
    }
    if (session.totp_verified === 1) return c.redirect(continueTarget || "/app/books");
    if (!isValidMasterKey(this.env.MASTER_KEY))
      return c.text("Server is not configured for TOTP.", 503);

    const credential = this.credential(session.user_id);
    let setupBlock = "";
    if (!credential) {
      let encrypted = session.pending_totp;
      let secret: string;
      if (encrypted) {
        secret = await decryptTotpSecret(
          this.env.MASTER_KEY,
          c.get("tenantId"),
          encrypted,
        );
      } else {
        secret = newTotpSecret();
        encrypted = await encryptTotpSecret(
          this.env.MASTER_KEY,
          c.get("tenantId"),
          secret,
        );
        this.sql.exec(
          "UPDATE gcw_sessions SET pending_totp = ? WHERE token_hash = ?",
          encrypted,
          session.token_hash,
        );
      }
      const user = this.userById(session.user_id);
      const uri = totpUri(secret, user?.email ?? "owner");
      setupBlock = `<p>Scan this with your authenticator app:</p>
<div class="qr" data-qr>${totpQrSvg(uri)}</div>
<details><summary>Can't scan? Show the secret</summary><code data-secret="${escapeHtml(secret)}">${escapeHtml(secret)}</code></details>
<p class="muted"><a href="${escapeHtml(uri)}">Open in authenticator</a></p>`;
    }

    return c.html(
      page(
        credential ? "Two-factor code" : "Set up two-factor",
        `<h1>${credential ? "Two-factor code" : "Set up two-factor"}</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${setupBlock}
<form method="post" action="/app/security/totp">
${continueTarget ? `<input type="hidden" name="continue" value="${escapeHtml(continueTarget)}">` : ""}
<label for="code">6-digit code</label>
<input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required>
<button type="submit">${credential ? "Verify" : "Enable two-factor"}</button>
</form>
${
  credential
    ? `<p class="muted"><a href="/app/security/totp/reset${continueTarget ? `?continue=${encodeURIComponent(continueTarget)}` : ""}">Lost access to your authenticator?</a></p>`
    : ""
}`,
      ),
      200,
    );
  }

  private async totp(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const body = await c.req.parseBody();
    const continueTarget = oauthContinueTarget(formValue(body, "continue"));
    const session = await this.currentSession(c);
    if (!session) {
      return c.redirect(
        continueTarget
          ? `/app/login?continue=${encodeURIComponent(continueTarget)}`
          : "/app/login",
      );
    }
    if (session.totp_verified === 1) return c.redirect(continueTarget || "/app/books");
    if (!isValidMasterKey(this.env.MASTER_KEY))
      return c.text("Server is not configured for TOTP.", 503);

    if (session.totp_locked_until && session.totp_locked_until > nowIso()) {
      return this.totpPage(
        c,
        "Too many incorrect codes. Try again later.",
        continueTarget,
      );
    }

    const code = formValue(body, "code");
    const credential = this.credential(session.user_id);
    let secret: string;
    if (credential) {
      secret = await decryptTotpSecret(
        this.env.MASTER_KEY,
        c.get("tenantId"),
        credential.secret,
      );
    } else {
      if (!session.pending_totp) return c.redirect("/app/security/totp");
      secret = await decryptTotpSecret(
        this.env.MASTER_KEY,
        c.get("tenantId"),
        session.pending_totp,
      );
    }

    // `totpMatchedCounter` (unlike a plain boolean verify) says *which*
    // 30-second step the code matched, so a code already accepted once for
    // this credential -- at this counter or an earlier one -- can be
    // rejected as a replay even though RFC 6238's own ±1-step window would
    // otherwise still consider it valid for up to ~90 seconds after first
    // use. There's nothing to replay-check during enrollment (no
    // credential/prior counter exists yet for this user).
    const matchedCounter = await totpMatchedCounter(secret, code, epochMs());
    const replayed =
      matchedCounter !== null &&
      credential !== null &&
      credential.totp_last_counter !== null &&
      matchedCounter <= credential.totp_last_counter;

    if (matchedCounter === null || replayed) {
      this.recordTotpFailure(session);
      return this.totpPage(
        c,
        "That code is not valid. Try the next one.",
        continueTarget,
      );
    }

    if (!credential) {
      this.sql.exec(
        `INSERT INTO gcw_credentials (id, user_id, kind, secret, created_at, totp_last_counter)
         VALUES (?, ?, 'totp', ?, ?, ?)`,
        newGuid(),
        session.user_id,
        await encryptTotpSecret(this.env.MASTER_KEY, c.get("tenantId"), secret),
        nowIso(),
        matchedCounter,
      );
    } else {
      this.sql.exec(
        "UPDATE gcw_credentials SET totp_last_counter = ? WHERE user_id = ? AND kind = 'totp'",
        matchedCounter,
        session.user_id,
      );
    }
    this.finishSession(session.token_hash);
    return c.redirect(continueTarget || "/app/books");
  }

  /**
   * Records one wrong or replayed TOTP attempt against this session,
   * locking out further attempts on it for `TOTP_LOCKOUT_SECONDS` once
   * `TOTP_MAX_CONSECUTIVE_FAILURES` consecutive failures accumulate. A
   * triggered lockout resets the counter, so the cooldown is measured from
   * the triggering attempt rather than extended by every attempt made
   * while already locked out.
   */
  private recordTotpFailure(session: SessionRow): void {
    const nextCount = session.totp_failed_count + 1;
    if (nextCount >= TOTP_MAX_CONSECUTIVE_FAILURES) {
      this.sql.exec(
        "UPDATE gcw_sessions SET totp_failed_count = 0, totp_locked_until = ? WHERE token_hash = ?",
        isoAfterSeconds(TOTP_LOCKOUT_SECONDS),
        session.token_hash,
      );
    } else {
      this.sql.exec(
        "UPDATE gcw_sessions SET totp_failed_count = ? WHERE token_hash = ?",
        nextCount,
        session.token_hash,
      );
    }
  }

  private loginAttemptRow(bucketKey: string): LoginAttemptRow | null {
    return (
      this.rows<LoginAttemptRow>(
        "SELECT bucket_key, failed_count, locked_until FROM gcw_login_attempts WHERE bucket_key = ? LIMIT 1",
        bucketKey,
      )[0] ?? null
    );
  }

  /** True while `bucketKey` is currently within a triggered lockout window. */
  private loginLocked(bucketKey: string): boolean {
    const row = this.loginAttemptRow(bucketKey);
    return Boolean(row?.locked_until && row.locked_until > nowIso());
  }

  /**
   * Records one failed login attempt against `bucketKey` (an `ip:...` or
   * `email:...` bucket -- see `login()`), locking it out for
   * `LOGIN_LOCKOUT_SECONDS` once `LOGIN_MAX_CONSECUTIVE_FAILURES`
   * consecutive failures accumulate. Same shape as `recordTotpFailure`,
   * but upserts since a bucket's row may not exist yet on its first
   * failure.
   */
  private recordLoginFailure(bucketKey: string): void {
    const existing = this.loginAttemptRow(bucketKey);
    const nextCount = (existing?.failed_count ?? 0) + 1;
    if (nextCount >= LOGIN_MAX_CONSECUTIVE_FAILURES) {
      this.sql.exec(
        `INSERT INTO gcw_login_attempts (bucket_key, failed_count, locked_until)
         VALUES (?, 0, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET failed_count = 0, locked_until = excluded.locked_until`,
        bucketKey,
        isoAfterSeconds(LOGIN_LOCKOUT_SECONDS),
      );
    } else {
      this.sql.exec(
        `INSERT INTO gcw_login_attempts (bucket_key, failed_count, locked_until)
         VALUES (?, ?, NULL)
         ON CONFLICT(bucket_key) DO UPDATE SET failed_count = excluded.failed_count, locked_until = NULL`,
        bucketKey,
        nextCount,
      );
    }
  }

  /** Clears any accumulated failures for `bucketKey` on a successful login. */
  private clearLoginFailures(bucketKey: string): void {
    deleteLoginAttempts(this.sql, bucketKey);
  }

  private totpResetAttemptRow(userId: string): TotpResetAttemptRow | null {
    return (
      this.rows<TotpResetAttemptRow>(
        "SELECT user_id, window_started_at, request_count FROM gcw_totp_reset_attempts WHERE user_id = ? LIMIT 1",
        userId,
      )[0] ?? null
    );
  }

  private totpResetTokenRow(tokenHash: string): TotpResetTokenRow | null {
    return (
      this.rows<TotpResetTokenRow>(
        "SELECT token_hash, user_id, expires_at, used_at FROM gcw_totp_resets WHERE token_hash = ? LIMIT 1",
        tokenHash,
      )[0] ?? null
    );
  }

  /** Reuses the same `sendSmtpEmail` transport app.ts's provisioning flow
   * uses, wrapped in the `TotpResetEmailPort` shape -- undefined (not an
   * error) when this deployment has no SMTP configured. */
  private totpResetEmailPort(): TotpResetEmailPort | undefined {
    const host = this.env.SMTP_HOST;
    const user = this.env.SMTP_USER;
    const pass = this.env.SMTP_PASS;
    if (!host || !user || !pass) return undefined;
    const port = Number(this.env.SMTP_PORT ?? "587");
    const from = this.env.FROM_EMAIL ?? user;
    return {
      send: (message) => sendSmtpEmail({ host, port, user, pass, from }, message),
    };
  }

  private totpResetDeps(): TotpResetDeps {
    return {
      store: {
        getUser: async (userId) => {
          const user = this.userById(userId);
          return user
            ? { id: user.id, email: user.email, passwordHash: user.password_hash }
            : null;
        },
        getAttempt: async (userId) => {
          const row = this.totpResetAttemptRow(userId);
          return row
            ? { windowStartedAt: row.window_started_at, count: row.request_count }
            : null;
        },
        setAttempt: async (userId, attempt) => {
          upsertTotpResetAttempt(
            this.sql,
            userId,
            attempt.windowStartedAt,
            attempt.count,
          );
        },
        createToken: async (token) => {
          insertTotpResetToken(
            this.sql,
            token.tokenHash,
            token.userId,
            token.expiresAt,
            nowIso(),
          );
        },
        getToken: async (tokenHash) => {
          const row = this.totpResetTokenRow(tokenHash);
          return row
            ? {
                tokenHash: row.token_hash,
                userId: row.user_id,
                expiresAt: row.expires_at,
                usedAt: row.used_at,
              }
            : null;
        },
        markTokenUsed: async (tokenHash, usedAt) => {
          markTotpResetTokenUsed(this.sql, tokenHash, usedAt);
        },
        clearTotpCredential: async (userId) => {
          clearTotpCredential(this.sql, userId);
        },
      },
      email: this.totpResetEmailPort(),
      now: nowIso,
    };
  }

  private async totpResetPage(
    c: BookContext,
    error = "",
    continueTarget = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) {
      return c.redirect(
        continueTarget
          ? `/app/login?continue=${encodeURIComponent(continueTarget)}`
          : "/app/login",
      );
    }
    if (session.totp_verified === 1) return c.redirect(continueTarget || "/app/books");
    // Nothing to reset during first-time enrollment -- that flow already
    // lets the session holder mint a fresh secret without a password replay.
    if (!this.credential(session.user_id)) return c.redirect("/app/security/totp");

    return c.html(
      page(
        "Reset two-factor authentication",
        `<h1>Reset two-factor authentication</h1>
<p>Enter your password and we'll email a link to reset two-factor authentication on this account. The link lets you remove your current authenticator so you can enrol a new one.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/security/totp/reset">
${continueTarget ? `<input type="hidden" name="continue" value="${escapeHtml(continueTarget)}">` : ""}
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Send reset link</button>
</form>
<p class="muted"><a href="/app/security/totp${continueTarget ? `?continue=${encodeURIComponent(continueTarget)}` : ""}">Back to two-factor code</a></p>`,
      ),
      200,
    );
  }

  private async totpResetRequest(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const body = await c.req.parseBody();
    const continueTarget = oauthContinueTarget(formValue(body, "continue"));
    const session = await this.currentSession(c);
    if (!session) {
      return c.redirect(
        continueTarget
          ? `/app/login?continue=${encodeURIComponent(continueTarget)}`
          : "/app/login",
      );
    }
    if (session.totp_verified === 1) return c.redirect(continueTarget || "/app/books");
    if (!this.credential(session.user_id)) return c.redirect("/app/security/totp");

    const password = formValue(body, "password");
    const origin = new URL(c.req.url).origin;
    const outcome = await requestTotpReset(
      this.totpResetDeps(),
      session.user_id,
      password,
      (rawToken) => {
        const query = new URLSearchParams({ token: rawToken });
        if (continueTarget) query.set("continue", continueTarget);
        return `${origin}/app/security/totp/reset/confirm?${query.toString()}`;
      },
    );
    if (outcome === "rate-limited") {
      return this.totpResetPage(
        c,
        "Too many reset requests. Try again later.",
        continueTarget,
      );
    }
    if (outcome === "wrong-password") {
      return this.totpResetPage(c, "That password is incorrect.", continueTarget);
    }
    return c.html(
      page(
        "Check your email",
        `<h1>Check your email</h1>
<p>If that password was correct, we've sent a link to the email on this account. It expires in 20 minutes and can only be used once.</p>
<p class="muted"><a href="/app/security/totp${continueTarget ? `?continue=${encodeURIComponent(continueTarget)}` : ""}">Back to two-factor code</a></p>`,
      ),
      200,
    );
  }

  private totpResetConfirmPage(
    c: BookContext,
    token: string,
    error = "",
    continueTarget = "",
  ): Response {
    if (!token) return c.text("Not found", 404);
    return c.html(
      page(
        "Confirm two-factor reset",
        `<h1>Confirm two-factor reset</h1>
<p>Enter your password to remove your current authenticator. You'll set up a new one next.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/security/totp/reset/confirm">
<input type="hidden" name="token" value="${escapeHtml(token)}">
${continueTarget ? `<input type="hidden" name="continue" value="${escapeHtml(continueTarget)}">` : ""}
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Reset two-factor authentication</button>
</form>`,
      ),
      200,
    );
  }

  private async totpResetConfirm(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const body = await c.req.parseBody();
    const token = formValue(body, "token");
    const continueTarget = oauthContinueTarget(formValue(body, "continue"));
    const password = formValue(body, "password");
    if (!token) return c.text("Not found", 404);

    const outcome = await confirmTotpReset(this.totpResetDeps(), token, password);
    if (outcome === "invalid-token") {
      return c.html(
        page(
          "Reset link invalid",
          `<h1>This reset link is no longer valid</h1>
<p>It may have expired or already been used.</p>
<p class="muted"><a href="/app/security/totp/reset${continueTarget ? `?continue=${encodeURIComponent(continueTarget)}` : ""}">Request a new one</a></p>`,
        ),
        400,
      );
    }
    if (outcome === "wrong-password") {
      return this.totpResetConfirmPage(
        c,
        token,
        "That password is incorrect.",
        continueTarget,
      );
    }
    return c.html(
      page(
        "Two-factor authentication reset",
        `<h1>Two-factor authentication reset</h1>
<p>Your authenticator has been removed. <a href="/app/login${continueTarget ? `?continue=${encodeURIComponent(continueTarget)}` : ""}">Sign in</a> to set up a new one.</p>`,
      ),
      200,
    );
  }

  /** Reuses the same SMTP transport totp-reset's own email port uses. */
  private passwordResetEmailPort(): PasswordResetEmailPort | undefined {
    const host = this.env.SMTP_HOST;
    const user = this.env.SMTP_USER;
    const pass = this.env.SMTP_PASS;
    if (!host || !user || !pass) return undefined;
    const port = Number(this.env.SMTP_PORT ?? "587");
    const from = this.env.FROM_EMAIL ?? user;
    return {
      send: (message) => sendSmtpEmail({ host, port, user, pass, from }, message),
    };
  }

  private passwordResetAttemptRow(
    emailKeyHash: string,
  ): PasswordResetAttemptRow | null {
    return (
      this.rows<PasswordResetAttemptRow>(
        "SELECT email_key_hash, window_started_at, request_count FROM gcw_password_reset_attempts WHERE email_key_hash = ? LIMIT 1",
        emailKeyHash,
      )[0] ?? null
    );
  }

  private passwordResetTokenRow(tokenHash: string): PasswordResetTokenRow | null {
    return (
      this.rows<PasswordResetTokenRow>(
        "SELECT token_hash, user_id, expires_at, used_at FROM gcw_password_resets WHERE token_hash = ? LIMIT 1",
        tokenHash,
      )[0] ?? null
    );
  }

  private passwordResetDeps(): PasswordResetDeps {
    return {
      store: {
        getUserByEmail: async (email) => {
          const user = this.userByEmail(email);
          return user ? { id: user.id, email: user.email } : null;
        },
        // Keyed by a hash of the submitted email itself, never a user id --
        // see password-reset.ts's file doc comment for why the limiter must
        // behave identically whether or not the email matches an account.
        getAttempt: async (emailKey) => {
          const hash = await sha256Hex(emailKey);
          const row = this.passwordResetAttemptRow(hash);
          return row
            ? { windowStartedAt: row.window_started_at, count: row.request_count }
            : null;
        },
        setAttempt: async (emailKey, attempt) => {
          const hash = await sha256Hex(emailKey);
          upsertPasswordResetAttempt(
            this.sql,
            hash,
            attempt.windowStartedAt,
            attempt.count,
          );
        },
        createToken: async (token) => {
          insertPasswordResetToken(
            this.sql,
            token.tokenHash,
            token.userId,
            token.expiresAt,
            nowIso(),
          );
        },
        getToken: async (tokenHash) => {
          const row = this.passwordResetTokenRow(tokenHash);
          return row
            ? {
                tokenHash: row.token_hash,
                userId: row.user_id,
                expiresAt: row.expires_at,
                usedAt: row.used_at,
              }
            : null;
        },
        markTokenUsed: async (tokenHash, usedAt) => {
          markPasswordResetTokenUsed(this.sql, tokenHash, usedAt);
        },
        setPasswordHash: async (userId, passwordHash) => {
          setUserPasswordHash(this.sql, userId, passwordHash);
        },
        invalidateAllSessions: async (userId) => {
          deleteAllSessionsForUser(this.sql, userId);
        },
      },
      email: this.passwordResetEmailPort(),
      now: nowIso,
    };
  }

  private loginForgotPage(
    c: BookContext,
    error = "",
    notice = "",
    email = "",
  ): Response {
    return c.html(
      page(
        "Forgot password",
        `<h1>Forgot password</h1>
<p>Enter your account's email. If it matches, we'll send a link to set a new password. The link expires in 20 minutes and works only once.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ""}
<form method="post" action="/app/login/forgot">
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="username" required value="${escapeHtml(email)}">
<button type="submit">Send reset link</button>
</form>
<p class="muted"><a href="/app/login">Back to sign in</a></p>`,
      ),
      200,
    );
  }

  private async loginForgotRequest(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const body = await c.req.parseBody();
    const email = formValue(body, "email");
    if (!email) return this.loginForgotPage(c, "Enter an email address.");
    const origin = new URL(c.req.url).origin;
    const outcome = await requestPasswordReset(
      this.passwordResetDeps(),
      email,
      (rawToken) =>
        `${origin}/app/login/forgot/confirm?${new URLSearchParams({ token: rawToken }).toString()}`,
    );
    if (outcome === "rate-limited") {
      // Rate-limited purely by the submitted email string (see
      // passwordResetDeps' getAttempt/setAttempt above), so showing this
      // outcome never reveals whether `email` is a real account.
      return this.loginForgotPage(
        c,
        "Too many reset requests. Try again later.",
        "",
        email,
      );
    }
    // Identical response whether or not `email` matched a real account.
    return this.loginForgotPage(
      c,
      "",
      "If that email matches an account, we've sent a link to reset the password. It expires in 20 minutes and can only be used once.",
    );
  }

  private loginForgotConfirmPage(c: BookContext, token: string, error = ""): Response {
    if (!token) return c.text("Not found", 404);
    return c.html(
      page(
        "Set a new password",
        `<h1>Set a new password</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/login/forgot/confirm">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<label for="new-password">New password (at least ${MIN_PASSWORD_LENGTH} characters)</label>
<input id="new-password" name="new_password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required>
<label for="confirm-password">Confirm new password</label>
<input id="confirm-password" name="confirm_password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required>
<button type="submit">Set new password</button>
</form>`,
      ),
      200,
    );
  }

  private async loginForgotConfirm(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const body = await c.req.parseBody();
    const token = formValue(body, "token");
    const newPassword = formValue(body, "new_password");
    const confirmPassword = formValue(body, "confirm_password");
    if (!token) return c.text("Not found", 404);

    const outcome = await confirmPasswordReset(
      this.passwordResetDeps(),
      token,
      newPassword,
      confirmPassword,
    );
    if (outcome === "invalid-token") {
      return c.html(
        page(
          "Reset link invalid",
          `<h1>This reset link is no longer valid</h1>
<p>It may have expired or already been used.</p>
<p class="muted"><a href="/app/login/forgot">Request a new one</a></p>`,
        ),
        400,
      );
    }
    if (outcome === "password-too-short") {
      return this.loginForgotConfirmPage(
        c,
        token,
        `Use at least ${MIN_PASSWORD_LENGTH} characters for the new password.`,
      );
    }
    if (outcome === "password-mismatch") {
      return this.loginForgotConfirmPage(
        c,
        token,
        "New password and confirmation don't match.",
      );
    }
    // No `logAudit` call here, by design, matching `totpResetConfirm`'s own
    // convention just above: there is no human session to supply an
    // `AuditActor` for a pre-auth recovery flow, so `gcw_password_resets`'
    // never-deleted rows (used_at marks completion) are themselves the
    // audit trail, the same way `gcw_totp_resets` is for 2FA recovery.
    return c.html(
      page(
        "Password reset",
        `<h1>Password reset</h1>
<p>Your password has been changed, and every session on this account has been signed out. <a href="/app/login">Sign in</a> with your new password.</p>`,
      ),
      200,
    );
  }

  private oauthClientById(clientId: string): OauthClient | null {
    const row = this.rows<OauthClientRow>(
      "SELECT client_id, client_name, redirect_uris FROM gcw_oauth_clients WHERE client_id = ? LIMIT 1",
      clientId,
    )[0];
    if (!row) return null;
    let redirectUris: string[];
    try {
      redirectUris = JSON.parse(row.redirect_uris) as string[];
    } catch {
      redirectUris = [];
    }
    return { client_id: row.client_id, client_name: row.client_name, redirectUris };
  }

  private oauthAuthorizationServerMetadata(c: BookContext): Response {
    const origin = new URL(c.req.url).origin;
    return c.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  }

  private oauthProtectedResourceMetadata(c: BookContext): Response {
    const origin = new URL(c.req.url).origin;
    return c.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
    });
  }

  private async oauthAuthorizePage(c: BookContext): Promise<Response> {
    const responseType = c.req.query("response_type") ?? "";
    const clientId = c.req.query("client_id") ?? "";
    const redirectUri = c.req.query("redirect_uri") ?? "";
    const scope = c.req.query("scope") || "mcp";
    const state = c.req.query("state") ?? "";
    const codeChallenge = c.req.query("code_challenge") ?? "";
    const codeChallengeMethod = c.req.query("code_challenge_method") ?? "";
    const resource = c.req.query("resource") ?? "";

    const client = this.oauthClientById(clientId);
    if (!client?.redirectUris.includes(redirectUri)) {
      return c.text(
        "Unknown MCP client or redirect address. Reconnect from your MCP client.",
        400,
      );
    }
    if (responseType !== "code") {
      const redirect = oauthErrorRedirect(
        redirectUri,
        "unsupported_response_type",
        state || null,
      );
      return redirect
        ? c.redirect(redirect)
        : c.text("Unsupported response_type.", 400);
    }
    if (codeChallengeMethod !== "S256" || !codeChallenge) {
      const redirect = oauthErrorRedirect(
        redirectUri,
        "invalid_request",
        state || null,
        "PKCE with S256 is required.",
      );
      return redirect
        ? c.redirect(redirect)
        : c.text("PKCE with S256 is required.", 400);
    }
    const resourceUrl = `${new URL(c.req.url).origin}/mcp`;
    if (resource && resource !== resourceUrl) {
      const redirect = oauthErrorRedirect(redirectUri, "invalid_target", state || null);
      return redirect ? c.redirect(redirect) : c.text("Unknown resource.", 400);
    }

    const session = await this.currentSession(c);
    if (session?.totp_verified !== 1) {
      const continueTarget = `/oauth/authorize${new URL(c.req.url).search}`;
      return c.redirect(`/app/login?continue=${encodeURIComponent(continueTarget)}`);
    }

    const handle = await newSessionToken();
    const handleHash = await sha256Hex(handle);
    this.sql.exec(
      `INSERT INTO gcw_oauth_pending_authorizations
       (handle_hash, client_id, redirect_uri, scope, state, code_challenge, user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      handleHash,
      clientId,
      redirectUri,
      scope,
      state || null,
      codeChallenge,
      session.user_id,
      isoAfterSeconds(OAUTH_PENDING_AUTHORIZATION_SECONDS),
      nowIso(),
    );

    return c.html(
      page(
        "Approve MCP access",
        oauthConsentBody(client.client_name, scope, redirectUri, handle),
      ),
      200,
    );
  }

  private async oauthAuthorizeDecision(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (session?.totp_verified !== 1) return c.redirect("/app/login");

    const body = await c.req.parseBody();
    const handle = formValue(body, "handle");
    const decision = formValue(body, "decision");
    const handleHash = await sha256Hex(handle);
    const pending = this.rows<PendingAuthorizationRow>(
      `SELECT handle_hash, client_id, redirect_uri, scope, state, code_challenge, user_id, expires_at
       FROM gcw_oauth_pending_authorizations WHERE handle_hash = ? LIMIT 1`,
      handleHash,
    )[0];
    if (pending) deletePendingAuthorization(this.sql, handleHash);
    if (!pending || pending.expires_at <= nowIso()) {
      return c.text(
        "This approval request has expired. Reconnect from your MCP client.",
        400,
      );
    }

    if (decision !== "approve") {
      const redirect = oauthErrorRedirect(
        pending.redirect_uri,
        "access_denied",
        pending.state,
      );
      return redirect ? c.redirect(redirect) : c.text("Access denied.", 200);
    }

    const code = await newSessionToken();
    const codeHash = await sha256Hex(code);
    // Bind this grant to whichever book the owner's browser actually had
    // open (the `book` cookie) at the moment they clicked "Approve" --
    // not the oldest book, which is what a freshly issued token would
    // otherwise default to (`resolveMcpBookId`'s fallback). This is the
    // only point in the whole authorization-code flow where a real
    // browser session is present: `/oauth/token` is a cookie-less
    // back-channel request from the MCP client's own infrastructure, so
    // the chosen book has to be carried forward through this code row to
    // reach `issueOauthTokens` (`oauthTokenFromCode`).
    const approvedBookId = this.currentBookId(c);
    this.sql.exec(
      `INSERT INTO gcw_oauth_codes
       (code_hash, client_id, redirect_uri, code_challenge, user_id, scope, book_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      codeHash,
      pending.client_id,
      pending.redirect_uri,
      pending.code_challenge,
      pending.user_id,
      pending.scope,
      approvedBookId,
      isoAfterSeconds(OAUTH_CODE_SECONDS),
      nowIso(),
    );
    // This client has now completed a real approval: it's exempt from
    // `cleanupUnauthorizedOauthClients` from here on, no matter how old it
    // gets.
    markOauthClientAuthorized(this.sql, pending.client_id, nowIso());

    let redirect: URL;
    try {
      redirect = new URL(pending.redirect_uri);
    } catch {
      return c.text("Stored redirect address is invalid.", 500);
    }
    redirect.searchParams.set("code", code);
    if (pending.state) redirect.searchParams.set("state", pending.state);
    return c.redirect(redirect.toString());
  }

  private async oauthRegisterClient(c: BookContext): Promise<Response> {
    // Checked before anything else, including JSON parsing: a per-IP rate
    // limit is the main defense against sustained DCR abuse (see
    // `OAUTH_REGISTER_MAX_REQUESTS_PER_WINDOW`'s doc comment), and it
    // should cost as little as possible per rejected request.
    if (this.oauthRegisterRateLimited(`ip:${clientIp(c)}`)) {
      return c.json(
        {
          error: "too_many_requests",
          error_description: "Too many registration attempts. Try again later.",
        },
        429,
      );
    }

    let payload: Record<string, unknown>;
    try {
      payload = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json(
        { error: "invalid_client_metadata", error_description: "Body must be JSON." },
        400,
      );
    }
    const redirectUris = Array.isArray(payload.redirect_uris)
      ? payload.redirect_uris.filter(
          (value): value is string => typeof value === "string",
        )
      : [];
    if (
      redirectUris.length === 0 ||
      redirectUris.length > OAUTH_REGISTER_MAX_REDIRECT_URIS ||
      redirectUris.some((uri) => uri.length > OAUTH_REGISTER_MAX_REDIRECT_URI_LENGTH) ||
      !redirectUris.every(isAllowedOauthRedirectUri)
    ) {
      return c.json(
        {
          error: "invalid_redirect_uri",
          error_description: `redirect_uris must be a non-empty array of at most ${OAUTH_REGISTER_MAX_REDIRECT_URIS} https (or loopback http) URIs, each at most ${OAUTH_REGISTER_MAX_REDIRECT_URI_LENGTH} characters.`,
        },
        400,
      );
    }
    const clientName =
      typeof payload.client_name === "string" && payload.client_name.trim()
        ? payload.client_name.trim().slice(0, 200)
        : "MCP client";
    // Opportunistic, not a separate scheduled job: bounds total storage
    // under sustained registration abuse by sweeping stale, never-
    // authorized clients every time a new one registers.
    deleteUnauthorizedOauthClientsOlderThan(
      this.sql,
      isoAfterSeconds(-OAUTH_CLIENT_UNAUTHORIZED_EXPIRY_SECONDS),
    );
    const clientId = newGuid();
    this.sql.exec(
      `INSERT INTO gcw_oauth_clients (client_id, client_name, redirect_uris, created_at)
       VALUES (?, ?, ?, ?)`,
      clientId,
      clientName,
      JSON.stringify(redirectUris),
      nowIso(),
    );
    // DCR registers a client; it never itself grants a token -- the client
    // still has to go through /oauth/authorize + /oauth/token like any
    // other client, pre-registered or not.
    return c.json(
      {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        client_id_issued_at: Math.floor(epochMs() / 1000),
      },
      201,
    );
  }

  private oauthRegisterAttemptRow(bucketKey: string): OauthRegisterAttemptRow | null {
    return (
      this.rows<OauthRegisterAttemptRow>(
        `SELECT bucket_key, window_started_at, request_count
         FROM gcw_oauth_register_attempts WHERE bucket_key = ? LIMIT 1`,
        bucketKey,
      )[0] ?? null
    );
  }

  /**
   * Rolling-window rate limit for DCR, same shape as `requestTotpReset`'s
   * own limiter (totp-reset.ts): records this attempt and returns `true`
   * if `bucketKey` has already reached `OAUTH_REGISTER_MAX_REQUESTS_PER_
   * WINDOW` within the last `OAUTH_REGISTER_WINDOW_SECONDS` -- in which
   * case the attempt is *not* recorded again, so the window doesn't keep
   * sliding forward under sustained abuse.
   */
  private oauthRegisterRateLimited(bucketKey: string): boolean {
    const now = nowIso();
    const existing = this.oauthRegisterAttemptRow(bucketKey);
    const withinWindow =
      existing !== null &&
      isoAfter(existing.window_started_at, OAUTH_REGISTER_WINDOW_SECONDS) > now;
    const countSoFar = withinWindow && existing ? existing.request_count : 0;
    if (countSoFar >= OAUTH_REGISTER_MAX_REQUESTS_PER_WINDOW) return true;
    this.sql.exec(
      `INSERT INTO gcw_oauth_register_attempts (bucket_key, window_started_at, request_count)
       VALUES (?, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         window_started_at = excluded.window_started_at,
         request_count = excluded.request_count`,
      bucketKey,
      withinWindow && existing ? existing.window_started_at : now,
      countSoFar + 1,
    );
    return false;
  }

  private async oauthToken(c: BookContext): Promise<Response> {
    const body = (await c.req.parseBody()) as Record<string, unknown>;
    const grantType = formValue(body, "grant_type");
    if (grantType === "authorization_code") return this.oauthTokenFromCode(c, body);
    if (grantType === "refresh_token") return this.oauthTokenFromRefresh(c, body);
    return c.json({ error: "unsupported_grant_type" }, 400);
  }

  private async oauthTokenFromCode(
    c: BookContext,
    body: Record<string, unknown>,
  ): Promise<Response> {
    const code = formValue(body, "code");
    const redirectUri = formValue(body, "redirect_uri");
    const clientId = formValue(body, "client_id");
    const verifier = formValue(body, "code_verifier");
    if (!code || !redirectUri || !clientId || !verifier) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const codeHash = await sha256Hex(code);
    const row = this.rows<OauthCodeRow>(
      `SELECT code_hash, client_id, redirect_uri, code_challenge, user_id, scope, book_id, expires_at
       FROM gcw_oauth_codes WHERE code_hash = ? LIMIT 1`,
      codeHash,
    )[0];
    // Single-use regardless of outcome: once presented, a code is spent.
    if (row) deleteOauthCode(this.sql, codeHash);
    if (
      !row ||
      row.expires_at <= nowIso() ||
      row.client_id !== clientId ||
      row.redirect_uri !== redirectUri
    ) {
      return c.json({ error: "invalid_grant" }, 400);
    }
    const challenge = await sha256Base64Url(verifier);
    if (!timingSafeStringEqual(challenge, row.code_challenge)) {
      return c.json({ error: "invalid_grant" }, 400);
    }
    // Carry the book bound at approval time (see `oauthAuthorizeDecision`)
    // into the freshly issued token, instead of leaving `issueOauthTokens`
    // to fall back to the oldest book.
    return this.issueOauthTokens(c, row.client_id, row.user_id, row.scope, row.book_id);
  }

  private async oauthTokenFromRefresh(
    c: BookContext,
    body: Record<string, unknown>,
  ): Promise<Response> {
    const refreshToken = formValue(body, "refresh_token");
    const clientId = formValue(body, "client_id");
    if (!refreshToken || !clientId) return c.json({ error: "invalid_request" }, 400);
    const refreshHash = await sha256Hex(refreshToken);
    const row = this.rows<OauthTokenRow>(
      `SELECT access_token_hash, refresh_token_hash, client_id, user_id, scope,
              current_book_id, refresh_expires_at, first_granted_at
       FROM gcw_oauth_tokens WHERE refresh_token_hash = ? LIMIT 1`,
      refreshHash,
    )[0];
    // Rotate: the old access/refresh pair is dead either way once presented.
    if (row) deleteOauthToken(this.sql, row.access_token_hash);
    if (!row || row.refresh_expires_at <= nowIso() || row.client_id !== clientId) {
      // This is also where a connection past its absolute refresh-token
      // lifetime ceiling (`OAUTH_REFRESH_ABSOLUTE_CEILING_SECONDS`) ends up:
      // `issueOauthTokens` never stores a `refresh_expires_at` later than
      // that ceiling, so once it's passed, `refresh_expires_at <= nowIso()`
      // is already true above -- no separate ceiling check needed here.
      return c.json({ error: "invalid_grant" }, 400);
    }
    // Carry the chosen book, and the connection's real original-approval
    // instant, forward across rotation -- a `switch_book` earlier in this
    // session must not be silently undone by the next routine token
    // refresh, and the refresh-lifetime ceiling must anchor to the real
    // original grant, not reset on every rotation.
    return this.issueOauthTokens(
      c,
      row.client_id,
      row.user_id,
      row.scope,
      row.current_book_id,
      row.first_granted_at,
    );
  }

  private async issueOauthTokens(
    c: BookContext,
    clientId: string,
    userId: string,
    scope: string,
    currentBookId: string | null = null,
    firstGrantedAt: string = nowIso(),
  ): Promise<Response> {
    const accessToken = await newSessionToken();
    const refreshToken = await newSessionToken();
    const accessHash = await sha256Hex(accessToken);
    const refreshHash = await sha256Hex(refreshToken);
    // The sliding 30-day window still renews on every refresh, but never
    // past the absolute ceiling anchored to the connection's real original
    // approval -- see `OAUTH_REFRESH_ABSOLUTE_CEILING_SECONDS`'s doc comment.
    const slidingRefreshExpiresAt = isoAfterSeconds(OAUTH_REFRESH_TOKEN_SECONDS);
    const absoluteCeiling = isoAfter(
      firstGrantedAt,
      OAUTH_REFRESH_ABSOLUTE_CEILING_SECONDS,
    );
    const refreshExpiresAt = isoFromEpochMs(
      Math.min(epochMsOf(slidingRefreshExpiresAt), epochMsOf(absoluteCeiling)),
    );
    this.sql.exec(
      `INSERT INTO gcw_oauth_tokens
       (access_token_hash, refresh_token_hash, client_id, user_id, scope,
        current_book_id, access_expires_at, refresh_expires_at, created_at,
        first_granted_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      accessHash,
      refreshHash,
      clientId,
      userId,
      scope,
      currentBookId,
      isoAfterSeconds(OAUTH_ACCESS_TOKEN_SECONDS),
      refreshExpiresAt,
      nowIso(),
      firstGrantedAt,
    );
    return c.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: OAUTH_ACCESS_TOKEN_SECONDS,
      refresh_token: refreshToken,
      scope,
    });
  }

  private oauthBearerChallenge(resourceMetadataUrl: string): Response {
    return new Response(JSON.stringify({ error: "invalid_token" }), {
      status: 401,
      headers: {
        "content-type": "application/json",
        "www-authenticate": `Bearer realm="saldima-mcp", error="invalid_token", resource_metadata="${resourceMetadataUrl}"`,
      },
    });
  }

  /**
   * The MCP Streamable HTTP endpoint, hand-rolled for the zero-tool case
   * (see the OAuth comment above for why not `createMcpHandler`). Bearer-
   * token gated only -- never the TOTP session cookie. `initialize` and
   * `tools/list` are the entire surface a zero-tool server needs; later
   * phases add real tool dispatch here.
   *
   * This method owns its own error boundary (the `try`/`catch` around
   * `mcpDispatch` below) rather than relying on `buildApp`'s global
   * `app.onError` (`handleUnhandledError`): that handler was written for
   * human browser routes and reacts to "no session" by redirecting to the
   * HTML `/app/login` page -- exactly correct for a `<form>` submission,
   * but a JSON-RPC client fed that same 302 gets an unparseable response
   * it can only read as "the connector is broken", not a clean, retryable
   * JSON-RPC error. A bearer-token `/mcp` request never carries that
   * session cookie in the first place, so *any* future bug anywhere in
   * `mcpDispatch` would otherwise always take this path.
   */
  private async mcp(c: BookContext): Promise<Response> {
    try {
      return await this.mcpDispatch(c);
    } catch (error) {
      console.error(
        "mcp_error",
        error instanceof Error ? error.message : String(error),
      );
      if (error instanceof Error && error.stack) console.error(error.stack);
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: "Internal error" },
        },
        500,
      );
    }
  }

  private async mcpDispatch(c: BookContext): Promise<Response> {
    const resourceMetadataUrl = `${new URL(c.req.url).origin}/.well-known/oauth-protected-resource`;
    const header = c.req.header("authorization") ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return this.oauthBearerChallenge(resourceMetadataUrl);
    const presented = (match[1] ?? "").trim();
    if (!presented) return this.oauthBearerChallenge(resourceMetadataUrl);
    const tokenHash = await sha256Hex(presented);
    const row = this.rows<{
      access_expires_at: string;
      user_id: string;
      client_id: string;
      current_book_id: string | null;
    }>(
      "SELECT access_expires_at, user_id, client_id, current_book_id FROM gcw_oauth_tokens WHERE access_token_hash = ? LIMIT 1",
      tokenHash,
    )[0];
    if (!row || row.access_expires_at <= nowIso()) {
      return this.oauthBearerChallenge(resourceMetadataUrl);
    }
    // Real "last used" time for the MCP connections settings page -- every
    // authenticated call counts, not just tool calls, so a connector that
    // only pings still shows real recent activity instead of looking
    // abandoned.
    touchOauthTokenLastUsed(this.sql, tokenHash, nowIso());
    // Secret-gated, same convention as `/internal/test-support/throw` --
    // exists only so a runtime test can make a real, authenticated /mcp
    // request throw a real, uncaught error and check how this endpoint's
    // own error boundary reacts, without needing to find (or wait for) a
    // genuine production bug to reproduce it. Never reachable without the
    // provision secret.
    if (
      this.env.PROVISION_SECRET &&
      timingSafeStringEqual(
        c.req.header("x-test-support-throw") ?? "",
        this.env.PROVISION_SECRET,
      )
    ) {
      throw new Error("deliberate mcp test-support failure");
    }

    const mcpActor = this.actorForMcpToken(row.user_id, row.client_id);
    // This token's own book, independent of any `book` cookie -- see
    // `resolveMcpBookId` and `switch_book`.
    const mcpBookId = this.resolveMcpBookId(row.current_book_id);

    if (c.req.method !== "POST") {
      return c.text("Method Not Allowed", 405, { Allow: "POST" });
    }

    let message: unknown;
    try {
      message = await c.req.json();
    } catch {
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        400,
      );
    }
    if (
      typeof message !== "object" ||
      message === null ||
      (message as Record<string, unknown>).jsonrpc !== "2.0" ||
      typeof (message as Record<string, unknown>).method !== "string"
    ) {
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        },
        400,
      );
    }
    const request = message as JsonRpcRequest;
    const method = request.method as string;
    const hasId = request.id !== undefined && request.id !== null;
    const modern = modernMcpRequest(c, request);

    if (method === "server/discover") {
      if (!hasId) return new Response(null, { status: 202 });
      return c.json({
        jsonrpc: "2.0",
        id: request.id ?? null,
        result: {
          resultType: "complete",
          supportedVersions: [MCP_MODERN_PROTOCOL_VERSION, MCP_PROTOCOL_VERSION],
          capabilities: { tools: {} },
          instructions: MCP_SERVER_INSTRUCTIONS,
          ttlMs: 0,
          cacheScope: "private",
          _meta: MCP_SERVER_META,
        },
      });
    }

    if (method === "initialize") {
      const requested =
        typeof request.params?.protocolVersion === "string"
          ? request.params.protocolVersion
          : "";
      const protocolVersion = MCP_PROTOCOL_VERSIONS.has(requested)
        ? requested
        : MCP_PROTOCOL_VERSION;
      return c.json({
        jsonrpc: "2.0",
        id: request.id ?? null,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: MCP_SERVER_INFO,
          instructions: MCP_SERVER_INSTRUCTIONS,
        },
      });
    }

    if (method === "ping") {
      // Base MCP spec, not capability-gated: "The receiver MUST respond
      // promptly with an empty response" to `ping`. Clients (ChatGPT's
      // connector health-check, in particular) use this to decide whether
      // a connection is alive; a method-not-found error here reads as a
      // dead/broken server even though every real method works fine.
      if (!hasId) return new Response(null, { status: 202 });
      return c.json({
        jsonrpc: "2.0",
        id: request.id,
        result: modern ? modernMcpResult({}) : {},
      });
    }

    if (method === "tools/list") {
      return c.json({
        jsonrpc: "2.0",
        id: request.id ?? null,
        result: modern
          ? modernMcpResult({
              tools: MCP_TOOL_DEFINITIONS,
              ttlMs: 0,
              cacheScope: "private",
            })
          : { tools: MCP_TOOL_DEFINITIONS },
      });
    }

    if (method === "tools/call") {
      if (!hasId) return new Response(null, { status: 202 });
      const params = request.params ?? {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const rawArguments = params.arguments;
      const args: Record<string, unknown> =
        typeof rawArguments === "object" && rawArguments !== null
          ? (rawArguments as Record<string, unknown>)
          : {};
      if (!toolName) {
        return c.json({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32602, message: "Missing tool name" },
        });
      }
      try {
        const value = await this.callMcpTool(
          toolName,
          args,
          mcpBookId,
          tokenHash,
          mcpActor,
        );
        return c.json({
          jsonrpc: "2.0",
          id: request.id,
          result: modern
            ? modernMcpResult({
                content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
              })
            : { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] },
        });
      } catch (error) {
        if (error instanceof UnknownMcpToolError) {
          return c.json({
            jsonrpc: "2.0",
            id: request.id,
            error: { code: -32602, message: `Unknown tool: ${toolName}` },
          });
        }
        // The client only ever sees mcpToolErrorMessage()'s result below;
        // the real error (which may be exactly the internal detail that
        // message withholds) still reaches the logs.
        if (!(error instanceof GncXmlError)) {
          console.error(
            "mcp_tool_call_failed",
            toolName,
            error instanceof Error ? error.message : String(error),
          );
        }
        const errorContent = [
          { type: "text", text: `Error: ${mcpToolErrorMessage(error)}` },
        ];
        return c.json({
          jsonrpc: "2.0",
          id: request.id,
          result: modern
            ? modernMcpResult({ content: errorContent, isError: true })
            : { content: errorContent, isError: true },
        });
      }
    }

    if (!hasId) return new Response(null, { status: 202 });
    return c.json({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  /**
   * Dispatches one `tools/call` to the same private data-access methods
   * the `/app/*` routes already use (`visibleAccountRows`, `splitRows`,
   * `budgetableAccountRows`, `this.store.get`), delegating the actual
   * data-shaping to the pure functions in `mcp-tools.ts` so there is only
   * one implementation of each report/search/listing, not a third copy
   * duplicated for MCP. `bookId` is this call's already-resolved
   * `resolveMcpBookId` result (not re-read here, so `switch_book` and
   * `list_books`/`create_book` -- which manage `gcw_books` metadata, not
   * the live `GncXmlDocument`, and so never need `this.store.get` at all --
   * can run before paying for a document fetch that would otherwise always
   * happen first). `tokenAccessHash` is the calling access token's own
   * `gcw_oauth_tokens` row, needed only by `switch_book` to update that
   * one token's `current_book_id`.
   */
  private async callMcpTool(
    name: string,
    args: Record<string, unknown>,
    bookId: string,
    tokenAccessHash: string,
    actor: AuditActor,
  ): Promise<unknown> {
    if (name === "list_books") {
      return toolListBooks(this.bookRows(), bookId);
    }
    if (name === "create_book") {
      const dryRun = booleanArg(args, "dry_run") ?? false;
      const bookName = requiredStringArg(args, "name");
      const template = stringArg(args, "template") ?? "personal";
      const currency = stringArg(args, "currency") ?? "USD";
      const validated = validateBookInput(bookName, template, currency);
      if ("error" in validated) throw new GncXmlError(validated.error);
      if (dryRun) {
        return {
          name: validated.name,
          template_id: validated.template,
          template: templateLabel(validated.template),
          currency: validated.currency,
          dry_run: true,
        };
      }
      const book = await this.insertBook(
        validated.name,
        validated.template,
        validated.currency,
      );
      this.logAudit(
        book.id,
        actor,
        "create_book",
        `Created book "${book.name}"`,
        book.id,
      );
      return {
        book_id: book.id,
        name: book.name,
        template_id: book.template_id,
        template: templateLabel(book.template_id),
        currency: book.currency,
        created_at: book.created_at,
        dry_run: false,
      };
    }
    if (name === "switch_book") {
      const targetId = requiredStringArg(args, "book_id");
      const book = this.bookById(targetId);
      if (!book) throw new GncXmlError(`unknown book_id "${targetId}"`);
      setTokenCurrentBookId(this.sql, tokenAccessHash, targetId);
      this.logAudit(
        book.id,
        actor,
        "switch_book",
        `Switched this MCP session to book "${book.name}"`,
        book.id,
      );
      return {
        book_id: book.id,
        name: book.name,
        template_id: book.template_id,
        template: templateLabel(book.template_id),
        currency: book.currency,
      };
    }
    const document = await this.store.get(bookId);
    if (!document) throw new GncXmlError("book not found");
    switch (name) {
      case "list_accounts": {
        const options: { type?: string } = {};
        const type = stringArg(args, "type");
        if (type !== undefined) options.type = type;
        return toolListAccounts(
          document,
          await this.visibleAccountRows(bookId),
          options,
        );
      }
      case "find_account":
        return toolFindAccount(document, await this.visibleAccountRows(bookId), {
          query: requiredStringArg(args, "query"),
        });
      case "search_transactions": {
        const options: {
          query?: string;
          account_id?: string;
          from?: string;
          to?: string;
          limit?: number;
        } = {};
        const query = stringArg(args, "query");
        if (query !== undefined) options.query = query;
        const accountId = stringArg(args, "account_id");
        if (accountId !== undefined) options.account_id = accountId;
        const from = stringArg(args, "from");
        if (from !== undefined) options.from = from;
        const to = stringArg(args, "to");
        if (to !== undefined) options.to = to;
        const limit = numberArg(args, "limit");
        if (limit !== undefined) options.limit = limit;
        return toolSearchTransactions(document, options);
      }
      case "get_transaction":
        return toolGetTransaction(document, {
          transaction_id: requiredStringArg(args, "transaction_id"),
        });
      case "get_account_balance": {
        const options: { account_id: string; as_of?: string } = {
          account_id: requiredStringArg(args, "account_id"),
        };
        const asOf = stringArg(args, "as_of");
        if (asOf !== undefined) options.as_of = asOf;
        return toolGetAccountBalance(document, options);
      }
      case "trial_balance": {
        const asOf = stringArg(args, "as_of");
        const currency = stringArg(args, "currency");
        const accounts = await this.reportAccountRows(bookId);
        return toolTrialBalance(
          accounts,
          await this.accountBalanceTotals(bookId, accounts, asOf, currency),
        );
      }
      case "balance_sheet": {
        const asOf = stringArg(args, "as_of");
        const currency = stringArg(args, "currency");
        const accounts = await this.reportAccountRows(bookId);
        return toolBalanceSheet(
          accounts,
          await this.accountBalanceTotals(bookId, accounts, asOf, currency),
        );
      }
      case "income_statement": {
        const from = stringArg(args, "from");
        const to = stringArg(args, "to");
        const currency = stringArg(args, "currency");
        const period = {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
        };
        const accounts = await this.reportAccountRows(bookId);
        return toolIncomeStatement(
          accounts,
          await this.periodActivityTotals(bookId, accounts, period, currency),
        );
      }
      case "equity_statement": {
        const from = stringArg(args, "from");
        const to = stringArg(args, "to");
        const data = await this.equityStatementData(bookId, {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
        });
        if (!data) throw new GncXmlError("book not found");
        return toolEquityStatement(document, data.report);
      }
      case "list_statements": {
        const options: { account_id?: string } = {};
        const accountId = stringArg(args, "account_id");
        if (accountId !== undefined) options.account_id = accountId;
        return toolListStatements(document, options);
      }
      case "get_statement":
        return toolGetStatement(document, {
          statement_id: requiredStringArg(args, "statement_id"),
        });
      case "list_budgets":
        return toolListBudgets(document);
      case "get_budget": {
        const options: { budget_id: string; account_id?: string } = {
          budget_id: requiredStringArg(args, "budget_id"),
        };
        const accountId = stringArg(args, "account_id");
        if (accountId !== undefined) options.account_id = accountId;
        return toolGetBudget(
          document,
          await this.budgetableAccountRows(bookId),
          options,
        );
      }
      case "budget_report": {
        const budgetId = requiredStringArg(args, "budget_id");
        const accounts = await this.reportAccountRows(bookId);
        return toolBudgetReport(document, accounts, { budget_id: budgetId });
      }
      case "list_prices":
        return toolListPrices(document);
      case "list_scheduled_transactions":
        return toolListScheduledTransactions(document);
      case "create_account": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const name = requiredStringArg(args, "name");
        const type = requiredStringArg(args, "type");
        const parentId = stringArg(args, "parent_id");
        const currency = stringArg(args, "currency");
        const commoditySpace = stringArg(args, "commodity_space");
        const commodityId = stringArg(args, "commodity_id");
        const code = stringArg(args, "code");
        const description = stringArg(args, "description");
        const hidden = booleanArg(args, "hidden");
        const placeholder = booleanArg(args, "placeholder");
        const taxUsCode =
          args.tax_us_code === null ? null : stringArg(args, "tax_us_code");
        const visible = await this.visibleAccountRows(bookId);
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateAccount(doc, visible, ACCOUNT_TYPES, defaultCurrency, {
              name,
              type,
              ...(parentId !== undefined ? { parent_id: parentId } : {}),
              ...(currency !== undefined ? { currency } : {}),
              ...(commoditySpace !== undefined
                ? { commodity_space: commoditySpace }
                : {}),
              ...(commodityId !== undefined ? { commodity_id: commodityId } : {}),
              ...(code !== undefined ? { code } : {}),
              ...(description !== undefined ? { description } : {}),
              ...(hidden !== undefined ? { hidden } : {}),
              ...(placeholder !== undefined ? { placeholder } : {}),
              ...(taxUsCode !== undefined ? { tax_us_code: taxUsCode } : {}),
            }),
          {
            actor,
            action: "create_account",
            describe: (result) => ({
              description: `Created account "${name}" (${type})`,
              refGuid: result.account_id,
            }),
          },
        );
      }
      case "create_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const date = requiredStringArg(args, "date");
        const description = requiredStringArg(args, "description");
        const currency = stringArg(args, "currency");
        const num = stringArg(args, "num");
        const splits = splitArgs(args, "splits");
        const visible = await this.visibleAccountRows(bookId);
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        const result = await this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateTransaction(
              doc,
              visible,
              defaultCurrency,
              {
                date,
                description,
                splits,
                ...(currency !== undefined ? { currency } : {}),
                ...(num !== undefined ? { num } : {}),
              },
              dryRun,
            ),
          {
            actor,
            action: "create_transaction",
            describe: (result) =>
              "transaction_id" in result
                ? {
                    description: `Created transaction "${description}" on ${date}`,
                    refGuid: result.transaction_id,
                  }
                : null,
          },
        );
        if (
          !dryRun &&
          "transaction_id" in result &&
          typeof result.transaction_id === "string"
        ) {
          this.recordTransactionProvenance(bookId, result.transaction_id, actor, {
            kind: "mcp",
            label: "MCP connector (create_transaction)",
          });
        }
        return result;
      }
      case "update_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const transactionId = requiredStringArg(args, "transaction_id");
        const date = stringArg(args, "date");
        const description = stringArg(args, "description");
        const currency = stringArg(args, "currency");
        const num = stringArg(args, "num");
        const splits =
          args.splits === undefined ? undefined : splitArgs(args, "splits");
        const visible = await this.visibleAccountRows(bookId);
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        const originalDescription =
          document.transaction(transactionId)?.description ?? transactionId;
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateTransaction(
              doc,
              visible,
              defaultCurrency,
              {
                transaction_id: transactionId,
                ...(date !== undefined ? { date } : {}),
                ...(description !== undefined ? { description } : {}),
                ...(currency !== undefined ? { currency } : {}),
                ...(num !== undefined ? { num } : {}),
                ...(splits !== undefined ? { splits } : {}),
              },
              dryRun,
            ),
          {
            actor,
            action: "update_transaction",
            describe: (result) => ({
              description: `Updated transaction "${description ?? originalDescription}"${date ? ` on ${date}` : ""}`,
              refGuid: result.transaction_id,
            }),
          },
        );
      }
      case "delete_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const transactionId = requiredStringArg(args, "transaction_id");
        const description =
          document.transaction(transactionId)?.description ?? transactionId;
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteTransaction(doc, { transaction_id: transactionId }),
          {
            actor,
            action: "delete_transaction",
            describe: () => ({
              description: `Deleted transaction "${description}"`,
              refGuid: transactionId,
            }),
          },
        );
      }
      case "import_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const statementId = requiredStringArg(args, "statement_id");
        const date = requiredStringArg(args, "date");
        const description = requiredStringArg(args, "description");
        const currency = stringArg(args, "currency");
        const num = stringArg(args, "num");
        const splits = splitArgs(args, "splits");
        const visible = await this.visibleAccountRows(bookId);
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        const result = await this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolImportTransaction(
              doc,
              visible,
              defaultCurrency,
              {
                statement_id: statementId,
                date,
                description,
                splits,
                ...(currency !== undefined ? { currency } : {}),
                ...(num !== undefined ? { num } : {}),
              },
              dryRun,
            ),
          {
            actor,
            action: "import_transaction",
            describe: (result) =>
              "transaction_id" in result
                ? {
                    description: `Imported transaction "${description}" on ${date} for statement ${statementId}`,
                    refGuid: result.transaction_id,
                  }
                : null,
          },
        );
        if (
          !dryRun &&
          "transaction_id" in result &&
          typeof result.transaction_id === "string"
        ) {
          this.recordTransactionProvenance(bookId, result.transaction_id, actor, {
            kind: "mcp_statement",
            label: `MCP statement import (statement ${statementId})`,
            ref: statementId,
          });
        }
        return result;
      }
      case "void_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const transactionId = requiredStringArg(args, "transaction_id");
        const reason = requiredStringArg(args, "reason");
        const voidTime = nowIso();
        const description =
          document.transaction(transactionId)?.description ?? transactionId;
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolVoidTransaction(doc, voidTime, {
              transaction_id: transactionId,
              reason,
            }),
          {
            actor,
            action: "void_transaction",
            describe: (result) => ({
              description: `Voided transaction "${description}" (${result.reason})`,
              refGuid: transactionId,
            }),
          },
        );
      }
      case "unvoid_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const transactionId = requiredStringArg(args, "transaction_id");
        const description =
          document.transaction(transactionId)?.description ?? transactionId;
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolUnvoidTransaction(doc, { transaction_id: transactionId }),
          {
            actor,
            action: "unvoid_transaction",
            describe: () => ({
              description: `Unvoided transaction "${description}"`,
              refGuid: transactionId,
            }),
          },
        );
      }
      case "reverse_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const transactionId = requiredStringArg(args, "transaction_id");
        const date = stringArg(args, "date");
        const description = stringArg(args, "description");
        const originalDescription =
          document.transaction(transactionId)?.description ?? transactionId;
        const result = await this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolReverseTransaction(doc, {
              transaction_id: transactionId,
              ...(date !== undefined ? { date } : {}),
              ...(description !== undefined ? { description } : {}),
            }),
          {
            actor,
            action: "reverse_transaction",
            describe: (result) => ({
              description: `Reversed transaction "${originalDescription}" by posting ${result.transaction_id} on ${result.date}`,
              refGuid: result.transaction_id,
            }),
          },
        );
        if (!dryRun) {
          this.recordTransactionProvenance(bookId, result.transaction_id, actor, {
            kind: "reversal",
            label: `Reversal of transaction "${originalDescription}"`,
            ref: transactionId,
          });
        }
        return result;
      }
      case "reconcile_split": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const transactionId = requiredStringArg(args, "transaction_id");
        const accountId = requiredStringArg(args, "account_id");
        const state = requiredStringArg(args, "state");
        if (state !== "n" && state !== "c" && state !== "y") {
          throw new GncXmlError(`state must be "n", "c" or "y", got "${state}"`);
        }
        const reconcileDate = stringArg(args, "reconcile_date");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolReconcileSplit(doc, {
              transaction_id: transactionId,
              account_id: accountId,
              state,
              ...(reconcileDate !== undefined ? { reconcile_date: reconcileDate } : {}),
            }),
          {
            actor,
            action: "reconcile_update",
            describe: (result) => ({
              description: `Set reconcile state "${state}" on a split of transaction ${result.transaction_id}`,
              refGuid: result.transaction_id,
            }),
          },
        );
      }
      case "create_statement": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const accountId = requiredStringArg(args, "account_id");
        const periodStart = requiredStringArg(args, "period_start");
        const periodEnd = requiredStringArg(args, "period_end");
        const beginningBalance = requiredStringArg(args, "beginning_balance");
        const endingBalance = requiredStringArg(args, "ending_balance");
        const source = stringArg(args, "source");
        const createdAt = nowIso();
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateStatement(doc, createdAt, {
              account_id: accountId,
              period_start: periodStart,
              period_end: periodEnd,
              beginning_balance: beginningBalance,
              ending_balance: endingBalance,
              ...(source !== undefined ? { source } : {}),
            }),
          {
            actor,
            action: "create_statement",
            describe: (result) => ({
              description: `Created statement for ${periodStart} to ${periodEnd}`,
              refGuid: result.statement_id,
            }),
          },
        );
      }
      case "complete_statement_reconciliation": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const statementId = requiredStringArg(args, "statement_id");
        const today = nowIso().slice(0, 10);
        const reconciledAt = nowIso();
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCompleteStatementReconciliation(doc, today, reconciledAt, {
              statement_id: statementId,
            }),
          {
            actor,
            action: "complete_statement_reconciliation",
            describe: (result) =>
              result.reconciled
                ? {
                    description: `Reconciled statement ${statementId} (${result.transactions_reconciled} transactions)`,
                    refGuid: statementId,
                  }
                : null,
          },
        );
      }
      case "create_budget": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const name = requiredStringArg(args, "name");
        const description = stringArg(args, "description");
        const start = requiredStringArg(args, "start");
        const periodType = requiredStringArg(args, "period_type");
        const multiplier = numberArg(args, "multiplier");
        const weekendAdjust = stringArg(args, "weekend_adjust") as
          | WeekendAdjust
          | undefined;
        const periodCount = requiredNumberArg(args, "period_count");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateBudget(doc, {
              name,
              start,
              period_type: periodType,
              period_count: periodCount,
              ...(description !== undefined ? { description } : {}),
              ...(multiplier !== undefined ? { multiplier } : {}),
              ...(weekendAdjust !== undefined ? { weekend_adjust: weekendAdjust } : {}),
            }),
          {
            actor,
            action: "create_budget",
            describe: (result) => ({
              description: `Created budget "${name}"`,
              refGuid: result.budget_id,
            }),
          },
        );
      }
      case "set_budget_amount": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const budgetId = requiredStringArg(args, "budget_id");
        const accountId = requiredStringArg(args, "account_id");
        const periodIndex = requiredNumberArg(args, "period_index");
        const amount = nullableStringArg(args, "amount");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolSetBudgetAmount(doc, {
              budget_id: budgetId,
              account_id: accountId,
              period_index: periodIndex,
              amount,
            }),
          {
            actor,
            action: "update_budget_amount",
            describe: (result) => ({
              description: `Set budget amount for period ${periodIndex} to ${amount ?? "(cleared)"}`,
              refGuid: result.budget_id,
            }),
          },
        );
      }
      case "set_budget_note": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const budgetId = requiredStringArg(args, "budget_id");
        const accountId = requiredStringArg(args, "account_id");
        const periodIndex = requiredNumberArg(args, "period_index");
        const note = nullableStringArg(args, "note");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolSetBudgetNote(doc, {
              budget_id: budgetId,
              account_id: accountId,
              period_index: periodIndex,
              note,
            }),
          {
            actor,
            action: "update_budget_note",
            describe: (result) => ({
              description: `Set budget note for period ${periodIndex} to ${result.note ?? "(cleared)"}`,
              refGuid: result.budget_id,
            }),
          },
        );
      }
      case "set_default_budget": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const budgetId = nullableStringArg(args, "budget_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolSetDefaultBudget(doc, { budget_id: budgetId }),
          {
            actor,
            action: "set_default_budget",
            describe: (result) => ({
              description: result.budget_id
                ? `Set default budget ${result.budget_id}`
                : "Cleared default budget",
              refGuid: result.budget_id,
            }),
          },
        );
      }
      case "create_price": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const commoditySpace = requiredStringArg(args, "commodity_space");
        const commodityId = requiredStringArg(args, "commodity_id");
        const currencySpace = requiredStringArg(args, "currency_space");
        const currencyId = requiredStringArg(args, "currency_id");
        const time = requiredStringArg(args, "time");
        const type = stringArg(args, "type");
        const value = requiredStringArg(args, "value");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreatePrice(doc, {
              commodity_space: commoditySpace,
              commodity_id: commodityId,
              currency_space: currencySpace,
              currency_id: currencyId,
              time,
              value,
              ...(type !== undefined ? { type } : {}),
            }),
          {
            actor,
            action: "create_price",
            describe: (result) => ({
              description: `Created price ${commodityId}/${currencyId} on ${time}`,
              refGuid: result.price_id,
            }),
          },
        );
      }
      case "convert_money": {
        const amount = requiredStringArg(args, "amount");
        const fromSpace = requiredStringArg(args, "from_space");
        const fromId = requiredStringArg(args, "from_id");
        const toSpace = requiredStringArg(args, "to_space");
        const toId = requiredStringArg(args, "to_id");
        const asOf = stringArg(args, "as_of") ?? nowIso().slice(0, 10);
        return toolConvertMoney(document, {
          amount,
          from_space: fromSpace,
          from_id: fromId,
          to_space: toSpace,
          to_id: toId,
          as_of: asOf,
        });
      }
      case "create_scheduled_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const name = requiredStringArg(args, "name");
        const description = requiredStringArg(args, "description");
        const currency = stringArg(args, "currency");
        const start = requiredStringArg(args, "start");
        const periodType = requiredStringArg(args, "period_type");
        const multiplier = numberArg(args, "multiplier");
        const weekendAdjust = stringArg(args, "weekend_adjust") as
          | WeekendAdjust
          | undefined;
        const endOccurrences = numberArg(args, "end_occurrences");
        const endDate = stringArg(args, "end_date");
        const autoCreate = booleanArg(args, "auto_create");
        const autoCreateNotify = booleanArg(args, "auto_create_notify");
        const advanceCreateDays = numberArg(args, "advance_create_days");
        const advanceRemindDays = numberArg(args, "advance_remind_days");
        const splits = splitArgs(args, "splits");
        const visible = await this.visibleAccountRows(bookId);
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateScheduledTransaction(doc, visible, defaultCurrency, {
              name,
              description,
              start,
              period_type: periodType,
              splits: splits.map((split) => ({
                account_id: split.account_id,
                amount: split.amount,
                ...(split.formula !== undefined ? { formula: split.formula } : {}),
                ...(split.memo !== undefined ? { memo: split.memo } : {}),
                ...(split.action !== undefined ? { action: split.action } : {}),
              })),
              ...(currency !== undefined ? { currency } : {}),
              ...(multiplier !== undefined ? { multiplier } : {}),
              ...(weekendAdjust !== undefined ? { weekend_adjust: weekendAdjust } : {}),
              ...(endOccurrences !== undefined
                ? { end_occurrences: endOccurrences }
                : {}),
              ...(endDate !== undefined ? { end_date: endDate } : {}),
              ...(autoCreate !== undefined ? { auto_create: autoCreate } : {}),
              ...(autoCreateNotify !== undefined
                ? { auto_create_notify: autoCreateNotify }
                : {}),
              ...(advanceCreateDays !== undefined
                ? { advance_create_days: advanceCreateDays }
                : {}),
              ...(advanceRemindDays !== undefined
                ? { advance_remind_days: advanceRemindDays }
                : {}),
            }),
          {
            actor,
            action: "create_scheduled_transaction",
            describe: (result) => ({
              description: `Created scheduled transaction "${name}"`,
              refGuid: result.scheduled_transaction_id,
            }),
          },
        );
      }
      case "update_scheduled_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const scheduledTransactionId = requiredStringArg(
          args,
          "scheduled_transaction_id",
        );
        const name = stringArg(args, "name");
        const description = stringArg(args, "description");
        const currency = stringArg(args, "currency");
        const enabled = booleanArg(args, "enabled");
        const autoCreate = booleanArg(args, "auto_create");
        const autoCreateNotify = booleanArg(args, "auto_create_notify");
        const advanceCreateDays = numberArg(args, "advance_create_days");
        const advanceRemindDays = numberArg(args, "advance_remind_days");
        const start = stringArg(args, "start");
        const periodType = stringArg(args, "period_type");
        const multiplier = numberArg(args, "multiplier");
        const weekendAdjust = stringArg(args, "weekend_adjust") as
          | WeekendAdjust
          | undefined;
        const endOccurrences = numberArg(args, "end_occurrences");
        const endDate = stringArg(args, "end_date");
        const clearEnd = booleanArg(args, "clear_end");
        const splits =
          args.splits === undefined ? undefined : splitArgs(args, "splits");
        const visible =
          splits !== undefined ? await this.visibleAccountRows(bookId) : undefined;
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateScheduledTransaction(
              doc,
              {
                // splits pass formula/memo/action through below
                scheduled_transaction_id: scheduledTransactionId,
                ...(name !== undefined ? { name } : {}),
                ...(description !== undefined ? { description } : {}),
                ...(currency !== undefined ? { currency } : {}),
                ...(enabled !== undefined ? { enabled } : {}),
                ...(autoCreate !== undefined ? { auto_create: autoCreate } : {}),
                ...(autoCreateNotify !== undefined
                  ? { auto_create_notify: autoCreateNotify }
                  : {}),
                ...(advanceCreateDays !== undefined
                  ? { advance_create_days: advanceCreateDays }
                  : {}),
                ...(advanceRemindDays !== undefined
                  ? { advance_remind_days: advanceRemindDays }
                  : {}),
                ...(start !== undefined ? { start } : {}),
                ...(periodType !== undefined ? { period_type: periodType } : {}),
                ...(multiplier !== undefined ? { multiplier } : {}),
                ...(weekendAdjust !== undefined
                  ? { weekend_adjust: weekendAdjust }
                  : {}),
                ...(endOccurrences !== undefined
                  ? { end_occurrences: endOccurrences }
                  : {}),
                ...(endDate !== undefined ? { end_date: endDate } : {}),
                ...(clearEnd !== undefined ? { clear_end: clearEnd } : {}),
                ...(splits !== undefined
                  ? {
                      splits: splits.map((split) => ({
                        account_id: split.account_id,
                        amount: split.amount,
                        ...(split.formula !== undefined
                          ? { formula: split.formula }
                          : {}),
                        ...(split.memo !== undefined ? { memo: split.memo } : {}),
                        ...(split.action !== undefined ? { action: split.action } : {}),
                      })),
                    }
                  : {}),
              },
              visible,
            ),
          {
            actor,
            action: "update_scheduled_transaction",
            describe: (result) => ({
              description: `Updated scheduled transaction "${result.name}"`,
              refGuid: result.scheduled_transaction_id,
            }),
          },
        );
      }
      case "delete_scheduled_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const scheduledTransactionId = requiredStringArg(
          args,
          "scheduled_transaction_id",
        );
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolDeleteScheduledTransaction(doc, {
              scheduled_transaction_id: scheduledTransactionId,
            }),
          {
            actor,
            action: "delete_scheduled_transaction",
            describe: (result) => ({
              description: `Deleted scheduled transaction "${result.name}"`,
              refGuid: result.scheduled_transaction_id,
            }),
          },
        );
      }
      case "enable_scheduled_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const scheduledTransactionId = requiredStringArg(
          args,
          "scheduled_transaction_id",
        );
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolEnableScheduledTransaction(doc, {
              scheduled_transaction_id: scheduledTransactionId,
            }),
          {
            actor,
            action: "update_scheduled_transaction",
            describe: (result) => ({
              description: `Enabled scheduled transaction "${result.name}"`,
              refGuid: result.scheduled_transaction_id,
            }),
          },
        );
      }
      case "disable_scheduled_transaction": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const scheduledTransactionId = requiredStringArg(
          args,
          "scheduled_transaction_id",
        );
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolDisableScheduledTransaction(doc, {
              scheduled_transaction_id: scheduledTransactionId,
            }),
          {
            actor,
            action: "update_scheduled_transaction",
            describe: (result) => ({
              description: `Disabled scheduled transaction "${result.name}"`,
              refGuid: result.scheduled_transaction_id,
            }),
          },
        );
      }
      case "check_due_scheduled_transactions": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const asOf = stringArg(args, "as_of") ?? nowIso().slice(0, 10);
        const targetDocument = dryRun
          ? GncXmlDocument.parseChunks(document.serializeChunks())
          : document;
        const result = await this.processDueScheduledTransactions(
          targetDocument,
          bookId,
          actor,
          {
            asOf,
            dryRun,
          },
        );
        return {
          auto_posted: result.autoPosted,
          needs_review: result.review,
          dry_run: dryRun,
        };
      }
      case "approve_scheduled_instance": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const scheduledTransactionId = requiredStringArg(
          args,
          "scheduled_transaction_id",
        );
        const date = requiredStringArg(args, "date");
        const scheduledName =
          document.scheduledTransaction(scheduledTransactionId)?.name ??
          scheduledTransactionId;
        const result = await this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolApproveScheduledInstance(doc, {
              scheduled_transaction_id: scheduledTransactionId,
              date,
            }),
          {
            actor,
            action: "approve_scheduled_instance",
            describe: (result) => ({
              description: `Approved scheduled transaction ${scheduledTransactionId} for ${date}`,
              refGuid: result.transaction_id,
            }),
          },
        );
        if (
          !dryRun &&
          "transaction_id" in result &&
          typeof result.transaction_id === "string"
        ) {
          this.recordTransactionProvenance(bookId, result.transaction_id, actor, {
            kind: "scheduled",
            label: `Scheduled transaction "${scheduledName}"`,
            ref: scheduledTransactionId,
          });
        }
        return result;
      }
      case "skip_scheduled_instance": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const scheduledTransactionId = requiredStringArg(
          args,
          "scheduled_transaction_id",
        );
        const date = requiredStringArg(args, "date");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolSkipScheduledInstance(doc, {
              scheduled_transaction_id: scheduledTransactionId,
              date,
            }),
          {
            actor,
            action: "skip_scheduled_instance",
            describe: (result) => ({
              description: `Skipped scheduled transaction ${scheduledTransactionId} for ${date}`,
              refGuid: result.scheduled_transaction_id,
            }),
          },
        );
      }
      case "postpone_scheduled_instance": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const scheduledTransactionId = requiredStringArg(
          args,
          "scheduled_transaction_id",
        );
        const date = requiredStringArg(args, "date");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => {
            doc.postponeScheduledInstance(scheduledTransactionId, date);
            return {
              scheduled_transaction_id: scheduledTransactionId,
              date,
              postponed: true,
            };
          },
          {
            actor,
            action: "postpone_scheduled_instance",
            describe: (result) => ({
              description: `Postponed scheduled transaction ${result.scheduled_transaction_id} for ${result.date}`,
              refGuid: result.scheduled_transaction_id,
            }),
          },
        );
      }
      case "list_customers":
        return toolListCustomers(document);
      case "get_customer":
        return toolGetCustomer(document, {
          customer_id: requiredStringArg(args, "customer_id"),
        });
      case "list_vendors":
        return toolListVendors(document);
      case "get_vendor":
        return toolGetVendor(document, {
          vendor_id: requiredStringArg(args, "vendor_id"),
        });
      case "list_invoices":
        return toolListInvoices(document);
      case "get_invoice":
        return toolGetInvoice(document, {
          invoice_id: requiredStringArg(args, "invoice_id"),
        });
      case "list_bills":
        return toolListBills(document);
      case "get_bill":
        return toolGetBill(document, {
          bill_id: requiredStringArg(args, "bill_id"),
        });
      case "cash_flow_statement": {
        const from = stringArg(args, "from");
        const to = stringArg(args, "to");
        const accounts = await this.reportAccountRows(bookId);
        const splits = await this.splitRowsInRange(bookId, {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
        });
        const beginningCash = await this.cashBalanceBefore(bookId, accounts, from);
        return toolCashFlowStatement(
          accounts,
          splits,
          {
            ...(from !== undefined ? { from } : {}),
            ...(to !== undefined ? { to } : {}),
          },
          beginningCash,
        );
      }
      case "account_summary": {
        const asOf = stringArg(args, "as_of");
        const currency = stringArg(args, "currency");
        const accounts = await this.reportAccountRows(bookId);
        return toolAccountSummary(
          document,
          accounts,
          await this.accountBalanceTotals(bookId, accounts, asOf, currency),
        );
      }
      case "transaction_report": {
        const from = stringArg(args, "from");
        const to = stringArg(args, "to");
        const accountId = stringArg(args, "account_id");
        const currency = stringArg(args, "currency");
        const accounts = await this.reportAccountRows(bookId);
        let splits = await this.splitRowsInRange(bookId, {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(accountId !== undefined ? { accountGuid: accountId } : {}),
        });
        if (currency) {
          splits = this.convertReportSplits(
            document,
            splits,
            currency,
            to ?? nowIso().slice(0, 10),
            this.bookById(bookId)?.currency ?? "USD",
          );
        }
        const includeClosing = booleanArg(args, "include_closing");
        const includeVoided = booleanArg(args, "include_voided");
        return toolTransactionReport(document, accounts, splits, {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(accountId !== undefined ? { account_id: accountId } : {}),
          ...(includeClosing !== undefined ? { include_closing: includeClosing } : {}),
          ...(includeVoided !== undefined ? { include_voided: includeVoided } : {}),
        });
      }
      case "reconciliation_report": {
        const accountId = stringArg(args, "account_id");
        const asOf = stringArg(args, "as_of");
        const accounts = await this.reportAccountRows(bookId);
        const splits = await this.splitRowsInRange(bookId, {
          ...(accountId !== undefined ? { accountGuid: accountId } : {}),
          ...(asOf !== undefined ? { to: asOf } : {}),
        });
        return toolReconciliationReport(document, accounts, splits, {
          ...(accountId !== undefined ? { account_id: accountId } : {}),
          ...(asOf !== undefined ? { as_of: asOf } : {}),
        });
      }
      case "future_scheduled_transactions_summary": {
        const today = nowIso().slice(0, 10);
        const from = stringArg(args, "from") ?? today;
        const to = stringArg(args, "to") ?? addDays(today, 365);
        for (const [label, value] of [
          ["from", from],
          ["to", to],
        ] as const) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
            throw new GncXmlError(`${label} must be YYYY-MM-DD`);
          }
        }
        if (to < from) throw new GncXmlError("to must not be before from");
        const accounts = await this.reportAccountRows(bookId);
        return toolFutureScheduledTransactionsSummary(document, accounts, { from, to });
      }
      case "tax_schedule": {
        const from = stringArg(args, "from");
        const to = stringArg(args, "to");
        const qjv = booleanArg(args, "qjv");
        const filerAPercent = stringArg(args, "filer_a_percent");
        const filerA = stringArg(args, "filer_a");
        const filerB = stringArg(args, "filer_b");
        const accounts = await this.reportAccountRows(bookId);
        const splits = await this.splitRowsInRange(bookId, {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
        });
        return toolTaxSchedule(
          document,
          accounts,
          splits,
          this.bookById(bookId)?.template_id ?? null,
          {
            schedule: requiredStringArg(args, "schedule"),
            ...(from !== undefined ? { from } : {}),
            ...(to !== undefined ? { to } : {}),
            ...(qjv !== undefined ? { qjv } : {}),
            ...(filerAPercent !== undefined ? { filer_a_percent: filerAPercent } : {}),
            ...(filerA !== undefined ? { filer_a: filerA } : {}),
            ...(filerB !== undefined ? { filer_b: filerB } : {}),
          },
        );
      }
      case "update_account": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const accountId = requiredStringArg(args, "account_id");
        const name = stringArg(args, "name");
        const type = stringArg(args, "type");
        const parentId =
          "parent_id" in args ? nullableStringArg(args, "parent_id") : undefined;
        const code = stringArg(args, "code");
        const description = stringArg(args, "description");
        const hidden = booleanArg(args, "hidden");
        const placeholder = booleanArg(args, "placeholder");
        const taxUsCode =
          "tax_us_code" in args ? nullableStringArg(args, "tax_us_code") : undefined;
        const visible = await this.visibleAccountRows(bookId);
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateAccount(doc, visible, ACCOUNT_TYPES, {
              account_id: accountId,
              ...(name !== undefined ? { name } : {}),
              ...(type !== undefined ? { type } : {}),
              ...(parentId !== undefined ? { parent_id: parentId } : {}),
              ...(code !== undefined ? { code } : {}),
              ...(description !== undefined ? { description } : {}),
              ...(hidden !== undefined ? { hidden } : {}),
              ...(placeholder !== undefined ? { placeholder } : {}),
              ...(taxUsCode !== undefined ? { tax_us_code: taxUsCode } : {}),
            }),
          {
            actor,
            action: "update_account",
            describe: (result) => ({
              description: `Updated account ${result.path}`,
              refGuid: result.account_id,
            }),
          },
        );
      }
      case "delete_account": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const accountId = requiredStringArg(args, "account_id");
        const account = document.account(accountId);
        const visible = await this.visibleAccountRows(bookId);
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteAccount(doc, visible, { account_id: accountId }),
          {
            actor,
            action: "delete_account",
            describe: (result) => ({
              description: `Deleted account "${account?.name ?? result.account_id}"`,
              refGuid: result.account_id,
            }),
          },
        );
      }
      case "close_book": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const date = requiredStringArg(args, "date");
        const incomeEquityId = requiredStringArg(args, "income_equity_account_id");
        const expenseEquityId = requiredStringArg(args, "expense_equity_account_id");
        const description = stringArg(args, "description");
        const result = await this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCloseBook(doc, {
              date,
              income_equity_account_id: incomeEquityId,
              expense_equity_account_id: expenseEquityId,
              ...(description !== undefined ? { description } : {}),
            }),
          {
            actor,
            action: "close_book",
            describe: (result) => ({
              description: `Closed income/expense accounts as of ${result.date} (${result.closing_transactions.length} closing transaction${result.closing_transactions.length === 1 ? "" : "s"})`,
              refGuid: result.closing_transactions[0]?.transaction_id ?? null,
            }),
          },
        );
        if (!dryRun) {
          for (const closing of result.closing_transactions) {
            this.recordTransactionProvenance(bookId, closing.transaction_id, actor, {
              kind: "closing",
              label: `Closing entries (${result.date})`,
              ref: result.date,
            });
          }
        }
        return result;
      }
      case "update_budget": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const budgetId = requiredStringArg(args, "budget_id");
        const name = stringArg(args, "name");
        const description = stringArg(args, "description");
        const periodCount = numberArg(args, "period_count");
        const start = stringArg(args, "start");
        const periodType = stringArg(args, "period_type");
        const multiplier = numberArg(args, "multiplier");
        const weekendAdjust = stringArg(args, "weekend_adjust") as
          | WeekendAdjust
          | undefined;
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateBudget(doc, {
              budget_id: budgetId,
              ...(name !== undefined ? { name } : {}),
              ...(description !== undefined ? { description } : {}),
              ...(periodCount !== undefined ? { period_count: periodCount } : {}),
              ...(start !== undefined ? { start } : {}),
              ...(periodType !== undefined ? { period_type: periodType } : {}),
              ...(multiplier !== undefined ? { multiplier } : {}),
              ...(weekendAdjust !== undefined ? { weekend_adjust: weekendAdjust } : {}),
            }),
          {
            actor,
            action: "update_budget",
            describe: (result) => ({
              description: `Updated budget "${result.name}"`,
              refGuid: result.budget_id,
            }),
          },
        );
      }
      case "delete_budget": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const budgetId = requiredStringArg(args, "budget_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteBudget(doc, { budget_id: budgetId }),
          {
            actor,
            action: "delete_budget",
            describe: (result) => ({
              description: `Deleted budget "${result.name}"`,
              refGuid: result.budget_id,
            }),
          },
        );
      }
      case "update_price": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const priceId = requiredStringArg(args, "price_id");
        const time = stringArg(args, "time");
        const type = stringArg(args, "type");
        const value = stringArg(args, "value");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdatePrice(doc, {
              price_id: priceId,
              ...(time !== undefined ? { time } : {}),
              ...(type !== undefined ? { type } : {}),
              ...(value !== undefined ? { value } : {}),
            }),
          {
            actor,
            action: "update_price",
            describe: (result) => ({
              description: `Updated price ${result.commodity} in ${result.currency} on ${result.time}`,
              refGuid: result.price_id,
            }),
          },
        );
      }
      case "delete_price": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const priceId = requiredStringArg(args, "price_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeletePrice(doc, { price_id: priceId }),
          {
            actor,
            action: "delete_price",
            describe: (result) => ({
              description: `Deleted price ${result.price_id}`,
              refGuid: result.price_id,
            }),
          },
        );
      }
      case "update_statement": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const statementId = requiredStringArg(args, "statement_id");
        const periodStart = stringArg(args, "period_start");
        const periodEnd = stringArg(args, "period_end");
        const beginningBalance = stringArg(args, "beginning_balance");
        const endingBalance = stringArg(args, "ending_balance");
        const source = stringArg(args, "source");
        const reconciledAt =
          "reconciled_at" in args
            ? nullableStringArg(args, "reconciled_at")
            : undefined;
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateStatement(doc, {
              statement_id: statementId,
              ...(periodStart !== undefined ? { period_start: periodStart } : {}),
              ...(periodEnd !== undefined ? { period_end: periodEnd } : {}),
              ...(beginningBalance !== undefined
                ? { beginning_balance: beginningBalance }
                : {}),
              ...(endingBalance !== undefined ? { ending_balance: endingBalance } : {}),
              ...(source !== undefined ? { source } : {}),
              ...(reconciledAt !== undefined ? { reconciled_at: reconciledAt } : {}),
            }),
          {
            actor,
            action: "update_statement",
            describe: (result) => ({
              description: `Updated statement ${result.statement_id}`,
              refGuid: result.statement_id,
            }),
          },
        );
      }
      case "delete_statement": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const statementId = requiredStringArg(args, "statement_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteStatement(doc, { statement_id: statementId }),
          {
            actor,
            action: "delete_statement",
            describe: (result) => ({
              description: `Deleted statement ${result.statement_id}`,
              refGuid: result.statement_id,
            }),
          },
        );
      }
      case "create_customer": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const name = requiredStringArg(args, "name");
        const customerNumber = stringArg(args, "customer_number");
        const addressName = stringArg(args, "address_name");
        const addressLine1 = stringArg(args, "address_line1");
        const addressLine2 = stringArg(args, "address_line2");
        const phone = stringArg(args, "phone");
        const email = stringArg(args, "email");
        const notes = stringArg(args, "notes");
        const currency = stringArg(args, "currency");
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateCustomer(doc, defaultCurrency, {
              name,
              ...(customerNumber !== undefined
                ? { customer_number: customerNumber }
                : {}),
              ...(addressName !== undefined ? { address_name: addressName } : {}),
              ...(addressLine1 !== undefined ? { address_line1: addressLine1 } : {}),
              ...(addressLine2 !== undefined ? { address_line2: addressLine2 } : {}),
              ...(phone !== undefined ? { phone } : {}),
              ...(email !== undefined ? { email } : {}),
              ...(notes !== undefined ? { notes } : {}),
              ...(currency !== undefined ? { currency } : {}),
            }),
          {
            actor,
            action: "create_customer",
            describe: (result) => ({
              description: `Created customer "${result.name}"`,
              refGuid: result.customer_id,
            }),
          },
        );
      }
      case "update_customer": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const customerId = requiredStringArg(args, "customer_id");
        const name = stringArg(args, "name");
        const customerNumber = stringArg(args, "customer_number");
        const addressName = stringArg(args, "address_name");
        const addressLine1 = stringArg(args, "address_line1");
        const addressLine2 = stringArg(args, "address_line2");
        const phone = stringArg(args, "phone");
        const email = stringArg(args, "email");
        const notes = stringArg(args, "notes");
        const currency = stringArg(args, "currency");
        const active = booleanArg(args, "active");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateCustomer(doc, {
              customer_id: customerId,
              ...(name !== undefined ? { name } : {}),
              ...(customerNumber !== undefined
                ? { customer_number: customerNumber }
                : {}),
              ...(addressName !== undefined ? { address_name: addressName } : {}),
              ...(addressLine1 !== undefined ? { address_line1: addressLine1 } : {}),
              ...(addressLine2 !== undefined ? { address_line2: addressLine2 } : {}),
              ...(phone !== undefined ? { phone } : {}),
              ...(email !== undefined ? { email } : {}),
              ...(notes !== undefined ? { notes } : {}),
              ...(currency !== undefined ? { currency } : {}),
              ...(active !== undefined ? { active } : {}),
            }),
          {
            actor,
            action: "update_customer",
            describe: (result) => ({
              description: `Updated customer "${result.name}"`,
              refGuid: result.customer_id,
            }),
          },
        );
      }
      case "delete_customer": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const customerId = requiredStringArg(args, "customer_id");
        const customer = document.customer(customerId);
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteCustomer(doc, { customer_id: customerId }),
          {
            actor,
            action: "delete_customer",
            describe: (result) => ({
              description: `Deleted customer "${customer?.name ?? result.customer_id}"`,
              refGuid: result.customer_id,
            }),
          },
        );
      }
      case "create_vendor": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const name = requiredStringArg(args, "name");
        const vendorNumber = stringArg(args, "vendor_number");
        const addressName = stringArg(args, "address_name");
        const addressLine1 = stringArg(args, "address_line1");
        const addressLine2 = stringArg(args, "address_line2");
        const phone = stringArg(args, "phone");
        const email = stringArg(args, "email");
        const notes = stringArg(args, "notes");
        const currency = stringArg(args, "currency");
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateVendor(doc, defaultCurrency, {
              name,
              ...(vendorNumber !== undefined ? { vendor_number: vendorNumber } : {}),
              ...(addressName !== undefined ? { address_name: addressName } : {}),
              ...(addressLine1 !== undefined ? { address_line1: addressLine1 } : {}),
              ...(addressLine2 !== undefined ? { address_line2: addressLine2 } : {}),
              ...(phone !== undefined ? { phone } : {}),
              ...(email !== undefined ? { email } : {}),
              ...(notes !== undefined ? { notes } : {}),
              ...(currency !== undefined ? { currency } : {}),
            }),
          {
            actor,
            action: "create_vendor",
            describe: (result) => ({
              description: `Created vendor "${result.name}"`,
              refGuid: result.vendor_id,
            }),
          },
        );
      }
      case "update_vendor": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const vendorId = requiredStringArg(args, "vendor_id");
        const name = stringArg(args, "name");
        const vendorNumber = stringArg(args, "vendor_number");
        const addressName = stringArg(args, "address_name");
        const addressLine1 = stringArg(args, "address_line1");
        const addressLine2 = stringArg(args, "address_line2");
        const phone = stringArg(args, "phone");
        const email = stringArg(args, "email");
        const notes = stringArg(args, "notes");
        const currency = stringArg(args, "currency");
        const active = booleanArg(args, "active");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateVendor(doc, {
              vendor_id: vendorId,
              ...(name !== undefined ? { name } : {}),
              ...(vendorNumber !== undefined ? { vendor_number: vendorNumber } : {}),
              ...(addressName !== undefined ? { address_name: addressName } : {}),
              ...(addressLine1 !== undefined ? { address_line1: addressLine1 } : {}),
              ...(addressLine2 !== undefined ? { address_line2: addressLine2 } : {}),
              ...(phone !== undefined ? { phone } : {}),
              ...(email !== undefined ? { email } : {}),
              ...(notes !== undefined ? { notes } : {}),
              ...(currency !== undefined ? { currency } : {}),
              ...(active !== undefined ? { active } : {}),
            }),
          {
            actor,
            action: "update_vendor",
            describe: (result) => ({
              description: `Updated vendor "${result.name}"`,
              refGuid: result.vendor_id,
            }),
          },
        );
      }
      case "delete_vendor": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const vendorId = requiredStringArg(args, "vendor_id");
        const vendor = document.vendor(vendorId);
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteVendor(doc, { vendor_id: vendorId }),
          {
            actor,
            action: "delete_vendor",
            describe: (result) => ({
              description: `Deleted vendor "${vendor?.name ?? result.vendor_id}"`,
              refGuid: result.vendor_id,
            }),
          },
        );
      }
      case "create_invoice": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const customerId = requiredStringArg(args, "customer_id");
        const invoiceNumber = requiredStringArg(args, "invoice_number");
        const dateOpened = requiredStringArg(args, "date_opened");
        const notes = stringArg(args, "notes");
        const termsId = args.terms_id === null ? null : stringArg(args, "terms_id");
        const billingId = stringArg(args, "billing_id");
        const currency = stringArg(args, "currency");
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateInvoice(doc, defaultCurrency, {
              customer_id: customerId,
              invoice_number: invoiceNumber,
              date_opened: dateOpened,
              ...(notes !== undefined ? { notes } : {}),
              ...(termsId !== undefined ? { terms_id: termsId } : {}),
              ...(billingId !== undefined ? { billing_id: billingId } : {}),
              ...(currency !== undefined ? { currency } : {}),
            }),
          {
            actor,
            action: "create_invoice",
            describe: (result) => ({
              description: `Created invoice "${result.invoice_number}"`,
              refGuid: result.invoice_id,
            }),
          },
        );
      }
      case "update_invoice": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const invoiceId = requiredStringArg(args, "invoice_id");
        const invoiceNumber = stringArg(args, "invoice_number");
        const customerId = stringArg(args, "customer_id");
        const dateOpened = stringArg(args, "date_opened");
        const notes = stringArg(args, "notes");
        const termsId = args.terms_id === null ? null : stringArg(args, "terms_id");
        const billingId = stringArg(args, "billing_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateInvoice(doc, {
              invoice_id: invoiceId,
              ...(invoiceNumber !== undefined ? { invoice_number: invoiceNumber } : {}),
              ...(customerId !== undefined ? { customer_id: customerId } : {}),
              ...(dateOpened !== undefined ? { date_opened: dateOpened } : {}),
              ...(notes !== undefined ? { notes } : {}),
              ...(termsId !== undefined ? { terms_id: termsId } : {}),
              ...(billingId !== undefined ? { billing_id: billingId } : {}),
            }),
          {
            actor,
            action: "update_invoice",
            describe: (result) => ({
              description: `Updated invoice "${result.invoice_number}"`,
              refGuid: result.invoice_id,
            }),
          },
        );
      }
      case "add_invoice_line": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const invoiceId = requiredStringArg(args, "invoice_id");
        const taxTableId =
          args.tax_table_id === null ? null : stringArg(args, "tax_table_id");
        const taxable = booleanArg(args, "taxable");
        const taxIncluded = booleanArg(args, "tax_included");
        const discount = stringArg(args, "discount");
        const discountType = stringArg(args, "discount_type");
        const discountHow = stringArg(args, "discount_how");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolAddInvoiceLine(doc, {
              invoice_id: invoiceId,
              date: requiredStringArg(args, "date"),
              description: requiredStringArg(args, "description"),
              quantity: requiredStringArg(args, "quantity"),
              unit_price: requiredStringArg(args, "unit_price"),
              income_account_id: requiredStringArg(args, "income_account_id"),
              ...(taxTableId !== undefined ? { tax_table_id: taxTableId } : {}),
              ...(taxable !== undefined ? { taxable } : {}),
              ...(taxIncluded !== undefined ? { tax_included: taxIncluded } : {}),
              ...(discount !== undefined ? { discount } : {}),
              ...(discountType !== undefined
                ? { discount_type: discountType as "PERCENT" | "AMOUNT" }
                : {}),
              ...(discountHow !== undefined
                ? { discount_how: discountHow as "PRETAX" | "POSTTAX" }
                : {}),
            }),
          {
            actor,
            action: "create_invoice_line",
            describe: (result) => ({
              description: `Added line "${result.description}" to invoice ${result.invoice_id}`,
              refGuid: result.line_id,
            }),
          },
        );
      }
      case "update_invoice_line": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const invoiceId = requiredStringArg(args, "invoice_id");
        const lineId = requiredStringArg(args, "line_id");
        const date = stringArg(args, "date");
        const description = stringArg(args, "description");
        const quantity = stringArg(args, "quantity");
        const unitPrice = stringArg(args, "unit_price");
        const incomeAccountId = stringArg(args, "income_account_id");
        const taxTableId =
          args.tax_table_id === null ? null : stringArg(args, "tax_table_id");
        const taxable = booleanArg(args, "taxable");
        const taxIncluded = booleanArg(args, "tax_included");
        const discount = stringArg(args, "discount");
        const discountType = stringArg(args, "discount_type");
        const discountHow = stringArg(args, "discount_how");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateInvoiceLine(doc, {
              invoice_id: invoiceId,
              line_id: lineId,
              ...(date !== undefined ? { date } : {}),
              ...(description !== undefined ? { description } : {}),
              ...(quantity !== undefined ? { quantity } : {}),
              ...(unitPrice !== undefined ? { unit_price: unitPrice } : {}),
              ...(incomeAccountId !== undefined
                ? { income_account_id: incomeAccountId }
                : {}),
              ...(taxTableId !== undefined ? { tax_table_id: taxTableId } : {}),
              ...(taxable !== undefined ? { taxable } : {}),
              ...(taxIncluded !== undefined ? { tax_included: taxIncluded } : {}),
              ...(discount !== undefined ? { discount } : {}),
              ...(discountType !== undefined
                ? { discount_type: discountType as "PERCENT" | "AMOUNT" }
                : {}),
              ...(discountHow !== undefined
                ? { discount_how: discountHow as "PRETAX" | "POSTTAX" }
                : {}),
            }),
          {
            actor,
            action: "update_invoice_line",
            describe: (result) => ({
              description: `Updated line "${result.description}" on invoice ${result.invoice_id}`,
              refGuid: result.line_id,
            }),
          },
        );
      }
      case "delete_invoice_line": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const invoiceId = requiredStringArg(args, "invoice_id");
        const lineId = requiredStringArg(args, "line_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolDeleteInvoiceLine(doc, { invoice_id: invoiceId, line_id: lineId }),
          {
            actor,
            action: "delete_invoice_line",
            describe: (result) => ({
              description: `Removed line ${result.line_id} from invoice ${result.invoice_id}`,
              refGuid: result.line_id,
            }),
          },
        );
      }
      case "post_invoice": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const invoiceId = requiredStringArg(args, "invoice_id");
        const receivableId = requiredStringArg(args, "receivable_account_id");
        const postedDate = stringArg(args, "posted_date") ?? nowIso().slice(0, 10);
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        const invoiceNumber = document.invoice(invoiceId)?.invoiceNumber ?? invoiceId;
        const result = await this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolPostInvoice(
              doc,
              {
                invoice_id: invoiceId,
                receivable_account_id: receivableId,
                posted_date: postedDate,
              },
              defaultCurrency,
            ),
          {
            actor,
            action: "post_invoice",
            describe: (result) => ({
              description: `Posted invoice "${invoiceNumber}" for ${result.total}`,
              refGuid: result.invoice_id,
            }),
          },
        );
        if (!dryRun) {
          this.recordTransactionProvenance(bookId, result.transaction_id, actor, {
            kind: "invoice",
            label: `Invoice ${invoiceNumber}`,
            ref: invoiceId,
          });
        }
        return result;
      }
      case "delete_invoice": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const invoiceId = requiredStringArg(args, "invoice_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteInvoice(doc, { invoice_id: invoiceId }),
          {
            actor,
            action: "delete_invoice",
            describe: (result) => ({
              description: `Deleted invoice "${result.invoice_number}"`,
              refGuid: result.invoice_id,
            }),
          },
        );
      }
      case "create_bill": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const vendorId = requiredStringArg(args, "vendor_id");
        const billNumber = requiredStringArg(args, "bill_number");
        const dateOpened = requiredStringArg(args, "date_opened");
        const notes = stringArg(args, "notes");
        const termsId = args.terms_id === null ? null : stringArg(args, "terms_id");
        const billingId = stringArg(args, "billing_id");
        const currency = stringArg(args, "currency");
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateBill(doc, defaultCurrency, {
              vendor_id: vendorId,
              bill_number: billNumber,
              date_opened: dateOpened,
              ...(notes !== undefined ? { notes } : {}),
              ...(termsId !== undefined ? { terms_id: termsId } : {}),
              ...(billingId !== undefined ? { billing_id: billingId } : {}),
              ...(currency !== undefined ? { currency } : {}),
            }),
          {
            actor,
            action: "create_bill",
            describe: (result) => ({
              description: `Created bill "${result.bill_number}"`,
              refGuid: result.bill_id,
            }),
          },
        );
      }
      case "update_bill": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const billId = requiredStringArg(args, "bill_id");
        const billNumber = stringArg(args, "bill_number");
        const vendorId = stringArg(args, "vendor_id");
        const dateOpened = stringArg(args, "date_opened");
        const notes = stringArg(args, "notes");
        const termsId = args.terms_id === null ? null : stringArg(args, "terms_id");
        const billingId = stringArg(args, "billing_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateBill(doc, {
              bill_id: billId,
              ...(billNumber !== undefined ? { bill_number: billNumber } : {}),
              ...(vendorId !== undefined ? { vendor_id: vendorId } : {}),
              ...(dateOpened !== undefined ? { date_opened: dateOpened } : {}),
              ...(notes !== undefined ? { notes } : {}),
              ...(termsId !== undefined ? { terms_id: termsId } : {}),
              ...(billingId !== undefined ? { billing_id: billingId } : {}),
            }),
          {
            actor,
            action: "update_bill",
            describe: (result) => ({
              description: `Updated bill "${result.bill_number}"`,
              refGuid: result.bill_id,
            }),
          },
        );
      }
      case "add_bill_line": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const billId = requiredStringArg(args, "bill_id");
        const taxTableId =
          args.tax_table_id === null ? null : stringArg(args, "tax_table_id");
        const taxable = booleanArg(args, "taxable");
        const taxIncluded = booleanArg(args, "tax_included");
        const discount = stringArg(args, "discount");
        const discountType = stringArg(args, "discount_type");
        const discountHow = stringArg(args, "discount_how");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolAddBillLine(doc, {
              bill_id: billId,
              date: requiredStringArg(args, "date"),
              description: requiredStringArg(args, "description"),
              quantity: requiredStringArg(args, "quantity"),
              unit_price: requiredStringArg(args, "unit_price"),
              expense_account_id: requiredStringArg(args, "expense_account_id"),
              ...(taxTableId !== undefined ? { tax_table_id: taxTableId } : {}),
              ...(taxable !== undefined ? { taxable } : {}),
              ...(taxIncluded !== undefined ? { tax_included: taxIncluded } : {}),
              ...(discount !== undefined ? { discount } : {}),
              ...(discountType !== undefined
                ? { discount_type: discountType as "PERCENT" | "AMOUNT" }
                : {}),
              ...(discountHow !== undefined
                ? { discount_how: discountHow as "PRETAX" | "POSTTAX" }
                : {}),
            }),
          {
            actor,
            action: "create_bill_line",
            describe: (result) => ({
              description: `Added line "${result.description}" to bill ${result.bill_id}`,
              refGuid: result.line_id,
            }),
          },
        );
      }
      case "update_bill_line": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const billId = requiredStringArg(args, "bill_id");
        const lineId = requiredStringArg(args, "line_id");
        const date = stringArg(args, "date");
        const description = stringArg(args, "description");
        const quantity = stringArg(args, "quantity");
        const unitPrice = stringArg(args, "unit_price");
        const expenseAccountId = stringArg(args, "expense_account_id");
        const taxTableId =
          args.tax_table_id === null ? null : stringArg(args, "tax_table_id");
        const taxable = booleanArg(args, "taxable");
        const taxIncluded = booleanArg(args, "tax_included");
        const discount = stringArg(args, "discount");
        const discountType = stringArg(args, "discount_type");
        const discountHow = stringArg(args, "discount_how");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateBillLine(doc, {
              bill_id: billId,
              line_id: lineId,
              ...(date !== undefined ? { date } : {}),
              ...(description !== undefined ? { description } : {}),
              ...(quantity !== undefined ? { quantity } : {}),
              ...(unitPrice !== undefined ? { unit_price: unitPrice } : {}),
              ...(expenseAccountId !== undefined
                ? { expense_account_id: expenseAccountId }
                : {}),
              ...(taxTableId !== undefined ? { tax_table_id: taxTableId } : {}),
              ...(taxable !== undefined ? { taxable } : {}),
              ...(taxIncluded !== undefined ? { tax_included: taxIncluded } : {}),
              ...(discount !== undefined ? { discount } : {}),
              ...(discountType !== undefined
                ? { discount_type: discountType as "PERCENT" | "AMOUNT" }
                : {}),
              ...(discountHow !== undefined
                ? { discount_how: discountHow as "PRETAX" | "POSTTAX" }
                : {}),
            }),
          {
            actor,
            action: "update_bill_line",
            describe: (result) => ({
              description: `Updated line "${result.description}" on bill ${result.bill_id}`,
              refGuid: result.line_id,
            }),
          },
        );
      }
      case "delete_bill_line": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const billId = requiredStringArg(args, "bill_id");
        const lineId = requiredStringArg(args, "line_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteBillLine(doc, { bill_id: billId, line_id: lineId }),
          {
            actor,
            action: "delete_bill_line",
            describe: (result) => ({
              description: `Removed line ${result.line_id} from bill ${result.bill_id}`,
              refGuid: result.line_id,
            }),
          },
        );
      }
      case "post_bill": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const billId = requiredStringArg(args, "bill_id");
        const payableId = requiredStringArg(args, "payable_account_id");
        const postedDate = stringArg(args, "posted_date") ?? nowIso().slice(0, 10);
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        const billNumber = document.bill(billId)?.billNumber ?? billId;
        const result = await this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolPostBill(
              doc,
              {
                bill_id: billId,
                payable_account_id: payableId,
                posted_date: postedDate,
              },
              defaultCurrency,
            ),
          {
            actor,
            action: "post_bill",
            describe: (result) => ({
              description: `Posted bill "${billNumber}" for ${result.total}`,
              refGuid: result.bill_id,
            }),
          },
        );
        if (!dryRun) {
          this.recordTransactionProvenance(bookId, result.transaction_id, actor, {
            kind: "bill",
            label: `Bill ${billNumber}`,
            ref: billId,
          });
        }
        return result;
      }
      case "delete_bill": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const billId = requiredStringArg(args, "bill_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteBill(doc, { bill_id: billId }),
          {
            actor,
            action: "delete_bill",
            describe: (result) => ({
              description: `Deleted bill "${result.bill_number}"`,
              refGuid: result.bill_id,
            }),
          },
        );
      }
      case "pay_invoice": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const invoiceId = requiredStringArg(args, "invoice_id");
        const accountId = requiredStringArg(args, "account_id");
        const amount = stringArg(args, "amount");
        const date = stringArg(args, "date") ?? nowIso().slice(0, 10);
        const description = stringArg(args, "description");
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        const invoiceNumber = document.invoice(invoiceId)?.invoiceNumber ?? invoiceId;
        const result = await this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolPayInvoice(doc, defaultCurrency, {
              invoice_id: invoiceId,
              account_id: accountId,
              date,
              ...(amount !== undefined ? { amount } : {}),
              ...(description !== undefined ? { description } : {}),
            }),
          {
            actor,
            action: "pay_invoice",
            describe: (result) => ({
              description: `Recorded payment of ${result.amount} for invoice "${invoiceNumber}"`,
              refGuid: result.invoice_id,
            }),
          },
        );
        if (!dryRun) {
          this.recordTransactionProvenance(bookId, result.transaction_id, actor, {
            kind: "invoice_payment",
            label: `Payment for Invoice ${invoiceNumber}`,
            ref: invoiceId,
          });
        }
        return result;
      }
      case "pay_bill": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const billId = requiredStringArg(args, "bill_id");
        const accountId = requiredStringArg(args, "account_id");
        const amount = stringArg(args, "amount");
        const date = stringArg(args, "date") ?? nowIso().slice(0, 10);
        const description = stringArg(args, "description");
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        const billNumber = document.bill(billId)?.billNumber ?? billId;
        const result = await this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolPayBill(doc, defaultCurrency, {
              bill_id: billId,
              account_id: accountId,
              date,
              ...(amount !== undefined ? { amount } : {}),
              ...(description !== undefined ? { description } : {}),
            }),
          {
            actor,
            action: "pay_bill",
            describe: (result) => ({
              description: `Recorded payment of ${result.amount} for bill "${billNumber}"`,
              refGuid: result.bill_id,
            }),
          },
        );
        if (!dryRun) {
          this.recordTransactionProvenance(bookId, result.transaction_id, actor, {
            kind: "bill_payment",
            label: `Payment for Bill ${billNumber}`,
            ref: billId,
          });
        }
        return result;
      }
      case "aging_report": {
        const kind = requiredStringArg(args, "kind");
        if (kind !== "receivable" && kind !== "payable") {
          throw new GncXmlError('kind must be "receivable" or "payable"');
        }
        const asOf = stringArg(args, "as_of") ?? nowIso().slice(0, 10);
        return toolAgingReport(document, { kind, as_of: asOf });
      }
      case "owner_report": {
        const kind = requiredStringArg(args, "kind");
        if (kind !== "customer" && kind !== "vendor") {
          throw new GncXmlError('kind must be "customer" or "vendor"');
        }
        return toolOwnerReport(document, {
          kind,
          owner_id: requiredStringArg(args, "owner_id"),
          as_of: stringArg(args, "as_of") ?? nowIso().slice(0, 10),
        });
      }
      case "portfolio_report": {
        const asOf = stringArg(args, "as_of") ?? nowIso().slice(0, 10);
        const currency =
          stringArg(args, "currency") ?? this.bookById(bookId)?.currency ?? "USD";
        return toolPortfolioReport(document, { as_of: asOf, currency });
      }
      case "financial_calculator": {
        const solveFor = requiredStringArg(args, "solve_for");
        if (
          ![
            "future_value",
            "present_value",
            "payment",
            "periods",
            "periodic_rate",
          ].includes(solveFor)
        ) {
          throw new GncXmlError(`unknown solve_for "${solveFor}"`);
        }
        return toolFinancialCalculator({
          solve_for: solveFor as
            | "future_value"
            | "present_value"
            | "payment"
            | "periods"
            | "periodic_rate",
          ...(stringArg(args, "present_value") !== undefined
            ? { present_value: stringArg(args, "present_value") }
            : {}),
          ...(stringArg(args, "future_value") !== undefined
            ? { future_value: stringArg(args, "future_value") }
            : {}),
          ...(stringArg(args, "payment") !== undefined
            ? { payment: stringArg(args, "payment") }
            : {}),
          ...(stringArg(args, "periodic_rate") !== undefined
            ? { periodic_rate: stringArg(args, "periodic_rate") }
            : {}),
          ...(numberArg(args, "periods") !== undefined
            ? { periods: numberArg(args, "periods") }
            : {}),
          ...(booleanArg(args, "due_at_beginning") !== undefined
            ? { due_at_beginning: booleanArg(args, "due_at_beginning") }
            : {}),
        });
      }
      case "loan_repayment_schedule":
        return toolLoanRepaymentSchedule({
          principal: requiredStringArg(args, "principal"),
          annual_rate_percent: requiredStringArg(args, "annual_rate_percent"),
          term_months: requiredNumberArg(args, "term_months"),
          first_payment_date: requiredStringArg(args, "first_payment_date"),
          ...(stringArg(args, "extra_monthly") !== undefined
            ? { extra_monthly: stringArg(args, "extra_monthly") }
            : {}),
        });
      case "txf_export": {
        const scheduleRaw = requiredStringArg(args, "schedule");
        if (scheduleRaw !== "C" && scheduleRaw !== "E") {
          throw new GncXmlError('schedule must be "C" or "E"');
        }
        const from = stringArg(args, "from");
        const to = stringArg(args, "to");
        const today = nowIso().slice(0, 10);
        const [year, month, day] = today.split("-");
        const accounts = await this.reportAccountRows(bookId);
        const splits = await this.splitRowsInRange(bookId, {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
        });
        return toolTxfExport(accounts, splits, {
          schedule: scheduleRaw,
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          templateId: this.bookById(bookId)?.template_id ?? null,
          preparedDate: `${month}/${day}/${year}`,
        });
      }
      case "list_saved_reports":
        return {
          saved_reports: this.savedReportRows(bookId).map((row) => ({
            report_id: row.id,
            name: row.name,
            report_type: row.report_type,
            params: row.params,
            created_at: row.created_at,
          })),
        };
      case "save_report": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const reportName = requiredStringArg(args, "name");
        const reportType = requiredStringArg(args, "report_type");
        const params = (stringArg(args, "params") ?? "").replace(/^\?/, "");
        const allowed = new Set([
          "balance-sheet",
          "income-statement",
          "trial-balance",
          "cash-flow",
          "account-summary",
          "transaction",
          "reconciliation",
          "future-scheduled",
          "schedule-c",
          "schedule-e",
          "ar-aging",
          "ap-aging",
          "portfolio",
          "owner",
          "equity-statement",
          "multicolumn",
        ]);
        if (!reportName || !allowed.has(reportType)) {
          throw new GncXmlError("Enter a name and choose a valid report type.");
        }
        if (dryRun) {
          return { name: reportName, report_type: reportType, params, dry_run: true };
        }
        const id = newGuid();
        this.sql.exec(
          "INSERT INTO gcw_saved_reports (id, book_id, name, report_type, params, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          id,
          bookId,
          reportName,
          reportType,
          params,
          nowIso(),
        );
        this.logAudit(
          bookId,
          actor,
          "create_saved_report",
          `Saved report configuration "${reportName}" (${reportType})`,
          id,
        );
        return {
          report_id: id,
          name: reportName,
          report_type: reportType,
          params,
          dry_run: false,
        };
      }
      case "delete_saved_report": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const reportId = requiredStringArg(args, "report_id");
        const existing = this.rows<{ id: string; name: string }>(
          "SELECT id, name FROM gcw_saved_reports WHERE id = ? AND book_id = ?",
          reportId,
          bookId,
        )[0];
        if (!existing) throw new GncXmlError(`unknown report_id "${reportId}"`);
        if (!dryRun) {
          deleteSavedReport(this.sql, reportId, bookId);
          this.logAudit(
            bookId,
            actor,
            "delete_saved_report",
            `Deleted saved report "${existing.name}"`,
            reportId,
          );
        }
        return { report_id: reportId, deleted: !dryRun, dry_run: dryRun };
      }
      case "multicolumn_report": {
        const kind = requiredStringArg(args, "report");
        if (kind !== "income" && kind !== "balance") {
          throw new GncXmlError('report must be "income" or "balance"');
        }
        const today = nowIso().slice(0, 10);
        const year = stringArg(args, "year") ?? today.slice(0, 4);
        if (!/^\d{4}$/.test(year)) throw new GncXmlError("year must be four digits");
        const currency = stringArg(args, "currency");
        const accounts = await this.reportAccountRows(bookId);
        const months = Array.from({ length: 12 }, (_, index) => {
          const month = String(index + 1).padStart(2, "0");
          const end = `${year}-${month}-${String(daysInMonth(Number(year), index + 1)).padStart(2, "0")}`;
          return { label: `${year}-${month}`, from: `${year}-${month}-01`, to: end };
        });
        const columns: Array<{ label: string; totals: Map<string, Money> }> = [];
        for (const month of months) {
          const totals =
            kind === "income"
              ? await this.periodActivityTotals(
                  bookId,
                  accounts,
                  { from: month.from, to: month.to },
                  currency || undefined,
                )
              : await this.accountBalanceTotals(
                  bookId,
                  accounts,
                  month.to,
                  currency || undefined,
                );
          columns.push({ label: month.label, totals });
        }
        const accountRows = accounts.filter((account) =>
          columns.some(
            (column) => (column.totals.get(account.guid) ?? money(0n)).num !== 0n,
          ),
        );
        const valueFor = (
          account: ReportAccount,
          column: { totals: Map<string, Money> },
        ): Money => {
          const raw = column.totals.get(account.guid) ?? money(0n);
          if (kind === "income" && account.account_type === "INCOME")
            return negateMoney(raw);
          if (
            kind === "balance" &&
            (account.account_type === "LIABILITY" ||
              account.account_type === "EQUITY" ||
              account.account_type === "INCOME")
          ) {
            return negateMoney(raw);
          }
          return raw;
        };
        return {
          report: kind,
          year,
          currency: currency ?? this.bookById(bookId)?.currency ?? "USD",
          columns: columns.map((column) => ({ label: column.label })),
          rows: accountRows.map((account) => ({
            account_id: account.guid,
            name: account.name,
            type: account.account_type,
            amounts: Object.fromEntries(
              columns.map((column) => [
                column.label,
                formatMoney(valueFor(account, column), 100n),
              ]),
            ),
          })),
          totals: Object.fromEntries(
            columns.map((column) => [
              column.label,
              formatMoney(
                accounts
                  .filter((account) =>
                    kind === "income"
                      ? account.account_type === "INCOME" ||
                        account.account_type === "EXPENSE"
                      : isAssetAccountType(account.account_type),
                  )
                  .reduce(
                    (sum, account) => addMoney(sum, valueFor(account, column)),
                    money(0n),
                  ),
                100n,
              ),
            ]),
          ),
        };
      }
      case "list_securities":
        return toolListSecurities(document);
      case "create_security": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const space = requiredStringArg(args, "space");
        const id = requiredStringArg(args, "id");
        const name = stringArg(args, "name");
        const fraction = numberArg(args, "fraction");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateSecurity(doc, {
              space,
              id,
              ...(name !== undefined ? { name } : {}),
              ...(fraction !== undefined ? { fraction } : {}),
            }),
          {
            actor,
            action: "create_security",
            describe: () => ({
              description: `Created security ${space}:${id}`,
              refGuid: null,
            }),
          },
        );
      }
      case "update_security": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const space = requiredStringArg(args, "space");
        const id = requiredStringArg(args, "id");
        const name = stringArg(args, "name");
        const fraction = numberArg(args, "fraction");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateSecurity(doc, {
              space,
              id,
              ...(name !== undefined ? { name } : {}),
              ...(fraction !== undefined ? { fraction } : {}),
            }),
          {
            actor,
            action: "update_security",
            describe: () => ({
              description: `Updated security ${space}:${id}`,
              refGuid: null,
            }),
          },
        );
      }
      case "delete_security": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const space = requiredStringArg(args, "space");
        const id = requiredStringArg(args, "id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteSecurity(doc, { space, id }),
          {
            actor,
            action: "delete_security",
            describe: () => ({
              description: `Deleted security ${space}:${id}`,
              refGuid: null,
            }),
          },
        );
      }
      case "list_billing_terms":
        return toolListBillingTerms(document);
      case "create_billing_term": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const name = requiredStringArg(args, "name");
        const description = stringArg(args, "description");
        const dueDays = numberArg(args, "due_days");
        const discountDays = numberArg(args, "discount_days");
        const discount = stringArg(args, "discount");
        const cutoffDay = numberArg(args, "cutoff_day");
        const dueDay = numberArg(args, "due_day");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateBillTerm(doc, {
              name,
              ...(description !== undefined ? { description } : {}),
              ...(dueDays !== undefined ? { due_days: dueDays } : {}),
              ...(discountDays !== undefined ? { discount_days: discountDays } : {}),
              ...(discount !== undefined ? { discount } : {}),
              ...(cutoffDay !== undefined ? { cutoff_day: cutoffDay } : {}),
              ...(dueDay !== undefined ? { due_day: dueDay } : {}),
            }),
          {
            actor,
            action: "create_billterm",
            describe: (result) => ({
              description: `Created billing terms "${result.name}"`,
              refGuid: result.billing_term_id,
            }),
          },
        );
      }
      case "update_billing_term": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const id = requiredStringArg(args, "billing_term_id");
        const name = stringArg(args, "name");
        const description = stringArg(args, "description");
        const dueDays = numberArg(args, "due_days");
        const discountDays = numberArg(args, "discount_days");
        const discount = stringArg(args, "discount");
        const cutoffDay = numberArg(args, "cutoff_day");
        const dueDay = numberArg(args, "due_day");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateBillTerm(doc, {
              billing_term_id: id,
              ...(name !== undefined ? { name } : {}),
              ...(description !== undefined ? { description } : {}),
              ...(dueDays !== undefined ? { due_days: dueDays } : {}),
              ...(discountDays !== undefined ? { discount_days: discountDays } : {}),
              ...(discount !== undefined ? { discount } : {}),
              ...(cutoffDay !== undefined ? { cutoff_day: cutoffDay } : {}),
              ...(dueDay !== undefined ? { due_day: dueDay } : {}),
            }),
          {
            actor,
            action: "update_billterm",
            describe: (result) => ({
              description: `Updated billing terms "${result.name}"`,
              refGuid: result.billing_term_id,
            }),
          },
        );
      }
      case "delete_billing_term": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const id = requiredStringArg(args, "billing_term_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteBillTerm(doc, { billing_term_id: id }),
          {
            actor,
            action: "delete_billterm",
            describe: (result) => ({
              description: "Deleted billing terms",
              refGuid: result.billing_term_id,
            }),
          },
        );
      }
      case "list_tax_tables":
        return toolListTaxTables(document);
      case "create_tax_table": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const name = requiredStringArg(args, "name");
        const entries = taxTableEntriesArg(args);
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolCreateTaxTable(doc, { name, entries }),
          {
            actor,
            action: "create_taxtable",
            describe: (result) => ({
              description: `Created tax table "${result.name}"`,
              refGuid: result.tax_table_id,
            }),
          },
        );
      }
      case "update_tax_table": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const id = requiredStringArg(args, "tax_table_id");
        const name = stringArg(args, "name");
        const entries =
          args.entries === undefined ? undefined : taxTableEntriesArg(args);
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateTaxTable(doc, {
              tax_table_id: id,
              ...(name !== undefined ? { name } : {}),
              ...(entries !== undefined ? { entries } : {}),
            }),
          {
            actor,
            action: "update_taxtable",
            describe: (result) => ({
              description: `Updated tax table "${result.name}"`,
              refGuid: result.tax_table_id,
            }),
          },
        );
      }
      case "delete_tax_table": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const id = requiredStringArg(args, "tax_table_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteTaxTable(doc, { tax_table_id: id }),
          {
            actor,
            action: "delete_taxtable",
            describe: (result) => ({
              description: "Deleted tax table",
              refGuid: result.tax_table_id,
            }),
          },
        );
      }
      case "list_employees":
        return toolListEmployees(document);
      case "create_employee": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const username = requiredStringArg(args, "username");
        const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateEmployee(doc, defaultCurrency, {
              username,
              ...((stringArg(args, "employee_number") ??
                stringArg(args, "employee_id")) !== undefined
                ? {
                    employee_number:
                      stringArg(args, "employee_number") ??
                      stringArg(args, "employee_id"),
                  }
                : {}),
              ...(stringArg(args, "address_name") !== undefined
                ? { address_name: stringArg(args, "address_name") }
                : {}),
              ...(stringArg(args, "address_line1") !== undefined
                ? { address_line1: stringArg(args, "address_line1") }
                : {}),
              ...(stringArg(args, "address_line2") !== undefined
                ? { address_line2: stringArg(args, "address_line2") }
                : {}),
              ...(stringArg(args, "phone") !== undefined
                ? { phone: stringArg(args, "phone") }
                : {}),
              ...(stringArg(args, "email") !== undefined
                ? { email: stringArg(args, "email") }
                : {}),
              ...(stringArg(args, "language") !== undefined
                ? { language: stringArg(args, "language") }
                : {}),
              ...(stringArg(args, "acl") !== undefined
                ? { acl: stringArg(args, "acl") }
                : {}),
              ...(booleanArg(args, "active") !== undefined
                ? { active: booleanArg(args, "active") }
                : {}),
              ...(stringArg(args, "workday") !== undefined
                ? { workday: stringArg(args, "workday") }
                : {}),
              ...(stringArg(args, "rate") !== undefined
                ? { rate: stringArg(args, "rate") }
                : {}),
              ...(stringArg(args, "currency") !== undefined
                ? { currency: stringArg(args, "currency") }
                : {}),
              ...(stringArg(args, "ccard_account_id") !== undefined
                ? { ccard_account_id: stringArg(args, "ccard_account_id") }
                : {}),
            }),
          {
            actor,
            action: "create_employee",
            describe: (result) => ({
              description: `Created employee "${result.username}"`,
              refGuid: result.employee_id,
            }),
          },
        );
      }
      case "update_employee": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const employeeId = requiredStringArg(args, "employee_id");
        const username = stringArg(args, "username");
        const newEmployeeId =
          stringArg(args, "employee_number") ?? stringArg(args, "new_employee_id");
        const addressName = stringArg(args, "address_name");
        const addressLine1 = stringArg(args, "address_line1");
        const addressLine2 = stringArg(args, "address_line2");
        const phone = stringArg(args, "phone");
        const email = stringArg(args, "email");
        const language = stringArg(args, "language");
        const acl = stringArg(args, "acl");
        const active = booleanArg(args, "active");
        const workday = stringArg(args, "workday");
        const rate = stringArg(args, "rate");
        const currency = stringArg(args, "currency");
        const ccard =
          args.ccard_account_id === null ? null : stringArg(args, "ccard_account_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateEmployee(doc, {
              employee_id: employeeId,
              ...(username !== undefined ? { username } : {}),
              ...(newEmployeeId !== undefined
                ? { employee_number: newEmployeeId }
                : {}),
              ...(addressName !== undefined ? { address_name: addressName } : {}),
              ...(addressLine1 !== undefined ? { address_line1: addressLine1 } : {}),
              ...(addressLine2 !== undefined ? { address_line2: addressLine2 } : {}),
              ...(phone !== undefined ? { phone } : {}),
              ...(email !== undefined ? { email } : {}),
              ...(language !== undefined ? { language } : {}),
              ...(acl !== undefined ? { acl } : {}),
              ...(active !== undefined ? { active } : {}),
              ...(workday !== undefined ? { workday } : {}),
              ...(rate !== undefined ? { rate } : {}),
              ...(currency !== undefined ? { currency } : {}),
              ...(ccard !== undefined ? { ccard_account_id: ccard } : {}),
            }),
          {
            actor,
            action: "update_employee",
            describe: (result) => ({
              description: `Updated employee "${result.username}"`,
              refGuid: result.employee_id,
            }),
          },
        );
      }
      case "delete_employee": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const employeeId = requiredStringArg(args, "employee_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteEmployee(doc, { employee_id: employeeId }),
          {
            actor,
            action: "delete_employee",
            describe: (result) => ({
              description: "Deleted employee",
              refGuid: result.employee_id,
            }),
          },
        );
      }
      case "list_jobs":
        return toolListJobs(document);
      case "create_job": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const jobNumber = requiredStringArg(args, "job_number");
        const jobName = requiredStringArg(args, "name");
        const reference = stringArg(args, "reference");
        const ownerId = stringArg(args, "owner_id");
        const ownerType = stringArg(args, "owner_type");
        const active = booleanArg(args, "active");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolCreateJob(doc, {
              job_number: jobNumber,
              name: jobName,
              ...(reference !== undefined ? { reference } : {}),
              ...(ownerId !== undefined ? { owner_id: ownerId } : {}),
              ...(ownerType === "gncCustomer" || ownerType === "gncVendor"
                ? { owner_type: ownerType }
                : {}),
              ...(active !== undefined ? { active } : {}),
            }),
          {
            actor,
            action: "create_job",
            describe: (result) => ({
              description: `Created job "${result.name}"`,
              refGuid: result.job_id,
            }),
          },
        );
      }
      case "update_job": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const jobId = requiredStringArg(args, "job_id");
        const jobNumber = stringArg(args, "job_number");
        const jobName = stringArg(args, "name");
        const reference = stringArg(args, "reference");
        const ownerId = stringArg(args, "owner_id");
        const ownerType = stringArg(args, "owner_type");
        const active = booleanArg(args, "active");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) =>
            toolUpdateJob(doc, {
              job_id: jobId,
              ...(jobNumber !== undefined ? { job_number: jobNumber } : {}),
              ...(jobName !== undefined ? { name: jobName } : {}),
              ...(reference !== undefined ? { reference } : {}),
              ...(ownerId !== undefined ? { owner_id: ownerId } : {}),
              ...(ownerType === "gncCustomer" || ownerType === "gncVendor"
                ? { owner_type: ownerType }
                : {}),
              ...(active !== undefined ? { active } : {}),
            }),
          {
            actor,
            action: "update_job",
            describe: (result) => ({
              description: `Updated job "${result.name}"`,
              refGuid: result.job_id,
            }),
          },
        );
      }
      case "delete_job": {
        const dryRun = booleanArg(args, "dry_run") ?? false;
        const jobId = requiredStringArg(args, "job_id");
        return this.mcpWrite(
          bookId,
          document,
          dryRun,
          (doc) => toolDeleteJob(doc, { job_id: jobId }),
          {
            actor,
            action: "delete_job",
            describe: (result) => ({
              description: "Deleted job",
              refGuid: result.job_id,
            }),
          },
        );
      }
      default:
        throw new UnknownMcpToolError(name);
    }
  }

  /**
   * Runs `fn` against either the live, cached document (saved back
   * afterward) or, when `dryRun`, a disposable clone parsed fresh from its
   * own serialized XML -- the same guarantee saldima-mcp's own
   * `withBookWrite` gives a `dry_run` write its own throwaway parse for
   * (see that repo's `with-book.ts`): a dry run must never be able to
   * leave a stray mutation in the document every other MCP call and
   * `/app/*` route shares for the life of this Book DO.
   *
   * `audit`, when given, appends one `gcw_audit_log` row after a real
   * (non-`dry_run`) write succeeds -- never for a `dry_run`, which changes
   * nothing durable and would otherwise log a mutation that never
   * happened. `describe` sees the tool's own result so it can pull a
   * created GUID (e.g. a new transaction's id) out of it for `ref_guid`.
   * This parameter is optional only while the remaining MCP write tools
   * are instrumented call site by call site (see `mcp-write-tools`'s
   * instrumentation PR); every `mcpWrite` call is expected to pass it once
   * that lands.
   */
  private async mcpWrite<T extends object>(
    bookId: string,
    liveDocument: GncXmlDocument,
    dryRun: boolean,
    fn: (document: GncXmlDocument) => T,
    audit?: {
      actor: AuditActor;
      action: AuditAction;
      /**
       * Returns `null` to skip logging entirely -- for a tool like
       * `complete_statement_reconciliation` whose "real" (non-`dry_run`)
       * result can still be a no-op (the statement didn't balance, so
       * nothing was actually reconciled); logging would otherwise claim a
       * mutation that never happened.
       */
      describe: (result: T) => { description: string; refGuid: string | null } | null;
    },
  ): Promise<T & { dry_run: boolean }> {
    if (dryRun) {
      const clone = GncXmlDocument.parseChunks(liveDocument.serializeChunks());
      return { ...fn(clone), dry_run: true };
    }
    const result = fn(liveDocument);
    await this.store.save(bookId, liveDocument, nowIso());
    if (audit) {
      const described = audit.describe(result);
      if (described) {
        this.logAudit(
          bookId,
          audit.actor,
          audit.action,
          described.description,
          described.refGuid,
        );
      }
    }
    return { ...result, dry_run: false };
  }

  private bookRows(): BookRow[] {
    return this.rows<BookRow>(
      `SELECT id, name, template_id, currency, created_at
       FROM gcw_books ORDER BY created_at, id`,
    );
  }

  /**
   * The one "create a book" implementation, shared by the web `/app/books`
   * POST handler (`createBook`) and the MCP `create_book` tool: insert the
   * `gcw_books` row, then seed its chart of accounts exactly the way the
   * web form's "New Book" already does. Callers validate input first
   * (`validateBookInput`) -- this assumes `template` is already a real
   * `TemplateId` and `currency` an already-normalised ISO 4217 code.
   */
  private async insertBook(
    name: string,
    template: TemplateId,
    currency: string,
  ): Promise<BookRow> {
    const id = newGuid();
    const createdAt = nowIso();
    this.sql.exec(
      `INSERT INTO gcw_books (id, name, template_id, currency, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      id,
      name,
      template,
      currency,
      createdAt,
    );
    await this.seedAccounts(templateById(template), id);
    return { id, name, template_id: template, currency, created_at: createdAt };
  }

  private bookById(id: string): BookRow | null {
    return (
      this.rows<BookRow>(
        `SELECT id, name, template_id, currency, created_at
         FROM gcw_books WHERE id = ? LIMIT 1`,
        id,
      )[0] ?? null
    );
  }

  private currentBookId(c: BookContext): string {
    const cookie = readCookie(c.req.header("cookie") ?? null, BOOK_COOKIE);
    return resolveBookId(
      cookie,
      this.bookRows().map((book) => book.id),
    );
  }

  /**
   * An MCP access token's own notion of "the book this session's tool
   * calls operate on" -- set by `switch_book`, stored on the token itself
   * (`gcw_oauth_tokens.current_book_id`), and never the human web UI's
   * `book` cookie `currentBookId` reads. A token that has never called
   * `switch_book` (`currentBookId` here is `null`), or whose chosen book
   * was since deleted, falls back to the exact same "oldest book" default
   * the cookie path uses for an unrecognised/missing cookie.
   */
  private resolveMcpBookId(currentBookId: string | null): string {
    if (currentBookId && this.bookById(currentBookId)) return currentBookId;
    return resolveBookId(
      null,
      this.bookRows().map((book) => book.id),
    );
  }

  private activeBook(c: BookContext): BookRow {
    const bookId = c.get("bookId");
    return (
      this.bookById(bookId) ?? {
        id: bookId,
        name: DEFAULT_BOOK_NAME,
        template_id: "personal",
        currency: "USD",
        created_at: "",
      }
    );
  }

  private bookCount(): number {
    const rows = this.rows<{ count: number }>(
      "SELECT count(*) AS count FROM gcw_books",
    );
    return Number(rows[0]?.count ?? 0);
  }

  private async accountRows(bookId: string): Promise<AccountRow[]> {
    const document = await this.store.get(bookId);
    if (!document) return [];
    return document
      .accounts()
      .map(toAccountRow)
      .sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      );
  }

  /** What the Accounts window shows: no structural ROOT and no template tree. */
  private async visibleAccountRows(bookId: string): Promise<AccountRow[]> {
    const rows = await this.accountRows(bookId);
    const excluded = new Set<string>();
    const templateRoot = rows.find(
      (row) =>
        row.account_type === "ROOT" &&
        row.name.trim().toLowerCase() === "template root",
    )?.guid;
    if (templateRoot) {
      const children = new Map<string, string[]>();
      for (const row of rows) {
        if (!row.parent_guid) continue;
        const list = children.get(row.parent_guid) ?? [];
        list.push(row.guid);
        children.set(row.parent_guid, list);
      }
      const mark = (guid: string): void => {
        if (excluded.has(guid)) return;
        excluded.add(guid);
        for (const child of children.get(guid) ?? []) mark(child);
      };
      mark(templateRoot);
    }
    return rows.filter((row) => row.account_type !== "ROOT" && !excluded.has(row.guid));
  }

  /** The visible accounts, shaped for `./reports.ts`'s report functions -- shared by `reportsPage` and the MCP report tools. */
  private async reportAccountRows(bookId: string): Promise<ReportAccount[]> {
    const visible = await this.visibleAccountRows(bookId);
    return visible.map((row) => ({
      guid: row.guid,
      name: row.name,
      account_type: row.account_type,
      parent_guid: row.parent_guid,
      placeholder: row.placeholder,
      commodity: row.commodity,
      taxLineCode: row.taxLineCode,
    }));
  }

  /**
   * Every split belonging to a transaction in `[from, to]` (optionally
   * restricted to one account), shaped identically to `splitRows`, but via
   * `GncXmlDocument.transactionsMatching` -- which finds the matching
   * transactions from its own sorted index first, and only then
   * materializes that bounded subset -- instead of `splitRows`'s
   * `document.transactions()` (every transaction in the book).
   *
   * Feeds the date-range-scoped report pages (Transaction Report, the
   * general-ledger CSV/XLSX export, Cash Flow Statement's in-period rows):
   * all of them already filter `splitRows`'s whole-book result down to the
   * same period/account via `transactionReport`/`cashFlowStatement`'s own
   * `inPeriod`/`accountGuid` checks, so scoping it upstream here instead is
   * behavior-preserving -- the accountGuid filter here is at the
   * transaction level (any split touching that account), matching
   * `transactionReport`'s need to see every split of a matched transaction
   * (e.g. the other leg of a transfer), not just the one in that account.
   */
  private async splitRowsInRange(
    bookId: string,
    options: { accountGuid?: string; from?: string; to?: string } = {},
  ): Promise<ReportSplit[]> {
    const document = await this.store.get(bookId);
    if (!document) return [];
    const { transactions } = document.transactionsMatching({
      ...(options.accountGuid !== undefined
        ? { accountGuid: options.accountGuid }
        : {}),
      ...(options.from !== undefined ? { from: options.from } : {}),
      ...(options.to !== undefined ? { to: options.to } : {}),
    });
    return transactions.flatMap((transaction) => {
      const closing = document.transactionIsClosing(transaction.guid);
      return transaction.splits.map((split) => ({
        accountGuid: split.accountGuid,
        value: split.value,
        date: transaction.datePosted,
        transactionGuid: transaction.guid,
        description: transaction.description,
        transactionNum: transaction.num,
        closing,
        voided: transaction.voided,
        reconcileState: split.reconcileState,
        reconcileDate: split.reconcileDate,
        currency: transaction.currency,
        ...(split.memo ? { memo: split.memo } : {}),
      }));
    });
  }

  private async balanceMap(bookId: string): Promise<Map<string, Money>> {
    const document = await this.store.get(bookId);
    const balances = new Map<string, Money>();
    if (!document) return balances;
    for (const account of document.accounts()) {
      balances.set(account.guid, document.accountBalanceAsOf(account.guid));
    }
    return balances;
  }

  /**
   * Per-account cumulative balances as of a single date (defaults to "now",
   * i.e. all-time), via `GncXmlDocument.accountBalanceAsOf` -- O(log n) per
   * account against its checkpoint index -- instead of summing every split
   * in the whole book via `splitRows`. Feeds the `*FromTotals` report
   * functions in `./reports.ts` for the point-in-time reports (trial
   * balance, balance sheet) and the equivalent MCP tools.
   */
  /** Converts transaction-currency report splits to one report currency at `asOf`. */
  private convertReportSplits(
    document: GncXmlDocument,
    splits: readonly ReportSplit[],
    targetCurrency: string,
    asOf: string,
    bookCurrency: string,
  ): ReportSplit[] {
    const target = { space: "CURRENCY", id: targetCurrency };
    const cache = new Map<string, Money>();
    return splits.map((split) => {
      const source = split.currency ?? { space: "CURRENCY", id: bookCurrency };
      if (source.space === target.space && source.id === target.id) return split;
      const key = `${source.space}:${source.id}`;
      let factor = cache.get(key);
      if (!factor) {
        const price = document.nearestPrice(source, target, asOf);
        if (!price) {
          throw new GncXmlError(
            `No price for ${source.space}:${source.id} in ${target.space}:${target.id} as of ${asOf}`,
          );
        }
        factor = price.value;
        cache.set(key, factor);
      }
      return { ...split, value: multiplyMoney(split.value, factor) };
    });
  }

  private async accountBalanceTotals(
    bookId: string,
    accounts: readonly ReportAccount[],
    asOf?: string,
    currency?: string,
  ): Promise<Map<string, Money>> {
    const document = await this.store.get(bookId);
    const totals = new Map<string, Money>();
    if (!document) return totals;
    if (currency) {
      return this.convertedAccountTotals(document, accounts, {
        ...(asOf !== undefined ? { asOf } : {}),
        targetCurrency: currency,
        bookCurrency: this.bookById(bookId)?.currency ?? "USD",
      });
    }
    for (const account of accounts) {
      totals.set(account.guid, document.accountBalanceAsOf(account.guid, asOf));
    }
    return totals;
  }

  /**
   * Multi-currency report totals: each account's own commodity balance
   * (sum of split `quantity`, matching GnuCash) converted to the requested
   * report currency through the book's stored Price Database nearest to the
   * report's as-of/end date. `null` price is never guessed as 1:1.
   */
  private convertedAccountTotals(
    document: GncXmlDocument,
    accounts: readonly ReportAccount[],
    options: {
      readonly asOf?: string;
      readonly from?: string;
      readonly to?: string;
      readonly targetCurrency: string;
      readonly bookCurrency: string;
      readonly period?: boolean;
    },
  ): Map<string, Money> {
    const bookCurrency = options.bookCurrency;
    const targetRef = { space: "CURRENCY", id: options.targetCurrency };
    const conversionDate = options.asOf ?? options.to ?? nowIso().slice(0, 10);
    const { transactions } = document.transactionsMatching({
      ...(options.from !== undefined ? { from: options.from } : {}),
      ...(options.to !== undefined ? { to: options.to } : {}),
    });
    const quantities = new Map<string, Money>();
    for (const transaction of transactions) {
      if (options.period && document.transactionIsClosing(transaction.guid)) {
        continue;
      }
      for (const split of transaction.splits) {
        quantities.set(
          split.accountGuid,
          addMoney(quantities.get(split.accountGuid) ?? money(0n), split.quantity),
        );
      }
    }
    const totals = new Map<string, Money>();
    for (const account of accounts) {
      const raw = quantities.get(account.guid) ?? money(0n);
      if (raw.num === 0n) {
        totals.set(account.guid, money(0n));
        continue;
      }
      const sourceRef = account.commodity ?? { space: "CURRENCY", id: bookCurrency };
      if (sourceRef.space === targetRef.space && sourceRef.id === targetRef.id) {
        totals.set(account.guid, raw);
        continue;
      }
      const price = document.nearestPrice(sourceRef, targetRef, conversionDate);
      if (!price) {
        throw new GncXmlError(
          `No price for ${sourceRef.space}:${sourceRef.id} in ${targetRef.space}:${targetRef.id} as of ${conversionDate}`,
        );
      }
      totals.set(account.guid, multiplyMoney(raw, price.value));
    }
    return totals;
  }

  /**
   * Per-account activity totals for `period` (defaults to no bound, i.e.
   * all time) -- the income-statement/range equivalent of
   * `accountBalanceTotals`. Computed as `accountBalanceAsOf(to) -
   * accountBalanceAsOf(dayBeforeFrom)` per account: cumulative balances
   * are additive, so that difference is exactly the sum of splits dated
   * within `[from, to]` -- see `incomeStatementFromTotals`'s own doc for
   * why a single `accountBalanceAsOf` call can't serve a ranged report by
   * itself.
   */
  private async periodActivityTotals(
    bookId: string,
    accounts: readonly ReportAccount[],
    period?: ReportPeriod,
    currency?: string,
  ): Promise<Map<string, Money>> {
    const document = await this.store.get(bookId);
    const totals = new Map<string, Money>();
    if (!document) return totals;
    if (currency) {
      return this.convertedAccountTotals(document, accounts, {
        ...(period?.from !== undefined ? { from: period.from } : {}),
        ...(period?.to !== undefined ? { to: period.to } : {}),
        targetCurrency: currency,
        bookCurrency: this.bookById(bookId)?.currency ?? "USD",
        period: true,
      });
    }
    const dayBeforeFrom = period?.from ? addDays(period.from, -1) : undefined;
    for (const account of accounts) {
      const upToEnd = document.accountBalanceAsOf(account.guid, period?.to);
      const before = dayBeforeFrom
        ? document.accountBalanceAsOf(account.guid, dayBeforeFrom)
        : money(0n);
      totals.set(account.guid, subtractMoney(upToEnd, before));
    }
    // Closing entries zero income/expense accounts but are not operating
    // activity -- desktop GnuCash's Income Statement excludes them. Subtract
    // any closing splits in the period so the period result is real activity.
    const { transactions } = document.transactionsMatching({
      ...(period?.from ? { from: period.from } : {}),
      ...(period?.to ? { to: period.to } : {}),
    });
    for (const transaction of transactions) {
      if (!document.transactionIsClosing(transaction.guid)) continue;
      for (const split of transaction.splits) {
        const current = totals.get(split.accountGuid);
        if (current === undefined) continue;
        totals.set(split.accountGuid, subtractMoney(current, split.value));
      }
    }
    return totals;
  }

  /**
   * `cashFlowStatement`'s `beginningCashOverride`: the sum of every bank/
   * cash account's cumulative balance strictly before `from` (0 if `from`
   * is omitted, matching the "no lower bound" case), via
   * `GncXmlDocument.accountBalanceAsOf` -- O(log n) per cash account against
   * its own checkpoint index -- instead of summing every historical split
   * for those accounts the way `cashFlowStatement` does on its own when no
   * override is given.
   */
  private async cashBalanceBefore(
    bookId: string,
    accounts: readonly ReportAccount[],
    from: string | undefined,
  ): Promise<Money> {
    if (!from) return money(0n);
    const cashAccounts = accounts.filter((account) =>
      isCashAccountType(account.account_type),
    );
    const dayBeforeFrom = addDays(from, -1);
    const totals = await this.accountBalanceTotals(bookId, cashAccounts, dayBeforeFrom);
    let total = money(0n);
    for (const value of totals.values()) total = addMoney(total, value);
    return total;
  }

  /**
   * Bootstraps a brand-new book's live XML document (a fresh company or the
   * owner's first book) and creates its chart of accounts from a template.
   */
  private async seedAccounts(template: BookTemplate, bookId: string): Promise<void> {
    const currency = this.bookById(bookId)?.currency ?? "USD";
    const bookGuid = (await sha256Hex(`${this.state.id.toString()}:${bookId}`)).slice(
      0,
      32,
    );
    const document = await this.store.replace(
      bookId,
      {
        bookGuid,
        currencyCode: currency,
        fraction: 100,
        accounts: [],
        transactions: [],
      },
      nowIso(),
    );
    const root = document.accounts().find((account) => account.type === "ROOT");
    if (!root) throw new Error("bootstrap book has no root account");
    const commodity = { space: "CURRENCY", id: currency };
    const guids = new Map<string, string>();
    for (const row of flattenTemplate(template)) {
      const parentGuid = row.parentPath
        ? (guids.get(row.parentPath) ?? root.guid)
        : root.guid;
      const account = document.createAccount(
        {
          name: row.name,
          type: row.type,
          parentGuid,
          commodity,
          code: row.code ?? "",
          hidden: row.hidden,
          placeholder: row.placeholder,
        },
        newGuid(),
      );
      guids.set(row.path, account.guid);
    }
    await this.store.save(bookId, document, nowIso());
  }

  private async accountsTree(bookId: string): Promise<AccountNode[]> {
    const rows = await this.visibleAccountRows(bookId);
    const nodes = new Map<string, AccountNode>();
    for (const row of rows) nodes.set(row.guid, { ...row, children: [] });
    const roots: AccountNode[] = [];
    for (const row of rows) {
      const node = nodes.get(row.guid);
      if (!node) continue;
      const parent = row.parent_guid ? nodes.get(row.parent_guid) : undefined;
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
    const sort = (list: AccountNode[]): void => {
      list.sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      );
      for (const node of list) sort(node.children);
    };
    sort(roots);
    return roots;
  }

  private renderAccountTree(
    nodes: AccountNode[],
    depth = 0,
    balances: ReadonlyMap<string, Money> = new Map(),
  ): string {
    if (nodes.length === 0) return `<p class="muted">No accounts yet.</p>`;
    const items = nodes
      .map((node) => {
        const flags = [
          node.hidden ? "hidden" : "",
          node.placeholder ? "placeholder" : "",
        ]
          .filter(Boolean)
          .join(" · ");
        const balance = balances.get(node.guid);
        const amount = balance ? formatMoney(balance, 100n) : "0.00";
        // Real GnuCash desktop behaviour: clicking an account name opens its
        // register (here, the General Journal filtered to just this
        // account, the same `?account=<guid>` drill-down PR #164 added for
        // report pages), not an edit form. Editing is still one click away,
        // just via journalPage's own "Edit account" button once filtered.
        const row = `<a href="/app/journal?account=${escapeHtml(node.guid)}"><strong>${escapeHtml(node.name)}</strong></a>
<span class="chip type-${escapeHtml(node.account_type.toLowerCase())}">${escapeHtml(accountTypeLabel(node.account_type))}</span>${flags ? `<span class="muted">${flags}</span>` : ""}<span class="amount">${amount}</span>`;
        const open = `<li data-account-guid="${escapeHtml(node.guid)}" data-account-name="${escapeHtml(node.name)}">
${row}
${this.renderAccountTree(node.children, depth + 1, balances)}
</li>`;
        const folded = `<li data-account-guid="${escapeHtml(node.guid)}" data-account-name="${escapeHtml(node.name)}">
<details open><summary>${row}</summary>
${this.renderAccountTree(node.children, depth + 1, balances)}
</details>
</li>`;
        return node.children.length === 0 ? open : folded;
      })
      .join("");
    return `<ul class="accounts">${items}</ul>`;
  }

  private async accountOptions(
    bookId: string,
    exclude: ReadonlySet<string> = new Set(),
    selected = "",
  ): Promise<string> {
    const rows = await this.visibleAccountRows(bookId);
    const paths = accountRowPaths(rows);
    const visit = (nodes: AccountNode[], depth: number): string =>
      nodes
        .map((node) => {
          if (exclude.has(node.guid)) return "";
          // The full path, not just the leaf name: two different accounts
          // can share a leaf name under different parents (e.g. two
          // "Checking" accounts in different top-level categories), and
          // this indentation alone can't disambiguate them in a flat
          // <select> -- two same-named accounts at the same depth would
          // render identically.
          const label = `${"  ".repeat(depth)}${paths.get(node.guid) ?? node.name} (${accountTypeLabel(node.account_type)})`;
          const chosen = node.guid === selected ? " selected" : "";
          return `<option value="${escapeHtml(node.guid)}"${chosen}>${escapeHtml(label)}</option>${visit(node.children, depth + 1)}`;
        })
        .join("");
    const tree = await this.accountsTree(bookId);
    return `<option value=""${selected === "" ? " selected" : ""}>No parent (top level)</option>${visit(tree, 0)}`;
  }

  private async accountByGuid(
    guid: string,
    bookId: string,
  ): Promise<AccountRow | null> {
    const document = await this.store.get(bookId);
    const account = document?.account(guid);
    return account ? toAccountRow(account) : null;
  }

  /** Structural roots and template accounts are never edited from the tree. */
  private async editableAccount(
    guid: string,
    bookId: string,
  ): Promise<AccountRow | null> {
    const account = await this.accountByGuid(guid, bookId);
    if (!account) return null;
    const visible = await this.visibleAccountRows(bookId);
    return visible.some((row) => row.guid === guid) ? account : null;
  }

  private async descendantGuids(guid: string, bookId: string): Promise<Set<string>> {
    const rows = await this.visibleAccountRows(bookId);
    const children = new Map<string, string[]>();
    for (const row of rows) {
      if (row.parent_guid) {
        const list = children.get(row.parent_guid) ?? [];
        list.push(row.guid);
        children.set(row.parent_guid, list);
      }
    }
    const found = new Set<string>([guid]);
    const queue = [guid];
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) continue;
      for (const child of children.get(current) ?? []) {
        if (found.has(child)) continue;
        found.add(child);
        queue.push(child);
      }
    }
    return found;
  }

  private async childCount(guid: string, bookId: string): Promise<number> {
    const rows = await this.accountRows(bookId);
    return rows.filter((row) => row.parent_guid === guid).length;
  }

  private async importAccounts(bookId: string): Promise<AccountRow[]> {
    const rows = await this.visibleAccountRows(bookId);
    return rows.filter((account) => !account.placeholder && !account.hidden);
  }

  private async importTargetAccounts(bookId: string): Promise<AccountRow[]> {
    const accounts = await this.importAccounts(bookId);
    return accounts.filter((account) => IMPORT_TARGET_TYPES.has(account.account_type));
  }

  /**
   * Unmatched import rows post to a visible "Imbalance" equity account --
   * the same name and role GnuCash desktop itself uses for this exact
   * "other side of a transaction that wasn't individually categorized"
   * placeholder. This app originally called it "Imports", which a real
   * owner found confusing on the mapping screen (read as "where my bank
   * transactions post to", which is actually fixed to the target account
   * chosen on the previous screen, not this one); "Imbalance" is the
   * established GnuCash term for the role and needs no extra explanation.
   *
   * A real book created by an earlier version of this app may already have
   * an account literally named "Imports" from that earlier convention,
   * holding real past uncategorized transactions. Looking it up by the new
   * name alone and creating a fresh "Imbalance" account alongside it would
   * silently split that one account's history into two going forward, so
   * the lookup also matches a legacy "Imports" account by name and renames
   * it to "Imbalance" in place (same guid, same transactions, same
   * balance) the first time this runs for that book, rather than ever
   * creating a second account.
   */
  private async ensureImportsAccount(bookId: string): Promise<string> {
    const document = await this.store.get(bookId);
    if (!document) throw new Error("book not found");
    const accounts = document.accounts();
    const imbalance = accounts.find(
      (account) => account.name.trim().toLowerCase() === "imbalance",
    );
    if (imbalance) {
      if (imbalance.hidden || imbalance.placeholder) {
        document.updateAccount(imbalance.guid, { hidden: false, placeholder: false });
        await this.store.save(bookId, document, nowIso());
      }
      return imbalance.guid;
    }
    const legacyImports = accounts.find(
      (account) => account.name.trim().toLowerCase() === "imports",
    );
    if (legacyImports) {
      document.updateAccount(legacyImports.guid, {
        name: "Imbalance",
        hidden: false,
        placeholder: false,
      });
      await this.store.save(bookId, document, nowIso());
      return legacyImports.guid;
    }
    const currency = this.bookById(bookId)?.currency ?? "USD";
    const created = document.createAccount(
      {
        name: "Imbalance",
        type: "EQUITY",
        parentGuid: null,
        commodity: { space: "CURRENCY", id: currency },
      },
      newGuid(),
    );
    await this.store.save(bookId, document, nowIso());
    return created.guid;
  }

  private stagedImport(id: string, bookId: string): StagedImport | null {
    const row =
      this.rows<{
        id: string;
        book_id: string;
        target_account_guid: string;
        source: string;
        payload: string;
        created_at: string;
      }>(
        `SELECT id, book_id, target_account_guid, source, payload, created_at
         FROM gcw_import_batches WHERE id = ? AND book_id = ? LIMIT 1`,
        id,
        bookId,
      )[0] ?? null;
    return row
      ? {
          id: row.id,
          bookId: row.book_id,
          targetAccountGuid: row.target_account_guid,
          source: row.source,
          payload: row.payload,
          createdAt: row.created_at,
        }
      : null;
  }

  private stagedIifImport(id: string, bookId: string): StagedIifImport | null {
    const row =
      this.rows<{
        id: string;
        book_id: string;
        payload: string;
        created_at: string;
      }>(
        `SELECT id, book_id, payload, created_at
         FROM gcw_iif_imports WHERE id = ? AND book_id = ? LIMIT 1`,
        id,
        bookId,
      )[0] ?? null;
    return row
      ? {
          id: row.id,
          bookId: row.book_id,
          payload: row.payload,
          createdAt: row.created_at,
        }
      : null;
  }

  /**
   * One account's own split history (date + amount, for bank-import
   * duplicate detection's `isLikelyDuplicate` heuristic), via
   * `GncXmlDocument.transactionsMatching({ accountGuid })` -- which finds
   * only the transactions touching this account from its own per-account
   * index -- instead of scanning `document.transactions()` (every
   * transaction in the book) and filtering. The inner split filter still
   * runs: a matched transaction can carry splits in *other* accounts too
   * (e.g. the far side of a transfer), which this account's own history
   * must exclude.
   */
  private async splitHistory(
    bookId: string,
    accountGuid: string,
  ): Promise<Array<{ date: string; amount: Money }>> {
    const document = await this.store.get(bookId);
    if (!document) return [];
    return document
      .transactionsMatching({ accountGuid })
      .transactions.flatMap((transaction) =>
        transaction.splits
          .filter((split) => split.accountGuid === accountGuid)
          .map((split) => ({
            date: transaction.datePosted.slice(0, 10),
            amount: split.value,
          })),
      );
  }

  private importCategories(rows: readonly ImportRow[]): string[] {
    const categories = new Set<string>();
    for (const row of rows) {
      const main = categoryKey(row.category);
      if (main) categories.add(main);
      for (const split of row.splits) {
        const key = categoryKey(split.category);
        if (key) categories.add(key);
      }
    }
    return [...categories].sort((left, right) => left.localeCompare(right));
  }

  /**
   * `allRows` is the full visible row list, used only to resolve full paths
   * (an ancestor can be a placeholder excluded from `accounts`, the actual
   * subset rendered as `<option>`s) -- see `accountRowPaths`.
   */
  private accountOptionsFor(
    allRows: readonly AccountRow[],
    accounts: readonly AccountRow[],
    selected: string,
    exclude: string,
  ): string {
    const paths = accountRowPaths(allRows);
    return accounts
      .filter((account) => account.guid !== exclude)
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}"${account.guid === selected ? " selected" : ""}>${escapeHtml(paths.get(account.guid) ?? account.name)} (${escapeHtml(accountTypeLabel(account.account_type))})</option>`,
      )
      .join("");
  }

  /** Grouped `<optgroup>` options for every Schedule C/E line this app understands -- see `@saldima/gnucash`'s `tax-lines.ts`. */
  private taxLineSelectOptions(selected: string): string {
    const groups: ReadonlyArray<{
      label: string;
      schedule: "C" | "E";
      kind: "income" | "expense";
    }> = [
      { label: "Schedule C -- Income", schedule: "C", kind: "income" },
      { label: "Schedule C -- Expenses", schedule: "C", kind: "expense" },
      { label: "Schedule E -- Income", schedule: "E", kind: "income" },
      { label: "Schedule E -- Expenses", schedule: "E", kind: "expense" },
    ];
    return groups
      .map((group) => {
        const lines = taxLinesForSchedule(group.schedule).filter(
          (line) => line.kind === group.kind,
        );
        const options = lines
          .map(
            (line) =>
              `<option value="${escapeHtml(line.code)}"${line.code === selected ? " selected" : ""}>${escapeHtml(line.label)}</option>`,
          )
          .join("");
        return `<optgroup label="${escapeHtml(group.label)}">${options}</optgroup>`;
      })
      .join("");
  }

  private async editAccountPage(
    c: BookContext,
    guid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const account = await this.editableAccount(guid, bookId);
    if (!account) return c.text("Account not found", 404);
    const excluded = await this.descendantGuids(guid, bookId);
    const parentOptions = await this.accountOptions(
      bookId,
      excluded,
      account.parent_guid ?? "",
    );
    const taxEligible =
      account.account_type === "INCOME" || account.account_type === "EXPENSE";
    const book = taxEligible ? this.bookById(bookId) : null;
    const taxSuggestion =
      taxEligible && !account.taxLineCode
        ? defaultTaxLineForAccount(book?.template_id ?? null, account.name)
        : null;
    const selectedTaxCode = account.taxLineCode ?? taxSuggestion?.code ?? "";
    // A code desktop GnuCash's Income Tax Info dialog set that isn't one of
    // this app's Schedule C/E lines (e.g. a Schedule A or 1099 code) is kept
    // as the selected choice, so saving this form for any other reason
    // never silently clears it.
    const foreignTaxCode =
      account.taxLineCode && !taxLineByCode(account.taxLineCode)
        ? `<option value="${escapeHtml(account.taxLineCode)}" selected>Keep current GnuCash tax code (${escapeHtml(account.taxLineCode)})</option>`
        : "";
    const taxLineSection = taxEligible
      ? `<label for="tax_line">Tax line (Schedule C/E)</label>
<select id="tax_line" name="tax_line">
<option value="">Not tax-related</option>
${foreignTaxCode}${this.taxLineSelectOptions(selectedTaxCode)}
</select>
<p class="muted" style="margin-top:0.25rem">${
          taxSuggestion
            ? `Suggested from this book's starter template: "${escapeHtml(taxSuggestion.label)}" (${escapeHtml(taxSuggestion.code)}). Not yet saved -- review it, then Save to confirm or pick a different line.`
            : "Optional. Maps this account to a line on the Schedule C or Schedule E tax report -- never applied without you confirming it here first."
        }</p>`
      : "";
    const existingBankLink = SIMPLEFIN_TARGET_TYPES.has(account.account_type)
      ? this.bankLinksForBook(bookId).find((link) => link.targetAccountGuid === guid)
      : undefined;
    const bankLinkSection = !SIMPLEFIN_TARGET_TYPES.has(account.account_type)
      ? ""
      : existingBankLink
        ? `<div class="card" style="margin-bottom:1rem"><h2 style="margin-top:0">Bank link</h2>
<p class="muted">This account is linked to SimpleFIN bank account <strong>${escapeHtml(existingBankLink.simplefinAccountName)}</strong>.</p>
<div class="actions"><a class="button secondary" href="/app/settings/bank-accounts#bank-link-${escapeHtml(existingBankLink.id)}">View bank account link</a></div>
</div>`
        : `<div class="card" style="margin-bottom:1rem"><h2 style="margin-top:0">Bank link</h2>
<p class="muted">Connect this account directly to your real bank through SimpleFIN Bridge, so you can pull in its real transaction history instead of uploading statements by hand: get a one-time Setup Token from your SimpleFIN Bridge account at simplefin.org, then paste it in to link it here.</p>
<div class="actions"><a class="button secondary" href="/app/settings/bank-accounts/new?target=${escapeHtml(guid)}">Link bank account</a></div>
</div>`;
    return c.html(
      this.appPage(
        c,
        "Edit account",
        `<h1>Edit account</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${bankLinkSection}
<form method="post" action="/app/accounts/${escapeHtml(guid)}" class="form-card">
<label for="name">Name</label>
<input id="name" name="name" type="text" required maxlength="200" value="${escapeHtml(account.name)}">
<label for="type">Type</label>
<select id="type" name="type">${ACCOUNT_TYPES.map((type) => `<option value="${type}"${type === account.account_type ? " selected" : ""}>${escapeHtml(accountTypeLabel(type))}</option>`).join("")}</select>
<label for="parent">Parent</label>
<select id="parent" name="parent">${parentOptions}</select>
<label for="code">Code</label>
<input id="code" name="code" type="text" maxlength="40" value="${escapeHtml(account.code ?? "")}">
<label for="description">Description</label>
<textarea id="description" name="description" rows="3">${escapeHtml(account.description)}</textarea>
<label><input type="checkbox" name="hidden"${account.hidden ? " checked" : ""}> Hidden</label>
<label><input type="checkbox" name="placeholder"${account.placeholder ? " checked" : ""}> Placeholder</label>
${taxLineSection}
<button type="submit">Save account</button>
</form>
<form method="post" action="/app/accounts/${escapeHtml(guid)}/delete" class="form-card">
<button type="submit" class="danger">Delete account</button>
</form>
<div class="actions"><a class="button secondary" href="/app/accounts/${escapeHtml(guid)}/reconcile">Reconcile</a></div>
<p>
<a href="/app/accounts/${escapeHtml(guid)}/export/qif">Export QIF</a>
&middot;
<a href="/app/accounts/${escapeHtml(guid)}/export/csv">Export CSV</a>
</p>
<p><a href="/app/accounts">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateAccount(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const account = guid ? await this.editableAccount(guid, bookId) : null;
    if (!account) return c.text("Account not found", 404);
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    const type = formValue(body, "type");
    const parent = formValue(body, "parent");
    if (!name || name.length > 200 || !ACCOUNT_TYPES.includes(type as AccountType)) {
      return this.editAccountPage(
        c,
        guid,
        "Enter a name and choose a valid account type.",
      );
    }
    if (parent) {
      const visible = await this.visibleAccountRows(bookId);
      const descendants = await this.descendantGuids(guid, bookId);
      if (!visible.some((row) => row.guid === parent) || descendants.has(parent)) {
        return this.editAccountPage(
          c,
          guid,
          "Choose a parent that is not this account or one of its children.",
        );
      }
    }
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    if (hasDuplicateAccountPath(document, parent || null, name, guid)) {
      return this.editAccountPage(
        c,
        guid,
        `An account named "${name}" already exists under that parent.`,
      );
    }
    // Only an income/expense account's form carries a tax-line field; an
    // absent field means "not edited here", never "clear it" -- otherwise
    // saving any other account would wipe a tax code desktop GnuCash set.
    const taxLineSubmitted = "tax_line" in body;
    const taxLineRaw = formValue(body, "tax_line");
    if (
      taxLineRaw &&
      !taxLineByCode(taxLineRaw) &&
      taxLineRaw !== account.taxLineCode
    ) {
      return this.editAccountPage(
        c,
        guid,
        'Choose a valid tax line, or "Not tax-related".',
      );
    }
    document.updateAccount(guid, {
      name,
      type,
      parentGuid: parent || null,
      code: formValue(body, "code") || "",
      description: formValue(body, "description") || "",
      hidden: body.hidden === "on",
      placeholder: body.placeholder === "on",
      ...(taxLineSubmitted ? { taxUsCode: taxLineRaw || null } : {}),
    });
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_account",
      `Updated account "${name}" (${type})`,
      guid,
    );
    return c.redirect("/app/accounts");
  }

  private async deleteAccount(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const account = guid ? await this.editableAccount(guid, bookId) : null;
    if (!account) return c.text("Account not found", 404);
    if ((await this.childCount(guid, bookId)) > 0) {
      return this.editAccountPage(
        c,
        guid,
        "Move or delete this account's children before deleting it.",
      );
    }
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    document.deleteAccount(guid);
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "delete_account",
      `Deleted account "${account.name}"`,
      guid,
    );
    return c.redirect("/app/accounts");
  }

  /**
   * Splits for `guid` not yet reconciled, oldest first -- what Reconcile
   * shows. Scoped to this one account via
   * `GncXmlDocument.transactionsMatching({ accountGuid })` instead of
   * scanning `document.transactions()` (every transaction in the book) and
   * filtering down to it.
   *
   * Two splits with the exact same `date` (common: many books record every
   * transaction at midnight with no time-of-day) are ordered next by their
   * owning transaction's guid, ascending -- a deterministic tie-break
   * rather than whatever order the splits happened to arrive in, matching
   * `transactionReport`'s own fix for the same latent issue (see Step F3).
   */
  private async unreconciledSplits(
    bookId: string,
    guid: string,
  ): Promise<
    Array<{
      transactionGuid: string;
      date: string;
      description: string;
      split: XmlSplit;
    }>
  > {
    const document = await this.store.get(bookId);
    if (!document) return [];
    return document
      .transactionsMatching({ accountGuid: guid })
      .transactions.flatMap((transaction) =>
        transaction.splits
          .filter((split) => split.accountGuid === guid && split.reconcileState !== "y")
          .map((split) => ({
            transactionGuid: transaction.guid,
            date: transaction.datePosted,
            description: transaction.description,
            split,
          })),
      )
      .sort((left, right) => {
        if (left.date !== right.date) return left.date < right.date ? -1 : 1;
        return left.transactionGuid < right.transactionGuid ? -1 : 1;
      });
  }

  /**
   * GnuCash's Reconcile window: check off every transaction that appears on
   * a bank/card statement, see the cleared total update, and finish once it
   * matches the statement's ending balance. This is a manual, offline
   * workflow -- no bank feed or auto-matching, which stays out of scope.
   */
  private async reconcilePage(
    c: BookContext,
    guid: string,
    notice = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const account = await this.accountByGuid(guid, bookId);
    if (!account) return c.text("Account not found", 404);
    // Full path, not just the leaf name: two different accounts can share
    // one (e.g. two "Checking" accounts in different top-level categories),
    // and this heading is the only thing on the page naming which one is
    // being reconciled.
    const accountTitle =
      accountRowPaths(await this.visibleAccountRows(bookId)).get(account.guid) ??
      account.name;
    const rows = await this.unreconciledSplits(bookId, guid);
    const clearedTotal = rows
      .filter((row) => row.split.reconcileState === "c")
      .reduce((sum, row) => addMoney(sum, row.split.value), money(0n));
    const itemRows = rows
      .map(
        (row) =>
          `<li><label><input type="checkbox" name="cleared_${escapeHtml(row.split.guid)}"${row.split.reconcileState === "c" ? " checked" : ""}> ${escapeHtml(row.date.slice(0, 10))} &middot; ${escapeHtml(row.description)}</label><span class="amount">${formatMoney(row.split.value, 100n)}</span></li>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        `Reconcile ${accountTitle}`,
        `<h1>Reconcile ${escapeHtml(accountTitle)}</h1>
<p class="muted">Check off every transaction that appears on your statement. The cleared total must match the statement's ending balance before you can finish.</p>
${notice ? `<p class="error">${escapeHtml(notice)}</p>` : ""}
<form method="post" action="/app/accounts/${escapeHtml(guid)}/reconcile">
<div class="filter-fields">
<div class="filter-field"><label for="statement-date">Statement date</label>
<input id="statement-date" name="statement_date" type="date" value="${nowIso().slice(0, 10)}"></div>
<div class="filter-field"><label for="statement-balance">Statement ending balance</label>
<input id="statement-balance" name="statement_balance" inputmode="decimal" placeholder="1234.56"></div>
</div>
<p class="muted">Cleared total so far: <strong>${formatMoney(clearedTotal, 100n)}</strong></p>
<ul class="journal">${itemRows || `<li><span class="muted">Nothing left to reconcile.</span></li>`}</ul>
<div class="actions">
<button type="submit" name="action" value="update">Update</button>
<button type="submit" name="action" value="finish">Finish reconciling</button>
</div>
</form>
<p><a href="/app/accounts/${escapeHtml(guid)}/edit">Back to account</a></p>`,
      ),
      200,
    );
  }

  private async reconcileUpdate(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const account = await this.accountByGuid(guid, bookId);
    if (!account) return c.text("Account not found", 404);
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const body = await c.req.parseBody();
    const action = formValue(body, "action");
    const statementDate = formValue(body, "statement_date");

    const rows = await this.unreconciledSplits(bookId, guid);
    let clearedTotal = money(0n);
    for (const row of rows) {
      const checked = body[`cleared_${row.split.guid}`] === "on";
      if (checked) clearedTotal = addMoney(clearedTotal, row.split.value);
      const newState = checked ? "c" : "n";
      if (newState !== row.split.reconcileState) {
        document.setSplitReconcileState(row.transactionGuid, row.split.guid, newState);
      }
    }

    if (action === "finish") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(statementDate)) {
        await this.store.save(bookId, document, nowIso());
        return this.reconcilePage(c, guid, "Enter a valid statement date to finish.");
      }
      let statementBalance: Money;
      try {
        statementBalance = parseMoneyHalfUp(formValue(body, "statement_balance"), 100n);
      } catch {
        await this.store.save(bookId, document, nowIso());
        return this.reconcilePage(c, guid, "Enter amounts like 1234.56 or -1234.56.");
      }
      if (!equalsMoney(clearedTotal, statementBalance)) {
        await this.store.save(bookId, document, nowIso());
        return this.reconcilePage(
          c,
          guid,
          `Not balanced yet: cleared total is ${formatMoney(clearedTotal, 100n)}, statement balance is ${formatMoney(statementBalance, 100n)}. Check off transactions until they match.`,
        );
      }
      const reconcileTimestamp = gncTimestamp(statementDate);
      for (const row of rows) {
        if (body[`cleared_${row.split.guid}`] === "on") {
          document.setSplitReconcileState(
            row.transactionGuid,
            row.split.guid,
            "y",
            reconcileTimestamp,
          );
        }
      }
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "reconcile_update",
        `Reconciled "${account.name}" through ${statementDate} (${formatMoney(clearedTotal, 100n)})`,
        guid,
      );
      return c.redirect("/app/accounts");
    }

    await this.store.save(bookId, document, nowIso());
    return c.redirect(`/app/accounts/${guid}/reconcile`);
  }

  private async accountsPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const book = this.activeBook(c);
    const balances = await this.balanceMap(bookId);
    const rows = await this.visibleAccountRows(bookId);
    const tree = await this.accountsTree(bookId);
    const totals = bookTotals(rows, balances);
    const bankLinkCount = this.bankLinksForBook(bookId).length;
    return c.html(
      this.appPage(
        c,
        "Accounts",
        `<h1>Accounts</h1>
<p class="muted">Company: <strong>${escapeHtml(book.name)}</strong> · Chart of accounts</p>
<div class="summary">
<div class="stat accent"><div class="label">Accounts</div><div class="value">${rows.length}</div></div>
<div class="stat green"><div class="label">Net assets</div><div class="value">${formatMoney(totals.netAssets, 100n)}</div></div>
<div class="stat blue"><div class="label">Profits</div><div class="value">${formatMoney(totals.profit, 100n)}</div></div>
</div>
<div class="actions">
<a class="button secondary" href="/app/books">Back</a>
<a class="button secondary" href="/app/accounts/new">Add account</a>
<a class="button secondary" href="/app/import">Import</a>
<a class="button secondary" href="/app/export/xml">Export</a>
<a class="button secondary" href="/app/settings/bank-accounts">View all linked bank accounts</a>
${
  bankLinkCount > 0
    ? `<form method="post" action="/app/accounts/bank-links/sync">
<button type="submit" class="secondary">Sync all linked bank accounts</button>
</form>`
    : ""
}
</div>
${this.renderAccountTree(tree, 0, rolledUpTotals(rows, balances))}`,
      ),
      200,
    );
  }

  private async importPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    return c.html(
      this.appPage(
        c,
        "Import a book",
        `<h1>Import a GnuCash book</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">Accepts a .gnucash book saved by desktop GnuCash 4.14 or 5.x, in either of its formats: XML (plain or gzip-compressed, GnuCash's default) or SQLite. Importing replaces everything in <strong>${escapeHtml(this.activeBook(c).name)}</strong> only -- accounts, transactions, scheduled transactions, budgets and prices -- with the uploaded book, exactly as GnuCash saved it.</p>
<p class="muted">Saldima accepts GnuCash XML books up to ${megabytes(MAX_BOOK_XML_BYTES)} of decompressed XML (gzip uploads up to ${megabytes(MAX_BOOK_IMPORT_BYTES)}) and SQLite books up to ${megabytes(MAX_SQLITE_IMPORT_BYTES)}.</p>
<form method="post" action="/app/import" enctype="multipart/form-data" class="form-card">
<label for="file">Book file</label>
<input id="file" name="file" type="file" required accept=".gnucash,.sqlite,.sqlite3,.db,application/gzip,application/xml,application/vnd.sqlite3,application/x-sqlite3">
<button type="submit">Import</button>
</form>
<div class="card" style="margin-top:1rem"><h2 style="margin-top:0">Bank transactions</h2>
<p class="muted">QIF, CSV and OFX/QFX statements are matched to your accounts with duplicate detection before anything is posted.</p>
<p><a class="cta" href="/app/import/transactions">Import transactions</a></p></div>
<div class="card" style="margin-top:1rem"><h2 style="margin-top:0">QuickBooks Desktop</h2>
<p class="muted">Import a QuickBooks Desktop .IIF export (chart of accounts and general ledger). You'll see a full preview -- new accounts, transactions, and anything that doesn't balance -- before anything is posted.</p>
<p><a class="cta" href="/app/import/quickbooks">Import QuickBooks (.IIF)</a></p></div>
<p><a href="/app/accounts">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async importBook(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const file = body.file;
    if (!(file instanceof File)) return this.importPage(c, "Choose a book file.");
    if (file.size > MAX_BOOK_IMPORT_BYTES) {
      return this.importPage(
        c,
        `That file is larger than ${megabytes(MAX_BOOK_IMPORT_BYTES)}. ${BOOK_TOO_LARGE_DETAIL}`,
      );
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    // Sniffed up front from the magic bytes, so a SQLite book goes to the
    // SQLite reader and a refusal from it names the format it was in.
    let format: BookFormat;
    try {
      format = await detectBookFormat(bytes);
    } catch {
      return this.importPage(c, "That file is not a GnuCash book.");
    }
    if (format === "sqlite" && bytes.byteLength > MAX_SQLITE_IMPORT_BYTES) {
      return this.importPage(c, SQLITE_XML_TOO_LARGE);
    }
    // The uploaded document itself becomes the book -- never a rebuild from
    // the fields this app models -- so everything desktop GnuCash wrote
    // (memos, quantities, reconcile state, numbers, scheduled transactions,
    // budgets, prices, commodities, unmodelled KVP slots) survives intact.
    // A SQLite book is mapped into the same document model, row for row,
    // so it lands exactly as GnuCash's own Save As XML would have written it.
    //
    // The parsed document needs several times the book's XML size in memory
    // (see memory-budget.ts), so every cached book is dropped first rather
    // than held alongside it: they are all saved in R2 already, and the next
    // request that needs one reloads it.
    this.store.clearAll();
    const limits = {
      maxXmlBytes: format === "sqlite" ? MAX_SQLITE_XML_BYTES : MAX_BOOK_XML_BYTES,
    };
    const bookIdForImport = c.get("bookId");
    let document: GncXmlDocument;
    if (format === "sqlite") {
      try {
        document = await readSqliteBookDocument(bytes, sqliteWasm, limits);
      } catch (error) {
        if (error instanceof BookTooLargeError) {
          return this.importPage(c, SQLITE_XML_TOO_LARGE);
        }
        const reason =
          error instanceof BookFormatError ? error.message : "it could not be read";
        return this.importPage(
          c,
          `That file is a GnuCash SQLite book Saldima could not import: ${reason}. ${SQLITE_IMPORT_FALLBACK}`,
        );
      }
    } else if (bookXmlByteLength(bytes) >= SQLITE_BOOK_THRESHOLD_BYTES) {
      try {
        document = await this.sqliteBooks.importXml(
          bookIdForImport,
          readBookXmlChunks(bytes, limits),
        );
      } catch (error) {
        if (!(error instanceof UnsupportedLargeBookError)) {
          if (error instanceof BookTooLargeError) {
            return this.importPage(c, BOOK_XML_TOO_LARGE);
          }
          return this.importPage(c, "That file is not a GnuCash XML book.");
        }
        // Rich book (slots/business/scheduled/budgets/prices): use the
        // in-memory compact parser instead. Staging rows were cleaned up by
        // importPlainXmlToSqlite, so the live book is untouched.
        try {
          document = await readBookDocument(bytes, limits);
        } catch (fallbackError) {
          if (fallbackError instanceof BookTooLargeError) {
            return this.importPage(c, BOOK_XML_TOO_LARGE);
          }
          return this.importPage(c, "That file is not a GnuCash XML book.");
        }
      }
    } else {
      try {
        document = await readBookDocument(bytes, limits);
      } catch (error) {
        if (error instanceof BookTooLargeError) {
          return this.importPage(c, BOOK_XML_TOO_LARGE);
        }
        return this.importPage(c, "That file is not a GnuCash XML book.");
      }
    }
    const accountCount = document.accounts().length;
    if (accountCount === 0) {
      return this.importPage(c, "The book has no accounts.");
    }
    const bookId = bookIdForImport;
    if (
      format === "xml" &&
      bytes.byteLength >= 2 &&
      bytes[0] === 0x1f &&
      bytes[1] === 0x8b
    ) {
      await this.store.saveImportedGzippedXml(bookId, bytes, document, nowIso());
    } else {
      await this.store.save(bookId, document, nowIso());
    }
    this.sql.exec("UPDATE gcw_books SET template_id = 'imported' WHERE id = ?", bookId);
    const currencyCode = document
      .commodities()
      .find((commodity) => commodity.space === "CURRENCY")?.id;
    if (currencyCode) {
      this.sql.exec(
        "UPDATE gcw_books SET currency = ? WHERE id = ?",
        currencyCode,
        bookId,
      );
    }
    const actor = this.actorForSession(session);
    const enteredAt = nowIso();
    const provenanceBatch: TransactionProvenanceEntry[] = [];
    const flushProvenance = (): void => {
      if (provenanceBatch.length === 0) return;
      insertTransactionProvenanceBatch(this.sql, provenanceBatch);
      provenanceBatch.length = 0;
    };
    for (const guid of document.transactionGuids()) {
      provenanceBatch.push({
        bookId,
        transactionGuid: guid,
        sourceKind: "book_import",
        sourceLabel: `Imported from GnuCash file "${file.name}"`,
        sourceRef: null,
        statementImportId: null,
        enteredAt,
        enteredByKind: actor.kind,
        enteredByLabel: actor.label,
        enteredByUserId: actor.userId,
        enteredByClientId: actor.kind === "mcp" ? actor.clientId : null,
      });
      if (provenanceBatch.length >= 50) flushProvenance();
    }
    flushProvenance();
    this.logAudit(
      bookId,
      actor,
      "import_book",
      `Imported book "${file.name}" (${accountCount} accounts)`,
      null,
    );
    return c.redirect("/app/accounts");
  }

  private async importTransactionsPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const targets = await this.importTargetAccounts(bookId);
    const paths = accountRowPaths(await this.visibleAccountRows(bookId));
    return c.html(
      this.appPage(
        c,
        "Import transactions",
        `<h1>Import bank transactions</h1>
<p class="muted">QIF, CSV or OFX/QFX. Nothing is posted until you map the categories on the next screen.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${
  targets.length === 0
    ? `<p class="error">Add a bank, cash, card or other asset/liability account first.</p>
<p><a href="/app/accounts/new">Add account</a></p>`
    : `<form method="post" action="/app/import/transactions" enctype="multipart/form-data" class="form-card">
<label for="target">Statement account</label>
<select id="target" name="target" required>
${targets.map((account) => `<option value="${escapeHtml(account.guid)}">${escapeHtml(paths.get(account.guid) ?? account.name)} (${escapeHtml(accountTypeLabel(account.account_type))})</option>`).join("")}
</select>
<label for="statement">Statement file</label>
<input id="statement" name="file" type="file" required accept=".qif,.csv,.ofx,.qfx,text/csv,application/x-ofx,application/vnd.intu.qfx">
<button type="submit">Continue to mapping</button>
</form>`
}
<p><a href="/app/import">Back to import</a></p>`,
      ),
      200,
    );
  }

  private async uploadTransactions(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const bookId = c.get("bookId");
    const targetGuid = formValue(body, "target");
    const target = targetGuid ? await this.accountByGuid(targetGuid, bookId) : null;
    if (
      !target ||
      target.placeholder ||
      target.hidden ||
      !IMPORT_TARGET_TYPES.has(target.account_type)
    ) {
      return this.importTransactionsPage(c, "Choose a valid statement account.");
    }
    const file = body.file;
    if (!(file instanceof File)) {
      return this.importTransactionsPage(c, "Choose a QIF, CSV or OFX file.");
    }
    if (file.size > MAX_STATEMENT_IMPORT_BYTES) {
      return this.importTransactionsPage(
        c,
        `That file is larger than ${megabytes(MAX_STATEMENT_IMPORT_BYTES)}, the most Saldima can import at once. Export a shorter date range from your bank and import it in parts.`,
      );
    }
    let bytes: Uint8Array;
    let text: string;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
      text = new TextDecoder().decode(bytes);
    } catch {
      return this.importTransactionsPage(c, "That file could not be read as text.");
    }
    if (text.includes("\u0000")) {
      return this.importTransactionsPage(c, "That file is not a text statement.");
    }
    let parsed: ImportResult;
    try {
      parsed = parseImportFile(file.name, text);
    } catch (error) {
      if (error instanceof ImportFormatError) {
        return this.importTransactionsPage(c, error.message);
      }
      return this.importTransactionsPage(c, "That statement could not be read.");
    }
    if (parsed.rows.length > MAX_IMPORTED_TRANSACTIONS) {
      return this.importTransactionsPage(
        c,
        tooManyTransactions(parsed.rows.length, "your bank"),
      );
    }
    const id = newGuid();
    const createdAt = nowIso();
    deleteStaleImportBatches(this.sql, bookId, isoAfterSeconds(-24 * 60 * 60));
    const safeFilename = (file.name || `statement.${parsed.source}`)
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .slice(0, 160);
    const extension =
      (safeFilename.includes(".")
        ? (safeFilename.split(".").pop() ?? "")
        : parsed.source
      )
        .replace(/[^a-z0-9]/gi, "")
        .slice(0, 12) || "txt";
    let filePath: string;
    try {
      filePath = await this.statements.save(bookId, bytes, extension);
    } catch (error) {
      console.error(
        "statement_file_save_failed",
        error instanceof Error ? error.message : String(error),
      );
      return this.importTransactionsPage(
        c,
        "Could not store the statement file. Try again.",
      );
    }
    insertStatementImport(this.sql, {
      id,
      bookId,
      targetAccountGuid: target.guid,
      source: parsed.source,
      originalFilename: safeFilename,
      filePath,
      createdAt,
    });
    insertImportBatch(this.sql, {
      id,
      bookId,
      targetAccountGuid: target.guid,
      source: parsed.source,
      payload: encodeImportRows(parsed.rows),
      createdAt,
    });
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_import_batch",
      `Staged ${parsed.rows.length} ${parsed.source.toUpperCase()} rows for "${target.name}"`,
      id,
    );
    return c.redirect(`/app/import/transactions/${id}`);
  }

  private async importMappingPage(
    c: BookContext,
    error = "",
    warning = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const batch = id ? this.stagedImport(id, bookId) : null;
    if (!batch) return c.text("Import not found", 404);
    const target = await this.accountByGuid(batch.targetAccountGuid, bookId);
    if (!target) {
      deleteImportBatch(this.sql, batch.id, bookId);
      return c.text("The statement account no longer exists", 404);
    }
    let rows: ImportRow[];
    try {
      rows = decodeImportRows(batch.payload);
    } catch {
      deleteImportBatch(this.sql, batch.id, bookId);
      return c.text("That staged import is no longer readable", 404);
    }
    const history = await this.splitHistory(bookId, target.guid);
    const duplicates = rows.map((row) => isLikelyDuplicate(row, history));
    const duplicateCount = duplicates.filter(Boolean).length;
    // `ensureImportsAccount` runs *before* `importAccounts` loads the
    // rendered list: when it renames a legacy "Imports" account to
    // "Imbalance" in place (same guid), that guid already exists in this
    // book, so `importAccounts` must be re-read after the rename to pick
    // up the new name -- fetching it first would otherwise cache the
    // pre-rename name into `accounts` for the rest of this request, since
    // a guid match alone can't tell a freshly-created account from one
    // that just got renamed under it.
    const importsGuid = await this.ensureImportsAccount(bookId);
    const accounts = await this.importAccounts(bookId);
    if (!accounts.some((account) => account.guid === importsGuid)) {
      const imports = await this.accountByGuid(importsGuid, bookId);
      if (imports) accounts.push(imports);
    }
    const allRows = await this.visibleAccountRows(bookId);
    const byName = new Map(
      accounts
        .filter((account) => account.guid !== target.guid)
        .map((account) => [account.name.trim().toLowerCase(), account.guid]),
    );
    const categories = this.importCategories(rows);
    const savedMaps = this.rows<{
      id: string;
      name: string;
      kind: string;
      mapping_json: string;
    }>(
      "SELECT id, name, kind, mapping_json FROM gcw_import_maps WHERE book_id = ? ORDER BY name COLLATE NOCASE",
      bookId,
    );
    const selectedMapId = c.req.query("map") ?? "";
    const selectedMap = savedMaps.find((entry) => entry.id === selectedMapId);
    let savedCategoryAccounts: Record<string, string> = {};
    let savedDefaultAccount = importsGuid;
    if (selectedMap) {
      try {
        const parsed = JSON.parse(selectedMap.mapping_json) as {
          categories?: Record<string, string>;
          default_account?: string;
        };
        savedCategoryAccounts = parsed.categories ?? {};
        if (
          parsed.default_account &&
          accounts.some((account) => account.guid === parsed.default_account)
        ) {
          savedDefaultAccount = parsed.default_account;
        }
      } catch {
        // Ignore a corrupt row; user can still map manually.
      }
    }
    const savedCategoryByLower = new Map(
      Object.entries(savedCategoryAccounts).map(([key, value]) => [
        key.toLowerCase(),
        value,
      ]),
    );
    const validAccountGuids = new Set(accounts.map((account) => account.guid));
    const categoryRows = categories
      .map((key, index) => {
        const savedGuid =
          savedCategoryAccounts[key] ?? savedCategoryByLower.get(key.toLowerCase());
        const chosen =
          savedGuid && validAccountGuids.has(savedGuid)
            ? savedGuid
            : (byName.get(key.toLowerCase()) ?? savedDefaultAccount);
        return `<tr><td>${escapeHtml(key)}</td><td><select name="category_${index}">${this.accountOptionsFor(allRows, accounts, chosen, target.guid)}</select></td></tr>`;
      })
      .join("");
    const savedMapLinks = savedMaps
      .map(
        (entry) =>
          `<a href="/app/import/transactions/${escapeHtml(batch.id)}?map=${encodeURIComponent(entry.id)}">${escapeHtml(entry.name)} <span class="muted">(${escapeHtml(entry.kind)})</span></a>`,
      )
      .join(" &middot; ");
    const preview = rows
      .slice(0, 200)
      .map(
        (row, index) =>
          `<li><span>${escapeHtml(row.date)} · ${escapeHtml(row.payee || row.memo || "Imported transaction")}${row.category ? ` <span class="muted">(${escapeHtml(row.category)})</span>` : ""}${duplicates[index] ? ' <span class="chip">Possible duplicate</span>' : ""}</span><span class="amount">${formatMoney(row.amount, 100n)}</span></li>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Map transactions",
        `<h1>Map transactions</h1>
<p class="muted">${escapeHtml(batch.source.toUpperCase())} statement for <strong>${escapeHtml(target.name)}</strong> · ${rows.length} transaction${rows.length === 1 ? "" : "s"}${duplicateCount > 0 ? ` · <strong>${duplicateCount} possible duplicate${duplicateCount === 1 ? "" : "s"}</strong>` : ""}</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${warning ? `<p class="notice">${escapeHtml(warning)}</p>` : ""}
${savedMaps.length > 0 ? `<p class="muted">Saved import maps: ${savedMapLinks}</p>` : ""}
<form method="post" action="/app/import/transactions/${escapeHtml(batch.id)}">
${
  categories.length > 0
    ? `<div class="card"><h2 style="margin-top:0">Categories</h2>
<table class="mapping-table"><thead><tr><th>Statement category</th><th>Account</th></tr></thead><tbody>${categoryRows}</tbody></table></div>`
    : `<p class="muted">This file has no categories; every row uses the account below.</p>`
}
<div class="form-card">
<h2>Default account</h2>
<p class="muted">Used for rows without a mapped category.</p>
<label for="default-account">Default account</label>
<select id="default-account" name="default_account" required>${this.accountOptionsFor(allRows, accounts, savedDefaultAccount, target.guid)}</select>
<label for="save-map-name">Save this mapping as (optional)</label>
<input id="save-map-name" name="save_map_name" maxlength="120" placeholder="My bank import map">
${
  duplicateCount > 0
    ? `<label><input type="checkbox" name="include_duplicates"> Import possible duplicates too</label>`
    : ""
}
<button type="submit">Import ${rows.length} transaction${rows.length === 1 ? "" : "s"}</button>
</div>
</form>
<form method="post" action="/app/import/transactions/${escapeHtml(batch.id)}/cancel" class="form-card"><button type="submit" class="secondary">Cancel</button></form>
<div class="card" style="margin-top:1rem"><h2 style="margin-top:0">Preview</h2>
<ul class="journal">${preview}</ul>${rows.length > 200 ? `<p class="muted">Showing the first 200 rows.</p>` : ""}</div>`,
      ),
      200,
    );
  }

  private async commitTransactions(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const batch = id ? this.stagedImport(id, bookId) : null;
    if (!batch) return c.text("Import not found", 404);
    const target = await this.accountByGuid(batch.targetAccountGuid, bookId);
    if (!target) {
      deleteImportBatch(this.sql, batch.id, bookId);
      return c.text("The statement account no longer exists", 404);
    }
    let rows: ImportRow[];
    try {
      rows = decodeImportRows(batch.payload);
    } catch {
      deleteImportBatch(this.sql, batch.id, bookId);
      return c.text("That staged import is no longer readable", 404);
    }
    const body = await c.req.parseBody();
    const defaultGuid = formValue(body, "default_account");
    const defaultAccount = defaultGuid
      ? await this.accountByGuid(defaultGuid, bookId)
      : null;
    if (
      !defaultAccount ||
      defaultAccount.placeholder ||
      defaultAccount.hidden ||
      defaultAccount.guid === target.guid
    ) {
      return this.importMappingPage(c, "Choose where unmatched rows should post.");
    }
    const importAccounts = await this.importAccounts(bookId);
    const accounts = new Set(importAccounts.map((row) => row.guid));
    const categoryAccounts: Record<string, string> = {};
    const categories = this.importCategories(rows);
    for (const [index, key] of categories.entries()) {
      const guid = formValue(body, `category_${index}`) || defaultAccount.guid;
      if (!accounts.has(guid) || guid === target.guid) {
        return this.importMappingPage(c, `Choose a valid account for ${key}.`);
      }
      categoryAccounts[key] = guid;
    }
    const history = await this.splitHistory(bookId, target.guid);
    const includeDuplicates = body.include_duplicates === "on";
    const selected = rows.filter(
      (row) => includeDuplicates || !isLikelyDuplicate(row, history),
    );
    if (selected.length === 0) {
      return this.importMappingPage(
        c,
        "Every row looks like a duplicate. Tick the box to import them anyway.",
      );
    }
    const saveMapName = formValue(body, "save_map_name");
    if (saveMapName) {
      this.sql.exec(
        "INSERT INTO gcw_import_maps (id, book_id, name, kind, mapping_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        newGuid(),
        bookId,
        saveMapName.slice(0, 120),
        batch.source,
        JSON.stringify({
          categories: categoryAccounts,
          default_account: defaultAccount.guid,
        }),
        nowIso(),
      );
    }
    const planned = planImport(selected, {
      targetAccountGuid: target.guid,
      defaultAccountGuid: defaultAccount.guid,
      categoryAccounts,
    });
    const visibleRows = await this.visibleAccountRows(bookId);
    const knownAccounts = new Set(visibleRows.map((row) => row.guid));
    for (const transaction of planned) {
      let total = money(0n);
      for (const split of transaction.splits) {
        if (!knownAccounts.has(split.accountGuid)) {
          return this.importMappingPage(c, "A mapped account no longer exists.");
        }
        total = addMoney(total, split.value);
      }
      if (transaction.splits.length < 2 || !isZeroMoney(total)) {
        return this.importMappingPage(c, "That statement could not be balanced.");
      }
    }
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const currency = this.bookById(bookId)?.currency ?? "USD";
    const posted: Array<{
      guid: string;
      description: string;
      date: string;
    }> = [];
    for (const transaction of planned) {
      const txGuid = newGuid();
      document.postTransaction(
        {
          currency: { space: "CURRENCY", id: currency },
          datePosted: gncTimestamp(transaction.date),
          dateEntered: gncTimestamp(transaction.date),
          description: transaction.description,
          splits: transaction.splits.map((split) => ({
            accountGuid: split.accountGuid,
            value: split.value,
          })),
        },
        {
          transaction: txGuid,
          splits: transaction.splits.map(() => newGuid()),
        },
      );
      posted.push({
        guid: txGuid,
        description: transaction.description,
        date: transaction.date,
      });
    }
    await this.store.save(bookId, document, nowIso());
    const committedAt = nowIso();
    if (!this.statementImportById(batch.id, bookId)) {
      insertStatementImport(this.sql, {
        id: batch.id,
        bookId,
        targetAccountGuid: batch.targetAccountGuid,
        source: batch.source,
        originalFilename: null,
        filePath: null,
        createdAt: batch.createdAt,
      });
    }
    markStatementImportCommitted(this.sql, batch.id, bookId, committedAt);
    const actor = this.actorForSession(session);
    const sourceLabel =
      batch.source === "simplefin"
        ? `SimpleFIN bank sync for "${target.name}"`
        : `${batch.source.toUpperCase()} statement import for "${target.name}"`;
    this.logAudit(
      bookId,
      actor,
      "commit_import",
      `Committed ${planned.length} transactions from a ${batch.source.toUpperCase()} import into "${target.name}"`,
      batch.id,
    );
    for (const entry of posted) {
      this.recordTransactionProvenance(bookId, entry.guid, actor, {
        kind: batch.source === "simplefin" ? "bank_link" : "statement_import",
        label: sourceLabel,
        ref: batch.id,
        statementImportId: batch.id,
        enteredAt: committedAt,
      });
      this.logAudit(
        bookId,
        actor,
        "import_transaction",
        `Imported transaction "${entry.description}" on ${entry.date} from ${sourceLabel}`,
        entry.guid,
      );
    }
    deleteImportBatch(this.sql, batch.id, bookId);
    return c.redirect("/app/journal");
  }

  private async cancelTransactionImport(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const batch = id ? this.stagedImport(id, bookId) : null;
    if (batch) {
      deleteImportBatch(this.sql, batch.id, bookId);
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "cancel_import",
        `Canceled a staged ${batch.source.toUpperCase()} import`,
        batch.id,
      );
    }
    return c.redirect("/app/import/transactions");
  }

  // MARK: - QuickBooks Desktop (.IIF) import (Phase 4 of the plan)
  //
  // Mirrors the QIF/CSV/OFX bank-transaction import flow immediately above
  // (stage -> preview/map -> confirm -> commit, `gcw_iif_imports` instead
  // of `gcw_import_batches`), but for a whole chart of accounts plus
  // multi-split general-journal transactions rather than one statement
  // against one account -- see `packages/gnucash/src/iif-import-plan.ts`'s
  // own doc comment for why that needs its own plan shape. The preview
  // screen is rebuilt from the *same* staged, parsed file on both the GET
  // (review) and the POST (commit) so nothing the user reviewed can drift
  // from what actually gets written -- never a blind parse-and-post.

  private async importQuickbooksIifPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    return c.html(
      this.appPage(
        c,
        "Import from QuickBooks",
        `<h1>Import from QuickBooks (.IIF)</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">Upload a QuickBooks Desktop <code>.iif</code> export. Saldima reads its chart of accounts and general-journal transactions only -- not customers, vendors, items or classes. You'll see a full preview, with every new account and every transaction listed, before anything is created or posted.</p>
<form method="post" action="/app/import/quickbooks" enctype="multipart/form-data" class="form-card">
<label for="file">IIF file</label>
<input id="file" name="file" type="file" required accept=".iif,text/iif,text/plain">
<button type="submit">Continue to preview</button>
</form>
<p><a href="/app/import">Back to import</a></p>`,
      ),
      200,
    );
  }

  private async uploadQuickbooksIif(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const file = body.file;
    if (!(file instanceof File)) {
      return this.importQuickbooksIifPage(c, "Choose a .iif file.");
    }
    if (file.size > MAX_STATEMENT_IMPORT_BYTES) {
      return this.importQuickbooksIifPage(
        c,
        `That file is larger than ${megabytes(MAX_STATEMENT_IMPORT_BYTES)}, the most Saldima can import at once. Export a shorter date range from QuickBooks and import it in parts.`,
      );
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      return this.importQuickbooksIifPage(c, "That file could not be read as text.");
    }
    if (text.includes("\u0000")) {
      return this.importQuickbooksIifPage(c, "That file is not a text IIF export.");
    }
    let parsed: ReturnType<typeof parseIif>;
    try {
      parsed = parseIif(text);
    } catch (error) {
      if (error instanceof IifParseError) {
        return this.importQuickbooksIifPage(c, error.message);
      }
      return this.importQuickbooksIifPage(c, "That file could not be read as IIF.");
    }
    if (parsed.transactions.length > MAX_IMPORTED_TRANSACTIONS) {
      return this.importQuickbooksIifPage(
        c,
        tooManyTransactions(parsed.transactions.length, "QuickBooks"),
      );
    }
    const bookId = c.get("bookId");
    const id = newGuid();
    const createdAt = nowIso();
    deleteStaleIifImportBatches(this.sql, bookId, isoAfterSeconds(-24 * 60 * 60));
    insertIifImportBatch(this.sql, {
      id,
      bookId,
      payload: encodeParsedIif(parsed),
      createdAt,
    });
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_iif_import",
      `Staged a QuickBooks IIF upload (${parsed.accounts.length} accounts, ${parsed.transactions.length} transactions)`,
      id,
    );
    return c.redirect(`/app/import/quickbooks/${id}`);
  }

  /** Builds the reviewable plan for one staged IIF upload -- the same call on both the preview screen and the commit handler, see this section's own doc comment. */
  private async loadIifImportPlan(
    id: string,
    bookId: string,
  ): Promise<{
    batch: StagedIifImport;
    document: GncXmlDocument;
    plan: IifImportPlan;
  } | null> {
    const batch = this.stagedIifImport(id, bookId);
    if (!batch) return null;
    let parsed: ReturnType<typeof decodeParsedIif>;
    try {
      parsed = decodeParsedIif(batch.payload);
    } catch {
      deleteIifImportBatch(this.sql, batch.id, bookId);
      return null;
    }
    const document = await this.store.get(bookId);
    if (!document) return null;
    return { batch, document, plan: buildIifImportPlan(parsed, document) };
  }

  private renderIifAccountTypeOptions(selected: AccountType): string {
    return ACCOUNT_TYPES.map(
      (type) =>
        `<option value="${type}"${type === selected ? " selected" : ""}>${escapeHtml(accountTypeLabel(type))}</option>`,
    ).join("");
  }

  private renderIifNewAccountRow(account: PlannedNewIifAccount, index: number): string {
    const confidenceNote = account.typeConfident
      ? ""
      : ` <span class="chip">Confirm type -- QuickBooks had no exact match</span>`;
    return `<tr><td>${escapeHtml(account.path)}${account.placeholder ? ' <span class="muted">(parent only)</span>' : ""}</td><td><select name="type_${index}">${this.renderIifAccountTypeOptions(account.inferredType)}</select>${confidenceNote}</td></tr>`;
  }

  private async importQuickbooksIifPreviewPage(
    c: BookContext,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const loaded = id ? await this.loadIifImportPlan(id, bookId) : null;
    if (!loaded) return c.text("Import not found", 404);
    const { batch, plan } = loaded;

    const newAccountRows = plan.newAccounts
      .map((account, index) => this.renderIifNewAccountRow(account, index))
      .join("");
    const rejectedRows = plan.rejectedTransactions
      .map(
        (rejected) =>
          `<li>${escapeHtml(rejected.date)} &middot; ${escapeHtml(rejected.description || "(no description)")} -- <strong>${escapeHtml(rejected.reason)}</strong> (line ${rejected.line})</li>`,
      )
      .join("");
    const skippedNote =
      plan.skippedSections.length > 0
        ? `<p class="notice">This file also contained ${plan.skippedSections.map((section) => `${section.rowCount} ${escapeHtml(section.keyword)} row${section.rowCount === 1 ? "" : "s"}`).join(", ")}, which Saldima does not import and skipped.</p>`
        : "";
    const preview = plan.transactions
      .slice(0, 200)
      .map(
        (transaction) =>
          `<li><span>${escapeHtml(transaction.date)} &middot; ${escapeHtml(transaction.description || "(no description)")}</span><span class="amount">${transaction.splits.map((split) => `${escapeHtml(split.accountPath)}: ${formatMoney(split.value, 100n)}`).join(", ")}</span></li>`,
      )
      .join("");

    return c.html(
      this.appPage(
        c,
        "Review QuickBooks import",
        `<h1>Review QuickBooks import</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">${plan.newAccounts.length} new account${plan.newAccounts.length === 1 ? "" : "s"} to create &middot; ${plan.transactions.length} transaction${plan.transactions.length === 1 ? "" : "s"} ready to import${plan.rejectedTransactions.length > 0 ? ` &middot; <strong>${plan.rejectedTransactions.length} rejected</strong>` : ""}</p>
${skippedNote}
${
  plan.rejectedTransactions.length > 0
    ? `<div class="card"><h2 style="margin-top:0">Rejected transactions</h2><p class="muted">These can't be posted as they are (the reason is shown for each) and will not be imported. Every other transaction below will still be imported.</p><ul class="journal">${rejectedRows}</ul></div>`
    : ""
}
<form method="post" action="/app/import/quickbooks/${escapeHtml(batch.id)}">
${
  plan.newAccounts.length > 0
    ? `<div class="card"><h2 style="margin-top:0">New accounts</h2><p class="muted">Confirm or change the account type for each one before importing.</p><table class="mapping-table"><thead><tr><th>Account</th><th>Type</th></tr></thead><tbody>${newAccountRows}</tbody></table></div>`
    : ""
}
<div class="form-card"><button type="submit"${plan.transactions.length === 0 && plan.newAccounts.length === 0 ? " disabled" : ""}>Import ${plan.newAccounts.length} account${plan.newAccounts.length === 1 ? "" : "s"} and ${plan.transactions.length} transaction${plan.transactions.length === 1 ? "" : "s"}</button></div>
</form>
<form method="post" action="/app/import/quickbooks/${escapeHtml(batch.id)}/cancel" class="form-card"><button type="submit" class="secondary">Cancel</button></form>
<div class="card" style="margin-top:1rem"><h2 style="margin-top:0">Preview</h2>
<ul class="journal">${preview}</ul>${plan.transactions.length > 200 ? `<p class="muted">Showing the first 200 transactions.</p>` : ""}</div>`,
      ),
      200,
    );
  }

  private async commitQuickbooksIifImport(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const loaded = id ? await this.loadIifImportPlan(id, bookId) : null;
    if (!loaded) return c.text("Import not found", 404);
    const { batch, plan } = loaded;

    const body = await c.req.parseBody();
    const overrides: AccountType[] = [];
    for (const [index, account] of plan.newAccounts.entries()) {
      const chosen = formValue(body, `type_${index}`);
      if (!isCreatableAccountType(chosen)) {
        return this.importQuickbooksIifPreviewPage(
          c,
          `Choose a valid account type for "${account.path}".`,
        );
      }
      overrides.push(chosen);
    }

    const live = await this.store.get(bookId);
    if (!live) return c.text("Book not found", 404);
    // Apply the whole import to a private copy and only make it the live
    // book by saving it once every account and transaction is in. The
    // store's cached document is the live working copy every later
    // request (and every later save) uses, so mutating it directly would
    // leave a half-applied import behind on any failure below -- making
    // "Nothing was imported" untrue and letting the next unrelated save
    // persist it.
    const document = GncXmlDocument.parseChunks(live.serializeChunks());
    const currency = this.bookById(bookId)?.currency ?? "USD";
    const pathToGuid = existingIifAccountPaths(document);
    const postedTransactions: Array<{
      guid: string;
      description: string;
      date: string;
    }> = [];

    try {
      for (const [index, account] of plan.newAccounts.entries()) {
        const parentGuid = account.parentPath
          ? (pathToGuid.get(normalizeIifAccountPathKey(account.parentPath)) ?? null)
          : null;
        const name = account.path.split(":").at(-1) ?? account.path;
        if (hasDuplicateAccountPath(document, parentGuid, name)) {
          return this.importQuickbooksIifPreviewPage(
            c,
            `An account named "${name}" already exists under that parent.`,
          );
        }
        const created = document.createAccount(
          {
            name,
            type: overrides[index] ?? account.inferredType,
            parentGuid,
            commodity: { space: "CURRENCY", id: currency },
            description: account.description,
            code: account.code,
            placeholder: account.placeholder,
          },
          newGuid(),
        );
        pathToGuid.set(normalizeIifAccountPathKey(account.path), created.guid);
      }

      for (const transaction of plan.transactions) {
        const splits = transaction.splits.map((split) => {
          const guid = pathToGuid.get(normalizeIifAccountPathKey(split.accountPath));
          if (!guid) {
            throw new GncXmlError(
              `account "${split.accountPath}" could not be resolved`,
            );
          }
          return { accountGuid: guid, value: split.value, memo: split.memo };
        });
        const txGuid = newGuid();
        document.postTransaction(
          {
            currency: { space: "CURRENCY", id: currency },
            datePosted: gncTimestamp(transaction.date),
            dateEntered: gncTimestamp(transaction.date),
            description: transaction.description,
            num: transaction.num,
            splits,
          },
          {
            transaction: txGuid,
            splits: splits.map(() => newGuid()),
          },
        );
        postedTransactions.push({
          guid: txGuid,
          description: transaction.description,
          date: transaction.date,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Import failed.";
      return this.importQuickbooksIifPreviewPage(c, `Nothing was imported: ${message}`);
    }

    await this.store.save(bookId, document, nowIso());
    const committedAt = nowIso();
    const actor = this.actorForSession(session);
    deleteIifImportBatch(this.sql, batch.id, bookId);
    this.logAudit(
      bookId,
      actor,
      "commit_iif_import",
      `Imported ${plan.newAccounts.length} accounts and ${plan.transactions.length} transactions from a QuickBooks IIF file`,
      batch.id,
    );
    for (const entry of postedTransactions) {
      this.recordTransactionProvenance(bookId, entry.guid, actor, {
        kind: "quickbooks_iif",
        label: "QuickBooks Desktop (.IIF) import",
        ref: batch.id,
        enteredAt: committedAt,
      });
      this.logAudit(
        bookId,
        actor,
        "import_transaction",
        `Imported transaction "${entry.description}" on ${entry.date} from a QuickBooks Desktop (.IIF) import`,
        entry.guid,
      );
    }
    return c.redirect("/app/accounts");
  }

  private async cancelQuickbooksIifImport(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const batch = id ? this.stagedIifImport(id, bookId) : null;
    if (batch) {
      deleteIifImportBatch(this.sql, batch.id, bookId);
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "cancel_iif_import",
        "Canceled a staged QuickBooks IIF import",
        batch.id,
      );
    }
    return c.redirect("/app/import/quickbooks");
  }

  /**
   * The live document is already real GnuCash XML (the same shape desktop
   * GnuCash writes), so export is just handing over its current bytes --
   * no snapshot rebuild needed.
   */
  private async exportXml(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const book = this.activeBook(c);
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    return new Response(gzipTextChunks(document.serializeChunks()), {
      headers: {
        "content-type": "application/gzip",
        "content-disposition": `attachment; filename="${bookExportFilename(book.name)}"`,
      },
    });
  }

  /**
   * "Export to QuickBooks for your accountant/tax professional/auditor"
   * (Phase 2 of the plan): the full chart of accounts and every posted
   * transaction as a real QuickBooks Desktop `.iif` file -- see
   * `packages/gnucash/src/iif.ts`'s own doc comment for the real IIF
   * format research this follows. `text/iif` is the real, long-standing
   * MIME type associated with `.iif` files (confirmed via several
   * independent real-world IIF-serving tools during that research), the
   * same way `exportAccountQif` already uses `text/qif` for QIF.
   */
  private async exportQuickbooksIif(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const body = serializeIif(document);
    return new Response(body, {
      headers: {
        "content-type": "text/iif",
        "content-disposition": `attachment; filename="quickbooks.iif"`,
      },
    });
  }

  /**
   * "Export to QuickBooks for your accountant/tax professional/auditor"
   * (Phase 3 of the plan): QuickBooks Online's own Import Data screen
   * takes a chart of accounts but is not how a whole journal usually goes
   * in, so these four downloads are shaped for the column layout common
   * third-party QBO bulk-importer tools
   * (SaasAnt Transactions, Rightworks Transaction Pro) actually expect --
   * see `packages/gnucash/src/quickbooks-online-export.ts`'s own doc
   * comment for the real-template research this follows and why that's
   * the realistic path rather than a native one-click QBO feature.
   */
  private async exportQuickbooksCoaCsv(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const body = serializeQuickbooksOnlineAccountsCsv(document);
    return new Response(body, {
      headers: {
        "content-type": "text/csv",
        "content-disposition": `attachment; filename="quickbooks-chart-of-accounts.csv"`,
      },
    });
  }

  private async exportQuickbooksCoaXlsx(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const bytes = serializeQuickbooksOnlineAccountsXlsx(document);
    const body = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(body).set(bytes);
    return new Response(body, {
      headers: {
        "content-type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="quickbooks-chart-of-accounts.xlsx"`,
      },
    });
  }

  private async exportQuickbooksJournalCsv(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const body = serializeQuickbooksOnlineJournalCsv(document);
    return new Response(body, {
      headers: {
        "content-type": "text/csv",
        "content-disposition": `attachment; filename="quickbooks-journal-entries.csv"`,
      },
    });
  }

  private async exportQuickbooksJournalXlsx(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const bytes = serializeQuickbooksOnlineJournalXlsx(document);
    const body = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(body).set(bytes);
    return new Response(body, {
      headers: {
        "content-type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="quickbooks-journal-entries.xlsx"`,
      },
    });
  }

  /**
   * One account's register as `parseQif`/`parseCsv` rows: the other side of
   * a two-split transaction becomes the QIF/CSV "category", matching how
   * desktop GnuCash's own QIF export treats a simple transfer.
   *
   * `document` only needs `transactionsMatching` (not the broader
   * `transactions()`) -- it finds just the transactions touching
   * `accountGuid` from its own per-account index, instead of scanning
   * every transaction in the book and filtering. Each returned transaction
   * still carries every one of its splits (not just the one in
   * `accountGuid`), which the "other side" category lookup below needs.
   *
   * Two rows with the exact same `date` (common: many books record every
   * transaction at midnight with no time-of-day) are ordered next by their
   * owning transaction's guid, ascending -- a deterministic tie-break,
   * matching `transactionReport`'s own fix for the same latent issue (see
   * Step F3).
   */
  private registerExportRows(
    document: {
      accounts(): XmlAccount[];
      transactionsMatching(options: { accountGuid?: string }): {
        transactions: readonly XmlTransaction[];
      };
    },
    accountGuid: string,
  ): ImportRow[] {
    const names = new Map(
      document.accounts().map((account) => [account.guid, account.name]),
    );
    const rows: Array<ImportRow & { transactionGuid: string }> = [];
    for (const transaction of document.transactionsMatching({ accountGuid })
      .transactions) {
      const mine = transaction.splits.filter(
        (split) => split.accountGuid === accountGuid,
      );
      if (mine.length === 0) continue;
      const others = transaction.splits.filter(
        (split) => split.accountGuid !== accountGuid,
      );
      const firstOther = others[0];
      const category =
        others.length === 1 && firstOther
          ? (names.get(firstOther.accountGuid) ?? "")
          : "Split Transaction";
      for (const split of mine) {
        rows.push({
          date: transaction.datePosted.slice(0, 10),
          amount: split.value,
          payee: transaction.description,
          memo: split.memo,
          reference: transaction.num,
          category,
          splits: [],
          transactionGuid: transaction.guid,
        });
      }
    }
    return rows
      .sort((a, b) => {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        return a.transactionGuid < b.transactionGuid ? -1 : 1;
      })
      .map(({ transactionGuid: _transactionGuid, ...row }) => row);
  }

  private registerExportFilename(accountName: string, extension: string): string {
    const safe = accountName
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return `${safe || "account"}.${extension}`;
  }

  private async exportAccountQif(c: BookContext, guid: string): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const account = document?.account(guid);
    if (!document || !account) return c.text("Account not found", 404);
    const body = serializeQif(this.registerExportRows(document, guid));
    return new Response(body, {
      headers: {
        "content-type": "text/qif",
        "content-disposition": `attachment; filename="${this.registerExportFilename(account.name, "qif")}"`,
      },
    });
  }

  private async exportAccountCsv(c: BookContext, guid: string): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const account = document?.account(guid);
    if (!document || !account) return c.text("Account not found", 404);
    const body = serializeCsv(this.registerExportRows(document, guid));
    return new Response(body, {
      headers: {
        "content-type": "text/csv",
        "content-disposition": `attachment; filename="${this.registerExportFilename(account.name, "csv")}"`,
      },
    });
  }

  /**
   * The Reports landing page is deliberately just a list of report names --
   * no dates, no preview figures. Each report type has its own real date
   * semantics (a single as-of date for Balance Sheet/Trial Balance, a
   * date range for Income Statement/Cash Flow), which only make sense once
   * you're on that specific report's own page -- a single shared "Period"
   * form here was a lossy compromise, not a feature. (Owner's own
   * instruction, 2026-12-06: "what I actually want to see on Reports is a
   * list of reports (NO dates)... then I click a report and I can enter
   * the date range.")
   */
  private async reportsPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    return c.html(
      this.appPage(
        c,
        "Reports",
        `<h1>Reports</h1>
<p class="muted">Grouped the way desktop GnuCash orders its own Reports menu. Each one has its own page with its own date range or as-of date, a full account breakdown, and a print view the browser's own "Print to PDF" can turn into a PDF for an accountant. The five core reports (Balance Sheet, Income Statement, Trial Balance, Account Summary, Transaction Report) accept an optional Report currency to convert each account's commodity via nearest stored prices.</p>
<div class="grid">
<div class="card"><h3 style="margin-top:0">Assets &amp; Liabilities</h3><ul style="list-style:none;padding:0;margin:0"><li><a href="/app/reports/balance-sheet">Balance Sheet</a></li><li><a href="/app/reports/trial-balance">Trial Balance</a></li><li><a href="/app/reports/portfolio">Portfolio Report</a></li></ul></div>
<div class="card"><h3 style="margin-top:0">Income &amp; Expense</h3><ul style="list-style:none;padding:0;margin:0"><li><a href="/app/reports/income-statement">Income Statement</a></li><li><a href="/app/reports/cash-flow">Cash Flow Statement</a></li><li><a href="/app/reports/equity-statement">Equity Statement</a></li><li><a href="/app/reports/multicolumn">Multicolumn Report (monthly)</a></li></ul></div>
<div class="card"><h3 style="margin-top:0">Business</h3><ul style="list-style:none;padding:0;margin:0"><li><a href="/app/reports/owner">Owner Report (customer/vendor)</a></li><li><a href="/app/reports/ar-aging">Accounts Receivable Aging</a></li><li><a href="/app/reports/ap-aging">Accounts Payable Aging</a></li></ul></div>
<div class="card"><h3 style="margin-top:0">More reports</h3><ul style="list-style:none;padding:0;margin:0"><li><a href="/app/reports/account-summary">Account Summary</a></li><li><a href="/app/reports/transaction">Transaction Report</a></li><li><a href="/app/reports/reconciliation">Reconciliation Report</a></li><li><a href="/app/reports/future-scheduled">Future Scheduled Transactions Summary</a></li><li><a href="/app/budgets">Budget Report</a> <span class="muted">(choose a budget)</span></li><li><a href="/app/reports/saved">Saved report configurations</a></li></ul></div>
<div class="card"><h3 style="margin-top:0">Tax schedules</h3><ul style="list-style:none;padding:0;margin:0"><li><a href="/app/reports/schedule-c">Schedule C</a></li><li><a href="/app/reports/schedule-e">Schedule E</a></li></ul><p class="muted" style="margin:0.5rem 0 0">Reshapes your own numbers into these schedules' line items -- not tax advice. See each report for the full disclaimer; CSV, Excel and TXF export links are on each schedule page.</p></div>
<div class="card card-wide"><h3 style="margin-top:0">Export</h3><ul style="list-style:none;padding:0;margin:0"><li><a href="/app/export/xml">Download .gnucash (gzip XML)</a> &middot; <a href="/app/export/sqlite.gnucash">Download .gnucash (SQLite)</a></li><li><a href="/app/export/quickbooks.iif">Export to QuickBooks (.IIF)</a></li><li><a href="/app/export/quickbooks-coa.csv">QuickBooks Online: Chart of Accounts (CSV)</a> &middot; <a href="/app/export/quickbooks-coa.xlsx">Excel</a></li><li><a href="/app/export/quickbooks-journal.csv">QuickBooks Online: Journal Entries (CSV)</a> &middot; <a href="/app/export/quickbooks-journal.xlsx">Excel</a></li></ul><p class="muted" style="margin:0.5rem 0 0">Your full chart of accounts and every transaction, in the file format QuickBooks Desktop imports. QuickBooks Online's own Import Data screen can bring in the chart of accounts (you match up its columns as you upload); both QuickBooks Online downloads above are laid out for the common third-party importer apps (e.g. SaasAnt Transactions, Rightworks Transaction Pro) your accountant or bookkeeper may already use to bring in a whole journal &mdash; not a one-click "import into QuickBooks Online" button.</p></div>
</div>
<p class="muted">Closing entries from Tools &rarr; Close Book are excluded from the Income Statement and Transaction Report by default and included in Trial Balance/Balance Sheet raw balances like GnuCash. Desktop GnuCash's Customer/Vendor/Employee/Job Summary, General Ledger report, Average Balance, GST/VAT/sales-tax summary, charts and budget Income Statement/Balance Sheet are not currently built. Custom Scheme/Guile reports are not supported; custom PDF invoice layouts are not currently offered beyond the printable invoice/bill pages (browser Print / Save as PDF).</p>`,
      ),
      200,
    );
  }

  // MARK: - Dedicated report pages
  //
  // Each report below is a real, GnuCash-shaped report (a full account
  // breakdown, not a one-line summary), with its own period/as-of
  // controls, and a `/print` sibling route that drops the app chrome to a
  // bare, printable page -- the browser's own "Print to PDF" turns that
  // into a PDF for an accountant, the same zero-dependency approach
  // `printCheckPage` already uses for checks (see `reportPrintPage`'s doc
  // comment for why there's no downloadable-PDF *button* yet).

  private async equityStatementData(
    bookId: string,
    options: { readonly from?: string; readonly to?: string },
  ): Promise<{
    document: GncXmlDocument;
    accounts: ReportAccount[];
    report: ReturnType<typeof equityStatement>;
  } | null> {
    const document = await this.store.get(bookId);
    if (!document) return null;
    const accounts = await this.reportAccountRows(bookId);
    const periodSplits = await this.splitRowsInRange(bookId, {
      ...(options.from !== undefined ? { from: options.from } : {}),
      ...(options.to !== undefined ? { to: options.to } : {}),
    });
    const beginningBalances = new Map<string, Money>();
    const endingBalances = new Map<string, Money>();
    for (const account of accounts) {
      beginningBalances.set(
        account.guid,
        options.from !== undefined
          ? document.accountBalanceAsOf(account.guid, addDays(options.from, -1))
          : money(0n),
      );
      endingBalances.set(
        account.guid,
        document.accountBalanceAsOf(account.guid, options.to),
      );
    }
    return {
      document,
      accounts,
      report: equityStatement(accounts, {
        ...(options.from !== undefined ? { from: options.from } : {}),
        ...(options.to !== undefined ? { to: options.to } : {}),
        beginningBalances,
        endingBalances,
        periodSplits,
      }),
    };
  }

  private async equityStatementPage(c: BookContext, print = false): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const today = nowIso().slice(0, 10);
    const { from: fromRaw, to: toRaw } = resolveDateRange(
      c.req.query("from"),
      c.req.query("to"),
      today,
    );
    for (const [label, value] of [
      ["from", fromRaw],
      ["to", toRaw],
    ] as const) {
      if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return c.text(`${label} must be YYYY-MM-DD`, 400);
      }
    }
    if (fromRaw && toRaw && toRaw < fromRaw) {
      return c.text("to must not be before from", 400);
    }
    const data = await this.equityStatementData(bookId, {
      ...(fromRaw ? { from: fromRaw } : {}),
      ...(toRaw ? { to: toRaw } : {}),
    });
    if (!data) return c.text("Book not found", 404);
    const { accounts, report } = data;
    const paths = accountRowPaths(accounts);
    const rowHtml = (
      row: ReturnType<typeof equityStatement>["rows"][number],
      link: boolean,
    ): string =>
      `<tr><td>${link && row.guid ? `<a href="/app/reports/transaction?account=${encodeURIComponent(row.guid)}&from=${encodeURIComponent(fromRaw)}&to=${encodeURIComponent(toRaw)}">${escapeHtml(paths.get(row.guid) ?? row.name)}</a>` : escapeHtml(row.name)}</td><td class="amount">${formatReportMoney(row.beginning)}</td><td class="amount">${formatReportMoney(row.contributions)}</td><td class="amount">${formatReportMoney(row.withdrawals)}</td><td class="amount">${formatReportMoney(row.netIncome)}</td><td class="amount">${formatReportMoney(row.other)}</td><td class="amount">${formatReportMoney(row.ending)}</td></tr>`;
    const rowsHtml = report.rows.map((row) => rowHtml(row, true)).join("");
    const periodLabel =
      fromRaw || toRaw
        ? `${escapeHtml(fromRaw || "the start")} to ${escapeHtml(toRaw || "now")}`
        : "all time";
    const body = `<p class="muted">Equity accounts' opening balances, contributions (credits), withdrawals (debits, shown positive), closing/other transfers and ending balances, plus retained earnings reconciling period net income (excluding closing entries) with cumulative income/expense balances.</p>
<div style="overflow-x:auto">
<table>
<thead><tr><th>Account</th><th class="amount">Beginning</th><th class="amount">Contributions</th><th class="amount">Withdrawals</th><th class="amount">Net income</th><th class="amount">Other (closing/transfers)</th><th class="amount">Ending</th></tr></thead>
<tbody>
${rowsHtml || `<tr><td colspan="7" class="muted">No equity account balances or activity in this period.</td></tr>`}
${rowHtml(report.retainedEarnings, false)}
<tr class="total grand-total"><td>Total equity</td><td class="amount">${formatReportMoney(report.totals.beginning)}</td><td class="amount">${formatReportMoney(report.totals.contributions)}</td><td class="amount">${formatReportMoney(report.totals.withdrawals)}</td><td class="amount">${formatReportMoney(report.totals.netIncome)}</td><td class="amount">${formatReportMoney(report.totals.other)}</td><td class="amount">${formatReportMoney(report.totals.ending)}</td></tr>
</tbody>
</table>
</div>
<p class="muted">${report.balanced ? "Beginning + contributions - withdrawals + net income + other equals ending equity." : "Equity statement totals do not reconcile -- check for missing balances or closing entries."}</p>`;
    if (print) {
      return c.html(reportPrintPage("Equity Statement", periodLabel, body), 200);
    }
    return c.html(
      this.appPage(
        c,
        "Equity Statement",
        `<h1>Equity Statement</h1>
${body}
<form method="get" action="/app/reports/equity-statement" class="card filter-bar">
<div class="filter-fields">
<div class="filter-field"><label for="from">From</label>
<input id="from" name="from" type="date" value="${escapeHtml(fromRaw)}"></div>
<div class="filter-field"><label for="to">To</label>
<input id="to" name="to" type="date" value="${escapeHtml(toRaw)}"></div>
<button type="submit">Apply</button>
</div>
<div class="filter-presets"><div class="filter-group">${periodPresetLinks("/app/reports/equity-statement", today, fromRaw, toRaw)}</div></div>
</form>
<p><a href="/app/reports/equity-statement/print?from=${encodeURIComponent(fromRaw)}&to=${encodeURIComponent(toRaw)}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async balanceSheetPage(c: BookContext, print = false): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const accounts = await this.reportAccountRows(bookId);
    const today = nowIso().slice(0, 10);
    const asOf = (c.req.query("as_of") ?? today).trim() || today;
    const currency = (c.req.query("currency") ?? "").trim();
    const view = resolveReportView(c.req.query("view"));

    const totals = await this.accountBalanceTotals(
      bookId,
      accounts,
      asOf,
      currency || undefined,
    );
    const sheet = balanceSheetFromTotals(accounts, totals);
    const summary = accountSummaryFromTotals(accounts, totals);
    const registerPeriod = { to: asOf };
    const assetRows = reportSectionRows(
      summary.rows,
      ASSET_REPORT_TYPES,
      view,
      false,
      registerPeriod,
    );
    const liabilityRows = reportSectionRows(
      summary.rows,
      LIABILITY_REPORT_TYPES,
      view,
      true,
      registerPeriod,
    );
    const equityRows = reportSectionRows(
      summary.rows,
      new Set(["EQUITY"]),
      view,
      true,
      registerPeriod,
    );

    const body = `<table>
<thead><tr><th>Account</th><th class="amount">Balance</th></tr></thead>
<tbody>
<tr><td><strong>Assets</strong></td><td class="amount"></td></tr>
${assetRows || `<tr><td class="indent-1">No asset accounts yet.</td><td class="amount"></td></tr>`}
<tr class="total"><td>Total assets</td><td class="amount">${formatReportMoney(sheet.assets)}</td></tr>
<tr><td><strong>Liabilities</strong></td><td class="amount"></td></tr>
${liabilityRows || `<tr><td class="indent-1">No liability accounts yet.</td><td class="amount"></td></tr>`}
<tr class="total"><td>Total liabilities</td><td class="amount">${formatReportMoney(sheet.liabilities)}</td></tr>
<tr><td><strong>Equity</strong></td><td class="amount"></td></tr>
${equityRows || `<tr><td class="indent-1">No equity accounts yet.</td><td class="amount"></td></tr>`}
<tr class="total"><td>Total equity</td><td class="amount">${formatReportMoney(sheet.equity)}</td></tr>
<tr><td class="indent-1">Retained earnings (net income to date)</td><td class="amount">${formatReportMoney(sheet.retainedEarnings)}</td></tr>
<tr class="total grand-total"><td>Total liabilities &amp; equity</td><td class="amount">${formatReportMoney(sheet.total)}</td></tr>
</tbody>
</table>
<p class="muted">${sheet.balanced ? "Assets equal total liabilities and equity." : "Out of balance -- check for unposted or misclassified splits."}</p>`;

    if (print) {
      return c.html(
        reportPrintPage("Balance Sheet", `as of ${escapeHtml(asOf)}`, body),
        200,
      );
    }
    return c.html(
      this.appPage(
        c,
        "Balance Sheet",
        `<h1>Balance Sheet</h1>
<p class="muted">Assets, liabilities and equity as of a single date -- never a range, the same as desktop GnuCash's own Balance Sheet.</p>
<form method="get" action="/app/reports/balance-sheet" class="card filter-bar">
<div class="filter-fields">
<div class="filter-field"><label for="as_of">As of</label>
<input id="as_of" name="as_of" type="date" value="${escapeHtml(asOf)}"></div>
<div class="filter-field"><label for="currency">Report currency</label>
<input id="currency" name="currency" placeholder="e.g. USD" value="${escapeHtml(currency)}"></div>
<button type="submit">Apply</button>
</div>
<div class="filter-presets"><div class="filter-group">${viewToggleLinks("/app/reports/balance-sheet", view, { as_of: asOf, currency })}</div></div>
</form>
<div class="card" style="margin-top:1rem">
${body}
</div>
<p><a href="/app/reports/balance-sheet/print?as_of=${encodeURIComponent(asOf)}&view=${encodeURIComponent(view)}&currency=${encodeURIComponent(currency)}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async incomeStatementPage(c: BookContext, print = false): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const accounts = await this.reportAccountRows(bookId);
    const today = nowIso().slice(0, 10);
    const { from: fromRaw, to: toRaw } = resolveDateRange(
      c.req.query("from"),
      c.req.query("to"),
      today,
    );
    const currency = (c.req.query("currency") ?? "").trim();
    const view = resolveReportView(c.req.query("view"));
    const period = { ...(fromRaw && { from: fromRaw }), ...(toRaw && { to: toRaw }) };

    const totals = await this.periodActivityTotals(
      bookId,
      accounts,
      period,
      currency || undefined,
    );
    const pnl = incomeStatementFromTotals(accounts, totals);
    const hierarchy = accountSummaryFromTotals(accounts, totals);
    const registerPeriod = { from: fromRaw, to: toRaw };
    const revenueRows = reportSectionRows(
      hierarchy.rows,
      new Set(["INCOME"]),
      view,
      true,
      registerPeriod,
    );
    const expenseRows = reportSectionRows(
      hierarchy.rows,
      new Set(["EXPENSE"]),
      view,
      false,
      registerPeriod,
    );
    const periodLabel =
      fromRaw || toRaw
        ? `${escapeHtml(fromRaw || "the start")} to ${escapeHtml(toRaw || "now")}`
        : "all time";

    const body = `<table>
<thead><tr><th>Account</th><th class="amount">Amount</th></tr></thead>
<tbody>
<tr><td><strong>Revenue</strong></td><td class="amount"></td></tr>
${revenueRows || `<tr><td class="indent-1">No revenue in this period.</td><td class="amount"></td></tr>`}
<tr class="total"><td>Total revenue</td><td class="amount">${formatReportMoney(pnl.revenue)}</td></tr>
<tr><td><strong>Expenses</strong></td><td class="amount"></td></tr>
${expenseRows || `<tr><td class="indent-1">No expenses in this period.</td><td class="amount"></td></tr>`}
<tr class="total"><td>Total expenses</td><td class="amount">${formatReportMoney(pnl.expenses)}</td></tr>
<tr class="total grand-total"><td>Net income</td><td class="amount">${formatReportMoney(pnl.netIncome)}</td></tr>
</tbody>
</table>`;

    if (print) {
      return c.html(reportPrintPage("Income Statement", periodLabel, body), 200);
    }
    return c.html(
      this.appPage(
        c,
        "Income Statement",
        `<h1>Income Statement</h1>
<p class="muted">Revenue and expense activity over a period -- never a single-date snapshot, the same as desktop GnuCash's Income Statement (also called Profit &amp; Loss -- GnuCash lists both names for the identical report). Defaults to year-to-date.</p>
<form method="get" action="/app/reports/income-statement" class="card filter-bar">
<div class="filter-fields">
<div class="filter-field"><label for="from">From</label>
<input id="from" name="from" type="date" value="${escapeHtml(fromRaw)}"></div>
<div class="filter-field"><label for="to">To</label>
<input id="to" name="to" type="date" value="${escapeHtml(toRaw)}"></div>
<div class="filter-field"><label for="currency">Report currency</label>
<input id="currency" name="currency" placeholder="e.g. USD" value="${escapeHtml(currency)}"></div>
<button type="submit">Apply</button>
</div>
<div class="filter-presets"><div class="filter-group">${periodPresetLinks("/app/reports/income-statement", today, fromRaw, toRaw, { view, currency })}</div><div class="filter-group">${viewToggleLinks("/app/reports/income-statement", view, { from: fromRaw, to: toRaw, currency })}</div></div>
</form>
<div class="card" style="margin-top:1rem">
<p class="muted" style="margin-top:0">${periodLabel}</p>
${body}
</div>
<p><a href="/app/reports/income-statement/print?from=${encodeURIComponent(fromRaw)}&to=${encodeURIComponent(toRaw)}&view=${encodeURIComponent(view)}&currency=${encodeURIComponent(currency)}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async trialBalancePage(c: BookContext, print = false): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const accounts = await this.reportAccountRows(bookId);
    const today = nowIso().slice(0, 10);
    const asOf = (c.req.query("as_of") ?? today).trim() || today;
    const currency = (c.req.query("currency") ?? "").trim();

    const totals = await this.accountBalanceTotals(
      bookId,
      accounts,
      asOf,
      currency || undefined,
    );
    const trial = trialBalanceFromTotals(accounts, totals);
    const trialRegisterPeriod = { to: asOf };
    const rowsHtml = trial.rows
      .map(
        (row) =>
          `<tr><td>${accountRegisterLink(row.name, row.guid, row.placeholder, trialRegisterPeriod)} <span class="chip type-${escapeHtml(row.type.toLowerCase())}">${escapeHtml(accountTypeLabel(row.type))}</span></td><td class="amount">${row.debit.num !== 0n ? formatReportMoney(row.debit) : ""}</td><td class="amount">${row.credit.num !== 0n ? formatReportMoney(row.credit) : ""}</td></tr>`,
      )
      .join("");

    const body = `<table>
<thead><tr><th>Account</th><th class="amount">Debit</th><th class="amount">Credit</th></tr></thead>
<tbody>
${rowsHtml || `<tr><td>No postings yet.</td><td class="amount"></td><td class="amount"></td></tr>`}
<tr class="total grand-total"><td>Total</td><td class="amount">${formatReportMoney(trial.totalDebits)}</td><td class="amount">${formatReportMoney(trial.totalCredits)}</td></tr>
</tbody>
</table>
<p class="muted">${trial.balanced ? "Debits equal credits." : "Out of balance -- check for unposted or misclassified splits."}</p>`;

    if (print) {
      return c.html(
        reportPrintPage("Trial Balance", `as of ${escapeHtml(asOf)}`, body),
        200,
      );
    }
    return c.html(
      this.appPage(
        c,
        "Trial Balance",
        `<h1>Trial Balance</h1>
<p class="muted">Every account's cumulative balance since the book's inception, as of a single date.</p>
<form method="get" action="/app/reports/trial-balance" class="card filter-bar">
<div class="filter-fields">
<div class="filter-field"><label for="as_of">As of</label>
<input id="as_of" name="as_of" type="date" value="${escapeHtml(asOf)}"></div>
<div class="filter-field"><label for="currency">Report currency</label>
<input id="currency" name="currency" placeholder="e.g. USD" value="${escapeHtml(currency)}"></div>
<button type="submit">Apply</button>
</div>
</form>
<div class="card" style="margin-top:1rem">
${body}
</div>
<p><a href="/app/reports/trial-balance/print?as_of=${encodeURIComponent(asOf)}&currency=${encodeURIComponent(currency)}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async cashFlowPage(c: BookContext, print = false): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const accounts = await this.reportAccountRows(bookId);
    const today = nowIso().slice(0, 10);
    const { from: fromRaw, to: toRaw } = resolveDateRange(
      c.req.query("from"),
      c.req.query("to"),
      today,
    );
    const period = { ...(fromRaw && { from: fromRaw }), ...(toRaw && { to: toRaw }) };
    // Only the in-period splits are needed for the row grouping itself;
    // `beginningCash` is computed separately below, from each cash
    // account's own checkpoint index, so `splits` never has to cover the
    // account's full history back to the book's inception.
    const splits = await this.splitRowsInRange(bookId, {
      ...(period.from && { from: period.from }),
      ...(period.to && { to: period.to }),
    });
    const beginningCash = await this.cashBalanceBefore(bookId, accounts, period.from);

    const flow = cashFlowStatement(accounts, splits, period, beginningCash);
    const cashFlowRegisterPeriod = { from: fromRaw, to: toRaw };
    const rowsHtml = flow.rows
      .map(
        (row) =>
          `<tr><td class="indent-1">${accountRegisterLink(row.account, row.guid, row.placeholder, cashFlowRegisterPeriod)}</td><td class="amount">${formatReportMoney(row.amount)}</td></tr>`,
      )
      .join("");
    const periodLabel =
      fromRaw || toRaw
        ? `${escapeHtml(fromRaw || "the start")} to ${escapeHtml(toRaw || "now")}`
        : "all time";

    const body = `<table>
<thead><tr><th>Account</th><th class="amount">Cash in / out</th></tr></thead>
<tbody>
<tr><td>Beginning cash</td><td class="amount">${formatReportMoney(flow.beginningCash)}</td></tr>
${rowsHtml || `<tr><td class="indent-1">No cash activity in this period.</td><td class="amount"></td></tr>`}
<tr class="total"><td>Total cash in</td><td class="amount">${formatReportMoney(flow.cashIn)}</td></tr>
<tr class="total"><td>Total cash out</td><td class="amount">${formatReportMoney(negateMoney(flow.cashOut))}</td></tr>
<tr class="total"><td>Net change in cash</td><td class="amount">${formatReportMoney(flow.netChange)}</td></tr>
<tr class="total grand-total"><td>Ending cash</td><td class="amount">${formatReportMoney(flow.endingCash)}</td></tr>
</tbody>
</table>
<p class="muted">A simplified, direct-method cash flow: cash in/out from bank and cash accounts, grouped by the other account each transaction touched. Transfers between two cash accounts (e.g. an ATM withdrawal into petty cash) net to zero and aren't shown. This app doesn't model GnuCash's Operating/Investing/Financing classification, so there's one list rather than three sections.</p>`;

    if (print) {
      return c.html(reportPrintPage("Cash Flow Statement", periodLabel, body), 200);
    }
    return c.html(
      this.appPage(
        c,
        "Cash Flow Statement",
        `<h1>Cash Flow Statement</h1>
<p class="muted">Cash in and out of bank/cash accounts over a period. Defaults to year-to-date.</p>
<form method="get" action="/app/reports/cash-flow" class="card filter-bar">
<div class="filter-fields">
<div class="filter-field"><label for="from">From</label>
<input id="from" name="from" type="date" value="${escapeHtml(fromRaw)}"></div>
<div class="filter-field"><label for="to">To</label>
<input id="to" name="to" type="date" value="${escapeHtml(toRaw)}"></div>
<button type="submit">Apply</button>
</div>
<div class="filter-presets"><div class="filter-group">${periodPresetLinks("/app/reports/cash-flow", today, fromRaw, toRaw)}</div></div>
</form>
<div class="card" style="margin-top:1rem">
<p class="muted" style="margin-top:0">${periodLabel}</p>
${body}
</div>
<p><a href="/app/reports/cash-flow/print?from=${encodeURIComponent(fromRaw)}&to=${encodeURIComponent(toRaw)}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async accountSummaryPage(c: BookContext, print = false): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const accounts = await this.reportAccountRows(bookId);
    const today = nowIso().slice(0, 10);
    const asOf = (c.req.query("as_of") ?? today).trim() || today;
    const currency = (c.req.query("currency") ?? "").trim();
    const view = resolveReportView(c.req.query("view"));

    const totals = await this.accountBalanceTotals(
      bookId,
      accounts,
      asOf,
      currency || undefined,
    );
    const summary = accountSummaryFromTotals(accounts, totals);
    const summaryRegisterPeriod = { to: asOf };
    const shownRows =
      view === "summary" ? summary.rows.filter((row) => row.depth === 0) : summary.rows;
    const rowsHtml = shownRows
      .map(
        (row) =>
          `<tr><td${indentClass(row.depth)}>${accountRegisterLink(row.name, row.guid, row.placeholder, summaryRegisterPeriod)} <span class="chip type-${escapeHtml(row.accountType.toLowerCase())}">${escapeHtml(accountTypeLabel(row.accountType))}</span></td><td class="amount">${formatReportMoney(row.balance)}</td><td class="amount">${formatReportMoney(row.total)}</td></tr>`,
      )
      .join("");
    const totalsHtml = [...summary.totalsByType.entries()]
      .filter(([, total]) => total.num !== 0n)
      .map(
        ([type, total]) =>
          `<tr><td>${escapeHtml(accountTypeLabel(type))}</td><td class="amount">${formatReportMoney(total)}</td></tr>`,
      )
      .join("");

    const body = `<table>
<thead><tr><th>Account</th><th class="amount">Own balance</th><th class="amount">Total (incl. children)</th></tr></thead>
<tbody>
${rowsHtml || `<tr><td>No accounts yet.</td><td class="amount"></td><td class="amount"></td></tr>`}
</tbody>
</table>
<h2>Totals by account type</h2>
<table>
<thead><tr><th>Type</th><th class="amount">Total</th></tr></thead>
<tbody>${totalsHtml}</tbody>
</table>`;

    if (print) {
      return c.html(
        reportPrintPage("Account Summary", `as of ${escapeHtml(asOf)}`, body),
        200,
      );
    }
    return c.html(
      this.appPage(
        c,
        "Account Summary",
        `<h1>Account Summary</h1>
<p class="muted">The whole account tree as of a single date: each account's own balance, and the rolled-up total of itself plus every child.</p>
<form method="get" action="/app/reports/account-summary" class="card filter-bar">
<div class="filter-fields">
<div class="filter-field"><label for="as_of">As of</label>
<input id="as_of" name="as_of" type="date" value="${escapeHtml(asOf)}"></div>
<div class="filter-field"><label for="currency">Report currency</label>
<input id="currency" name="currency" placeholder="e.g. USD" value="${escapeHtml(currency)}"></div>
<button type="submit">Apply</button>
</div>
<div class="filter-presets"><div class="filter-group">${viewToggleLinks("/app/reports/account-summary", view, { as_of: asOf, currency })}</div></div>
</form>
<div class="card" style="margin-top:1rem">
${body}
</div>
<p><a href="/app/reports/account-summary/print?as_of=${encodeURIComponent(asOf)}&view=${encodeURIComponent(view)}&currency=${encodeURIComponent(currency)}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async transactionReportPage(
    c: BookContext,
    print = false,
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const accounts = await this.reportAccountRows(bookId);
    const today = nowIso().slice(0, 10);
    const { from: fromRaw, to: toRaw } = resolveDateRange(
      c.req.query("from"),
      c.req.query("to"),
      today,
    );
    const accountGuid = (c.req.query("account") ?? "").trim();
    const currency = (c.req.query("currency") ?? "").trim();
    const period = { ...(fromRaw && { from: fromRaw }), ...(toRaw && { to: toRaw }) };
    // Scoped to [from, to] (and, with a single account picked, to that
    // account's own transactions) via `transactionsMatching` -- the account
    // filter here is at the transaction level, so a matched transaction's
    // *other* splits still come along too; `transactionReport`'s own
    // `accountGuid` check below narrows those back down, exactly as it does
    // against the whole-book `splitRows` result it used to receive.
    let splits = await this.splitRowsInRange(bookId, {
      ...(period.from && { from: period.from }),
      ...(period.to && { to: period.to }),
      ...(accountGuid && { accountGuid }),
    });
    if (currency) {
      splits = this.convertReportSplits(
        (await this.store.get(bookId)) as GncXmlDocument,
        splits,
        currency,
        toRaw || today,
        this.bookById(bookId)?.currency ?? "USD",
      );
    }

    const includeClosing = c.req.query("include_closing") === "on";
    const includeVoided = c.req.query("include_voided") === "on";
    const report = transactionReport(accounts, splits, {
      period,
      ...(accountGuid && { accountGuid }),
      ...(includeClosing ? { includeClosing: true } : {}),
      ...(includeVoided ? { includeVoided: true } : {}),
    });
    // Mutually exclusive: an account filter swaps the Account column for a
    // running-balance column, the "register" vs. "general ledger" split
    // desktop GnuCash's own Transaction Report makes.
    const showAccountColumn = !accountGuid;
    const showRunningBalance = Boolean(accountGuid);
    const transactionRegisterPeriod = { from: fromRaw, to: toRaw };
    const rowsHtml = report.rows
      .map(
        (row) =>
          `<tr><td>${escapeHtml(row.date.slice(0, 10))}</td><td>${escapeHtml(row.description)}</td>${
            showAccountColumn
              ? `<td>${accountRegisterLink(row.account, row.accountGuid, row.placeholder, transactionRegisterPeriod)}</td>`
              : ""
          }<td class="amount">${row.debit.num !== 0n ? formatReportMoney(row.debit) : ""}</td><td class="amount">${row.credit.num !== 0n ? formatReportMoney(row.credit) : ""}</td>${
            showRunningBalance
              ? `<td class="amount">${formatReportMoney(row.runningBalance ?? money(0n))}</td>`
              : ""
          }</tr>`,
      )
      .join("");
    const periodLabel =
      fromRaw || toRaw
        ? `${escapeHtml(fromRaw || "the start")} to ${escapeHtml(toRaw || "now")}`
        : "all time";
    const reportAccountPaths = accountRowPaths(accounts);
    const accountOptions = accounts
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}"${account.guid === accountGuid ? " selected" : ""}>${escapeHtml(reportAccountPaths.get(account.guid) ?? account.name)}</option>`,
      )
      .join("");

    const body = `<table>
<thead><tr><th>Date</th><th>Description</th>${showAccountColumn ? "<th>Account</th>" : ""}<th class="amount">Debit</th><th class="amount">Credit</th>${showRunningBalance ? `<th class="amount">Balance</th>` : ""}</tr></thead>
<tbody>
${rowsHtml || `<tr><td colspan="5">No transactions in this period.</td></tr>`}
<tr class="total grand-total"><td colspan="${showAccountColumn ? 3 : 2}">Total</td><td class="amount">${formatReportMoney(report.totalDebits)}</td><td class="amount">${formatReportMoney(report.totalCredits)}</td>${showRunningBalance ? "<td></td>" : ""}</tr>
</tbody>
</table>`;

    if (print) {
      return c.html(reportPrintPage("Transaction Report", periodLabel, body), 200);
    }
    return c.html(
      this.appPage(
        c,
        "Transaction Report",
        `<h1>Transaction Report</h1>
<p class="muted">Every posting in a period. Pick one account for a register with a running balance, or leave it as "All accounts" for a general-ledger listing. Defaults to year-to-date.</p>
<form method="get" action="/app/reports/transaction" class="card filter-bar">
<div class="filter-fields">
<div class="filter-field wide"><label for="account">Account</label>
<select id="account" name="account"><option value="">All accounts</option>${accountOptions}</select></div>
<div class="filter-field"><label for="from">From</label>
<input id="from" name="from" type="date" value="${escapeHtml(fromRaw)}"></div>
<div class="filter-field"><label for="to">To</label>
<input id="to" name="to" type="date" value="${escapeHtml(toRaw)}"></div>
<label class="inline-check"><input type="checkbox" name="include_closing"${includeClosing ? " checked" : ""}> Include closing entries</label>
<label class="inline-check"><input type="checkbox" name="include_voided"${includeVoided ? " checked" : ""}> Include voided</label>
<button type="submit">Apply</button>
</div>
<div class="filter-presets"><div class="filter-group">${periodPresetLinks("/app/reports/transaction", today, fromRaw, toRaw, { ...(accountGuid ? { account: accountGuid } : {}), ...(includeClosing ? { include_closing: "on" } : {}), ...(includeVoided ? { include_voided: "on" } : {}) })}</div></div>
</form>
<div class="card" style="margin-top:1rem">
<p class="muted" style="margin-top:0">${periodLabel}</p>
${body}
</div>
<p><a href="/app/reports/transaction/print?from=${encodeURIComponent(fromRaw)}&to=${encodeURIComponent(toRaw)}&account=${encodeURIComponent(accountGuid)}${includeClosing ? "&include_closing=on" : ""}${includeVoided ? "&include_voided=on" : ""}">Print / Save as PDF</a>${
          showAccountColumn
            ? ` · <a href="/app/reports/transaction/csv?from=${encodeURIComponent(fromRaw)}&to=${encodeURIComponent(toRaw)}">Export general ledger (CSV)</a> · <a href="/app/reports/transaction/xlsx?from=${encodeURIComponent(fromRaw)}&to=${encodeURIComponent(toRaw)}">Export general ledger (Excel)</a>`
            : ""
        } · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private scheduleExportFilename(title: string, extension: string): string {
    return this.registerExportFilename(title, extension);
  }

  /** The disclaimer every Schedule C/E page and export carries -- see the PR description for why this is prominent, not a footnote. */
  private static readonly TAX_SCHEDULE_DISCLAIMER =
    "This report reshapes your own real numbers into this IRS schedule's line items. It is not tax advice, and Saldima is not a tax preparer. Have your tax professional confirm every line before you file.";

  private renderScheduleRow(row: ScheduleReport["rows"][number], qjv: boolean): string {
    const accountsHtml = row.accounts
      .map((account) => {
        const flag = account.suggested
          ? ` <span class="chip">suggested -- <a href="/app/accounts/${escapeHtml(account.guid)}/edit">confirm</a></span>`
          : "";
        return `<li>${accountRegisterLink(account.name, account.guid, account.placeholder)}${flag}</li>`;
      })
      .join("");
    const totalCell = `<td class="amount">${formatReportMoney(row.amount)}</td>`;
    const splitCells =
      qjv && row.filerA && row.filerB
        ? `<td class="amount">${formatReportMoney(row.filerA)}</td><td class="amount">${formatReportMoney(row.filerB)}</td>`
        : qjv
          ? `<td class="amount"></td><td class="amount"></td>`
          : "";
    return `<tr><td>${escapeHtml(row.code)} -- ${escapeHtml(row.label)}<ul style="margin:0.25rem 0 0;padding-left:1.1rem">${accountsHtml}</ul></td>${totalCell}${splitCells}</tr>`;
  }

  private async scheduleTaxPage(
    c: BookContext,
    schedule: "C" | "E",
    print = false,
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const accounts = await this.reportAccountRows(bookId);
    const book = this.bookById(bookId);
    const today = nowIso().slice(0, 10);
    const { from: fromRaw, to: toRaw } = resolveDateRange(
      c.req.query("from"),
      c.req.query("to"),
      today,
    );
    const period = { ...(fromRaw && { from: fromRaw }), ...(toRaw && { to: toRaw }) };
    const splits = await this.splitRowsInRange(bookId, {
      ...(period.from && { from: period.from }),
      ...(period.to && { to: period.to }),
    });

    // The Qualified Joint Venture election is a Schedule C mechanism for a
    // co-owning married couple electing out of partnership treatment; this
    // page only offers the toggle for Schedule C, matching that real scope.
    const qjv = schedule === "C" && c.req.query("qjv") === "on";
    const filerAPercentRequested =
      (c.req.query("filer_a_percent") ?? "50").trim() || "50";
    let filerAPercent: Money | null = null;
    try {
      const parsed = parseDecimal(filerAPercentRequested);
      if (parsed.num >= 0n && parsed.num <= parsed.denom * 100n) filerAPercent = parsed;
    } catch {
      // Handled below: fall back to 50/50 and say so.
    }
    // An out-of-range or unparsable share falls back to 50/50 -- and the
    // page, form and export links all say and use 50, never a share the
    // columns weren't actually computed with.
    const filerAPercentInvalid = qjv && filerAPercent === null;
    const filerAPercentRaw = filerAPercent === null ? "50" : filerAPercentRequested;
    filerAPercent ??= money(50n);
    const filerALabel = (c.req.query("filer_a") ?? "Filer A").trim() || "Filer A";
    const filerBLabel = (c.req.query("filer_b") ?? "Filer B").trim() || "Filer B";

    const title = schedule === "C" ? "Schedule C" : "Schedule E";
    const report =
      schedule === "C"
        ? scheduleCReport(accounts, splits, {
            period,
            templateId: book?.template_id ?? null,
            ...(qjv ? { qjvFilerAPercent: filerAPercent } : {}),
          })
        : scheduleEReport(accounts, splits, {
            period,
            templateId: book?.template_id ?? null,
          });
    const periodLabel =
      fromRaw || toRaw ? `${fromRaw || "the start"} to ${toRaw || "now"}` : "all time";

    const format = c.req.query("format");
    if (format === "txf") {
      const entries: TxfAccountEntry[] = [];
      for (const row of report.rows) {
        for (const account of row.accounts) {
          entries.push({
            code: row.code,
            kind: row.kind,
            accountName: account.name,
            amount: account.amount,
          });
        }
      }
      const [year, month, day] = today.split("-");
      const preparedDate = `${month}/${day}/${year}`;
      const body = serializeTaxTxf(entries, { preparedDate });
      return new Response(body, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": `attachment; filename="${this.scheduleExportFilename(title, "txf")}"`,
        },
      });
    }
    if (format === "csv" || format === "xlsx") {
      const totalRow = (
        label: string,
        amount: Money,
        split: { filerA: Money; filerB: Money } | undefined,
      ): ScheduleExportRow => ({
        code: "",
        label,
        kind: "total",
        amount,
        ...(split ? { filerA: split.filerA, filerB: split.filerB } : {}),
      });
      const exportRows: ScheduleExportRow[] = [
        ...report.rows.map((row) => ({
          code: row.code,
          label: row.label,
          kind: row.kind,
          amount: row.amount,
          ...(row.filerA && row.filerB
            ? { filerA: row.filerA, filerB: row.filerB }
            : {}),
        })),
        totalRow("Total income", report.totalIncome, report.filerTotals?.income),
        totalRow("Total expenses", report.totalExpenses, report.filerTotals?.expenses),
        totalRow(
          schedule === "C" ? "Net profit or loss" : "Net rental/royalty income or loss",
          report.netAmount,
          report.filerTotals?.net,
        ),
      ];
      const exportOptions = {
        scheduleLabel: title,
        periodLabel,
        qjv,
        filerALabel,
        filerBLabel,
        disclaimer: Book.TAX_SCHEDULE_DISCLAIMER,
        unmapped: report.unmapped.map((row) => ({
          name: row.name,
          kind:
            row.accountType === "INCOME" ? ("income" as const) : ("expense" as const),
          amount: row.amount,
        })),
      };
      if (format === "csv") {
        return new Response(serializeScheduleCsv(exportRows, exportOptions), {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="${this.scheduleExportFilename(title, "csv")}"`,
          },
        });
      }
      return new Response(
        serializeScheduleXlsx(exportRows, exportOptions) as unknown as BodyInit,
        {
          headers: {
            "content-type":
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "content-disposition": `attachment; filename="${this.scheduleExportFilename(title, "xlsx")}"`,
          },
        },
      );
    }

    const incomeRows = report.rows.filter((row) => row.kind === "income");
    const expenseRows = report.rows.filter((row) => row.kind === "expense");
    const splitHeaders = qjv
      ? `<th class="amount">${escapeHtml(filerALabel)}</th><th class="amount">${escapeHtml(filerBLabel)}</th>`
      : "";
    const unmappedHtml = report.unmapped
      .map(
        (row) =>
          `<li>${accountRegisterLink(row.name, row.guid, false)} (${row.accountType === "INCOME" ? "income" : "expense"}, ${formatReportMoney(row.amount)}) -- <a href="/app/accounts/${escapeHtml(row.guid)}/edit">set its tax line</a></li>`,
      )
      .join("");

    const filerCells = (split: { filerA: Money; filerB: Money } | undefined): string =>
      !qjv
        ? ""
        : split
          ? `<td class="amount">${formatReportMoney(split.filerA)}</td><td class="amount">${formatReportMoney(split.filerB)}</td>`
          : "<td></td><td></td>";
    const body = `<p class="notice"><strong>Not tax advice.</strong> ${escapeHtml(
      Book.TAX_SCHEDULE_DISCLAIMER,
    )}</p>${
      filerAPercentInvalid
        ? `<p class="error">Filer A's share must be a number from 0 to 100 -- "${escapeHtml(filerAPercentRequested)}" isn't, so this split uses 50%.</p>`
        : ""
    }
<table>
<thead><tr><th>Line</th><th class="amount">Amount</th>${splitHeaders}</tr></thead>
<tbody>
<tr><td><strong>Income</strong></td><td class="amount"></td>${qjv ? "<td></td><td></td>" : ""}</tr>
${incomeRows.map((row) => this.renderScheduleRow(row, qjv)).join("") || `<tr><td class="indent-1">No mapped income in this period.</td><td class="amount"></td>${qjv ? "<td></td><td></td>" : ""}</tr>`}
<tr class="total"><td>Total income</td><td class="amount">${formatReportMoney(report.totalIncome)}</td>${filerCells(report.filerTotals?.income)}</tr>
<tr><td><strong>Expenses</strong></td><td class="amount"></td>${qjv ? "<td></td><td></td>" : ""}</tr>
${expenseRows.map((row) => this.renderScheduleRow(row, qjv)).join("") || `<tr><td class="indent-1">No mapped expenses in this period.</td><td class="amount"></td>${qjv ? "<td></td><td></td>" : ""}</tr>`}
<tr class="total"><td>Total expenses</td><td class="amount">${formatReportMoney(report.totalExpenses)}</td>${filerCells(report.filerTotals?.expenses)}</tr>
<tr class="total grand-total"><td>${schedule === "C" ? "Net profit or loss" : "Net rental/royalty income or loss"}</td><td class="amount">${formatReportMoney(report.netAmount)}</td>${filerCells(report.filerTotals?.net)}</tr>
</tbody>
</table>
${
  report.unmapped.length > 0
    ? `<div class="card" style="margin-top:1rem"><h3 style="margin-top:0">Not shown above</h3><p class="muted">These accounts had activity in this period but have no ${title} line mapped yet, so they're left out of the totals above rather than guessed in:</p><ul>${unmappedHtml}</ul></div>`
    : ""
}`;

    if (print) {
      return c.html(reportPrintPage(title, periodLabel, body), 200);
    }
    const qjvForm =
      schedule === "C"
        ? `<form method="get" action="/app/reports/schedule-c" class="card form-card" style="margin-top:1rem">
<input type="hidden" name="from" value="${escapeHtml(fromRaw)}">
<input type="hidden" name="to" value="${escapeHtml(toRaw)}">
<label><input type="checkbox" name="qjv" ${qjv ? "checked" : ""} onchange="this.form.submit()"> Split as a Qualified Joint Venture (co-owning spouses electing out of partnership treatment)</label>
${
  qjv
    ? `<label for="filer_a">Filer A name</label>
<input id="filer_a" name="filer_a" type="text" maxlength="60" value="${escapeHtml(filerALabel)}">
<label for="filer_a_percent">Filer A's share (%)</label>
<input id="filer_a_percent" name="filer_a_percent" type="number" min="0" max="100" step="0.01" value="${escapeHtml(filerAPercentRaw)}">
<label for="filer_b">Filer B name</label>
<input id="filer_b" name="filer_b" type="text" maxlength="60" value="${escapeHtml(filerBLabel)}">
<button type="submit">Apply split</button>`
    : `<button type="submit">Apply</button>`
}
</form>`
        : "";
    return c.html(
      this.appPage(
        c,
        title,
        `<h1>${escapeHtml(title)}</h1>
<p class="muted">${schedule === "C" ? "Profit or Loss From Business -- a sole proprietor or single-member LLC's own income and expenses, reshaped into Schedule C's line items." : "Supplemental Income and Loss -- rental real estate and royalty income and expenses, reshaped into Schedule E's line items. Available on any book, not just one created from a rental template."}</p>
<form method="get" action="/app/reports/schedule-${schedule === "C" ? "c" : "e"}" class="card filter-bar">
<div class="filter-fields">
<div class="filter-field"><label for="from">From</label>
<input id="from" name="from" type="date" value="${escapeHtml(fromRaw)}"></div>
<div class="filter-field"><label for="to">To</label>
<input id="to" name="to" type="date" value="${escapeHtml(toRaw)}"></div>
<button type="submit">Apply</button>
</div>
<div class="filter-presets"><div class="filter-group">${periodPresetLinks(`/app/reports/schedule-${schedule === "C" ? "c" : "e"}`, today, fromRaw, toRaw)}</div></div>
</form>
${qjvForm}
<div class="card" style="margin-top:1rem">
<p class="muted" style="margin-top:0">${escapeHtml(periodLabel)}</p>
${body}
</div>
<p><a href="/app/reports/schedule-${schedule === "C" ? "c" : "e"}/print?${new URLSearchParams({ from: fromRaw, to: toRaw, ...(qjv ? { qjv: "on", filer_a_percent: filerAPercentRaw, filer_a: filerALabel, filer_b: filerBLabel } : {}) }).toString()}">Print / Save as PDF</a>
&middot; <a href="/app/reports/schedule-${schedule === "C" ? "c" : "e"}?${new URLSearchParams({ from: fromRaw, to: toRaw, format: "csv", ...(qjv ? { qjv: "on", filer_a_percent: filerAPercentRaw, filer_a: filerALabel, filer_b: filerBLabel } : {}) }).toString()}">Export CSV</a>
&middot; <a href="/app/reports/schedule-${schedule === "C" ? "c" : "e"}?${new URLSearchParams({ from: fromRaw, to: toRaw, format: "xlsx", ...(qjv ? { qjv: "on", filer_a_percent: filerAPercentRaw, filer_a: filerALabel, filer_b: filerBLabel } : {}) }).toString()}">Export Excel</a>
&middot; <a href="/app/reports/schedule-${schedule === "C" ? "c" : "e"}?${new URLSearchParams({ from: fromRaw, to: toRaw, format: "txf", ...(qjv ? { qjv: "on", filer_a_percent: filerAPercentRaw, filer_a: filerALabel, filer_b: filerBLabel } : {}) }).toString()}">Export TXF</a>
&middot; <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  /**
   * Shared by {@linkcode generalLedgerCsv} and {@linkcode generalLedgerXlsx}:
   * runs the exact same `transactionReport()` call `transactionReportPage`
   * makes for its own general-ledger (no-account-filter) HTML view, over
   * the same period query params, so the two downloads are always a plain
   * re-export of what that page is showing -- never a second, diverging
   * read path. `accounts` doubles as both the full-path lookup for every
   * row and the complete account list for `serializeGeneralLedgerCsv`/
   * `serializeGeneralLedgerXlsx`'s own path resolution.
   */
  private async generalLedgerExportData(
    c: BookContext,
  ): Promise<{ report: GeneralLedgerReport; accounts: GeneralLedgerAccount[] }> {
    const bookId = c.get("bookId");
    const accounts = await this.reportAccountRows(bookId);
    const today = nowIso().slice(0, 10);
    const { from: fromRaw, to: toRaw } = resolveDateRange(
      c.req.query("from"),
      c.req.query("to"),
      today,
    );
    const period = { ...(fromRaw && { from: fromRaw }), ...(toRaw && { to: toRaw }) };
    // Deliberately no `accountGuid` filter, even if `?account=` is present
    // on the query string -- this download is the general-ledger export
    // specifically (every account's activity); a single account's own
    // register already has its own export at
    // `/app/accounts/:guid/export/{csv,qif}`.
    const splits = await this.splitRowsInRange(bookId, {
      ...(period.from && { from: period.from }),
      ...(period.to && { to: period.to }),
    });
    const report = transactionReport(accounts, splits, { period });
    return { report, accounts };
  }

  private async generalLedgerCsv(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const { report, accounts } = await this.generalLedgerExportData(c);
    const body = serializeGeneralLedgerCsv(report, accounts);
    return new Response(body, {
      headers: {
        "content-type": "text/csv",
        "content-disposition": `attachment; filename="general-ledger.csv"`,
      },
    });
  }

  private async generalLedgerXlsx(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const { report, accounts } = await this.generalLedgerExportData(c);
    const bytes = serializeGeneralLedgerXlsx(report, accounts);
    const body = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(body).set(bytes);
    return new Response(body, {
      headers: {
        "content-type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="general-ledger.xlsx"`,
      },
    });
  }

  private async budgetReportPage(c: BookContext, print = false): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const guid = c.req.param("guid") ?? "";
    const document = await this.store.get(bookId);
    const budget = document?.budget(guid);
    if (!document || !budget) return c.text("Budget not found", 404);
    const accounts = (await this.visibleAccountRows(bookId)).filter(
      (row) => !row.placeholder && !row.hidden,
    );
    const periods = Array.from({ length: budget.periodCount }, (_, index) => ({
      index,
      ...document.periodRange(budget, index),
    }));
    const cellsByAccount = new Map(
      accounts.map((account) => [
        account.guid,
        periods.map((period) => ({
          budgeted: document.budgetAmount(budget.guid, account.guid, period.index),
          actual: document.budgetActual(budget.guid, account.guid, period.index),
        })),
      ]),
    );
    const report = budgetReport(accounts, periods, cellsByAccount);
    const paths = accountRowPaths(accounts);
    const periodLabel =
      periods.length > 0
        ? `${periods[0]?.start ?? ""} to ${periods[periods.length - 1]?.end ?? ""}`
        : "no periods";
    const periodHeaders = periods
      .map(
        (period) =>
          `<th colspan="3">${escapeHtml(period.start)} to ${escapeHtml(period.end)}</th>`,
      )
      .join("");
    const cellHeaders = periods
      .map(
        () =>
          `<th class="amount">Budgeted</th><th class="amount">Actual</th><th class="amount">Difference</th>`,
      )
      .join("");
    const rowCells = (
      cells: readonly { budgeted: Money; actual: Money; difference: Money }[],
    ): string =>
      cells
        .map(
          (cell) =>
            `<td class="amount">${formatReportMoney(cell.budgeted)}</td><td class="amount">${formatReportMoney(cell.actual)}</td><td class="amount">${formatReportMoney(cell.difference)}</td>`,
        )
        .join("");
    const rowsHtml = report.rows
      .map(
        (row) =>
          `<tr><td>${escapeHtml(paths.get(row.guid) ?? row.name)} <span class="chip">${escapeHtml(accountTypeLabel(row.accountType))}</span></td>${rowCells(row.cells)}<td class="amount">${formatReportMoney(row.totalBudgeted)}</td><td class="amount">${formatReportMoney(row.totalActual)}</td><td class="amount">${formatReportMoney(row.totalDifference)}</td></tr>`,
      )
      .join("");
    const totalRow = `<tr class="total grand-total"><td>Total</td>${rowCells(report.totalsByPeriod)}<td class="amount">${formatReportMoney(report.totalBudgeted)}</td><td class="amount">${formatReportMoney(report.totalActual)}</td><td class="amount">${formatReportMoney(report.totalDifference)}</td></tr>`;
    const body = `<p class="muted">Budgeted, actual and difference (budgeted minus actual) per account and period. Actual amounts are computed live from posted transactions; difference uses the same signed convention as the budget grid.</p>
<div style="overflow-x:auto">
<table>
<thead><tr><th rowspan="2">Account</th>${periodHeaders}<th colspan="3">Total</th></tr><tr>${cellHeaders}<th class="amount">Budgeted</th><th class="amount">Actual</th><th class="amount">Difference</th></tr></thead>
<tbody>
${rowsHtml || `<tr><td colspan="${3 + periods.length * 3}">No budgeted or actual activity in this budget.</td></tr>`}
${totalRow}
</tbody>
</table>
</div>`;
    if (print) {
      return c.html(
        reportPrintPage(`Budget Report — ${budget.name}`, periodLabel, body),
        200,
      );
    }
    const base = `/app/budgets/${encodeURIComponent(budget.guid)}`;
    return c.html(
      this.appPage(
        c,
        `Budget Report: ${budget.name}`,
        `<h1>Budget Report: ${escapeHtml(budget.name)}</h1>
<p class="muted">${escapeHtml(this.describeRecurrence(budget))} · ${periods.length} period(s), ${escapeHtml(periodLabel)}</p>
${body}
<p><a href="${base}/report/print">Print / Save as PDF</a> · <a href="${base}">Open grid</a> · <a href="${base}/edit">Edit budget</a> · <a href="/app/budgets">All budgets</a> · <a href="/app/reports">Reports</a></p>`,
      ),
      200,
    );
  }

  private async reconciliationReportPage(
    c: BookContext,
    print = false,
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const today = nowIso().slice(0, 10);
    const asOfRaw = c.req.query("as_of");
    const asOf =
      asOfRaw === undefined || asOfRaw.trim() === "" ? today : asOfRaw.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      return c.text("Enter a valid as-of date (YYYY-MM-DD).", 400);
    }
    const accountGuid = (c.req.query("account") ?? "").trim();
    const accounts = await this.reportAccountRows(bookId);
    const splits = await this.splitRowsInRange(bookId, {
      ...(accountGuid ? { accountGuid } : {}),
      to: asOf,
    });
    let report: ReturnType<typeof reconciliationReport>;
    try {
      report = reconciliationReport(accounts, splits, {
        ...(accountGuid ? { accountGuid } : {}),
        asOf,
      });
    } catch (error) {
      return c.text(error instanceof Error ? error.message : "Unknown account", 400);
    }
    const paths = accountRowPaths(accounts);
    const accountLabel = (guid: string, name: string): string =>
      paths.get(guid) ?? name;
    const summaryRows = report.summary
      .map(
        (row) =>
          `<tr><td>${escapeHtml(accountLabel(row.guid, row.name))} <span class="chip">${escapeHtml(accountTypeLabel(row.accountType))}</span></td><td class="amount">${formatReportMoney(row.balance)}</td><td class="amount">${formatReportMoney(row.cleared)}</td><td class="amount">${formatReportMoney(row.reconciled)}</td><td class="amount">${formatReportMoney(row.uncleared)}</td></tr>`,
      )
      .join("");
    const summaryTable = `<table>
<thead><tr><th>Account</th><th class="amount">Balance</th><th class="amount">Cleared</th><th class="amount">Reconciled</th><th class="amount">Uncleared</th></tr></thead>
<tbody>${summaryRows || `<tr><td colspan="5">No splits through this date.</td></tr>`}</tbody>
</table>`;
    const detailTable = report.selectedAccount
      ? `<table>
<thead><tr><th>Date</th><th>Num</th><th>Description</th><th>R</th><th>Reconciled date</th><th class="amount">Debit</th><th class="amount">Credit</th><th class="amount">Balance</th><th class="amount">Cleared</th><th class="amount">Reconciled</th></tr></thead>
<tbody>${
          report.rows
            .map(
              (row) =>
                `<tr><td>${escapeHtml(row.date.slice(0, 10))}</td><td>${escapeHtml(row.num)}</td><td>${escapeHtml(row.description)}</td><td>${escapeHtml(row.reconcileState)}</td><td>${escapeHtml(row.reconcileDate?.slice(0, 10) ?? "")}</td><td class="amount">${row.debit.num !== 0n ? formatReportMoney(row.debit) : ""}</td><td class="amount">${row.credit.num !== 0n ? formatReportMoney(row.credit) : ""}</td><td class="amount">${formatReportMoney(row.runningBalance)}</td><td class="amount">${formatReportMoney(row.clearedBalance)}</td><td class="amount">${formatReportMoney(row.reconciledBalance)}</td></tr>`,
            )
            .join("") || `<tr><td colspan="10">No splits through this date.</td></tr>`
        }</tbody>
</table>`
      : "";
    const totalsHtml = `<p class="muted"><strong>${report.selectedAccount ? `${escapeHtml(report.selectedAccount.name)}: ` : "All accounts: "}</strong>balance ${formatReportMoney(report.endingBalance)} · cleared ${formatReportMoney(report.clearedBalance)} · reconciled ${formatReportMoney(report.reconciledBalance)} · uncleared ${formatReportMoney(report.unreconciledBalance)}</p>`;
    const body = `${totalsHtml}${report.selectedAccount ? `<h2>${escapeHtml(report.selectedAccount.name)} details</h2>${detailTable}` : summaryTable}`;
    if (print) {
      return c.html(
        reportPrintPage(
          "Reconciliation Report",
          `as of ${asOf}${report.selectedAccount ? ` · ${report.selectedAccount.name}` : ""}`,
          body,
        ),
        200,
      );
    }
    const accountOptions = accounts
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}"${account.guid === accountGuid ? " selected" : ""}>${escapeHtml(paths.get(account.guid) ?? account.name)}</option>`,
      )
      .join("");
    const query = new URLSearchParams({
      as_of: asOf,
      ...(accountGuid ? { account: accountGuid } : {}),
    }).toString();
    return c.html(
      this.appPage(
        c,
        "Reconciliation Report",
        `<h1>Reconciliation Report</h1>
<p class="muted">Cleared and reconciled balances through a date (GnuCash's c/y/f reconcile states), either per account or for one account's own register. Pick an account to see its running balances.</p>
<form method="get" action="/app/reports/reconciliation" class="card filter-bar">
<div class="filter-fields">
<div class="filter-field wide"><label for="account">Account</label>
<select id="account" name="account"><option value="">All accounts</option>${accountOptions}</select></div>
<div class="filter-field"><label for="as_of">As of</label>
<input id="as_of" name="as_of" type="date" value="${escapeHtml(asOf)}"></div>
<button type="submit">Apply</button>
</div>
</form>
<div class="card" style="margin-top:1rem">
${body}
</div>
<p><a href="/app/reports/reconciliation/print?${query}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async futureScheduledPage(c: BookContext, print = false): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const today = nowIso().slice(0, 10);
    const fromRaw = c.req.query("from");
    const toRaw = c.req.query("to");
    const from =
      fromRaw === undefined || fromRaw.trim() === "" ? today : fromRaw.trim();
    const to =
      toRaw === undefined || toRaw.trim() === "" ? addDays(today, 365) : toRaw.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return c.text("Enter valid from and to dates (YYYY-MM-DD).", 400);
    }
    if (to < from) return c.text("To must not be before from.", 400);
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const accounts = await this.reportAccountRows(bookId);
    const summary = futureScheduledTransactionsSummary(
      accounts,
      document.scheduledTransactions(),
      { from, to },
    );
    const paths = accountRowPaths(accounts);
    const occurrenceRows = summary.occurrences
      .flatMap((occurrence) =>
        occurrence.splits.map(
          (split) =>
            `<tr><td>${escapeHtml(occurrence.date)}</td><td>${escapeHtml(occurrence.name)}</td><td>${escapeHtml(occurrence.description)}</td><td>${escapeHtml(paths.get(split.accountGuid) ?? split.account)}</td><td class="amount">${formatReportMoney(split.amount)}</td></tr>`,
        ),
      )
      .join("");
    const totalRows = summary.totalsByAccount
      .map(
        (row) =>
          `<tr><td>${escapeHtml(paths.get(row.accountGuid) ?? row.account)}</td><td class="amount">${formatReportMoney(row.total)}</td></tr>`,
      )
      .join("");
    const body = `<p class="muted">Enabled scheduled transactions expanded from their recurrence between ${escapeHtml(from)} and ${escapeHtml(to)}. These are future template amounts, not posted transactions.</p>
<table>
<thead><tr><th>Date</th><th>Scheduled transaction</th><th>Description</th><th>Account</th><th class="amount">Amount</th></tr></thead>
<tbody>${occurrenceRows || `<tr><td colspan="5">No scheduled occurrences in this period.</td></tr>`}</tbody>
</table>
<h2>Totals by account</h2>
<table>
<thead><tr><th>Account</th><th class="amount">Total</th></tr></thead>
<tbody>${totalRows || `<tr><td colspan="2">No scheduled occurrences in this period.</td></tr>`}</tbody>
</table>`;
    if (print) {
      return c.html(
        reportPrintPage(
          "Future Scheduled Transactions Summary",
          `${from} to ${to}`,
          body,
        ),
        200,
      );
    }
    return c.html(
      this.appPage(
        c,
        "Future Scheduled Transactions Summary",
        `<h1>Future Scheduled Transactions Summary</h1>
<form method="get" action="/app/reports/future-scheduled" class="card filter-bar">
<div class="filter-fields">
<div class="filter-field"><label for="from">From</label>
<input id="from" name="from" type="date" value="${escapeHtml(from)}"></div>
<div class="filter-field"><label for="to">To</label>
<input id="to" name="to" type="date" value="${escapeHtml(to)}"></div>
<button type="submit">Apply</button>
</div>
</form>
<div class="card" style="margin-top:1rem">${body}</div>
<p><a href="/app/reports/future-scheduled/print?${new URLSearchParams({ from, to }).toString()}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async convertMoneyPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const today = nowIso().slice(0, 10);
    const amountRaw = (c.req.query("amount") ?? "").trim();
    const fromSpace = (c.req.query("from_space") ?? "CURRENCY").trim() || "CURRENCY";
    const fromId = (c.req.query("from_id") ?? "").trim().toUpperCase();
    const toSpace = (c.req.query("to_space") ?? "CURRENCY").trim() || "CURRENCY";
    const toId = (c.req.query("to_id") ?? "").trim().toUpperCase();
    const asOf = (c.req.query("as_of") ?? today).trim() || today;
    let resultHtml = "";
    let error = "";
    const submitted = c.req.query("amount") !== undefined;
    if (submitted) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
        error = "Enter a valid as-of date (YYYY-MM-DD).";
      } else if (!fromId || !toId) {
        error = "Enter both a from commodity and a to commodity.";
      } else {
        let amount: Money;
        try {
          amount = parseMoneyHalfUp(amountRaw, 100n);
        } catch {
          error = "Enter a valid amount like 50.00.";
          amount = money(0n);
        }
        if (!error) {
          const converted = document.convertMoney(
            amount,
            { space: fromSpace, id: fromId },
            { space: toSpace, id: toId },
            asOf,
          );
          if (converted === null) {
            error = `No price found for ${fromSpace}:${fromId} -> ${toSpace}:${toId}. Add one in the Price Database first.`;
          } else {
            resultHtml = `<p class="notice"><strong>${escapeHtml(formatMoney(amount, 100n))} ${escapeHtml(fromId)} = ${escapeHtml(formatMoney(converted, 100n))} ${escapeHtml(toId)}</strong> <span class="muted">(nearest stored price as of ${escapeHtml(asOf)})</span></p>`;
          }
        }
      }
    }
    return c.html(
      this.appPage(
        c,
        "Convert money",
        `<h1>Convert money</h1>
<p class="muted">Convert an amount between currencies or securities using the nearest price in your local Price Database (desktop GnuCash's own nearest-in-time lookup). No online quotes or 1:1 guesses: if no matching price pair exists, it says so.</p>
<form method="get" action="/app/prices/convert" class="form-card">
<label for="amount">Amount</label>
<input id="amount" name="amount" inputmode="decimal" required placeholder="50.00" value="${escapeHtml(amountRaw)}">
<label for="from_space">From commodity space</label>
<input id="from_space" name="from_space" type="text" required maxlength="40" value="${escapeHtml(fromSpace)}">
<label for="from_id">From commodity (e.g. EUR, AAPL)</label>
<input id="from_id" name="from_id" type="text" required maxlength="40" value="${escapeHtml(fromId)}">
<label for="to_space">To commodity space</label>
<input id="to_space" name="to_space" type="text" required maxlength="40" value="${escapeHtml(toSpace)}">
<label for="to_id">To commodity (e.g. USD)</label>
<input id="to_id" name="to_id" type="text" required maxlength="40" value="${escapeHtml(toId)}">
<label for="as_of">As of</label>
<input id="as_of" name="as_of" type="date" value="${escapeHtml(asOf)}">
<button type="submit">Convert</button>
</form>
${error ? `<p class="error">${escapeHtml(error)}</p>` : resultHtml}
<p><a href="/app/prices">Back to Prices</a></p>`,
      ),
      200,
    );
  }

  private async closeBookPage(
    c: BookContext,
    error = "",
    notice = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const accounts = await this.visibleAccountRows(bookId);
    const equity = accounts.filter(
      (row) => row.account_type === "EQUITY" && !row.placeholder && !row.hidden,
    );
    const paths = accountRowPaths(accounts);
    const options = equity
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}">${escapeHtml(paths.get(account.guid) ?? account.name)}</option>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Close Book",
        `<h1>Close Book</h1>
<p class="muted">Desktop GnuCash's Close Book tool: posts closing transactions dated below that zero every income and expense account into the chosen equity accounts, marked with GnuCash's <code>book_closing</code> slot. Nothing is deleted; existing accounts and transactions stay intact. Closing entries are excluded from the Income Statement and Transaction Report by default.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ""}
${
  equity.length === 0
    ? `<p class="error">Create at least one non-placeholder Equity account before closing.</p>`
    : `<form method="post" action="/app/tools/close-book" class="form-card">
<label for="date">Closing date</label>
<input id="date" name="date" type="date" required value="${nowIso().slice(0, 10)}">
<label for="income_equity_account">Income total goes to</label>
<select id="income_equity_account" name="income_equity_account_id" required>${options}</select>
<label for="expense_equity_account">Expense total goes to</label>
<select id="expense_equity_account" name="expense_equity_account_id" required>${options}</select>
<label for="description">Description</label>
<input id="description" name="description" type="text" maxlength="200" value="Closing Entries">
<button type="submit">Close the books</button>
</form>`
}
<p><a href="/app/journal">Back to Journal</a></p>`,
      ),
      200,
    );
  }

  private async closeBookSubmit(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const body = await c.req.parseBody();
    const date = formValue(body, "date");
    const incomeEquityId = formValue(body, "income_equity_account_id");
    const expenseEquityId = formValue(body, "expense_equity_account_id");
    const description = formValue(body, "description") || "Closing Entries";
    let result: ReturnType<typeof toolCloseBook>;
    try {
      result = toolCloseBook(document, {
        date,
        income_equity_account_id: incomeEquityId,
        expense_equity_account_id: expenseEquityId,
        description,
      });
    } catch (error) {
      return this.closeBookPage(
        c,
        error instanceof Error ? error.message : "Could not close the books.",
      );
    }
    if (result.closing_transactions.length === 0) {
      return this.closeBookPage(
        c,
        "",
        "No income or expense account has a non-zero balance as of that date; nothing was posted.",
      );
    }
    await this.store.save(bookId, document, nowIso());
    const actor = this.actorForSession(session);
    this.logAudit(
      bookId,
      actor,
      "close_book",
      `Closed income/expense accounts as of ${date} (${result.closing_transactions.length} closing transaction${result.closing_transactions.length === 1 ? "" : "s"})`,
      result.closing_transactions[0]?.transaction_id ?? null,
    );
    for (const closing of result.closing_transactions) {
      this.recordTransactionProvenance(bookId, closing.transaction_id, actor, {
        kind: "closing",
        label: `Closing entries (${date})`,
        ref: date,
      });
    }
    const first = result.closing_transactions[0];
    return c.redirect(first ? `/app/journal/${first.transaction_id}` : "/app/journal");
  }

  private async businessDocumentPrintPage(
    c: BookContext,
    kind: "invoice" | "bill",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const guid = c.req.param("guid") ?? "";
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    let documentNumber = "";
    let partyName = "Unknown";
    let partyAddress: string[] = [];
    let opened = "";
    let posted: string | null = null;
    let notes = "";
    let lines: Array<{
      description: string;
      date: string;
      quantity: Money;
      unitPrice: Money;
      totals: ReturnType<GncXmlDocument["calculateEntryTotals"]>;
    }> = [];
    if (kind === "invoice") {
      const invoice = document.invoice(guid);
      if (!invoice) return c.text("Invoice not found", 404);
      const customer = document.customer(invoice.customerGuid);
      documentNumber = invoice.invoiceNumber;
      partyName = customer?.name ?? "Unknown";
      partyAddress = [
        customer?.addressName ?? "",
        customer?.addressLine1 ?? "",
        customer?.addressLine2 ?? "",
        customer?.email ?? "",
      ].filter(Boolean);
      opened = invoice.dateOpened;
      posted = invoice.datePosted;
      notes = invoice.notes;
      lines = document.invoiceEntries(guid).map((entry) => ({
        description: entry.description,
        date: entry.date,
        quantity: entry.quantity,
        unitPrice: entry.unitPrice,
        totals: document.calculateEntryTotals(entry),
      }));
    } else {
      const bill = document.bill(guid);
      if (!bill) return c.text("Bill not found", 404);
      const vendor = document.vendor(bill.vendorGuid);
      documentNumber = bill.billNumber;
      partyName = vendor?.name ?? "Unknown";
      partyAddress = [vendor?.addressLine1 ?? "", vendor?.email ?? ""].filter(Boolean);
      opened = bill.dateOpened;
      posted = bill.datePosted;
      notes = bill.notes;
      lines = document.billEntries(guid).map((entry) => ({
        description: entry.description,
        date: entry.date,
        quantity: entry.quantity,
        unitPrice: entry.unitPrice,
        totals: document.calculateEntryTotals(entry),
      }));
    }
    let total = money(0n);
    let totalDiscount = money(0n);
    let totalTax = money(0n);
    const hasPricing = lines.some(
      (line) => line.totals.discount.num !== 0n || line.totals.tax.num !== 0n,
    );
    const rows = lines
      .map((line) => {
        total = addMoney(total, line.totals.total);
        totalDiscount = addMoney(totalDiscount, line.totals.discount);
        totalTax = addMoney(totalTax, line.totals.tax);
        const pricingCells = hasPricing
          ? `<td class="amount">${escapeHtml(formatMoney(line.totals.discount, 100n))}</td><td class="amount">${escapeHtml(formatMoney(line.totals.tax, 100n))}</td>`
          : "";
        return `<tr><td>${escapeHtml(line.date.slice(0, 10))}</td><td>${escapeHtml(line.description)}</td><td class="amount">${escapeHtml(formatMoney(line.quantity, 10_000n))}</td><td class="amount">${escapeHtml(formatMoney(line.unitPrice, 100n))}</td>${pricingCells}<td class="amount">${escapeHtml(formatMoney(line.totals.total, 100n))}</td></tr>`;
      })
      .join("");
    const columnCount = hasPricing ? 7 : 5;
    const pricingHeaders = hasPricing
      ? `<th class="amount">Discount</th><th class="amount">Tax</th>`
      : "";
    const summaryRows = hasPricing
      ? `<tr><td colspan="${columnCount - 1}">Subtotal (before tax)</td><td class="amount">${escapeHtml(formatMoney(subtractMoney(total, totalTax), 100n))}</td></tr>
<tr><td colspan="${columnCount - 1}">Discount</td><td class="amount">${escapeHtml(formatMoney(totalDiscount, 100n))}</td></tr>
<tr><td colspan="${columnCount - 1}">Tax</td><td class="amount">${escapeHtml(formatMoney(totalTax, 100n))}</td></tr>`
      : "";
    const title = `${kind === "invoice" ? "Invoice" : "Bill"} ${documentNumber}`;
    const body = `<div style="display:flex;justify-content:space-between;gap:2rem;flex-wrap:wrap;margin-bottom:1.5rem">
<div><h2 style="margin-top:0">${escapeHtml(kind === "invoice" ? "Bill to" : "Vendor")}: ${escapeHtml(partyName)}</h2>${partyAddress.map((line) => `<div>${escapeHtml(line)}</div>`).join("")}</div>
<div><div><strong>Number:</strong> ${escapeHtml(documentNumber)}</div><div><strong>Opened:</strong> ${escapeHtml(opened.slice(0, 10))}</div>${posted ? `<div><strong>Posted:</strong> ${escapeHtml(posted.slice(0, 10))}</div>` : `<div class="muted">Draft (not posted)</div>`}</div>
</div>
<table><thead><tr><th>Date</th><th>Description</th><th class="amount">Qty</th><th class="amount">Unit price</th>${pricingHeaders}<th class="amount">Amount</th></tr></thead><tbody>${rows || `<tr><td colspan="${columnCount}">No lines.</td></tr>`}${summaryRows}<tr class="total grand-total"><td colspan="${columnCount - 1}">Total</td><td class="amount">${escapeHtml(formatMoney(total, 100n))}</td></tr></tbody></table>
${notes ? `<h2>Notes</h2><p>${escapeHtml(notes)}</p>` : ""}`;
    return c.html(reportPrintPage(title, partyName, body), 200);
  }

  private async helpPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    // Each body is trusted, static HTML written here (no request or book
    // data is interpolated), so it renders as-is rather than escaped --
    // which lets a topic link straight to the page it describes.
    const topics: Array<[string, string]> = [
      [
        "Getting started",
        "Create a book from a template, pick the currency and add your first bank account. Already use GnuCash? Bring your .gnucash file in from Accounts → Import instead.",
      ],
      [
        "Accounts",
        "The chart of accounts is a tree. Fold branches with the triangles; placeholder accounts group children and cannot receive postings.",
      ],
      [
        "Journal and register",
        "Post a balanced entry from the Journal. Every split keeps an exact fraction, and the accounts update immediately. Open a transaction to view its full splits and metadata, edit its date, description, check number or splits in place, or delete it with an explicit confirmation; Void, Unvoid and Reverse remain available for audit-friendly removal, and every change is audited.",
      ],
      [
        "Importing a bank statement",
        "Upload a QIF, CSV or OFX/QFX file against the bank or card account it belongs to. Map statement categories to accounts, then post. Rows matching an existing posting on the same account, amount and a date within three days are marked as possible duplicates and skipped unless you include them.",
      ],
      [
        "Linking a bank account",
        '<a href="/app/settings/bank-accounts">Settings → Linked bank accounts</a> connects a bank through SimpleFIN Bridge, a separate service you sign up for and pay directly. Paste the one-time setup token SimpleFIN gives you, choose which Saldima account each bank account feeds, then tap Sync whenever you want new transactions. Nothing syncs on its own.',
      ],
      [
        "Reports",
        "Saldima's Reports page includes Trial Balance, Balance Sheet, Income Statement, Cash Flow Statement, Equity Statement, Account Summary, Transaction Report, Reconciliation Report, Customer/Vendor Owner Report and Future Scheduled Transactions Summary, plus Portfolio Report, A/R and A/P Aging, Monthly Multicolumn reports, Saved report configurations, Budget Reports (from each Budget) and Schedule C/E tax schedules with CSV/Excel/TXF exports. Each report page has its own date range or as-of date and a Print / Save as PDF link; the five core reports (Balance Sheet, Income Statement, Trial Balance, Account Summary, Transaction Report) also accept optional Report-currency conversion, and Multicolumn Reports accept a report currency on MCP. Closing entries from Close Book are excluded from Income Statement and Transaction Report by default. Desktop GnuCash's Customer/Vendor/Employee/Job Summary, General Ledger report, Average Balance, GST/VAT/sales-tax summary, charts and budget Income Statement/Balance Sheet are not built.",
      ],
      [
        "Tools, securities and investments",
        'Tools includes <a href="/app/scheduled">Scheduled Transactions</a> (with exact arithmetic split formulas, memo/action fields and Postpone), <a href="/app/prices">Price Database</a> (exact rational precision, nearest-price conversion using either a direct or reciprocal stored pair), <a href="/app/prices/convert">Convert money</a>, <a href="/app/securities">Securities</a> (Security Editor), <a href="/app/tools/calculator">Financial calculator</a>, <a href="/app/tools/loan">Loan repayment calculator</a> and <a href="/app/tools/close-book">Close Book</a>. Scheduled formulas support decimal literals, + - * / ^ and parentheses -- not general Guile expressions. Stock/Mutual Fund accounts hold share quantities from the Journal; the Portfolio Report values them from stored prices. Exact capital-gains lot reports, stock-split helpers and trading-account automation beyond the Trading account type are not built.',
      ],
      [
        "Closing the books",
        '<a href="/app/tools/close-book">Tools → Close Book</a> posts GnuCash closing transactions dated as chosen, transferring income balances to the income equity account and expense balances to the expense equity account and marking them with the real <code>book_closing</code> slot. Nothing is deleted; closing entries are excluded from the Income Statement and Transaction Report by default and included in Trial Balance/Balance Sheet raw balances like GnuCash.',
      ],
      [
        "Invoices, bills and receipts",
        "Customers, vendors, employees and jobs hold contact and billing details (customers/vendors include currency, active flag and address lines). Invoices and bills are created as drafts whose header and line items can be edited or removed until posting; lines support optional tax tables, taxable/tax-included flags and percent or fixed discounts before/after tax, headers carry a document currency, and posting writes exact balanced tax-account splits into the ledger with real GnuCash lots. Posted documents are paid in full or partially against that specific document, or drafts deleted; posted documents are immutable ledger history. Billing terms cover day-based and Proximo due dates with discount fields; tax tables validate their accounts and cannot be deleted while used. Native credit-note documents, unposting and overpayment/prepayment/credit-application workflows are not built -- negative invoice/bill lines are only a workaround. Each document prints through your browser's Print / Save as PDF. Receipts capture an expense and image together on the web.",
      ],
      [
        "Budgets, prices and conversion",
        "Budgets support create/edit/delete, recurrence editing (start, period type, multiplier, weekend adjustment), per-period budgeted amounts with live actuals, per-account/per-period Budget Notes, a default budget, and a Budget Report you can print. Prices is the manual Price Database and preserves exact decimal precision; Prices → Convert money converts an amount between commodities using the nearest stored price as of a date (including the reciprocal pair when only one direction is stored) and never guesses a 1:1 rate or fetches online quotes. The five core reports can convert per-commodity balances into a chosen Report currency using those stored prices.",
      ],
      [
        "General ledger and tax schedule exports",
        'The Transaction Report doubles as a general ledger: leave the account filter as "All accounts" for every posting in a period, then use the CSV or Excel export link at the bottom of the page -- a plain listing an auditor or tax professional can open directly. <a href="/app/reports/schedule-c">Schedule C</a> and <a href="/app/reports/schedule-e">Schedule E</a> reshape the same numbers into those IRS schedules\' line items instead, with an optional Qualified Joint Venture split on Schedule C, each exportable as CSV or Excel too. Not tax advice -- have your tax professional confirm every line before you file.',
      ],
      [
        "Connect an AI assistant",
        'Add this book to Claude or ChatGPT as a custom connector, then ask about your real numbers or have it work with transactions, budgets, customers, invoices, bills, statements, prices and scheduled transactions. Write tools support dry-run previews where available and every change is audited. <a href="/app/help/connect-ai">Step-by-step setup guide</a>.',
      ],
      [
        "Exporting your book",
        'Your book is always yours. <a href="/app/export/xml">Download it as a .gnucash file</a> any time; desktop GnuCash opens it directly. Accounts also offers QIF and CSV exports.',
      ],
      [
        "Exporting and importing QuickBooks",
        'Reports → Export has a real QuickBooks Desktop <a href="/app/export/quickbooks.iif">.IIF file</a> (your full chart of accounts and every transaction), plus a chart-of-accounts and journal-entries CSV/Excel pair shaped for QuickBooks Online\'s common third-party importer tools. QuickBooks Online\'s own Import Data screen can bring in the chart of accounts (you match up its columns as you upload); for the journal, a third-party importer is the usual path. Going the other way, <a href="/app/import/quickbooks">Accounts → Import → Import QuickBooks (.IIF)</a> parses a QuickBooks Desktop export and shows a full preview -- new accounts, transactions, and anything that doesn\'t balance -- before anything is posted.',
      ],
      [
        "Audit trail",
        'Audit lists every change any user or MCP client has made to this book, newest first, filterable by actor, action or description text. <a href="/app/audit/export/csv">Export CSV</a> downloads every matching entry, not just the 200 shown on screen.',
      ],
      [
        "Compatible with GnuCash",
        "SQLite and gzip XML books use the desktop schema. Amounts are rationals; posting normalises half-up and display rounds half-even.",
      ],
      [
        "Settings and security",
        "Two-factor authentication protects the hosted book. Settings is where you rename the book, change your password, see backups and version history, and manage linked banks and AI connections.",
      ],
    ];
    return c.html(
      this.appPage(
        c,
        "Help",
        `<h1>Help</h1>
<p class="muted">The same chapter structure as the desktop manual, written for this app.</p>
<div class="card" style="margin-bottom:1rem"><h2 style="margin-top:0">New here?</h2><p class="muted">The <a href="/guide">getting-started guide</a> walks through the same real screens below -- creating a book, Accounts, the Journal, a report, importing a GnuCash file and linking a bank -- with a real screenshot of each one.</p></div>
${topics.map(([title, body]) => `<div class="card" style="margin-bottom:1rem"><h2 style="margin-top:0">${escapeHtml(title)}</h2><p class="muted">${body}</p></div>`).join("")}
<div class="card" style="margin-bottom:1rem"><h2 style="margin-top:0">About</h2><p class="muted">Saldima is AGPL-3.0-only and compatible with GnuCash. Read how books are encrypted, what that does and does not protect against, in the <a href="https://github.com/johnarleyburns/saldima#encryption">Encryption</a> section of the project README.</p></div>`,
      ),
      200,
    );
  }

  /**
   * The full Connect AI setup guide behind Help's "Connect an AI assistant"
   * topic and the nav popovers' "Step-by-step guide" links. The `/mcp`
   * address is built from the request's own origin, exactly as
   * `appPage()`'s popovers build it, so it is always this tenant's real
   * connector address on whatever hostname the owner is using.
   */
  private async connectAiGuidePage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    return c.html(
      this.appPage(
        c,
        "Connect an AI assistant",
        connectAiGuideBody(this.mcpPublicUrl()),
      ),
      200,
    );
  }

  /**
   * The write-only audit trail: every real mutating action any actor --
   * a human web session or an MCP client -- has performed against this
   * book, newest first by default. `this.auditLogEntries` (built in the
   * PR that added `gcw_audit_log`) is the sole read path; this page is
   * read-only in every sense -- there is no form here that could ever
   * update or delete a row, matching the write-only guarantee enforced
   * at the SQL layer itself.
   */
  private async auditPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const actor = (c.req.query("actor") ?? "").trim();
    const action = (c.req.query("action") ?? "").trim();
    const text = (c.req.query("text") ?? "").trim();
    const rows = this.auditLogEntries({
      bookId,
      ...(actor ? { actor } : {}),
      ...(action ? { action } : {}),
      ...(text ? { text } : {}),
      limit: 200,
    });
    const actionOptions = AUDIT_ACTIONS.map(
      (candidate) =>
        `<option value="${escapeHtml(candidate)}"${candidate === action ? " selected" : ""}>${escapeHtml(candidate)}</option>`,
    ).join("");
    const resultRows = rows
      .map(
        (row) =>
          `<tr><td>${escapeHtml(row.created_at.replace("T", " ").slice(0, 19))}</td><td>${escapeHtml(row.actor_label)} <span class="chip">${escapeHtml(row.actor_kind)}</span></td><td>${escapeHtml(row.action)}</td><td>${escapeHtml(row.description)}</td></tr>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Audit",
        `<h1>Audit</h1>
<p class="muted">Every mutating action any user or MCP client has performed on this book, newest first. Write-only: nothing here can ever be edited or deleted.</p>
<form method="get" action="/app/audit" class="card filter-bar">
<div class="filter-fields">
<div class="filter-field wide"><label for="audit-actor">Actor</label>
<input id="audit-actor" name="actor" type="text" value="${escapeHtml(actor)}" placeholder="email or MCP client name"></div>
<div class="filter-field"><label for="audit-action">Action</label>
<select id="audit-action" name="action">
<option value="">All actions</option>
${actionOptions}
</select></div>
<div class="filter-field wide"><label for="audit-text">Description contains</label>
<input id="audit-text" name="text" type="text" value="${escapeHtml(text)}" placeholder="free text"></div>
<div class="actions">
<button type="submit">Search</button>
${actor || action || text ? `<a class="button secondary" href="/app/audit">Clear</a>` : ""}
</div>
</div>
</form>
<table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Description</th></tr></thead><tbody>${resultRows || `<tr><td colspan="4"><span class="muted">No matching entries.</span></td></tr>`}</tbody></table>
${rows.length === 200 ? `<p class="muted">Showing the most recent 200 matching entries.</p>` : ""}
<p><a href="/app/audit/export/csv?actor=${encodeURIComponent(actor)}&action=${encodeURIComponent(action)}&text=${encodeURIComponent(text)}">Export CSV</a> (every matching entry, not just the ones shown above)</p>`,
      ),
      200,
    );
  }

  /**
   * The `/app/audit` page's download: every row matching the same actor/
   * action/text filters that page's own form already supports, not just
   * the 200 most recent it shows on screen -- see `AUDIT_LOG_EXPORT_LIMIT`'s
   * own doc comment for why a `LIMIT` this large is still the right call
   * here rather than no limit at all. Read-only, like `auditPage` itself:
   * `auditLogEntries` is the same sole read path, so this can never be the
   * route that turns into a write against `gcw_audit_log`.
   */
  private async auditExportCsv(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const actor = (c.req.query("actor") ?? "").trim();
    const action = (c.req.query("action") ?? "").trim();
    const text = (c.req.query("text") ?? "").trim();
    const rows = this.auditLogEntries({
      bookId,
      ...(actor ? { actor } : {}),
      ...(action ? { action } : {}),
      ...(text ? { text } : {}),
      limit: AUDIT_LOG_EXPORT_LIMIT,
    });
    const body = serializeAuditLogCsv(rows);
    return new Response(body, {
      headers: {
        "content-type": "text/csv",
        "content-disposition": `attachment; filename="audit-log.csv"`,
      },
    });
  }

  /**
   * Scheduled transactions, "check on open": whenever the journal loads,
   * compute everything due. `autoPost`/`autoPostNotify` instances post
   * immediately and silently (notify ones are still listed below, for
   * visibility); `needsApproval`/`reminder` ones are returned for the
   * page to render as a review banner the owner acts on by hand. This
   * never runs on a schedule or in the background -- only when a human
   * opens this page. The MCP `check_due_scheduled_transactions` tool reuses
   * this exact method -- never a second implementation of "what's due" --
   * passing its own `as_of` override and, for `dry_run`, a disposable
   * document clone plus `dryRun: true` so the final save is skipped (the
   * clone is about to be discarded either way).
   */
  private async processDueScheduledTransactions(
    document: GncXmlDocument,
    bookId: string,
    actor: AuditActor,
    options?: { asOf?: string; dryRun?: boolean },
  ): Promise<{ autoPosted: number; review: DueScheduledInstance[] }> {
    const today = options?.asOf ?? nowIso().slice(0, 10);
    const due = document.dueScheduledInstances(today);
    let autoPosted = 0;
    const review: DueScheduledInstance[] = [];
    const posted: Array<{
      name: string;
      date: string;
      guid: string;
      scheduledGuid: string;
    }> = [];
    for (const instance of due) {
      if (instance.action === "autoPost" || instance.action === "autoPostNotify") {
        const sx = document.scheduledTransaction(instance.scheduledTransactionGuid);
        if (!sx) continue;
        const result = document.postScheduledInstance(
          instance.scheduledTransactionGuid,
          instance.date,
          {
            transaction: newGuid(),
            splits: sx.templateSplits.map(() => newGuid()),
          },
        );
        posted.push({
          name: sx.name,
          date: instance.date,
          guid: result.guid,
          scheduledGuid: instance.scheduledTransactionGuid,
        });
        autoPosted += 1;
        if (instance.action === "autoPostNotify") review.push(instance);
      } else {
        review.push(instance);
      }
    }
    if (autoPosted > 0 && !options?.dryRun) {
      await this.store.save(bookId, document, nowIso());
      const enteredAt = nowIso();
      for (const entry of posted) {
        this.recordTransactionProvenance(bookId, entry.guid, actor, {
          kind: "scheduled",
          label: `Scheduled transaction "${entry.name}"`,
          ref: entry.scheduledGuid,
          enteredAt,
        });
        this.logAudit(
          bookId,
          actor,
          "auto_post_scheduled_transaction",
          `Auto-posted scheduled transaction "${entry.name}" for ${entry.date}`,
          entry.guid,
        );
      }
    }
    return { autoPosted, review };
  }

  private async journalPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const due = document
      ? await this.processDueScheduledTransactions(
          document,
          bookId,
          this.actorForSession(session),
        )
      : { autoPosted: 0, review: [] };
    const accountRows = new Map(
      (document?.accounts() ?? []).map((row) => [
        row.guid,
        { name: row.name, type: row.type },
      ]),
    );
    const accounts = new Map(
      [...accountRows.entries()].map(([guid, row]) => [guid, row.name]),
    );
    const query = (c.req.query("q") ?? "").trim();
    // A report's account/date-range drill-down link lands here, e.g.
    // `/app/journal?account=<guid>&from=...&to=...`: all three optional and
    // independent of the text search above. Absent (a plain, unfiltered
    // visit, or the pre-existing `q`-only search) behaves exactly as
    // before -- this never changes the no-params default.
    const accountFilter = (c.req.query("account") ?? "").trim();
    const fromFilter = (c.req.query("from") ?? "").trim();
    const toFilter = (c.req.query("to") ?? "").trim();
    // `limit: 200` lets `searchTransactions` materialize at most 200
    // transactions for the common no-query, no-filter case (via
    // `GncXmlDocument.transactionsMatching`'s sorted index) instead of
    // reading and boxing every transaction in the book just to show the
    // newest 200 -- `totalMatched` below still reports the real total for
    // the "showing N of M" banner.
    const searchResult = document
      ? searchTransactions(document, {
          query,
          ...(accountFilter && { accountGuid: accountFilter }),
          ...(fromFilter && { from: fromFilter }),
          ...(toFilter && { to: toFilter }),
          limit: 200,
        })
      : { transactions: [], totalMatched: 0 };
    const txs = searchResult.transactions;
    const provenanceByTx = this.transactionProvenanceMapFor(
      bookId,
      txs.map((tx) => tx.guid),
    );
    const statementImports = this.statementImportMap(bookId);
    const items = txs
      .map((tx) => {
        const rows = tx.splits
          .map(
            (split) =>
              `<li><span>${escapeHtml(accounts.get(split.accountGuid) ?? "?")}</span><span class="amount">${formatMoney(split.value, 100n)}</span></li>`,
          )
          .join("");
        const voidControls = tx.voided
          ? `<p class="muted">Voided: ${escapeHtml(tx.voidReason ?? "")} (${escapeHtml(tx.voidTime?.slice(0, 10) ?? "")})</p>
<form method="post" action="/app/journal/${escapeHtml(tx.guid)}/unvoid"><button type="submit" class="secondary">Unvoid</button></form>`
          : `<details>
<summary>Void</summary>
<form method="post" action="/app/journal/${escapeHtml(tx.guid)}/void">
<label for="void-reason-${escapeHtml(tx.guid)}">Void reason</label>
<input id="void-reason-${escapeHtml(tx.guid)}" name="reason" type="text" required maxlength="200">
<button type="submit" class="secondary">Confirm void</button>
</form>
</details>
<details>
<summary>Reverse</summary>
<form method="post" action="/app/journal/${escapeHtml(tx.guid)}/reverse">
<label for="reverse-date-${escapeHtml(tx.guid)}">Reversal date (optional)</label>
<input id="reverse-date-${escapeHtml(tx.guid)}" name="date" type="date">
<label for="reverse-description-${escapeHtml(tx.guid)}">Reversal description (optional)</label>
<input id="reverse-description-${escapeHtml(tx.guid)}" name="description" type="text" maxlength="200">
<button type="submit" class="secondary">Post reversing entry</button>
</form>
</details>`;
        const touchesBank = tx.splits.some(
          (split) => accountRows.get(split.accountGuid)?.type === "BANK",
        );
        const printCheckLink =
          !tx.voided && touchesBank
            ? `<p><a href="/app/journal/${escapeHtml(tx.guid)}/print-check">Print check</a></p>`
            : "";
        const provenance = provenanceByTx.get(tx.guid);
        const sourceLine = provenance
          ? `<p class="muted">Source: ${escapeHtml(provenance.source_label)} · Entered ${escapeHtml(provenance.entered_at.replace("T", " ").slice(0, 16))} by ${escapeHtml(provenance.entered_by_label)}</p>`
          : `<p class="muted">Source: not recorded at entry time (entered ${escapeHtml(tx.dateEntered.slice(0, 10))}) · open details for any linked audit history.</p>`;
        const receiptLink = tx.docLink?.startsWith("receipts/")
          ? ` · <a href="/app/receipts/${escapeHtml(tx.guid)}">View receipt</a>`
          : "";
        const statementImport = provenance?.statement_import_id
          ? statementImports.get(provenance.statement_import_id)
          : null;
        const statementLink = statementImport?.file_path
          ? ` · <a href="/app/statements/${escapeHtml(statementImport.id)}/file">Attached statement${statementImport.original_filename ? ` (${escapeHtml(statementImport.original_filename)})` : ""}</a>`
          : statementImport?.source === "simplefin"
            ? ` · <a href="/app/settings/bank-accounts">Bank link</a>`
            : "";
        const sourceLink =
          provenance?.source_ref && provenance.source_kind === "invoice"
            ? ` · <a href="/app/invoices/${escapeHtml(provenance.source_ref)}">View invoice</a>`
            : provenance?.source_ref && provenance.source_kind === "bill"
              ? ` · <a href="/app/bills/${escapeHtml(provenance.source_ref)}">View bill</a>`
              : provenance?.source_kind === "scheduled"
                ? ` · <a href="/app/scheduled">Scheduled transactions</a>`
                : "";
        return `<div class="card" style="margin-bottom:1rem"><h2 style="margin:0"><a href="/app/journal/${escapeHtml(tx.guid)}">${escapeHtml(tx.description)}</a>${tx.voided ? ` <span class="chip">VOID</span>` : ""}</h2><p class="muted">${escapeHtml(tx.datePosted.slice(0, 10))}</p>${sourceLine}<ul class="journal">${rows}</ul>${printCheckLink}<p><a href="/app/journal/${escapeHtml(tx.guid)}">View source, attachments &amp; audit history</a>${receiptLink}${statementLink}${sourceLink}</p>${voidControls}</div>`;
      })
      .join("");
    const reviewBanner = due.review.length
      ? `<div class="card" style="margin-bottom:1rem">
<h2 style="margin-top:0">Scheduled transactions due${due.autoPosted ? ` (${due.autoPosted} posted automatically)` : ""}</h2>
${due.review
  .map(
    (
      instance,
    ) => `<p class="muted">${escapeHtml(instance.name)} -- ${escapeHtml(instance.date)}${instance.action === "reminder" ? " (upcoming)" : ""}${instance.action === "autoPostNotify" ? " (posted automatically)" : ""}</p>
${
  instance.action === "needsApproval"
    ? `<div class="actions">
<form method="post" action="/app/scheduled/${escapeHtml(instance.scheduledTransactionGuid)}/approve">
<input type="hidden" name="date" value="${escapeHtml(instance.date)}">
<button type="submit" class="secondary">Approve</button>
</form>
<form method="post" action="/app/scheduled/${escapeHtml(instance.scheduledTransactionGuid)}/skip">
<input type="hidden" name="date" value="${escapeHtml(instance.date)}">
<button type="submit" class="secondary">Skip</button>
</form>
<form method="post" action="/app/scheduled/${escapeHtml(instance.scheduledTransactionGuid)}/postpone">
<input type="hidden" name="date" value="${escapeHtml(instance.date)}">
<button type="submit" class="secondary">Postpone</button>
</form>
</div>`
    : ""
}`,
  )
  .join("")}
</div>`
      : due.autoPosted
        ? `<p class="muted">${due.autoPosted} scheduled transaction${due.autoPosted === 1 ? "" : "s"} posted automatically.</p>`
        : "";
    // The banner a report's drill-down link lands on: which account (if
    // any) and which date range this view is restricted to, with a link
    // back to the unfiltered journal (any text search in `q` survives the
    // clear; the account/date filter does not).
    const accountFilterName = accountFilter
      ? (accounts.get(accountFilter) ?? "(unknown account)")
      : "";
    // The Accounts tree now links straight here instead of to the edit
    // page (real GnuCash desktop behaviour: clicking an account opens its
    // register). Editing stays reachable -- just one explicit click away,
    // only while this register is filtered down to that one real account
    // (never for an unknown/stale guid, and never once a date range is
    // layered on top without an account, which has nothing to edit).
    const editAccountButton =
      accountFilter && accounts.has(accountFilter)
        ? `<div class="actions"><a class="button secondary" href="/app/accounts/${escapeHtml(accountFilter)}/edit">Edit account</a></div>`
        : "";
    const filterBanner =
      accountFilter || fromFilter || toFilter
        ? `<p class="muted">Showing ${accountFilter ? `only <strong>${escapeHtml(accountFilterName)}</strong>` : "all accounts"}${
            fromFilter || toFilter
              ? `, ${escapeHtml(fromFilter || "the start")} to ${escapeHtml(toFilter || "now")}`
              : ""
          }. <a href="/app/journal${query ? `?q=${encodeURIComponent(query)}` : ""}">Clear filter</a></p>
${editAccountButton}`
        : "";
    return c.html(
      this.appPage(
        c,
        "General Journal",
        `<h1>General Journal</h1>
<p class="muted">Every transaction in this book, like Tools → General Journal.</p>
<p><a href="/app/journal/new" class="cta">New transaction</a> · <a href="/app/scheduled">Scheduled transactions</a></p>
${reviewBanner}
${filterBanner}
<form method="get" action="/app/journal" class="card filter-bar" style="margin-bottom:1rem">
<div class="filter-fields">
<div class="filter-field wide"><label for="journal-search">Find transactions</label>
<input id="journal-search" name="q" type="text" placeholder="Description, memo or account" value="${escapeHtml(query)}"></div>
<div class="actions">
<button type="submit" class="secondary">Search</button>
${query ? `<a class="button secondary" href="/app/journal">Clear</a>` : ""}
</div>
</div>
</form>
${query ? `<p class="muted">${searchResult.totalMatched} match${searchResult.totalMatched === 1 ? "" : "es"} for "${escapeHtml(query)}".</p>` : ""}
${items || `<p class="muted">${query ? "No matching transactions." : "No transactions yet."}</p>`}${searchResult.totalMatched > 200 ? `<p class="muted">Showing the most recent 200 of ${searchResult.totalMatched} transactions.</p>` : ""}`,
      ),
      200,
    );
  }

  // Two legs are required (a simple payment); up to four more are optional,
  // so a transaction with tax or fee splits (e.g. expense + input tax +
  // payable) can be entered directly instead of needing a bulk import.
  private static readonly SPLIT_ROWS = 6;

  private async newTransactionPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const visible = await this.visibleAccountRows(c.get("bookId"));
    const splitAccountPaths = accountRowPaths(visible);
    const options = visible
      .filter((row) => !row.placeholder && !row.hidden)
      .map(
        (row) =>
          `<option value="${escapeHtml(row.guid)}">${escapeHtml(splitAccountPaths.get(row.guid) ?? row.name)}</option>`,
      )
      .join("");
    const rows = Array.from(
      { length: Book.SPLIT_ROWS },
      (_, index) => `<div class="split-row">
<div class="split-account"><label for="split-account-${index}">${
        index < 2 ? "Account" : "Account (optional)"
      }</label>
<select id="split-account-${index}" name="split-account-${index}"${index < 2 ? " required" : ""}>
<option value=""></option>
${options}
</select></div>
<div class="split-amount"><label for="split-amount-${index}">Amount${index >= 2 ? " (optional)" : ""}</label>
<input id="split-amount-${index}" name="split-amount-${index}" inputmode="decimal"${index < 2 ? " required" : ""} placeholder="12.34 or -12.34"></div>
<div class="split-amount"><label for="split-quantity-${index}">Quantity (shares/FX, optional)</label>
<input id="split-quantity-${index}" name="split-quantity-${index}" inputmode="decimal" placeholder="defaults to amount"></div>
</div>`,
    ).join("\n");
    return c.html(
      this.appPage(
        c,
        "New transaction",
        `<h1>New transaction</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">Each split takes a signed amount; the splits used must sum to zero. Leave an optional split blank to skip it.</p>
<form method="post" action="/app/journal" class="entry-form">
<div class="entry-head">
<div><label for="date">Date</label>
<input id="date" name="date" type="date" required value="${nowIso().slice(0, 10)}"></div>
<div><label for="description">Description</label>
<input id="description" name="description" type="text" required maxlength="200"></div>
</div>
<div class="split-rows">
${rows}
</div>
<button type="submit">Post transaction</button>
</form>
<p><a href="/app/journal">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async transactionDetailPage(c: BookContext, guid: string): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const tx = document?.transaction(guid);
    if (!document || !tx) return c.text("Transaction not found", 404);
    const accountRows = new Map(
      document.accounts().map((account) => [account.guid, account]),
    );
    const splitsHtml = tx.splits
      .map((split) => {
        const account = accountRows.get(split.accountGuid);
        return `<li><span>${escapeHtml(account?.name ?? "?")}</span><span class="amount">${formatMoney(split.value, 100n)}</span></li>`;
      })
      .join("");

    const provenance = this.transactionProvenance(tx.guid, bookId);
    const auditRows = this.auditLogEntries({
      bookId,
      refGuid: tx.guid,
      limit: 100,
    });
    let sourceKind = provenance?.source_kind ?? "";
    let sourceLabel = provenance?.source_label ?? "";
    const sourceRef = provenance?.source_ref ?? null;
    const statementImportId = provenance?.statement_import_id ?? null;
    let enteredAt = provenance?.entered_at ?? "";
    let enteredByKind = provenance?.entered_by_kind ?? "";
    let enteredByLabel = provenance?.entered_by_label ?? "";
    if (!provenance) {
      const creationActions = new Set([
        "create_transaction",
        "create_receipt",
        "auto_post_scheduled_transaction",
        "approve_scheduled_instance",
        "import_transaction",
      ]);
      const creation = [...auditRows]
        .reverse()
        .find((row) => creationActions.has(row.action));
      if (creation) {
        sourceKind =
          creation.action === "create_receipt"
            ? "receipt"
            : creation.action === "create_transaction"
              ? "manual"
              : creation.action === "import_transaction"
                ? "statement_import"
                : "scheduled";
        sourceLabel =
          creation.action === "create_transaction"
            ? creation.actor_kind === "mcp"
              ? "MCP connector (create_transaction)"
              : "General Journal (web form)"
            : creation.action === "create_receipt"
              ? "Receipt expense"
              : creation.action === "import_transaction"
                ? "Statement import"
                : "Scheduled transaction";
        enteredAt = creation.created_at;
        enteredByKind = creation.actor_kind;
        enteredByLabel = creation.actor_label;
      } else if (tx.statementGuid) {
        sourceKind = "statement";
        sourceLabel = `Saldima statement ${tx.statementGuid}`;
        enteredAt = tx.dateEntered;
        enteredByKind = "unknown";
        enteredByLabel = "Not recorded";
      } else {
        sourceKind = "legacy";
        sourceLabel =
          "No entry source was recorded for this transaction (it predates source tracking or came from an older imported book).";
        enteredAt = tx.dateEntered;
        enteredByKind = "unknown";
        enteredByLabel = "Not recorded";
      }
    }
    const statementImport = statementImportId
      ? this.statementImportById(statementImportId, bookId)
      : null;
    const statementAccount = statementImport
      ? accountRows.get(statementImport.target_account_guid)
      : null;
    const attachments: string[] = [];
    if (statementImport) {
      const sourceLabelText =
        statementImport.source === "simplefin"
          ? "SimpleFIN bank sync"
          : `${statementImport.source.toUpperCase()} statement import`;
      const accountText = statementAccount?.name
        ? ` for "${statementAccount.name}"`
        : "";
      if (statementImport.file_path) {
        const filename = statementImport.original_filename ?? "statement file";
        attachments.push(
          `<li>${escapeHtml(sourceLabelText)}${escapeHtml(accountText)} · <a href="/app/statements/${escapeHtml(statementImport.id)}/file">View attached statement (${escapeHtml(filename)})</a></li>`,
        );
      } else if (statementImport.source === "simplefin") {
        attachments.push(
          `<li>${escapeHtml(sourceLabelText)}${escapeHtml(accountText)} · <a href="/app/settings/bank-accounts">Linked bank accounts</a> (no statement file for bank-link syncs)</li>`,
        );
      } else {
        attachments.push(
          `<li>${escapeHtml(sourceLabelText)}${escapeHtml(accountText)}</li>`,
        );
      }
    }
    if (tx.docLink) {
      if (tx.docLink.startsWith("receipts/")) {
        attachments.push(
          `<li>Receipt attached · <a href="/app/receipts/${escapeHtml(tx.guid)}">View receipt &amp; image</a></li>`,
        );
      } else {
        attachments.push(
          `<li>Attached document: <code>${escapeHtml(tx.docLink)}</code></li>`,
        );
      }
    }
    if (tx.statementGuid) {
      attachments.push(
        `<li>Saldima statement id: <code>${escapeHtml(tx.statementGuid)}</code></li>`,
      );
    }
    const invoice = document
      .invoices()
      .find((candidate) => candidate.postedTransactionGuid === tx.guid);
    if (invoice) {
      attachments.push(
        `<li>Posted from invoice <a href="/app/invoices/${escapeHtml(invoice.guid)}">${escapeHtml(invoice.invoiceNumber)}</a></li>`,
      );
    }
    const bill = document
      .bills()
      .find((candidate) => candidate.postedTransactionGuid === tx.guid);
    if (bill) {
      attachments.push(
        `<li>Posted from bill <a href="/app/bills/${escapeHtml(bill.guid)}">${escapeHtml(bill.billNumber)}</a></li>`,
      );
    }
    if (sourceKind === "scheduled" && sourceRef) {
      attachments.push(`<li><a href="/app/scheduled">Scheduled transactions</a></li>`);
    }
    const auditRowsHtml = auditRows
      .map(
        (row) =>
          `<tr><td>${escapeHtml(row.created_at.replace("T", " ").slice(0, 19))}</td><td>${escapeHtml(row.actor_label)} <span class="chip">${escapeHtml(row.actor_kind)}</span></td><td>${escapeHtml(row.action)}</td><td>${escapeHtml(row.description)}</td></tr>`,
      )
      .join("");
    const fallbackAuditRow =
      auditRows.length === 0 && provenance
        ? `<tr><td>${escapeHtml(enteredAt.replace("T", " ").slice(0, 19))}</td><td>${escapeHtml(enteredByLabel)} <span class="chip">${escapeHtml(enteredByKind)}</span></td><td>entered</td><td>${escapeHtml(sourceLabel)}</td></tr>`
        : "";
    const actorDisplay =
      enteredByKind === "user"
        ? `${escapeHtml(enteredByLabel)} <span class="chip">web user</span>`
        : enteredByKind === "mcp"
          ? `${escapeHtml(enteredByLabel)} <span class="chip">MCP client</span>`
          : escapeHtml(enteredByLabel);
    return c.html(
      this.appPage(
        c,
        "Transaction source",
        `<h1>${escapeHtml(tx.description)}${tx.voided ? ` <span class="chip">VOID</span>` : ""}</h1>
<p class="muted">${escapeHtml(tx.datePosted.slice(0, 10))} · <a href="/app/journal">Back to General Journal</a></p>
<div class="actions">
${tx.voided ? "" : `<a class="button secondary" href="/app/journal/${escapeHtml(guid)}/edit">Edit transaction</a>`}
<a class="button secondary" href="/app/journal/${escapeHtml(guid)}/delete/confirm">Delete transaction</a>
</div>
<div class="card" style="margin-bottom:1rem"><h2 style="margin-top:0">Splits</h2><ul class="journal">${splitsHtml}</ul></div>
<div class="card" style="margin-bottom:1rem"><h2 style="margin-top:0">Source &amp; entry</h2>
<dl>
<dt>Entered from</dt><dd>${escapeHtml(sourceLabel)}</dd>
<dt>Entered at</dt><dd>${escapeHtml(enteredAt.replace("T", " ").slice(0, 19))}</dd>
<dt>Entered by</dt><dd>${actorDisplay}</dd>
</dl>
${attachments.length > 0 ? `<h3>Attachments &amp; related records</h3><ul>${attachments.join("")}</ul>` : ""}
</div>
<div class="card"><h2 style="margin-top:0">Audit history</h2>
<table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Description</th></tr></thead><tbody>${fallbackAuditRow}${auditRowsHtml || (fallbackAuditRow ? "" : `<tr><td colspan="4"><span class="muted">No audit history rows are linked to this transaction.</span></td></tr>`)}</tbody></table>
</div>
${
  tx.voided
    ? ""
    : `<div class="card"><h2 style="margin-top:0">Reverse transaction</h2>
<p class="muted">Posts a new transaction with every split negated and links this one as reversed-by; neither transaction is deleted or voided.</p>
<form method="post" action="/app/journal/${escapeHtml(tx.guid)}/reverse" class="form-card">
<label for="detail-reverse-date">Reversal date (optional)</label>
<input id="detail-reverse-date" name="date" type="date">
<label for="detail-reverse-description">Reversal description (optional)</label>
<input id="detail-reverse-description" name="description" type="text" maxlength="200">
<button type="submit" class="secondary">Post reversing entry</button>
</form></div>`
}`,
      ),
      200,
    );
  }

  private async editTransactionPage(
    c: BookContext,
    guid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const tx = document?.transaction(guid);
    if (!document || !tx) return c.text("Transaction not found", 404);
    if (tx.voided) {
      return c.html(
        this.appPage(
          c,
          "Edit transaction",
          `<h1>Edit transaction</h1>
<p class="error">Voided transactions cannot be edited. Unvoid it first.</p>
<p><a href="/app/journal/${escapeHtml(guid)}">Back to transaction</a></p>`,
        ),
        400,
      );
    }
    const visible = await this.visibleAccountRows(bookId);
    const splitAccountPaths = accountRowPaths(visible);
    const selectable = visible.filter((row) => !row.placeholder && !row.hidden);
    const known = new Set(selectable.map((row) => row.guid));
    for (const split of tx.splits) {
      if (!known.has(split.accountGuid)) {
        const row = visible.find((candidate) => candidate.guid === split.accountGuid);
        if (row) selectable.push(row);
        known.add(split.accountGuid);
      }
    }
    const accountOptions = (selected: string): string =>
      selectable
        .map(
          (row) =>
            `<option value="${escapeHtml(row.guid)}"${row.guid === selected ? " selected" : ""}>${escapeHtml(splitAccountPaths.get(row.guid) ?? row.name)}</option>`,
        )
        .join("");
    const rowCount = Math.max(Book.SPLIT_ROWS, tx.splits.length);
    const rows = Array.from({ length: rowCount }, (_, index) => {
      const split = tx.splits[index];
      const amount = split ? formatDecimal(split.value, 2) : "";
      const quantity =
        split && !equalsMoney(split.quantity, split.value)
          ? formatDecimal(split.quantity, 6)
          : "";
      return `<div class="split-row">
<input type="hidden" name="split-id-${index}" value="${escapeHtml(split?.guid ?? "")}">
<div class="split-account"><label for="split-account-${index}">Account${index >= 2 ? " (optional)" : ""}</label>
<select id="split-account-${index}" name="split-account-${index}"${!split && index < 2 ? " required" : ""}>
<option value=""></option>${accountOptions(split?.accountGuid ?? "")}
</select></div>
<div class="split-amount"><label for="split-amount-${index}">Amount${index >= 2 ? " (optional)" : ""}</label>
<input id="split-amount-${index}" name="split-amount-${index}" inputmode="decimal"${!split && index < 2 ? " required" : ""} placeholder="12.34 or -12.34" value="${escapeHtml(amount)}"></div>
<div class="split-amount"><label for="split-quantity-${index}">Quantity (shares/FX, optional)</label>
<input id="split-quantity-${index}" name="split-quantity-${index}" inputmode="decimal" placeholder="defaults to amount" value="${escapeHtml(quantity)}"></div>
</div>`;
    }).join("\n");
    return c.html(
      this.appPage(
        c,
        "Edit transaction",
        `<h1>Edit transaction</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">Change the date, description, check number or splits. Clearing a split removes it; splits must still sum to zero. The transaction keeps its guid and audit history.</p>
<form method="post" action="/app/journal/${escapeHtml(guid)}" class="entry-form">
<div class="entry-head">
<div><label for="date">Date</label>
<input id="date" name="date" type="date" required value="${escapeHtml(tx.datePosted.slice(0, 10))}"></div>
<div><label for="description">Description</label>
<input id="description" name="description" type="text" required maxlength="200" value="${escapeHtml(tx.description)}"></div>
</div>
<label for="num">Check or reference number (optional)</label>
<input id="num" name="num" type="text" maxlength="40" value="${escapeHtml(tx.num)}">
<div class="split-rows">${rows}</div>
<button type="submit">Save transaction</button>
</form>
<p><a href="/app/journal/${escapeHtml(guid)}">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateTransactionRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const tx = document?.transaction(guid);
    if (!document || !tx) return c.text("Transaction not found", 404);
    if (tx.voided)
      return c.text("Voided transactions cannot be edited; unvoid it first.", 400);
    const body = await c.req.parseBody();
    const date = formValue(body, "date");
    const description = formValue(body, "description");
    const num = formValue(body, "num");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return this.editTransactionPage(c, guid, "Enter a valid date.");
    }
    if (!description || description.length > 200) {
      return this.editTransactionPage(c, guid, "Enter a description.");
    }
    const visibleRows = await this.visibleAccountRows(bookId);
    const accounts = new Set(visibleRows.map((row) => row.guid));
    const existingByGuid = new Map(tx.splits.map((split) => [split.guid, split]));
    const rowCount = Math.max(
      Book.SPLIT_ROWS,
      Object.keys(body).filter((key) => key.startsWith("split-account-")).length,
    );
    const splits: Array<{
      splitGuid: string;
      accountGuid: string;
      value: Money;
      quantity?: Money;
      memo?: string;
      action?: string;
      reconcileState?: string;
      reconcileDate?: string | null;
      lotGuid?: string | null;
    }> = [];
    const usedIds = new Set<string>();
    for (let index = 0; index < rowCount; index += 1) {
      const account = formValue(body, `split-account-${index}`);
      const amountText = formValue(body, `split-amount-${index}`);
      const quantityText = formValue(body, `split-quantity-${index}`);
      const splitId = formValue(body, `split-id-${index}`);
      if (!account && !amountText && !splitId) continue;
      if (!account && amountText) {
        return this.editTransactionPage(
          c,
          guid,
          "Choose a valid account for every split used.",
        );
      }
      if (!amountText) {
        // A blank amount on an existing row removes that split, matching the
        // "clear a row to remove it" affordance on the edit form.
        if (splitId) continue;
        return this.editTransactionPage(
          c,
          guid,
          "Enter an amount for every split used.",
        );
      }
      if (!accounts.has(account)) {
        return this.editTransactionPage(
          c,
          guid,
          "Choose a valid account for every split used.",
        );
      }
      let value: Money;
      try {
        value = parseMoneyHalfUp(amountText, 100n);
      } catch {
        return this.editTransactionPage(c, guid, "Enter amounts like 12.34 or -12.34.");
      }
      if (equalsMoney(value, money(0n))) {
        return this.editTransactionPage(c, guid, "A split's amount must not be zero.");
      }
      let quantity: Money | undefined;
      if (quantityText) {
        try {
          quantity = parseDecimal(quantityText);
        } catch {
          return this.editTransactionPage(c, guid, "Enter a valid decimal quantity.");
        }
      }
      let old = splitId ? existingByGuid.get(splitId) : undefined;
      if (splitId && !old) {
        return this.editTransactionPage(
          c,
          guid,
          "That split no longer belongs to this transaction.",
        );
      }
      if (splitId && usedIds.has(splitId)) {
        return this.editTransactionPage(
          c,
          guid,
          "Duplicate split id in the edit form.",
        );
      }
      if (!splitId) {
        // Keep identity by position for rows the form did not carry a hidden
        // split id for (e.g. a row added by a client); fall back to newGuid.
        const positional = tx.splits[index];
        if (positional && !usedIds.has(positional.guid)) old = positional;
      }
      const finalId = old?.guid ?? newGuid();
      if (usedIds.has(finalId)) {
        return this.editTransactionPage(
          c,
          guid,
          "Duplicate split id in the edit form.",
        );
      }
      usedIds.add(finalId);
      splits.push({
        splitGuid: finalId,
        accountGuid: account,
        value,
        ...(quantity !== undefined ? { quantity } : {}),
        ...(old
          ? {
              memo: old.memo,
              action: old.action,
              reconcileState: old.reconcileState,
              reconcileDate: old.reconcileDate,
              lotGuid: old.lotGuid,
            }
          : {}),
      });
    }
    if (splits.length < 2) {
      return this.editTransactionPage(c, guid, "Use at least two splits.");
    }
    const total = splits.reduce((sum, split) => addMoney(sum, split.value), money(0n));
    if (!equalsMoney(total, money(0n))) {
      return this.editTransactionPage(c, guid, "The splits must sum to zero.");
    }
    const sameDate = tx.datePosted.slice(0, 10) === date;
    try {
      document.updateTransaction(guid, {
        description,
        num,
        datePosted: sameDate ? tx.datePosted : gncTimestamp(date),
        dateEntered: sameDate ? tx.dateEntered : gncTimestamp(date),
        splits: splits.map((split) => ({
          splitGuid: split.splitGuid as ReturnType<typeof newGuid>,
          accountGuid: split.accountGuid,
          value: split.value,
          ...(split.quantity !== undefined ? { quantity: split.quantity } : {}),
          ...(split.memo !== undefined ? { memo: split.memo } : {}),
          ...(split.action !== undefined ? { action: split.action } : {}),
          ...(split.reconcileState !== undefined
            ? { reconcileState: split.reconcileState }
            : {}),
          ...(split.reconcileDate !== undefined
            ? { reconcileDate: split.reconcileDate }
            : {}),
          ...(split.lotGuid !== undefined ? { lotGuid: split.lotGuid } : {}),
        })),
      });
    } catch (error) {
      return this.editTransactionPage(
        c,
        guid,
        error instanceof Error ? error.message : "Could not update that transaction.",
      );
    }
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_transaction",
      `Updated transaction "${description}"${sameDate ? "" : ` on ${date}`}`,
      guid,
    );
    return c.redirect(`/app/journal/${guid}`);
  }

  private async deleteTransactionConfirmPage(
    c: BookContext,
    guid: string,
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const tx = document?.transaction(guid);
    if (!document || !tx) return c.text("Transaction not found", 404);
    const total = tx.splits.reduce(
      (sum, split) => addMoney(sum, split.value),
      money(0n),
    );
    return c.html(
      this.appPage(
        c,
        "Delete transaction",
        `<h1>Delete transaction</h1>
<div class="card">
<p><strong>${escapeHtml(tx.datePosted.slice(0, 10))} · ${escapeHtml(tx.description)}</strong>${tx.voided ? ` <span class="chip">VOID</span>` : ""}</p>
<p class="muted">${tx.splits.length} split${tx.splits.length === 1 ? "" : "s"} · net ${escapeHtml(formatMoney(total, 100n))}</p>
</div>
<p class="error">This permanently removes the transaction and its splits from the current book. Earlier encrypted versions under Settings → Backups remain available for restore. For audit-friendly removal, Cancel and use Void or Reverse instead.</p>
<form method="post" action="/app/journal/${escapeHtml(guid)}/delete" class="card form-card">
<button type="submit" class="danger">Delete transaction permanently</button>
</form>
<p><a href="/app/journal/${escapeHtml(guid)}">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async deleteTransactionRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const tx = document?.transaction(guid);
    if (!document || !tx) return c.text("Transaction not found", 404);
    const description = tx.description;
    document.deleteTransaction(guid);
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "delete_transaction",
      `Deleted transaction "${description}"`,
      guid,
    );
    return c.redirect("/app/journal");
  }

  private async createTransaction(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const date = formValue(body, "date");
    const description = formValue(body, "description");
    const bookId = c.get("bookId");
    const visibleRows = await this.visibleAccountRows(bookId);
    const accounts = new Set(visibleRows.map((row) => row.guid));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return this.newTransactionPage(c, "Enter a valid date.");
    }
    if (!description || description.length > 200) {
      return this.newTransactionPage(c, "Enter a description.");
    }

    const splits: Array<{ account: string; value: Money; quantity?: Money }> = [];
    for (let index = 0; index < Book.SPLIT_ROWS; index += 1) {
      const account = formValue(body, `split-account-${index}`);
      const amountText = formValue(body, `split-amount-${index}`);
      const quantityText = formValue(body, `split-quantity-${index}`);
      if (!account && !amountText) continue;
      if (!accounts.has(account)) {
        return this.newTransactionPage(
          c,
          "Choose a valid account for every split used.",
        );
      }
      let value: Money;
      try {
        value = parseMoneyHalfUp(amountText, 100n);
      } catch {
        return this.newTransactionPage(c, "Enter amounts like 12.34 or -12.34.");
      }
      if (equalsMoney(value, money(0n))) {
        return this.newTransactionPage(c, "A split's amount must not be zero.");
      }
      let quantity: Money | undefined;
      if (quantityText) {
        try {
          quantity = parseDecimal(quantityText);
        } catch {
          return this.newTransactionPage(c, "Enter a valid decimal quantity.");
        }
      }
      splits.push({ account, value, ...(quantity !== undefined ? { quantity } : {}) });
    }
    if (splits.length < 2) {
      return this.newTransactionPage(c, "Use at least two splits.");
    }
    const total = splits.reduce((sum, split) => addMoney(sum, split.value), money(0n));
    if (!equalsMoney(total, money(0n))) {
      return this.newTransactionPage(c, "The splits must sum to zero.");
    }

    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const currency = this.bookById(bookId)?.currency ?? "USD";
    const posted = document.postTransaction(
      {
        currency: { space: "CURRENCY", id: currency },
        datePosted: gncTimestamp(date),
        dateEntered: gncTimestamp(date),
        description,
        splits: splits.map((split) => ({
          accountGuid: split.account,
          value: split.value,
          ...(split.quantity !== undefined ? { quantity: split.quantity } : {}),
        })),
      },
      {
        transaction: newGuid(),
        splits: splits.map(() => newGuid()),
      },
    );
    await this.store.save(bookId, document, nowIso());
    const actor = this.actorForSession(session);
    const enteredAt = nowIso();
    this.recordTransactionProvenance(bookId, posted.guid, actor, {
      kind: "manual",
      label: "General Journal (web form)",
      enteredAt,
    });
    this.logAudit(
      bookId,
      actor,
      "create_transaction",
      `Created transaction "${description}" on ${date}`,
      posted.guid,
    );
    return c.redirect("/app/journal");
  }

  private static readonly PERIOD_TYPE_LABELS: Record<PeriodType, string> = {
    once: "once",
    day: "day",
    week: "week",
    month: "month",
    end_of_month: "month, on the last day",
    nth_weekday: "month, same weekday",
    last_weekday: "month, last weekday",
    year: "year",
  };

  private describeRecurrence(entity: { recurrence: Recurrence }): string {
    const { multiplier, periodType } = entity.recurrence;
    const label = Book.PERIOD_TYPE_LABELS[periodType];
    if (periodType === "once") return "Once";
    return multiplier > 1 ? `Every ${multiplier} ${label}s` : `Every ${label}`;
  }

  private nextDueDate(sx: XmlScheduledTransaction): string | null {
    return nextInstance(sx.recurrence, sx.lastOccurred ?? "0001-01-01");
  }

  private async scheduledTransactionsPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const schedules = (document?.scheduledTransactions() ?? []).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    const rows = schedules
      .map((sx) => {
        const next = this.nextDueDate(sx);
        return `<div class="card" style="margin-bottom:1rem">
<h2 style="margin:0">${escapeHtml(sx.name)}${sx.enabled ? "" : ` <span class="chip">Disabled</span>`}</h2>
<p class="muted">${escapeHtml(this.describeRecurrence(sx))} · next due ${next ? escapeHtml(next) : "never again"}</p>
<p><a href="/app/scheduled/${escapeHtml(sx.guid)}/edit">Edit</a></p>
</div>`;
      })
      .join("");
    return c.html(
      this.appPage(
        c,
        "Scheduled transactions",
        `<h1>Scheduled transactions</h1>
<p class="muted">Recurring bills, invoices and transfers, like Actions → Scheduled Transactions. Due instances are checked whenever you open the <a href="/app/journal">journal</a>.</p>
<p><a href="/app/scheduled/new" class="cta">New scheduled transaction</a></p>
${rows || `<p class="muted">No scheduled transactions yet.</p>`}`,
      ),
      200,
    );
  }

  private async newScheduledTransactionPage(
    c: BookContext,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const visible = await this.visibleAccountRows(bookId);
    const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
    const splitAccountPaths = accountRowPaths(visible);
    const options = visible
      .filter((row) => !row.placeholder && !row.hidden)
      .map(
        (row) =>
          `<option value="${escapeHtml(row.guid)}">${escapeHtml(splitAccountPaths.get(row.guid) ?? row.name)}</option>`,
      )
      .join("");
    const rows = Array.from(
      { length: Book.SPLIT_ROWS },
      (_, index) => `<div class="split-row">
<div class="split-account"><label for="split-account-${index}">${
        index < 2 ? "Account" : "Account (optional)"
      }</label>
<select id="split-account-${index}" name="split-account-${index}"${index < 2 ? " required" : ""}>
<option value=""></option>
${options}
</select></div>
<div class="split-amount"><label for="split-amount-${index}">Amount${index >= 2 ? " (optional)" : ""}</label>
<input id="split-amount-${index}" name="split-amount-${index}" inputmode="decimal"${index < 2 ? " required" : ""} placeholder="12.34 or -12.34"></div>
<div class="split-amount"><label for="split-formula-${index}">Formula (optional)</label>
<input id="split-formula-${index}" name="split-formula-${index}" placeholder="arithmetic, e.g. 100/3"></div>
<div class="split-amount"><label for="split-memo-${index}">Memo (optional)</label>
<input id="split-memo-${index}" name="split-memo-${index}"></div>
<div class="split-amount"><label for="split-action-${index}">Action (optional)</label>
<input id="split-action-${index}" name="split-action-${index}"></div>
</div>`,
    ).join("\n");
    const periodOptions = Object.entries(Book.PERIOD_TYPE_LABELS)
      .filter(([type]) => type !== "once")
      .map(
        ([type, label]) =>
          `<option value="${type}">Every N ${escapeHtml(label)}(s)</option>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "New scheduled transaction",
        `<h1>New scheduled transaction</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/scheduled" class="entry-form schedule-form">
<fieldset class="form-section"><legend>Transaction</legend>
<div class="form-row">
<div class="form-field"><label for="name">Name</label>
<input id="name" name="name" type="text" required maxlength="200"></div>
<div class="form-field"><label for="description">Description (used on every posted transaction)</label>
<input id="description" name="description" type="text" required maxlength="200"></div>
</div>
<div class="form-row">
<div class="form-field"><label for="currency">Currency (ISO 4217)</label>
<input id="currency" name="currency" type="text" required maxlength="40" value="${escapeHtml(defaultCurrency)}"></div>
</div>
</fieldset>
<fieldset class="form-section"><legend>Schedule</legend>
<div class="form-row">
<div class="form-field"><label for="start">First due date</label>
<input id="start" name="start" type="date" required value="${nowIso().slice(0, 10)}"></div>
<div class="form-field"><label for="period_type">Recurs</label>
<select id="period_type" name="period_type">
<option value="once">Once, on the first due date only</option>
${periodOptions}
</select></div>
</div>
<div class="form-row">
<div class="form-field"><label for="multiplier">Every N (e.g. 2 for "every 2 weeks")</label>
<input id="multiplier" name="multiplier" type="number" min="1" value="1"></div>
<div class="form-field"><label for="weekend_adjust">If it falls on a weekend</label>
<select id="weekend_adjust" name="weekend_adjust">
<option value="none">Leave it</option>
<option value="back">Move it earlier, to Friday</option>
<option value="forward">Move it later, to Monday</option>
</select></div>
</div>
<div class="form-row cols-3">
<div class="form-field"><label for="end_type">Ends</label>
<select id="end_type" name="end_type">
<option value="none">Never</option>
<option value="occurrences">After a number of times</option>
<option value="date">On a date</option>
</select></div>
<div class="form-field"><label for="end_occurrences">Number of times (if "After a number of times")</label>
<input id="end_occurrences" name="end_occurrences" type="number" min="1"></div>
<div class="form-field"><label for="end_date">End date (if "On a date")</label>
<input id="end_date" name="end_date" type="date"></div>
</div>
</fieldset>
<fieldset class="form-section"><legend>Posting</legend>
<label><input type="checkbox" name="auto_create" value="y"> Post automatically when due</label>
<label><input type="checkbox" name="auto_create_notify" value="y"> Still show it for review when posted automatically</label>
<div class="form-row">
<div class="form-field"><label for="advance_create_days">Create this many days before it's due</label>
<input id="advance_create_days" name="advance_create_days" type="number" min="0" value="0"></div>
<div class="form-field"><label for="advance_remind_days">Show as an upcoming reminder this many days before that</label>
<input id="advance_remind_days" name="advance_remind_days" type="number" min="0" value="0"></div>
</div>
</fieldset>
<fieldset class="form-section"><legend>Splits</legend>
<p class="muted">Each split takes a signed amount; the splits used must sum to zero.</p>
<div class="split-rows">
${rows}
</div>
</fieldset>
<button type="submit">Create scheduled transaction</button>
</form>
<p><a href="/app/scheduled">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async createScheduledTransactionRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    const description = formValue(body, "description");
    const start = formValue(body, "start");
    const bookId = c.get("bookId");
    const visibleRows = await this.visibleAccountRows(bookId);
    const accounts = new Set(visibleRows.map((row) => row.guid));
    const currency =
      formValue(body, "currency") || this.bookById(bookId)?.currency || "USD";

    if (!name || name.length > 200) {
      return this.newScheduledTransactionPage(c, "Enter a name.");
    }
    if (!description || description.length > 200) {
      return this.newScheduledTransactionPage(c, "Enter a description.");
    }
    if (!currency || currency.length > 40) {
      return this.newScheduledTransactionPage(c, "Enter a valid currency.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
      return this.newScheduledTransactionPage(c, "Enter a valid first due date.");
    }

    const periodType = formValue(body, "period_type") as PeriodType;
    const periodTypes = Object.keys(Book.PERIOD_TYPE_LABELS);
    if (!periodTypes.includes(periodType)) {
      return this.newScheduledTransactionPage(c, "Choose how it recurs.");
    }
    const multiplier = Number(formValue(body, "multiplier") || "1");
    if (!Number.isInteger(multiplier) || multiplier < 1) {
      return this.newScheduledTransactionPage(c, "Enter a whole number of 1 or more.");
    }
    const weekendAdjust = formValue(body, "weekend_adjust") as WeekendAdjust;
    if (!["none", "back", "forward"].includes(weekendAdjust)) {
      return this.newScheduledTransactionPage(c, "Choose a valid weekend adjustment.");
    }

    const endType = formValue(body, "end_type");
    let end: { occurrences: number } | { date: string } | undefined;
    if (endType === "occurrences") {
      const occurrences = Number(formValue(body, "end_occurrences"));
      if (!Number.isInteger(occurrences) || occurrences < 1) {
        return this.newScheduledTransactionPage(
          c,
          "Enter how many times it should occur.",
        );
      }
      end = { occurrences };
    } else if (endType === "date") {
      const endDate = formValue(body, "end_date");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        return this.newScheduledTransactionPage(c, "Enter a valid end date.");
      }
      end = { date: endDate };
    }

    const splits: Array<{
      accountGuid: string;
      value: Money;
      formula?: string;
      memo?: string;
      action?: string;
    }> = [];
    for (let index = 0; index < Book.SPLIT_ROWS; index += 1) {
      const account = formValue(body, `split-account-${index}`);
      const amountText = formValue(body, `split-amount-${index}`);
      const formula = formValue(body, `split-formula-${index}`);
      const memo = formValue(body, `split-memo-${index}`);
      const action = formValue(body, `split-action-${index}`);
      if (!account && !amountText) continue;
      if (!accounts.has(account)) {
        return this.newScheduledTransactionPage(
          c,
          "Choose a valid account for every split used.",
        );
      }
      let value: Money;
      try {
        value = parseMoneyHalfUp(amountText, 100n);
      } catch {
        return this.newScheduledTransactionPage(
          c,
          "Enter amounts like 12.34 or -12.34.",
        );
      }
      if (equalsMoney(value, money(0n))) {
        return this.newScheduledTransactionPage(
          c,
          "A split's amount must not be zero.",
        );
      }
      splits.push({
        accountGuid: account,
        value,
        ...(formula ? { formula } : {}),
        ...(memo ? { memo } : {}),
        ...(action ? { action } : {}),
      });
    }
    if (splits.length < 2) {
      return this.newScheduledTransactionPage(c, "Use at least two splits.");
    }
    const total = splits.reduce((sum, split) => addMoney(sum, split.value), money(0n));
    if (!equalsMoney(total, money(0n))) {
      return this.newScheduledTransactionPage(c, "The splits must sum to zero.");
    }

    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    let sx: ReturnType<GncXmlDocument["createScheduledTransaction"]>;
    try {
      sx = document.createScheduledTransaction(
        {
          name,
          description,
          currency: { space: "CURRENCY", id: currency },
          enabled: true,
          autoCreate: formValue(body, "auto_create") === "y",
          autoCreateNotify: formValue(body, "auto_create_notify") === "y",
          advanceCreateDays: Number(formValue(body, "advance_create_days") || "0"),
          advanceRemindDays: Number(formValue(body, "advance_remind_days") || "0"),
          start,
          recurrence: { periodType, multiplier, start, weekendAdjust },
          templateSplits: splits,
          ...(end ? { end } : {}),
        },
        {
          scheduledTransaction: newGuid(),
          templateAccount: newGuid(),
          templateTransaction: newGuid(),
          templateSplits: splits.map(() => newGuid()),
          // Ignored by the engine if a Template Root already exists for
          // this book -- only used the very first time any schedule is made.
          templateRoot: newGuid(),
        },
      );
    } catch (error) {
      return this.newScheduledTransactionPage(
        c,
        error instanceof Error ? error.message : "Could not create that schedule.",
      );
    }
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_scheduled_transaction",
      `Created scheduled transaction "${name}"`,
      sx.guid,
    );
    return c.redirect("/app/scheduled");
  }

  private async editScheduledTransactionPage(
    c: BookContext,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    const sx = document?.scheduledTransaction(guid);
    if (!sx) return c.text("Scheduled transaction not found", 404);
    const visible = await this.visibleAccountRows(bookId);
    const splitAccountPaths = accountRowPaths(visible);
    const selectableAccounts = visible.filter((row) => !row.placeholder && !row.hidden);
    const periodOptions = Object.entries(Book.PERIOD_TYPE_LABELS)
      .filter(([type]) => type !== "once")
      .map(
        ([type, label]) =>
          `<option value="${type}"${sx.recurrence.periodType === type ? " selected" : ""}>Every N ${escapeHtml(label)}(s)</option>`,
      )
      .join("");
    const weekendOptions = [
      ["none", "Leave it"],
      ["back", "Move it earlier, to Friday"],
      ["forward", "Move it later, to Monday"],
    ]
      .map(
        ([value, label]) =>
          `<option value="${value}"${sx.recurrence.weekendAdjust === value ? " selected" : ""}>${label}</option>`,
      )
      .join("");
    const endType = sx.end
      ? "occurrences" in sx.end
        ? "occurrences"
        : "date"
      : "none";
    const splitRowCount = Math.max(Book.SPLIT_ROWS, sx.templateSplits.length + 1);
    const splitRows = Array.from({ length: splitRowCount }, (_, index) => {
      const split = sx.templateSplits[index];
      const selectedGuid = split?.accountGuid ?? "";
      const knownAccount = selectableAccounts.some((row) => row.guid === selectedGuid);
      const accountOptions = selectableAccounts
        .map(
          (row) =>
            `<option value="${escapeHtml(row.guid)}"${row.guid === selectedGuid ? " selected" : ""}>${escapeHtml(splitAccountPaths.get(row.guid) ?? row.name)}</option>`,
        )
        .join("");
      const extraAccount =
        selectedGuid && !knownAccount
          ? `<option value="${escapeHtml(selectedGuid)}" selected>${escapeHtml(splitAccountPaths.get(selectedGuid) ?? selectedGuid)}</option>`
          : "";
      const amountValue = split ? escapeHtml(formatMoney(split.value, 100n)) : "";
      return `<div class="split-row">
<div class="split-account"><label for="split-account-${index}">${
        index < 2 ? "Account" : "Account (optional)"
      }</label>
<select id="split-account-${index}" name="split-account-${index}"${index < 2 ? " required" : ""}>
<option value=""></option>
${accountOptions}${extraAccount}
</select></div>
<div class="split-amount"><label for="split-amount-${index}">Amount${index >= 2 ? " (optional)" : ""}</label>
<input id="split-amount-${index}" name="split-amount-${index}" inputmode="decimal"${index < 2 ? " required" : ""} value="${amountValue}" placeholder="12.34 or -12.34"></div>
<div class="split-amount"><label for="split-formula-${index}">Formula (optional)</label>
<input id="split-formula-${index}" name="split-formula-${index}" value="${escapeHtml(split?.formula ?? "")}" placeholder="arithmetic, e.g. 100/3"></div>
<div class="split-amount"><label for="split-memo-${index}">Memo (optional)</label>
<input id="split-memo-${index}" name="split-memo-${index}" value="${escapeHtml(split?.memo ?? "")}"></div>
<div class="split-amount"><label for="split-action-${index}">Action (optional)</label>
<input id="split-action-${index}" name="split-action-${index}" value="${escapeHtml(split?.action ?? "")}"></div>
</div>`;
    }).join("\n");
    return c.html(
      this.appPage(
        c,
        "Edit scheduled transaction",
        `<h1>Edit scheduled transaction</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">Changes to schedule rules, currency or template splits apply to future due instances only. Already-posted transactions are not changed; the last posted or skipped occurrence remains in history.</p>
<form method="post" action="/app/scheduled/${escapeHtml(sx.guid)}/edit" class="entry-form schedule-form">
<fieldset class="form-section"><legend>Transaction</legend>
<div class="form-row">
<div class="form-field"><label for="name">Name</label>
<input id="name" name="name" type="text" required maxlength="200" value="${escapeHtml(sx.name)}"></div>
<div class="form-field"><label for="description">Description (used on future posted transactions)</label>
<input id="description" name="description" type="text" required maxlength="200" value="${escapeHtml(sx.description)}"></div>
</div>
<div class="form-row">
<div class="form-field"><label for="currency">Currency (ISO 4217)</label>
<input id="currency" name="currency" type="text" required maxlength="40" value="${escapeHtml(sx.currency.id)}"></div>
</div>
</fieldset>
<fieldset class="form-section"><legend>Schedule</legend>
<div class="form-row">
<div class="form-field"><label for="start">First due date</label>
<input id="start" name="start" type="date" required value="${escapeHtml(sx.start)}"></div>
<div class="form-field"><label for="period_type">Recurs</label>
<select id="period_type" name="period_type">
<option value="once"${sx.recurrence.periodType === "once" ? " selected" : ""}>Once, on the first due date only</option>
${periodOptions}
</select></div>
</div>
<div class="form-row">
<div class="form-field"><label for="multiplier">Every N (e.g. 2 for "every 2 weeks")</label>
<input id="multiplier" name="multiplier" type="number" min="1" value="${sx.recurrence.multiplier}"></div>
<div class="form-field"><label for="weekend_adjust">If it falls on a weekend</label>
<select id="weekend_adjust" name="weekend_adjust">
${weekendOptions}
</select></div>
</div>
<div class="form-row cols-3">
<div class="form-field"><label for="end_type">Ends</label>
<select id="end_type" name="end_type">
<option value="none"${endType === "none" ? " selected" : ""}>Never</option>
<option value="occurrences"${endType === "occurrences" ? " selected" : ""}>After a number of times</option>
<option value="date"${endType === "date" ? " selected" : ""}>On a date</option>
</select></div>
<div class="form-field"><label for="end_occurrences">Number of times (if "After a number of times")</label>
<input id="end_occurrences" name="end_occurrences" type="number" min="1" value="${sx.end && "occurrences" in sx.end ? sx.end.occurrences : ""}"></div>
<div class="form-field"><label for="end_date">End date (if "On a date")</label>
<input id="end_date" name="end_date" type="date" value="${sx.end && "date" in sx.end ? escapeHtml(sx.end.date) : ""}"></div>
</div>
</fieldset>
<fieldset class="form-section"><legend>Posting</legend>
<label><input type="checkbox" name="enabled" value="y"${sx.enabled ? " checked" : ""}> Enabled</label>
<label><input type="checkbox" name="auto_create" value="y"${sx.autoCreate ? " checked" : ""}> Post automatically when due</label>
<label><input type="checkbox" name="auto_create_notify" value="y"${sx.autoCreateNotify ? " checked" : ""}> Still show it for review when posted automatically</label>
<div class="form-row">
<div class="form-field"><label for="advance_create_days">Create this many days before it's due</label>
<input id="advance_create_days" name="advance_create_days" type="number" min="0" value="${sx.advanceCreateDays}"></div>
<div class="form-field"><label for="advance_remind_days">Show as an upcoming reminder this many days before that</label>
<input id="advance_remind_days" name="advance_remind_days" type="number" min="0" value="${sx.advanceRemindDays}"></div>
</div>
</fieldset>
<fieldset class="form-section"><legend>Splits</legend>
<p class="muted">Each split takes a signed amount; the splits used must sum to zero.</p>
<div class="split-rows">
${splitRows}
</div>
</fieldset>
<button type="submit">Save</button>
</form>
<form method="post" action="/app/scheduled/${escapeHtml(sx.guid)}/delete" class="form-card">
<button type="submit" class="danger">Delete scheduled transaction</button>
</form>
<p><a href="/app/scheduled">Back</a></p>`,
      ),
      200,
    );
  }

  private async updateScheduledTransactionRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    if (!document?.scheduledTransaction(guid)) {
      return c.text("Scheduled transaction not found", 404);
    }
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    const description = formValue(body, "description");
    const currency = formValue(body, "currency");
    const start = formValue(body, "start");
    const visibleRows = await this.visibleAccountRows(bookId);
    const accounts = new Set(visibleRows.map((row) => row.guid));

    if (!name || name.length > 200) {
      return this.editScheduledTransactionPage(c, "Enter a name.");
    }
    if (!description || description.length > 200) {
      return this.editScheduledTransactionPage(c, "Enter a description.");
    }
    if (!currency || currency.length > 40) {
      return this.editScheduledTransactionPage(c, "Enter a valid currency.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
      return this.editScheduledTransactionPage(c, "Enter a valid first due date.");
    }
    const periodType = formValue(body, "period_type") as PeriodType;
    const periodTypes = Object.keys(Book.PERIOD_TYPE_LABELS);
    if (!periodTypes.includes(periodType)) {
      return this.editScheduledTransactionPage(c, "Choose how it recurs.");
    }
    const multiplier = Number(formValue(body, "multiplier") || "1");
    if (!Number.isInteger(multiplier) || multiplier < 1) {
      return this.editScheduledTransactionPage(c, "Enter a whole number of 1 or more.");
    }
    const weekendAdjust = formValue(body, "weekend_adjust") as WeekendAdjust;
    if (!["none", "back", "forward"].includes(weekendAdjust)) {
      return this.editScheduledTransactionPage(c, "Choose a valid weekend adjustment.");
    }
    const endType = formValue(body, "end_type") || "none";
    let end: { occurrences: number } | { date: string } | null = null;
    if (endType === "occurrences") {
      const occurrences = Number(formValue(body, "end_occurrences"));
      if (!Number.isInteger(occurrences) || occurrences < 1) {
        return this.editScheduledTransactionPage(
          c,
          "Enter how many times it should occur.",
        );
      }
      end = { occurrences };
    } else if (endType === "date") {
      const endDate = formValue(body, "end_date");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        return this.editScheduledTransactionPage(c, "Enter a valid end date.");
      }
      end = { date: endDate };
    } else if (endType !== "none") {
      return this.editScheduledTransactionPage(c, "Choose when the schedule ends.");
    }
    const advanceCreateDays = Number(formValue(body, "advance_create_days") || "0");
    const advanceRemindDays = Number(formValue(body, "advance_remind_days") || "0");
    if (
      !Number.isInteger(advanceCreateDays) ||
      advanceCreateDays < 0 ||
      !Number.isInteger(advanceRemindDays) ||
      advanceRemindDays < 0
    ) {
      return this.editScheduledTransactionPage(
        c,
        "Enter a whole number of 0 or more for advance days.",
      );
    }

    const splitIndices = new Set<number>();
    for (const key of Object.keys(body)) {
      const match = /^split-(?:account|amount|formula|memo|action)-(\d+)$/.exec(key);
      if (match?.[1]) splitIndices.add(Number(match[1]));
    }
    const splits: Array<{
      accountGuid: string;
      value: Money;
      formula?: string;
      memo?: string;
      action?: string;
    }> = [];
    for (const index of [...splitIndices].sort((left, right) => left - right)) {
      const account = formValue(body, `split-account-${index}`);
      const amountText = formValue(body, `split-amount-${index}`);
      const formula = formValue(body, `split-formula-${index}`);
      const memo = formValue(body, `split-memo-${index}`);
      const action = formValue(body, `split-action-${index}`);
      if (!account && !amountText) continue;
      if (!accounts.has(account)) {
        return this.editScheduledTransactionPage(
          c,
          "Choose a valid account for every split used.",
        );
      }
      let value: Money;
      try {
        value = parseMoneyHalfUp(amountText, 100n);
      } catch {
        return this.editScheduledTransactionPage(
          c,
          "Enter amounts like 12.34 or -12.34.",
        );
      }
      if (equalsMoney(value, money(0n))) {
        return this.editScheduledTransactionPage(
          c,
          "A split's amount must not be zero.",
        );
      }
      splits.push({
        accountGuid: account,
        value,
        ...(formula ? { formula } : {}),
        ...(memo ? { memo } : {}),
        ...(action ? { action } : {}),
      });
    }
    if (splits.length < 2) {
      return this.editScheduledTransactionPage(c, "Use at least two splits.");
    }
    const total = splits.reduce((sum, split) => addMoney(sum, split.value), money(0n));
    if (!equalsMoney(total, money(0n))) {
      return this.editScheduledTransactionPage(c, "The splits must sum to zero.");
    }

    try {
      document.updateScheduledTransaction(
        guid,
        {
          name,
          description,
          currency: { space: "CURRENCY", id: currency },
          enabled: formValue(body, "enabled") === "y",
          autoCreate: formValue(body, "auto_create") === "y",
          autoCreateNotify: formValue(body, "auto_create_notify") === "y",
          advanceCreateDays,
          advanceRemindDays,
          start,
          periodType,
          multiplier,
          weekendAdjust,
          end,
          templateSplits: splits,
        },
        { templateSplits: splits.map(() => newGuid()) },
      );
    } catch (error) {
      return this.editScheduledTransactionPage(
        c,
        error instanceof Error ? error.message : "Could not update that schedule.",
      );
    }
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_scheduled_transaction",
      `Updated scheduled transaction "${name}"`,
      guid,
    );
    return c.redirect("/app/scheduled");
  }

  private async deleteScheduledTransactionRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (document) {
      const guid = c.req.param("guid") ?? "";
      const sx = document.scheduledTransaction(guid);
      document.deleteScheduledTransaction(guid);
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "delete_scheduled_transaction",
        `Deleted scheduled transaction "${sx?.name ?? guid}"`,
        guid,
      );
    }
    return c.redirect("/app/scheduled");
  }

  /**
   * A `needsApproval` due instance from the journal's review banner:
   * posts it the same way an auto-created instance would be.
   */
  private async approveScheduledInstanceRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    const sx = document?.scheduledTransaction(guid);
    if (document && sx) {
      const body = await c.req.parseBody();
      const date = formValue(body, "date");
      try {
        const posted = document.postScheduledInstance(guid, date, {
          transaction: newGuid(),
          splits: sx.templateSplits.map(() => newGuid()),
        });
        await this.store.save(bookId, document, nowIso());
        const actor = this.actorForSession(session);
        this.recordTransactionProvenance(bookId, posted.guid, actor, {
          kind: "scheduled",
          label: `Scheduled transaction "${sx.name}"`,
          ref: guid,
        });
        this.logAudit(
          bookId,
          actor,
          "approve_scheduled_instance",
          `Approved scheduled transaction "${sx.name}" for ${date}`,
          posted.guid,
        );
      } catch {
        // Already posted or no longer due -- nothing to do.
      }
    }
    return c.redirect("/app/journal");
  }

  private async skipScheduledInstanceRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    if (document) {
      const body = await c.req.parseBody();
      const date = formValue(body, "date");
      const sx = document.scheduledTransaction(guid);
      try {
        document.skipScheduledInstance(guid, date);
        await this.store.save(bookId, document, nowIso());
        this.logAudit(
          bookId,
          this.actorForSession(session),
          "skip_scheduled_instance",
          `Skipped scheduled transaction "${sx?.name ?? guid}" for ${date}`,
          guid,
        );
      } catch {
        // Unknown or already-advanced -- nothing to do.
      }
    }
    return c.redirect("/app/journal");
  }

  private async postponeScheduledInstanceRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    if (document) {
      const body = await c.req.parseBody();
      const date = formValue(body, "date");
      const sx = document.scheduledTransaction(guid);
      try {
        document.postponeScheduledInstance(guid, date);
        await this.store.save(bookId, document, nowIso());
        this.logAudit(
          bookId,
          this.actorForSession(session),
          "postpone_scheduled_instance",
          `Postponed scheduled transaction "${sx?.name ?? guid}" for ${date}`,
          guid,
        );
      } catch {
        // Unknown or invalid date -- nothing to do.
      }
    }
    return c.redirect("/app/journal");
  }

  private async budgetsPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const budgets = (document?.budgets() ?? []).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    const defaultBudgetId = document?.defaultBudgetGuid() ?? null;
    const rows = budgets
      .map(
        (budget) => `<div class="card" style="margin-bottom:1rem">
<h2 style="margin:0">${escapeHtml(budget.name)}${budget.guid === defaultBudgetId ? ' <span class="chip">Default</span>' : ""}</h2>
<p class="muted">${escapeHtml(this.describeRecurrence(budget))} &middot; ${budget.periodCount} period(s)</p>
<p><a href="/app/budgets/${escapeHtml(budget.guid)}">Open</a> &middot; <a href="/app/budgets/${escapeHtml(budget.guid)}/report">Report</a> &middot; <a href="/app/budgets/${escapeHtml(budget.guid)}/notes">Notes</a> &middot; <a href="/app/budgets/${escapeHtml(budget.guid)}/edit">Edit</a></p>
<form method="post" action="/app/budgets/${escapeHtml(budget.guid)}/default" style="display:inline"><button type="submit" class="secondary">${budget.guid === defaultBudgetId ? "Clear default" : "Set default"}</button></form>
</div>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Budgets",
        `<h1>Budgets</h1>
<p class="muted">Budgeted vs. actual by account and period, like Actions → Budget.</p>
<p><a href="/app/budgets/new" class="cta">New budget</a></p>
${rows || `<p class="muted">No budgets yet.</p>`}`,
      ),
      200,
    );
  }

  private async newBudgetPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const periodOptions = Object.entries(Book.PERIOD_TYPE_LABELS)
      .filter(([type]) => type !== "once")
      .map(
        ([type, label]) =>
          `<option value="${type}">Every N ${escapeHtml(label)}(s)</option>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "New budget",
        `<h1>New budget</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/budgets" class="form-card">
<label for="name">Name</label>
<input id="name" name="name" type="text" required maxlength="200">
<label for="description">Description (optional)</label>
<input id="description" name="description" type="text" maxlength="200">
<label for="start">First period starts</label>
<input id="start" name="start" type="date" required value="${nowIso().slice(0, 10)}">
<label for="period_type">Each period is</label>
<select id="period_type" name="period_type">
${periodOptions}
</select>
<label for="multiplier">Every N (e.g. 2 for "every 2 weeks")</label>
<input id="multiplier" name="multiplier" type="number" min="1" value="1">
<label for="weekend_adjust">If a period boundary falls on a weekend</label>
<select id="weekend_adjust" name="weekend_adjust">
<option value="none">Leave it</option>
<option value="back">Move it earlier, to Friday</option>
<option value="forward">Move it later, to Monday</option>
</select>
<label for="period_count">Number of periods</label>
<input id="period_count" name="period_count" type="number" min="1" value="12">
<button type="submit">Create budget</button>
</form>
<p><a href="/app/budgets">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async createBudgetRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    const description = formValue(body, "description");
    const start = formValue(body, "start");

    if (!name || name.length > 200) {
      return this.newBudgetPage(c, "Enter a name.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
      return this.newBudgetPage(c, "Enter a valid start date.");
    }
    const periodType = formValue(body, "period_type") as PeriodType;
    const periodTypes = Object.keys(Book.PERIOD_TYPE_LABELS).filter(
      (type) => type !== "once",
    );
    if (!periodTypes.includes(periodType)) {
      return this.newBudgetPage(c, "Choose how each period recurs.");
    }
    const multiplier = Number(formValue(body, "multiplier") || "1");
    if (!Number.isInteger(multiplier) || multiplier < 1) {
      return this.newBudgetPage(c, "Enter a whole number of 1 or more.");
    }
    const weekendAdjust = formValue(body, "weekend_adjust") as WeekendAdjust;
    if (!["none", "back", "forward"].includes(weekendAdjust)) {
      return this.newBudgetPage(c, "Choose a valid weekend adjustment.");
    }
    const periodCount = Number(formValue(body, "period_count") || "0");
    if (!Number.isInteger(periodCount) || periodCount < 1) {
      return this.newBudgetPage(c, "Enter a whole number of periods, 1 or more.");
    }

    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    let budget: ReturnType<GncXmlDocument["createBudget"]>;
    try {
      budget = document.createBudget(
        {
          name,
          description,
          periodCount,
          recurrence: { periodType, multiplier, start, weekendAdjust },
        },
        newGuid(),
      );
    } catch (error) {
      return this.newBudgetPage(
        c,
        error instanceof Error ? error.message : "Could not create that budget.",
      );
    }
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_budget",
      `Created budget "${name}"`,
      budget.guid,
    );
    return c.redirect("/app/budgets");
  }

  private async editBudgetPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    const budget = document?.budget(guid);
    if (!budget) return c.text("Budget not found", 404);
    const periodOptions = Object.entries(Book.PERIOD_TYPE_LABELS)
      .filter(([type]) => type !== "once")
      .map(
        ([type, label]) =>
          `<option value="${type}"${budget.recurrence.periodType === type ? " selected" : ""}>Every N ${escapeHtml(label)}(s)</option>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Edit budget",
        `<h1>Edit budget</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">${escapeHtml(this.describeRecurrence(budget))}, starting ${escapeHtml(budget.recurrence.start)}. Changing the recurrence changes period dates and which period existing budgeted amounts belong to.</p>
<form method="post" action="/app/budgets/${escapeHtml(budget.guid)}/edit" class="form-card">
<label for="name">Name</label>
<input id="name" name="name" type="text" required maxlength="200" value="${escapeHtml(budget.name)}">
<label for="description">Description (optional)</label>
<input id="description" name="description" type="text" maxlength="200" value="${escapeHtml(budget.description)}">
<label for="start">First period starts</label>
<input id="start" name="start" type="date" required value="${escapeHtml(budget.recurrence.start)}">
<label for="period_type">Each period is</label>
<select id="period_type" name="period_type">
${periodOptions}
</select>
<label for="multiplier">Every N (e.g. 2 for "every 2 weeks")</label>
<input id="multiplier" name="multiplier" type="number" min="1" value="${budget.recurrence.multiplier}">
<label for="weekend_adjust">If a period boundary falls on a weekend</label>
<select id="weekend_adjust" name="weekend_adjust">
<option value="none"${budget.recurrence.weekendAdjust === "none" ? " selected" : ""}>Leave it</option>
<option value="back"${budget.recurrence.weekendAdjust === "back" ? " selected" : ""}>Move it earlier, to Friday</option>
<option value="forward"${budget.recurrence.weekendAdjust === "forward" ? " selected" : ""}>Move it later, to Monday</option>
</select>
<label for="period_count">Number of periods</label>
<input id="period_count" name="period_count" type="number" min="1" value="${budget.periodCount}">
<button type="submit">Save</button>
</form>
<form method="post" action="/app/budgets/${escapeHtml(budget.guid)}/delete" class="form-card">
<button type="submit" class="danger">Delete budget</button>
</form>
<p><a href="/app/budgets/${escapeHtml(budget.guid)}">Open grid</a> &middot; <a href="/app/budgets/${escapeHtml(budget.guid)}/report">Budget report</a> &middot; <a href="/app/budgets">Back</a></p>`,
      ),
      200,
    );
  }

  private async updateBudgetRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    if (!document?.budget(guid)) return c.text("Budget not found", 404);
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    if (!name || name.length > 200) {
      return this.editBudgetPage(c, "Enter a name.");
    }
    const start = formValue(body, "start");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
      return this.editBudgetPage(c, "Enter a valid start date.");
    }
    const periodType = formValue(body, "period_type") as PeriodType;
    const periodTypes = Object.keys(Book.PERIOD_TYPE_LABELS).filter(
      (type) => type !== "once",
    );
    if (!periodTypes.includes(periodType)) {
      return this.editBudgetPage(c, "Choose how each period recurs.");
    }
    const multiplier = Number(formValue(body, "multiplier") || "1");
    if (!Number.isInteger(multiplier) || multiplier < 1) {
      return this.editBudgetPage(c, "Enter a whole number of 1 or more.");
    }
    const weekendAdjust = formValue(body, "weekend_adjust") as WeekendAdjust;
    if (!["none", "back", "forward"].includes(weekendAdjust)) {
      return this.editBudgetPage(c, "Choose a valid weekend adjustment.");
    }
    const periodCount = Number(formValue(body, "period_count") || "0");
    if (!Number.isInteger(periodCount) || periodCount < 1) {
      return this.editBudgetPage(c, "Enter a whole number of periods, 1 or more.");
    }
    try {
      document.updateBudget(guid, {
        name,
        description: formValue(body, "description"),
        periodCount,
        recurrence: { periodType, multiplier, start, weekendAdjust },
      });
    } catch (error) {
      return this.editBudgetPage(
        c,
        error instanceof Error ? error.message : "Could not update that budget.",
      );
    }
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_budget",
      `Updated budget "${name}"`,
      guid,
    );
    return c.redirect("/app/budgets");
  }

  private async deleteBudgetRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (document) {
      const guid = c.req.param("guid") ?? "";
      const budget = document.budget(guid);
      document.deleteBudget(guid);
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "delete_budget",
        `Deleted budget "${budget?.name ?? guid}"`,
        guid,
      );
    }
    return c.redirect("/app/budgets");
  }

  /** Accounts a budget grid shows: visible, non-placeholder, matching the scheduled-transaction split picker. */
  private async budgetableAccountRows(bookId: string): Promise<AccountRow[]> {
    const visible = await this.visibleAccountRows(bookId);
    return visible.filter((row) => !row.placeholder && !row.hidden);
  }

  private async budgetGridPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    const budget = document?.budget(guid);
    if (!document || !budget) return c.text("Budget not found", 404);
    const accounts = (await this.budgetableAccountRows(bookId)).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    // Full path, not just the leaf name: two different accounts can share
    // one, and this grid's row header is the only thing identifying which
    // account a row's budgeted/actual amounts belong to.
    const budgetAccountPaths = accountRowPaths(await this.visibleAccountRows(bookId));
    const periods = Array.from({ length: budget.periodCount }, (_, index) => index);

    const headerCells = periods
      .map(
        (index) => `<th>${escapeHtml(document.periodRange(budget, index).start)}</th>`,
      )
      .join("");
    const rows = accounts
      .map((account) => {
        const cells = periods
          .map((index) => {
            const budgeted = document.budgetAmount(budget.guid, account.guid, index);
            const name = `amount-${account.guid}-${index}`;
            return `<td><input name="${name}" inputmode="decimal" placeholder="0.00" style="width:6rem" value="${budgeted ? escapeHtml(formatMoney(budgeted, 100n)) : ""}"></td>`;
          })
          .join("");
        const actualCells = periods
          .map((index) => {
            const actual = document.budgetActual(budget.guid, account.guid, index);
            return `<td class="muted">${escapeHtml(formatMoney(actual, 100n))}</td>`;
          })
          .join("");
        return `<tr><th>${escapeHtml(budgetAccountPaths.get(account.guid) ?? account.name)}</th>${cells}</tr>
<tr><td class="muted">actual</td>${actualCells}</tr>`;
      })
      .join("");

    return c.html(
      this.appPage(
        c,
        `Budget: ${budget.name}`,
        `<h1>${escapeHtml(budget.name)}</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">${escapeHtml(this.describeRecurrence(budget))}. Enter a budgeted amount per account and period; leave blank to clear it. The "actual" row is computed live from posted transactions.</p>
<form method="post" action="/app/budgets/${escapeHtml(budget.guid)}">
<div style="overflow-x:auto">
<table>
<thead><tr><th>Account</th>${headerCells}</tr></thead>
<tbody>${rows || `<tr><td class="muted">No budgetable accounts yet.</td></tr>`}</tbody>
</table>
</div>
<button type="submit">Save amounts</button>
</form>
<p><a href="/app/budgets/${escapeHtml(budget.guid)}/report">Budget report</a> &middot; <a href="/app/budgets/${escapeHtml(budget.guid)}/notes">Budget notes</a> &middot; <a href="/app/budgets/${escapeHtml(budget.guid)}/edit">Edit budget</a> &middot; <a href="/app/budgets">Back</a></p>`,
      ),
      200,
    );
  }

  private async updateBudgetAmountsRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    const budget = document?.budget(guid);
    if (!document || !budget) return c.text("Budget not found", 404);

    const accounts = await this.budgetableAccountRows(bookId);
    const body = await c.req.parseBody();
    for (const account of accounts) {
      for (let index = 0; index < budget.periodCount; index += 1) {
        const raw = formValue(body, `amount-${account.guid}-${index}`).trim();
        if (raw === "") {
          document.setBudgetAmount(budget.guid, account.guid, index, null);
          continue;
        }
        let value: Money;
        try {
          value = parseMoneyHalfUp(raw, 100n);
        } catch {
          return this.budgetGridPage(
            c,
            `"${raw}" isn't a valid amount for ${account.name}, period ${index}.`,
          );
        }
        document.setBudgetAmount(budget.guid, account.guid, index, value);
      }
    }
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_budget_amount",
      `Updated budget amounts for "${budget.name}"`,
      guid,
    );
    return c.redirect(`/app/budgets/${guid}`);
  }

  private async pricesPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const prices = (document?.prices() ?? []).sort((left, right) =>
      right.time.localeCompare(left.time),
    );
    const rows = prices
      .map(
        (price) => `<tr>
<td>${escapeHtml(price.commodity.id)}</td>
<td>${escapeHtml(price.currency.id)}</td>
<td>${escapeHtml(price.time.slice(0, 10))}</td>
<td>${escapeHtml(formatRational(price.value))}</td>
<td><a href="/app/prices/${escapeHtml(price.guid)}/edit">Edit</a></td>
</tr>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Prices",
        `<h1>Prices</h1>
<p class="muted">Manual exchange rates and security prices, like Tools &rarr; Price Database.</p>
<p><a href="/app/prices/new" class="cta">New price</a> &middot; <a href="/app/prices/convert">Convert money</a></p>
${
  prices.length
    ? `<table><thead><tr><th>Commodity</th><th>Currency</th><th>Date</th><th>Value</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
    : `<p class="muted">No prices yet.</p>`
}`,
      ),
      200,
    );
  }

  private priceFormFields(price?: XmlPrice, defaultCurrency = "USD"): string {
    return `<label for="commodity_space">Commodity space</label>
<input id="commodity_space" name="commodity_space" type="text" required maxlength="40" value="${escapeHtml(price?.commodity.space ?? "CURRENCY")}">
<label for="commodity_id">Commodity (e.g. EUR, AAPL)</label>
<input id="commodity_id" name="commodity_id" type="text" required maxlength="40" value="${escapeHtml(price?.commodity.id ?? "")}">
<label for="currency_space">Currency space</label>
<input id="currency_space" name="currency_space" type="text" required maxlength="40" value="${escapeHtml(price?.currency.space ?? "CURRENCY")}">
<label for="currency_id">Currency</label>
<input id="currency_id" name="currency_id" type="text" required maxlength="40" value="${escapeHtml(price?.currency.id ?? defaultCurrency)}">
<label for="date">Date</label>
<input id="date" name="date" type="date" required value="${escapeHtml(price?.time.slice(0, 10) ?? nowIso().slice(0, 10))}">
<label for="type">Type (optional)</label>
<input id="type" name="type" type="text" maxlength="40" value="${escapeHtml(price?.type ?? "")}">
<label for="value">Value (how much currency per unit of commodity)</label>
<input id="value" name="value" inputmode="decimal" required placeholder="1.08" value="${escapeHtml(price ? formatRational(price.value) : "")}">`;
  }

  private async newPricePage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
    return c.html(
      this.appPage(
        c,
        "New price",
        `<h1>New price</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/prices" class="form-card">
${this.priceFormFields(undefined, defaultCurrency)}
<button type="submit">Create price</button>
</form>
<p><a href="/app/prices">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async createPriceRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const body = await c.req.parseBody();
    const commoditySpace = formValue(body, "commodity_space");
    const commodityId = formValue(body, "commodity_id");
    const currencySpace = formValue(body, "currency_space");
    const currencyId = formValue(body, "currency_id");
    const date = formValue(body, "date");
    const type = formValue(body, "type");
    const valueText = formValue(body, "value");

    if (!commoditySpace || !commodityId) {
      return this.newPricePage(c, "Enter the commodity.");
    }
    if (!currencySpace || !currencyId) {
      return this.newPricePage(c, "Enter the currency.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return this.newPricePage(c, "Enter a valid date.");
    }
    let value: Money;
    try {
      value = parseDecimal(valueText);
    } catch {
      return this.newPricePage(c, "Enter a valid value like 1.08.");
    }

    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const price = document.createPrice(
      {
        commodity: { space: commoditySpace, id: commodityId },
        currency: { space: currencySpace, id: currencyId },
        time: gncTimestamp(date),
        ...(type ? { type } : {}),
        value,
      },
      newGuid(),
    );
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_price",
      `Created price ${commodityId}/${currencyId} on ${date}`,
      price.guid,
    );
    return c.redirect("/app/prices");
  }

  private async editPricePage(
    c: BookContext,
    guid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const price = document?.price(guid);
    if (!price) return c.text("Price not found", 404);
    return c.html(
      this.appPage(
        c,
        "Edit price",
        `<h1>Edit price</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">${escapeHtml(price.commodity.id)} in ${escapeHtml(price.currency.id)} -- the commodity and currency can't be changed here; delete this price and create a new one instead.</p>
<form method="post" action="/app/prices/${escapeHtml(price.guid)}/edit" class="form-card">
<label for="date">Date</label>
<input id="date" name="date" type="date" required value="${escapeHtml(price.time.slice(0, 10))}">
<label for="time_suffix">Time and timezone (optional, HH:MM:SS +ZZZZ)</label>
<input id="time_suffix" name="time_suffix" type="text" placeholder="10:59:00 +0000" value="${escapeHtml(price.time.length > 10 ? price.time.slice(10).trimStart() : "")}">
<label for="type">Type (optional)</label>
<input id="type" name="type" type="text" maxlength="40" value="${escapeHtml(price.type)}">
<label for="value">Value</label>
<input id="value" name="value" inputmode="decimal" required value="${escapeHtml(formatRational(price.value))}">
<button type="submit">Save</button>
</form>
<form method="post" action="/app/prices/${escapeHtml(price.guid)}/delete" class="form-card">
<button type="submit" class="danger">Delete price</button>
</form>
<p><a href="/app/prices">Back</a></p>`,
      ),
      200,
    );
  }

  private async updatePriceRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const guid = c.req.param("guid") ?? "";
    const price = document.price(guid);
    if (!price) return c.text("Price not found", 404);
    const body = await c.req.parseBody();
    const date = formValue(body, "date");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return this.editPricePage(c, guid, "Enter a valid date.");
    }
    const timeSuffix = formValue(body, "time_suffix").trim();
    let time: string;
    if (timeSuffix) {
      if (!/^\d{2}:\d{2}:\d{2} [+-]\d{4}$/.test(timeSuffix)) {
        return this.editPricePage(
          c,
          guid,
          "Enter time and timezone like 10:59:00 +0000, or leave blank.",
        );
      }
      time = `${date} ${timeSuffix}`;
    } else if (price.time.slice(0, 10) === date) {
      time = price.time;
    } else {
      time = gncTimestamp(date);
    }
    const valueText = formValue(body, "value");
    let value: Money;
    try {
      value = parseDecimal(valueText);
    } catch {
      return this.editPricePage(c, guid, "Enter a valid value like 1.08.");
    }
    document.updatePrice(guid, {
      time,
      type: formValue(body, "type"),
      value,
    });
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_price",
      `Updated price ${price.commodity.id}/${price.currency.id} on ${date}`,
      guid,
    );
    return c.redirect("/app/prices");
  }

  private async deletePriceRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (document) {
      const guid = c.req.param("guid") ?? "";
      const price = document.price(guid);
      document.deletePrice(guid);
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "delete_price",
        price
          ? `Deleted price ${price.commodity.id}/${price.currency.id}`
          : `Deleted price ${guid}`,
        guid,
      );
    }
    return c.redirect("/app/prices");
  }

  /**
   * Voids a transaction (GnuCash's "Void Transaction", not a delete): the
   * original splits are preserved for audit but zeroed, so the
   * transaction stops affecting any balance. Silently no-ops on an
   * unknown transaction, a blank reason, or a transaction that's already
   * voided -- the journal page's own markup already prevents all three
   * from the UI, so this is just a safety net, not a place for elaborate
   * error reporting.
   */
  private async voidTransactionRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const guid = c.req.param("guid") ?? "";
    const document = await this.store.get(bookId);
    if (document) {
      const body = await c.req.parseBody();
      const reason = formValue(body, "reason");
      const description = document.transaction(guid)?.description ?? guid;
      try {
        document.voidTransaction(guid, reason, nowIso());
        await this.store.save(bookId, document, nowIso());
        this.logAudit(
          bookId,
          this.actorForSession(session),
          "void_transaction",
          `Voided transaction "${description}" (${reason})`,
          guid,
        );
      } catch {
        // Unknown transaction, blank reason, or already voided -- nothing to do.
      }
    }
    return c.redirect("/app/journal");
  }

  private async unvoidTransactionRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const guid = c.req.param("guid") ?? "";
    const document = await this.store.get(bookId);
    if (document) {
      const description = document.transaction(guid)?.description ?? guid;
      try {
        document.unvoidTransaction(guid);
        await this.store.save(bookId, document, nowIso());
        this.logAudit(
          bookId,
          this.actorForSession(session),
          "unvoid_transaction",
          `Unvoided transaction "${description}"`,
          guid,
        );
      } catch {
        // Unknown transaction, or it isn't voided -- nothing to do.
      }
    }
    return c.redirect("/app/journal");
  }

  private async reverseTransactionRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    const original = document?.transaction(guid);
    if (!document || !original) return c.text("Transaction not found", 404);
    const body = await c.req.parseBody();
    const date = formValue(body, "date");
    const description = formValue(body, "description");
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return c.text("Enter a valid reversal date.", 400);
    }
    let result: ReturnType<typeof toolReverseTransaction>;
    try {
      result = toolReverseTransaction(document, {
        transaction_id: guid,
        ...(date ? { date } : {}),
        ...(description ? { description } : {}),
      });
    } catch (error) {
      return c.text(
        error instanceof Error ? error.message : "Could not reverse that transaction.",
        400,
      );
    }
    await this.store.save(bookId, document, nowIso());
    const actor = this.actorForSession(session);
    this.recordTransactionProvenance(bookId, result.transaction_id, actor, {
      kind: "reversal",
      label: `Reversal of transaction "${original.description}"`,
      ref: guid,
    });
    this.logAudit(
      bookId,
      actor,
      "reverse_transaction",
      `Reversed transaction "${original.description}" by posting ${result.transaction_id} on ${result.date}`,
      result.transaction_id,
    );
    return c.redirect(`/app/journal/${result.transaction_id}`);
  }

  /**
   * One built-in check layout, ported literally from desktop GnuCash's own
   * `data/checks/quicken.chk` fixture (point coordinates, 72pt/inch) --
   * verified against real GnuCash source, not invented. Milestone 1: one
   * preset, one check per print (not the real 3-per-page Top/Middle/Bottom
   * slot picker).
   */
  private static readonly CHECK_PRESET = {
    pageWidthPt: 612,
    checkHeightPt: 252,
    translateYPt: 4,
    payee: { x: 90, y: 102 },
    amountWords: { x: 90, y: 132 },
    amountNumber: { x: 500, y: 102 },
    date: { x: 500, y: 67 },
    memo: { x: 50, y: 212 },
  } as const;

  /** `BANK`-type splits a transaction touches, for the "Print check" entry point and account picker. */
  private bankSplitChoices(
    tx: XmlTransaction,
    accounts: Map<string, { name: string; type: string }>,
  ): Array<{ split: XmlSplit; accountName: string }> {
    return tx.splits
      .filter((split) => accounts.get(split.accountGuid)?.type === "BANK")
      .map((split) => ({
        split,
        accountName: accounts.get(split.accountGuid)?.name ?? "?",
      }));
  }

  private async printCheckPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    const tx = document?.transaction(guid);
    if (!document || !tx) return c.text("Transaction not found", 404);
    const accounts = new Map(
      document.accounts().map((a) => [a.guid, { name: a.name, type: a.type }]),
    );
    const choices = this.bankSplitChoices(tx, accounts);
    if (choices.length === 0) {
      return c.text("This transaction doesn't touch a bank account.", 400);
    }
    const requestedAccount = c.req.query("account") ?? "";
    const chosen =
      choices.length === 1
        ? choices[0]
        : choices.find((choice) => choice.split.accountGuid === requestedAccount);
    if (!chosen) {
      const links = choices
        .map(
          (choice) =>
            `<li><a href="/app/journal/${escapeHtml(tx.guid)}/print-check?account=${escapeHtml(choice.split.accountGuid)}">${escapeHtml(choice.accountName)}</a></li>`,
        )
        .join("");
      return c.html(
        this.appPage(
          c,
          "Print check",
          `<h1>Print check</h1>
<p class="muted">This transaction touches more than one bank account. Which one are you writing the check from?</p>
<ul>${links}</ul>
<p><a href="/app/journal">Back</a></p>`,
        ),
        200,
      );
    }
    if (chosen.split.value.num >= 0n) {
      return c.html(
        this.appPage(
          c,
          "Print check",
          `<h1>Print check</h1>
<p class="error">${escapeHtml(chosen.accountName)} doesn't lose money in this transaction, so there's nothing to write a check for.</p>
<p><a href="/app/journal">Back</a></p>`,
        ),
        200,
      );
    }
    const fraction = 100n;
    const amount = negateMoney(chosen.split.value);
    let words: string;
    try {
      words = amountInWords(amount, fraction);
    } catch {
      return c.html(
        this.appPage(
          c,
          "Print check",
          `<h1>Print check</h1>
<p class="error">That amount can't be printed on a check.</p>
<p><a href="/app/journal">Back</a></p>`,
        ),
        200,
      );
    }
    const preset = Book.CHECK_PRESET;
    return c.html(
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Print check</title>
<style>
  @page { size: letter; margin: 0; }
  body { margin: 0; font-family: "Courier New", Courier, monospace; }
  .no-print { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; padding: 1rem; }
  .check-page { position: relative; width: ${preset.pageWidthPt}pt; height: ${preset.checkHeightPt + preset.translateYPt}pt; }
  .check-item { position: absolute; font-size: 11pt; white-space: nowrap; }
  @media print { .no-print { display: none; } }
</style>
</head>
<body>
<div class="no-print">
<p>Verify alignment with a blank sheet before printing on real check stock. Built-in layout only (Quicken/QuickBooks US-Letter, one check per page).</p>
<button onclick="window.print()">Print</button>
<a href="/app/journal">Back</a>
</div>
<div class="check-page">
<div class="check-item" style="left:${preset.payee.x}pt;top:${preset.payee.y + preset.translateYPt}pt">${escapeHtml(tx.description)}</div>
<div class="check-item" style="left:${preset.date.x}pt;top:${preset.date.y + preset.translateYPt}pt">${escapeHtml(tx.datePosted.slice(0, 10))}</div>
<div class="check-item" style="left:${preset.amountNumber.x}pt;top:${preset.amountNumber.y + preset.translateYPt}pt">${escapeHtml(formatMoney(amount, fraction))}</div>
<div class="check-item" style="left:${preset.amountWords.x}pt;top:${preset.amountWords.y + preset.translateYPt}pt">${escapeHtml(words)}</div>
<div class="check-item" style="left:${preset.memo.x}pt;top:${preset.memo.y + preset.translateYPt}pt">${escapeHtml(tx.splits.find((s) => s.memo)?.memo ?? "")}</div>
</div>
</body>
</html>`,
      200,
    );
  }

  private async newAccountPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const parentOptions = await this.accountOptions(bookId);
    const returnTo = allowedAccountReturnTo(c.req.query("return_to"));
    const presetType = c.req.query("type") ?? "";
    const document = await this.store.get(bookId);
    const defaultCurrency = this.bookById(bookId)?.currency ?? "USD";
    const commodities = (document?.commodities() ?? [])
      .filter((commodity) => commodity.space !== "template")
      .map((commodity) => `${commodity.space}:${commodity.id}`);
    if (!commodities.includes(`CURRENCY:${defaultCurrency}`)) {
      commodities.unshift(`CURRENCY:${defaultCurrency}`);
    }
    const commodityOptions = commodities
      .map(
        (value) =>
          `<option value="${escapeHtml(value)}"${value === `CURRENCY:${defaultCurrency}` ? " selected" : ""}>${escapeHtml(value)}</option>`,
      )
      .join("");
    const action = returnTo
      ? `/app/accounts?return_to=${encodeURIComponent(returnTo)}`
      : "/app/accounts";
    return c.html(
      this.appPage(
        c,
        "Add account",
        `<h1>Add account</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="${escapeHtml(action)}" class="form-card">
<label for="name">Name</label>
<input id="name" name="name" type="text" required maxlength="200">
<label for="type">Type</label>
<select id="type" name="type">${ACCOUNT_TYPES.map((type) => `<option value="${type}"${type === presetType ? " selected" : ""}>${escapeHtml(accountTypeLabel(type))}</option>`).join("")}</select>
<label for="commodity">Commodity / security</label>
<select id="commodity" name="commodity">${commodityOptions}</select>
<label for="parent">Parent</label>
<select id="parent" name="parent">${parentOptions}</select>
<label for="code">Code</label>
<input id="code" name="code" type="text" maxlength="40">
<label for="description">Description</label>
<textarea id="description" name="description" rows="3"></textarea>
<label><input type="checkbox" name="hidden"> Hidden</label>
<label><input type="checkbox" name="placeholder"> Placeholder</label>
<label for="tax_line">Tax line (Schedule C/E, for income/expense accounts)</label>
<select id="tax_line" name="tax_line"><option value="">Not tax-related</option>${this.taxLineSelectOptions("")}</select>
<button type="submit">Add account</button>
</form>
<p class="muted">Add stocks, funds or foreign currencies first in <a href="/app/securities">Securities</a>. <a href="${escapeHtml(returnTo || "/app/accounts")}">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async createAccount(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    const type = formValue(body, "type");
    const parent = formValue(body, "parent");
    const bookId = c.get("bookId");
    const returnTo = allowedAccountReturnTo(c.req.query("return_to"));
    if (!name || name.length > 200 || !ACCOUNT_TYPES.includes(type as AccountType)) {
      return this.newAccountPage(c, "Enter a name and choose a valid account type.");
    }
    const visible = await this.visibleAccountRows(bookId);
    if (parent && !visible.some((row) => row.guid === parent)) {
      return this.newAccountPage(c, "The selected parent no longer exists.");
    }
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    if (hasDuplicateAccountPath(document, parent || null, name)) {
      return this.newAccountPage(
        c,
        `An account named "${name}" already exists under that parent.`,
      );
    }
    const currency = this.bookById(bookId)?.currency ?? "USD";
    const commodityRaw = formValue(body, "commodity");
    const [selectedSpace, selectedId] = commodityRaw.includes(":")
      ? commodityRaw.split(":")
      : ["CURRENCY", currency];
    const commodity = document
      .commodities()
      .some((entry) => entry.space === selectedSpace && entry.id === selectedId)
      ? { space: selectedSpace as string, id: selectedId as string }
      : { space: "CURRENCY", id: currency };
    const taxLineRaw = formValue(body, "tax_line");
    if (
      taxLineRaw &&
      (type === "INCOME" || type === "EXPENSE") &&
      !taxLineByCode(taxLineRaw)
    ) {
      return this.newAccountPage(c, 'Choose a valid tax line, or "Not tax-related".');
    }
    const account = document.createAccount(
      {
        name,
        type,
        parentGuid: parent || null,
        commodity,
        code: formValue(body, "code"),
        description: formValue(body, "description"),
        hidden: body.hidden === "on",
        placeholder: body.placeholder === "on",
      },
      newGuid(),
    );
    if (
      taxLineRaw &&
      (type === "INCOME" || type === "EXPENSE") &&
      taxLineByCode(taxLineRaw)
    ) {
      document.updateAccount(account.guid, { taxUsCode: taxLineRaw });
    }
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_account",
      `Created account "${name}" (${type})`,
      account.guid,
    );
    if (returnTo) {
      return c.redirect(
        `${returnTo}?expense_account=${encodeURIComponent(account.guid)}`,
      );
    }
    return c.redirect("/app/accounts");
  }

  /**
   * A hierarchical main menu: a few frequently-used flat links plus
   * `<details>`/`<summary>` disclosure groups for related features
   * (Accounts, Business, Reports, Tools, Settings, Connect AI). This is
   * plain server-rendered HTML -- no client-side framework -- consistent
   * with every other page in the app. Groups mirror real precedent: desktop
   * GnuCash's own menu bar (File/Edit/View/Actions/Business/Reports/Tools/
   * Windows/Help, with Business split into Customer/Vendor/Employee) and,
   * for a web app's left-nav/hamburger conventions specifically, Zoho
   * Books' and Xero's own feature taxonomies (sales-side items grouped
   * together, purchases/expenses grouped together, reporting separate).
   */
  private mcpPublicUrl(): string {
    return this.env.MCP_PUBLIC_URL ?? "https://mcp.saldima.com/mcp";
  }

  private appPage(
    _c: BookContext,
    title: string,
    body: string,
    options: { htmx?: boolean } = {},
  ): string {
    const mcpUrl = this.mcpPublicUrl();
    return page(
      title,
      `<header class="appbar">
<a class="brand" href="/app/books">Saldima</a>
<input type="checkbox" id="nav-toggle" class="nav-toggle-checkbox">
<label for="nav-toggle" class="nav-toggle-label"><span>Menu</span></label>
<nav class="nav-panel">
<a href="/app/books">Books</a>
<details class="nav-group"><summary>Accounts</summary><div class="nav-group-items">
<a href="/app/accounts">Accounts</a>
<a href="/app/journal">Journal</a>
</div></details>
<details class="nav-group"><summary>Business</summary><div class="nav-group-items">
<a href="/app/invoices">Invoices</a>
<a href="/app/customers">Customers</a>
<a href="/app/jobs">Jobs</a>
<a href="/app/employees">Employees</a>
<a href="/app/bills">Bills</a>
<a href="/app/vendors">Vendors</a>
<a href="/app/billing-terms">Billing terms</a>
<a href="/app/tax-tables">Tax tables</a>
<a href="/app/receipts">Receipts</a>
</div></details>
<details class="nav-group"><summary>Reports</summary><div class="nav-group-items">
<a href="/app/reports">Reports</a>
<a href="/app/reports/saved">Saved reports</a>
<a href="/app/reports/multicolumn">Multicolumn report</a>
<a href="/app/budgets">Budgets</a>
</div></details>
<details class="nav-group"><summary>Tools</summary><div class="nav-group-items">
<a href="/app/scheduled">Scheduled</a>
<a href="/app/prices">Prices</a>
<a href="/app/prices/convert">Convert money</a>
<a href="/app/securities">Securities</a>
<a href="/app/tools/calculator">Financial calculator</a>
<a href="/app/tools/loan">Loan calculator</a>
<a href="/app/tools/close-book">Close Book</a>
</div></details>
<details class="nav-group"><summary>Settings</summary><div class="nav-group-items">
<a href="/app/settings">Settings</a>
<a href="/app/vault/setup">Backup vault</a>
<a href="/app/audit">Audit</a>
</div></details>
<details class="nav-group"><summary>Connect AI</summary><div class="nav-group-items">
<button type="button" class="nav-ai-link" popovertarget="ai-popover-claude">Claude</button>
<button type="button" class="nav-ai-link" popovertarget="ai-popover-chatgpt">ChatGPT</button>
<button type="button" class="nav-ai-link" popovertarget="ai-popover-gemini">Gemini</button>
</div></details>
<a href="/app/help">Help</a>
</nav>
</header>
<div id="ai-popover-claude" popover class="ai-popover">
<h2>Connect Claude</h2>
<ol>
<li>In Claude, open <strong>Settings → Connectors</strong>.</li>
<li>Choose <strong>Add custom connector</strong>, name it Saldima, and enter <code>${escapeHtml(mcpUrl)}</code>.</li>
<li>Click <strong>Connect</strong>. When Saldima asks, sign in, enter your 6-digit code and click <strong>Approve</strong>.</li>
</ol>
<p><a href="/app/help/connect-ai#claude">Step-by-step guide</a> · <a href="https://claude.ai" target="_blank" rel="noopener noreferrer">Open claude.ai →</a></p>
<button type="button" class="secondary" popovertarget="ai-popover-claude" popovertargetaction="hide">Close</button>
</div>
<div id="ai-popover-chatgpt" popover class="ai-popover">
<h2>Connect ChatGPT</h2>
<ol>
<li>In ChatGPT, open <strong>Settings → Apps &amp; Connectors</strong>. If you can't add your own, turn on <strong>Developer mode</strong> under Advanced settings.</li>
<li>Choose <strong>Create</strong>, name it Saldima, enter <code>${escapeHtml(mcpUrl)}</code> and choose OAuth.</li>
<li>When Saldima asks, sign in, enter your 6-digit code and click <strong>Approve</strong>.</li>
</ol>
<p><a href="/app/help/connect-ai#chatgpt">Step-by-step guide</a> · <a href="https://chatgpt.com" target="_blank" rel="noopener noreferrer">Open chatgpt.com →</a></p>
<button type="button" class="secondary" popovertarget="ai-popover-chatgpt" popovertargetaction="hide">Close</button>
</div>
<div id="ai-popover-gemini" popover class="ai-popover">
<h2>Connect Gemini</h2>
<ol>
<li>In Gemini, open <strong>Settings → Connected apps</strong>.</li>
<li>Connect a custom third-party MCP server.</li>
<li>Enter <code>${escapeHtml(mcpUrl)}</code> and confirm you trust this server.</li>
</ol>
<p><a href="https://gemini.google.com" target="_blank" rel="noopener noreferrer">Open gemini.google.com →</a></p>
<button type="button" class="secondary" popovertarget="ai-popover-gemini" popovertargetaction="hide">Close</button>
</div>
${this.billingBanner()}
${body}
<footer class="appfoot"><a href="https://github.com/johnarleyburns/saldima">Source code</a> · AGPL-3.0-only · <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></footer>`,
      { narrow: false, htmx: options.htmx ?? false },
    );
  }

  /**
   * True once this owner has dismissed the one-time "New here?" nudge on
   * the Books page (see `booksPage`/`dismissOnboardingNudge`). A brand-new
   * book is never actually empty -- it's seeded from the owner's chosen
   * template -- so the gap this closes isn't "no accounts to show", it's
   * that nothing after first sign-in points a new owner at importing their
   * real file or at the Accounts/Journal pages to start using their own.
   */
  private hasDismissedOnboardingNudge(userId: string): boolean {
    const row = this.rows<{ onboarding_dismissed_at: string | null }>(
      "SELECT onboarding_dismissed_at FROM gcw_users WHERE id = ? LIMIT 1",
      userId,
    )[0];
    return Boolean(row?.onboarding_dismissed_at);
  }

  private async dismissOnboardingNudge(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    this.sql.exec(
      "UPDATE gcw_users SET onboarding_dismissed_at = ? WHERE id = ?",
      nowIso(),
      session.user_id,
    );
    return c.redirect("/app/books");
  }

  private async booksPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const activeId = c.get("bookId");
    const books = this.bookRows();
    const nudge = this.hasDismissedOnboardingNudge(session.user_id)
      ? ""
      : `<div class="card" id="first-run-nudge" style="margin-bottom:1rem">
<h2 style="margin-top:0">New here?</h2>
<p class="muted">Each book starts with a few sample accounts from the template you picked. <a href="/app/import">Import your existing GnuCash file</a> to bring in your real data, or just start using your own in <a href="/app/accounts">Accounts</a> and recording transactions in the <a href="/app/journal">Journal</a>.</p>
<form method="post" action="/app/onboarding/dismiss"><button type="submit" class="secondary">Got it, don't show this again</button></form>
</div>`;
    const rows = books
      .map((book) => {
        const active = book.id === activeId;
        return `<li class="card" style="margin-bottom:1rem" data-book-id="${escapeHtml(book.id)}">
<strong>${escapeHtml(book.name)}</strong>${active ? ` <span class="chip">Active</span>` : ""}
<p class="muted">${escapeHtml(templateLabel(book.template_id))} · ${escapeHtml(book.currency)} · created ${escapeHtml(book.created_at.slice(0, 10))}</p>
<div class="actions">
<form method="post" action="/app/books/${escapeHtml(book.id)}/select"><button type="submit" class="secondary">Select</button></form>
${
  books.length > 1
    ? `<a class="button danger" href="/app/books/${escapeHtml(book.id)}/delete/confirm">Delete</a>`
    : ""
}
</div>
</li>`;
      })
      .join("");
    return c.html(
      this.appPage(
        c,
        "Books",
        `<h1>Books</h1>
<p class="muted">Each book is one company, like a GnuCash file. Importing or exporting touches only the active company.</p>
${nudge}
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<ul style="list-style:none;padding:0">${rows}</ul>
<div class="card form-card">
<h2 style="margin-top:0">New Book</h2>
<form method="post" action="/app/books">
<label for="book-name">Book name</label>
<input id="book-name" name="name" type="text" required maxlength="200">
<label for="book-template">Chart of accounts</label>
<select id="book-template" name="template">
${TEMPLATE_IDS.map((id) => `<option value="${id}">${escapeHtml(templateById(id).name)}</option>`).join("")}
</select>
<label for="book-currency">Currency</label>
<select id="book-currency" name="currency">
${BOOK_CURRENCIES.map((code) => `<option value="${code}">${code}</option>`).join("")}
</select>
<button type="submit">Create book</button>
</form>
</div>`,
      ),
      200,
    );
  }

  private async createBook(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const validated = validateBookInput(
      formValue(body, "name"),
      formValue(body, "template"),
      formValue(body, "currency"),
    );
    if ("error" in validated) return this.booksPage(c, validated.error);
    const book = await this.insertBook(
      validated.name,
      validated.template,
      validated.currency,
    );
    this.logAudit(
      book.id,
      this.actorForSession(session),
      "create_book",
      `Created book "${book.name}"`,
      book.id,
    );
    const secure = new URL(c.req.url).protocol === "https:";
    c.header("Set-Cookie", bookCookie(book.id, secure));
    return c.redirect("/app/accounts");
  }

  private async selectBook(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const id = c.req.param("id") ?? "";
    if (!id || !this.bookById(id)) return c.text("Company not found", 404);
    const secure = new URL(c.req.url).protocol === "https:";
    c.header("Set-Cookie", bookCookie(id, secure));
    return c.redirect("/app/accounts");
  }

  private async renameBook(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const id = c.req.param("id") ?? "";
    const existing = id ? this.bookById(id) : null;
    if (!id || !existing) return c.text("Company not found", 404);
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    if (!name || name.length > 200) {
      return this.booksPage(c, "Enter a book name.");
    }
    this.sql.exec("UPDATE gcw_books SET name = ? WHERE id = ?", name, id);
    this.logAudit(
      id,
      this.actorForSession(session),
      "rename_book",
      `Renamed book "${existing.name}" to "${name}"`,
      id,
    );
    return c.redirect("/app/settings");
  }

  /**
   * Deleting a company permanently destroys its accounts, transactions and
   * bank links -- there's no confirmation on the Books list itself, just a
   * link to this page, so a stray click never deletes anything by itself.
   */
  private async confirmDeleteBookPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const id = c.req.param("id") ?? "";
    const book = id ? this.bookById(id) : null;
    if (!id || !book) return c.text("Company not found", 404);
    // Deleting your only company is never useful; the Books list already
    // hides the Delete link in that case, but guard the direct URL too.
    if (this.bookCount() <= 1) return c.redirect("/app/books");
    return c.html(
      this.appPage(
        c,
        "Delete book",
        `<h1>Delete &quot;${escapeHtml(book.name)}&quot;?</h1>
<p class="error">This permanently deletes this company's accounts, transactions, bank links and any imported statements. It cannot be undone.</p>
<div class="actions">
<form method="post" action="/app/books/${escapeHtml(id)}/delete"><button type="submit" class="danger">Yes, delete this company</button></form>
<a class="button secondary" href="/app/books">Cancel</a>
</div>`,
      ),
      200,
    );
  }

  private async deleteBook(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const id = c.req.param("id") ?? "";
    const book = id ? this.bookById(id) : null;
    if (!id || !book) return c.text("Company not found", 404);
    if (this.bookCount() <= 1) {
      return c.text("Keep at least one company.", 409);
    }
    await this.store.delete(id);
    deleteBook(this.sql, id);
    this.logAudit(
      id,
      this.actorForSession(session),
      "delete_book",
      `Deleted book "${book.name}"`,
      id,
    );
    if (c.get("bookId") === id) {
      const secure = new URL(c.req.url).protocol === "https:";
      c.header("Set-Cookie", clearedBookCookie(secure));
    }
    return c.redirect("/app/books");
  }

  private async settingsPage(
    c: BookContext,
    passwordError = "",
    passwordNotice = "",
    billingError = "",
    status: 200 | 409 | 502 | 503 = 200,
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const user = this.userById(session.user_id);
    if (!user) return c.redirect("/app/login");
    const book = this.activeBook(c);
    return c.html(
      this.appPage(
        c,
        "Settings",
        `<h1>Settings</h1>
<p class="muted">Book ${escapeHtml(c.get("tenantId"))}</p>
<p>Signed in as <strong>${escapeHtml(user.email)}</strong> (${escapeHtml(user.role)}).</p>
<p>Active company: <strong>${escapeHtml(book.name)}</strong> · ${escapeHtml(templateLabel(book.template_id))} · ${escapeHtml(book.currency)}</p>
<form method="post" action="/app/books/${escapeHtml(book.id)}/rename" class="card form-card">
<label for="book-name">Rename company</label>
<input id="book-name" name="name" type="text" required maxlength="200" value="${escapeHtml(book.name)}">
<button type="submit" class="secondary">Rename company</button>
</form>
${this.billingSection(billingError)}
<p><a href="/app/settings/versions">Backups and version history</a></p>
<p><a href="/app/settings/bank-accounts">Linked bank accounts</a></p>
<p><a href="/app/settings/mcp-connections">MCP connections</a></p>
<p>Two-factor authentication is enabled.</p>
<form method="post" action="/app/settings/password" class="card form-card" autocomplete="off">
<h2>Change password</h2>
${passwordError ? `<p class="error">${escapeHtml(passwordError)}</p>` : ""}
${passwordNotice ? `<p class="notice">${escapeHtml(passwordNotice)}</p>` : ""}
<label for="current-password">Current password</label>
<input id="current-password" name="current_password" type="password" autocomplete="current-password" required>
<label for="new-password">New password (at least ${MIN_PASSWORD_LENGTH} characters)</label>
<input id="new-password" name="new_password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required>
<label for="confirm-password">Confirm new password</label>
<input id="confirm-password" name="confirm_password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required>
<p class="muted">Changing your password signs out every other session on this account -- this one stays signed in.</p>
<button type="submit" class="secondary">Change password</button>
</form>
<form method="post" action="/app/logout" class="form-card"><button type="submit">Sign out</button></form>`,
      ),
      status,
    );
  }

  /**
   * Requires the account's current password (re-checked here even though
   * the request is already behind a TOTP-verified session -- never trust
   * the session alone for a credential change) and a new password that
   * meets the exact same rule `setup()` enforces (`MIN_PASSWORD_LENGTH`,
   * `hashPassword`'s own PBKDF2 format -- no separate, drifting
   * implementation). On success, every *other* session for this account is
   * evicted (`deleteOtherSessions`) -- the real security payoff of a
   * password change: it actually ends anyone else's access gained under
   * the old password, not just the session making the change.
   */
  private async changePassword(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const user = this.userById(session.user_id);
    if (!user) return c.redirect("/app/login");

    const body = await c.req.parseBody();
    const currentPassword = formValue(body, "current_password");
    const newPassword = formValue(body, "new_password");
    const confirmPassword = formValue(body, "confirm_password");

    if (!(await verifyPassword(currentPassword, user.password_hash))) {
      return this.settingsPage(c, "Your current password is incorrect.");
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      return this.settingsPage(
        c,
        `Use at least ${MIN_PASSWORD_LENGTH} characters for the new password.`,
      );
    }
    if (newPassword !== confirmPassword) {
      return this.settingsPage(c, "New password and confirmation don't match.");
    }
    if (newPassword === currentPassword) {
      return this.settingsPage(
        c,
        "Choose a new password different from the current one.",
      );
    }

    setUserPasswordHash(this.sql, user.id, await hashPassword(newPassword));
    deleteOtherSessions(this.sql, user.id, session.token_hash);
    this.logAudit(
      c.get("bookId"),
      this.actorForSession(session),
      "change_password",
      "Changed account password; signed out every other session",
      null,
    );
    return this.settingsPage(
      c,
      "",
      "Password changed. Every other session on this account has been signed out.",
    );
  }

  /**
   * Every approved MCP connection for this tenant: one row per
   * (client, user) pair that currently has a live `gcw_oauth_tokens` row,
   * joined to `gcw_oauth_clients` for the human-readable name DCR
   * registered. Grouped (not one row per token) because a client the owner
   * re-approved before its previous token was ever refreshed to rotation
   * can briefly hold two live rows for the same connection -- the owner
   * sees and revokes one connection, not an implementation detail.
   */
  private mcpConnections(): McpConnectionRow[] {
    return this.rows<McpConnectionRow>(
      `SELECT t.client_id AS client_id, c.client_name AS client_name, t.user_id AS user_id,
              MIN(t.first_granted_at) AS first_granted_at, MAX(t.last_used_at) AS last_used_at
       FROM gcw_oauth_tokens t
       JOIN gcw_oauth_clients c ON c.client_id = t.client_id
       GROUP BY t.client_id, t.user_id
       ORDER BY first_granted_at DESC`,
    );
  }

  private async mcpConnectionsPage(c: BookContext, notice = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");

    const connections = this.mcpConnections();
    const rows = connections.length
      ? connections
          .map(
            (conn) => `<tr>
<td>${escapeHtml(conn.client_name)}</td>
<td>${escapeHtml(conn.first_granted_at)}</td>
<td>${conn.last_used_at ? escapeHtml(conn.last_used_at) : "Never"}</td>
<td><form method="post" action="/app/settings/mcp-connections/${encodeURIComponent(conn.client_id)}/revoke">
<input type="hidden" name="user_id" value="${escapeHtml(conn.user_id)}">
<button type="submit" class="danger">Revoke</button>
</form></td>
</tr>`,
          )
          .join("")
      : `<tr><td colspan="4">No MCP connections are currently approved.</td></tr>`;

    return c.html(
      this.appPage(
        c,
        "MCP connections",
        `<h1>MCP connections</h1>
<p class="muted">Every AI assistant or tool currently approved to access this book over MCP. Revoking a connection immediately and permanently invalidates its access -- it must be reconnected and re-approved from scratch to regain access.</p>
${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ""}
<table>
<thead><tr><th>Connection</th><th>Approved</th><th>Last used</th><th></th></tr></thead>
<tbody>${rows}</tbody>
</table>
<p><a href="/app/settings">Back to settings</a></p>`,
      ),
      200,
    );
  }

  /**
   * Really, permanently revokes one MCP connection: deletes every live
   * access/refresh token row this tenant issued to `clientId` for
   * `user_id`, so the very next `/mcp` call (or `/oauth/token` refresh
   * attempt) bearing the old access token -- or old refresh token -- gets a
   * real 401 (`oauthBearerChallenge`) or `invalid_grant`, not merely
   * disappears from this list. There is no soft "revoked" flag to forget
   * to check elsewhere: the row is simply gone, and every lookup this app
   * does against `gcw_oauth_tokens` already treats a missing row as
   * unauthenticated.
   */
  private async revokeMcpConnection(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");

    const clientId = c.req.param("clientId") ?? "";
    const body = await c.req.parseBody();
    const userId = formValue(body, "user_id");
    if (!clientId || !userId) return c.text("Not found", 404);

    const client = this.oauthClientById(clientId);
    deleteOauthTokensForClient(this.sql, clientId, userId);
    this.logAudit(
      c.get("bookId"),
      this.actorForSession(session),
      "revoke_mcp_connection",
      `Revoked MCP connection "${client?.client_name ?? clientId}"`,
      null,
    );
    return this.mcpConnectionsPage(c, "Connection revoked.");
  }

  /**
   * Zero-knowledge vault, Milestone 1 (issue #88): the page itself is
   * just a mount point (`#vault-app`) -- `apps/web/src/client/vault.ts`
   * builds the actual setup/backup/verify UI and does every crypto
   * operation in the browser. This handler never sees a passphrase, a
   * recovery code, or a key.
   *
   * The copy below deliberately does not lead with "zero-knowledge" as an
   * unqualified claim about the product (see `docs/architecture/
   * TECHNICAL-DESIGN.md` §8.2: "Do not market the system as 'zero
   * knowledge' without explaining what that does and doesn't cover").
   * This backup is genuinely zero-knowledge, but day-to-day use of the
   * rest of the app -- opening this book, entering transactions, every
   * other save -- still runs on server-held-key encryption (see
   * `README.md`'s "Encryption" section), so the page says both halves of
   * that explicitly rather than implying the whole app works this way.
   */
  private async vaultSetupPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    return c.html(
      this.appPage(
        c,
        "Backup vault",
        `<h1>Backup vault</h1>
<p class="muted">An optional, separate backup of this book. Setup and encryption happen entirely in your browser: Saldima's servers store and return only the encrypted result -- never your passphrase, your key, or your recovery code. That is genuinely zero-knowledge encryption, for this backup only.</p>
<p class="muted">It does not change how the rest of the app works. Opening this book, entering transactions, and every other save here still go through Saldima's servers, which can read the book's contents while handling those requests. Use this vault to keep an extra copy only you can unlock, not as your way of editing day to day.</p>
<p class="muted">If you lose both your passphrase and your recovery code, this backup cannot be recovered -- by design.</p>
<div id="vault-app" data-book-id="${escapeHtml(bookId)}">Loading…</div>
<script type="module" src="/vault.js"></script>`,
      ),
      200,
    );
  }

  /**
   * Opaque storage for the wrapped-DEK key envelope -- never read or
   * written by anything but the client bundle. See `vault-store.ts`.
   */
  private async vaultGetKeys(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (session?.totp_verified !== 1) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const json = await this.vault.loadKeyEnvelope(c.get("bookId"));
    if (!json) return c.json({ error: "not_found" }, 404);
    return c.text(json, 200, { "content-type": "application/json" });
  }

  private async vaultPutKeys(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (session?.totp_verified !== 1) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    await this.vault.saveKeyEnvelope(c.get("bookId"), new TextDecoder().decode(bytes));
    return c.json({ ok: true });
  }

  /** Opaque storage for one encrypted book snapshot. See `vault-store.ts`. */
  private async vaultGetSnapshot(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (session?.totp_verified !== 1) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const bytes = await this.vault.loadSnapshot(
      c.get("bookId"),
      c.req.param("id") ?? "",
    );
    if (!bytes) return c.json({ error: "not_found" }, 404);
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    return new Response(copy, {
      headers: { "content-type": "application/octet-stream" },
    });
  }

  private async vaultPutSnapshot(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (session?.totp_verified !== 1) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    await this.vault.saveSnapshot(c.get("bookId"), c.req.param("id") ?? "", bytes);
    return c.json({ ok: true });
  }

  /**
   * Plumbing-only check that the first-ever client-side JS bundle in this
   * repo (`apps/web/src/client/vault.ts`, built by `pnpm build:client` into
   * `apps/web/static/vault.js` and served by Workers Assets) actually
   * loads and runs in a real browser. Kept alongside the real vault page
   * above as a minimal smoke check of the bundle/static-serving plumbing
   * itself (issue #88, Workstream 2).
   */
  private async vaultBundleCheckPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    return c.html(
      this.appPage(
        c,
        "Vault bundle check",
        `<h1>Vault bundle check</h1>
<p>Client bundle status: <strong data-vault-bundle-status>pending</strong></p>
<script type="module" src="/vault.js"></script>`,
      ),
      200,
    );
  }

  /**
   * Every save writes a new encrypted R2 object rather than overwriting, so
   * this lists the real history of a book and lets the owner roll back to
   * any of them if the current version looks wrong or corrupted.
   */
  private async versionsPage(c: BookContext, notice = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const versions = await this.store.versions(bookId);
    const rows = versions
      .map((version, index) => {
        const label = index === 0 ? ' <span class="chip">Current</span>' : "";
        return `<li class="card" style="margin-bottom:0.5rem">
<span>${escapeHtml(version.timestamp)}</span>${label}
${
  index === 0
    ? ""
    : `<div class="actions"><form method="post" action="/app/settings/versions/${escapeHtml(encodeURIComponent(version.id))}/restore">
<button type="submit" class="secondary">Restore this version</button>
</form></div>`
}
</li>`;
      })
      .join("");
    return c.html(
      this.appPage(
        c,
        "Backups and version history",
        `<h1>Backups and version history</h1>
<p class="muted">Every save keeps the version before it. Restoring copies an old version back as the newest one -- nothing is deleted, so you can always change your mind again.</p>
${notice ? `<p class="muted">${escapeHtml(notice)}</p>` : ""}
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No versions yet.</p>`}</ul>
<p><a href="/app/settings">Back to settings</a></p>`,
      ),
      200,
    );
  }

  private async restoreVersion(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = decodeURIComponent(c.req.param("id") ?? "");
    const restored = await this.store.restore(bookId, id, nowIso());
    if (!restored) return c.text("That version no longer exists", 404);
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "restore_version",
      `Restored book to version ${id}`,
      id,
    );
    return c.redirect("/app/settings/versions");
  }

  // MARK: - Bank-account linking (SimpleFIN)

  private bankLinksForBook(bookId: string): BankLink[] {
    return this.rows<{
      id: string;
      book_id: string;
      connection_id: string;
      simplefin_account_id: string;
      simplefin_account_name: string;
      target_account_guid: string;
      last_synced_at: string | null;
      earliest_synced_at: string | null;
      created_at: string;
    }>(
      `SELECT id, book_id, connection_id, simplefin_account_id, simplefin_account_name,
              target_account_guid, last_synced_at, earliest_synced_at, created_at
       FROM gcw_bank_links WHERE book_id = ? ORDER BY created_at ASC`,
      bookId,
    ).map((row) => ({
      id: row.id,
      bookId: row.book_id,
      connectionId: row.connection_id,
      simplefinAccountId: row.simplefin_account_id,
      simplefinAccountName: row.simplefin_account_name,
      targetAccountGuid: row.target_account_guid,
      lastSyncedAt: row.last_synced_at,
      earliestSyncedAt: row.earliest_synced_at,
      createdAt: row.created_at,
    }));
  }

  /** BANK-type accounts only, same visibility rules as a statement import target. */
  private async bankLinkTargetAccounts(bookId: string): Promise<AccountRow[]> {
    const accounts = await this.importAccounts(bookId);
    return accounts.filter((account) =>
      SIMPLEFIN_TARGET_TYPES.has(account.account_type),
    );
  }

  private async bankAccountsPage(
    c: BookContext,
    notice = "",
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const links = this.bankLinksForBook(bookId);
    const rows = await Promise.all(
      links.map(async (link) => {
        const target = await this.accountByGuid(link.targetAccountGuid, bookId);
        return `<li class="card" id="bank-link-${escapeHtml(link.id)}" style="margin-bottom:1rem" data-link-id="${escapeHtml(link.id)}">
<strong>${escapeHtml(link.simplefinAccountName)}</strong> &rarr; ${escapeHtml(target?.name ?? "(account removed)")}
<p class="muted">Linked on: ${escapeHtml(link.createdAt.slice(0, 10))}</p>
<p class="muted">Last synced: ${link.lastSyncedAt ? escapeHtml(link.lastSyncedAt) : "Never"}</p>
<p class="muted">History available back to: ${link.earliestSyncedAt ? escapeHtml(link.earliestSyncedAt) : "Not yet pulled"}</p>
<form method="post" action="/app/settings/bank-accounts/${escapeHtml(link.id)}/sync"><button type="submit">Sync now</button></form>
<p><a class="button secondary" href="/app/settings/bank-accounts/${escapeHtml(link.id)}/backfill">Backfill&hellip;</a></p>
<form method="post" action="/app/settings/bank-accounts/${escapeHtml(link.id)}/delete"><button type="submit" class="danger">Unlink</button></form>
</li>`;
      }),
    );
    return c.html(
      this.appPage(
        c,
        "Linked bank accounts",
        `<h1>Linked bank accounts</h1>
<p class="muted">SimpleFIN is a separate bank-connectivity service, not part of Saldima: you sign up and pay SimpleFIN directly (a few dollars a month) to connect your real bank login there, then give Saldima a one-time Setup Token so it can pull in your transactions. Only bank accounts can be linked this way right now, not credit cards. Syncing is always something you tap below; nothing syncs automatically.</p>
${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ""}
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${
  rows.length === 0
    ? `<p class="muted">No bank accounts linked yet.</p>`
    : // Each row here is a rich, multi-element card (name, "Last synced" text,
      // a Sync form, a Backfill link, an Unlink form) -- not the simple
      // two-span name/amount row `.journal li`'s
      // `display: flex; justify-content: space-between` is meant for (see
      // real journal/split rows elsewhere in this file). The same plain,
      // unstyled list every other rich `<li class="card">` list in this file
      // uses (books, customers, vendors, invoices, bills, receipts) lets each
      // card's children stack normally instead of being forced into one
      // unwrapped flex row that squashes text into narrow columns and pushes
      // trailing buttons off screen on a real phone width.
      `<ul style="list-style:none;padding:0">${rows.join("")}</ul>`
}
<p><a href="/app/settings/bank-accounts/new">Link a bank account</a></p>
<p><a href="/app/settings">Back to settings</a></p>`,
      ),
      200,
    );
  }

  private async newBankAccountPage(
    c: BookContext,
    error = "",
    preselectGuid = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const targets = await this.bankLinkTargetAccounts(bookId);
    const preselectAccount = targets.find((account) => account.guid === preselectGuid);
    const preselectPath = preselectAccount
      ? (accountRowPaths(await this.visibleAccountRows(bookId)).get(
          preselectAccount.guid,
        ) ?? preselectAccount.name)
      : "";
    return c.html(
      this.appPage(
        c,
        "Link a bank account",
        `<h1>Link a bank account</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${
  targets.length === 0
    ? `<p class="error">Add a bank account first, so there's somewhere to link it to.</p>
<p><a href="/app/accounts/new">Add account</a></p>`
    : `${preselectAccount ? `<p class="muted">Linking to <strong>${escapeHtml(preselectPath)}</strong>.</p>` : ""}
<p class="muted">Don't have a Setup Token yet? Go to <a href="https://bridge.simplefin.org" target="_blank" rel="noopener noreferrer">SimpleFIN Bridge</a>, sign up (a few dollars a month) or sign in, connect your bank there, then generate a one-time Setup Token and come back and paste it below.</p>
<p class="muted">A Setup Token can only be claimed once, so if you've already used this one elsewhere, generate a new one at SimpleFIN Bridge first.</p>
<form method="post" action="/app/settings/bank-accounts/new" class="form-card">
${preselectAccount ? `<input type="hidden" name="preselect_target" value="${escapeHtml(preselectAccount.guid)}">` : ""}
<label for="setup-token">Setup token</label>
<textarea id="setup-token" name="setup_token" rows="3" required></textarea>
<button type="submit">Claim setup token</button>
</form>`
}
<p><a href="/app/settings/bank-accounts">Back to linked bank accounts</a></p>`,
      ),
      200,
    );
  }

  private async pickBankAccountPage(
    c: BookContext,
    connectionId: string,
    accounts: readonly SimplefinAccount[],
    error = "",
    preselectGuid = "",
  ): Promise<Response> {
    const bookId = c.get("bookId");
    const targets = await this.bankLinkTargetAccounts(bookId);
    const targetPaths = accountRowPaths(await this.visibleAccountRows(bookId));
    const targetOptions = targets
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}"${account.guid === preselectGuid ? " selected" : ""}>${escapeHtml(targetPaths.get(account.guid) ?? account.name)}</option>`,
      )
      .join("");
    const rows = accounts
      .map(
        (account) => `<li class="card form-card" style="margin-bottom:1rem">
<strong>${escapeHtml(account.name)}</strong>
<form method="post" action="/app/settings/bank-accounts/new">
<input type="hidden" name="connection_id" value="${escapeHtml(connectionId)}">
<input type="hidden" name="simplefin_account_id" value="${escapeHtml(account.id)}">
<input type="hidden" name="simplefin_account_name" value="${escapeHtml(account.name)}">
<label for="target-${escapeHtml(account.id)}">Saldima account</label>
<select id="target-${escapeHtml(account.id)}" name="target_account" required>
<option value="">Choose a bank account</option>
${targetOptions}
</select>
<button type="submit">Link this account</button>
</form>
</li>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Choose an account",
        `<h1>Choose an account to link</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${
  targets.length === 0
    ? `<p class="error">Add a bank account first.</p><p><a href="/app/accounts/new">Add account</a></p>`
    : accounts.length === 0
      ? `<p class="muted">SimpleFIN returned no accounts for this connection.</p>`
      : // Same rich-card-list fix as bankAccountsPage above: this `<li>`
        // holds a name plus a whole form (label, select, button), not a
        // simple two-span row -- `.journal li`'s flex row would squash it.
        `<ul style="list-style:none;padding:0">${rows}</ul>`
}
<p><a href="/app/settings/bank-accounts">Back to linked bank accounts</a></p>`,
      ),
      200,
    );
  }

  /**
   * Relaxes `packages/importers`' SimpleFIN SSRF guard (https-only,
   * no private/loopback/link-local targets) only for `ENVIRONMENT ===
   * "local"` -- never `dev`/`staging`/`production`. Local dev and this
   * repo's own e2e suite routinely stand a real loopback HTTP server in
   * for a SimpleFIN bridge (see `e2e/bank-link-sync.spec.ts`'s own doc
   * comment for why: there's no injectable `FETCH` port reachable from a
   * real `wrangler dev` process the way there is in the Vitest/workerd
   * suites), which the guard would otherwise correctly reject.
   */
  private allowInsecureSimplefinTargets(): boolean {
    return this.env.ENVIRONMENT === "local";
  }

  private async claimOrLinkBankAccount(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = (await c.req.parseBody()) as Record<string, unknown>;
    const connectionId = formValue(body, "connection_id");
    if (connectionId) {
      return this.linkBankAccount(c, c.get("bookId"), connectionId, body, session);
    }
    return this.claimBankSetupToken(c, body);
  }

  /**
   * Claims a one-time Setup Token right now (SimpleFIN invalidates it on
   * first claim, so there is no "try again with the same token" path),
   * stores the resulting Access URL encrypted at rest, then lists the
   * accounts it covers so the user can pick which ones to link. This is
   * the only place besides `syncBankAccount` (added with the sync-now
   * route) that ever talks to SimpleFIN, and only because a logged-in
   * user is actively submitting this form right now.
   */
  private async claimBankSetupToken(
    c: BookContext,
    body: Record<string, unknown>,
  ): Promise<Response> {
    const setupToken = formValue(body, "setup_token").trim();
    // Carries the account the owner started from (via the "Link bank
    // account" action on that account's own page, which passes `?target=`
    // through to this form as a hidden field) all the way to the account
    // picker below, so it arrives pre-selected instead of making the owner
    // find the same account again in a dropdown.
    const preselectGuid = formValue(body, "preselect_target");
    if (!setupToken) {
      return this.newBankAccountPage(c, "Paste a setup token.", preselectGuid);
    }
    const targets = await this.bankLinkTargetAccounts(c.get("bookId"));
    if (targets.length === 0) {
      // Checked before claiming: SimpleFIN setup tokens are one-time-claim
      // only, so there is no point spending the user's token on a
      // connection that has nowhere to link to yet. newBankAccountPage
      // renders its own "Add a bank account first" guidance for this case.
      return this.newBankAccountPage(c, "", preselectGuid);
    }
    const fetchImpl = c.env.FETCH ?? fetch;
    let accessUrl: string;
    try {
      accessUrl = await claimSetupToken(
        fetchImpl,
        setupToken,
        this.allowInsecureSimplefinTargets(),
      );
    } catch (error) {
      const message =
        error instanceof SimplefinError
          ? error.message
          : "That setup token could not be read.";
      return this.newBankAccountPage(
        c,
        `That setup token could not be claimed: ${message}`,
        preselectGuid,
      );
    }
    let accounts: readonly SimplefinAccount[];
    try {
      accounts = (
        await fetchSimplefinAccounts(
          fetchImpl,
          accessUrl,
          undefined,
          undefined,
          this.allowInsecureSimplefinTargets(),
        )
      ).accounts;
    } catch (error) {
      console.error(
        "simplefin_accounts_list_failed",
        error instanceof Error ? error.message : String(error),
      );
      const detail =
        error instanceof SimplefinError ? error.message : "an unexpected error";
      return this.newBankAccountPage(
        c,
        `The setup token was claimed, but its accounts could not be listed (${detail}). Try again with a new setup token.`,
        preselectGuid,
      );
    }
    const encryptedAccessUrl = await encryptSimplefinAccessUrl(
      this.env.MASTER_KEY ?? "",
      this.state.id.toString(),
      accessUrl,
    );
    const connectionId = newGuid();
    insertSimplefinConnection(this.sql, {
      id: connectionId,
      encryptedAccessUrl,
      createdAt: nowIso(),
    });
    return this.pickBankAccountPage(c, connectionId, accounts, "", preselectGuid);
  }

  private async linkBankAccount(
    c: BookContext,
    bookId: string,
    connectionId: string,
    body: Record<string, unknown>,
    session: SessionRow,
  ): Promise<Response> {
    const simplefinAccountId = formValue(body, "simplefin_account_id");
    const simplefinAccountName = formValue(body, "simplefin_account_name");
    const targetGuid = formValue(body, "target_account");
    const target = targetGuid ? await this.accountByGuid(targetGuid, bookId) : null;
    if (
      !simplefinAccountId ||
      !target ||
      target.placeholder ||
      target.hidden ||
      !SIMPLEFIN_TARGET_TYPES.has(target.account_type)
    ) {
      return this.pickBankAccountPage(
        c,
        connectionId,
        [
          {
            id: simplefinAccountId,
            name: simplefinAccountName || simplefinAccountId,
            balance: "0",
            transactions: [],
          },
        ],
        "Choose a bank account to link this SimpleFIN account to.",
      );
    }
    const linkId = newGuid();
    insertBankLink(this.sql, {
      id: linkId,
      bookId,
      connectionId,
      simplefinAccountId,
      simplefinAccountName,
      targetAccountGuid: target.guid,
      lastSyncedAt: null,
      earliestSyncedAt: null,
      createdAt: nowIso(),
    });
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_bank_link",
      `Linked bank account "${simplefinAccountName}" to "${target.name}"`,
      linkId,
    );
    return c.redirect("/app/settings/bank-accounts");
  }

  private simplefinConnectionById(id: string): SimplefinConnection | null {
    const row = this.rows<{
      id: string;
      encrypted_access_url: string;
      created_at: string;
    }>(
      "SELECT id, encrypted_access_url, created_at FROM gcw_simplefin_connections WHERE id = ? LIMIT 1",
      id,
    )[0];
    return row
      ? {
          id: row.id,
          encryptedAccessUrl: row.encrypted_access_url,
          createdAt: row.created_at,
        }
      : null;
  }

  /**
   * The only route that ever calls SimpleFIN for transactions, and only
   * because a logged-in user tapped "Sync now" on this exact request --
   * never scheduled, never a DO alarm, never a Cron Trigger. Computes the
   * normal incremental `start-date` (full first-sync lookback when
   * `lastSyncedAt` is still null, otherwise a 1-day overlap on top of it),
   * then hands off to `runBankLinkSync`, the one place that actually talks
   * to SimpleFIN and stages the result -- shared with `syncAllBankLinks`
   * below so both paths stage through the exact same `gcw_import_batches`
   * pipeline and so get the exact same duplicate detection at the
   * mapping/commit screen (`isLikelyDuplicate`, amount + date based against
   * this book's real posted history). Owner-directed history backfills
   * (reaching further back than this) are a separate page entirely -- see
   * `backfillNewPage` -- not a wider version of this same route.
   */
  private async syncBankAccountLink(c: BookContext): Promise<Response> {
    return this.resolveAndRunBankLinkSync(
      c,
      (link) => this.incrementalStartDateSeconds(link),
      "sync_bank_link",
      (name) => `Synced bank account "${name}"`,
    );
  }

  /** Shared link/target lookup for `sync`, then `runBankLinkSync`. */
  private async resolveAndRunBankLinkSync(
    c: BookContext,
    startDateSecondsFor: (link: BankLink) => number,
    auditAction: AuditAction,
    auditMessage: (accountName: string) => string,
  ): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const link = this.bankLinksForBook(bookId).find((row) => row.id === id);
    if (!link) return c.text("Bank link not found", 404);
    const target = await this.accountByGuid(link.targetAccountGuid, bookId);
    if (!target) {
      return this.bankAccountsPage(
        c,
        "",
        "That linked account no longer exists. Unlink and link a new one.",
      );
    }
    return this.runBankLinkSync(
      c,
      bookId,
      link,
      target,
      session,
      startDateSecondsFor(link),
      auditAction,
      auditMessage,
    );
  }

  /**
   * The one place that actually calls SimpleFIN for transactions and stages
   * the result into `gcw_import_batches` -- the exact same, unmodified
   * pipeline a file-based statement import uses, so a staged SimpleFIN batch
   * lands on the real mapping/preview/commit screen and gets the real
   * duplicate detection there (`isLikelyDuplicate` in
   * `importMappingPage`/`commitTransactions`, amount + date based against
   * this book's actual posted splits in the target account -- not a
   * SimpleFIN-specific or sync-specific mechanism, and not reimplemented
   * here). Every caller -- `syncBankAccountLink` (normal incremental sync)
   * and `syncAllBankLinks` (bulk "sync all linked bank accounts") below --
   * reaches SimpleFIN only through this one method, so there is exactly one
   * `start-date`-to-staged-batch code path and therefore exactly one dedup
   * mechanism for all of them to inherit: none of them can double-import a
   * transaction any differently than any other, since none of them import
   * anything at all -- they only ever stage, same as a QIF/CSV/OFX upload.
   * The dedicated Backfill page (`backfillNewPage`/`backfillStep`) is a
   * separate, calendar-month-at-a-time path that stages through the same
   * `gcw_import_batches` table but does not call this method -- see its own
   * doc comment for why.
   */
  /**
   * Fetches, maps and stages one SimpleFIN sync's transactions -- a chunked
   * backfill since the real incident that prompted it (see
   * `SIMPLEFIN_BACKFILL_CHUNK_DAYS` above): any `[startDateSeconds, now)`
   * window wider than a single request's safe width is walked backward
   * from "now" (or from this link's existing `earliestSyncedAt`, when
   * resuming -- see below) in sequential chunks, each landing in the exact
   * same `gcw_import_batches` staging row PR #156 built (never a second
   * pipeline): every chunk's rows accumulate into one payload, deduped by
   * SimpleFIN transaction id across chunks, and that one payload is
   * written durably after *each* chunk completes -- not only once the
   * whole call finishes -- so a later chunk's network error, the owner
   * navigating away, or a Worker timeout can never lose what already
   * landed. `earliestSyncedAt` (see `BankLink`) is persisted the same way,
   * advancing only to real, confirmed-covered history, same "only advance
   * on real progress" discipline PR #153 established for `lastSyncedAt`
   * below.
   *
   * Resuming: when `startDateSeconds` reaches further back than this
   * link's current `earliestSyncedAt`, only the remaining gap is fetched
   * -- the stretch from there up to "now" was already covered by an
   * earlier sync or backfill, so re-fetching it would waste requests (and
   * restart any cap-narrowing already learned from scratch). A click that
   * only reaches part of the requested range (the per-call chunk budget,
   * or a chunk that failed outright) returns `ok: true` with whatever was
   * really staged and a `warning` explaining it stopped early -- never
   * `ok: false` once at least one chunk has already landed, so progress
   * already made is never thrown away by treating the whole call as a
   * failure.
   */
  private async stageBankLinkSync(
    bookId: string,
    link: BankLink,
    target: AccountRow,
    startDateSeconds: number,
    fetchImpl: typeof fetch,
  ): Promise<BankLinkSyncOutcome> {
    const connection = this.simplefinConnectionById(link.connectionId);
    if (!connection) {
      return {
        ok: false,
        message: "That connection no longer exists. Unlink and relink.",
      };
    }
    let accessUrl: string;
    try {
      accessUrl = await decryptSimplefinAccessUrl(
        this.env.MASTER_KEY ?? "",
        this.state.id.toString(),
        connection.encryptedAccessUrl,
      );
    } catch {
      return {
        ok: false,
        message: "That connection's credential could not be read. Unlink and relink.",
      };
    }

    const nowSeconds = Math.floor(epochMs() / 1000);
    const targetStartSeconds = Math.max(0, Math.min(startDateSeconds, nowSeconds));
    const existingEarliestSeconds =
      link.earliestSyncedAt !== null
        ? Math.floor(epochMsOf(link.earliestSyncedAt) / 1000)
        : null;
    const resuming =
      existingEarliestSeconds !== null && targetStartSeconds < existingEarliestSeconds;
    // `+ 1` only on the live "now" boundary (never when resuming from a
    // previously-computed `earliestSyncedAt`, which needs no slack --
    // see below): SimpleFIN's `end-date` is exclusive ("before, but not
    // on"), but `nowSeconds` here and a transaction's own `posted` are
    // two independent reads of the real clock a few instructions apart.
    // Without this, a transaction posted in the exact same whole second
    // as this request falls exactly *on* that exclusive boundary and
    // silently drops out of the window -- confirmed directly against this
    // runtime: a same-second "Sync now" test flaked on exactly this.
    // Every other chunk boundary below is a plain computed number, not a
    // live clock reading, so it partitions cleanly with no such risk.
    const rangeEnd = resuming ? existingEarliestSeconds : nowSeconds + 1;

    const accumulatedRows: ImportRow[] = [];
    const seenReferences = new Set<string>();
    let batchId: string | null = null;
    let createdAt = "";
    let achievedEarliestSeconds = rangeEnd;
    let informationalWarning: string | undefined;
    let stoppedEarlyNote: string | undefined;
    let chunkDays = SIMPLEFIN_BACKFILL_CHUNK_DAYS;
    let cursor = rangeEnd;
    let chunksIssued = 0;

    while (cursor > targetStartSeconds) {
      if (chunksIssued >= SIMPLEFIN_BACKFILL_MAX_CHUNKS_PER_CALL) {
        stoppedEarlyNote = `Reached this sync's limit of ${SIMPLEFIN_BACKFILL_MAX_CHUNKS_PER_CALL} SimpleFIN requests for one click; pulled history back to ${isoInstantFromEpochSeconds(achievedEarliestSeconds)} so far. ${SIMPLEFIN_BACKFILL_CONTINUE_HINT}`;
        break;
      }
      chunksIssued += 1;
      const windowEnd = cursor;
      const windowStart = Math.max(targetStartSeconds, windowEnd - chunkDays * 86400);

      let fetched: SimplefinAccountsResult;
      try {
        fetched = await fetchSimplefinAccounts(
          fetchImpl,
          accessUrl,
          windowStart,
          windowEnd,
          this.allowInsecureSimplefinTargets(),
        );
      } catch (error) {
        console.error(
          "simplefin_sync_accounts_list_failed",
          error instanceof Error ? error.message : String(error),
        );
        if (batchId) {
          stoppedEarlyNote = `Could not reach SimpleFIN to continue the backfill (an unexpected error); pulled history back to ${isoInstantFromEpochSeconds(achievedEarliestSeconds)} so far. ${SIMPLEFIN_BACKFILL_CONTINUE_HINT}`;
          break;
        }
        const detail =
          error instanceof SimplefinError ? error.message : "an unexpected error";
        return {
          ok: false,
          message: `Could not reach SimpleFIN to sync right now (${detail}). Try again shortly.`,
        };
      }

      // The real, honest signal for "SimpleFIN returned less history than
      // asked for": the protocol's own `errlist` (simplefin.org/
      // protocol.html), scoped to this account (`accountId` matches) or
      // unscoped (a connection/general-level entry with no `accountId` at
      // all -- never one scoped to some *other* account on this same
      // connection, which isn't this link's problem to report).
      const relevantErrors = fetched.errlist.filter(
        (entry) =>
          entry.accountId === undefined || entry.accountId === link.simplefinAccountId,
      );
      if (relevantErrors.length > 0) {
        informationalWarning = `SimpleFIN reported while syncing "${link.simplefinAccountName}": ${relevantErrors
          .map((entry) => entry.msg)
          .join(" ")}`;
      }

      const account = fetched.accounts.find(
        (candidate) => candidate.id === link.simplefinAccountId,
      );
      if (!account) {
        if (batchId) {
          stoppedEarlyNote = `${informationalWarning ?? "SimpleFIN no longer lists that account for this connection."} Pulled history back to ${isoInstantFromEpochSeconds(achievedEarliestSeconds)} so far. ${SIMPLEFIN_BACKFILL_CONTINUE_HINT}`;
          break;
        }
        return {
          ok: false,
          message:
            informationalWarning ??
            "SimpleFIN no longer lists that account for this connection.",
        };
      }

      let rows: ImportRow[];
      try {
        rows = mapSimplefinTransactionsToImportRows(account);
      } catch (error) {
        console.error(
          "simplefin_sync_transactions_map_failed",
          error instanceof Error ? error.message : String(error),
        );
        const detail =
          error instanceof SimplefinError ? error.message : "an unexpected error";
        if (batchId) {
          stoppedEarlyNote = `SimpleFIN returned transactions that could not be read (${detail}); pulled history back to ${isoInstantFromEpochSeconds(achievedEarliestSeconds)} so far. ${SIMPLEFIN_BACKFILL_CONTINUE_HINT}`;
          break;
        }
        return {
          ok: false,
          message: `SimpleFIN returned transactions that could not be read (${detail}). Try again shortly.`,
        };
      }

      // Merge this chunk's rows into the one running batch, deduping by
      // SimpleFIN transaction id across chunks (belt-and-suspenders on top
      // of the date-window math below, which shouldn't normally overlap,
      // but a narrowed-and-retried window or an edge-of-day boundary could).
      // This is in addition to, not instead of, the mapping screen's own
      // amount+date `isLikelyDuplicate` check against already-*posted*
      // history -- that one still runs once, on commit, exactly as before.
      for (const row of rows) {
        if (row.reference && seenReferences.has(row.reference)) continue;
        if (row.reference) seenReferences.add(row.reference);
        accumulatedRows.push(row);
      }

      if (!batchId) {
        batchId = newGuid();
        createdAt = nowIso();
        deleteStaleImportBatches(this.sql, bookId, isoAfterSeconds(-24 * 60 * 60));
        insertImportBatch(this.sql, {
          id: batchId,
          bookId,
          targetAccountGuid: target.guid,
          source: "simplefin",
          payload: encodeImportRows(accumulatedRows),
          createdAt,
        });
      } else {
        updateImportBatchPayload(
          this.sql,
          batchId,
          bookId,
          encodeImportRows(accumulatedRows),
        );
      }

      // Did the bridge cap *this* request's range tighter than asked (see
      // `guessDateRangeCapDays`)? Trust whatever it did return as covering
      // only that narrower window, and shrink every chunk after this one
      // so the remaining, still-uncovered stretch between `windowStart`
      // and this chunk's real effective start gets filled in by the next,
      // narrower chunks -- never lost, just requested again at a safer
      // width, which is the whole point of chunking in the first place.
      const cappedDays = relevantErrors
        .map((entry) => guessDateRangeCapDays(entry.msg))
        .find((days): days is number => days !== null && days < chunkDays);
      const effectiveStart =
        cappedDays !== undefined
          ? Math.max(targetStartSeconds, windowEnd - cappedDays * 86400)
          : windowStart;
      if (cappedDays !== undefined) {
        chunkDays = Math.max(SIMPLEFIN_BACKFILL_MIN_CHUNK_DAYS, cappedDays);
      }
      achievedEarliestSeconds = effectiveStart;

      // Persist real progress as it happens, not only once the whole call
      // finishes -- see this method's own doc comment. Only ever moves
      // the watermark earlier (or sets it for the first time), same "only
      // advance on real progress" rule `updateBankLinkSyncedAt` already
      // follows below.
      if (
        existingEarliestSeconds === null ||
        achievedEarliestSeconds < existingEarliestSeconds
      ) {
        updateBankLinkEarliestSyncedAt(
          this.sql,
          link.id,
          bookId,
          isoInstantFromEpochSeconds(achievedEarliestSeconds),
        );
      }

      cursor = effectiveStart;
    }

    if (!batchId) {
      // The whole requested range was already covered by an earlier sync
      // or backfill (the resuming branch above found nothing left to
      // fetch) -- stage an honest empty batch rather than doing nothing
      // silently, matching what a normal zero-row sync already does.
      batchId = newGuid();
      createdAt = nowIso();
      deleteStaleImportBatches(this.sql, bookId, isoAfterSeconds(-24 * 60 * 60));
      insertImportBatch(this.sql, {
        id: batchId,
        bookId,
        targetAccountGuid: target.guid,
        source: "simplefin",
        payload: encodeImportRows(accumulatedRows),
        createdAt,
      });
    }

    // Only advance the watermark when this sync actually found a real
    // transaction. PR #151 restored a 90-day lookback on a link's *first*
    // sync (`lastSyncedAt` still null) but unconditionally advanced
    // `lastSyncedAt` to "now" on every sync, including one that returned
    // zero rows -- for any reason, not just a bug: a real bridge with a
    // dormant stretch, a transient empty response, or (before #151 merged)
    // every single pre-fix sync, which always returned zero because
    // `start-date` was never sent at all. Once advanced, every later sync
    // computes its start-date as `lastSyncedAt - 1 day` (see
    // `SIMPLEFIN_SYNC_OVERLAP_SECONDS` above), never the full lookback
    // again -- so a link whose first real data ever came back empty is
    // stuck re-querying a shrinking window forever and can never recover
    // real history, no matter how much of it exists, which is the exact
    // "simplefin always has business checking 0 transactions" regression
    // reported right after #151 merged. Leaving `lastSyncedAt` at `null`
    // (or unchanged) when `rows` is empty means the next sync still uses
    // the full lookback computed from the real current time instead of a
    // stale one, until a sync actually returns real transactions. The same
    // reasoning applies to a bulk sync-all: each only advances the
    // watermark on a real find, and when it does, a later plain "Sync now"
    // correctly continues from this sync's own `createdAt` with the normal
    // 1-day overlap rather than re-requesting the wider window again.
    if (accumulatedRows.length > 0) {
      updateBankLinkSyncedAt(this.sql, link.id, bookId, createdAt || nowIso());
    }
    const warning =
      [informationalWarning, stoppedEarlyNote].filter(Boolean).join(" ") || undefined;
    return {
      ok: true,
      batchId,
      rowCount: accumulatedRows.length,
      ...(warning ? { warning } : {}),
    };
  }

  /**
   * Thin wrapper around `stageBankLinkSync` for the single-link "Sync now"
   * route (`syncBankAccountLink`): on success, audits and redirects straight
   * to the new batch's mapping screen; on failure, shows the error on the
   * linked-accounts list, exactly as before the refactor.
   */
  private async runBankLinkSync(
    c: BookContext,
    bookId: string,
    link: BankLink,
    target: AccountRow,
    session: SessionRow,
    startDateSeconds: number,
    auditAction: AuditAction,
    auditMessage: (accountName: string) => string,
  ): Promise<Response> {
    const fetchImpl = c.env.FETCH ?? fetch;
    const outcome = await this.stageBankLinkSync(
      bookId,
      link,
      target,
      startDateSeconds,
      fetchImpl,
    );
    if (!outcome.ok) {
      return this.bankAccountsPage(c, "", outcome.message);
    }
    this.logAudit(
      bookId,
      this.actorForSession(session),
      auditAction,
      auditMessage(link.simplefinAccountName),
      link.id,
    );
    // Carries `warning` (SimpleFIN's own real `errlist` signal that this
    // sync's history may be incomplete -- see `stageBankLinkSync`) across
    // the redirect via query string, the only way to hand it to the next
    // request: a redirect's `Location` is the entire response, nothing
    // else survives to the mapping screen's own GET.
    const query = outcome.warning
      ? `?warning=${encodeURIComponent(outcome.warning)}`
      : "";
    return c.redirect(`/app/import/transactions/${outcome.batchId}${query}`);
  }

  /**
   * Normal incremental `start-date` for a link, shared by the plain
   * "Sync now" route and the bulk "Sync all linked bank accounts" action on
   * the Accounts page -- both use the everyday incremental window, never an
   * owner-chosen wider one (that's the dedicated Backfill page's job).
   */
  private incrementalStartDateSeconds(link: BankLink): number {
    const nowSeconds = Math.floor(epochMs() / 1000);
    return Math.max(
      0,
      link.lastSyncedAt
        ? Math.floor(epochMsOf(link.lastSyncedAt) / 1000) -
            SIMPLEFIN_SYNC_OVERLAP_SECONDS
        : nowSeconds - SIMPLEFIN_FIRST_SYNC_LOOKBACK_SECONDS,
    );
  }

  /**
   * The Accounts-page bulk action: a normal incremental sync (never a
   * wider, owner-chosen window) for every linked bank account in one
   * click, since staging (not importing) is always safe to repeat. Each
   * link stages its own batch through the exact same `stageBankLinkSync`
   * as a single "Sync now" click, so gets the exact same duplicate
   * detection downstream; this method only fans the same call out over
   * every link and collects the results onto one summary page, since a
   * bulk action can't redirect to more than one mapping screen at once.
   */
  private async syncAllBankLinks(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const fetchImpl = c.env.FETCH ?? fetch;
    const links = this.bankLinksForBook(bookId);
    const results: Array<{ name: string; outcome: BankLinkSyncOutcome }> = [];
    for (const link of links) {
      const target = await this.accountByGuid(link.targetAccountGuid, bookId);
      if (!target) {
        results.push({
          name: link.simplefinAccountName,
          outcome: {
            ok: false,
            message: "That linked account no longer exists. Unlink and link a new one.",
          },
        });
        continue;
      }
      const outcome = await this.stageBankLinkSync(
        bookId,
        link,
        target,
        this.incrementalStartDateSeconds(link),
        fetchImpl,
      );
      if (outcome.ok) {
        this.logAudit(
          bookId,
          this.actorForSession(session),
          "sync_bank_link",
          `Synced bank account "${link.simplefinAccountName}"`,
          link.id,
        );
      }
      results.push({ name: link.simplefinAccountName, outcome });
    }
    return this.bankLinksSyncSummaryPage(c, results);
  }

  private bankLinksSyncSummaryPage(
    c: BookContext,
    results: ReadonlyArray<{ name: string; outcome: BankLinkSyncOutcome }>,
  ): Response {
    const rows = results
      .map(({ name, outcome }) =>
        outcome.ok
          ? `<li>${escapeHtml(name)}: ${outcome.rowCount} transaction${outcome.rowCount === 1 ? "" : "s"} found${
              outcome.rowCount > 0
                ? ` -- <a href="/app/import/transactions/${escapeHtml(outcome.batchId)}">review and import</a>`
                : ""
            }${outcome.warning ? `<br><span class="notice">${escapeHtml(outcome.warning)}</span>` : ""}</li>`
          : `<li>${escapeHtml(name)}: <span class="error">${escapeHtml(outcome.message)}</span></li>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Synced linked bank accounts",
        `<h1>Synced linked bank accounts</h1>
${
  results.length === 0
    ? `<p class="muted">No bank accounts linked yet.</p><p><a href="/app/settings/bank-accounts/new">Link a bank account</a></p>`
    : `<ul class="journal">${rows}</ul>`
}
<p><a href="/app/accounts">Back to accounts</a></p>`,
      ),
      200,
    );
  }

  private async deleteBankAccountLink(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const link = this.bankLinksForBook(bookId).find((row) => row.id === id);
    if (id) deleteBankLink(this.sql, id, bookId);
    if (link) deleteSimplefinConnectionIfOrphaned(this.sql, link.connectionId);
    if (link) {
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "delete_bank_link",
        `Deleted bank link "${link.simplefinAccountName}"`,
        id,
      );
    }
    return c.redirect("/app/settings/bank-accounts");
  }

  // MARK: - Bank-account backfill (dedicated page, replaces PR #167's
  // "Pull back further" day-count input -- see `SIMPLEFIN_BACKFILL_CHUNK_DAYS`)

  private backfillJob(id: string, bookId: string): BackfillJob | null {
    const row = this.rows<BackfillJobRow>(
      `SELECT id, book_id, link_id, from_date, to_date, total_months, current_index, batch_id, results, created_at
       FROM gcw_backfill_jobs WHERE id = ? AND book_id = ? LIMIT 1`,
      id,
      bookId,
    )[0];
    return row ? backfillJobFromRow(row) : null;
  }

  /**
   * The owner-chosen date-range picker: the real new, dedicated screen the
   * owner asked for ("a separate screen, next to the Sync button have a
   * Backfill button") -- not a disclosure tucked under the linked-accounts
   * list the way PR #167's "Pull back further" was.
   */
  private async backfillNewPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const link = this.bankLinksForBook(bookId).find((row) => row.id === id);
    if (!link) return c.text("Bank link not found", 404);
    const today = nowIso().slice(0, 10);
    const defaultFrom = addDays(today, -365);
    return c.html(
      this.appPage(
        c,
        "Backfill",
        `<h1>Backfill &ldquo;${escapeHtml(link.simplefinAccountName)}&rdquo;</h1>
<p class="muted">Choose a date range to pull in. It's fetched one calendar month at a time, each its own request to SimpleFIN -- safely under every real per-request limit seen so far (as tight as 45 days for at least one real bank bridge), rather than guessing a safe width and hoping. ${
          link.earliestSyncedAt
            ? `History is already confirmed back to ${escapeHtml(link.earliestSyncedAt.slice(0, 10))}.`
            : "No history has been pulled back yet."
        }</p>
<p class="notice">This can take a while for a wide range -- keep this tab open until it finishes. Progress is shown month by month as it runs, and transactions already imported are always skipped automatically, so it's safe to run again over any range.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/settings/bank-accounts/${escapeHtml(link.id)}/backfill" class="form-card">
<label for="backfill-from">From</label>
<input id="backfill-from" name="from" type="date" required value="${escapeHtml(defaultFrom)}" max="${escapeHtml(today)}">
<label for="backfill-to">To</label>
<input id="backfill-to" name="to" type="date" required value="${escapeHtml(today)}" max="${escapeHtml(today)}">
<button type="submit">Start backfill</button>
</form>
<p><a href="/app/settings/bank-accounts">Back to linked bank accounts</a></p>`,
      ),
      200,
    );
  }

  /**
   * Validates the owner's chosen range, splits it into calendar months
   * (`splitIntoCalendarMonths`, tested in isolation in
   * `@saldima/importers`'s `date-range.test.ts`), and creates the job with
   * every month `"pending"` -- nothing is fetched yet; the progress page's
   * own `hx-trigger="load"` chain (`backfillProgressPage`/`backfillStep`)
   * drives the real SimpleFIN requests one month, and one real HTTP
   * request/response round trip, at a time. Doing the whole range in this
   * one request instead would reintroduce the exact problem a dedicated
   * page exists to avoid: a single server-side loop fetching many months in
   * one Worker invocation, against both this platform's real per-request
   * execution-time limit and the narrow-and-continue heuristic's own
   * observed unreliability (see `SIMPLEFIN_BACKFILL_CHUNK_DAYS`'s doc
   * comment).
   */
  private async createBackfillJob(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const link = this.bankLinksForBook(bookId).find((row) => row.id === id);
    if (!link) return c.text("Bank link not found", 404);
    const body = (await c.req.parseBody()) as Record<string, unknown>;
    const from = formValue(body, "from");
    const to = formValue(body, "to");
    const today = nowIso().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return this.backfillNewPage(c, "Choose a valid 'From' and 'To' date.");
    }
    if (from > to) {
      return this.backfillNewPage(c, "'From' must be on or before 'To'.");
    }
    if (to > today) {
      return this.backfillNewPage(c, "'To' cannot be in the future.");
    }
    const rangeDays = daysBetween(from, to) + 1;
    if (rangeDays < BACKFILL_MIN_RANGE_DAYS || rangeDays > BACKFILL_MAX_RANGE_DAYS) {
      return this.backfillNewPage(
        c,
        `Choose a range of at most ${BACKFILL_MAX_RANGE_DAYS} days.`,
      );
    }
    let segments: MonthSegment[];
    try {
      segments = splitIntoCalendarMonths(from, to);
    } catch {
      return this.backfillNewPage(c, "Choose a valid date range.");
    }
    const jobId = newGuid();
    deleteStaleBackfillJobs(this.sql, bookId, isoAfterSeconds(-24 * 60 * 60));
    insertBackfillJob(this.sql, {
      id: jobId,
      bookId,
      linkId: link.id,
      fromDate: from,
      toDate: to,
      results: segments.map((segment) => ({
        label: segment.label,
        startDate: segment.startDate,
        endDate: segment.endDate,
        status: "pending" as const,
      })),
      createdAt: nowIso(),
    });
    return c.redirect(
      `/app/settings/bank-accounts/${encodeURIComponent(link.id)}/backfill/${encodeURIComponent(jobId)}`,
    );
  }

  /**
   * The progress page: a real `<progress>` element, "Month m of n" text, and
   * a running log of every month processed so far, kept live by htmx
   * (`options.htmx`, see `page()`'s own doc comment) rather than a
   * hand-rolled client-JS bundle -- the first real GET here renders
   * `backfillProgressFragment`'s "in progress" shape, whose own
   * `hx-trigger="load"` fires the first `POST .../step` the instant it's in
   * the DOM, and each step's response replaces that same fragment with the
   * next one, chaining automatically until the job is done. Reloading this
   * page mid-run (or after it finishes) is always safe and shows the real
   * current state, never a stale one, since it's read fresh from
   * `gcw_backfill_jobs` every time.
   */
  private async backfillProgressPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const jobId = c.req.param("jobId") ?? "";
    const link = this.bankLinksForBook(bookId).find((row) => row.id === id);
    if (!link) return c.text("Bank link not found", 404);
    const job = this.backfillJob(jobId, bookId);
    if (!job || job.linkId !== link.id) return c.text("Backfill job not found", 404);
    return c.html(
      this.appPage(
        c,
        "Backfill progress",
        `<h1>Backfilling &ldquo;${escapeHtml(link.simplefinAccountName)}&rdquo;</h1>
<p class="muted">${escapeHtml(job.fromDate)} to ${escapeHtml(job.toDate)}</p>
${this.backfillProgressFragment(link, job)}`,
        { htmx: true },
      ),
      200,
    );
  }

  /**
   * Renders the progress page's one live region, two different shapes
   * depending on whether the job still has months left:
   *
   * - In progress: a `<progress>` bar, "Month m of n", status text naming
   *   the month about to run (the owner's own example: "processing <date
   *   range> of <total range>"), the log of every month already finished,
   *   and the `hx-trigger="load"` wiring that fires the next step the
   *   instant this fragment lands in the DOM -- `hx-swap="outerHTML"`
   *   replaces this whole `<div>` (including its own `hx-post` target) with
   *   whatever the step response renders next, so the chain continues
   *   on its own without the owner clicking anything.
   * - Done: no more `hx-trigger`, a final per-month success/fail summary
   *   (requirement: never silently drop or hide a failure), and -- only
   *   once real rows actually exist -- a link straight to the *existing*
   *   `importMappingPage` for the one staged batch every month merged into,
   *   the exact same review/dedup/commit screen a normal sync or a file
   *   import already uses. No second import pipeline.
   */
  /**
   * Real owner incident, right after this page shipped: a full Jan-Dec
   * backfill on a real, live account reported "Done. 12 of 12 months
   * succeeded" with January through August each a plain, unexplained "0
   * transactions found" -- and the owner confirmed against their own real
   * bank statement that real history exists from February onward. Every
   * request-construction path was traced and is provably correct (see
   * `bank-links.runtime.test.ts`'s own regression test and comment); the
   * real root cause turned out to be external: at least one real bridge's
   * backing store simply has no transaction record before a fixed instant
   * (e.g. the connection only started retaining history once it was
   * linked) and returns a plain empty `transactions: []` for any window
   * entirely before that -- no `errlist` entry, since from the bridge's
   * own point of view nothing is being withheld. No request we send can
   * retrieve what the bridge itself never kept, so the real fix here isn't
   * a different request -- it's refusing to let a flat "N of N months
   * succeeded" imply those early zeros are *confidently* empty, when the
   * job's own shape says otherwise: a confirmed, unbroken run of
   * zero-transaction successes at the very start of the range, immediately
   * followed by a month that did find real transactions, is itself strong
   * evidence that "0 found" means "the bridge has nothing from here", not
   * "there was genuinely nothing to find" -- the same distinction PR #163
   * drew for `errlist`, just for a bridge that never says anything at all.
   * Returns `""` when the job's results don't show that shape (including
   * when every month is zero, or zero months are, or an error breaks up
   * the leading run -- each of those already reads honestly on its own).
   */
  private backfillLeadingHistoryGapCaveat(
    results: readonly BackfillMonthResult[],
  ): string {
    let zeroRunEnd = 0;
    while (
      zeroRunEnd < results.length &&
      results[zeroRunEnd]?.status === "success" &&
      (results[zeroRunEnd]?.rowCount ?? 0) === 0
    ) {
      zeroRunEnd += 1;
    }
    if (zeroRunEnd === 0 || zeroRunEnd >= results.length) return "";
    const nextResult = results[zeroRunEnd];
    if (nextResult?.status !== "success" || !nextResult.rowCount) {
      return "";
    }
    const firstLabel = results[0]?.label ?? "";
    const lastZeroLabel = results[zeroRunEnd - 1]?.label ?? "";
    const range =
      firstLabel === lastZeroLabel
        ? escapeHtml(firstLabel)
        : `${escapeHtml(firstLabel)}&ndash;${escapeHtml(lastZeroLabel)}`;
    return `<p class="notice">No transactions were found for ${range}, but ${escapeHtml(nextResult.label)} right after it did. If you expect real history that far back, your bank's own connection may not actually provide data from that period at all -- some bridges simply have nothing to return before a certain point and don't say so. Check your bank's own statement before assuming there's genuinely nothing to import for ${range}.</p>`;
  }

  private backfillProgressFragment(link: BankLink, job: BackfillJob): string {
    const doneSoFar = job.results.slice(0, job.currentIndex);
    const logRows = doneSoFar
      .map((result) =>
        result.status === "success"
          ? `<li>${escapeHtml(result.label)}: ${result.rowCount ?? 0} transaction${result.rowCount === 1 ? "" : "s"} found${
              // A bridge's own real `errlist` signal (e.g. `act.missingdata`,
              // "Incomplete transaction listing") that this one month's
              // history may be incomplete -- carried on a *successful*
              // month's own result, never hidden just because rows also
              // came back. See `fetchBackfillMonthRows`.
              result.message
                ? `<br><span class="notice">${escapeHtml(result.message)}</span>`
                : ""
            }</li>`
          : `<li><span class="error">${escapeHtml(result.label)}: ${escapeHtml(result.message ?? "Something went wrong.")}</span></li>`,
      )
      .join("");

    if (job.currentIndex >= job.totalMonths) {
      const successCount = doneSoFar.filter((r) => r.status === "success").length;
      const errorCount = doneSoFar.filter((r) => r.status === "error").length;
      const totalRows = doneSoFar.reduce((sum, r) => sum + (r.rowCount ?? 0), 0);
      const historyGapCaveat = this.backfillLeadingHistoryGapCaveat(doneSoFar);
      return `<div id="backfill-progress">
<progress value="${job.totalMonths}" max="${job.totalMonths}" style="width:100%"></progress>
<p><strong>Done.</strong> ${successCount} of ${job.totalMonths} month${job.totalMonths === 1 ? "" : "s"} succeeded${errorCount > 0 ? `, ${errorCount} failed` : ""}.</p>
${historyGapCaveat}
<ul class="journal">${logRows}</ul>
${
  job.batchId && totalRows > 0
    ? `<p><a class="button" href="/app/import/transactions/${escapeHtml(job.batchId)}">Review and import ${totalRows} transaction${totalRows === 1 ? "" : "s"}</a></p>`
    : `<p class="muted">No transactions found in this range.</p>`
}
</div>`;
    }

    const current = job.results[job.currentIndex];
    const statusText = current
      ? `Processing ${escapeHtml(current.label)} (month ${job.currentIndex + 1} of ${job.totalMonths}) of ${escapeHtml(job.fromDate)} to ${escapeHtml(job.toDate)}&hellip;`
      : "";
    return `<div id="backfill-progress" hx-post="/app/settings/bank-accounts/${escapeHtml(link.id)}/backfill/${escapeHtml(job.id)}/step" hx-trigger="load" hx-swap="outerHTML">
<progress value="${job.currentIndex}" max="${job.totalMonths}" style="width:100%"></progress>
<p>Month ${job.currentIndex + 1} of ${job.totalMonths}</p>
<p class="muted">${statusText}</p>
${logRows ? `<ul class="journal">${logRows}</ul>` : ""}
</div>`;
  }

  /**
   * Fetches one calendar month's own transactions, narrowing within just
   * that one month if an unusually strict bridge caps even a single
   * month's own request tighter than its real width -- see
   * `BACKFILL_MONTH_MAX_SUBCHUNKS`'s doc comment. Reuses the exact same
   * primitives (and the same cap-detection technique) `stageBankLinkSync`'s
   * own wider loop uses -- `fetchSimplefinAccounts`, `guessDateRangeCapDays`,
   * `mapSimplefinTransactionsToImportRows` -- rather than a shared
   * controller abstraction between the two: their error-handling and
   * persistence shapes differ enough (this one reports failure per month
   * and never partially commits a month; the wider loop persists progress
   * after every chunk within one call) that forcing one abstraction over
   * both would cost more clarity than the small duplication saves.
   */
  private async fetchBackfillMonthRows(
    fetchImpl: typeof fetch,
    accessUrl: string,
    link: BankLink,
    monthStartSeconds: number,
    monthEndSeconds: number,
  ): Promise<
    { ok: true; rows: ImportRow[]; warning?: string } | { ok: false; message: string }
  > {
    const seenReferences = new Set<string>();
    const rows: ImportRow[] = [];
    let informationalWarning: string | undefined;
    let chunkDays = Math.max(
      1,
      Math.ceil((monthEndSeconds - monthStartSeconds) / 86400),
    );
    let cursor = monthEndSeconds;
    let subchunks = 0;

    while (cursor > monthStartSeconds) {
      if (subchunks >= BACKFILL_MONTH_MAX_SUBCHUNKS) {
        informationalWarning = [
          informationalWarning,
          `Reached this month's own limit of ${BACKFILL_MONTH_MAX_SUBCHUNKS} requests while narrowing; some of this month's history may be missing.`,
        ]
          .filter(Boolean)
          .join(" ");
        break;
      }
      subchunks += 1;
      const windowEnd = cursor;
      const windowStart = Math.max(monthStartSeconds, windowEnd - chunkDays * 86400);

      let fetched: SimplefinAccountsResult;
      try {
        fetched = await fetchSimplefinAccounts(
          fetchImpl,
          accessUrl,
          windowStart,
          windowEnd,
          this.allowInsecureSimplefinTargets(),
        );
      } catch (error) {
        const detail =
          error instanceof SimplefinError ? error.message : "an unexpected error";
        return {
          ok: false,
          message: `Could not reach SimpleFIN for this month (${detail}).`,
        };
      }

      const relevantErrors = fetched.errlist.filter(
        (entry) =>
          entry.accountId === undefined || entry.accountId === link.simplefinAccountId,
      );
      if (relevantErrors.length > 0) {
        informationalWarning = relevantErrors.map((entry) => entry.msg).join(" ");
      }

      const account = fetched.accounts.find(
        (candidate) => candidate.id === link.simplefinAccountId,
      );
      if (!account) {
        return {
          ok: false,
          message:
            informationalWarning ??
            "SimpleFIN no longer lists that account for this connection.",
        };
      }

      let mapped: ImportRow[];
      try {
        mapped = mapSimplefinTransactionsToImportRows(account);
      } catch (error) {
        const detail =
          error instanceof SimplefinError ? error.message : "an unexpected error";
        return {
          ok: false,
          message: `SimpleFIN returned transactions that could not be read (${detail}).`,
        };
      }
      if (mapped.length === 0) {
        console.error(
          ZERO_RESULT_BACKFILL_DIAGNOSTIC_TAG,
          JSON.stringify(
            buildZeroResultBackfillDiagnostics(
              link,
              windowStart,
              windowEnd,
              account,
              fetched,
            ),
          ),
        );
      }
      for (const row of mapped) {
        if (row.reference && seenReferences.has(row.reference)) continue;
        if (row.reference) seenReferences.add(row.reference);
        rows.push(row);
      }

      const cappedDays = relevantErrors
        .map((entry) => guessDateRangeCapDays(entry.msg))
        .find((days): days is number => days !== null && days < chunkDays);
      const effectiveStart =
        cappedDays !== undefined
          ? Math.max(monthStartSeconds, windowEnd - cappedDays * 86400)
          : windowStart;
      if (cappedDays !== undefined) {
        chunkDays = Math.max(SIMPLEFIN_BACKFILL_MIN_CHUNK_DAYS, cappedDays);
      }
      cursor = effectiveStart;
    }

    return {
      ok: true,
      rows,
      ...(informationalWarning ? { warning: informationalWarning } : {}),
    };
  }

  /**
   * Merges one month's newly-fetched rows into the job's one accumulating
   * `gcw_import_batches` row -- the exact same staging table PR #156 built,
   * never a second pipeline -- deduping by SimpleFIN transaction id against
   * every row already merged in from an earlier month this same job
   * processed (belt-and-suspenders on top of the calendar-month windows,
   * which should not overlap, same reasoning as `stageBankLinkSync`'s own
   * cross-chunk dedup). The batch is created lazily on whichever month
   * first finds a real row, same "stage lazily" convention
   * `stageBankLinkSync` already uses -- a job that finds nothing across
   * every month never creates an empty batch at all.
   */
  private mergeBackfillMonthRows(
    bookId: string,
    target: AccountRow,
    job: BackfillJob,
    newRows: readonly ImportRow[],
  ): string {
    let existingRows: ImportRow[] = [];
    if (job.batchId) {
      const existingBatch = this.stagedImport(job.batchId, bookId);
      if (existingBatch) {
        try {
          existingRows = decodeImportRows(existingBatch.payload);
        } catch {
          existingRows = [];
        }
      }
    }
    const seen = new Set(
      existingRows.map((row) => row.reference).filter((reference) => reference),
    );
    const merged = existingRows.slice();
    for (const row of newRows) {
      if (row.reference && seen.has(row.reference)) continue;
      if (row.reference) seen.add(row.reference);
      merged.push(row);
    }
    if (job.batchId) {
      updateImportBatchPayload(this.sql, job.batchId, bookId, encodeImportRows(merged));
      return job.batchId;
    }
    const newBatchId = newGuid();
    deleteStaleImportBatches(this.sql, bookId, isoAfterSeconds(-24 * 60 * 60));
    insertImportBatch(this.sql, {
      id: newBatchId,
      bookId,
      targetAccountGuid: target.guid,
      source: "simplefin",
      payload: encodeImportRows(merged),
      createdAt: nowIso(),
    });
    return newBatchId;
  }

  /**
   * Processes exactly one month -- the real request this whole page's
   * `hx-trigger="load"` chain is built to drive, one real HTTP round trip
   * at a time, never a server-side loop over many months in one Worker
   * invocation (see `createBackfillJob`'s own doc comment for why that
   * matters on this platform specifically). Always records *some* result
   * for the month it processes (never silently drops or skips one) and
   * always continues to the next month on a per-month failure rather than
   * aborting the whole job -- the owner sees exactly which months failed
   * and why on the final summary (`backfillProgressFragment`), a visible
   * outcome rather than a swallowed one.
   */
  private async backfillStep(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const id = c.req.param("id") ?? "";
    const jobId = c.req.param("jobId") ?? "";
    const link = this.bankLinksForBook(bookId).find((row) => row.id === id);
    if (!link) return c.text("Bank link not found", 404);
    let job = this.backfillJob(jobId, bookId);
    if (!job || job.linkId !== link.id) return c.text("Backfill job not found", 404);

    // Already finished -- a duplicate or retried htmx request (e.g. a
    // flaky connection resending the last step). Idempotent: just render
    // the current, already-final state again rather than erroring.
    if (job.currentIndex >= job.totalMonths) {
      return c.html(this.backfillProgressFragment(link, job), 200);
    }
    const segment = job.results[job.currentIndex];
    if (!segment) return c.text("Backfill job is corrupt", 500);
    const monthIndex = job.currentIndex;

    const target = await this.accountByGuid(link.targetAccountGuid, bookId);
    if (!target) {
      recordBackfillMonthResult(
        this.sql,
        job,
        monthIndex,
        {
          ...segment,
          status: "error",
          message: "That linked account no longer exists. Unlink and link a new one.",
        },
        job.batchId,
      );
      job = this.backfillJob(jobId, bookId) ?? job;
      return c.html(this.backfillProgressFragment(link, job), 200);
    }

    const connection = this.simplefinConnectionById(link.connectionId);
    let accessUrl: string | null = null;
    if (!connection) {
      recordBackfillMonthResult(
        this.sql,
        job,
        monthIndex,
        {
          ...segment,
          status: "error",
          message: "That connection no longer exists. Unlink and relink.",
        },
        job.batchId,
      );
    } else {
      try {
        accessUrl = await decryptSimplefinAccessUrl(
          this.env.MASTER_KEY ?? "",
          this.state.id.toString(),
          connection.encryptedAccessUrl,
        );
      } catch {
        recordBackfillMonthResult(
          this.sql,
          job,
          monthIndex,
          {
            ...segment,
            status: "error",
            message:
              "That connection's credential could not be read. Unlink and relink.",
          },
          job.batchId,
        );
      }
    }

    if (accessUrl) {
      const fetchImpl = c.env.FETCH ?? fetch;
      const monthStartSeconds = dateToEpochSecondsUtc(segment.startDate);
      const monthEndSeconds = dateToEpochSecondsUtc(addDays(segment.endDate, 1));
      const outcome = await this.fetchBackfillMonthRows(
        fetchImpl,
        accessUrl,
        link,
        monthStartSeconds,
        monthEndSeconds,
      );
      if (!outcome.ok) {
        recordBackfillMonthResult(
          this.sql,
          job,
          monthIndex,
          { ...segment, status: "error", message: outcome.message },
          job.batchId,
        );
      } else {
        const batchId =
          outcome.rows.length > 0
            ? this.mergeBackfillMonthRows(bookId, target, job, outcome.rows)
            : job.batchId;
        recordBackfillMonthResult(
          this.sql,
          job,
          monthIndex,
          {
            ...segment,
            status: "success",
            rowCount: outcome.rows.length,
            ...(outcome.warning ? { message: outcome.warning } : {}),
          },
          batchId,
        );
        // Only advance on real, confirmed progress -- same "only ever move
        // backward, never regress" discipline PR #153/#167 established for
        // `lastSyncedAt`/`earliestSyncedAt`. A failed month (handled above)
        // never confirmed coverage, so it never moves this watermark.
        const existingEarliestSeconds = link.earliestSyncedAt
          ? Math.floor(epochMsOf(link.earliestSyncedAt) / 1000)
          : null;
        if (
          existingEarliestSeconds === null ||
          monthStartSeconds < existingEarliestSeconds
        ) {
          updateBankLinkEarliestSyncedAt(this.sql, link.id, bookId, segment.startDate);
        }
      }
    }

    job = this.backfillJob(jobId, bookId) ?? job;
    if (job.currentIndex >= job.totalMonths) {
      const totalRows = job.results.reduce((sum, r) => sum + (r.rowCount ?? 0), 0);
      const successCount = job.results.filter((r) => r.status === "success").length;
      const errorCount = job.results.filter((r) => r.status === "error").length;
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "backfill_bank_link",
        `Backfilled bank account "${link.simplefinAccountName}" (${job.fromDate} to ${job.toDate}): ${successCount} of ${job.totalMonths} month${job.totalMonths === 1 ? "" : "s"} succeeded${errorCount > 0 ? `, ${errorCount} failed` : ""}, ${totalRows} transaction${totalRows === 1 ? "" : "s"} found`,
        link.id,
      );
    }
    return c.html(this.backfillProgressFragment(link, job), 200);
  }

  // MARK: - Clients (GncCustomer)

  private async customersPage(c: BookContext, notice = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const customers = (document?.customers() ?? []).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const rows = customers
      .map(
        (customer) =>
          `<li class="card" style="margin-bottom:0.5rem"><a href="/app/customers/${escapeHtml(customer.guid)}/edit"><strong>${escapeHtml(customer.name)}</strong></a>${customer.email ? `<p class="muted">${escapeHtml(customer.email)}</p>` : ""}</li>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Clients",
        `<h1>Clients</h1>
${notice ? `<p class="muted">${escapeHtml(notice)}</p>` : ""}
<div class="actions"><a class="button secondary" href="/app/customers/new">Add client</a></div>
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No clients yet.</p>`}</ul>`,
      ),
      200,
    );
  }

  private async newCustomerPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    return c.html(
      this.appPage(
        c,
        "Add client",
        `<h1>Add client</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/customers" class="form-card">
${this.customerFormFields(undefined, this.bookById(c.get("bookId") ?? "")?.currency ?? "USD")}
<button type="submit">Add client</button>
</form>
<p><a href="/app/customers">Cancel</a></p>`,
      ),
      200,
    );
  }

  private customerFormFields(customer?: XmlCustomer, defaultCurrency = "USD"): string {
    const currency = customer?.currency?.id ?? defaultCurrency;
    return `<label for="name">Name</label>
<input id="name" name="name" type="text" required maxlength="200" value="${escapeHtml(customer?.name ?? "")}">
<label for="customer_number">Client number</label>
<input id="customer_number" name="customer_number" type="text" maxlength="40" value="${escapeHtml(customer?.customerNumber ?? "")}">
<label for="address_name">Address name</label>
<input id="address_name" name="address_name" type="text" value="${escapeHtml(customer?.addressName ?? "")}">
<label for="address_line1">Address line 1</label>
<input id="address_line1" name="address_line1" type="text" value="${escapeHtml(customer?.addressLine1 ?? "")}">
<label for="address_line2">Address line 2</label>
<input id="address_line2" name="address_line2" type="text" value="${escapeHtml(customer?.addressLine2 ?? "")}">
<label for="phone">Phone</label>
<input id="phone" name="phone" type="tel" value="${escapeHtml(customer?.phone ?? "")}">
<label for="email">Email</label>
<input id="email" name="email" type="email" value="${escapeHtml(customer?.email ?? "")}">
<label for="currency">Currency</label>
<input id="currency" name="currency" type="text" maxlength="12" value="${escapeHtml(currency)}">
<label><input type="checkbox" name="active"${(customer?.active ?? true) ? " checked" : ""}> Active</label>
<label for="notes">Notes</label>
<textarea id="notes" name="notes" rows="3">${escapeHtml(customer?.notes ?? "")}</textarea>`;
  }

  private async createCustomer(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    if (!name || name.length > 200) {
      return this.newCustomerPage(c, "Enter a name.");
    }
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const currency =
      formValue(body, "currency").trim() || this.bookById(bookId)?.currency || "USD";
    if (currency.length > 12) return this.newCustomerPage(c, "Enter a valid currency.");
    const customer = document.createCustomer(
      {
        name,
        customerNumber: formValue(body, "customer_number"),
        addressName: formValue(body, "address_name"),
        addressLine1: formValue(body, "address_line1"),
        addressLine2: formValue(body, "address_line2"),
        phone: formValue(body, "phone"),
        email: formValue(body, "email"),
        notes: formValue(body, "notes"),
        currency: { space: "CURRENCY", id: currency },
      },
      newGuid(),
    );
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_customer",
      `Created client "${name}"`,
      customer.guid,
    );
    return c.redirect("/app/customers");
  }

  private async editCustomerPage(
    c: BookContext,
    guid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const customer = document?.customer(guid);
    if (!customer) return c.text("Client not found", 404);
    return c.html(
      this.appPage(
        c,
        "Edit client",
        `<h1>Edit client</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/customers/${escapeHtml(guid)}" class="form-card">
${this.customerFormFields(customer)}
<button type="submit">Save client</button>
</form>
<form method="post" action="/app/customers/${escapeHtml(guid)}/delete" class="form-card">
<button type="submit" class="danger">Delete client</button>
</form>
<p><a href="/app/customers">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateCustomer(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document?.customer(guid)) return c.text("Client not found", 404);
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    if (!name || name.length > 200) {
      return this.editCustomerPage(c, guid, "Enter a name.");
    }
    const currency =
      formValue(body, "currency").trim() || this.bookById(bookId)?.currency || "USD";
    if (currency.length > 12) {
      return this.editCustomerPage(c, guid, "Enter a valid currency.");
    }
    document.updateCustomer(guid, {
      name,
      customerNumber: formValue(body, "customer_number"),
      addressName: formValue(body, "address_name"),
      addressLine1: formValue(body, "address_line1"),
      addressLine2: formValue(body, "address_line2"),
      phone: formValue(body, "phone"),
      email: formValue(body, "email"),
      notes: formValue(body, "notes"),
      active: body.active === "on",
      currency: { space: "CURRENCY", id: currency },
    });
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_customer",
      `Updated client "${name}"`,
      guid,
    );
    return c.redirect("/app/customers");
  }

  private async deleteCustomer(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document?.customer(guid)) return c.text("Client not found", 404);
    if (document.customerInUse(guid)) {
      return this.editCustomerPage(
        c,
        guid,
        "This client has invoices and cannot be deleted.",
      );
    }
    const customer = document.customer(guid);
    document.deleteCustomer(guid);
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "delete_customer",
      `Deleted client "${customer?.name ?? guid}"`,
      guid,
    );
    return c.redirect("/app/customers");
  }

  // MARK: - Invoices (GncInvoice / GncEntry)

  private incomeAccountRows(
    document: { accounts(): XmlAccount[] } | null,
  ): XmlAccount[] {
    return (document?.accounts() ?? []).filter(
      (account) => account.type === "INCOME" && !account.placeholder,
    );
  }

  private receivableAccountRows(
    document: { accounts(): XmlAccount[] } | null,
  ): XmlAccount[] {
    return (document?.accounts() ?? []).filter(
      (account) => isAssetAccountType(account.type) && !account.placeholder,
    );
  }

  private businessLinePricingFields(
    document: GncXmlDocument,
    entry?: {
      readonly discount: Money;
      readonly discountType: string;
      readonly discountHow: string;
      readonly taxable: boolean;
      readonly taxIncluded: boolean;
      readonly taxTableGuid: string | null;
    },
  ): string {
    const taxTables = document
      .taxTables()
      .map(
        (table) =>
          `<option value="${escapeHtml(table.guid)}"${table.guid === entry?.taxTableGuid ? " selected" : ""}>${escapeHtml(table.name)}</option>`,
      )
      .join("");
    const discountValue = entry
      ? formatDecimal(entry.discount, 4).replace(/0+$/, "").replace(/\.$/, "")
      : "0";
    const discountType = entry?.discountType ?? "PERCENT";
    const discountHow = entry?.discountHow ?? "PRETAX";
    return `<label for="tax_table">Tax table (optional)</label>
<select id="tax_table" name="tax_table"><option value="">None</option>${taxTables}</select>
<label><input type="checkbox" name="taxable"${entry?.taxable ? " checked" : ""}> Taxable</label>
<label><input type="checkbox" name="tax_included"${entry?.taxIncluded ? " checked" : ""}> Tax included in price</label>
<label for="discount">Discount</label>
<input id="discount" name="discount" inputmode="decimal" value="${escapeHtml(discountValue)}">
<label for="discount_type">Discount type</label>
<select id="discount_type" name="discount_type"><option value="PERCENT"${discountType === "PERCENT" ? " selected" : ""}>Percent</option><option value="AMOUNT"${discountType === "AMOUNT" ? " selected" : ""}>Amount</option></select>
<label for="discount_how">Discount timing</label>
<select id="discount_how" name="discount_how"><option value="PRETAX"${discountHow === "PRETAX" ? " selected" : ""}>Before tax</option><option value="POSTTAX"${discountHow === "POSTTAX" ? " selected" : ""}>After tax</option></select>`;
  }

  private parseBusinessLinePricing(
    document: GncXmlDocument,
    body: Record<string, unknown>,
  ):
    | {
        discount: Money;
        discountType: "PERCENT" | "AMOUNT";
        discountHow: "PRETAX" | "POSTTAX";
        taxable: boolean;
        taxIncluded: boolean;
        taxTableGuid: string | null;
      }
    | { error: string } {
    const discountTypeRaw = formValue(body, "discount_type") || "PERCENT";
    if (discountTypeRaw !== "PERCENT" && discountTypeRaw !== "AMOUNT") {
      return { error: "Choose a valid discount type." };
    }
    const discountHowRaw = formValue(body, "discount_how") || "PRETAX";
    if (discountHowRaw !== "PRETAX" && discountHowRaw !== "POSTTAX") {
      return { error: "Choose a valid discount timing." };
    }
    let discount: Money;
    try {
      discount =
        discountTypeRaw === "PERCENT"
          ? parseMoneyHalfUp(formValue(body, "discount") || "0", 10000n)
          : parseMoneyHalfUp(formValue(body, "discount") || "0", 100n);
    } catch {
      return { error: "Enter a valid discount." };
    }
    if (discount.num < 0n) return { error: "Discount cannot be negative." };
    if (discountTypeRaw === "PERCENT" && discount.num > discount.denom * 100n) {
      return { error: "Discount percentage cannot exceed 100." };
    }
    const taxTableGuid = formValue(body, "tax_table") || null;
    if (taxTableGuid && !document.taxTable(taxTableGuid)) {
      return { error: "Choose a valid tax table." };
    }
    return {
      discount,
      discountType: discountTypeRaw,
      discountHow: discountHowRaw,
      taxable: formValue(body, "taxable") !== "",
      taxIncluded: formValue(body, "tax_included") !== "",
      taxTableGuid,
    };
  }

  private async invoicesPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const invoices = (document?.invoices() ?? []).sort((a, b) =>
      b.dateOpened.localeCompare(a.dateOpened),
    );
    const customers = new Map(
      (document?.customers() ?? []).map((customer) => [customer.guid, customer.name]),
    );
    const rows = invoices
      .map((invoice) => {
        const entries = document?.invoiceEntries(invoice.guid) ?? [];
        const total = document
          ? entries.reduce(
              (sum, entry) => addMoney(sum, document.calculateEntryTotals(entry).total),
              money(0n),
            )
          : money(0n);
        return `<li class="card" style="margin-bottom:0.5rem">
<a href="/app/invoices/${escapeHtml(invoice.guid)}"><strong>${escapeHtml(invoice.invoiceNumber || "Invoice")}</strong></a>
<span class="chip">${invoice.datePosted ? "Posted" : "Draft"}</span>
<p class="muted">${escapeHtml(customers.get(invoice.customerGuid) ?? "Unknown client")} &middot; ${formatMoney(total, 100n)}</p>
</li>`;
      })
      .join("");
    return c.html(
      this.appPage(
        c,
        "Invoices",
        `<h1>Invoices</h1>
<div class="actions">
<a class="button secondary" href="/app/invoices/new">New invoice</a>
<a class="button secondary" href="/app/customers">Clients</a>
</div>
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No invoices yet.</p>`}</ul>`,
      ),
      200,
    );
  }

  private async newInvoicePage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const customers = (document?.customers() ?? []).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    if (customers.length === 0) {
      return c.html(
        this.appPage(
          c,
          "New invoice",
          `<h1>New invoice</h1>
<p class="error">Add a client before creating an invoice.</p>
<p><a href="/app/customers/new">Add client</a></p>`,
        ),
        200,
      );
    }
    const options = customers
      .map(
        (customer) =>
          `<option value="${escapeHtml(customer.guid)}">${escapeHtml(customer.name)}</option>`,
      )
      .join("");
    const termsOptions = (document?.billTerms() ?? [])
      .map(
        (term) =>
          `<option value="${escapeHtml(term.guid)}">${escapeHtml(term.name)}</option>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "New invoice",
        `<h1>New invoice</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/invoices" class="form-card">
<label for="customer">Client</label>
<select id="customer" name="customer">${options}</select>
<label for="invoice_number">Invoice number</label>
<input id="invoice_number" name="invoice_number" type="text" required maxlength="40">
<label for="date_opened">Date opened</label>
<input id="date_opened" name="date_opened" type="date" required value="${nowIso().slice(0, 10)}">
<label for="billing_id">Customer reference / PO (optional)</label>
<input id="billing_id" name="billing_id" type="text" maxlength="80">
<label for="terms">Billing terms (optional)</label>
<select id="terms" name="terms"><option value="">None</option>${termsOptions}</select>
<label for="notes">Notes (optional)</label>
<textarea id="notes" name="notes" rows="3"></textarea>
<button type="submit">Create</button>
</form>
<p><a href="/app/invoices">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async createInvoice(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const customerGuid = formValue(body, "customer");
    const invoiceNumber = formValue(body, "invoice_number");
    const dateOpened = formValue(body, "date_opened");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOpened)) {
      return this.newInvoicePage(c, "Enter a valid date.");
    }
    if (!invoiceNumber) {
      return this.newInvoicePage(c, "Enter an invoice number.");
    }
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document?.customer(customerGuid)) {
      return this.newInvoicePage(c, "Choose a valid client.");
    }
    const currency = this.bookById(bookId)?.currency ?? "USD";
    const termsGuid = formValue(body, "terms") || null;
    if (termsGuid && !document.billTerm(termsGuid)) {
      return this.newInvoicePage(c, "Choose a valid billing term.");
    }
    const invoice = document.createInvoice(
      {
        customerGuid,
        invoiceNumber,
        dateOpened,
        currency: { space: "CURRENCY", id: currency },
        ...(termsGuid ? { termsGuid } : {}),
        ...(formValue(body, "billing_id")
          ? { billingId: formValue(body, "billing_id") }
          : {}),
        ...(formValue(body, "notes") ? { notes: formValue(body, "notes") } : {}),
      },
      newGuid(),
    );
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_invoice",
      `Created invoice "${invoiceNumber}"`,
      invoice.guid,
    );
    return c.redirect(`/app/invoices/${invoice.guid}`);
  }

  private async editInvoicePage(
    c: BookContext,
    guid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const invoice = document?.invoice(guid);
    if (!invoice || !document) return c.text("Invoice not found", 404);
    if (invoice.datePosted) {
      return this.invoiceDetailPage(c, guid, "A posted invoice cannot be edited.");
    }
    const customerOptions = document
      .customers()
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(
        (customer) =>
          `<option value="${escapeHtml(customer.guid)}"${customer.guid === invoice.customerGuid ? " selected" : ""}>${escapeHtml(customer.name)}</option>`,
      )
      .join("");
    const termsOptions = document
      .billTerms()
      .map(
        (term) =>
          `<option value="${escapeHtml(term.guid)}"${term.guid === invoice.termsGuid ? " selected" : ""}>${escapeHtml(term.name)}</option>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Edit invoice",
        `<h1>Edit invoice</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/invoices/${escapeHtml(guid)}" class="form-card">
<label for="customer">Client</label>
<select id="customer" name="customer">${customerOptions}</select>
<label for="invoice_number">Invoice number</label>
<input id="invoice_number" name="invoice_number" type="text" required maxlength="40" value="${escapeHtml(invoice.invoiceNumber)}">
<label for="date_opened">Date opened</label>
<input id="date_opened" name="date_opened" type="date" required value="${escapeHtml(invoice.dateOpened.slice(0, 10))}">
<label for="billing_id">Customer reference / PO (optional)</label>
<input id="billing_id" name="billing_id" type="text" maxlength="80" value="${escapeHtml(invoice.billingId)}">
<label for="terms">Billing terms (optional)</label>
<select id="terms" name="terms"><option value="">None</option>${termsOptions}</select>
<label for="notes">Notes (optional)</label>
<textarea id="notes" name="notes" rows="3">${escapeHtml(invoice.notes)}</textarea>
<button type="submit">Save draft</button>
</form>
<p><a href="/app/invoices/${escapeHtml(guid)}">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateInvoiceRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const invoice = document?.invoice(guid);
    if (!invoice || !document) return c.text("Invoice not found", 404);
    if (invoice.datePosted) {
      return this.invoiceDetailPage(c, guid, "A posted invoice cannot be edited.");
    }
    const body = await c.req.parseBody();
    const customerGuid = formValue(body, "customer");
    const invoiceNumber = formValue(body, "invoice_number");
    const dateOpened = formValue(body, "date_opened");
    const billingId = formValue(body, "billing_id");
    const termsGuid = formValue(body, "terms") || null;
    const notes = formValue(body, "notes");
    if (!document.customer(customerGuid)) {
      return this.editInvoicePage(c, guid, "Choose a valid client.");
    }
    if (!invoiceNumber) {
      return this.editInvoicePage(c, guid, "Enter an invoice number.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOpened)) {
      return this.editInvoicePage(c, guid, "Enter a valid date.");
    }
    if (termsGuid && !document.billTerm(termsGuid)) {
      return this.editInvoicePage(c, guid, "Choose a valid billing term.");
    }
    const updated = document.updateInvoice(guid, {
      customerGuid,
      invoiceNumber,
      dateOpened,
      billingId,
      termsGuid,
      notes,
    });
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_invoice",
      `Updated invoice "${updated.invoiceNumber}"`,
      guid,
    );
    return c.redirect(`/app/invoices/${guid}`);
  }

  private async editInvoiceLinePage(
    c: BookContext,
    guid: string,
    lineGuid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const invoice = document?.invoice(guid);
    if (!invoice || !document) return c.text("Invoice not found", 404);
    if (invoice.datePosted) {
      return this.invoiceDetailPage(c, guid, "A posted invoice cannot be edited.");
    }
    const entry = document.invoiceEntries(guid).find((row) => row.guid === lineGuid);
    if (!entry) return c.text("Invoice line not found", 404);
    const incomeOptions = this.incomeAccountRows(document)
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}"${account.guid === entry.incomeAccountGuid ? " selected" : ""}>${escapeHtml(accountPath(document, account))}</option>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Edit invoice line",
        `<h1>Edit invoice line</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/invoices/${escapeHtml(guid)}/lines/${escapeHtml(lineGuid)}" class="form-card">
<label for="description">Description</label>
<input id="description" name="description" type="text" required value="${escapeHtml(entry.description)}">
<label for="line_date">Date</label>
<input id="line_date" name="line_date" type="date" required value="${escapeHtml(entry.date.slice(0, 10))}">
<label for="quantity">Quantity</label>
<input id="quantity" name="quantity" value="${escapeHtml(formatDecimal(entry.quantity, 4).replace(/0+$/, "").replace(/\.$/, ""))}" required>
<label for="unit_price">Unit price</label>
<input id="unit_price" name="unit_price" value="${escapeHtml(formatMoney(entry.unitPrice, 100n))}" required>
<label for="income_account">Income account</label>
<select id="income_account" name="income_account">${incomeOptions}</select>
${this.businessLinePricingFields(document, entry)}
<button type="submit">Save line</button>
</form>
<p><a href="/app/invoices/${escapeHtml(guid)}">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateInvoiceLineRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const lineGuid = c.req.param("lineGuid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const invoice = document?.invoice(guid);
    if (!invoice || !document) return c.text("Invoice not found", 404);
    if (invoice.datePosted) {
      return this.invoiceDetailPage(c, guid, "A posted invoice cannot be edited.");
    }
    if (!document.invoiceEntries(guid).some((entry) => entry.guid === lineGuid)) {
      return c.text("Invoice line not found", 404);
    }
    const body = await c.req.parseBody();
    const description = formValue(body, "description");
    const lineDate = formValue(body, "line_date");
    const incomeAccount = formValue(body, "income_account");
    const account = document.account(incomeAccount);
    if (
      !description ||
      !/^\d{4}-\d{2}-\d{2}$/.test(lineDate) ||
      !account ||
      account.type !== "INCOME" ||
      account.placeholder
    ) {
      return this.editInvoiceLinePage(
        c,
        guid,
        lineGuid,
        "Fill in every field with a valid income account.",
      );
    }
    let quantity: Money;
    let unitPrice: Money;
    try {
      quantity = parseMoneyHalfUp(formValue(body, "quantity"), 10000n);
      unitPrice = parseMoneyHalfUp(formValue(body, "unit_price"), 100n);
    } catch {
      return this.editInvoiceLinePage(
        c,
        guid,
        lineGuid,
        "Enter a valid quantity and unit price.",
      );
    }
    if (isZeroMoney(quantity) || isZeroMoney(unitPrice)) {
      return this.editInvoiceLinePage(
        c,
        guid,
        lineGuid,
        "Quantity and unit price must not be zero.",
      );
    }
    const pricing = this.parseBusinessLinePricing(document, body);
    if ("error" in pricing) {
      return this.editInvoiceLinePage(c, guid, lineGuid, pricing.error);
    }
    document.updateInvoiceEntry(lineGuid, {
      date: lineDate,
      description,
      quantity,
      unitPrice,
      incomeAccountGuid: incomeAccount,
      ...pricing,
    });
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_invoice_line",
      `Updated line "${description}" on invoice "${invoice.invoiceNumber}"`,
      lineGuid,
    );
    return c.redirect(`/app/invoices/${guid}`);
  }

  private async invoiceDetailPage(
    c: BookContext,
    guid: string,
    notice = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const invoice = document?.invoice(guid);
    if (!invoice || !document) return c.text("Invoice not found", 404);
    const customer = document.customer(invoice.customerGuid);
    const entries = document.invoiceEntries(guid);
    const entryTotals = new Map(
      entries.map((entry) => [entry.guid, document.calculateEntryTotals(entry)]),
    );
    const total = entries.reduce(
      (sum, entry) => addMoney(sum, entryTotals.get(entry.guid)?.total ?? money(0n)),
      money(0n),
    );
    const accounts = new Map(
      document
        .accounts()
        .map((account) => [account.guid, accountPath(document, account)]),
    );
    const lineRows = entries
      .map((entry) => {
        const lineTotals = entryTotals.get(entry.guid);
        const amount = lineTotals?.total ?? money(0n);
        const pricingNotes = [
          lineTotals && lineTotals.discount.num !== 0n
            ? `Discount ${formatMoney(lineTotals.discount, 100n)}`
            : "",
          lineTotals && lineTotals.tax.num !== 0n
            ? `Tax ${formatMoney(lineTotals.tax, 100n)}`
            : "",
        ]
          .filter(Boolean)
          .join(" · ");
        const editLink = invoice.datePosted
          ? ""
          : `<a class="button secondary" href="/app/invoices/${escapeHtml(guid)}/lines/${escapeHtml(entry.guid)}/edit">Edit</a>`;
        const deleteForm = invoice.datePosted
          ? ""
          : `<form method="post" action="/app/invoices/${escapeHtml(guid)}/lines/${escapeHtml(entry.guid)}/delete"><button type="submit" class="secondary">Remove</button></form>`;
        return `<li><span>${escapeHtml(entry.description)} <span class="muted">(${accounts.get(entry.incomeAccountGuid) ?? "?"})${pricingNotes ? ` · ${escapeHtml(pricingNotes)}` : ""}</span></span><span class="amount">${formatMoney(amount, 100n)}</span><span class="actions">${editLink}${deleteForm}</span></li>`;
      })
      .join("");
    const incomeOptions = this.incomeAccountRows(document)
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}">${escapeHtml(accountPath(document, account))}</option>`,
      )
      .join("");
    const receivableOptions = this.receivableAccountRows(document)
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}">${escapeHtml(accountPath(document, account))}</option>`,
      )
      .join("");
    const terms = invoice.termsGuid ? document.billTerm(invoice.termsGuid) : undefined;
    const outstanding = this.documentInvoiceOutstanding(document, invoice);
    const paymentAccountOptions = document
      .accounts()
      .filter(
        (account) =>
          account.type !== "ROOT" &&
          !account.placeholder &&
          account.guid !== invoice.receivableAccountGuid,
      )
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}">${escapeHtml(accountPath(document, account))}</option>`,
      )
      .join("");
    const paymentForm =
      invoice.datePosted && outstanding.num > 0n
        ? `<div class="card form-card" style="margin-top:1rem"><h2 style="margin-top:0">Record a payment</h2>
<p class="muted">Outstanding: <strong>${formatMoney(outstanding, 100n)}</strong></p>
<form method="post" action="/app/invoices/${escapeHtml(guid)}/pay">
<label for="amount">Amount</label><input id="amount" name="amount" value="${formatMoney(outstanding, 100n)}" required>
<label for="account">Deposit to</label><select id="account" name="account">${paymentAccountOptions}</select>
<label for="payment_date">Payment date</label><input id="payment_date" name="payment_date" type="date" required value="${nowIso().slice(0, 10)}">
<label for="description">Description</label><input id="description" name="description" value="Payment for Invoice ${escapeHtml(invoice.invoiceNumber)}">
<button type="submit">Record payment</button>
</form></div>`
        : "";
    const actions = invoice.datePosted
      ? `<p class="muted">Posted ${escapeHtml(invoice.datePosted.slice(0, 10))}. ${outstanding.num <= 0n ? "Paid in full." : `Outstanding: ${formatMoney(outstanding, 100n)}.`}</p>${paymentForm}`
      : `<div class="card form-card" style="margin-top:1rem"><h2 style="margin-top:0">Add a line</h2>
<form method="post" action="/app/invoices/${escapeHtml(guid)}/lines">
<label for="description">Description</label>
<input id="description" name="description" type="text" required>
<label for="line_date">Date</label>
<input id="line_date" name="line_date" type="date" required value="${nowIso().slice(0, 10)}">
<label for="quantity">Quantity</label>
<input id="quantity" name="quantity" value="1" required>
<label for="unit_price">Unit price</label>
<input id="unit_price" name="unit_price" placeholder="250.00" required>
<label for="income_account">Income account</label>
<select id="income_account" name="income_account">${incomeOptions}</select>
${this.businessLinePricingFields(document)}
<button type="submit">Add line</button>
</form>
</div>
<div class="card form-card" style="margin-top:1rem"><h2 style="margin-top:0">Post invoice</h2>
<p class="muted">Posting debits the account below for ${formatMoney(total, 100n)} and credits each line's income account. This cannot be undone.</p>
<form method="post" action="/app/invoices/${escapeHtml(guid)}/post">
<label for="receivable_account">Deposit to</label>
<select id="receivable_account" name="receivable_account">${receivableOptions}</select>
<label for="posted_date">Posted date</label>
<input id="posted_date" name="posted_date" type="date" required value="${nowIso().slice(0, 10)}">
<button type="submit" ${entries.length === 0 ? "disabled" : ""}>Post invoice</button>
</form>
</div>
<form method="post" action="/app/invoices/${escapeHtml(guid)}/delete" class="form-card" style="margin-top:1rem">
<button type="submit" class="danger">Delete draft</button>
</form>`;
    return c.html(
      this.appPage(
        c,
        invoice.invoiceNumber || "Invoice",
        `<h1>${escapeHtml(invoice.invoiceNumber || "Invoice")}</h1>
${notice ? `<p class="error">${escapeHtml(notice)}</p>` : ""}
<p class="muted">Client: <strong>${escapeHtml(customer?.name ?? "Unknown")}</strong> &middot; Opened ${escapeHtml(invoice.dateOpened.slice(0, 10))}${terms ? ` &middot; Terms: ${escapeHtml(terms.name)}` : ""}${invoice.billingId ? ` &middot; Reference: ${escapeHtml(invoice.billingId)}` : ""}</p>
${invoice.datePosted ? "" : `<p><a class="button secondary" href="/app/invoices/${escapeHtml(guid)}/edit">Edit draft</a></p>`}
<ul class="journal">${lineRows || `<li><span class="muted">No lines yet.</span></li>`}</ul>
<p><strong>Total: ${formatMoney(total, 100n)}</strong>${invoice.datePosted ? ` &middot; Outstanding: ${formatMoney(outstanding, 100n)}` : ""}</p>
${actions}
<p><a href="/app/invoices/${escapeHtml(guid)}/print">Print / Save as PDF</a> · <a href="/app/invoices">Back to invoices</a></p>`,
      ),
      200,
    );
  }

  private async addInvoiceLine(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const invoice = document?.invoice(guid);
    if (!invoice || !document) return c.text("Invoice not found", 404);
    if (invoice.datePosted)
      return this.invoiceDetailPage(c, guid, "A posted invoice cannot be edited.");
    const body = await c.req.parseBody();
    const description = formValue(body, "description");
    const lineDate = formValue(body, "line_date");
    const incomeAccount = formValue(body, "income_account");
    const incomeRow = document.account(incomeAccount);
    if (
      !description ||
      !/^\d{4}-\d{2}-\d{2}$/.test(lineDate) ||
      !incomeRow ||
      incomeRow.type !== "INCOME" ||
      incomeRow.placeholder
    ) {
      return this.invoiceDetailPage(
        c,
        guid,
        "Fill in every field with a valid income account.",
      );
    }
    let quantity: Money;
    let unitPrice: Money;
    try {
      quantity = parseMoneyHalfUp(formValue(body, "quantity"), 10000n);
      unitPrice = parseMoneyHalfUp(formValue(body, "unit_price"), 100n);
    } catch {
      return this.invoiceDetailPage(c, guid, "Enter a valid quantity and unit price.");
    }
    if (isZeroMoney(quantity) || isZeroMoney(unitPrice)) {
      return this.invoiceDetailPage(
        c,
        guid,
        "Quantity and unit price must not be zero.",
      );
    }
    const pricing = this.parseBusinessLinePricing(document, body);
    if ("error" in pricing) return this.invoiceDetailPage(c, guid, pricing.error);
    document.addInvoiceEntry(
      {
        invoiceGuid: guid,
        date: lineDate,
        description,
        quantity,
        unitPrice,
        incomeAccountGuid: incomeAccount,
        ...pricing,
      },
      newGuid(),
    );
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_invoice_line",
      `Added line "${description}" to invoice "${invoice.invoiceNumber}"`,
      guid,
    );
    return c.redirect(`/app/invoices/${guid}`);
  }

  private async deleteInvoiceLine(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const lineGuid = c.req.param("lineGuid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const invoice = document?.invoice(guid);
    if (!invoice || !document) return c.text("Invoice not found", 404);
    if (invoice.datePosted)
      return this.invoiceDetailPage(c, guid, "A posted invoice cannot be edited.");
    document.deleteInvoiceEntry(lineGuid);
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "delete_invoice_line",
      `Removed a line from invoice "${invoice.invoiceNumber}"`,
      lineGuid,
    );
    return c.redirect(`/app/invoices/${guid}`);
  }

  private async deleteInvoiceDraft(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const invoice = document?.invoice(guid);
    if (!invoice || !document) return c.text("Invoice not found", 404);
    if (invoice.datePosted)
      return this.invoiceDetailPage(c, guid, "A posted invoice cannot be deleted.");
    document.deleteInvoice(guid);
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "delete_invoice",
      `Deleted invoice "${invoice.invoiceNumber}"`,
      guid,
    );
    return c.redirect("/app/invoices");
  }

  /**
   * Posts a draft invoice: debits the chosen receivable account for the
   * total and credits each line's income account -- the same effect as
   * desktop GnuCash's own "Post Invoice". One-way: a posted invoice is
   * permanent ledger history and can no longer be edited or deleted.
   */
  private async postInvoice(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const invoice = document?.invoice(guid);
    if (!invoice || !document) return c.text("Invoice not found", 404);
    if (invoice.datePosted)
      return this.invoiceDetailPage(c, guid, "This invoice is already posted.");
    const body = await c.req.parseBody();
    const receivableAccount = formValue(body, "receivable_account");
    const postedDate = formValue(body, "posted_date");
    if (!document.account(receivableAccount)) {
      return this.invoiceDetailPage(c, guid, "Choose a valid account.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(postedDate)) {
      return this.invoiceDetailPage(c, guid, "Enter a valid posted date.");
    }
    const entries = document.invoiceEntries(guid);
    if (entries.length === 0) {
      return this.invoiceDetailPage(c, guid, "Add at least one line before posting.");
    }
    const currency = invoice.currency?.id ?? this.bookById(bookId)?.currency ?? "USD";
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
      receivableAccount,
    );
    const txGuid = newGuid();
    document.postTransaction(
      {
        currency: { space: "CURRENCY", id: currency },
        datePosted: gncTimestamp(postedDate),
        dateEntered: gncTimestamp(postedDate),
        description: `Invoice ${invoice.invoiceNumber}`,
        splits: posting.splits,
      },
      { transaction: txGuid, splits: posting.splits.map(() => newGuid()) },
    );
    document.markInvoicePosted(guid, postedDate, txGuid, receivableAccount, {
      lotGuid: newGuid(),
    });
    await this.store.save(bookId, document, nowIso());
    const actor = this.actorForSession(session);
    this.recordTransactionProvenance(bookId, txGuid, actor, {
      kind: "invoice",
      label: `Invoice ${invoice.invoiceNumber}`,
      ref: guid,
    });
    this.logAudit(
      bookId,
      actor,
      "post_invoice",
      `Posted invoice "${invoice.invoiceNumber}" for ${formatMoney(posting.total, 100n)}`,
      guid,
    );
    return c.redirect(`/app/invoices/${guid}`);
  }

  // MARK: - Vendors (GncVendor)

  private async vendorsPage(c: BookContext, notice = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const vendors = (document?.vendors() ?? []).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const rows = vendors
      .map(
        (vendor) =>
          `<li class="card" style="margin-bottom:0.5rem"><a href="/app/vendors/${escapeHtml(vendor.guid)}/edit"><strong>${escapeHtml(vendor.name)}</strong></a>${vendor.email ? `<p class="muted">${escapeHtml(vendor.email)}</p>` : ""}</li>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Vendors",
        `<h1>Vendors</h1>
${notice ? `<p class="muted">${escapeHtml(notice)}</p>` : ""}
<div class="actions"><a class="button secondary" href="/app/vendors/new">Add vendor</a></div>
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No vendors yet.</p>`}</ul>`,
      ),
      200,
    );
  }

  private async newVendorPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    return c.html(
      this.appPage(
        c,
        "Add vendor",
        `<h1>Add vendor</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/vendors" class="form-card">
${this.vendorFormFields(undefined, this.bookById(c.get("bookId") ?? "")?.currency ?? "USD")}
<button type="submit">Add vendor</button>
</form>
<p><a href="/app/vendors">Cancel</a></p>`,
      ),
      200,
    );
  }

  private vendorFormFields(vendor?: XmlVendor, defaultCurrency = "USD"): string {
    const currency = vendor?.currency?.id ?? defaultCurrency;
    return `<label for="name">Name</label>
<input id="name" name="name" type="text" required maxlength="200" value="${escapeHtml(vendor?.name ?? "")}">
<label for="vendor_number">Vendor number</label>
<input id="vendor_number" name="vendor_number" type="text" maxlength="40" value="${escapeHtml(vendor?.vendorNumber ?? "")}">
<label for="address_name">Address name</label>
<input id="address_name" name="address_name" type="text" value="${escapeHtml(vendor?.addressName ?? "")}">
<label for="address_line1">Address line 1</label>
<input id="address_line1" name="address_line1" type="text" value="${escapeHtml(vendor?.addressLine1 ?? "")}">
<label for="address_line2">Address line 2</label>
<input id="address_line2" name="address_line2" type="text" value="${escapeHtml(vendor?.addressLine2 ?? "")}">
<label for="phone">Phone</label>
<input id="phone" name="phone" type="tel" value="${escapeHtml(vendor?.phone ?? "")}">
<label for="email">Email</label>
<input id="email" name="email" type="email" value="${escapeHtml(vendor?.email ?? "")}">
<label for="currency">Currency</label>
<input id="currency" name="currency" type="text" maxlength="12" value="${escapeHtml(currency)}">
<label><input type="checkbox" name="active"${(vendor?.active ?? true) ? " checked" : ""}> Active</label>
<label for="notes">Notes</label>
<textarea id="notes" name="notes" rows="3">${escapeHtml(vendor?.notes ?? "")}</textarea>`;
  }

  private async createVendor(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    if (!name || name.length > 200) {
      return this.newVendorPage(c, "Enter a name.");
    }
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const currency =
      formValue(body, "currency").trim() || this.bookById(bookId)?.currency || "USD";
    if (currency.length > 12) return this.newVendorPage(c, "Enter a valid currency.");
    const vendor = document.createVendor(
      {
        name,
        vendorNumber: formValue(body, "vendor_number"),
        addressName: formValue(body, "address_name"),
        addressLine1: formValue(body, "address_line1"),
        addressLine2: formValue(body, "address_line2"),
        phone: formValue(body, "phone"),
        email: formValue(body, "email"),
        notes: formValue(body, "notes"),
        currency: { space: "CURRENCY", id: currency },
      },
      newGuid(),
    );
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_vendor",
      `Created vendor "${name}"`,
      vendor.guid,
    );
    return c.redirect("/app/vendors");
  }

  private async editVendorPage(
    c: BookContext,
    guid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const vendor = document?.vendor(guid);
    if (!vendor) return c.text("Vendor not found", 404);
    return c.html(
      this.appPage(
        c,
        "Edit vendor",
        `<h1>Edit vendor</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/vendors/${escapeHtml(guid)}" class="form-card">
${this.vendorFormFields(vendor)}
<button type="submit">Save vendor</button>
</form>
<form method="post" action="/app/vendors/${escapeHtml(guid)}/delete" class="form-card">
<button type="submit" class="danger">Delete vendor</button>
</form>
<p><a href="/app/vendors">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateVendorRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document?.vendor(guid)) return c.text("Vendor not found", 404);
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    if (!name || name.length > 200) {
      return this.editVendorPage(c, guid, "Enter a name.");
    }
    const currency =
      formValue(body, "currency").trim() || this.bookById(bookId)?.currency || "USD";
    if (currency.length > 12) {
      return this.editVendorPage(c, guid, "Enter a valid currency.");
    }
    document.updateVendor(guid, {
      name,
      vendorNumber: formValue(body, "vendor_number"),
      addressName: formValue(body, "address_name"),
      addressLine1: formValue(body, "address_line1"),
      addressLine2: formValue(body, "address_line2"),
      phone: formValue(body, "phone"),
      email: formValue(body, "email"),
      notes: formValue(body, "notes"),
      active: body.active === "on",
      currency: { space: "CURRENCY", id: currency },
    });
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_vendor",
      `Updated vendor "${name}"`,
      guid,
    );
    return c.redirect("/app/vendors");
  }

  private async deleteVendorRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document?.vendor(guid)) return c.text("Vendor not found", 404);
    if (document.vendorInUse(guid)) {
      return this.editVendorPage(
        c,
        guid,
        "This vendor has bills and cannot be deleted.",
      );
    }
    const vendor = document.vendor(guid);
    document.deleteVendor(guid);
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "delete_vendor",
      `Deleted vendor "${vendor?.name ?? guid}"`,
      guid,
    );
    return c.redirect("/app/vendors");
  }

  // MARK: - Bills (GncInvoice / GncEntry, vendor-owned)

  private expenseAccountRows(
    document: { accounts(): XmlAccount[] } | null,
  ): XmlAccount[] {
    return (document?.accounts() ?? []).filter(
      (account) => account.type === "EXPENSE" && !account.placeholder,
    );
  }

  private payableAccountRows(
    document: { accounts(): XmlAccount[] } | null,
  ): XmlAccount[] {
    return (document?.accounts() ?? []).filter(
      (account) =>
        (isAssetAccountType(account.type) || isLiabilityAccountType(account.type)) &&
        !account.placeholder,
    );
  }

  private async billsPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const bills = (document?.bills() ?? []).sort((a, b) =>
      b.dateOpened.localeCompare(a.dateOpened),
    );
    const vendors = new Map(
      (document?.vendors() ?? []).map((vendor) => [vendor.guid, vendor.name]),
    );
    const rows = bills
      .map((bill) => {
        const entries = document?.billEntries(bill.guid) ?? [];
        const total = document
          ? entries.reduce(
              (sum, entry) => addMoney(sum, document.calculateEntryTotals(entry).total),
              money(0n),
            )
          : money(0n);
        return `<li class="card" style="margin-bottom:0.5rem">
<a href="/app/bills/${escapeHtml(bill.guid)}"><strong>${escapeHtml(bill.billNumber || "Bill")}</strong></a>
<span class="chip">${bill.datePosted ? "Posted" : "Draft"}</span>
<p class="muted">${escapeHtml(vendors.get(bill.vendorGuid) ?? "Unknown vendor")} &middot; ${formatMoney(total, 100n)}</p>
</li>`;
      })
      .join("");
    return c.html(
      this.appPage(
        c,
        "Bills",
        `<h1>Bills</h1>
<div class="actions">
<a class="button secondary" href="/app/bills/new">New bill</a>
<a class="button secondary" href="/app/vendors">Vendors</a>
</div>
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No bills yet.</p>`}</ul>`,
      ),
      200,
    );
  }

  private async newBillPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const vendors = (document?.vendors() ?? []).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    if (vendors.length === 0) {
      return c.html(
        this.appPage(
          c,
          "New bill",
          `<h1>New bill</h1>
<p class="error">Add a vendor before creating a bill.</p>
<p><a href="/app/vendors/new">Add vendor</a></p>`,
        ),
        200,
      );
    }
    const options = vendors
      .map(
        (vendor) =>
          `<option value="${escapeHtml(vendor.guid)}">${escapeHtml(vendor.name)}</option>`,
      )
      .join("");
    const termsOptions = (document?.billTerms() ?? [])
      .map(
        (term) =>
          `<option value="${escapeHtml(term.guid)}">${escapeHtml(term.name)}</option>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "New bill",
        `<h1>New bill</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/bills" class="form-card">
<label for="vendor">Vendor</label>
<select id="vendor" name="vendor">${options}</select>
<label for="bill_number">Bill number</label>
<input id="bill_number" name="bill_number" type="text" required maxlength="40">
<label for="date_opened">Date opened</label>
<input id="date_opened" name="date_opened" type="date" required value="${nowIso().slice(0, 10)}">
<label for="billing_id">Vendor reference / PO (optional)</label>
<input id="billing_id" name="billing_id" type="text" maxlength="80">
<label for="terms">Billing terms (optional)</label>
<select id="terms" name="terms"><option value="">None</option>${termsOptions}</select>
<label for="notes">Notes (optional)</label>
<textarea id="notes" name="notes" rows="3"></textarea>
<button type="submit">Create</button>
</form>
<p><a href="/app/bills">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async createBillRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const vendorGuid = formValue(body, "vendor");
    const billNumber = formValue(body, "bill_number");
    const dateOpened = formValue(body, "date_opened");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOpened)) {
      return this.newBillPage(c, "Enter a valid date.");
    }
    if (!billNumber) {
      return this.newBillPage(c, "Enter a bill number.");
    }
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document?.vendor(vendorGuid)) {
      return this.newBillPage(c, "Choose a valid vendor.");
    }
    const currency = this.bookById(bookId)?.currency ?? "USD";
    const termsGuid = formValue(body, "terms") || null;
    if (termsGuid && !document.billTerm(termsGuid)) {
      return this.newBillPage(c, "Choose a valid billing term.");
    }
    const bill = document.createBill(
      {
        vendorGuid,
        billNumber,
        dateOpened,
        currency: { space: "CURRENCY", id: currency },
        ...(termsGuid ? { termsGuid } : {}),
        ...(formValue(body, "billing_id")
          ? { billingId: formValue(body, "billing_id") }
          : {}),
        ...(formValue(body, "notes") ? { notes: formValue(body, "notes") } : {}),
      },
      newGuid(),
    );
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_bill",
      `Created bill "${billNumber}"`,
      bill.guid,
    );
    return c.redirect(`/app/bills/${bill.guid}`);
  }

  private async editBillPage(
    c: BookContext,
    guid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const bill = document?.bill(guid);
    if (!bill || !document) return c.text("Bill not found", 404);
    if (bill.datePosted) {
      return this.billDetailPage(c, guid, "A posted bill cannot be edited.");
    }
    const vendorOptions = document
      .vendors()
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(
        (vendor) =>
          `<option value="${escapeHtml(vendor.guid)}"${vendor.guid === bill.vendorGuid ? " selected" : ""}>${escapeHtml(vendor.name)}</option>`,
      )
      .join("");
    const termsOptions = document
      .billTerms()
      .map(
        (term) =>
          `<option value="${escapeHtml(term.guid)}"${term.guid === bill.termsGuid ? " selected" : ""}>${escapeHtml(term.name)}</option>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Edit bill",
        `<h1>Edit bill</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/bills/${escapeHtml(guid)}" class="form-card">
<label for="vendor">Vendor</label>
<select id="vendor" name="vendor">${vendorOptions}</select>
<label for="bill_number">Bill number</label>
<input id="bill_number" name="bill_number" type="text" required maxlength="40" value="${escapeHtml(bill.billNumber)}">
<label for="date_opened">Date opened</label>
<input id="date_opened" name="date_opened" type="date" required value="${escapeHtml(bill.dateOpened.slice(0, 10))}">
<label for="billing_id">Reference / PO (optional)</label>
<input id="billing_id" name="billing_id" type="text" maxlength="80" value="${escapeHtml(bill.billingId)}">
<label for="terms">Billing terms (optional)</label>
<select id="terms" name="terms"><option value="">None</option>${termsOptions}</select>
<label for="notes">Notes (optional)</label>
<textarea id="notes" name="notes" rows="3">${escapeHtml(bill.notes)}</textarea>
<button type="submit">Save draft</button>
</form>
<p><a href="/app/bills/${escapeHtml(guid)}">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateBillRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const bill = document?.bill(guid);
    if (!bill || !document) return c.text("Bill not found", 404);
    if (bill.datePosted) {
      return this.billDetailPage(c, guid, "A posted bill cannot be edited.");
    }
    const body = await c.req.parseBody();
    const vendorGuid = formValue(body, "vendor");
    const billNumber = formValue(body, "bill_number");
    const dateOpened = formValue(body, "date_opened");
    const billingId = formValue(body, "billing_id");
    const termsGuid = formValue(body, "terms") || null;
    const notes = formValue(body, "notes");
    if (!document.vendor(vendorGuid)) {
      return this.editBillPage(c, guid, "Choose a valid vendor.");
    }
    if (!billNumber) {
      return this.editBillPage(c, guid, "Enter a bill number.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOpened)) {
      return this.editBillPage(c, guid, "Enter a valid date.");
    }
    if (termsGuid && !document.billTerm(termsGuid)) {
      return this.editBillPage(c, guid, "Choose a valid billing term.");
    }
    const updated = document.updateBill(guid, {
      vendorGuid,
      billNumber,
      dateOpened,
      billingId,
      termsGuid,
      notes,
    });
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_bill",
      `Updated bill "${updated.billNumber}"`,
      guid,
    );
    return c.redirect(`/app/bills/${guid}`);
  }

  private async editBillLinePage(
    c: BookContext,
    guid: string,
    lineGuid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const bill = document?.bill(guid);
    if (!bill || !document) return c.text("Bill not found", 404);
    if (bill.datePosted) {
      return this.billDetailPage(c, guid, "A posted bill cannot be edited.");
    }
    const entry = document.billEntries(guid).find((row) => row.guid === lineGuid);
    if (!entry) return c.text("Bill line not found", 404);
    const expenseOptions = this.expenseAccountRows(document)
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}"${account.guid === entry.expenseAccountGuid ? " selected" : ""}>${escapeHtml(accountPath(document, account))}</option>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Edit bill line",
        `<h1>Edit bill line</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/bills/${escapeHtml(guid)}/lines/${escapeHtml(lineGuid)}" class="form-card">
<label for="description">Description</label>
<input id="description" name="description" type="text" required value="${escapeHtml(entry.description)}">
<label for="line_date">Date</label>
<input id="line_date" name="line_date" type="date" required value="${escapeHtml(entry.date.slice(0, 10))}">
<label for="quantity">Quantity</label>
<input id="quantity" name="quantity" value="${escapeHtml(formatDecimal(entry.quantity, 4).replace(/0+$/, "").replace(/\.$/, ""))}" required>
<label for="unit_price">Unit price</label>
<input id="unit_price" name="unit_price" value="${escapeHtml(formatMoney(entry.unitPrice, 100n))}" required>
<label for="expense_account">Expense account</label>
<select id="expense_account" name="expense_account">${expenseOptions}</select>
${this.businessLinePricingFields(document, entry)}
<button type="submit">Save line</button>
</form>
<p><a href="/app/bills/${escapeHtml(guid)}">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateBillLineRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const lineGuid = c.req.param("lineGuid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const bill = document?.bill(guid);
    if (!bill || !document) return c.text("Bill not found", 404);
    if (bill.datePosted) {
      return this.billDetailPage(c, guid, "A posted bill cannot be edited.");
    }
    if (!document.billEntries(guid).some((entry) => entry.guid === lineGuid)) {
      return c.text("Bill line not found", 404);
    }
    const body = await c.req.parseBody();
    const description = formValue(body, "description");
    const lineDate = formValue(body, "line_date");
    const expenseAccount = formValue(body, "expense_account");
    const account = document.account(expenseAccount);
    if (
      !description ||
      !/^\d{4}-\d{2}-\d{2}$/.test(lineDate) ||
      !account ||
      account.type !== "EXPENSE" ||
      account.placeholder
    ) {
      return this.editBillLinePage(
        c,
        guid,
        lineGuid,
        "Fill in every field with a valid expense account.",
      );
    }
    let quantity: Money;
    let unitPrice: Money;
    try {
      quantity = parseMoneyHalfUp(formValue(body, "quantity"), 10000n);
      unitPrice = parseMoneyHalfUp(formValue(body, "unit_price"), 100n);
    } catch {
      return this.editBillLinePage(
        c,
        guid,
        lineGuid,
        "Enter a valid quantity and unit price.",
      );
    }
    if (isZeroMoney(quantity) || isZeroMoney(unitPrice)) {
      return this.editBillLinePage(
        c,
        guid,
        lineGuid,
        "Quantity and unit price must not be zero.",
      );
    }
    const pricing = this.parseBusinessLinePricing(document, body);
    if ("error" in pricing) {
      return this.editBillLinePage(c, guid, lineGuid, pricing.error);
    }
    document.updateBillEntry(lineGuid, {
      date: lineDate,
      description,
      quantity,
      unitPrice,
      expenseAccountGuid: expenseAccount,
      ...pricing,
    });
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_bill_line",
      `Updated line "${description}" on bill "${bill.billNumber}"`,
      lineGuid,
    );
    return c.redirect(`/app/bills/${guid}`);
  }

  private async billDetailPage(
    c: BookContext,
    guid: string,
    notice = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const bill = document?.bill(guid);
    if (!bill || !document) return c.text("Bill not found", 404);
    const vendor = document.vendor(bill.vendorGuid);
    const entries = document.billEntries(guid);
    const entryTotals = new Map(
      entries.map((entry) => [entry.guid, document.calculateEntryTotals(entry)]),
    );
    const total = entries.reduce(
      (sum, entry) => addMoney(sum, entryTotals.get(entry.guid)?.total ?? money(0n)),
      money(0n),
    );
    const accounts = new Map(
      document
        .accounts()
        .map((account) => [account.guid, accountPath(document, account)]),
    );
    const lineRows = entries
      .map((entry) => {
        const lineTotals = entryTotals.get(entry.guid);
        const amount = lineTotals?.total ?? money(0n);
        const pricingNotes = [
          lineTotals && lineTotals.discount.num !== 0n
            ? `Discount ${formatMoney(lineTotals.discount, 100n)}`
            : "",
          lineTotals && lineTotals.tax.num !== 0n
            ? `Tax ${formatMoney(lineTotals.tax, 100n)}`
            : "",
        ]
          .filter(Boolean)
          .join(" · ");
        const editLink = bill.datePosted
          ? ""
          : `<a class="button secondary" href="/app/bills/${escapeHtml(guid)}/lines/${escapeHtml(entry.guid)}/edit">Edit</a>`;
        const deleteForm = bill.datePosted
          ? ""
          : `<form method="post" action="/app/bills/${escapeHtml(guid)}/lines/${escapeHtml(entry.guid)}/delete"><button type="submit" class="secondary">Remove</button></form>`;
        return `<li><span>${escapeHtml(entry.description)} <span class="muted">(${accounts.get(entry.expenseAccountGuid) ?? "?"})${pricingNotes ? ` · ${escapeHtml(pricingNotes)}` : ""}</span></span><span class="amount">${formatMoney(amount, 100n)}</span><span class="actions">${editLink}${deleteForm}</span></li>`;
      })
      .join("");
    const expenseOptions = this.expenseAccountRows(document)
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}">${escapeHtml(accountPath(document, account))}</option>`,
      )
      .join("");
    const payableOptions = this.payableAccountRows(document)
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}">${escapeHtml(accountPath(document, account))}</option>`,
      )
      .join("");
    const terms = bill.termsGuid ? document.billTerm(bill.termsGuid) : undefined;
    const outstanding = this.documentBillOutstanding(document, bill);
    const paymentAccountOptions = document
      .accounts()
      .filter(
        (account) =>
          account.type !== "ROOT" &&
          !account.placeholder &&
          account.guid !== bill.payableAccountGuid,
      )
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}">${escapeHtml(accountPath(document, account))}</option>`,
      )
      .join("");
    const paymentForm =
      bill.datePosted && outstanding.num > 0n
        ? `<div class="card form-card" style="margin-top:1rem"><h2 style="margin-top:0">Record a payment</h2>
<p class="muted">Outstanding: <strong>${formatMoney(outstanding, 100n)}</strong></p>
<form method="post" action="/app/bills/${escapeHtml(guid)}/pay">
<label for="amount">Amount</label><input id="amount" name="amount" value="${formatMoney(outstanding, 100n)}" required>
<label for="account">Pay from</label><select id="account" name="account">${paymentAccountOptions}</select>
<label for="payment_date">Payment date</label><input id="payment_date" name="payment_date" type="date" required value="${nowIso().slice(0, 10)}">
<label for="description">Description</label><input id="description" name="description" value="Payment for Bill ${escapeHtml(bill.billNumber)}">
<button type="submit">Record payment</button>
</form></div>`
        : "";
    const actions = bill.datePosted
      ? `<p class="muted">Posted ${escapeHtml(bill.datePosted.slice(0, 10))}. ${outstanding.num <= 0n ? "Paid in full." : `Outstanding: ${formatMoney(outstanding, 100n)}.`}</p>${paymentForm}`
      : `<div class="card form-card" style="margin-top:1rem"><h2 style="margin-top:0">Add a line</h2>
<form method="post" action="/app/bills/${escapeHtml(guid)}/lines">
<label for="description">Description</label>
<input id="description" name="description" type="text" required>
<label for="line_date">Date</label>
<input id="line_date" name="line_date" type="date" required value="${nowIso().slice(0, 10)}">
<label for="quantity">Quantity</label>
<input id="quantity" name="quantity" value="1" required>
<label for="unit_price">Unit price</label>
<input id="unit_price" name="unit_price" placeholder="250.00" required>
<label for="expense_account">Expense account</label>
<select id="expense_account" name="expense_account">${expenseOptions}</select>
${this.businessLinePricingFields(document)}
<button type="submit">Add line</button>
</form>
</div>
<div class="card form-card" style="margin-top:1rem"><h2 style="margin-top:0">Post bill</h2>
<p class="muted">Posting debits each line's expense account and credits the account below for ${formatMoney(total, 100n)}. This cannot be undone.</p>
<form method="post" action="/app/bills/${escapeHtml(guid)}/post">
<label for="payable_account">Pay from</label>
<select id="payable_account" name="payable_account">${payableOptions}</select>
<label for="posted_date">Posted date</label>
<input id="posted_date" name="posted_date" type="date" required value="${nowIso().slice(0, 10)}">
<button type="submit" ${entries.length === 0 ? "disabled" : ""}>Post bill</button>
</form>
</div>
<form method="post" action="/app/bills/${escapeHtml(guid)}/delete" class="form-card" style="margin-top:1rem">
<button type="submit" class="danger">Delete draft</button>
</form>`;
    return c.html(
      this.appPage(
        c,
        bill.billNumber || "Bill",
        `<h1>${escapeHtml(bill.billNumber || "Bill")}</h1>
${notice ? `<p class="error">${escapeHtml(notice)}</p>` : ""}
<p class="muted">Vendor: <strong>${escapeHtml(vendor?.name ?? "Unknown")}</strong> &middot; Opened ${escapeHtml(bill.dateOpened.slice(0, 10))}${terms ? ` &middot; Terms: ${escapeHtml(terms.name)}` : ""}${bill.billingId ? ` &middot; Reference: ${escapeHtml(bill.billingId)}` : ""}</p>
${bill.datePosted ? "" : `<p><a class="button secondary" href="/app/bills/${escapeHtml(guid)}/edit">Edit draft</a></p>`}
<ul class="journal">${lineRows || `<li><span class="muted">No lines yet.</span></li>`}</ul>
<p><strong>Total: ${formatMoney(total, 100n)}</strong>${bill.datePosted ? ` &middot; Outstanding: ${formatMoney(outstanding, 100n)}` : ""}</p>
${actions}
<p><a href="/app/bills/${escapeHtml(guid)}/print">Print / Save as PDF</a> · <a href="/app/bills">Back to bills</a></p>`,
      ),
      200,
    );
  }

  private async addBillLine(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const bill = document?.bill(guid);
    if (!bill || !document) return c.text("Bill not found", 404);
    if (bill.datePosted)
      return this.billDetailPage(c, guid, "A posted bill cannot be edited.");
    const body = await c.req.parseBody();
    const description = formValue(body, "description");
    const lineDate = formValue(body, "line_date");
    const expenseAccount = formValue(body, "expense_account");
    const expenseRow = document.account(expenseAccount);
    if (
      !description ||
      !/^\d{4}-\d{2}-\d{2}$/.test(lineDate) ||
      !expenseRow ||
      expenseRow.type !== "EXPENSE" ||
      expenseRow.placeholder
    ) {
      return this.billDetailPage(
        c,
        guid,
        "Fill in every field with a valid expense account.",
      );
    }
    let quantity: Money;
    let unitPrice: Money;
    try {
      quantity = parseMoneyHalfUp(formValue(body, "quantity"), 10000n);
      unitPrice = parseMoneyHalfUp(formValue(body, "unit_price"), 100n);
    } catch {
      return this.billDetailPage(c, guid, "Enter a valid quantity and unit price.");
    }
    if (isZeroMoney(quantity) || isZeroMoney(unitPrice)) {
      return this.billDetailPage(c, guid, "Quantity and unit price must not be zero.");
    }
    const pricing = this.parseBusinessLinePricing(document, body);
    if ("error" in pricing) return this.billDetailPage(c, guid, pricing.error);
    document.addBillEntry(
      {
        billGuid: guid,
        date: lineDate,
        description,
        quantity,
        unitPrice,
        expenseAccountGuid: expenseAccount,
        ...pricing,
      },
      newGuid(),
    );
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "create_bill_line",
      `Added line "${description}" to bill "${bill.billNumber}"`,
      guid,
    );
    return c.redirect(`/app/bills/${guid}`);
  }

  private async deleteBillLine(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const lineGuid = c.req.param("lineGuid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const bill = document?.bill(guid);
    if (!bill || !document) return c.text("Bill not found", 404);
    if (bill.datePosted)
      return this.billDetailPage(c, guid, "A posted bill cannot be edited.");
    document.deleteBillEntry(lineGuid);
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "delete_bill_line",
      `Removed a line from bill "${bill.billNumber}"`,
      lineGuid,
    );
    return c.redirect(`/app/bills/${guid}`);
  }

  private async deleteBillDraft(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const bill = document?.bill(guid);
    if (!bill || !document) return c.text("Bill not found", 404);
    if (bill.datePosted)
      return this.billDetailPage(c, guid, "A posted bill cannot be deleted.");
    document.deleteBill(guid);
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "delete_bill",
      `Deleted bill "${bill.billNumber}"`,
      guid,
    );
    return c.redirect("/app/bills");
  }

  /**
   * Posts a draft bill: debits each line's expense account and credits
   * the chosen payable account for the total -- the same effect as
   * desktop GnuCash's own "Post Bill". One-way: a posted bill is
   * permanent ledger history and can no longer be edited or deleted.
   */
  private async postBillRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const bill = document?.bill(guid);
    if (!bill || !document) return c.text("Bill not found", 404);
    if (bill.datePosted)
      return this.billDetailPage(c, guid, "This bill is already posted.");
    const body = await c.req.parseBody();
    const payableAccount = formValue(body, "payable_account");
    const postedDate = formValue(body, "posted_date");
    if (!document.account(payableAccount)) {
      return this.billDetailPage(c, guid, "Choose a valid account.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(postedDate)) {
      return this.billDetailPage(c, guid, "Enter a valid posted date.");
    }
    const entries = document.billEntries(guid);
    if (entries.length === 0) {
      return this.billDetailPage(c, guid, "Add at least one line before posting.");
    }
    const currency = bill.currency?.id ?? this.bookById(bookId)?.currency ?? "USD";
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
      payableAccount,
    );
    const txGuid = newGuid();
    document.postTransaction(
      {
        currency: { space: "CURRENCY", id: currency },
        datePosted: gncTimestamp(postedDate),
        dateEntered: gncTimestamp(postedDate),
        description: `Bill ${bill.billNumber}`,
        splits: posting.splits,
      },
      { transaction: txGuid, splits: posting.splits.map(() => newGuid()) },
    );
    document.markBillPosted(guid, postedDate, txGuid, payableAccount, {
      lotGuid: newGuid(),
    });
    await this.store.save(bookId, document, nowIso());
    const actor = this.actorForSession(session);
    this.recordTransactionProvenance(bookId, txGuid, actor, {
      kind: "bill",
      label: `Bill ${bill.billNumber}`,
      ref: guid,
    });
    this.logAudit(
      bookId,
      actor,
      "post_bill",
      `Posted bill "${bill.billNumber}" for ${formatMoney(posting.total, 100n)}`,
      guid,
    );
    return c.redirect(`/app/bills/${guid}`);
  }

  // MARK: - Receipts (GnuCash "Associate File/Location")

  private receiptPaymentAccountRows(
    document: { accounts(): XmlAccount[] } | null,
  ): XmlAccount[] {
    return (document?.accounts() ?? []).filter(
      (account) =>
        (isAssetAccountType(account.type) || isLiabilityAccountType(account.type)) &&
        !account.placeholder,
    );
  }

  private async receiptsPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    // `transactionsWithDocLink` checks only each transaction's lightweight
    // retained-extras node for `docLink` -- never materializing every
    // transaction's splits (what `document.transactions()` would cost
    // here) just to find the ones with a receipt attached.
    const receiptTransactions = document?.transactionsWithDocLink() ?? [];
    const rows = receiptTransactions
      .map((tx) => {
        const amount =
          tx.splits.find((split) => split.value.num > 0n)?.value ?? money(0n);
        return `<li class="card" style="margin-bottom:0.5rem">
<a href="/app/receipts/${escapeHtml(tx.guid)}">
<img src="/app/receipts/image/${escapeHtml(tx.guid)}" alt="Receipt" style="max-width:60px;max-height:60px;border-radius:8px;vertical-align:middle;margin-right:0.5rem">
${escapeHtml(tx.description)} &middot; ${escapeHtml(tx.datePosted.slice(0, 10))}
</a>
<span class="amount">${formatMoney(amount, 100n)}</span>
</li>`;
      })
      .join("");
    return c.html(
      this.appPage(
        c,
        "Receipts",
        `<h1>Receipts</h1>
<p class="muted">Capture a receipt to post the expense it documents.</p>
<div class="actions"><a class="button secondary" href="/app/receipts/new">Add receipt</a></div>
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No receipts yet.</p>`}</ul>`,
      ),
      200,
    );
  }

  private async newReceiptPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const expenseAccounts = this.expenseAccountRows(document);
    const paymentAccounts = this.receiptPaymentAccountRows(document);

    // The expense account picked most recently (and, with higher priority,
    // one just created via "New expense account..." below) wins over the
    // first option -- see RECEIPT_EXPENSE_ACCOUNT_COOKIE in
    // createReceiptExpense. Both are honoured only when they still name a
    // real, current candidate account, the same "cookie wins only when it
    // resolves" rule `resolveBookId` applies to the active-book cookie.
    const cookieHeader = c.req.header("cookie") ?? null;
    const justCreatedExpenseAccount = c.req.query("expense_account") ?? "";
    const rememberedExpenseAccount =
      readCookie(cookieHeader, RECEIPT_EXPENSE_ACCOUNT_COOKIE) ?? "";
    const rememberedPaymentAccount =
      readCookie(cookieHeader, RECEIPT_PAYMENT_ACCOUNT_COOKIE) ?? "";
    const selectedExpenseAccount = expenseAccounts.some(
      (account) => account.guid === justCreatedExpenseAccount,
    )
      ? justCreatedExpenseAccount
      : expenseAccounts.some((account) => account.guid === rememberedExpenseAccount)
        ? rememberedExpenseAccount
        : "";
    const selectedPaymentAccount = paymentAccounts.some(
      (account) => account.guid === rememberedPaymentAccount,
    )
      ? rememberedPaymentAccount
      : "";

    // `expenseAccounts`/`paymentAccounts` are both already `[]` whenever
    // `document` is null (see `expenseAccountRows`/`receiptPaymentAccountRows`
    // above), so `accountLabel` below never actually runs its `document`
    // branch with a null document -- the ternary just keeps that provable to
    // the type checker too.
    const accountLabel = (account: XmlAccount): string =>
      document ? accountPath(document, account) : account.name;
    const expenseOptions = expenseAccounts
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}"${account.guid === selectedExpenseAccount ? " selected" : ""}>${escapeHtml(accountLabel(account))}</option>`,
      )
      .join("");
    const paymentOptions = paymentAccounts
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}"${account.guid === selectedPaymentAccount ? " selected" : ""}>${escapeHtml(accountLabel(account))}</option>`,
      )
      .join("");
    const defaultDate = localDateFor(nowIso(), requestTimezone(c.req.raw));
    return c.html(
      this.appPage(
        c,
        "Add receipt",
        `<h1>Add receipt</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/receipts" enctype="multipart/form-data" class="form-card">
<label for="image">Receipt photo</label>
<input id="image" name="image" type="file" accept="image/*" required>
<label for="description">Description</label>
<input id="description" name="description" type="text" required>
<label for="date">Date</label>
<input id="date" name="date" type="date" required value="${defaultDate}">
<label for="amount">Amount</label>
<input id="amount" name="amount" inputmode="decimal" placeholder="42.00" required>
<label for="expense_account">Expense account</label>
<select id="expense_account" name="expense_account">${expenseOptions}</select>
<p><a href="/app/accounts/new?return_to=%2Fapp%2Freceipts%2Fnew&amp;type=EXPENSE">+ New expense account&hellip;</a></p>
<label for="payment_account">Paid from</label>
<select id="payment_account" name="payment_account">${paymentOptions}</select>
<button type="submit">Post expense</button>
</form>
<p><a href="/app/receipts">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async receiptDetailPage(c: BookContext, txGuid: string): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const tx = document?.transaction(txGuid);
    if (!document || !tx?.docLink) return c.text("Receipt not found", 404);
    const accountNames = new Map(
      document.accounts().map((account) => [account.guid, account.name]),
    );
    const expenseSplit = tx.splits.find((split) => split.value.num > 0n);
    const paymentSplit = tx.splits.find((split) => split.value.num < 0n);
    const amount = expenseSplit?.value ?? money(0n);
    const memo = tx.splits.find((split) => split.memo)?.memo ?? "";
    return c.html(
      this.appPage(
        c,
        "Receipt",
        `<h1>Receipt</h1>
<div class="card">
<img src="/app/receipts/image/${escapeHtml(tx.guid)}" alt="Receipt" style="max-width:100%;border-radius:8px;margin-bottom:1rem">
<p><strong>${escapeHtml(tx.description)}</strong></p>
<p class="amount">${formatMoney(amount, 100n)}</p>
<dl>
<dt>Date</dt><dd>${escapeHtml(tx.datePosted.slice(0, 10))}</dd>
<dt>Expense account</dt><dd>${escapeHtml(
          (expenseSplit && accountNames.get(expenseSplit.accountGuid)) ?? "Unknown",
        )}</dd>
<dt>Paid from</dt><dd>${escapeHtml(
          (paymentSplit && accountNames.get(paymentSplit.accountGuid)) ?? "Unknown",
        )}</dd>
${memo ? `<dt>Memo</dt><dd>${escapeHtml(memo)}</dd>` : ""}
</dl>
</div>
<p><a href="/app/receipts">Back to receipts</a></p>`,
      ),
      200,
    );
  }

  private async createReceiptExpense(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const file = body.image;
    if (!(file instanceof File))
      return this.newReceiptPage(c, "Choose a receipt photo.");
    const description = formValue(body, "description");
    const date = formValue(body, "date");
    const expenseAccount = formValue(body, "expense_account");
    const paymentAccount = formValue(body, "payment_account");
    if (!description || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return this.newReceiptPage(c, "Fill in a description and a valid date.");
    }
    let amount: Money;
    try {
      amount = parseMoneyHalfUp(formValue(body, "amount"), 100n);
    } catch {
      return this.newReceiptPage(c, "Enter an amount like 42.00.");
    }
    if (isZeroMoney(amount) || amount.num < 0n) {
      return this.newReceiptPage(c, "Enter a positive amount.");
    }
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document?.account(expenseAccount) || !document.account(paymentAccount)) {
      return this.newReceiptPage(c, "Choose valid accounts.");
    }
    const currency = this.bookById(bookId)?.currency ?? "USD";
    const extension =
      (file.type.split("/")[1] ?? "jpg").replace(/[^a-z0-9]/gi, "") || "jpg";
    const bytes = new Uint8Array(await file.arrayBuffer());
    const relativePath = await this.receipts.save(bookId, bytes, extension);

    const txGuid = newGuid();
    document.postTransaction(
      {
        currency: { space: "CURRENCY", id: currency },
        datePosted: gncTimestamp(date),
        dateEntered: gncTimestamp(date),
        description,
        splits: [
          { accountGuid: expenseAccount, value: amount },
          { accountGuid: paymentAccount, value: negateMoney(amount) },
        ],
      },
      { transaction: txGuid, splits: [newGuid(), newGuid()] },
    );
    document.setTransactionDocLink(txGuid, relativePath);
    await this.store.save(bookId, document, nowIso());
    const actor = this.actorForSession(session);
    this.recordTransactionProvenance(bookId, txGuid, actor, {
      kind: "receipt",
      label: "Receipt expense",
    });
    this.logAudit(
      bookId,
      actor,
      "create_receipt",
      `Created receipt expense "${description}" for ${formatMoney(amount, 100n)}`,
      txGuid,
    );
    const secure = new URL(c.req.url).protocol === "https:";
    c.header(
      "Set-Cookie",
      sessionCookie(
        RECEIPT_EXPENSE_ACCOUNT_COOKIE,
        expenseAccount,
        secure,
        RECEIPT_PREFERENCE_COOKIE_SECONDS,
      ),
      { append: true },
    );
    c.header(
      "Set-Cookie",
      sessionCookie(
        RECEIPT_PAYMENT_ACCOUNT_COOKIE,
        paymentAccount,
        secure,
        RECEIPT_PREFERENCE_COOKIE_SECONDS,
      ),
      { append: true },
    );
    return c.redirect("/app/receipts");
  }

  private async statementFile(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const importId = c.req.param("importId") ?? "";
    const statementImport = this.statementImportById(importId, bookId);
    if (!statementImport?.file_path) return c.text("Statement not found", 404);
    let bytes: Uint8Array | null;
    try {
      bytes = await this.statements.load(bookId, statementImport.file_path);
    } catch (error) {
      console.error(
        "statement_file_load_failed",
        error instanceof Error ? error.message : String(error),
      );
      bytes = null;
    }
    if (!bytes) return c.text("Statement not found", 404);
    const filename = (statementImport.original_filename ?? "statement.txt").replaceAll(
      '"',
      "",
    );
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    return new Response(copy, {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": `inline; filename="${filename}"`,
        "x-content-type-options": "nosniff",
      },
    });
  }

  private async receiptImage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const txGuid = c.req.param("txGuid") ?? "";
    const document = await this.store.get(bookId);
    const docLink = document?.transaction(txGuid)?.docLink;
    if (!docLink) return c.text("Not found", 404);
    const bytes = await this.receipts.load(bookId, docLink);
    if (!bytes) return c.text("Not found", 404);
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    const extension = docLink.slice(docLink.lastIndexOf(".")).toLowerCase();
    const contentType =
      extension === ".png"
        ? "image/png"
        : extension === ".webp"
          ? "image/webp"
          : extension === ".gif"
            ? "image/gif"
            : "image/jpeg";
    return new Response(copy, { headers: { "content-type": contentType } });
  }

  // MARK: - GnuCash parity additions: SQLite export, calculator, loan, payments, aging, portfolio, employees

  private documentInvoiceTotal(document: GncXmlDocument, guid: string): Money {
    return document
      .invoiceEntries(guid)
      .reduce(
        (sum, entry) => addMoney(sum, document.calculateEntryTotals(entry).total),
        money(0n),
      );
  }

  private documentBillTotal(document: GncXmlDocument, guid: string): Money {
    return document
      .billEntries(guid)
      .reduce(
        (sum, entry) => addMoney(sum, document.calculateEntryTotals(entry).total),
        money(0n),
      );
  }

  private documentInvoiceOutstanding(
    document: GncXmlDocument,
    invoice: NonNullable<ReturnType<GncXmlDocument["invoice"]>>,
  ): Money {
    const total = this.documentInvoiceTotal(document, invoice.guid);
    if (!invoice.datePosted) return money(0n);
    if (invoice.postLotGuid && invoice.receivableAccountGuid) {
      return document.lotBalance(invoice.receivableAccountGuid, invoice.postLotGuid);
    }
    return total;
  }

  private documentBillOutstanding(
    document: GncXmlDocument,
    bill: NonNullable<ReturnType<GncXmlDocument["bill"]>>,
  ): Money {
    const total = this.documentBillTotal(document, bill.guid);
    if (!bill.datePosted) return money(0n);
    if (bill.postLotGuid && bill.payableAccountGuid) {
      return negateMoney(
        document.lotBalance(bill.payableAccountGuid, bill.postLotGuid),
      );
    }
    return total;
  }

  private documentPartyName(
    document: GncXmlDocument,
    kind: "invoice" | "bill",
    guid: string,
  ): string {
    if (kind === "invoice") {
      const invoice = document.invoice(guid);
      return invoice
        ? (document.customer(invoice.customerGuid)?.name ?? "Unknown client")
        : "Unknown client";
    }
    const bill = document.bill(guid);
    return bill
      ? (document.vendor(bill.vendorGuid)?.name ?? "Unknown vendor")
      : "Unknown vendor";
  }

  private async exportSqlite(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const book = this.activeBook(c);
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    if (document instanceof SqliteBookDocument) {
      return c.text(
        "SQLite export is not available for large books stored in SQLite mode. Use Download .gnucash file (XML) instead; desktop GnuCash opens it directly.",
        409,
      );
    }
    const bytes = await serializeSqliteBook(document, sqliteWasm);
    const body = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(body).set(bytes);
    return new Response(body, {
      headers: {
        "content-type": "application/vnd.sqlite3",
        "content-disposition": `attachment; filename="${bookExportFilename(book.name).replace(/\.gnucash(\.gz)?$/, ".sqlite.gnucash")}"`,
      },
    });
  }

  private async financialCalculatorPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const solveForRaw = c.req.query("solve_for") ?? "future_value";
    const solveFor = (
      ["future_value", "present_value", "payment", "periods", "periodic_rate"].includes(
        solveForRaw,
      )
        ? solveForRaw
        : "future_value"
    ) as "future_value" | "present_value" | "payment" | "periods" | "periodic_rate";
    const presentValueRaw = c.req.query("present_value") ?? "1000";
    const futureValueRaw = c.req.query("future_value") ?? "0";
    const paymentRaw = c.req.query("payment") ?? "0";
    const rateRaw = c.req.query("periodic_rate") ?? "0.005";
    const periodsRaw = c.req.query("periods") ?? "12";
    const due = c.req.query("due") === "on";
    const hasQuery = c.req.query("solve_for") !== undefined;
    let result = "";
    if (hasQuery) {
      try {
        const calc = financialCalculator({
          solveFor,
          ...(solveFor !== "present_value"
            ? { presentValue: parseDecimal(presentValueRaw || "0") }
            : {}),
          ...(solveFor !== "future_value"
            ? { futureValue: parseDecimal(futureValueRaw || "0") }
            : {}),
          ...(solveFor !== "payment"
            ? { payment: parseDecimal(paymentRaw || "0") }
            : {}),
          ...(solveFor !== "periodic_rate"
            ? { periodicRate: parseDecimal(rateRaw || "0") }
            : {}),
          ...(solveFor !== "periods" ? { periods: Number(periodsRaw || "0") } : {}),
          dueAtBeginning: due,
        });
        result = `<div class="card" style="margin-top:1rem"><h2 style="margin-top:0">Result</h2>
<table><tbody>
<tr><td>Present value (PV)</td><td class="amount">${escapeHtml(calc.presentValue)}</td></tr>
<tr><td>Future value (FV)</td><td class="amount">${escapeHtml(calc.futureValue)}</td></tr>
<tr><td>Payment (PMT)</td><td class="amount">${escapeHtml(calc.payment)}</td></tr>
<tr><td>Periodic rate</td><td class="amount">${escapeHtml(calc.periodicRate)}</td></tr>
<tr><td>Periods</td><td class="amount">${escapeHtml(calc.periods)}</td></tr>
</tbody></table><p class="muted">${escapeHtml(calc.formula)}</p></div>`;
      } catch (error) {
        result = `<p class="error">${escapeHtml(error instanceof Error ? error.message : String(error))}</p>`;
      }
    }
    return c.html(
      this.appPage(
        c,
        "Financial calculator",
        `<h1>Financial calculator</h1>
<p class="muted">Desktop GnuCash's Financial Calculator: solve for future value, present value, payment, number of periods or periodic rate with exact rational arithmetic. Use GnuCash's sign convention (money received positive, money paid negative).</p>
<form method="get" action="/app/tools/calculator" class="card form-card">
<label for="solve_for">Solve for</label>
<select id="solve_for" name="solve_for">${[
          ["future_value", "Future value (FV)"],
          ["present_value", "Present value (PV)"],
          ["payment", "Payment (PMT)"],
          ["periods", "Number of periods (N)"],
          ["periodic_rate", "Periodic rate (I/Y per period, decimal)"],
        ]
          .map(
            ([value, label]) =>
              `<option value="${value}"${value === solveFor ? " selected" : ""}>${label}</option>`,
          )
          .join("")}</select>
<label for="present_value">Present value (PV)</label>
<input id="present_value" name="present_value" value="${escapeHtml(presentValueRaw)}">
<label for="future_value">Future value (FV)</label>
<input id="future_value" name="future_value" value="${escapeHtml(futureValueRaw)}">
<label for="payment">Payment (PMT)</label>
<input id="payment" name="payment" value="${escapeHtml(paymentRaw)}">
<label for="periodic_rate">Periodic rate (decimal, e.g. 0.005 = 0.5%)</label>
<input id="periodic_rate" name="periodic_rate" value="${escapeHtml(rateRaw)}">
<label for="periods">Periods (N)</label>
<input id="periods" name="periods" value="${escapeHtml(periodsRaw)}">
<label><input type="checkbox" name="due" ${due ? "checked" : ""}> Payments at the beginning of each period</label>
<button type="submit">Calculate</button>
</form>
${result}
<p><a href="/app/help">Help</a> · <a href="/app/books">Back to books</a></p>`,
      ),
      200,
    );
  }

  private async loanRepaymentPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const principalRaw = c.req.query("principal") ?? "10000";
    const rateRaw = c.req.query("annual_rate_percent") ?? "6";
    const termRaw = c.req.query("term_months") ?? "12";
    const firstDateRaw = c.req.query("first_payment_date") ?? nowIso().slice(0, 10);
    const extraRaw = c.req.query("extra_monthly") ?? "0";
    const hasQuery = c.req.query("principal") !== undefined;
    let output = "";
    if (hasQuery) {
      try {
        const schedule = loanRepaymentSchedule({
          principal: parseDecimal(principalRaw || "0"),
          annualRatePercent: rateRaw || "0",
          termMonths: Number(termRaw || "0"),
          firstPaymentDate: firstDateRaw,
          extraMonthly: parseDecimal(extraRaw || "0"),
        });
        const rows = schedule.rows
          .map(
            (row) =>
              `<tr><td>${row.paymentNumber}</td><td>${escapeHtml(row.date)}</td><td class="amount">${formatMoney(row.payment, 100n)}</td><td class="amount">${formatMoney(row.interest, 100n)}</td><td class="amount">${formatMoney(row.principal, 100n)}</td><td class="amount">${formatMoney(row.balance, 100n)}</td></tr>`,
          )
          .join("");
        output = `<div class="card" style="margin-top:1rem"><h2 style="margin-top:0">Payment schedule</h2>
<p><strong>Monthly payment: ${formatMoney(schedule.scheduledPayment, 100n)}</strong> &middot; Total interest ${formatMoney(schedule.totalInterest, 100n)} &middot; Total paid ${formatMoney(schedule.totalPaid, 100n)}</p>
<table><thead><tr><th>#</th><th>Date</th><th class="amount">Payment</th><th class="amount">Interest</th><th class="amount">Principal</th><th class="amount">Balance</th></tr></thead><tbody>${rows}</tbody></table></div>`;
      } catch (error) {
        output = `<p class="error">${escapeHtml(error instanceof Error ? error.message : String(error))}</p>`;
      }
    }
    return c.html(
      this.appPage(
        c,
        "Loan repayment calculator",
        `<h1>Loan repayment calculator</h1>
<p class="muted">Desktop GnuCash's Loan Repayment Calculator: fixed-rate monthly amortisation with exact rational interest/principal splits. Nothing is posted to the book unless you enter the transactions yourself.</p>
<form method="get" action="/app/tools/loan" class="card form-card">
<label for="principal">Loan amount</label>
<input id="principal" name="principal" value="${escapeHtml(principalRaw)}" required>
<label for="annual_rate_percent">Annual interest rate (%)</label>
<input id="annual_rate_percent" name="annual_rate_percent" value="${escapeHtml(rateRaw)}" required>
<label for="term_months">Term (months)</label>
<input id="term_months" name="term_months" type="number" min="1" max="600" value="${escapeHtml(termRaw)}" required>
<label for="first_payment_date">First payment date</label>
<input id="first_payment_date" name="first_payment_date" type="date" value="${escapeHtml(firstDateRaw)}" required>
<label for="extra_monthly">Extra monthly payment (optional)</label>
<input id="extra_monthly" name="extra_monthly" value="${escapeHtml(extraRaw)}">
<button type="submit">Calculate schedule</button>
</form>
${output}`,
      ),
      200,
    );
  }

  private async payInvoiceRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const invoice = document?.invoice(guid);
    if (!invoice || !document) return c.text("Invoice not found", 404);
    if (!invoice.datePosted || !invoice.postLotGuid || !invoice.receivableAccountGuid) {
      return this.invoiceDetailPage(
        c,
        guid,
        "Post the invoice before recording a payment.",
      );
    }
    const body = await c.req.parseBody();
    const accountGuid = formValue(body, "account");
    const date = formValue(body, "payment_date");
    const description =
      formValue(body, "description") || `Payment for Invoice ${invoice.invoiceNumber}`;
    if (!document.account(accountGuid) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return this.invoiceDetailPage(c, guid, "Choose a valid account and date.");
    }
    const outstanding = this.documentInvoiceOutstanding(document, invoice);
    let amount: Money;
    try {
      amount = parseMoneyHalfUp(
        formValue(body, "amount") || formatMoney(outstanding, 100n),
        100n,
      );
    } catch {
      return this.invoiceDetailPage(c, guid, "Enter a valid payment amount.");
    }
    if (
      amount.num <= 0n ||
      amount.num * outstanding.denom > outstanding.num * amount.denom
    ) {
      return this.invoiceDetailPage(
        c,
        guid,
        "Payment must be greater than zero and no more than the outstanding balance.",
      );
    }
    const txGuid = newGuid();
    document.postTransaction(
      {
        currency: {
          space: "CURRENCY",
          id: invoice.currency?.id ?? this.bookById(bookId)?.currency ?? "USD",
        },
        datePosted: gncTimestamp(date),
        dateEntered: gncTimestamp(date),
        description,
        splits: [
          { accountGuid, value: amount },
          {
            accountGuid: invoice.receivableAccountGuid,
            value: negateMoney(amount),
            lotGuid: invoice.postLotGuid,
          },
        ],
      },
      { transaction: txGuid, splits: [newGuid(), newGuid()] },
    );
    await this.store.save(bookId, document, nowIso());
    const actor = this.actorForSession(session);
    this.recordTransactionProvenance(bookId, txGuid, actor, {
      kind: "invoice_payment",
      label: `Payment for Invoice ${invoice.invoiceNumber}`,
      ref: guid,
    });
    this.logAudit(
      bookId,
      actor,
      "pay_invoice",
      `Recorded payment of ${formatMoney(amount, 100n)} for invoice "${invoice.invoiceNumber}"`,
      guid,
    );
    return c.redirect(`/app/invoices/${guid}`);
  }

  private async payBillRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const bill = document?.bill(guid);
    if (!bill || !document) return c.text("Bill not found", 404);
    if (!bill.datePosted || !bill.postLotGuid || !bill.payableAccountGuid) {
      return this.billDetailPage(c, guid, "Post the bill before recording a payment.");
    }
    const body = await c.req.parseBody();
    const accountGuid = formValue(body, "account");
    const date = formValue(body, "payment_date");
    const description =
      formValue(body, "description") || `Payment for Bill ${bill.billNumber}`;
    if (!document.account(accountGuid) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return this.billDetailPage(c, guid, "Choose a valid account and date.");
    }
    const outstanding = this.documentBillOutstanding(document, bill);
    let amount: Money;
    try {
      amount = parseMoneyHalfUp(
        formValue(body, "amount") || formatMoney(outstanding, 100n),
        100n,
      );
    } catch {
      return this.billDetailPage(c, guid, "Enter a valid payment amount.");
    }
    if (
      amount.num <= 0n ||
      amount.num * outstanding.denom > outstanding.num * amount.denom
    ) {
      return this.billDetailPage(
        c,
        guid,
        "Payment must be greater than zero and no more than the outstanding balance.",
      );
    }
    const txGuid = newGuid();
    document.postTransaction(
      {
        currency: {
          space: "CURRENCY",
          id: bill.currency?.id ?? this.bookById(bookId)?.currency ?? "USD",
        },
        datePosted: gncTimestamp(date),
        dateEntered: gncTimestamp(date),
        description,
        splits: [
          {
            accountGuid: bill.payableAccountGuid,
            value: amount,
            lotGuid: bill.postLotGuid,
          },
          { accountGuid, value: negateMoney(amount) },
        ],
      },
      { transaction: txGuid, splits: [newGuid(), newGuid()] },
    );
    await this.store.save(bookId, document, nowIso());
    const actor = this.actorForSession(session);
    this.recordTransactionProvenance(bookId, txGuid, actor, {
      kind: "bill_payment",
      label: `Payment for Bill ${bill.billNumber}`,
      ref: guid,
    });
    this.logAudit(
      bookId,
      actor,
      "pay_bill",
      `Recorded payment of ${formatMoney(amount, 100n)} for bill "${bill.billNumber}"`,
      guid,
    );
    return c.redirect(`/app/bills/${guid}`);
  }

  private async ownerReportPage(c: BookContext, print = false): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const kindRaw = (c.req.query("kind") ?? "customer").trim();
    const kind = kindRaw === "vendor" ? "vendor" : "customer";
    const owners = (
      kind === "customer" ? document.customers() : document.vendors()
    ).sort((left, right) => left.name.localeCompare(right.name));
    const today = nowIso().slice(0, 10);
    const asOf = (c.req.query("as_of") ?? today).trim() || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      return c.text("Enter a valid as-of date (YYYY-MM-DD).", 400);
    }
    const selectedParam = (c.req.query("owner") ?? "").trim();
    const selected =
      owners.find((owner) => owner.guid === selectedParam) ?? owners[0] ?? null;
    const ownerOptions = owners
      .map(
        (owner) =>
          `<option value="${escapeHtml(owner.guid)}"${selected?.guid === owner.guid ? " selected" : ""}>${escapeHtml(owner.name)}</option>`,
      )
      .join("");
    const selector = `<div class="card filter-bar" style="margin-bottom:1rem">
<div class="filter-fields">
<div class="filter-field"><label for="kind">Report type</label>
<select id="kind" name="kind"><option value="customer"${kind === "customer" ? " selected" : ""}>Customer (invoices/payments)</option><option value="vendor"${kind === "vendor" ? " selected" : ""}>Vendor (bills/payments)</option></select></div>
<div class="filter-field"><label for="owner">Owner</label>
<select id="owner" name="owner">${ownerOptions}</select></div>
<div class="filter-field"><label for="as_of">As of</label>
<input id="as_of" name="as_of" type="date" value="${escapeHtml(asOf)}"></div>
<button type="submit">Apply</button>
</div>
</div>`;
    if (!selected) {
      return c.html(
        this.appPage(
          c,
          "Owner Report",
          `<h1>Owner Report</h1>
<form method="get" action="/app/reports/owner" class="card filter-bar">${selector}</form>
<p class="muted">No ${kind === "customer" ? "customers" : "vendors"} yet.</p>
<p><a href="/app/reports">Back to Reports</a></p>`,
        ),
        200,
      );
    }
    const report = ownerReport(document, kind, selected.guid, asOf);
    const statementTitle = `${report.owner.name} (${kind === "customer" ? "Customer" : "Vendor"})`;
    const eventsHtml = report.events
      .map(
        (event) =>
          `<tr><td>${escapeHtml(event.date)}</td><td>${escapeHtml(event.type)}</td><td>${escapeHtml(event.number)}</td><td>${escapeHtml(event.description)}</td><td class="amount">${formatReportMoney(event.amount)}</td><td class="amount">${formatReportMoney(event.runningBalance)}</td></tr>`,
      )
      .join("");
    const aging = report.aging;
    const agingRows = aging.rows
      .map(
        (row) =>
          `<tr><td>${escapeHtml(row.number)}</td><td>${escapeHtml(row.dueDate)}</td><td class="amount">${formatReportMoney(row.total)}</td><td class="amount">${formatReportMoney(row.outstanding)}</td><td class="amount">${formatReportMoney(row.current)}</td><td class="amount">${formatReportMoney(row.days1To30)}</td><td class="amount">${formatReportMoney(row.days31To60)}</td><td class="amount">${formatReportMoney(row.days61To90)}</td><td class="amount">${formatReportMoney(row.over90)}</td></tr>`,
      )
      .join("");
    const body = `<div class="card" style="margin-top:1rem">
<p><strong>${escapeHtml(report.owner.name)}</strong>${report.owner.number ? ` · ${escapeHtml(report.owner.number)}` : ""}${report.owner.email ? ` · ${escapeHtml(report.owner.email)}` : ""}${report.owner.phone ? ` · ${escapeHtml(report.owner.phone)}` : ""}</p>
${report.owner.address ? `<p class="muted">${escapeHtml(report.owner.address)}</p>` : ""}
<p class="muted">Charged ${formatReportMoney(report.totals.charged)} · Paid ${formatReportMoney(report.totals.paid)} · Outstanding ${formatReportMoney(report.totals.outstanding)} as of ${escapeHtml(asOf)}</p>
</div>
<div style="overflow-x:auto">
<table>
<thead><tr><th>Date</th><th>Type</th><th>Number</th><th>Description</th><th class="amount">Amount</th><th class="amount">Running balance</th></tr></thead>
<tbody>${eventsHtml || `<tr><td colspan="6" class="muted">No posted ${kind === "customer" ? "invoices or payments" : "bills or payments"} through this date.</td></tr>`}</tbody>
</table>
</div>
<h2>${kind === "customer" ? "Receivable" : "Payable"} aging</h2>
<div style="overflow-x:auto">
<table>
<thead><tr><th>Document</th><th>Due</th><th class="amount">Total</th><th class="amount">Outstanding</th><th class="amount">Current</th><th class="amount">1-30</th><th class="amount">31-60</th><th class="amount">61-90</th><th class="amount">90+</th></tr></thead>
<tbody>${agingRows || `<tr><td colspan="9" class="muted">No open items as of ${escapeHtml(asOf)}.</td></tr>`}
<tr class="total grand-total"><td colspan="2">Totals</td><td class="amount">${formatReportMoney(aging.totals.total)}</td><td class="amount">${formatReportMoney(aging.totals.outstanding)}</td><td class="amount">${formatReportMoney(aging.totals.current)}</td><td class="amount">${formatReportMoney(aging.totals.days1To30)}</td><td class="amount">${formatReportMoney(aging.totals.days31To60)}</td><td class="amount">${formatReportMoney(aging.totals.days61To90)}</td><td class="amount">${formatReportMoney(aging.totals.over90)}</td></tr></tbody>
</table>
</div>`;
    if (print) {
      return c.html(
        reportPrintPage("Owner Report", `${statementTitle} · as of ${asOf}`, body),
        200,
      );
    }
    return c.html(
      this.appPage(
        c,
        "Owner Report",
        `<h1>Owner Report</h1>
<p class="muted">Desktop GnuCash's Customer/Vendor Report: posted documents and linked payments in date order with a running balance, plus an embedded aging summary. Payments are matched through the real GnuCash lot assignments.</p>
<form method="get" action="/app/reports/owner">${selector}</form>
${body}
<p><a href="/app/reports/owner/print?kind=${encodeURIComponent(kind)}&owner=${encodeURIComponent(selected.guid)}&as_of=${encodeURIComponent(asOf)}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async agingReportPage(
    c: BookContext,
    kind: "receivable" | "payable",
    print = false,
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const today = nowIso().slice(0, 10);
    const asOf = (c.req.query("as_of") ?? today).trim() || today;
    const items = (kind === "receivable" ? document.invoices() : document.bills())
      .filter((entry) => entry.datePosted)
      .map((entry) => {
        const isInvoice = kind === "receivable";
        const docKind = isInvoice ? "invoice" : "bill";
        const total = isInvoice
          ? this.documentInvoiceTotal(document, entry.guid)
          : this.documentBillTotal(document, entry.guid);
        const outstanding = isInvoice
          ? this.documentInvoiceOutstanding(
              document,
              entry as NonNullable<ReturnType<GncXmlDocument["invoice"]>>,
            )
          : this.documentBillOutstanding(
              document,
              entry as NonNullable<ReturnType<GncXmlDocument["bill"]>>,
            );
        const terms = entry.termsGuid ? document.billTerm(entry.termsGuid) : undefined;
        const base = (entry.datePosted ?? entry.dateOpened).slice(0, 10);
        const dueDate = businessDueDate(terms, base);
        return {
          guid: entry.guid,
          kind: docKind as "invoice" | "bill",
          number: isInvoice
            ? (entry as NonNullable<ReturnType<GncXmlDocument["invoice"]>>)
                .invoiceNumber
            : (entry as NonNullable<ReturnType<GncXmlDocument["bill"]>>).billNumber,
          party: this.documentPartyName(
            document,
            docKind as "invoice" | "bill",
            entry.guid,
          ),
          date: entry.dateOpened.slice(0, 10),
          dueDate,
          total,
          outstanding,
        };
      });
    const report = agingReport(items, kind, asOf);
    const title =
      kind === "receivable" ? "Accounts Receivable Aging" : "Accounts Payable Aging";
    const rows = report.rows
      .map(
        (row) =>
          `<tr><td><a href="/app/${row.kind === "invoice" ? "invoices" : "bills"}/${escapeHtml(row.guid)}">${escapeHtml(row.number)}</a></td><td>${escapeHtml(row.party)}</td><td>${escapeHtml(row.dueDate)}</td><td class="amount">${formatMoney(row.total, 100n)}</td><td class="amount">${formatMoney(row.outstanding, 100n)}</td><td class="amount">${formatMoney(row.current, 100n)}</td><td class="amount">${formatMoney(row.days1To30, 100n)}</td><td class="amount">${formatMoney(row.days31To60, 100n)}</td><td class="amount">${formatMoney(row.days61To90, 100n)}</td><td class="amount">${formatMoney(row.over90, 100n)}</td></tr>`,
      )
      .join("");
    const totals = report.totals;
    const body = `<table>
<thead><tr><th>Document</th><th>Party</th><th>Due</th><th class="amount">Total</th><th class="amount">Outstanding</th><th class="amount">Current</th><th class="amount">1-30</th><th class="amount">31-60</th><th class="amount">61-90</th><th class="amount">90+</th></tr></thead>
<tbody>${rows || `<tr><td colspan="10" class="muted">No open ${kind === "receivable" ? "invoices" : "bills"} as of ${escapeHtml(asOf)}.</td></tr>`}
<tr class="total grand-total"><td colspan="3">Totals</td><td class="amount">${formatMoney(totals.total, 100n)}</td><td class="amount">${formatMoney(totals.outstanding, 100n)}</td><td class="amount">${formatMoney(totals.current, 100n)}</td><td class="amount">${formatMoney(totals.days1To30, 100n)}</td><td class="amount">${formatMoney(totals.days31To60, 100n)}</td><td class="amount">${formatMoney(totals.days61To90, 100n)}</td><td class="amount">${formatMoney(totals.over90, 100n)}</td></tr>
</tbody></table>`;
    if (print) return c.html(reportPrintPage(title, `as of ${asOf}`, body), 200);
    const route =
      kind === "receivable" ? "/app/reports/ar-aging" : "/app/reports/ap-aging";
    return c.html(
      this.appPage(
        c,
        title,
        `<h1>${title}</h1>
<p class="muted">Open ${kind === "receivable" ? "customer invoices" : "vendor bills"} bucketed by due date as of the selected day; balances come from the real A/R or A/P lot assignments, so recorded payments reduce them.</p>
<form method="get" action="${route}" class="card filter-bar"><div class="filter-fields"><div class="filter-field"><label for="as_of">As of</label><input id="as_of" name="as_of" type="date" value="${escapeHtml(asOf)}"></div><button type="submit">Apply</button></div></form>
<div class="card" style="margin-top:1rem">${body}</div>
<p><a href="${route}/print?as_of=${encodeURIComponent(asOf)}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async portfolioReportPage(c: BookContext, print = false): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const bookCurrency = this.bookById(bookId)?.currency ?? "USD";
    const today = nowIso().slice(0, 10);
    const asOf = (c.req.query("as_of") ?? today).trim() || today;
    const accounts = document
      .accounts()
      .filter((account) => account.type === "STOCK" || account.type === "MUTUAL");
    const transactions = accounts.length > 0 ? document.transactions() : [];
    const holdings = accounts.map((account) => {
      let units = money(0n);
      let bookValue = money(0n);
      for (const transaction of transactions) {
        if (transaction.datePosted.slice(0, 10) > asOf) continue;
        for (const split of transaction.splits) {
          if (split.accountGuid === account.guid) {
            units = addMoney(units, split.quantity);
            bookValue = addMoney(bookValue, split.value);
          }
        }
      }
      const symbol = account.commodity?.id ?? account.name;
      const priceEntry = account.commodity
        ? document.nearestPrice(
            account.commodity,
            { space: "CURRENCY", id: bookCurrency },
            asOf,
          )
        : null;
      const marketValue = priceEntry ? multiplyMoney(units, priceEntry.value) : null;
      return {
        accountGuid: account.guid,
        account: accountPath(document, account),
        symbol,
        units,
        bookValue,
        price: priceEntry?.value ?? null,
        priceDate: priceEntry?.time.slice(0, 10) ?? null,
        priceCurrency: priceEntry?.currency.id ?? null,
        marketValue,
      };
    });
    const report = portfolioReport(holdings, { asOf, currency: bookCurrency });
    const rows = report.holdings
      .map(
        (row) =>
          `<tr><td>${escapeHtml(row.account)}</td><td>${escapeHtml(row.symbol)}</td><td class="amount">${escapeHtml(formatDecimal(row.units, 6))}</td><td class="amount">${formatMoney(row.bookValue, 100n)}</td><td class="amount">${row.price ? escapeHtml(formatDecimal(row.price, 6)) : `<span class="muted">no price</span>`}</td><td class="amount">${row.marketValue ? formatMoney(row.marketValue, 100n) : "—"}</td><td class="amount">${row.unrealizedGain ? formatMoney(row.unrealizedGain, 100n) : "—"}</td></tr>`,
      )
      .join("");
    const body = `<table><thead><tr><th>Account</th><th>Symbol</th><th class="amount">Units</th><th class="amount">Book value</th><th class="amount">Nearest price (${escapeHtml(bookCurrency)})</th><th class="amount">Market value</th><th class="amount">Unrealized gain</th></tr></thead><tbody>
${rows || `<tr><td colspan="7" class="muted">No Stock or Mutual Fund accounts in this book.</td></tr>`}
<tr class="total grand-total"><td colspan="3">Totals</td><td class="amount">${formatMoney(report.totalBookValue, 100n)}</td><td></td><td class="amount">${formatMoney(report.totalMarketValue, 100n)}</td><td class="amount">${formatMoney(report.totalUnrealizedGain, 100n)}</td></tr></tbody></table>
<p class="muted">${report.unpricedAccounts > 0 ? `${report.unpricedAccounts} account${report.unpricedAccounts === 1 ? " has" : "s have"} no price in the Price Database, so market value and gain exclude them. ` : ""}Market values use the nearest stored price on or before the as-of date; Saldima never fetches online quotes.</p>`;
    if (print) {
      return c.html(
        reportPrintPage("Portfolio Report", `as of ${asOf} (${bookCurrency})`, body),
        200,
      );
    }
    return c.html(
      this.appPage(
        c,
        "Portfolio Report",
        `<h1>Portfolio Report</h1>
<form method="get" action="/app/reports/portfolio" class="card filter-bar"><div class="filter-fields"><div class="filter-field"><label for="as_of">As of</label><input id="as_of" name="as_of" type="date" value="${escapeHtml(asOf)}"></div><button type="submit">Apply</button></div></form>
<div class="card" style="margin-top:1rem">${body}</div>
<p><a href="/app/reports/portfolio/print?as_of=${encodeURIComponent(asOf)}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private employeeFormFields(
    document: GncXmlDocument,
    employee?: NonNullable<ReturnType<GncXmlDocument["employee"]>>,
    defaultCurrency = "USD",
  ): string {
    const currency = employee?.currency?.id ?? defaultCurrency;
    const ccardOptions = document
      .accounts()
      .filter(
        (account) =>
          account.type === "CREDIT" ||
          account.type === "CREDITLINE" ||
          account.type === "LIABILITY",
      )
      .map(
        (account) =>
          `<option value="${escapeHtml(account.guid)}"${employee?.ccardGuid === account.guid ? " selected" : ""}>${escapeHtml(accountPath(document, account))}</option>`,
      )
      .join("");
    return `<label for="username">Username</label><input id="username" name="username" required value="${escapeHtml(employee?.username ?? "")}">
<label for="employee_id">Employee ID</label><input id="employee_id" name="employee_id" value="${escapeHtml(employee?.employeeId ?? "")}">
<label for="address_name">Address name</label><input id="address_name" name="address_name" value="${escapeHtml(employee?.addressName ?? "")}">
<label for="address_line1">Address line 1</label><input id="address_line1" name="address_line1" value="${escapeHtml(employee?.addressLine1 ?? "")}">
<label for="address_line2">Address line 2</label><input id="address_line2" name="address_line2" value="${escapeHtml(employee?.addressLine2 ?? "")}">
<label for="phone">Phone</label><input id="phone" name="phone" value="${escapeHtml(employee?.phone ?? "")}">
<label for="email">Email</label><input id="email" name="email" type="email" value="${escapeHtml(employee?.email ?? "")}">
<label for="language">Language</label><input id="language" name="language" value="${escapeHtml(employee?.language ?? "en")}">
<label for="acl">Access control</label><input id="acl" name="acl" value="${escapeHtml(employee?.acl ?? "all")}">
<label for="workday">Workday hours</label><input id="workday" name="workday" value="${escapeHtml(employee ? formatDecimal(employee.workday, 2) : "8")}">
<label for="rate">Hourly rate</label><input id="rate" name="rate" value="${escapeHtml(employee ? formatDecimal(employee.rate, 2) : "0.00")}">
<label for="currency">Currency</label><input id="currency" name="currency" value="${escapeHtml(currency)}">
<label for="ccard">Credit card</label><select id="ccard" name="ccard"><option value="">None</option>${ccardOptions}</select>
<label><input type="checkbox" name="active" ${employee?.active === false ? "" : "checked"}> Active</label>`;
  }

  private async employeesPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const document = await this.store.get(c.get("bookId"));
    const employees = document?.employees() ?? [];
    const rows = employees
      .map(
        (employee) =>
          `<li class="card" style="margin-bottom:0.5rem"><a href="/app/employees/${escapeHtml(employee.guid)}/edit"><strong>${escapeHtml(employee.username || "Employee")}</strong></a> <span class="muted">${escapeHtml(employee.employeeId)} · ${escapeHtml(formatDecimal(employee.rate, 2))} per hour · ${employee.active ? "Active" : "Inactive"}</span></li>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Employees",
        `<h1>Employees</h1>
<div class="actions"><a class="button secondary" href="/app/employees/new">New employee</a><a class="button secondary" href="/app/jobs">Jobs</a><a class="button secondary" href="/app/customers">Customers</a></div>
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No employees yet.</p>`}</ul>`,
      ),
      200,
    );
  }

  private async newEmployeePage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    return c.html(
      this.appPage(
        c,
        "New employee",
        `<h1>New employee</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/employees" class="form-card">${this.employeeFormFields(document, undefined, this.bookById(bookId)?.currency ?? "USD")}<button type="submit">Create employee</button></form>
<p><a href="/app/employees">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async saveEmployeeFromBody(
    c: BookContext,
    existingGuid?: string,
  ): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const username = formValue(body, "username");
    if (!username) {
      return existingGuid
        ? this.editEmployeePage(c, existingGuid, "Enter an employee username.")
        : this.newEmployeePage(c, "Enter an employee username.");
    }
    let workday: Money;
    let rate: Money;
    try {
      workday = parseDecimal(formValue(body, "workday") || "8");
      rate = parseDecimal(formValue(body, "rate") || "0");
    } catch {
      return existingGuid
        ? this.editEmployeePage(c, existingGuid, "Enter valid workday hours and rate.")
        : this.newEmployeePage(c, "Enter valid workday hours and rate.");
    }
    const currency =
      formValue(body, "currency").trim() || this.bookById(bookId)?.currency || "USD";
    if (currency.length > 12) {
      return existingGuid
        ? this.editEmployeePage(c, existingGuid, "Enter a valid currency.")
        : this.newEmployeePage(c, "Enter a valid currency.");
    }
    const ccardGuid = formValue(body, "ccard") || null;
    if (ccardGuid) {
      const ccardAccount = document.account(ccardGuid);
      if (
        !ccardAccount ||
        (ccardAccount.type !== "CREDIT" &&
          ccardAccount.type !== "CREDITLINE" &&
          ccardAccount.type !== "LIABILITY")
      ) {
        return existingGuid
          ? this.editEmployeePage(
              c,
              existingGuid,
              "Choose a credit card or liability account.",
            )
          : this.newEmployeePage(c, "Choose a credit card or liability account.");
      }
    }
    const input = {
      username,
      employeeId: formValue(body, "employee_id"),
      addressName: formValue(body, "address_name"),
      addressLine1: formValue(body, "address_line1"),
      addressLine2: formValue(body, "address_line2"),
      phone: formValue(body, "phone"),
      email: formValue(body, "email"),
      language: formValue(body, "language") || "en",
      acl: formValue(body, "acl") || "all",
      active: formValue(body, "active") === "on",
      workday,
      rate,
      currency: { space: "CURRENCY", id: currency },
      ccardGuid,
    };
    const employee = existingGuid
      ? document.updateEmployee(existingGuid, input)
      : document.createEmployee(input, newGuid());
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      existingGuid ? "update_employee" : "create_employee",
      `${existingGuid ? "Updated" : "Created"} employee "${username}"`,
      employee.guid,
    );
    return c.redirect("/app/employees");
  }

  private async createEmployeeRoute(c: BookContext): Promise<Response> {
    return this.saveEmployeeFromBody(c);
  }

  private async editEmployeePage(
    c: BookContext,
    guid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const document = await this.store.get(c.get("bookId"));
    const employee = document?.employee(guid);
    if (!employee || !document) return c.text("Employee not found", 404);
    return c.html(
      this.appPage(
        c,
        "Edit employee",
        `<h1>Edit employee</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/employees/${escapeHtml(guid)}" class="form-card">${this.employeeFormFields(document, employee, this.bookById(c.get("bookId"))?.currency ?? "USD")}<button type="submit">Save employee</button></form>
<form method="post" action="/app/employees/${escapeHtml(guid)}/delete" class="form-card"><button type="submit" class="danger">Delete employee</button></form>
<p><a href="/app/employees">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateEmployeeRoute(c: BookContext): Promise<Response> {
    return this.saveEmployeeFromBody(c, c.req.param("guid") ?? "");
  }

  private async deleteEmployeeRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (document?.employee(guid)) {
      if (document.employeeInUse(guid)) {
        return this.editEmployeePage(
          c,
          guid,
          "This employee is used by a voucher/invoice and cannot be deleted.",
        );
      }
      document.deleteEmployee(guid);
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "delete_employee",
        "Deleted employee",
        guid,
      );
    }
    return c.redirect("/app/employees");
  }

  private jobFormFields(
    document: GncXmlDocument,
    job?: NonNullable<ReturnType<GncXmlDocument["job"]>>,
  ): string {
    const owners = [
      ...document.customers().map((entry) => ({
        guid: entry.guid,
        label: `${entry.name} (client)`,
        type: "gncCustomer",
      })),
      ...document.vendors().map((entry) => ({
        guid: entry.guid,
        label: `${entry.name} (vendor)`,
        type: "gncVendor",
      })),
    ];
    const ownerOptions = owners
      .map(
        (owner) =>
          `<option value="${escapeHtml(owner.guid)}" data-type="${owner.type}"${job?.ownerGuid === owner.guid ? " selected" : ""}>${escapeHtml(owner.label)}</option>`,
      )
      .join("");
    const currentType = job?.ownerType || "gncCustomer";
    return `<label for="job_number">Job number</label><input id="job_number" name="job_number" required value="${escapeHtml(job?.jobNumber ?? "")}">
<label for="name">Name</label><input id="name" name="name" required value="${escapeHtml(job?.name ?? "")}">
<label for="reference">Reference</label><input id="reference" name="reference" value="${escapeHtml(job?.reference ?? "")}">
<label for="owner">Owner</label><select id="owner" name="owner"><option value="">None</option>${ownerOptions}</select>
<input type="hidden" name="owner_type" value="${escapeHtml(currentType)}">
<label><input type="checkbox" name="active" ${job?.active === false ? "" : "checked"}> Active</label>`;
  }

  private async jobsPage(c: BookContext): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const document = await this.store.get(c.get("bookId"));
    const jobs = document?.jobs() ?? [];
    const rows = jobs
      .map(
        (job) =>
          `<li class="card" style="margin-bottom:0.5rem"><a href="/app/jobs/${escapeHtml(job.guid)}/edit"><strong>${escapeHtml(job.name || job.jobNumber)}</strong></a> <span class="muted">${escapeHtml(job.jobNumber)} · ${escapeHtml(job.reference)} · ${job.active ? "Active" : "Inactive"}</span></li>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Jobs",
        `<h1>Jobs</h1>
<div class="actions"><a class="button secondary" href="/app/jobs/new">New job</a><a class="button secondary" href="/app/customers">Customers</a><a class="button secondary" href="/app/vendors">Vendors</a></div>
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No jobs yet.</p>`}</ul>`,
      ),
      200,
    );
  }

  private async newJobPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const document = await this.store.get(c.get("bookId"));
    if (!document) return c.text("Book not found", 404);
    return c.html(
      this.appPage(
        c,
        "New job",
        `<h1>New job</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/jobs" class="form-card">${this.jobFormFields(document)}<button type="submit">Create job</button></form>
<p><a href="/app/jobs">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async saveJobFromBody(
    c: BookContext,
    existingGuid?: string,
  ): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    const name = formValue(body, "name");
    if (!name)
      return existingGuid
        ? this.editJobPage(c, existingGuid, "Enter a job name.")
        : this.newJobPage(c, "Enter a job name.");
    const ownerGuid = formValue(body, "owner");
    const ownerType = ownerGuid
      ? document.customer(ownerGuid)
        ? "gncCustomer"
        : document.vendor(ownerGuid)
          ? "gncVendor"
          : formValue(body, "owner_type") || "gncCustomer"
      : "";
    const input = {
      jobNumber: formValue(body, "job_number"),
      name,
      reference: formValue(body, "reference"),
      ownerGuid,
      ownerType,
      active: formValue(body, "active") === "on",
    };
    const job = existingGuid
      ? document.updateJob(existingGuid, input)
      : document.createJob(input, newGuid());
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      existingGuid ? "update_job" : "create_job",
      `${existingGuid ? "Updated" : "Created"} job "${name}"`,
      job.guid,
    );
    return c.redirect("/app/jobs");
  }

  private async createJobRoute(c: BookContext): Promise<Response> {
    return this.saveJobFromBody(c);
  }

  private async editJobPage(
    c: BookContext,
    guid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const document = await this.store.get(c.get("bookId"));
    const job = document?.job(guid);
    if (!job || !document) return c.text("Job not found", 404);
    return c.html(
      this.appPage(
        c,
        "Edit job",
        `<h1>Edit job</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/jobs/${escapeHtml(guid)}" class="form-card">${this.jobFormFields(document, job)}<button type="submit">Save job</button></form>
<form method="post" action="/app/jobs/${escapeHtml(guid)}/delete" class="form-card"><button type="submit" class="danger">Delete job</button></form>
<p><a href="/app/jobs">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateJobRoute(c: BookContext): Promise<Response> {
    return this.saveJobFromBody(c, c.req.param("guid") ?? "");
  }

  private async deleteJobRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (document?.job(guid)) {
      document.deleteJob(guid);
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "delete_job",
        "Deleted job",
        guid,
      );
    }
    return c.redirect("/app/jobs");
  }

  private billingTermFields(
    term?: NonNullable<ReturnType<GncXmlDocument["billTerm"]>>,
  ): string {
    const proximo = term?.dueDay !== null && term?.dueDay !== undefined;
    return `<label for="name">Name</label><input id="name" name="name" required value="${escapeHtml(term?.name ?? "")}">
<label for="description">Description</label><input id="description" name="description" value="${escapeHtml(term?.description ?? "")}">
<label for="term_kind">Type</label>
<select id="term_kind" name="term_kind"><option value="days"${proximo ? "" : " selected"}>Days</option><option value="proximo"${proximo ? " selected" : ""}>Proximo (due day / cutoff day)</option></select>
<label for="due_days">Due days</label><input id="due_days" name="due_days" type="number" min="0" value="${term?.dueDays !== null && term?.dueDays !== undefined ? term.dueDays : 30}">
<label for="discount_days">Discount days</label><input id="discount_days" name="discount_days" type="number" min="0" value="${term?.discountDays !== null && term?.discountDays !== undefined ? term.discountDays : ""}">
<label for="discount">Discount (%)</label><input id="discount" name="discount" value="${term?.discount ? escapeHtml(formatDecimal(term.discount, 4).replace(/0+$/, "").replace(/\.$/, "")) : ""}">
<label for="due_day">Proximo due day</label><input id="due_day" name="due_day" type="number" min="1" max="31" value="${term?.dueDay ?? ""}">
<label for="cutoff_day">Proximo cutoff day</label><input id="cutoff_day" name="cutoff_day" type="number" min="1" max="31" value="${term?.cutoffDay ?? ""}">`;
  }

  private parseBillingTermBody(body: Record<string, unknown>) {
    const kind = formValue(body, "term_kind") || "days";
    const daysFields = {
      name: formValue(body, "name"),
      description: formValue(body, "description"),
      ...(formValue(body, "due_days")
        ? { dueDays: Number(formValue(body, "due_days")) }
        : {}),
      ...(formValue(body, "discount_days")
        ? { discountDays: Number(formValue(body, "discount_days")) }
        : {}),
      ...(formValue(body, "discount")
        ? { discount: parseDecimal(formValue(body, "discount")) }
        : {}),
    };
    if (kind === "proximo") {
      return {
        name: formValue(body, "name"),
        description: formValue(body, "description"),
        dueDay: Number(formValue(body, "due_day") || "0"),
        cutoffDay: Number(formValue(body, "cutoff_day") || "0"),
        ...(formValue(body, "discount_days")
          ? { discountDays: Number(formValue(body, "discount_days")) }
          : {}),
        ...(formValue(body, "discount")
          ? { discount: parseDecimal(formValue(body, "discount")) }
          : {}),
      };
    }
    return daysFields;
  }

  private async billingTermsPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const document = await this.store.get(c.get("bookId"));
    const terms = document?.billTerms() ?? [];
    const rows = terms
      .map(
        (term) =>
          `<li class="card" style="margin-bottom:0.5rem"><a href="/app/billing-terms/${escapeHtml(term.guid)}/edit"><strong>${escapeHtml(term.name)}</strong></a> <span class="muted">${term.dueDays !== null ? `${term.dueDays} days` : `Proximo due day ${term.dueDay}, cutoff ${term.cutoffDay}`}${term.discount ? ` · ${formatDecimal(term.discount, 2)}% discount` : ""}</span></li>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Billing terms",
        `<h1>Billing terms</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">Due-date and early-payment discount terms used on invoices and bills (Net 30, 2/10 etc.).</p>
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No billing terms yet.</p>`}</ul>
<div class="card form-card"><h2 style="margin-top:0">New billing term</h2><form method="post" action="/app/billing-terms">${this.billingTermFields()}<button type="submit">Create billing term</button></form></div>`,
      ),
      200,
    );
  }

  private async createBillingTermRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    try {
      const input = this.parseBillingTermBody(body);
      if (!input.name) return this.billingTermsPage(c, "Enter a billing terms name.");
      const term = document.createBillTerm(input, newGuid());
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "create_billterm",
        `Created billing terms "${term.name}"`,
        term.guid,
      );
    } catch (error) {
      return this.billingTermsPage(
        c,
        error instanceof Error ? error.message : String(error),
      );
    }
    return c.redirect("/app/billing-terms");
  }

  private async editBillingTermPage(
    c: BookContext,
    guid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const document = await this.store.get(c.get("bookId"));
    const term = document?.billTerm(guid);
    if (!term) return c.text("Billing terms not found", 404);
    return c.html(
      this.appPage(
        c,
        "Edit billing terms",
        `<h1>Edit billing terms</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/billing-terms/${escapeHtml(guid)}" class="form-card">${this.billingTermFields(term)}<button type="submit">Save billing terms</button></form>
<form method="post" action="/app/billing-terms/${escapeHtml(guid)}/delete" class="form-card"><button type="submit" class="danger">Delete billing terms</button></form>
<p><a href="/app/billing-terms">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateBillingTermRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document?.billTerm(guid)) return c.text("Billing terms not found", 404);
    try {
      const body = await c.req.parseBody();
      const input = this.parseBillingTermBody(body);
      document.updateBillTerm(guid, input);
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "update_billterm",
        `Updated billing terms "${input.name}"`,
        guid,
      );
    } catch (error) {
      return this.editBillingTermPage(
        c,
        guid,
        error instanceof Error ? error.message : String(error),
      );
    }
    return c.redirect("/app/billing-terms");
  }

  private async deleteBillingTermRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (document?.billTerm(guid)) {
      if (document.billTermInUse(guid))
        return this.editBillingTermPage(
          c,
          guid,
          "This billing term is used by an invoice, bill, customer or vendor and cannot be deleted.",
        );
      document.deleteBillTerm(guid);
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "delete_billterm",
        "Deleted billing terms",
        guid,
      );
    }
    return c.redirect("/app/billing-terms");
  }

  private taxTableEntriesText(
    entries: readonly { accountGuid: string; type: string; amount: Money }[],
  ): string {
    return entries
      .map(
        (entry) =>
          `${entry.accountGuid},${entry.type},${formatDecimal(entry.amount, 4).replace(/0+$/, "").replace(/\.$/, "")}`,
      )
      .join("\n");
  }

  private parseTaxTableEntries(
    document: GncXmlDocument,
    raw: string,
  ): Array<{ accountGuid: string; type: "PERCENT" | "VALUE"; amount: Money }> {
    const entries: Array<{
      accountGuid: string;
      type: "PERCENT" | "VALUE";
      amount: Money;
    }> = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [accountGuid = "", typeRaw = "PERCENT", amountRaw = ""] = trimmed
        .split(",")
        .map((part) => part.trim());
      const normalizedType = typeRaw.toUpperCase();
      if (normalizedType !== "PERCENT" && normalizedType !== "VALUE") {
        throw new Error(
          `Invalid tax-table entry type "${typeRaw}" (expected PERCENT or VALUE)`,
        );
      }
      const type = normalizedType;
      if (!accountGuid || !amountRaw)
        throw new Error(
          `Invalid tax-table entry line: "${trimmed}" (expected account_guid,PERCENT|VALUE,amount)`,
        );
      if (!document.account(accountGuid)) {
        throw new Error(`Unknown tax-table account "${accountGuid}".`);
      }
      const amount = parseDecimal(amountRaw);
      if (amount.num < 0n) {
        throw new Error("Tax-table amounts cannot be negative.");
      }
      entries.push({ accountGuid, type, amount });
    }
    return entries;
  }

  private async taxTablesPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const document = await this.store.get(c.get("bookId"));
    if (!document) return c.text("Book not found", 404);
    const tables = document.taxTables();
    const accountList = document
      .accounts()
      .filter((account) => account.type !== "ROOT")
      .map(
        (account) =>
          `<li><code>${escapeHtml(account.guid)}</code> ${escapeHtml(accountPath(document, account))}</li>`,
      )
      .join("");
    const rows = tables
      .map(
        (table) =>
          `<li class="card" style="margin-bottom:0.5rem"><a href="/app/tax-tables/${escapeHtml(table.guid)}/edit"><strong>${escapeHtml(table.name)}</strong></a> <span class="muted">${table.entries.length} entr${table.entries.length === 1 ? "y" : "ies"}</span></li>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        "Tax tables",
        `<h1>Tax tables</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">GnuCash Tax Tables attach percentage or fixed-amount tax entries to liability accounts for sales/use tax calculations.</p>
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No tax tables yet.</p>`}</ul>
<div class="card form-card"><h2 style="margin-top:0">New tax table</h2>
<form method="post" action="/app/tax-tables">
<label for="name">Name</label><input id="name" name="name" required>
<label for="entries">Entries (one per line: account GUID, PERCENT or VALUE, amount)</label>
<textarea id="entries" name="entries" rows="4" placeholder="account-guid,PERCENT,7"></textarea>
<button type="submit">Create tax table</button>
</form></div>
<details class="card"><summary>Account GUIDs</summary><ul>${accountList}</ul></details>`,
      ),
      200,
    );
  }

  private async createTaxTableRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    try {
      const name = formValue(body, "name");
      if (!name) return this.taxTablesPage(c, "Enter a tax table name.");
      const entries = this.parseTaxTableEntries(document, formValue(body, "entries"));
      const table = document.createTaxTable({ name, entries }, newGuid());
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "create_taxtable",
        `Created tax table "${table.name}"`,
        table.guid,
      );
    } catch (error) {
      return this.taxTablesPage(
        c,
        error instanceof Error ? error.message : String(error),
      );
    }
    return c.redirect("/app/tax-tables");
  }

  private async editTaxTablePage(
    c: BookContext,
    guid: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const document = await this.store.get(c.get("bookId"));
    const table = document?.taxTable(guid);
    if (!table) return c.text("Tax table not found", 404);
    return c.html(
      this.appPage(
        c,
        "Edit tax table",
        `<h1>Edit tax table</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/tax-tables/${escapeHtml(guid)}" class="form-card">
<label for="name">Name</label><input id="name" name="name" required value="${escapeHtml(table.name)}">
<label for="entries">Entries (account GUID, PERCENT or VALUE, amount)</label>
<textarea id="entries" name="entries" rows="4">${escapeHtml(this.taxTableEntriesText(table.entries))}</textarea>
<button type="submit">Save tax table</button>
</form>
<form method="post" action="/app/tax-tables/${escapeHtml(guid)}/delete" class="form-card"><button type="submit" class="danger">Delete tax table</button></form>
<p><a href="/app/tax-tables">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateTaxTableRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document?.taxTable(guid)) return c.text("Tax table not found", 404);
    try {
      const body = await c.req.parseBody();
      const name = formValue(body, "name");
      if (!name) return this.editTaxTablePage(c, guid, "Enter a tax table name.");
      const entries = this.parseTaxTableEntries(document, formValue(body, "entries"));
      document.updateTaxTable(guid, { name, entries });
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "update_taxtable",
        `Updated tax table "${name}"`,
        guid,
      );
    } catch (error) {
      return this.editTaxTablePage(
        c,
        guid,
        error instanceof Error ? error.message : String(error),
      );
    }
    return c.redirect("/app/tax-tables");
  }

  private async deleteTaxTableRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (document?.taxTable(guid)) {
      if (document.taxTableInUse(guid)) {
        return this.editTaxTablePage(
          c,
          guid,
          "This tax table is used by an invoice or bill line and cannot be deleted.",
        );
      }
      document.deleteTaxTable(guid);
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "delete_taxtable",
        "Deleted tax table",
        guid,
      );
    }
    return c.redirect("/app/tax-tables");
  }

  private async securitiesPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const document = await this.store.get(c.get("bookId"));
    if (!document) return c.text("Book not found", 404);
    const commodities = document
      .commodities()
      .filter((commodity) => commodity.space !== "template");
    const rows = commodities
      .map((commodity) => {
        const space = encodeURIComponent(commodity.space);
        const id = encodeURIComponent(commodity.id);
        const inUse = document.commodityInUse(commodity.space, commodity.id);
        return `<li class="card" style="margin-bottom:0.5rem"><a href="/app/securities/${space}/${id}/edit"><strong>${escapeHtml(commodity.space)}:${escapeHtml(commodity.id)}</strong></a> <span class="muted">${escapeHtml(commodity.name ?? "(no name)")} · fraction ${commodity.fraction ?? "—"}${inUse ? " · in use" : ""}</span></li>`;
      })
      .join("");
    return c.html(
      this.appPage(
        c,
        "Securities",
        `<h1>Securities</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">Desktop GnuCash's Security Editor: the currencies, stocks and mutual funds available to accounts and the Price Database.</p>
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No securities yet.</p>`}</ul>
<div class="card form-card"><h2 style="margin-top:0">New security / currency</h2>
<form method="post" action="/app/securities">
<label for="space">Namespace</label><input id="space" name="space" required placeholder="NASDAQ or CURRENCY">
<label for="symbol">Symbol</label><input id="symbol" name="symbol" required placeholder="ACME or EUR">
<label for="security_name">Name</label><input id="security_name" name="security_name" placeholder="Acme Corp">
<label for="fraction">Smallest unit fraction</label><input id="fraction" name="fraction" type="number" min="1" value="100">
<button type="submit">Create security</button>
</form></div>
<p><a href="/app/accounts">Accounts</a> · <a href="/app/prices">Prices</a></p>`,
      ),
      200,
    );
  }

  private async createSecurityRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    try {
      const space = formValue(body, "space");
      const id = formValue(body, "symbol");
      const name = formValue(body, "security_name");
      const fraction = Number(formValue(body, "fraction") || "100");
      document.createCommodity({
        space,
        id,
        ...(name ? { name } : {}),
        fraction,
      });
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "create_security",
        `Created security ${space}:${id}`,
        null,
      );
    } catch (error) {
      return this.securitiesPage(
        c,
        error instanceof Error ? error.message : String(error),
      );
    }
    return c.redirect("/app/securities");
  }

  private async editSecurityPage(
    c: BookContext,
    space: string,
    id: string,
    error = "",
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const document = await this.store.get(c.get("bookId"));
    const commodity = document
      ?.commodities()
      .find((entry) => entry.space === space && entry.id === id);
    if (!commodity) return c.text("Security not found", 404);
    const spaceEnc = encodeURIComponent(space);
    const idEnc = encodeURIComponent(id);
    return c.html(
      this.appPage(
        c,
        "Edit security",
        `<h1>Edit ${escapeHtml(space)}:${escapeHtml(id)}</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/app/securities/${spaceEnc}/${idEnc}" class="form-card">
<label for="security_name">Name</label><input id="security_name" name="security_name" value="${escapeHtml(commodity.name ?? "")}">
<label for="fraction">Smallest unit fraction</label><input id="fraction" name="fraction" type="number" min="1" value="${commodity.fraction ?? 100}">
<button type="submit">Save security</button>
</form>
<form method="post" action="/app/securities/${spaceEnc}/${idEnc}/delete" class="form-card"><button type="submit" class="danger">Delete security</button></form>
<p><a href="/app/securities">Cancel</a></p>`,
      ),
      200,
    );
  }

  private async updateSecurityRoute(
    c: BookContext,
    space: string,
    id: string,
  ): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document) return c.text("Book not found", 404);
    try {
      const name = formValue(body, "security_name");
      const fraction = Number(formValue(body, "fraction") || "100");
      document.updateCommodity(space, id, { name: name || null, fraction });
      await this.store.save(bookId, document, nowIso());
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "update_security",
        `Updated security ${space}:${id}`,
        null,
      );
    } catch (error) {
      return this.editSecurityPage(
        c,
        space,
        id,
        error instanceof Error ? error.message : String(error),
      );
    }
    return c.redirect("/app/securities");
  }

  private async deleteSecurityRoute(
    c: BookContext,
    space: string,
    id: string,
  ): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (document) {
      try {
        document.deleteCommodity(space, id);
        await this.store.save(bookId, document, nowIso());
        this.logAudit(
          bookId,
          this.actorForSession(session),
          "delete_security",
          `Deleted security ${space}:${id}`,
          null,
        );
      } catch (error) {
        return this.editSecurityPage(
          c,
          space,
          id,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return c.redirect("/app/securities");
  }

  private savedReportRows(bookId: string): Array<{
    id: string;
    name: string;
    report_type: string;
    params: string;
    created_at: string;
  }> {
    return this.rows(
      "SELECT id, name, report_type, params, created_at FROM gcw_saved_reports WHERE book_id = ? ORDER BY name COLLATE NOCASE",
      bookId,
    );
  }

  private async savedReportsPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const saved = this.savedReportRows(bookId);
    const types: Array<[string, string]> = [
      ["balance-sheet", "Balance Sheet"],
      ["income-statement", "Income Statement"],
      ["trial-balance", "Trial Balance"],
      ["cash-flow", "Cash Flow Statement"],
      ["account-summary", "Account Summary"],
      ["transaction", "Transaction Report"],
      ["reconciliation", "Reconciliation Report"],
      ["future-scheduled", "Future Scheduled Transactions Summary"],
      ["schedule-c", "Schedule C"],
      ["schedule-e", "Schedule E"],
      ["ar-aging", "Accounts Receivable Aging"],
      ["ap-aging", "Accounts Payable Aging"],
      ["portfolio", "Portfolio Report"],
      ["owner", "Customer/Vendor Owner Report"],
      ["equity-statement", "Equity Statement"],
      ["multicolumn", "Multicolumn Report"],
    ];
    const rows = saved
      .map((report) => {
        const query = report.params ? `?${report.params}` : "";
        const href = `/app/reports/${report.report_type}${query}`;
        return `<li class="card" style="margin-bottom:0.5rem"><a href="${escapeHtml(href)}"><strong>${escapeHtml(report.name)}</strong></a> <span class="muted">${escapeHtml(report.report_type)} ${report.params ? `?${escapeHtml(report.params)}` : ""}</span>
<form method="post" action="/app/reports/saved/${escapeHtml(report.id)}/delete" style="display:inline"><button type="submit" class="secondary">Delete</button></form></li>`;
      })
      .join("");
    return c.html(
      this.appPage(
        c,
        "Saved reports",
        `<h1>Saved report configurations</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">Save a report type and its query parameters (dates, accounts, currency, options) under a name to reopen it in one click.</p>
<ul style="list-style:none;padding:0">${rows || `<p class="muted">No saved reports yet.</p>`}</ul>
<div class="card form-card"><h2 style="margin-top:0">Save a report configuration</h2>
<form method="post" action="/app/reports/saved">
<label for="name">Name</label><input id="name" name="name" required maxlength="120">
<label for="report_type">Report</label>
<select id="report_type" name="report_type">${types.map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select>
<label for="params">Query parameters (optional, e.g. as_of=2025-12-31&amp;currency=USD)</label>
<input id="params" name="params" placeholder="as_of=2025-12-31">
<button type="submit">Save report</button>
</form></div>
<p><a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async createSavedReportRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const body = await c.req.parseBody();
    const name = formValue(body, "name");
    const reportType = formValue(body, "report_type");
    const params = formValue(body, "params").replace(/^\?/, "");
    const allowedTypes = new Set([
      "balance-sheet",
      "income-statement",
      "trial-balance",
      "cash-flow",
      "account-summary",
      "transaction",
      "reconciliation",
      "future-scheduled",
      "schedule-c",
      "schedule-e",
      "ar-aging",
      "ap-aging",
      "portfolio",
      "owner",
      "equity-statement",
      "multicolumn",
    ]);
    if (!name || !allowedTypes.has(reportType)) {
      return this.savedReportsPage(c, "Enter a name and choose a valid report.");
    }
    if (params.length > 2000)
      return this.savedReportsPage(c, "Query parameters are too long.");
    const id = newGuid();
    this.sql.exec(
      "INSERT INTO gcw_saved_reports (id, book_id, name, report_type, params, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      c.get("bookId"),
      name,
      reportType,
      params,
      nowIso(),
    );
    this.logAudit(
      c.get("bookId"),
      this.actorForSession(session),
      "create_saved_report",
      `Saved report configuration "${name}" (${reportType})`,
      id,
    );
    return c.redirect("/app/reports/saved");
  }

  private async deleteSavedReportRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const id = c.req.param("id") ?? "";
    const bookId = c.get("bookId");
    const existing = this.rows<{ id: string; name: string }>(
      "SELECT id, name FROM gcw_saved_reports WHERE id = ? AND book_id = ?",
      id,
      bookId,
    )[0];
    if (existing) {
      deleteSavedReport(this.sql, id, bookId);
      this.logAudit(
        bookId,
        this.actorForSession(session),
        "delete_saved_report",
        `Deleted saved report "${existing.name}"`,
        id,
      );
    }
    return c.redirect("/app/reports/saved");
  }

  private async multicolumnReportPage(
    c: BookContext,
    print = false,
  ): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const accounts = await this.reportAccountRows(bookId);
    const today = nowIso().slice(0, 10);
    const yearRaw = c.req.query("year") ?? today.slice(0, 4);
    const year = /^\d{4}$/.test(yearRaw) ? yearRaw : today.slice(0, 4);
    const kind = c.req.query("report") === "balance" ? "balance" : "income";
    const months = Array.from({ length: 12 }, (_, index) => {
      const month = String(index + 1).padStart(2, "0");
      const lastDay = String(daysInMonth(Number(year), index + 1)).padStart(2, "0");
      return {
        label: `${year}-${month}`,
        from: `${year}-${month}-01`,
        to: `${year}-${month}-${lastDay}`,
      };
    });
    const columns: Array<{
      label: string;
      rows: Map<string, Money>;
    }> = [];
    for (const month of months) {
      const totals =
        kind === "income"
          ? await this.periodActivityTotals(bookId, accounts, {
              from: month.from,
              to: month.to,
            })
          : await this.accountBalanceTotals(bookId, accounts, month.to);
      columns.push({ label: month.label, rows: totals });
    }
    const accountRows =
      kind === "income"
        ? accounts.filter(
            (account) =>
              account.account_type === "INCOME" || account.account_type === "EXPENSE",
          )
        : accounts;
    const relevant = accountRows.filter((account) =>
      columns.some((column) => (column.rows.get(account.guid) ?? money(0n)).num !== 0n),
    );
    const rowValue = (
      account: (typeof accounts)[number],
      column: { rows: Map<string, Money> },
    ): Money => {
      const raw = column.rows.get(account.guid) ?? money(0n);
      if (kind === "income" && account.account_type === "INCOME")
        return negateMoney(raw);
      if (
        kind === "balance" &&
        (account.account_type === "LIABILITY" ||
          account.account_type === "EQUITY" ||
          account.account_type === "INCOME")
      )
        return negateMoney(raw);
      return raw;
    };
    const header = `<tr><th>Account</th>${columns.map((column) => `<th class="amount">${escapeHtml(column.label)}</th>`).join("")}</tr>`;
    const rowsHtml = relevant
      .map(
        (account) =>
          `<tr><td>${escapeHtml(account.name)} <span class="muted">${escapeHtml(accountTypeLabel(account.account_type))}</span></td>${columns.map((column) => `<td class="amount">${formatReportMoney(rowValue(account, column))}</td>`).join("")}</tr>`,
      )
      .join("");
    const totalRow = `<tr class="total grand-total"><td>${kind === "income" ? "Net income" : "Total assets"}</td>${columns
      .map((column) => {
        const total = accountRows
          .filter((account) =>
            kind === "income"
              ? account.account_type === "INCOME" || account.account_type === "EXPENSE"
              : isAssetAccountType(account.account_type),
          )
          .reduce(
            (sum, account) => addMoney(sum, rowValue(account, column)),
            money(0n),
          );
        return `<td class="amount">${formatReportMoney(total)}</td>`;
      })
      .join("")}</tr>`;
    const title =
      kind === "income" ? "Income Statement by Month" : "Balance Sheet by Month";
    const body = `<table><thead>${header}</thead><tbody>${rowsHtml || `<tr><td colspan="13" class="muted">No activity in ${escapeHtml(year)}.</td></tr>`}${totalRow}</tbody></table>`;
    if (print) return c.html(reportPrintPage(title, year, body), 200);
    return c.html(
      this.appPage(
        c,
        title,
        `<h1>Multicolumn Report</h1>
<p class="muted">Desktop GnuCash's multicolumn report shape: one column per month for ${escapeHtml(year)}.</p>
<form method="get" action="/app/reports/multicolumn" class="card filter-bar"><div class="filter-fields">
<div class="filter-field"><label for="report">Report</label><select id="report" name="report"><option value="income"${kind === "income" ? " selected" : ""}>Income Statement by Month</option><option value="balance"${kind === "balance" ? " selected" : ""}>Balance Sheet by Month</option></select></div>
<div class="filter-field"><label for="year">Year</label><input id="year" name="year" type="number" min="1900" max="9999" value="${escapeHtml(year)}"></div>
<button type="submit">Apply</button></div></form>
<div class="card" style="margin-top:1rem;overflow-x:auto">${body}</div>
<p><a href="/app/reports/multicolumn/print?report=${kind}&year=${encodeURIComponent(year)}">Print / Save as PDF</a> · <a href="/app/reports">Back to Reports</a></p>`,
      ),
      200,
    );
  }

  private async setDefaultBudgetRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const guid = c.req.param("guid") ?? "";
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    if (!document?.budget(guid)) return c.text("Budget not found", 404);
    const next = document.defaultBudgetGuid() === guid ? null : guid;
    document.setDefaultBudget(next);
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "set_default_budget",
      next ? `Set default budget ${guid}` : "Cleared default budget",
      next,
    );
    return c.redirect("/app/budgets");
  }

  private async budgetNotesPage(c: BookContext, error = ""): Promise<Response> {
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    const budget = document?.budget(guid);
    if (!document || !budget) return c.text("Budget not found", 404);
    const accounts = (await this.budgetableAccountRows(bookId)).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const periods = Array.from({ length: budget.periodCount }, (_, index) => index);
    const header = periods
      .map(
        (index) => `<th>${escapeHtml(document.periodRange(budget, index).start)}</th>`,
      )
      .join("");
    const rows = accounts
      .map(
        (account) =>
          `<tr><th>${escapeHtml(account.name)}</th>${periods
            .map((index) => {
              const note = document.budgetNote(budget.guid, account.guid, index) ?? "";
              return `<td><input name="note-${escapeHtml(account.guid)}-${index}" value="${escapeHtml(note)}" style="width:12rem"></td>`;
            })
            .join("")}</tr>`,
      )
      .join("");
    return c.html(
      this.appPage(
        c,
        `Budget notes: ${budget.name}`,
        `<h1>Budget notes: ${escapeHtml(budget.name)}</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p class="muted">Desktop GnuCash Budget Notes: one note per account and period, stored on the budget at the real KVP path <code>notes/&lt;account-guid&gt;/&lt;period&gt;</code>.</p>
<form method="post" action="/app/budgets/${escapeHtml(budget.guid)}/notes">
<div style="overflow-x:auto"><table><thead><tr><th>Account</th>${header}</tr></thead><tbody>${rows}</tbody></table></div>
<button type="submit">Save notes</button>
</form>
<p><a href="/app/budgets/${escapeHtml(budget.guid)}">Budget grid</a> · <a href="/app/budgets">Back</a></p>`,
      ),
      200,
    );
  }

  private async updateBudgetNotesRoute(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const session = await this.currentSession(c);
    if (!session) return c.redirect("/app/login");
    if (session.totp_verified !== 1) return c.redirect("/app/security/totp");
    const bookId = c.get("bookId");
    const document = await this.store.get(bookId);
    const guid = c.req.param("guid") ?? "";
    const budget = document?.budget(guid);
    if (!document || !budget) return c.text("Budget not found", 404);
    const accounts = await this.budgetableAccountRows(bookId);
    const body = await c.req.parseBody();
    for (const account of accounts) {
      for (let index = 0; index < budget.periodCount; index += 1) {
        const raw = formValue(body, `note-${account.guid}-${index}`);
        document.setBudgetNote(budget.guid, account.guid, index, raw || null);
      }
    }
    await this.store.save(bookId, document, nowIso());
    this.logAudit(
      bookId,
      this.actorForSession(session),
      "update_budget_note",
      `Updated budget notes for "${budget.name}"`,
      budget.guid,
    );
    return c.redirect(`/app/budgets/${budget.guid}/notes`);
  }

  private async logout(c: BookContext): Promise<Response> {
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const hash = await this.sessionTokenHash(c);
    if (hash) deleteSession(this.sql, hash);
    // Logging out ends the session that justified decrypting the book in
    // the first place; drop the decrypted copy now rather than leaving it
    // reachable in memory until the idle-eviction alarm or an incidental DO
    // eviction gets to it.
    this.store.clearAll();
    const secure = new URL(c.req.url).protocol === "https:";
    c.header("Set-Cookie", clearedSessionCookie(sessionCookieName(secure), secure));
    return c.redirect("/app/login");
  }

  /**
   * Durable Object lifecycle hook, invoked by the runtime when the alarm
   * set in `buildApp`'s middleware fires: the DO has gone `IDLE_CACHE_EVICTION_MS`
   * without a request, so clear the decrypted-book cache the same way
   * `logout` does. The DO instance itself (and its SQLite-backed session
   * tables) is untouched -- only `BookXmlStore`'s in-memory cache.
   */
  async alarm(): Promise<void> {
    this.store.clearAll();
  }

  async fetch(request: Request): Promise<Response> {
    return this.app.fetch(request, this.env);
  }
}
