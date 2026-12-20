// SPDX-License-Identifier: AGPL-3.0-only

/**
 * QuickBooks Online export: a Chart-of-Accounts CSV/XLSX and a
 * journal-entry CSV/XLSX shaped for the real column layout the common
 * third-party QBO bulk-importer tools expect (see the plan's Phase 3).
 *
 * **QuickBooks Online has no native bulk general-journal import** -- this
 * is the real, long-standing product gap Phase 2's `iif.ts` module doc
 * already documents for the Desktop/Online IIF-support difference, and it
 * is still true: Intuit's own "Import Data" screen inside QuickBooks Online
 * (Settings -> Import Data) only ever covered a fixed list of native list
 * types (customers, vendors, chart of accounts, products/services, bank
 * transactions) -- never arbitrary multi-line journal entries. That
 * specific gap is exactly why a whole category of QuickBooks App
 * Store-listed third-party importer apps exists and continues to exist:
 * confirmed live, today, by fetching the real, current product pages for
 * both well-known tools the plan names:
 *  - **SaasAnt Transactions** (`saasant.com`) -- a currently sold, actively
 *    marketed product (confirmed via its own live marketing site and
 *    support portal).
 *  - **Transaction Pro Importer** -- also still real and current, though
 *    its old `transactionpro.com` domain now redirects to
 *    `rightworks.com` (Rightworks having acquired/rebranded it as
 *    "Rightworks Transaction Pro" -- confirmed by fetching that redirect
 *    and the resulting product page directly, 2026-12-15), which still
 *    advertises "Import transactions and lists from any Excel or CSV
 *    file" for QuickBooks Online.
 *
 * **The real column shapes below come from SaasAnt's own first-party
 * sample import templates**, not a guess: fetched directly from
 * `https://saasant.com/files/SaasAnt_Excel_Transactions_US_Template.xlsx`
 * (also cross-checked against the "Simple" variant at
 * `SaasAnt_Excel_Transactions_US_Template-Simple.xlsx`, same URL prefix),
 * both linked from SaasAnt's own support article "Sample Template Files
 * for QuickBooks Import"
 * (`support.saasant.com/support/solutions/articles/14000053004-...`).
 * Real header row plus one real example data row, as shipped in that
 * workbook's own `Accounts` and `Journal Entries` sheets:
 *
 * ```text
 * Accounts:        Name | Account Type | Account Subtype | Account Number | Parent Account | Description | Opening Balance | Opening Balance Date | Currency Code
 * Journal Entries: Journal No | Journal Date | Memo | Account | Amount | Description | Name | Location | Class | Currency Code | Exchange Rate | Is Adjustment
 * ```
 *
 * (The real file's `Journal Entries` header literally pads two of its own
 * cells, `" Account "` / `" Amount"`, with stray leading/trailing spaces --
 * almost certainly a template-authoring artifact rather than a required
 * field name, since every importer tool matches headers case/whitespace-
 * insensitively; this module writes the clean, trimmed names instead.)
 * The template's own example `Journal Entries` rows also confirm the real
 * grouping convention this module follows: every split belonging to one
 * journal entry repeats the same `Journal No`, but only the first split's
 * row carries `Journal Date`/`Memo` -- later rows in the same group leave
 * both blank.
 *
 * **Account Type/Account Subtype vocabulary**: QuickBooks Online's own
 * taxonomy is a real, different vocabulary from Desktop's IIF `ACCNTTYPE`
 * codes (`iif.ts`'s own module doc already warns not to assume these are
 * the same thing, and they are not -- QBO's own are full English display
 * strings, not short codes). Confirmed from the real `Account.AccountType`/
 * `Account.AccountSubType` enum values Intuit's own QuickBooks Online
 * Accounting API v3 schema defines for the `Account` entity (the same
 * entity SaasAnt's own "Account Type"/"Account Subtype" import columns feed
 * into under the hood) -- cross-checked against two independent, real,
 * open-source references rather than trusting a single one:
 *  1. `mitchellsullivan/quickbooks-online-v3_51-types` (GitHub, MIT), whose
 *     generated `Finance.ts` carries the full `AccountTypeEnum` (`Bank`,
 *     `Accounts Receivable`, `Other Current Asset`, `Fixed Asset`,
 *     `Other Asset`, `Accounts Payable`, `Credit Card`,
 *     `Other Current Liability`, `Long Term Liability`, `Equity`, `Income`,
 *     `Cost of Goods Sold`, `Expense`, `Other Income`, `Other Expense`,
 *     `Non-Posting`) and the much larger `AccountSubTypeEnum` word list
 *     this module's own table below picks real entries from (e.g.
 *     `Checking`, `CashOnHand`, `AccountsReceivable`, `OtherCurrentAssets`,
 *     `OtherLongTermAssets`, `Investment_Other`, `AccountsPayable`,
 *     `CreditCard`, `OtherCurrentLiabilities`, `OtherLongTermLiabilities`,
 *     `OwnersEquity`, `OtherPrimaryIncome`, `OtherMiscellaneousExpense`).
 *  2. `routablehq/python-quickbooks` (GitHub, MIT)'s real `Account` model
 *     (`quickbooks/objects/account.py`), confirming the live API entity
 *     really does carry separate `AccountType`/`AccountSubType` fields
 *     (left as free text there, validated server-side against Intuit's
 *     published list -- this library makes no attempt to hard-code the
 *     enum itself, consistent with (1) being the authoritative list).
 *
 * Every GnuCash type maps to one of those real QBO type strings below, the
 * same documented-choice discipline `iif.ts`'s own
 * `GNUCASH_TO_IIF_ACCOUNT_TYPE` table uses: exact matches get no comment,
 * anything with no clean 1:1 QBO equivalent gets its reasoning written down
 * rather than silently guessed.
 */

