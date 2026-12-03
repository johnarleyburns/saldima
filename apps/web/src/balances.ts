// SPDX-License-Identifier: AGPL-3.0-only

import { addMoney, type Money, money, negateMoney } from "@saldima/gnucash";

export interface SplitAmount {
  readonly accountGuid: string;
  readonly value: Money;
}

export interface DatedSplitAmount extends SplitAmount {
  /** The owning transaction's posted date, `YYYY-MM-DD...`. */
  readonly date: string;
}

export interface AccountTypeRow {
  readonly guid: string;
  readonly account_type: string;
}

export interface BookTotals {
  readonly assets: Money;
  readonly liabilities: Money;
  readonly netAssets: Money;
  readonly profit: Money;
}

/** Sums split values per account. Exact rationals throughout. */
export function sumSplitBalances(splits: readonly SplitAmount[]): Map<string, Money> {
  const balances = new Map<string, Money>();
  for (const split of splits) {
    balances.set(
      split.accountGuid,
      addMoney(balances.get(split.accountGuid) ?? money(0n), split.value),
    );
  }
  return balances;
}

/** Parent rows show their own balance plus every descendant, like GnuCash's Total. */
export function rolledUpTotals(
  accounts: readonly (AccountTypeRow & { readonly parent_guid: string | null })[],
  balances: ReadonlyMap<string, Money>,
): Map<string, Money> {
  const children = new Map<string, string[]>();
  for (const account of accounts) {
    if (!account.parent_guid) continue;
    const list = children.get(account.parent_guid) ?? [];
    list.push(account.guid);
    children.set(account.parent_guid, list);
  }
  const totals = new Map<string, Money>();
  const visit = (guid: string): Money => {
    const known = totals.get(guid);
    if (known) return known;
    let total = balances.get(guid) ?? money(0n);
    for (const child of children.get(guid) ?? []) total = addMoney(total, visit(child));
    totals.set(guid, total);
    return total;
  };
  for (const account of accounts) visit(account.guid);
  return totals;
}

/**
 * One account's cumulative balance since the book's inception, optionally
 * as of a given date -- the `get_account_balance` MCP tool's underlying
 * computation, built the same way `sumSplitBalances` is (sum split values,
 * exact rationals throughout) but scoped to one account and one point in
 * time instead of every account's all-time total.
 */
export function accountBalanceAsOf(
  splits: readonly DatedSplitAmount[],
  accountGuid: string,
  asOf?: string,
): Money {
  let total = money(0n);
  for (const split of splits) {
    if (split.accountGuid !== accountGuid) continue;
    if (asOf && split.date.slice(0, 10) > asOf) continue;
    total = addMoney(total, split.value);
  }
  return total;
}

const ASSET_TYPES = new Set(["ASSET", "BANK", "CASH", "RECEIVABLE"]);
const LIABILITY_TYPES = new Set(["LIABILITY", "CREDIT", "PAYABLE"]);

/** Net assets and profit, the same numbers the Apps show. */
export function bookTotals(
  accounts: readonly AccountTypeRow[],
  balances: ReadonlyMap<string, Money>,
): BookTotals {
  let assets = money(0n);
  let liabilities = money(0n);
  let income = money(0n);
  let expense = money(0n);
  for (const account of accounts) {
    const balance = balances.get(account.guid) ?? money(0n);
    if (ASSET_TYPES.has(account.account_type)) assets = addMoney(assets, balance);
    else if (LIABILITY_TYPES.has(account.account_type))
      liabilities = addMoney(liabilities, balance);
    else if (account.account_type === "INCOME") income = addMoney(income, balance);
    else if (account.account_type === "EXPENSE") expense = addMoney(expense, balance);
  }
  return {
    assets,
    liabilities,
    netAssets: addMoney(assets, negateMoney(liabilities)),
    profit: negateMoney(addMoney(income, expense)),
  };
}
