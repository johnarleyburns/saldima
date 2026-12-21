// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure, DO-free GnuCash investment report calculators shared by web and
 * MCP: Advanced Portfolio (average/FIFO/FILO cost basis with money in/out,
 * realized/unrealized gain, income and return rates), Investment Lots,
 * IFRS weighted-average cost basis, and the Price scatter plot data.
 */

import {
  addMoney,
  type CommodityRef,
  divideMoney,
  type GncXmlDocument,
  GncXmlError,
  type Money,
  money,
  multiplyMoney,
  negateMoney,
  subtractMoney,
} from "@saldima/gnucash";
import { accountPath } from "./account-view.ts";

const ZERO = money(0n);
const ONE = money(1n);

export type PortfolioBasisMethod = "average" | "fifo" | "filo";

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function absMoney(value: Money): Money {
  return value.num < 0n ? negateMoney(value) : value;
}

function dayOf(dateTime: string): string {
  return dateTime.slice(0, 10);
}

function inRange(day: string, from?: string, to?: string): boolean {
  if (from && day < from) return false;
  if (to && day > to) return false;
  return true;
}

function convertToReport(
  document: GncXmlDocument,
  value: Money,
  fromCurrency: CommodityRef | null | undefined,
  reportCurrency: string,
  asOf: string,
): Money {
  const target: CommodityRef = { space: "CURRENCY", id: reportCurrency };
  if (
    !fromCurrency ||
    (fromCurrency.space === target.space && fromCurrency.id === target.id)
  ) {
    return value;
  }
  const converted = document.convertMoney(value, fromCurrency, target, asOf);
  return converted ?? value;
}

interface LotSlice {
  units: Money;
  basis: Money;
}

function sumLots(lots: readonly LotSlice[]): LotSlice {
  let units = ZERO;
  let basis = ZERO;
  for (const lot of lots) {
    units = addMoney(units, lot.units);
    basis = addMoney(basis, lot.basis);
  }
  return { units, basis };
}

function scaleLotsForSplit(lots: LotSlice[], ratio: Money): LotSlice[] {
  return lots.map((lot) => ({
    units: multiplyMoney(lot.units, ratio),
    basis: lot.basis,
  }));
}

function removeBasis(
  method: PortfolioBasisMethod,
  lots: LotSlice[],
  soldUnits: Money,
): { lots: LotSlice[]; basis: Money } {
  if (method === "average") {
    const only = lots[0];
    if (!only || only.units.num === 0n) {
      throw new GncXmlError("Cannot sell more shares than the account holds.");
    }
    const unitCost = divideMoney(only.basis, only.units);
    const basis = multiplyMoney(unitCost, soldUnits);
    const remaining = subtractMoney(only.units, soldUnits);
    if (remaining.num < 0n) {
      throw new GncXmlError("Cannot sell more shares than the account holds.");
    }
    return {
      lots: [
        {
          units: remaining,
          basis: subtractMoney(only.basis, basis),
        },
      ],
      basis,
    };
  }
  const remaining = lots.map((lot) => ({ ...lot }));
  let toRemove = soldUnits;
  let basis = ZERO;
  while (toRemove.num > 0n) {
    const index = method === "fifo" ? 0 : remaining.length - 1;
    const lot = remaining[index];
    if (!lot || lot.units.num === 0n) {
      throw new GncXmlError("Cannot sell more shares than the account holds.");
    }
    const take = lot.units.num <= toRemove.num ? lot.units : toRemove;
    const unitCost = divideMoney(lot.basis, lot.units);
    const removedBasis = multiplyMoney(unitCost, take);
    lot.units = subtractMoney(lot.units, take);
    lot.basis = subtractMoney(lot.basis, removedBasis);
    basis = addMoney(basis, removedBasis);
    toRemove = subtractMoney(toRemove, take);
    if (lot.units.num === 0n) remaining.splice(index, 1);
  }
  return { lots: remaining, basis };
}

export interface AdvancedPortfolioHolding {
  readonly accountGuid: string;
  readonly account: string;
  readonly symbol: string;
  readonly units: Money;
  readonly price: Money | null;
  readonly priceDate: string | null;
  readonly marketValue: Money | null;
  readonly basis: Money;
  readonly moneyIn: Money;
  readonly moneyOut: Money;
  readonly realizedGain: Money;
  readonly unrealizedGain: Money | null;
  readonly totalGain: Money;
  readonly rateOfGain: Money | null;
  readonly income: Money;
  readonly brokerage: Money;
  readonly totalReturn: Money;
  readonly rateOfReturn: Money | null;
  readonly incomeAccountGuids: readonly string[];
}

