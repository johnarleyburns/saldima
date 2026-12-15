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

import { addMoney, equalsMoney, formatMoney, type Money, money } from "./money.ts";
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
  ASSET: "OASSET",
  RECEIVABLE: "AR",
  STOCK: "OASSET",
  MUTUAL: "OASSET",
  CURRENCY: "NONPOSTING",
  CREDIT: "CCARD",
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
