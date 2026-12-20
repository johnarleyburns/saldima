// SPDX-License-Identifier: AGPL-3.0-only

/**
 * QuickBooks Desktop IIF ("Intuit Interchange Format") export: a real,
 * structurally valid `.iif` file covering the full chart of accounts and
 * every posted transaction, for "export to QuickBooks for your
 * accountant/tax professional/auditor" (see the plan's Phase 2).
 *
 * IIF's real column format and header syntax were researched from, in
 * order of authority:
 *
 *  1. Intuit's own "IIF Import Kit" help files (`!ACCNT.htm`, `!TRNS.htm`,
 *     `!SPL.htm`, `!ENDTRNS.htm` -- authored by Intuit, Inc., shipped with
 *     QuickBooks and mirrored in full at
 *     `github.com/omniboost/go-quickbooks-desktop-iif` under
 *     `IIF Import Kit/IIF Header Help/`, MIT-licensed repo). This is the
 *     source for every column name below, which columns are required, and
 *     the full `ACCNTTYPE`/`TRNSTYPE` keyword vocabularies.
 *  2. Real QuickBooks-generated `.iif` files: the sample files bundled
 *     with GnuCash's own (unrelated, GPL -- read for file *shape* only,
 *     per this repo's "read GPL projects for behaviour only, never copy
 *     code" rule) IIF importer tests at
 *     `github.com/codinguser/gnucash/tree/master/doc/examples/iif`
 *     (`check.iif`, `bill.iif`, `journal.iif`, etc. -- real QuickBooks
 *     Pro output from the SDK's own example set), and a QuickBooks 2023
 *     for Macintosh export referenced from
 *     `github.com/erikmack/qb-escape`'s README (itself the companion
 *     scripts to Jonathan Corbet's LWN.net article
 *     "Getting out of QuickBooks", <https://lwn.net/Articles/729087/>).
 *  3. Cross-checked against several independent, real-world IIF
 *     reader/writer implementations' own column tables and account-type
 *     vocabularies (e.g. `github.com/mayswind/ezbookkeeping`'s Go IIF
 *     converter, CiviCRM's `IIF.tpl` QuickBooks export template) to make
 *     sure (1) and (2) agree rather than relying on a single source.
 *
 * Confirmed structural facts this module relies on:
 *  - Tab-delimited rows, one record per line. A `!`-prefixed row defines
 *    the column order for the records that follow it; `!ACCNT`/`ACCNT` is
 *    the chart of accounts, `!TRNS`/`!SPL`/`!ENDTRNS` begins a block of
 *    transaction headers that each `TRNS` ... `SPL`+ ... `ENDTRNS` record
 *    group then follows.
 *  - IIF has **no CSV-style quoting**: a row is split strictly on tab
 *    characters and a record ends at the line break, so there is no way to
 *    carry a literal tab or newline inside a field. Real-world IIF writers
 *    handle this by replacing embedded tabs/newlines with a single space
 *    rather than attempting to escape them (see `iifField` below) -- confirmed
 *    against a from-first-principles IIF exporter whose own comments cite
 *    Intuit's published SDK documentation for exactly this rule.
 *  - `AMOUNT`: "Debit amounts are always positive, credit amounts are
 *    always negative" (Intuit's own `!TRNS.htm`), which is exactly
 *    GnuCash's own `split.value` sign convention already relied on
 *    everywhere else in this codebase -- no sign flip needed.
 *  - `DATE`: Intuit's help text documents two-digit years
 *    (`MM/DD/YY`, "For example, 1/30/94"), but every modern real-world IIF
 *    writer found during this research uses four-digit years instead (one
 *    with an explicit code comment: "Dates: MM/DD/YYYY") to avoid Y2K-style
 *    ambiguity; QuickBooks Desktop accepts both, so this module writes
 *    `MM/DD/YYYY`.
 *  - Account full paths use a colon (`:`) to separate subaccount names,
 *    beginning with the highest-level account -- the same convention
 *    GnuCash itself uses, so no name-mangling is needed either direction.
 *
 * Known, documented limitation: the real `!TRNS`/`!SPL` column vocabulary
 * (confirmed from Intuit's own help file) has no currency column at all --
 * IIF is fundamentally a single (home) currency format. A split's amount is
 * written as-is from its transaction-currency `value`; a book that posts
 * transactions in more than one currency has no way to mark which is
 * which in the exported file. This is a real limitation of the format
 * itself, not something this module works around.
 */