import xlsxWrite, { type IJsonSheet } from "json-as-xlsx";

import { addMoney, equalsMoney, formatMoney, type Money, money } from "./money.ts";
import { type GncXmlDocument, GncXmlError, type XmlAccount } from "./xml-document.ts";

const ZERO = money(0n);

/**
 * GnuCash account type -> QuickBooks Online's own `{ type, subtype }` pair.
 * See this module's own doc comment for where every value below comes
 * from (real `AccountTypeEnum`/`AccountSubTypeEnum` values, not invented
 * strings).
 *
 * Exact, unambiguous matches:
 *  - RECEIVABLE -> Accounts Receivable, PAYABLE -> Accounts Payable,
 *    CREDIT -> Credit Card, EQUITY/INCOME/EXPENSE map to QBO's
 *    same-named top-level type.
 *
 * No clean 1:1 equivalent -- picked the closest real QBO type/subtype
 * pair and documented why, mirroring `iif.ts`'s own documented choices
 * for the same ambiguous GnuCash types:
 *  - BANK -> Bank/Checking: GnuCash's generic "Bank" type carries no
 *    checking-vs-savings distinction; "Checking" is picked as the default
 *    subtype both because it's the far more common real-world case and
 *    because it's literally the example account name SaasAnt's own real
 *    `Journal Entries` template row uses.
 *  - CASH -> Bank/CashOnHand: QBO has no separate "petty cash" top-level
 *    account type (same real-world gap `iif.ts` documents for Desktop's
 *    IIF); QBO's own "Cash on hand" detail type exists specifically to
 *    file a cash-drawer/petty-cash account under the Bank type, so that's
 *    the honest match.
 *  - ASSET -> Other Asset/OtherLongTermAssets: GnuCash's generic
 *    current/fixed-agnostic bucket, same ambiguity `iif.ts` documents for
 *    its own OASSET choice; QBO's "Other Asset" top-level type is the
 *    closest generic catch-all, with "Other Long-term Assets" as its own
 *    generic subtype.
 *  - STOCK, MUTUAL -> Other Asset/Investment_Other: security-lot-tracking
 *    accounts GnuCash models that QBO's own chart of accounts has no
 *    dedicated type for either; "Investment_Other" is a real QBO subtype
 *    under Other Asset specifically for this case, a better fit than the
 *    plain generic bucket above.
 *  - CURRENCY, TRADING -> Non-Posting/(no subtype): GnuCash-internal
 *    multi-currency bookkeeping accounts, never a real balance-sheet line
 *    (the same reasoning `iif.ts` documents for its own NONPOSTING
 *    choice); QBO's own "Non-Posting" type has no real user-facing detail
 *    type of its own, so the subtype column is left blank rather than
 *    guessed.
 *  - LIABILITY -> Other Current Liability/OtherCurrentLiabilities: the
 *    same current-vs-long-term ambiguity `iif.ts` documents for its own
 *    OCLIAB choice (most non-loan liabilities are short-term).
 *
 * `ROOT` is deliberately absent -- excluded from the export entirely (see
 * `exportableAccounts`), the same as `iif.ts`.
 */
const GNUCASH_TO_QBO_ACCOUNT_TYPE: Readonly<
  Record<string, { readonly type: string; readonly subtype: string }>
