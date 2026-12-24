// SPDX-License-Identifier: AGPL-3.0-only
import {
  addMoney,
  type CommodityRef,
  formatMoney,
  type GncXmlDocument,
  isAssetAccountType,
  isLiabilityAccountType,
  type Money,
  money,
  negateMoney,
  subtractMoney,
  type XmlSplit,
  type XmlTransaction,
} from "@saldima/gnucash";
import { accountRowPaths } from "./account-view.ts";
import { type BookFreshness, type Freshness, NEVER } from "./freshness.ts";
import { ToolError } from "./mcp-errors.ts";
import { receiptPath } from "./receipt-image.ts";
import {
  accountSummaryFromTotals,
  incomeStatementFromTotals,
  type ReportAccount,
} from "./reports.ts";

/**
 * The iPhone app's two read-everything calls. Pure: `Book` supplies the
 * document and its own rows. Balances come from the document's per-account
 * index, never from a scan of the whole book, so both stay quick on a large
 * one. They include future-dated transactions, as the web's account tree does.
 */

export const COMPANION_CONTRACT_VERSION = 1;

const CENTS = 100n;
/** Enough places for fractional shares; GnuCash securities rarely use more. */
const SHARES = 10_000n;

export interface CompanionAccount extends ReportAccount {
  readonly hidden: boolean;
}

function commodityOf(account: ReportAccount, bookCurrency: string): CommodityRef {
  return account.commodity ?? { space: "CURRENCY", id: bookCurrency };
}

function sameCommodity(left: CommodityRef, right: CommodityRef): boolean {
  return left.space === right.space && left.id === right.id;
}

function format(value: Money, commodity: CommodityRef): string {
  return formatMoney(value, commodity.space === "CURRENCY" ? CENTS : SHARES);
}

/** Accounts whose balance people read with the sign turned round. */
export function isCreditNormal(type: string): boolean {
  return isLiabilityAccountType(type) || type === "EQUITY" || type === "INCOME";
}

/**
 * A split's amount in its account's own currency. In the book's own currency
 * that is its value, the figure every report and the balance index use.
 */
function amountOf(split: XmlSplit, foreign: boolean): Money {
  return foreign ? split.quantity : split.value;
}

/** An account's balance in its own currency, up to and including `asOf`. */
function ownBalance(
  document: GncXmlDocument,
  accountGuid: string,
  foreign: boolean,
  asOf?: string,
): Money {
  if (!foreign) return document.accountBalanceAsOf(accountGuid, asOf);
  let total = money(0n);
  for (const transaction of document.transactionsMatching({
    accountGuid,
    ...(asOf !== undefined ? { to: asOf } : {}),
  }).transactions) {
    for (const split of transaction.splits) {
      if (split.accountGuid === accountGuid) total = addMoney(total, split.quantity);
    }
  }
  return total;
}

/** What each account moved since `from`, without closing entries. */
interface IncomeSoFar {
  readonly from: string;
  readonly byAccount: ReadonlyMap<string, Money>;
}

/** Where GnuCash, and our own imports, put money nobody has placed yet. */
const UNPLACED = /^(imbalance|orphan)(-[a-z]{3})?$/i;

/**
 * What the account tree's main groups hold, the way people read them. Money
 * nobody has placed is shown by itself, whatever type its account has. Balances
 * are as they stand; income and expenses only make sense for a period.
 */
function mainGroups(
  accounts: readonly CompanionAccount[],
  converted: ReadonlyMap<string, Money>,
  income: IncomeSoFar,
) {
  let assets = money(0n);
  let liabilities = money(0n);
  let equity = money(0n);
  let imbalance = money(0n);
  for (const { guid, name, account_type: type } of accounts) {
    const value = converted.get(guid);
    if (!value) continue;
    if (UNPLACED.test(name.trim())) imbalance = addMoney(imbalance, value);
    else if (isAssetAccountType(type)) assets = addMoney(assets, value);
    else if (isLiabilityAccountType(type))
      liabilities = subtractMoney(liabilities, value);
    else if (type === "EQUITY") equity = subtractMoney(equity, value);
  }
  const year = incomeStatementFromTotals(
    accounts.filter(({ name }) => !UNPLACED.test(name.trim())),
    income.byAccount,
  );
  return {
    assets: formatMoney(assets, CENTS),
    liabilities: formatMoney(liabilities, CENTS),
    equity: formatMoney(equity, CENTS),
    income: formatMoney(year.revenue, CENTS),
    expenses: formatMoney(year.expenses, CENTS),
    net_profit: formatMoney(year.netIncome, CENTS),
    imbalance: formatMoney(imbalance, CENTS),
    income_from: income.from,
  };
}