import {
  addMoney,
  equalsMoney,
  formatMoney,
  type Money,
  money,
  parseDecimal,
} from "./money.ts";
import { type GncXmlDocument, GncXmlError, type XmlAccount } from "./xml-document.ts";

const ZERO = money(0n);

/**
 * GnuCash account type -> QuickBooks Desktop IIF `ACCNTTYPE` keyword.
 * The full real keyword vocabulary (confirmed from Intuit's own
 * `!ACCNT.htm` help file): AP, AR, BANK, CCARD, COGS, EQUITY, EXEXP,
 * EXINC, EXP, FIXASSET, INC, LTLIAB, NONPOSTING, OASSET, OCASSET, OCLIAB.
 *
 * Exact, unambiguous matches:
 *  - BANK, RECEIVABLE->AR, PAYABLE->AP, CREDIT->CCARD, EQUITY, INCOME->INC,
 *    EXPENSE->EXP.
 *
 * No clean 1:1 equivalent -- picked the closest real `ACCNTTYPE` and
 * documented why, rather than guessing silently:
 *  - CASH -> BANK: QuickBooks Desktop has no separate "petty cash" account
 *    type of its own; QuickBooks's own default charts of accounts file a
 *    cash-drawer/petty-cash account under BANK, so that is the real-world
 *    equivalent.
 *  - ASSET -> OASSET ("Other Asset"): GnuCash's generic bucket for "an
 *    asset that isn't a bank, cash, or receivable account" carries no
 *    current/fixed distinction, so there is no principled way to choose
 *    between QuickBooks's OCASSET ("Other Current Asset") and FIXASSET
 *    ("Fixed Asset") without guessing at the account's real-world nature.
 *    OASSET is QuickBooks's own generic catch-all for exactly this case.
 *  - LIABILITY -> OCLIAB ("Other Current Liability"): the same ambiguity
 *    as ASSET, between OCLIAB and LTLIAB ("Long Term Liability"). OCLIAB
 *    is picked as the more common real-world default (most non-loan
 *    liabilities are short-term -- accrued expenses, sales tax payable);
 *    a long-term loan is one reclassification away inside QuickBooks
 *    after import.
 *  - STOCK, MUTUAL -> OASSET: QuickBooks Desktop's IIF vocabulary has no
 *    security-lot-tracking account type at all (its own investment
 *    tracking is a separate, non-IIF feature), so these collapse into the
 *    same generic "Other Asset" bucket as plain ASSET above.
 *  - CURRENCY, TRADING -> NONPOSTING: GnuCash-internal bookkeeping
 *    accounts (the multi-currency "trading accounts" mechanism, and
 *    currency-table placeholders) that never represent a real
 *    balance-sheet line a QuickBooks user would recognise. NONPOSTING
 *    ("Non-posting account" -- QuickBooks's own category for
 *    Estimates/Purchase Orders/Sales Orders, i.e. accounts that track
 *    something other than real money) is the closest honest fit: it keeps
 *    the account out of QuickBooks's real balance sheet/P&L totals, same
 *    as it already is in GnuCash.
 *
 * `ROOT` is deliberately absent: GnuCash's root account is a structural
 * container, not a real account, and is excluded from the export entirely
 * (see `exportableAccounts` below) rather than mapped to any `ACCNTTYPE`.
 */
const GNUCASH_TO_IIF_ACCOUNT_TYPE: Readonly<Record<string, string>> = {
  BANK: "BANK",
  CASH: "BANK",
  CHECKING: "BANK",
  SAVINGS: "BANK",
  MONEYMRKT: "BANK",
  ASSET: "OASSET",
  RECEIVABLE: "AR",
  STOCK: "OASSET",
  MUTUAL: "OASSET",
  CURRENCY: "NONPOSTING",
  CREDIT: "CCARD",
  CREDITLINE: "OCLIAB",
  LIABILITY: "OCLIAB",
  PAYABLE: "AP",
  EQUITY: "EQUITY",
  INCOME: "INC",
  EXPENSE: "EXP",
  TRADING: "NONPOSTING",
};

/**
 * Last-resort bucket for any account type this table doesn't otherwise
 * recognise (a future GnuCash release's type, or a hand-edited file) --
 * never thrown away, so no account goes missing from the export, but
 * landed in the same documented "Other Asset" catch-all as ASSET/STOCK/
 * MUTUAL above for manual review and reclassification inside QuickBooks.
 */
