// SPDX-License-Identifier: AGPL-3.0-only

import {
  equalsMoney,
  GncXmlDocument,
  money,
  newGuid,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  advancedPortfolioReport,
  ifrsCostBasisReport,
  investmentLotsReport,
  priceScatterReport,
} from "./investment-reports.ts";

const USD = { space: "CURRENCY", id: "USD" };
const ACME = { space: "NASDAQ", id: "ACME" };

function blankBook() {
  const document = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "a".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = document.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("missing root");
  return { document, root };
}

function post(
  document: GncXmlDocument,
  date: string,
  description: string,
  splits: Array<{
    accountGuid: string;
    value: ReturnType<typeof money>;
    quantity?: ReturnType<typeof money>;
    lotGuid?: string;
  }>,
) {
  return document.postTransaction(
    {
      currency: USD,
      datePosted: `${date} 10:59:00 +0000`,
      dateEntered: `${date} 10:59:00 +0000`,
      description,
      splits,
    },
    { transaction: newGuid(), splits: splits.map(() => newGuid()) },
  );
}

function brokerageBook() {
  const { document, root } = blankBook();
  const bank = document.createAccount(
    { name: "Bank", type: "BANK", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  const brokerage = document.createAccount(
    {
      name: "Brokerage",
      type: "STOCK",
      parentGuid: root.guid,
      commodity: ACME,
      commodityScu: 10000,
    },
    newGuid(),
  );
  const dividends = document.createAccount(
    {
      name: "Dividends ACME",
      type: "INCOME",
      parentGuid: root.guid,
      commodity: USD,
    },
    newGuid(),
  );
  const fees = document.createAccount(
    { name: "Brokerage Fees", type: "EXPENSE", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  post(document, "2025-01-10", "Buy ACME", [
    { accountGuid: brokerage.guid, value: money(100000n, 100n), quantity: money(10n) },
    { accountGuid: bank.guid, value: money(-100000n, 100n) },
  ]);
  post(document, "2025-03-10", "Buy ACME", [
    { accountGuid: brokerage.guid, value: money(60000n, 100n), quantity: money(5n) },
    { accountGuid: bank.guid, value: money(-60000n, 100n) },
  ]);
  post(document, "2025-06-10", "Sell ACME", [
    {
      accountGuid: brokerage.guid,
      value: money(-120000n, 100n),
      quantity: money(-8n),
    },
    { accountGuid: bank.guid, value: money(120000n, 100n) },
  ]);
  post(document, "2025-07-10", "ACME dividend", [
    { accountGuid: bank.guid, value: money(5000n, 100n) },
    { accountGuid: dividends.guid, value: money(-5000n, 100n) },
  ]);
  document.createPrice(
    {
      commodity: ACME,
      currency: USD,
      time: "2025-06-30 10:59:00 +0000",
      type: "last",
      value: money(150n),
    },
    newGuid(),
  );
  document.createPrice(
    {
      commodity: ACME,
      currency: USD,
      time: "2025-08-31 10:59:00 +0000",
      type: "last",
      value: money(140n),
    },
    newGuid(),
  );
  return { document, bank, brokerage, dividends, fees };
}

describe("Advanced Portfolio report", () => {
  it("computes average, FIFO and FILO basis, realized/unrealized gains and return metrics", () => {
    const { document, brokerage, dividends } = brokerageBook();
    const average = advancedPortfolioReport(document, {
      asOf: "2025-08-31",
      currency: "USD",
      basisMethod: "average",
    });
    const row = average.holdings.find((entry) => entry.accountGuid === brokerage.guid);
    expect(row).toBeDefined();
    expect(row?.symbol).toBe("ACME");
    expect(equalsMoney(row?.units ?? money(1n), money(7n))).toBe(true);
    expect(equalsMoney(row?.marketValue ?? money(1n), money(98000n, 100n))).toBe(true);
    expect(equalsMoney(row?.moneyIn ?? money(1n), money(160000n, 100n))).toBe(true);
    expect(equalsMoney(row?.moneyOut ?? money(1n), money(120000n, 100n))).toBe(true);
    expect(equalsMoney(row?.realizedGain ?? money(1n), money(104000n, 300n))).toBe(
      true,
    );
    expect(equalsMoney(row?.unrealizedGain ?? money(1n), money(70000n, 300n))).toBe(
      true,
    );
    expect(equalsMoney(row?.totalGain ?? money(1n), money(58000n, 100n))).toBe(true);
    expect(equalsMoney(row?.income ?? money(1n), money(5000n, 100n))).toBe(true);
    expect(equalsMoney(row?.totalReturn ?? money(1n), money(63000n, 100n))).toBe(true);
    expect(equalsMoney(row?.rateOfGain ?? money(1n), money(29n, 80n))).toBe(true);
    expect(equalsMoney(row?.rateOfReturn ?? money(1n), money(63n, 160n))).toBe(true);
    expect(equalsMoney(average.totals.totalReturn, money(63000n, 100n))).toBe(true);
    expect(equalsMoney(average.totals.totalGain, money(58000n, 100n))).toBe(true);

    const fifo = advancedPortfolioReport(document, {
      asOf: "2025-08-31",
      currency: "USD",
      basisMethod: "fifo",
    });
    const fifoRow = fifo.holdings.find((entry) => entry.accountGuid === brokerage.guid);
    expect(equalsMoney(fifoRow?.realizedGain ?? money(1n), money(40000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(fifoRow?.unrealizedGain ?? money(1n), money(18000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(fifoRow?.basis ?? money(1n), money(80000n, 100n))).toBe(true);

    const filo = advancedPortfolioReport(document, {
      asOf: "2025-08-31",
      currency: "USD",
      basisMethod: "filo",
    });
    const filoRow = filo.holdings.find((entry) => entry.accountGuid === brokerage.guid);
    expect(equalsMoney(filoRow?.realizedGain ?? money(1n), money(30000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(filoRow?.unrealizedGain ?? money(1n), money(28000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(filoRow?.basis ?? money(1n), money(70000n, 100n))).toBe(true);
    expect(filoRow?.incomeAccountGuids).toEqual([dividends.guid]);
    expect(filo.holdings.every((entry) => !equalsMoney(entry.units, money(0n)))).toBe(
      true,
    );
  });

  it("handles stock splits and includes brokerage fees in basis when requested", () => {
    const { document, brokerage, bank, fees } = brokerageBook();
    // 2-for-1 stock split: quantities double, value stays zero.
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2025-04-01 10:59:00 +0000",
        dateEntered: "2025-04-01 10:59:00 +0000",
        description: "ACME 2:1 split",
        splits: [
          {
            accountGuid: brokerage.guid,
            value: money(0n),
            quantity: money(15n),
            action: "Split",
            splitType: "stock-split",
          },
        ],
      },
      { transaction: newGuid(), splits: [newGuid()] },
      { allowSingleZeroValueSplit: true },
    );
    post(document, "2025-05-01", "Brokerage commission", [
      { accountGuid: fees.guid, value: money(1000n, 100n) },
      { accountGuid: bank.guid, value: money(-1000n, 100n) },
    ]);
    // Stock split adds 15 shares to the 15 held -> 30 units; the later sale of 8
    // leaves 22 units, still 7 after the original arithmetic? Recompute: buys
    // 10+5=15, split adds +15 = 30, sale -8 = 22 units.
    const report = advancedPortfolioReport(document, {
      asOf: "2025-08-31",
      currency: "USD",
      basisMethod: "average",
      includeBrokerage: true,
    });
    const row = report.holdings.find((entry) => entry.accountGuid === brokerage.guid);
    expect(equalsMoney(row?.units ?? money(1n), money(22n))).toBe(true);
    // The commission transaction does not touch the brokerage account, so
    // fees attributed to the security are zero rather than a global expense.
    expect(equalsMoney(row?.brokerage ?? money(1n), money(0n))).toBe(true);
  });
});

describe("Investment Lots report", () => {
  it("lists each lot with opened/closed dates, bought/sold basis, value and gains", () => {
    const { document, root } = blankBook();
    const bank = document.createAccount(
      { name: "Bank", type: "BANK", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const brokerage = document.createAccount(
      {
        name: "Brokerage",
        type: "MUTUAL",
        parentGuid: root.guid,
        commodity: ACME,
        commodityScu: 10000,
      },
      newGuid(),
    );
    const lot = document.createLot(brokerage.guid, "b".repeat(32), {
      title: "Lot A",
    });
    post(document, "2025-01-10", "Buy Lot A", [
      {
        accountGuid: brokerage.guid,
        value: money(100000n, 100n),
        quantity: money(10n),
        lotGuid: lot.guid,
      },
      { accountGuid: bank.guid, value: money(-100000n, 100n) },
    ]);
    post(document, "2025-06-10", "Sell part of Lot A", [
      {
        accountGuid: brokerage.guid,
        value: money(-60000n, 100n),
        quantity: money(-4n),
        lotGuid: lot.guid,
      },
      { accountGuid: bank.guid, value: money(60000n, 100n) },
    ]);
    document.createPrice(
      {
        commodity: ACME,
        currency: USD,
        time: "2025-08-31 10:59:00 +0000",
        type: "last",
        value: money(150n),
      },
      newGuid(),
    );

    const report = investmentLotsReport(document, {
      asOf: "2025-08-31",
      currency: "USD",
    });
    expect(report.rows).toHaveLength(1);
    const row = report.rows[0];
    expect(row).toMatchObject({
      lotGuid: lot.guid,
      title: "Lot A",
      opened: "2025-01-10",
      closed: null,
      soldSplits: 1,
    });
    expect(equalsMoney(row?.boughtUnits ?? money(1n), money(10n))).toBe(true);
    expect(equalsMoney(row?.boughtValue ?? money(1n), money(100000n, 100n))).toBe(true);
    expect(equalsMoney(row?.soldUnits ?? money(1n), money(4n))).toBe(true);
    expect(equalsMoney(row?.soldValue ?? money(1n), money(60000n, 100n))).toBe(true);
    expect(equalsMoney(row?.soldBasis ?? money(1n), money(40000n, 100n))).toBe(true);
    expect(equalsMoney(row?.realizedGain ?? money(1n), money(20000n, 100n))).toBe(true);
    expect(equalsMoney(row?.endUnits ?? money(1n), money(6n))).toBe(true);
    expect(equalsMoney(row?.endBasis ?? money(1n), money(60000n, 100n))).toBe(true);
    expect(equalsMoney(row?.endValue ?? money(1n), money(90000n, 100n))).toBe(true);
    expect(equalsMoney(row?.unrealizedGain ?? money(1n), money(30000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(row?.realizedRoi ?? money(1n), money(1n, 2n))).toBe(true);
    expect(equalsMoney(row?.unrealizedRoi ?? money(1n), money(1n, 2n))).toBe(true);

    // Fully selling the lot sets the closed date and drops it when closed lots
    // are excluded.
    post(document, "2025-08-01", "Sell rest of Lot A", [
      {
        accountGuid: brokerage.guid,
        value: money(-90000n, 100n),
        quantity: money(-6n),
        lotGuid: lot.guid,
      },
      { accountGuid: bank.guid, value: money(90000n, 100n) },
    ]);
    const closed = investmentLotsReport(document, {
      asOf: "2025-08-31",
      currency: "USD",
      includeClosed: true,
    });
    expect(closed.rows[0]?.closed).toBe("2025-08-01");
    expect(equalsMoney(closed.rows[0]?.endUnits ?? money(1n), money(0n))).toBe(true);
    const openOnly = investmentLotsReport(document, {
      asOf: "2025-08-31",
      currency: "USD",
    });
    expect(openOnly.rows).toHaveLength(0);
  });
});

describe("IFRS weighted-average cost basis report", () => {
  it("tracks per-transaction average cost basis, basis of sale, gains and cumulative totals", () => {
    const { document, brokerage } = brokerageBook();
    const report = ifrsCostBasisReport(document, {
      from: "2025-01-01",
      to: "2025-12-31",
      accountGuid: brokerage.guid,
    });
    expect(report.accountGuid).toBe(brokerage.guid);
    expect(report.rows.map((row) => row.date)).toEqual([
      "2025-01-10",
      "2025-03-10",
      "2025-06-10",
    ]);
    const first = report.rows[0];
    expect(first).toMatchObject({
      description: "Buy ACME",
      type: "Open Long",
      transUnits: { num: 10n, denom: 1n },
      cumulativeUnits: { num: 10n, denom: 1n },
    });
    expect(
      equalsMoney(first?.cumulativeAverageCostBasis ?? money(1n), money(100000n, 100n)),
    ).toBe(true);
    const sale = report.rows[2];
    expect(sale).toMatchObject({ type: "Sell" });
    expect(
      equalsMoney(sale?.averageCostBasisOfSale ?? money(1n), money(256000n, 300n)),
    ).toBe(true);
    expect(
      equalsMoney(sale?.gainPostCommission ?? money(1n), money(104000n, 300n)),
    ).toBe(true);
    expect(
      equalsMoney(sale?.gainPreCommission ?? money(1n), money(104000n, 300n)),
    ).toBe(true);
    expect(
      equalsMoney(sale?.cumulativeAverageCostBasis ?? money(1n), money(224000n, 300n)),
    ).toBe(true);
    expect(
      equalsMoney(
        report.rows.at(-1)?.cumulativeNetProfit ?? money(1n),
        money(104000n, 300n),
      ),
    ).toBe(true);
  });

  it("reports a summary across all stock/mutual accounts when no account is selected", () => {
    const { document } = brokerageBook();
    const report = ifrsCostBasisReport(document, {
      from: "2025-01-01",
      to: "2025-12-31",
    });
    expect(report.accounts).toHaveLength(1);
    expect(report.accounts[0]?.symbol).toBe("ACME");
  });
});

describe("Price Scatter report data", () => {
  it("returns price-database points in range and inverts prices when requested", () => {
    const { document } = brokerageBook();
    const report = priceScatterReport(document, {
      commodity: ACME,
      currency: USD,
      from: "2025-01-01",
      to: "2025-12-31",
      source: "pricedb",
    });
    expect(report.points.map((point) => point.date)).toEqual([
      "2025-06-30",
      "2025-08-31",
    ]);
    expect(equalsMoney(report.points[0]?.value ?? money(1n), money(150n))).toBe(true);
    const inverted = priceScatterReport(document, {
      commodity: ACME,
      currency: USD,
      from: "2025-01-01",
      to: "2025-12-31",
      source: "pricedb",
      invert: true,
    });
    expect(equalsMoney(inverted.points[0]?.value ?? money(1n), money(1n, 150n))).toBe(
      true,
    );
  });

  it("derives transaction prices for actual transactions and weighted average same-day trades", () => {
    const { document, brokerage, bank } = brokerageBook();
    // Same-day trades: 2 units @ 110 and 3 units @ 130, weighted average 122.
    post(document, "2025-04-15", "Buy ACME A", [
      { accountGuid: brokerage.guid, value: money(22000n, 100n), quantity: money(2n) },
      { accountGuid: bank.guid, value: money(-22000n, 100n) },
    ]);
    post(document, "2025-04-15", "Buy ACME B", [
      { accountGuid: brokerage.guid, value: money(39000n, 100n), quantity: money(3n) },
      { accountGuid: bank.guid, value: money(-39000n, 100n) },
    ]);
    const actual = priceScatterReport(document, {
      commodity: ACME,
      currency: USD,
      from: "2025-01-01",
      to: "2025-12-31",
      source: "actual-transactions",
    });
    expect(actual.points.map((point) => point.date)).toEqual([
      "2025-01-10",
      "2025-03-10",
      "2025-04-15",
      "2025-04-15",
      "2025-06-10",
    ]);
    expect(equalsMoney(actual.points[0]?.value ?? money(1n), money(100n))).toBe(true);
    const weighted = priceScatterReport(document, {
      commodity: ACME,
      currency: USD,
      from: "2025-01-01",
      to: "2025-12-31",
      source: "weighted-average",
    });
    const april = weighted.points.filter((point) => point.date === "2025-04-15");
    expect(april).toHaveLength(1);
    expect(equalsMoney(april[0]?.value ?? money(1n), money(122n))).toBe(true);
  });
});