> = {
  BANK: { type: "Bank", subtype: "Checking" },
  CASH: { type: "Bank", subtype: "CashOnHand" },
  CHECKING: { type: "Bank", subtype: "Checking" },
  SAVINGS: { type: "Bank", subtype: "Savings" },
  MONEYMRKT: { type: "Bank", subtype: "Savings" },
  ASSET: { type: "Other Asset", subtype: "OtherLongTermAssets" },
  RECEIVABLE: { type: "Accounts Receivable", subtype: "AccountsReceivable" },
  STOCK: { type: "Other Asset", subtype: "Investment_Other" },
  MUTUAL: { type: "Other Asset", subtype: "Investment_Other" },
  CURRENCY: { type: "Non-Posting", subtype: "" },
  CREDIT: { type: "Credit Card", subtype: "CreditCard" },
  CREDITLINE: { type: "Other Current Liability", subtype: "OtherCurrentLiabilities" },
  LIABILITY: { type: "Other Current Liability", subtype: "OtherCurrentLiabilities" },
  PAYABLE: { type: "Accounts Payable", subtype: "AccountsPayable" },
  EQUITY: { type: "Equity", subtype: "OwnersEquity" },
  INCOME: { type: "Income", subtype: "OtherPrimaryIncome" },
  EXPENSE: { type: "Expense", subtype: "OtherMiscellaneousExpense" },
  TRADING: { type: "Non-Posting", subtype: "" },
};

/**
 * Last-resort bucket for any account type this table doesn't otherwise
 * recognise (a future GnuCash release's type, or a hand-edited file) --
 * never thrown away, so no account goes missing from the export, landed
 * in the same documented "Other Asset" catch-all `iif.ts`'s own
 * `FALLBACK_IIF_ACCOUNT_TYPE` uses, for manual review and reclassification
 * inside QuickBooks.
 */
const FALLBACK_QBO_ACCOUNT_TYPE = {
  type: "Other Asset",
  subtype: "OtherLongTermAssets",
};

function qboAccountType(gnucashType: string): {
  readonly type: string;
  readonly subtype: string;
} {
  return GNUCASH_TO_QBO_ACCOUNT_TYPE[gnucashType] ?? FALLBACK_QBO_ACCOUNT_TYPE;
}

/**
 * `"Assets:Bank:Checking"`-style full paths for every account, keyed by
 * guid -- the same walk-to-root algorithm `iif.ts`'s own
 * `buildAccountPaths` uses (kept local rather than shared, per that
 * module's own doc comment on why: each module takes its own `XmlAccount`
 * shape directly and this app's modules each keep a local copy of this
 * small walk rather than factoring out a shared helper).
 */
function buildAccountPaths(accounts: readonly XmlAccount[]): Map<string, string> {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const paths = new Map<string, string>();
  for (const account of accounts) {
    const names: string[] = [account.name];
    let parentGuid = account.parentGuid;
    const seen = new Set<string>([account.guid]);
    while (parentGuid) {
      const parent = byGuid.get(parentGuid);
      if (!parent || seen.has(parent.guid)) break;
      seen.add(parent.guid);
      names.unshift(parent.name);
      parentGuid = parent.parentGuid;
    }
    paths.set(account.guid, names.join(":"));
  }
  return paths;
}

function accountPath(paths: ReadonlyMap<string, string>, accountGuid: string): string {
  return paths.get(accountGuid) ?? "(unknown account)";
}

/** Excludes GnuCash's structural root account, the same as `iif.ts`'s own `exportableAccounts`. */
function exportableAccounts(document: GncXmlDocument): XmlAccount[] {
  return document.accounts().filter((account) => account.type !== "ROOT");
}

/**
 * The real balance invariant enforced again at export time, not just
 * trusted -- the same reasoning and behaviour as `iif.ts`'s own
 * `assertBalanced` (see that module's doc comment): `postTransaction` is
 * the only route that can post a transaction through this app, so this
 * can never fire for a book this app created, but a hand-edited or
 * foreign `.gnucash` file could carry an out-of-balance transaction, and
 * silently exporting that into a format an accountant trusts would be a
 * real correctness bug.
 */
function assertBalanced(transaction: {
  readonly guid: string;
  readonly description: string;
  readonly splits: readonly { readonly value: Money }[];
}): void {
  if (transaction.splits.length < 2) {
    throw new GncXmlError(
      `transaction ${transaction.guid} ("${transaction.description}") has fewer than two splits -- refusing to export it to QuickBooks Online format`,
    );
  }
  let total: Money = ZERO;
  for (const split of transaction.splits) total = addMoney(total, split.value);
  if (!equalsMoney(total, ZERO)) {
    throw new GncXmlError(
      `transaction ${transaction.guid} ("${transaction.description}")'s splits do not sum to zero -- refusing to export an out-of-balance transaction to QuickBooks Online format`,
    );
  }
}