const FALLBACK_IIF_ACCOUNT_TYPE = "OASSET";

function iifAccountType(gnucashType: string): string {
  return GNUCASH_TO_IIF_ACCOUNT_TYPE[gnucashType] ?? FALLBACK_IIF_ACCOUNT_TYPE;
}

/**
 * Every posted transaction in this app is a generic double-entry journal
 * entry -- Saldima models no QuickBooks-style document types (CHECK, BILL,
 * INVOICE, ...), which are themselves tied to QuickBooks's own
 * Customer/Vendor business objects this app doesn't carry into IIF. Real
 * precedent for exactly this case: GnuCash's own bundled `journal.iif`
 * sample and real-world "dump arbitrary ledger postings to IIF" exporters
 * (e.g. a Stripe-to-QuickBooks converter) both use `GENERAL JOURNAL` for
 * every row.
 */
const TRNSTYPE = "GENERAL JOURNAL";

/**
 * IIF has no CSV-style quoting (see this module's own doc comment): a
 * data row is split strictly on tab characters, and a record ends at the
 * line break, so there is no way to carry a literal tab or newline inside
 * a field. Replace them with a single space, matching real-world IIF
 * writers, rather than silently truncating or (incorrectly) attempting
 * some quoting scheme IIF doesn't actually support.
 */
function iifField(value: string): string {
  return value.replace(/[\t\r\n]+/g, " ");
}

function iifRow(cells: readonly string[]): string {
  return cells.map(iifField).join("\t");
}

/** `YYYY-MM-DD HH:MM:SS +ZZZZ` (GnuCash's own timestamp shape) -> `MM/DD/YYYY`. */
function iifDate(gnucashTimestamp: string): string {
  const datePart = gnucashTimestamp.slice(0, 10);
  const [year, month, day] = datePart.split("-");
  return `${Number(month)}/${Number(day)}/${year}`;
}

function formatIifAmount(value: Money): string {
  return formatMoney(value, 100n);
}

/**
 * `"Assets:Bank:Checking"`-style full paths for every account, keyed by
 * guid -- the same walk-to-root algorithm `general-ledger-export.ts`'s own
 * `buildAccountPaths` uses (kept local rather than shared, since that
 * module's `GeneralLedgerAccount` is deliberately decoupled from
 * `xml-document.ts`'s own `XmlAccount` shape -- see that module's doc
 * comment -- while this one takes `XmlAccount` directly, per this
 * module's own `serializeIif(document: GncXmlDocument)` signature).
 * Exported so `iif-import-plan.ts` (Phase 4, the IIF *import* direction)
 * can reuse the exact same path-building algorithm when matching an IIF
 * account's full path against this book's existing accounts, rather than
 * a second, possibly-drifting copy.
 */