export interface AdvancedPortfolioReport {
  readonly asOf: string;
  readonly currency: string;
  readonly basisMethod: PortfolioBasisMethod;
  readonly holdings: readonly AdvancedPortfolioHolding[];
  readonly totals: {
    readonly basis: Money;
    readonly marketValue: Money;
    readonly moneyIn: Money;
    readonly moneyOut: Money;
    readonly realizedGain: Money;
    readonly unrealizedGain: Money;
    readonly totalGain: Money;
    readonly income: Money;
    readonly brokerage: Money;
    readonly totalReturn: Money;
    readonly rateOfGain: Money | null;
    readonly rateOfReturn: Money | null;
  };
  readonly unpricedAccounts: number;
}

export interface AdvancedPortfolioOptions {
  readonly asOf: string;
  readonly currency: string;
  readonly basisMethod?: PortfolioBasisMethod;
  readonly includeBrokerage?: boolean;
  readonly includeZeroShares?: boolean;
}

function accountMatches(key: string, accountName: string, symbol: string): boolean {
  const lower = key.toLowerCase();
  const leaf = lower.split(":").pop() ?? lower;
  return (
    lower.includes(symbol.toLowerCase()) ||
    leaf === accountName.toLowerCase() ||
    lower === accountName.toLowerCase()
  );
}

/**
 * Desktop GnuCash's Advanced Portfolio report. Processes every posted,
 * non-void transaction through `asOf` in date order to build cost basis with
 * average/FIFO/FILO and report money in/out, realized/unrealized gains,
 * dividend/income attributed to the security, brokerage fees in a
 * transaction touching it, and GnuCash's own rate-of-return definition
 * (total return / money in).
 */