export function overview(
  document: GncXmlDocument,
  accounts: readonly CompanionAccount[],
  input: {
    readonly book: {
      readonly id: string;
      readonly name: string;
      readonly currency: string;
    };
    /** `YYYY-MM-DD`: the date the balances are read on and foreign ones priced at. */
    readonly today: string;
    readonly generatedAt: string;
    readonly linkedAccounts: ReadonlySet<string>;
    readonly bank: {
      readonly links: number;
      readonly pending: number;
      readonly last_synced_at: string | null;
    };
    readonly freshness: {
      readonly byAccount: ReadonlyMap<string, Freshness>;
      readonly book: BookFreshness;
    };
    readonly income: IncomeSoFar;
  },
) {
  const bookCurrency: CommodityRef = { space: "CURRENCY", id: input.book.currency };
  const own = new Map<string, Money>();
  const converted = new Map<string, Money>();
  const foreignCommodities = new Map<string, CommodityRef>();
  let complete = true;
  for (const account of accounts) {
    const commodity = commodityOf(account, input.book.currency);
    const foreign = !sameCommodity(commodity, bookCurrency);
    const balance = ownBalance(document, account.guid, foreign);
    own.set(account.guid, balance);
    if (!foreign) {
      converted.set(account.guid, balance);
      continue;
    }
    foreignCommodities.set(`${commodity.space}:${commodity.id}`, commodity);
    if (balance.num === 0n) continue;
    const priced = document.convertMoney(balance, commodity, bookCurrency, input.today);
    if (priced) converted.set(account.guid, priced);
    else if (
      isAssetAccountType(account.account_type) ||
      isLiabilityAccountType(account.account_type)
    ) {
      complete = false;
    }
  }

  const summary = accountSummaryFromTotals(accounts, converted);
  const totals = new Map(summary.rows.map((row) => [row.guid, row.total]));
  // An account kept in another currency adds up in that currency.
  for (const commodity of foreignCommodities.values()) {
    const alike = new Map(
      accounts
        .filter((account) =>
          sameCommodity(commodityOf(account, input.book.currency), commodity),
        )
        .map((account) => [account.guid, own.get(account.guid) ?? money(0n)]),
    );
    for (const row of accountSummaryFromTotals(accounts, alike).rows) {
      if (alike.has(row.guid)) totals.set(row.guid, row.total);
    }
  }

  let assets = money(0n);
  let liabilities = money(0n);
  for (const account of accounts) {
    const value = converted.get(account.guid) ?? money(0n);
    if (isAssetAccountType(account.account_type)) assets = addMoney(assets, value);
    if (isLiabilityAccountType(account.account_type)) {
      liabilities = addMoney(liabilities, negateMoney(value));
    }
  }

  const groups = mainGroups(accounts, converted, input.income);
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const paths = accountRowPaths(accounts);
  return {
    contract_version: COMPANION_CONTRACT_VERSION,
    book: input.book,
    as_of: input.today,
    generated_at: input.generatedAt,
    totals: {
      assets: formatMoney(assets, CENTS),
      liabilities: formatMoney(liabilities, CENTS),
      net_worth: formatMoney(subtractMoney(assets, liabilities), CENTS),
      complete,
    },
    summary: groups,
    // `accountSummaryFromTotals` lists every parent before its children.
    accounts: summary.rows.flatMap((row) => {
      const account = byGuid.get(row.guid);
      if (!account) return [];
      const commodity = commodityOf(account, input.book.currency);
      const parent = account.parent_guid;
      return [
        {
          id: account.guid,
          // The structural root is not in the list, so it is nobody's parent here.
          parent_id: parent && byGuid.has(parent) ? parent : null,
          name: account.name,
          path: paths.get(account.guid) ?? account.name,
          type: account.account_type,
          currency: commodity.id,
          balance: format(own.get(account.guid) ?? money(0n), commodity),
          total: format(totals.get(account.guid) ?? money(0n), commodity),
          credit_normal: isCreditNormal(account.account_type),
          placeholder: Boolean(account.placeholder),
          hidden: account.hidden,
          bank_linked: input.linkedAccounts.has(account.guid),
          ...(input.freshness.byAccount.get(account.guid) ?? NEVER),
        },
      ];
    }),
    bank: input.bank,
    freshness: input.freshness.book,
  };
}