export function buildAccountPaths(
  accounts: readonly XmlAccount[],
): Map<string, string> {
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

/**
 * GnuCash's root account is a structural container, never a real account
 * (QuickBooks has no equivalent concept at all), so it's excluded from the
 * `!ACCNT` export entirely rather than mapped to some invented
 * `ACCNTTYPE`. Every other account's full path already omits it (see
 * `buildAccountPaths`), since a root account is never itself part of a
 * child's path label -- only used to terminate the walk.
 */
function exportableAccounts(document: GncXmlDocument): XmlAccount[] {
  return document.accounts().filter((account) => account.type !== "ROOT");
}

/**
 * The real balance invariant this whole app enforces at every mutation
 * (`GncXmlDocument.postTransaction` throws on a non-zero-sum transaction,
 * and `CLAUDE.md`'s own money invariant: "every transaction balances").
 * `postTransaction` is the *only* route that can post a transaction
 * through this app's own UI/API, so in practice this can never fire for a
 * book this app created -- but `GncXmlDocument.parse` itself performs no
 * such check, so a hand-edited or otherwise foreign `.gnucash` file opened
 * by this app (desktop GnuCash lets a user hand-edit the XML, and nothing
 * stops a corrupt or malicious file claiming to be one) could carry an
 * out-of-balance transaction. Exporting that silently into a format an
 * accountant or auditor trusts would be a real, not cosmetic, correctness
 * bug -- so this asserts the invariant again here, narrowly, and fails
 * loudly rather than exporting bad data.
 */
function assertBalanced(transaction: {
  readonly guid: string;
  readonly description: string;
  readonly splits: readonly { readonly value: Money }[];
}): void {
  if (transaction.splits.length < 2) {
    throw new GncXmlError(
      `transaction ${transaction.guid} ("${transaction.description}") has fewer than two splits -- refusing to export it to IIF`,
    );
  }
  let total: Money = ZERO;
  for (const split of transaction.splits) total = addMoney(total, split.value);
  if (!equalsMoney(total, ZERO)) {
    throw new GncXmlError(
      `transaction ${transaction.guid} ("${transaction.description}")'s splits do not sum to zero -- refusing to export an out-of-balance transaction to IIF`,
    );
  }
}

/**
 * A real, structurally valid QuickBooks Desktop `.iif` export: the full
 * chart of accounts as an `!ACCNT`/`ACCNT` block, followed by every posted
 * transaction as its own `TRNS` (first split) / `SPL` (every further
 * split) / `ENDTRNS` group. See this module's own doc comment for the
 * research behind the column choices below.
 */
export function serializeIif(document: GncXmlDocument): string {
  const accounts = exportableAccounts(document);
  const paths = buildAccountPaths(accounts);

  const lines: string[] = [];

  lines.push(iifRow(["!ACCNT", "NAME", "ACCNTTYPE", "DESC", "ACCNUM"]));
  for (const account of accounts) {
    lines.push(
      iifRow([
        "ACCNT",
        accountPath(paths, account.guid),
        iifAccountType(account.type),
        account.description,
        account.code,
      ]),
    );
  }

  lines.push(
    iifRow([
      "!TRNS",
      "TRNSID",
      "TRNSTYPE",
      "DATE",
      "ACCNT",
      "AMOUNT",
      "DOCNUM",
      "MEMO",
      "CLEAR",
    ]),
  );
  lines.push(
    iifRow([
      "!SPL",
      "SPLID",
      "TRNSTYPE",
      "DATE",
      "ACCNT",
      "AMOUNT",
      "DOCNUM",
      "MEMO",
      "CLEAR",
    ]),
  );
  lines.push(iifRow(["!ENDTRNS"]));

  for (const transaction of document.transactions()) {
    assertBalanced(transaction);
    const date = iifDate(transaction.datePosted);
    transaction.splits.forEach((split, index) => {
      // CLEAR is a binary Y/N in real IIF; GnuCash's three-state
      // reconcile code ("n"/"c"/"y") has no exact match, so "y"
      // (reconciled) maps to "Y" and both "n" (not reconciled) and "c"
      // (cleared but not yet reconciled) map to "N" -- a documented
      // simplification, not a guess: QuickBooks's CLEAR field has no
      // third state to put "cleared" in.
      const clear = split.reconcileState === "y" ? "Y" : "N";
      // A split's own memo, falling back to the transaction's overall
      // description when blank -- real QuickBooks auto-fills a memo typed
      // on a check/journal entry onto every distribution line unless the
      // user overrides it, so every SPL line keeps real context even when
      // (as is typical) only the transaction-level description was ever
      // entered.
      const memo = split.memo || transaction.description;
      lines.push(
        iifRow([
          index === 0 ? "TRNS" : "SPL",
          "", // TRNSID/SPLID: QuickBooks assigns its own on import; every
          // real sample file found during research leaves this blank too.
          TRNSTYPE,
          date,
          accountPath(paths, split.accountGuid),
          formatIifAmount(split.value),
          transaction.num,
          memo,
          clear,
        ]),
      );
    });
    lines.push(iifRow(["ENDTRNS"]));
  }

  return `${lines.join("\r\n")}\r\n`;
}

/* =====================================================================
 * Phase 4: parseIif -- the import direction, "QuickBooks Desktop .iif ->
 * Saldima". The inverse of `serializeIif` above, reading the exact same
 * `!ACCNT`/`ACCNT` and `!TRNS`/`TRNS`/`!SPL`/`SPL`/`ENDTRNS` structure
 * this module's own doc comment researched and cited.
 *
 * `parseIif` only understands the two record families `serializeIif`
 * itself ever writes -- the chart of accounts and general-journal
 * transactions. A real, full QuickBooks company file export can contain
 * many more sections this app has no model for at all (customers,
 * vendors, items, classes, memorized reports, ...); rather than guessing
 * at a shape for data this app can't represent, every other `!`-prefixed
 * section is recognised, counted, and reported back via
 * `ParsedIif.skippedSections` so the import preview can tell the user
 * plainly what wasn't imported, instead of silently dropping it.
 *
 * Deliberately out of scope, and documented here rather than guessed:
 * - Two-digit years (`MM/DD/YY`): Intuit's own help text allows them, but
 *   this module's own research (see the top-of-file doc comment) found
 *   every modern real-world IIF *writer* uses four digits, and a 2-vs-4
 *   digit pivot year is a real ambiguity, not a cosmetic one, for a
 *   feature whose whole job is "don't get someone's ledger wrong" --
 *   `parseIif` rejects a two-digit year with a clear message asking for a
 *   four-digit re-export rather than guessing a pivot century.
 * - `CLEAR` (`Y`/`N`): read but not applied. Marking a split reconciled
 *   on import would need a real reconcile *date* GnuCash itself requires
 *   (see `xml-document.ts`'s `setSplitReconcileState`) that IIF's `CLEAR`
 *   column doesn't carry at all -- inventing one would be a guess, not an
 *   import. Every split this module posts starts unreconciled ("n"), the
 *   same as any other freshly posted transaction in this app.
 * - Balance checking: structurally malformed input (a row that can't even
 *   be parsed into a date/amount, an out-of-order TRNS/SPL/ENDTRNS
 *   sequence, a reference to a header that was never defined) fails the
 *   whole file here, in `parseIif` itself -- there's no safe partial
 *   result for input that can't be read at all. A transaction whose
 *   splits are syntactically fine but don't *sum* to zero is a different,
 *   softer kind of problem (the file parses; this one journal entry just
 *   doesn't balance) and is deliberately left to `iif-import-plan.ts`'s
 *   `buildIifImportPlan`, which rejects only that transaction and still
 *   stages every other one -- see that module's own doc comment.
 */

export class IifParseError extends Error {
  readonly line: number;
  constructor(line: number, message: string) {
    super(line > 0 ? `line ${line}: ${message}` : message);
    this.name = "IifParseError";
    this.line = line;
  }
}

/** One `ACCNT` data row, as declared in the file's own chart of accounts. */
export interface ParsedIifAccountRow {
  readonly line: number;
  /** The full `"Assets:Bank:Checking"`-style colon path, exactly as written. */
  readonly name: string;
  /** The raw `ACCNTTYPE` keyword, e.g. `"OASSET"` -- `""` if the column was blank. */
  readonly type: string;
  readonly description: string;
  readonly code: string;
}

/** One `TRNS` or `SPL` row inside a transaction block. */
export interface ParsedIifSplit {
  readonly line: number;
  readonly accountPath: string;
  readonly amount: Money;
  readonly memo: string;
  /** Raw `CLEAR` value (`"Y"`/`"N"`/`""`) -- read but never applied; see this module's doc comment. */
  readonly clear: string;
}

/** One `TRNS` ... `SPL`+ ... `ENDTRNS` block. */
export interface ParsedIifTransaction {
  /** The line number of this block's own `TRNS` row. */
  readonly line: number;
  /** `YYYY-MM-DD`. */
  readonly date: string;
  readonly num: string;
  /**
   * IIF's `TRNS`/`SPL` records have no transaction-level `DESC` column at
   * all (see this module's top-of-file doc comment) -- `serializeIif`
   * itself writes the transaction's description into the first split's
   * (the `TRNS` row's) own `MEMO` field, falling back to it from every
   * other split that has none of its own. This is the exact inverse:
   * the first split's (the `TRNS` row's) `MEMO`.
   */
  readonly description: string;
  /** The `TRNS` row, then every `SPL` row, in file order -- at least one entry. */
  readonly splits: readonly ParsedIifSplit[];
}

/** A `!`-prefixed section this module recognises but doesn't import (see this module's doc comment). */
export interface IifSkippedSection {
  readonly keyword: string;
  readonly rowCount: number;
}

export interface ParsedIif {
  readonly accounts: readonly ParsedIifAccountRow[];
  readonly transactions: readonly ParsedIifTransaction[];
  readonly skippedSections: readonly IifSkippedSection[];
}

const KNOWN_IIF_HEADERS = new Set(["ACCNT", "TRNS", "SPL", "ENDTRNS"]);

/** Strictly `MM/DD/YYYY` or `M/D/YYYY` -- see this module's doc comment on why a two-digit year is rejected rather than guessed. */
const IIF_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

function parseIifDate(value: string, line: number): string {
  const match = IIF_DATE.exec(value.trim());
  if (!match) {
    throw new IifParseError(
      line,
      `DATE "${value}" is not a MM/DD/YYYY date with a four-digit year (a two-digit year is ambiguous -- re-export from QuickBooks with four-digit years)`,
    );
  }
  // The three capture groups are never optional once `IIF_DATE` has
  // matched at all -- TypeScript's regex-match typing can't see that, but
  // the non-null assertions below reflect it rather than guess at it.
  const month = (match[1] as string).padStart(2, "0");
  const day = (match[2] as string).padStart(2, "0");
  const year = match[3] as string;
  if (!isRealCalendarDate(Number(year), Number(month), Number(day))) {
    throw new IifParseError(
      line,
      `DATE "${value}" is not a real calendar date (month ${Number(month)}, day ${Number(day)})`,
    );
  }
  return `${year}-${month}-${day}`;
}

/** Proleptic Gregorian leap-year rule, the same calendar GnuCash itself uses. */
function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= (daysInMonth[month - 1] as number);
}