export function advancedPortfolioReport(
  document: GncXmlDocument,
  options: AdvancedPortfolioOptions,
): AdvancedPortfolioReport {
  const method = options.basisMethod ?? "average";
  if (method !== "average" && method !== "fifo" && method !== "filo") {
    throw new GncXmlError('basisMethod must be "average", "fifo" or "filo"');
  }
  const accountsByGuid = new Map(
    document.accounts().map((account) => [account.guid, account]),
  );
  const securityAccounts = document
    .accounts()
    .filter((account) => account.type === "STOCK" || account.type === "MUTUAL");
  const orderedTransactions = document
    .transactions()
    .filter(
      (transaction) =>
        !transaction.voided && dayOf(transaction.datePosted) <= options.asOf,
    )
    .map((transaction, index) => ({ transaction, index }))
    .sort((left, right) => {
      const dateOrder = compareText(
        left.transaction.datePosted,
        right.transaction.datePosted,
      );
      if (dateOrder !== 0) return dateOrder;
      const guidOrder = compareText(left.transaction.guid, right.transaction.guid);
      return guidOrder !== 0 ? guidOrder : left.index - right.index;
    });

  let totalBasis = ZERO;
  let totalMarketValue = ZERO;
  let totalMoneyIn = ZERO;
  let totalMoneyOut = ZERO;
  let totalRealized = ZERO;
  let totalUnrealized = ZERO;
  let totalIncome = ZERO;
  let totalBrokerage = ZERO;
  let unpricedAccounts = 0;
  const holdings: AdvancedPortfolioHolding[] = [];

  for (const account of securityAccounts) {
    const symbol = account.commodity?.id ?? account.name;
    let lots: LotSlice[] = method === "average" ? [{ units: ZERO, basis: ZERO }] : [];
    let moneyIn = ZERO;
    let moneyOut = ZERO;
    let realizedGain = ZERO;
    let income = ZERO;
    let brokerage = ZERO;
    const incomeAccountGuids = new Set<string>();

    for (const { transaction } of orderedTransactions) {
      const day = dayOf(transaction.datePosted);
      const ownSplits = transaction.splits.filter(
        (split) => split.accountGuid === account.guid,
      );
      if (ownSplits.length > 0) {
        const expenseFees = transaction.splits
          .filter((split) => accountsByGuid.get(split.accountGuid)?.type === "EXPENSE")
          .reduce(
            (sum, split) =>
              addMoney(
                sum,
                convertToReport(
                  document,
                  absMoney(split.value),
                  transaction.currency,
                  options.currency,
                  day,
                ),
              ),
            ZERO,
          );
        const transactionIncome = transaction.splits
          .filter((split) => accountsByGuid.get(split.accountGuid)?.type === "INCOME")
          .reduce((sum, split) => {
            incomeAccountGuids.add(split.accountGuid);
            return addMoney(
              sum,
              convertToReport(
                document,
                negateMoney(split.value),
                transaction.currency,
                options.currency,
                day,
              ),
            );
          }, ZERO);
        const netUnits = ownSplits.reduce(
          (sum, split) => addMoney(sum, split.quantity),
          ZERO,
        );
        const includeFee = Boolean(options.includeBrokerage) && expenseFees.num !== 0n;
        if (includeFee) brokerage = addMoney(brokerage, expenseFees);
        let remainingFee = includeFee ? expenseFees : ZERO;

        for (const split of ownSplits) {
          const units = split.quantity;
          const value = convertToReport(
            document,
            split.value,
            transaction.currency,
            options.currency,
            day,
          );
          if (units.num === 0n) continue;
          if (units.num > 0n) {
            if (value.num === 0n) {
              // Stock split / share adjustment: scale existing units, keep basis.
              if (method === "average") {
                const current = lots[0] ?? { units: ZERO, basis: ZERO };
                lots = [
                  { units: addMoney(current.units, units), basis: current.basis },
                ];
              } else {
                const total = sumLots(lots);
                if (total.units.num <= 0n) {
                  throw new GncXmlError(
                    `Cannot apply a share addition to ${account.name} with no shares held.`,
                  );
                }
                const ratio = divideMoney(addMoney(total.units, units), total.units);
                lots = scaleLotsForSplit(lots, ratio);
              }
              continue;
            }
            let cost = value;
            if (remainingFee.num > 0n) {
              const feeShare = netUnits.num > 0n ? divideMoney(units, netUnits) : ZERO;
              const fee = multiplyMoney(remainingFee, feeShare);
              cost = addMoney(cost, fee);
              remainingFee = subtractMoney(remainingFee, fee);
            }
            moneyIn = addMoney(moneyIn, cost);
            if (method === "average") {
              const current = lots[0] ?? { units: ZERO, basis: ZERO };
              lots = [
                {
                  units: addMoney(current.units, units),
                  basis: addMoney(current.basis, cost),
                },
              ];
            } else {
              lots.push({ units, basis: cost });
            }
          } else {
            const soldUnits = negateMoney(units);
            const proceeds = negateMoney(value);
            let fee = ZERO;
            if (remainingFee.num > 0n) {
              const feeShare = netUnits.num < 0n ? divideMoney(units, netUnits) : ZERO;
              fee = multiplyMoney(remainingFee, feeShare);
              remainingFee = subtractMoney(remainingFee, fee);
            }
            const removed = removeBasis(method, lots, soldUnits);
            lots = removed.lots;
            moneyOut = addMoney(moneyOut, proceeds);
            realizedGain = addMoney(
              realizedGain,
              subtractMoney(subtractMoney(proceeds, fee), removed.basis),
            );
          }
        }
        income = addMoney(income, transactionIncome);
      } else {
        // GnuCash also attributes dividend/income transactions whose income
        // account names this security (leaf equal to the account name, or
        // symbol in the path) even when they do not post to the stock account.
        const incomeSplits = transaction.splits.filter(
          (split) => accountsByGuid.get(split.accountGuid)?.type === "INCOME",
        );
        const otherSplits = transaction.splits.filter(
          (split) => !incomeSplits.includes(split),
        );
        if (
          incomeSplits.length > 0 &&
          otherSplits.some((split) => {
            const type = accountsByGuid.get(split.accountGuid)?.type ?? "";
            return [
              "ASSET",
              "BANK",
              "CASH",
              "CHECKING",
              "SAVINGS",
              "MONEYMRKT",
            ].includes(type);
          })
        ) {
          for (const split of incomeSplits) {
            const incomeAccount = accountsByGuid.get(split.accountGuid);
            if (!incomeAccount) continue;
            const path = accountPath(document, incomeAccount);
            if (!accountMatches(path, account.name, symbol)) continue;
            incomeAccountGuids.add(split.accountGuid);
            income = addMoney(
              income,
              convertToReport(
                document,
                negateMoney(split.value),
                transaction.currency,
                options.currency,
                day,
              ),
            );
          }
        }
      }
    }

    const total =
      method === "average" ? (lots[0] ?? { units: ZERO, basis: ZERO }) : sumLots(lots);
    if (!options.includeZeroShares && total.units.num === 0n && moneyIn.num === 0n) {
      continue;
    }
    const priceEntry = account.commodity
      ? document.nearestPrice(
          account.commodity,
          { space: "CURRENCY", id: options.currency },
          options.asOf,
        )
      : null;
    const price = priceEntry?.value ?? null;
    const marketValue = price ? multiplyMoney(total.units, price) : null;
    if (marketValue === null) unpricedAccounts += 1;
    const unrealizedGain =
      marketValue === null ? null : subtractMoney(marketValue, total.basis);
    const totalGain = addMoney(realizedGain, unrealizedGain ?? ZERO);
    const totalReturn = addMoney(totalGain, income);
    const rateOfGain = moneyIn.num === 0n ? null : divideMoney(totalGain, moneyIn);
    const rateOfReturn = moneyIn.num === 0n ? null : divideMoney(totalReturn, moneyIn);

    totalBasis = addMoney(totalBasis, total.basis);
    if (marketValue !== null)
      totalMarketValue = addMoney(totalMarketValue, marketValue);
    totalMoneyIn = addMoney(totalMoneyIn, moneyIn);
    totalMoneyOut = addMoney(totalMoneyOut, moneyOut);
    totalRealized = addMoney(totalRealized, realizedGain);
    if (unrealizedGain !== null)
      totalUnrealized = addMoney(totalUnrealized, unrealizedGain);
    totalIncome = addMoney(totalIncome, income);
    totalBrokerage = addMoney(totalBrokerage, brokerage);

    holdings.push({
      accountGuid: account.guid,
      account: accountPath(document, account),
      symbol,
      units: total.units,
      price,
      priceDate: priceEntry?.time.slice(0, 10) ?? null,
      marketValue,
      basis: total.basis,
      moneyIn,
      moneyOut,
      realizedGain,
      unrealizedGain,
      totalGain,
      rateOfGain,
      income,
      brokerage,
      totalReturn,
      rateOfReturn,
      incomeAccountGuids: [...incomeAccountGuids].sort(),
    });
  }

  holdings.sort((left, right) => compareText(left.account, right.account));
  const totalGain = addMoney(totalRealized, totalUnrealized);
  const totalReturn = addMoney(totalGain, totalIncome);
  return {
    asOf: options.asOf,
    currency: options.currency,
    basisMethod: method,
    holdings,
    totals: {
      basis: totalBasis,
      marketValue: totalMarketValue,
      moneyIn: totalMoneyIn,
      moneyOut: totalMoneyOut,
      realizedGain: totalRealized,
      unrealizedGain: totalUnrealized,
      totalGain,
      income: totalIncome,
      brokerage: totalBrokerage,
      totalReturn,
      rateOfGain: totalMoneyIn.num === 0n ? null : divideMoney(totalGain, totalMoneyIn),
      rateOfReturn:
        totalMoneyIn.num === 0n ? null : divideMoney(totalReturn, totalMoneyIn),
    },
    unpricedAccounts,
  };
}