interface Entry {
  readonly key: string;
  readonly transaction: XmlTransaction;
  readonly split: XmlSplit;
}

/** Sorts by date, then by ids, so entries on one day always keep one order. */
function entryKey(transaction: XmlTransaction, split: XmlSplit): string {
  return `${transaction.datePosted.slice(0, 10)}.${transaction.guid}.${split.guid}`;
}

const CURSOR = /^\d{4}-\d{2}-\d{2}\.[0-9a-f]{32}\.[0-9a-f]{32}$/;
/** Transactions read from the index at a time while filling a page. */
const CHUNK = 100;

/**
 * The entries older than `cursor`, newest first: at least `wanted` of them if
 * there are that many, always whole days. `newer` holds the cursor day's
 * entries that earlier pages already returned.
 */
function entriesAfter(
  document: GncXmlDocument,
  accountGuid: string,
  cursor: string | undefined,
  wanted: number,
): { entries: Entry[]; newer: Entry[] } {
  const entries: Entry[] = [];
  const newer: Entry[] = [];
  let position: number | undefined;
  let day = "";
  for (;;) {
    const page = document.transactionsMatching({
      accountGuid,
      limit: CHUNK,
      ...(cursor !== undefined ? { to: cursor.slice(0, 10) } : {}),
      ...(position !== undefined ? { cursor: position } : {}),
    });
    for (const transaction of page.transactions) {
      const date = transaction.datePosted.slice(0, 10);
      // Stop only between days: ids, not the index, decide the order in one.
      if (date !== day && entries.length >= wanted) return { entries, newer };
      day = date;
      for (const split of transaction.splits) {
        if (split.accountGuid !== accountGuid) continue;
        const key = entryKey(transaction, split);
        (cursor !== undefined && key >= cursor ? newer : entries).push({
          key,
          transaction,
          split,
        });
      }
    }
    if (page.nextCursor === undefined) return { entries, newer };
    position = page.nextCursor;
  }
}

export function accountActivity(
  document: GncXmlDocument,
  bookCurrency: string,
  args: {
    readonly account_id: string;
    readonly limit?: number;
    readonly cursor?: string;
  },
) {
  const account = document.account(args.account_id);
  if (!account || account.type === "ROOT") {
    throw new ToolError("not_found", "That account is no longer in your book.");
  }
  if (args.cursor !== undefined && !CURSOR.test(args.cursor)) {
    throw new ToolError("invalid_argument", "That page is no longer available.");
  }
  const limit = args.limit ?? 50;
  const commodity = account.commodity ?? { space: "CURRENCY", id: bookCurrency };
  const foreign = !sameCommodity(commodity, { space: "CURRENCY", id: bookCurrency });
  const { entries, newer } = entriesAfter(
    document,
    account.guid,
    args.cursor,
    limit + 1,
  );
  entries.sort((left, right) => (left.key < right.key ? 1 : -1));
  const page = entries.slice(0, limit);
  const last = page.at(-1);

  // The balance after the page's first entry: everything up to that day, less
  // what earlier pages already showed of it.
  const balance = ownBalance(document, account.guid, foreign);
  let running = balance;
  const [first] = page;
  if (args.cursor !== undefined && first) {
    const firstDay = first.key.slice(0, 10);
    running = ownBalance(document, account.guid, foreign, firstDay);
    for (const entry of newer) {
      if (entry.key.slice(0, 10) !== firstDay) continue;
      running = subtractMoney(running, amountOf(entry.split, foreign));
    }
  }
  return {
    account_id: account.guid,
    currency: commodity.id,
    balance: format(balance, commodity),
    credit_normal: isCreditNormal(account.type),
    entries: page.map(({ transaction, split }) => {
      const amount = amountOf(split, foreign);
      const after = running;
      running = subtractMoney(running, amount);
      const [other] = transaction.splits.filter((each) => each.guid !== split.guid);
      const counter =
        transaction.splits.length === 2 && other
          ? document.account(other.accountGuid)
          : undefined;
      return {
        transaction_id: transaction.guid,
        split_id: split.guid,
        date: transaction.datePosted.slice(0, 10),
        description: transaction.description,
        amount: format(amount, commodity),
        running_balance: format(after, commodity),
        reconcile_state: split.reconcileState,
        counter_account: counter ? { id: counter.guid, name: counter.name } : null,
        has_receipt: receiptPath(transaction.docLink) !== null,
        voided: transaction.voided,
      };
    }),
    next_cursor: entries.length > limit && last ? last.key : null,
  };
}