/**
 * An IIF account path is a colon-separated list of account names (see
 * this module's own doc comment); an empty segment -- `"Assets::Bank"`, a
 * leading or trailing colon, or a whitespace-only name -- would otherwise
 * become a real, nameless account in the book. Rejected with a line
 * reference instead, the same no-silent-coercion rule as every other
 * malformed field here.
 */
function requireAccountPath(path: string, line: number, row: string): string {
  if (path.split(":").some((segment) => segment.trim() === "")) {
    throw new IifParseError(
      line,
      `${row} account "${path}" has an empty account name in its colon-separated path`,
    );
  }
  return path;
}

function parseIifAmount(value: string, line: number, column: string): Money {
  try {
    return parseDecimal(value.trim());
  } catch {
    throw new IifParseError(line, `${column} "${value}" is not a valid decimal amount`);
  }
}

/** Zips a data row's cells against a previously-seen header's own column names. `cells[0]` is the row keyword, so columns align from `cells[1]`. */
function iifRecord(
  columns: readonly string[],
  cells: readonly string[],
): Map<string, string> {
  const record = new Map<string, string>();
  columns.forEach((column, index) => {
    record.set(column, (cells[index + 1] ?? "").trim());
  });
  return record;
}

interface OpenIifBlock {
  readonly startLine: number;
  readonly date: string;
  readonly num: string;
  readonly description: string;
  readonly splits: ParsedIifSplit[];
}