// MARK: - Investment Lots

export interface InvestmentLotRow {
  readonly lotGuid: string;
  readonly accountGuid: string;
  readonly account: string;
  readonly symbol: string;
  readonly title: string;
  readonly opened: string;
  readonly closed: string | null;
  readonly boughtUnits: Money;
  readonly boughtValue: Money;
  readonly boughtAveragePrice: Money | null;
  readonly soldSplits: number;
  readonly soldUnits: Money;
  readonly soldBasis: Money;
  readonly soldValue: Money;
  readonly soldAveragePrice: Money | null;
  readonly endUnits: Money;
  readonly endBasis: Money;
  readonly endPrice: Money | null;
  readonly endValue: Money | null;
  readonly realizedGain: Money;
  readonly realizedRoi: Money | null;
  readonly unrealizedGain: Money | null;
  readonly unrealizedRoi: Money | null;
}

export interface InvestmentLotsReport {
  readonly asOf: string;
  readonly currency: string;
  readonly rows: readonly InvestmentLotRow[];
  readonly totals: {
    readonly boughtValue: Money;
    readonly soldValue: Money;
    readonly soldBasis: Money;
    readonly realizedGain: Money;
    readonly endBasis: Money;
    readonly endValue: Money;
    readonly unrealizedGain: Money;
  };
}