function formatAmount(value: Money): string {
  return formatMoney(value, 100n);
}

/** `YYYY-MM-DD HH:MM:SS +ZZZZ` (GnuCash's own timestamp shape) -> `MM/DD/YYYY`, matching `iif.ts`'s own `iifDate`. */
function qboDate(gnucashTimestamp: string): string {
  const datePart = gnucashTimestamp.slice(0, 10);
  const [year, month, day] = datePart.split("-");
  return `${Number(month)}/${Number(day)}/${year}`;
}

function escapeCsvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function currencyCode(
  commodity: { readonly space: string; readonly id: string } | null,
): string {
  return commodity && commodity.space === "CURRENCY" ? commodity.id : "";
}

const COA_CSV_HEADER = [
  "Name",
  "Account Type",
  "Account Subtype",
  "Account Number",
  "Parent Account",
  "Description",
  "Opening Balance",
  "Opening Balance Date",
  "Currency Code",
];

interface CoaRow {
  readonly name: string;
  readonly accountType: string;
  readonly accountSubtype: string;
  readonly accountNumber: string;
  readonly parentAccount: string;
  readonly description: string;
  readonly currencyCode: string;
}

/**
 * This app models an account's opening balance as an ordinary posted
 * transaction against an Equity account (e.g. "Opening Balances"), not a
 * separate field -- so the real template's own `Opening Balance`/
 * `Opening Balance Date` columns are deliberately left blank here rather
 * than guessed from the account's current running balance, which would
 * double-count once combined with this same book's journal-entry export
 * (see `serializeQuickbooksOnlineJournalCsv`/`Xlsx` below).
 */
function coaRows(document: GncXmlDocument): CoaRow[] {
  const accounts = exportableAccounts(document);
  const paths = buildAccountPaths(accounts);
  return accounts.map((account) => {
    const { type, subtype } = qboAccountType(account.type);
    const parent = account.parentGuid ? paths.get(account.parentGuid) : undefined;
    return {
      name: account.name,
      accountType: type,
      accountSubtype: subtype,
      accountNumber: account.code,
      parentAccount: parent ?? "",
      description: account.description,
      currencyCode: currencyCode(account.commodity),
    };
  });
}

/**
 * The chart-of-accounts half of Phase 3's QuickBooks Online export: one
 * row per non-root account, in the real column order SaasAnt's own
 * `Accounts` import template uses (see this module's own doc comment).
 * `Parent Account` carries the parent's full colon path rather than its
 * bare name, since GnuCash's own "no duplicate full paths" invariant
 * (leaf names can repeat under different parents) makes the full path the
 * only unambiguous reference a bulk importer can match against.
 */