/**
 * Parses a real QuickBooks Desktop `.iif` export back into plain data --
 * structurally validated as it goes (see this module's doc comment for
 * exactly which failures are "the whole file is unreadable" versus left
 * for `iif-import-plan.ts` to handle per-transaction). Never silently
 * coerces or skips a malformed `ACCNT`/`TRNS`/`SPL`/`ENDTRNS` row: every
 * failure throws an `IifParseError` naming the line and what was wrong.
 */
export function parseIif(text: string): ParsedIif {
  const lines = text.split(/\r\n|\r|\n/);
  const headers = new Map<string, readonly string[]>();
  const skipped = new Map<string, number>();
  const accounts: ParsedIifAccountRow[] = [];
  const transactions: ParsedIifTransaction[] = [];
  let openBlock: OpenIifBlock | null = null;
  let anyHeaderSeen = false;
  let otherSection: string | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    // `index < lines.length` guarantees this is defined; the assertion
    // reflects that loop bound, not a guess.
    const rawLine = lines[index] as string;
    const line = index + 1;
    if (rawLine.trim() === "") continue;
    const cells = rawLine.split("\t");
    // `"".split("\t")` is `[""]`, never `[]` -- `cells[0]` always exists.
    const first = cells[0] as string;

    if (first.startsWith("!")) {
      const keyword = first.slice(1);
      anyHeaderSeen = true;
      if (KNOWN_IIF_HEADERS.has(keyword)) {
        headers.set(keyword, cells.slice(1));
        otherSection = null;
      } else {
        otherSection = keyword;
      }
      continue;
    }

    if (!anyHeaderSeen) {
      throw new IifParseError(
        line,
        `data row "${first}" appears before any "!"-prefixed header -- this does not look like an IIF file`,
      );
    }

    if (first === "ACCNT") {
      const columns = headers.get("ACCNT");
      if (!columns) {
        throw new IifParseError(
          line,
          'an ACCNT row appeared with no preceding "!ACCNT" header',
        );
      }
      const record = iifRecord(columns, cells);
      const name = record.get("NAME") ?? "";
      if (!name) throw new IifParseError(line, "an ACCNT row has no NAME");
      requireAccountPath(name, line, "an ACCNT row's");
      accounts.push({
        line,
        name,
        type: record.get("ACCNTTYPE") ?? "",
        description: record.get("DESC") ?? "",
        code: record.get("ACCNUM") ?? "",
      });
      continue;
    }

    if (first === "TRNS") {
      const columns = headers.get("TRNS");
      if (!columns) {
        throw new IifParseError(
          line,
          'a TRNS row appeared with no preceding "!TRNS" header',
        );
      }
      if (openBlock) {
        throw new IifParseError(
          line,
          `a TRNS row started a new transaction while the one starting at line ${openBlock.startLine} is still open (missing ENDTRNS)`,
        );
      }
      const record = iifRecord(columns, cells);
      const accountPath = record.get("ACCNT") ?? "";
      if (!accountPath) throw new IifParseError(line, "a TRNS row has no ACCNT");
      requireAccountPath(accountPath, line, "a TRNS row's");
      const dateText = record.get("DATE") ?? "";
      if (!dateText) throw new IifParseError(line, "a TRNS row has no DATE");
      const date = parseIifDate(dateText, line);
      const amount = parseIifAmount(record.get("AMOUNT") ?? "", line, "AMOUNT");
      const memo = record.get("MEMO") ?? "";
      openBlock = {
        startLine: line,
        date,
        num: record.get("DOCNUM") ?? "",
        description: memo,
        splits: [{ line, accountPath, amount, memo, clear: record.get("CLEAR") ?? "" }],
      };
      continue;
    }

    if (first === "SPL") {
      const columns = headers.get("SPL");
      if (!columns) {
        throw new IifParseError(
          line,
          'an SPL row appeared with no preceding "!SPL" header',
        );
      }
      if (!openBlock) {
        throw new IifParseError(
          line,
          "an SPL row appeared with no open transaction (expected a preceding TRNS)",
        );
      }
      const record = iifRecord(columns, cells);
      const accountPath = record.get("ACCNT") ?? "";
      if (!accountPath) throw new IifParseError(line, "an SPL row has no ACCNT");
      requireAccountPath(accountPath, line, "an SPL row's");
      const amount = parseIifAmount(record.get("AMOUNT") ?? "", line, "AMOUNT");
      const memo = record.get("MEMO") ?? "";
      openBlock.splits.push({
        line,
        accountPath,
        amount,
        memo,
        clear: record.get("CLEAR") ?? "",
      });
      continue;
    }

    if (first === "ENDTRNS") {
      if (!headers.has("ENDTRNS")) {
        throw new IifParseError(
          line,
          'an ENDTRNS row appeared with no preceding "!ENDTRNS" header',
        );
      }
      if (!openBlock) {
        throw new IifParseError(
          line,
          "an ENDTRNS row appeared with no open transaction",
        );
      }
      transactions.push({
        line: openBlock.startLine,
        date: openBlock.date,
        num: openBlock.num,
        description: openBlock.description,
        splits: openBlock.splits,
      });
      openBlock = null;
      continue;
    }

    // A data row under a section this module doesn't import (e.g. `CLASS`,
    // `CUST`, `INVITEM`) -- counted, never thrown away unreported (see
    // `IifSkippedSection`'s own doc comment).
    const sectionKeyword = otherSection || first || "(unrecognised row)";
    skipped.set(sectionKeyword, (skipped.get(sectionKeyword) ?? 0) + 1);
  }

  if (openBlock) {
    throw new IifParseError(
      openBlock.startLine,
      "this transaction has no ENDTRNS before the end of the file",
    );
  }
  if (accounts.length === 0 && transactions.length === 0) {
    throw new IifParseError(
      0,
      "no ACCNT or TRNS data found -- this does not look like a QuickBooks IIF export",
    );
  }

  return {
    accounts,
    transactions,
    skippedSections: [...skipped.entries()].map(([keyword, rowCount]) => ({
      keyword,
      rowCount,
    })),
  };
}