export function investmentLotsReport(
  document: GncXmlDocument,
  options: {
    readonly asOf: string;
    readonly currency: string;
    readonly includeClosed?: boolean;
  },
): InvestmentLotsReport {
  const accountByGuid = new Map(
    document.accounts().map((account) => [account.guid, account]),
  );
  const lotByGuid = new Map(document.lots().map((lot) => [lot.guid, lot]));
  const eventsByLot = new Map<
    string,
    Array<{
      date: string;
      order: number;
      units: Money;
      value: Money;
    }>
  >();
  const transactions = document
    .transactions()
    .filter(
      (transaction) =>
        !transaction.voided && dayOf(transaction.datePosted) <= options.asOf,
    );
  for (const transaction of transactions) {
    const day = dayOf(transaction.datePosted);
    for (const [order, split] of transaction.splits.entries()) {
      if (!split.lotGuid) continue;
      const lot = lotByGuid.get(split.lotGuid);
      if (!lot || lot.accountGuid !== split.accountGuid) continue;
      const account = accountByGuid.get(split.accountGuid);
      if (!account || (account.type !== "STOCK" && account.type !== "MUTUAL")) continue;
      const list = eventsByLot.get(split.lotGuid) ?? [];
      list.push({
        date: day,
        order,
        units: split.quantity,
        value: convertToReport(
          document,
          split.value,
          transaction.currency,
          options.currency,
          day,
        ),
      });
      eventsByLot.set(split.lotGuid, list);
    }
  }

  const rows: InvestmentLotRow[] = [];
  let totalBought = ZERO;
  let totalSoldValue = ZERO;
  let totalSoldBasis = ZERO;
  let totalRealized = ZERO;
  let totalEndBasis = ZERO;
  let totalEndValue = ZERO;
  let totalUnrealized = ZERO;

  for (const [lotGuid, events] of eventsByLot) {
    const lot = lotByGuid.get(lotGuid);
    if (!lot) continue;
    const account = accountByGuid.get(lot.accountGuid);
    if (!account) continue;
    events.sort((left, right) => {
      const dateOrder = compareText(left.date, right.date);
      return dateOrder !== 0 ? dateOrder : left.order - right.order;
    });
    const first = events[0];
    if (!first) continue;
    let units = ZERO;
    let basis = ZERO;
    let boughtUnits = ZERO;
    let boughtValue = ZERO;
    let soldUnits = ZERO;
    let soldValue = ZERO;
    let soldBasis = ZERO;
    let realizedGain = ZERO;
    let soldSplits = 0;
    let closed: string | null = null;
    for (const event of events) {
      if (event.units.num > 0n) {
        if (event.value.num === 0n && units.num > 0n) {
          // Zero-value share addition inside a lot (stock split): keep basis.
          units = addMoney(units, event.units);
        } else {
          units = addMoney(units, event.units);
          basis = addMoney(basis, event.value);
          boughtUnits = addMoney(boughtUnits, event.units);
          boughtValue = addMoney(boughtValue, event.value);
        }
      } else if (event.units.num < 0n) {
        const sold = negateMoney(event.units);
        const unitCost = units.num === 0n ? ZERO : divideMoney(basis, units);
        const saleBasis = multiplyMoney(unitCost, sold);
        const proceeds = negateMoney(event.value);
        basis = subtractMoney(basis, saleBasis);
        units = subtractMoney(units, sold);
        soldUnits = addMoney(soldUnits, sold);
        soldValue = addMoney(soldValue, proceeds);
        soldBasis = addMoney(soldBasis, saleBasis);
        realizedGain = addMoney(realizedGain, subtractMoney(proceeds, saleBasis));
        soldSplits += 1;
        if (units.num === 0n) closed = event.date;
      }
    }
    if (units.num === 0n && !options.includeClosed) continue;
    const priceEntry = account.commodity
      ? document.nearestPrice(
          account.commodity,
          { space: "CURRENCY", id: options.currency },
          options.asOf,
        )
      : null;
    const endPrice = priceEntry?.value ?? null;
    const endValue = endPrice ? multiplyMoney(units, endPrice) : null;
    const unrealizedGain = endValue === null ? null : subtractMoney(endValue, basis);
    const realizedRoi =
      soldBasis.num === 0n ? null : divideMoney(realizedGain, soldBasis);
    const unrealizedRoi =
      basis.num === 0n || unrealizedGain === null
        ? null
        : divideMoney(unrealizedGain, basis);
    totalBought = addMoney(totalBought, boughtValue);
    totalSoldValue = addMoney(totalSoldValue, soldValue);
    totalSoldBasis = addMoney(totalSoldBasis, soldBasis);
    totalRealized = addMoney(totalRealized, realizedGain);
    totalEndBasis = addMoney(totalEndBasis, basis);
    if (endValue !== null) totalEndValue = addMoney(totalEndValue, endValue);
    if (unrealizedGain !== null)
      totalUnrealized = addMoney(totalUnrealized, unrealizedGain);
    rows.push({
      lotGuid,
      accountGuid: lot.accountGuid,
      account: accountPath(document, account),
      symbol: account.commodity?.id ?? account.name,
      title: lot.title,
      opened: first.date,
      closed: units.num === 0n ? closed : null,
      boughtUnits,
      boughtValue,
      boughtAveragePrice:
        boughtUnits.num === 0n ? null : divideMoney(boughtValue, boughtUnits),
      soldSplits,
      soldUnits,
      soldBasis,
      soldValue,
      soldAveragePrice: soldUnits.num === 0n ? null : divideMoney(soldValue, soldUnits),
      endUnits: units,
      endBasis: basis,
      endPrice,
      endValue,
      realizedGain,
      realizedRoi,
      unrealizedGain,
      unrealizedRoi,
    });
  }
  rows.sort((left, right) => {
    const accountOrder = compareText(left.account, right.account);
    if (accountOrder !== 0) return accountOrder;
    const titleOrder = compareText(left.title, right.title);
    return titleOrder !== 0 ? titleOrder : compareText(left.lotGuid, right.lotGuid);
  });
  return {
    asOf: options.asOf,
    currency: options.currency,
    rows,
    totals: {
      boughtValue: totalBought,
      soldValue: totalSoldValue,
      soldBasis: totalSoldBasis,
      realizedGain: totalRealized,
      endBasis: totalEndBasis,
      endValue: totalEndValue,
      unrealizedGain: totalUnrealized,
    },
  };
}