export function serializeQuickbooksOnlineAccountsCsv(document: GncXmlDocument): string {
  const lines = [COA_CSV_HEADER.join(",")];
  for (const row of coaRows(document)) {
    lines.push(
      [
        row.name,
        row.accountType,
        row.accountSubtype,
        row.accountNumber,
        row.parentAccount,
        row.description,
        "",
        "",
        row.currencyCode,
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Same rows as {@linkcode serializeQuickbooksOnlineAccountsCsv}, as a real `.xlsx` workbook via `json-as-xlsx` (Phase 1's own chosen dependency -- see `general-ledger-export.ts`'s doc comment for why). */
export function serializeQuickbooksOnlineAccountsXlsx(
  document: GncXmlDocument,
): Uint8Array {
  const columns = [
    { label: "Name", value: "name" },
    { label: "Account Type", value: "accountType" },
    { label: "Account Subtype", value: "accountSubtype" },
    { label: "Account Number", value: "accountNumber" },
    { label: "Parent Account", value: "parentAccount" },
    { label: "Description", value: "description" },
    { label: "Opening Balance", value: "openingBalance" },
    { label: "Opening Balance Date", value: "openingBalanceDate" },
    { label: "Currency Code", value: "currencyCode" },
  ];
  const content = coaRows(document).map((row) => ({
    ...row,
    openingBalance: "",
    openingBalanceDate: "",
  }));
  return writeXlsxWorkbook([{ sheet: "Chart of Accounts", columns, content }]);
}

interface JournalRow {
  readonly journalNo: string;
  readonly journalDate: string;
  readonly memo: string;
  readonly account: string;
  readonly amount: string;
  readonly description: string;
}

/**
 * One row per split, grouped by transaction via a sequential `Journal No`
 * shared by every split in that transaction -- the same grouping
 * convention SaasAnt's own real `Journal Entries` template uses (every
 * line of one journal entry repeats the same number). `Journal Date` and
 * `Memo` are only ever populated on a transaction's first split row, blank
 * on every further row of the same group, again matching the real
 * template's own example data exactly (see this module's doc comment).
 * `Description` carries the split's own memo, falling back to the
 * transaction's overall description for a split with no memo of its own
 * -- the same fallback `iif.ts`'s own `SPL`/`TRNS` `MEMO` column uses, for
 * the same reason (every line keeps real context even when only a
 * transaction-level description was ever entered).
 */
function journalRows(document: GncXmlDocument): JournalRow[] {
  const accounts = exportableAccounts(document);
  const paths = buildAccountPaths(accounts);
  const rows: JournalRow[] = [];
  let journalNo = 0;
  for (const transaction of document.transactions()) {
    assertBalanced(transaction);
    journalNo += 1;
    const date = qboDate(transaction.datePosted);
    transaction.splits.forEach((split, index) => {
      rows.push({
        journalNo: String(journalNo),
        journalDate: index === 0 ? date : "",
        memo: index === 0 ? transaction.description : "",
        account: accountPath(paths, split.accountGuid),
        amount: formatAmount(split.value),
        description: split.memo || transaction.description,
      });
    });
  }
  return rows;
}

const JOURNAL_CSV_HEADER = [
  "Journal No",
  "Journal Date",
  "Memo",
  "Account",
  "Amount",
  "Description",
  "Name",
  "Location",
  "Class",
  "Currency Code",
  "Exchange Rate",
  "Is Adjustment",
];

/**
 * The journal-entry half of Phase 3's QuickBooks Online export: one row
 * per split, in the real column order SaasAnt's own `Journal Entries`
 * import template uses (see this module's own doc comment). `Name`,
 * `Location`, `Class`, `Currency Code`, `Exchange Rate` and
 * `Is Adjustment` are left blank -- this app's journal-entry splits carry
 * no customer/vendor reference, location, or class the way a bill/
 * invoice-sourced QuickBooks transaction might, and (the same documented
 * limitation `iif.ts` calls out for IIF's single-currency `AMOUNT` column)
 * a split's amount is written as-is from its transaction-currency value
 * with no attempt to compute or guess an exchange rate for a multi-
 * currency book.
 */
export function serializeQuickbooksOnlineJournalCsv(document: GncXmlDocument): string {
  const lines = [JOURNAL_CSV_HEADER.join(",")];
  for (const row of journalRows(document)) {
    lines.push(
      [
        row.journalNo,
        row.journalDate,
        row.memo,
        row.account,
        row.amount,
        row.description,
        "",
        "",
        "",
        "",
        "",
        "",
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Same rows as {@linkcode serializeQuickbooksOnlineJournalCsv}, as a real `.xlsx` workbook via `json-as-xlsx`. */
export function serializeQuickbooksOnlineJournalXlsx(
  document: GncXmlDocument,
): Uint8Array {
  const columns = [
    { label: "Journal No", value: "journalNo" },
    { label: "Journal Date", value: "journalDate" },
    { label: "Memo", value: "memo" },
    { label: "Account", value: "account" },
    { label: "Amount", value: "amount" },
    { label: "Description", value: "description" },
    { label: "Name", value: "name" },
    { label: "Location", value: "location" },
    { label: "Class", value: "class" },
    { label: "Currency Code", value: "currencyCode" },
    { label: "Exchange Rate", value: "exchangeRate" },
    { label: "Is Adjustment", value: "isAdjustment" },
  ];
  const content = journalRows(document).map((row) => ({
    ...row,
    name: "",
    location: "",
    class: "",
    currencyCode: "",
    exchangeRate: "",
    isAdjustment: "",
  }));
  return writeXlsxWorkbook([{ sheet: "Journal Entries", columns, content }]);
}

/**
 * Thin wrapper around `json-as-xlsx`'s `write()` mode, the same
 * Worker-safe settings `general-ledger-export.ts`'s own
 * `writeXlsxWorkbook` uses (see that module's doc comment for why): a
 * plain in-memory `ArrayBuffer`, no Node filesystem or `Buffer` reliance.
 */
function writeXlsxWorkbook(sheets: readonly IJsonSheet[]): Uint8Array {
  const workbook = xlsxWrite(sheets as IJsonSheet[], {
    writeMode: "write",
    writeOptions: { type: "array" },
    writeEmptyValuesAsBlankCells: true,
  });
  if (!workbook) throw new Error("json-as-xlsx returned no workbook");
  return new Uint8Array(workbook);
}