interface StoredIifMoney {
  readonly n: string;
  readonly d: string;
}

interface StoredIifSplit {
  readonly line: number;
  readonly accountPath: string;
  readonly amount: StoredIifMoney;
  readonly memo: string;
  readonly clear: string;
}

interface StoredIifTransaction {
  readonly line: number;
  readonly date: string;
  readonly num: string;
  readonly description: string;
  readonly splits: readonly StoredIifSplit[];
}

interface StoredParsedIif {
  readonly accounts: readonly ParsedIifAccountRow[];
  readonly transactions: readonly StoredIifTransaction[];
  readonly skippedSections: readonly IifSkippedSection[];
}

function storeMoney(value: Money): StoredIifMoney {
  return { n: value.num.toString(), d: value.denom.toString() };
}

function loadMoney(value: unknown): Money {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as { n?: unknown }).n !== "string" ||
    typeof (value as { d?: unknown }).d !== "string"
  ) {
    throw new IifParseError(0, "staged IIF import is not readable (invalid amount)");
  }
  const { n, d } = value as StoredIifMoney;
  try {
    const denom = BigInt(d);
    if (denom <= 0n) throw new RangeError();
    return money(BigInt(n), denom);
  } catch {
    throw new IifParseError(0, "staged IIF import is not readable (invalid amount)");
  }
}