// MARK: - IFRS weighted-average cost basis

export interface IfrsCostBasisRow {
  readonly date: string;
  readonly transactionGuid: string;
  readonly description: string;
  readonly type: string;
  readonly transUnits: Money;
  readonly cumulativeUnits: Money;
  readonly currency: string;
  readonly purchaseValue: Money;
  readonly purchaseCost: Money;
  readonly dividends: Money;
  readonly proceedsValue: Money;
  readonly proceedsCost: Money;
  readonly cumulativeAverageCostBasis: Money;
  readonly averageCostPerUnit: Money | null;
  readonly averageCostBasisOfSale: Money;
  readonly netProceeds: Money;
  readonly gainPostCommission: Money;
  readonly gainPreCommission: Money;
  readonly cumulativeGrossProfit: Money;
  readonly cumulativeNetProfit: Money;
  readonly cumulativeTotalReturn: Money;
}

export interface IfrsCostBasisAccount {
  readonly accountGuid: string;
  readonly account: string;
  readonly symbol: string;
  readonly rows: readonly IfrsCostBasisRow[];
  readonly endingUnits: Money;
  readonly endingAverageCostBasis: Money;
  readonly realizedGain: Money;
  readonly totalReturn: Money;
}

export interface IfrsCostBasisReport {
  readonly from?: string;
  readonly to?: string;
  readonly accountGuid: string | null;
  readonly currency: string;
  readonly rows: readonly IfrsCostBasisRow[];
  readonly accounts: readonly IfrsCostBasisAccount[];
}

export function ifrsCostBasisReport(
  document: GncXmlDocument,
  options: {
    readonly from?: string;
    readonly to?: string;
    readonly accountGuid?: string;
    readonly currency?: string;
    readonly capitalizePurchaseCosts?: boolean;
  },
): IfrsCostBasisReport {
  const currency = options.currency ?? "USD";
  const allSecurityAccounts = document
    .accounts()
    .filter((account) => account.type === "STOCK" || account.type === "MUTUAL");
  let accounts = allSecurityAccounts;
  if (options.accountGuid !== undefined) {
    const selected = document.account(options.accountGuid);
    if (!selected) throw new GncXmlError(`unknown account_id "${options.accountGuid}"`);
    if (selected.type !== "STOCK" && selected.type !== "MUTUAL") {
      throw new GncXmlError("IFRS cost basis requires a STOCK or MUTUAL account.");
    }
    accounts = [selected];
  }
  const accountTypes = new Map(
    document.accounts().map((account) => [account.guid, account.type]),
  );
  const ordered = document
    .transactions()
    .filter(
      (transaction) =>
        !transaction.voided &&
        (options.to === undefined || dayOf(transaction.datePosted) <= options.to),
    )
    .map((transaction, index) => ({ transaction, index }))
    .sort((left, right) => {
      const dateOrder = compareText(
        left.transaction.datePosted,
        right.transaction.datePosted,
      );
      if (dateOrder !== 0) return dateOrder;
      const guidOrder = compareText(left.transaction.guid, right.transaction.guid);
      return guidOrder !== 0 ? guidOrder : left.index - right.index;
    });
  const capitalizeCosts = options.capitalizePurchaseCosts ?? true;
  const resultAccounts: IfrsCostBasisAccount[] = [];
  const allRows: IfrsCostBasisRow[] = [];
  for (const account of accounts) {
    let cumulativeUnits = ZERO;
    let cumulativeBasis = ZERO;
    let cumulativeGross = ZERO;
    let cumulativeNet = ZERO;
    let cumulativeReturn = ZERO;
    let realizedGain = ZERO;
    const rows: IfrsCostBasisRow[] = [];
    for (const { transaction } of ordered) {
      const ownSplits = transaction.splits.filter(
        (split) => split.accountGuid === account.guid,
      );
      if (ownSplits.length === 0) continue;
      const day = dayOf(transaction.datePosted);
      const transUnits = ownSplits.reduce(
        (sum, split) => addMoney(sum, split.quantity),
        ZERO,
      );
      const stockValue = ownSplits.reduce(
        (sum, split) =>
          addMoney(
            sum,
            convertToReport(document, split.value, transaction.currency, currency, day),
          ),
        ZERO,
      );
      if (transUnits.num === 0n && stockValue.num === 0n) continue;
      const fees = transaction.splits
        .filter((split) => accountTypes.get(split.accountGuid) === "EXPENSE")
        .reduce(
          (sum, split) =>
            addMoney(
              sum,
              convertToReport(
                document,
                absMoney(split.value),
                transaction.currency,
                currency,
                day,
              ),
            ),
          ZERO,
        );
      const income = transaction.splits
        .filter((split) => accountTypes.get(split.accountGuid) === "INCOME")
        .reduce(
          (sum, split) =>
            addMoney(
              sum,
              convertToReport(
                document,
                negateMoney(split.value),
                transaction.currency,
                currency,
                day,
              ),
            ),
          ZERO,
        );
      let type = "Other";
      let purchaseValue = ZERO;
      let purchaseCost = ZERO;
      let proceedsValue = ZERO;
      let proceedsCost = ZERO;
      let basisOfSale = ZERO;
      let netProceeds = ZERO;
      let gainPre = ZERO;
      let gainPost = ZERO;
      if (transUnits.num > 0n && stockValue.num === 0n) {
        type = "Stock split";
      } else if (transUnits.num < 0n && stockValue.num === 0n) {
        type = "Reverse split";
      } else if (transUnits.num > 0n) {
        type = cumulativeUnits.num > 0n ? "Buy" : "Open Long";
        purchaseValue = stockValue;
        purchaseCost = fees;
        const addedBasis = addMoney(stockValue, capitalizeCosts ? fees : ZERO);
        cumulativeBasis = addMoney(cumulativeBasis, addedBasis);
      } else if (transUnits.num < 0n) {
        type = "Sell";
        proceedsValue = negateMoney(stockValue);
        proceedsCost = fees;
        netProceeds = subtractMoney(proceedsValue, proceedsCost);
        const avgCost =
          cumulativeUnits.num === 0n
            ? ZERO
            : divideMoney(cumulativeBasis, cumulativeUnits);
        basisOfSale = multiplyMoney(avgCost, negateMoney(transUnits));
        cumulativeBasis = subtractMoney(cumulativeBasis, basisOfSale);
        gainPre = subtractMoney(proceedsValue, basisOfSale);
        gainPost = subtractMoney(netProceeds, basisOfSale);
        if (!capitalizeCosts) {
          gainPost = subtractMoney(gainPost, purchaseCost);
        }
        realizedGain = addMoney(realizedGain, gainPost);
      }
      cumulativeUnits = addMoney(cumulativeUnits, transUnits);
      cumulativeGross = addMoney(cumulativeGross, gainPre);
      cumulativeNet = addMoney(cumulativeNet, gainPost);
      cumulativeReturn = addMoney(cumulativeReturn, addMoney(gainPost, income));
      const averageCostPerUnit =
        cumulativeUnits.num === 0n
          ? null
          : divideMoney(cumulativeBasis, cumulativeUnits);
      const withinRange =
        (options.from === undefined || day >= options.from) &&
        (options.to === undefined || day <= options.to);
      if (!withinRange) continue;
      const row: IfrsCostBasisRow = {
        date: day,
        transactionGuid: transaction.guid,
        description: transaction.description,
        type,
        transUnits,
        cumulativeUnits,
        currency: account.commodity?.id ?? transaction.currency?.id ?? currency,
        purchaseValue,
        purchaseCost,
        dividends: income,
        proceedsValue,
        proceedsCost,
        cumulativeAverageCostBasis: cumulativeBasis,
        averageCostPerUnit,
        averageCostBasisOfSale: basisOfSale,
        netProceeds,
        gainPostCommission: gainPost,
        gainPreCommission: gainPre,
        cumulativeGrossProfit: cumulativeGross,
        cumulativeNetProfit: cumulativeNet,
        cumulativeTotalReturn: cumulativeReturn,
      };
      rows.push(row);
      allRows.push(row);
    }
    resultAccounts.push({
      accountGuid: account.guid,
      account: accountPath(document, account),
      symbol: account.commodity?.id ?? account.name,
      rows,
      endingUnits: cumulativeUnits,
      endingAverageCostBasis: cumulativeBasis,
      realizedGain,
      totalReturn: cumulativeReturn,
    });
  }
  return {
    ...(options.from ? { from: options.from } : {}),
    ...(options.to ? { to: options.to } : {}),
    accountGuid: options.accountGuid ?? null,
    currency,
    rows: allRows,
    accounts: resultAccounts,
  };
}