/**
 * Stages a `ParsedIif` as JSON between the upload and preview/confirm
 * screens -- the same "parse once, re-plan fresh on every screen" shape
 * `packages/importers/src/encode.ts`'s `encodeImportRows` already
 * established for the unrelated bank-statement import flow (see that
 * module's own doc comment), with the same bigint-safe numerator/
 * denominator pair encoding (`Money` can't round-trip through plain JSON
 * on its own).
 */
export function encodeParsedIif(parsed: ParsedIif): string {
  const stored: StoredParsedIif = {
    accounts: parsed.accounts,
    transactions: parsed.transactions.map((transaction) => ({
      line: transaction.line,
      date: transaction.date,
      num: transaction.num,
      description: transaction.description,
      splits: transaction.splits.map((split) => ({
        line: split.line,
        accountPath: split.accountPath,
        amount: storeMoney(split.amount),
        memo: split.memo,
        clear: split.clear,
      })),
    })),
    skippedSections: parsed.skippedSections,
  };
  return JSON.stringify(stored);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function integer(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function decodeParsedIif(payload: string): ParsedIif {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new IifParseError(0, "staged IIF import is not readable");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new IifParseError(0, "staged IIF import is not readable");
  }
  const record = parsed as Record<string, unknown>;
  const accountsRaw = Array.isArray(record.accounts) ? record.accounts : [];
  const transactionsRaw = Array.isArray(record.transactions) ? record.transactions : [];
  const skippedRaw = Array.isArray(record.skippedSections)
    ? record.skippedSections
    : [];
  const accounts: ParsedIifAccountRow[] = accountsRaw.map((item: unknown) => {
    if (typeof item !== "object" || item === null) {
      throw new IifParseError(0, "staged IIF import is not readable");
    }
    const row = item as Record<string, unknown>;
    return {
      line: integer(row.line),
      name: text(row.name),
      type: text(row.type),
      description: text(row.description),
      code: text(row.code),
    };
  });
  const transactions: ParsedIifTransaction[] = transactionsRaw.map((item: unknown) => {
    if (typeof item !== "object" || item === null) {
      throw new IifParseError(0, "staged IIF import is not readable");
    }
    const row = item as Record<string, unknown>;
    const splitsRaw = Array.isArray(row.splits) ? row.splits : [];
    return {
      line: integer(row.line),
      date: text(row.date),
      num: text(row.num),
      description: text(row.description),
      splits: splitsRaw.map((splitItem: unknown) => {
        if (typeof splitItem !== "object" || splitItem === null) {
          throw new IifParseError(0, "staged IIF import is not readable");
        }
        const split = splitItem as Record<string, unknown>;
        return {
          line: integer(split.line),
          accountPath: text(split.accountPath),
          amount: loadMoney(split.amount),
          memo: text(split.memo),
          clear: text(split.clear),
        };
      }),
    };
  });
  const skippedSections: IifSkippedSection[] = skippedRaw.map((item: unknown) => {
    if (typeof item !== "object" || item === null) {
      throw new IifParseError(0, "staged IIF import is not readable");
    }
    const row = item as Record<string, unknown>;
    return { keyword: text(row.keyword), rowCount: integer(row.rowCount) };
  });
  return { accounts, transactions, skippedSections };
}