// MARK: - Price scatter

export type PriceScatterSource = "pricedb" | "actual-transactions" | "weighted-average";

export interface PriceScatterPoint {
  readonly date: string;
  readonly time: string;
  readonly value: Money;
  readonly transactionGuid: string | null;
}

export interface PriceScatterReport {
  readonly commodity: CommodityRef;
  readonly currency: CommodityRef;
  readonly from: string;
  readonly to: string;
  readonly source: PriceScatterSource;
  readonly invert: boolean;
  readonly points: readonly PriceScatterPoint[];
}

export function priceScatterReport(
  document: GncXmlDocument,
  options: {
    readonly commodity: CommodityRef;
    readonly currency: CommodityRef;
    readonly from: string;
    readonly to: string;
    readonly source?: PriceScatterSource;
    readonly invert?: boolean;
  },
): PriceScatterReport {
  const source = options.source ?? "pricedb";
  const invert = options.invert ?? false;
  const transform = (value: Money): Money => {
    if (!invert) return value;
    if (value.num === 0n) throw new GncXmlError("Cannot invert a zero price.");
    return divideMoney(ONE, value);
  };
  const points: PriceScatterPoint[] = [];
  if (source === "pricedb") {
    for (const price of document.prices()) {
      if (
        price.commodity.space !== options.commodity.space ||
        price.commodity.id !== options.commodity.id ||
        price.currency.space !== options.currency.space ||
        price.currency.id !== options.currency.id
      ) {
        continue;
      }
      const day = price.time.slice(0, 10);
      if (!inRange(day, options.from, options.to)) continue;
      if (price.value.num <= 0n) continue;
      points.push({
        date: day,
        time: price.time,
        value: transform(price.value),
        transactionGuid: null,
      });
    }
    points.sort((left, right) => compareText(left.time, right.time));
    return {
      commodity: options.commodity,
      currency: options.currency,
      from: options.from,
      to: options.to,
      source,
      invert,
      points,
    };
  }
  const matchingAccounts = new Set(
    document
      .accounts()
      .filter(
        (account) =>
          account.commodity?.space === options.commodity.space &&
          account.commodity?.id === options.commodity.id &&
          account.commodity?.space !== "CURRENCY",
      )
      .map((account) => account.guid),
  );
  const byDate = new Map<
    string,
    { value: Money; quantity: Money; transactionGuid: string | null }
  >();
  const transactions = document
    .transactions()
    .filter(
      (transaction) =>
        !transaction.voided &&
        inRange(dayOf(transaction.datePosted), options.from, options.to),
    );
  for (const transaction of transactions) {
    const day = dayOf(transaction.datePosted);
    for (const split of transaction.splits) {
      if (!matchingAccounts.has(split.accountGuid)) continue;
      if (split.quantity.num === 0n || split.value.num === 0n) continue;
      const converted = convertToReport(
        document,
        split.value,
        transaction.currency,
        options.currency.id,
        day,
      );
      const price = divideMoney(absMoney(converted), absMoney(split.quantity));
      if (price.num <= 0n) continue;
      if (source === "actual-transactions") {
        points.push({
          date: day,
          time: transaction.datePosted,
          value: transform(price),
          transactionGuid: transaction.guid,
        });
      } else {
        const existing = byDate.get(day) ?? {
          value: ZERO,
          quantity: ZERO,
          transactionGuid: transaction.guid,
        };
        existing.value = addMoney(existing.value, absMoney(converted));
        existing.quantity = addMoney(existing.quantity, absMoney(split.quantity));
        existing.transactionGuid ??= transaction.guid;
        byDate.set(day, existing);
      }
    }
  }
  if (source === "weighted-average") {
    for (const [date, aggregate] of byDate) {
      if (aggregate.quantity.num === 0n) continue;
      points.push({
        date,
        time: `${date} 10:59:00 +0000`,
        value: transform(divideMoney(aggregate.value, aggregate.quantity)),
        transactionGuid: aggregate.transactionGuid,
      });
    }
  }
  points.sort((left, right) => {
    const dateOrder = compareText(left.date, right.date);
    if (dateOrder !== 0) return dateOrder;
    const timeOrder = compareText(left.time, right.time);
    if (timeOrder !== 0) return timeOrder;
    return compareText(left.transactionGuid ?? "", right.transactionGuid ?? "");
  });
  return {
    commodity: options.commodity,
    currency: options.currency,
    from: options.from,
    to: options.to,
    source,
    invert,
    points,
  };
}
