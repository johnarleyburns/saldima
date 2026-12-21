// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import {
  addMoney,
  equalsMoney,
  GncXmlDocument,
  money,
  negateMoney,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  accountSummary,
  accountSummaryFromTotals,
  balanceSheet,
  balanceSheetFromTotals,
  cashFlowStatement,
  incomeStatement,
  incomeStatementFromTotals,
  isCashAccountType,
  type ReportAccount,
  type ReportSplit,
  scheduleCReport,
  scheduleEReport,
  transactionReport,
  trialBalance,
  trialBalanceFromTotals,
} from "./reports";

const accounts = [
  { guid: "bank", name: "Bank", account_type: "BANK" },
  { guid: "equity", name: "Opening Balances", account_type: "EQUITY" },
  { guid: "sales", name: "Sales", account_type: "INCOME" },
  { guid: "rent", name: "Rent", account_type: "EXPENSE" },
];

// Opening balance on 2026-01-01, then a sale and a rent payment on
// 2026-02-10 -- split across two days so period filtering has something
// real to filter.
const splits = [
  { accountGuid: "bank", value: money(100_000n, 100n), date: "2026-01-01" },
  { accountGuid: "equity", value: money(-100_000n, 100n), date: "2026-01-01" },
  { accountGuid: "bank", value: money(20_000n, 100n), date: "2026-02-10" },
  { accountGuid: "sales", value: money(-20_000n, 100n), date: "2026-02-10" },
  { accountGuid: "bank", value: money(-5_000n, 100n), date: "2026-02-10" },
  { accountGuid: "rent", value: money(5_000n, 100n), date: "2026-02-10" },
];

describe("reports", () => {
  it("trial balance ties out", () => {
    const report = trialBalance(accounts, splits);
    expect(report.balanced).toBe(true);
    expect(equalsMoney(report.totalDebits, money(120_000n, 100n))).toBe(true);
    expect(equalsMoney(report.totalCredits, money(120_000n, 100n))).toBe(true);
  });

  it("balance sheet balances and income statement ties to profit", () => {
    const sheet = balanceSheet(accounts, splits);
    expect(equalsMoney(sheet.assets, money(115_000n, 100n))).toBe(true);
    expect(equalsMoney(sheet.retainedEarnings, money(15_000n, 100n))).toBe(true);
    expect(sheet.balanced).toBe(true);

    const pnl = incomeStatement(accounts, splits);
    expect(equalsMoney(pnl.revenue, money(20_000n, 100n))).toBe(true);
    expect(equalsMoney(pnl.expenses, money(5_000n, 100n))).toBe(true);
    expect(equalsMoney(pnl.netIncome, money(15_000n, 100n))).toBe(true);
    // Revenue rows precede expense rows; the opening-balance equity
    // posting never shows up here since it isn't income or expense.
    expect(pnl.rows.map((row) => [row.name, row.type])).toEqual([
      ["Sales", "INCOME"],
      ["Rent", "EXPENSE"],
    ]);
    expect(equalsMoney(pnl.rows[0]?.amount ?? money(-1n), money(20_000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(pnl.rows[1]?.amount ?? money(-1n), money(5_000n, 100n))).toBe(
      true,
    );
  });

  it("balance sheet and trial balance are as-of a single date, cumulative since inception", () => {
    const beforeTheSale = balanceSheet(accounts, splits, "2026-01-31");
    expect(equalsMoney(beforeTheSale.assets, money(100_000n, 100n))).toBe(true);
    expect(equalsMoney(beforeTheSale.retainedEarnings, money(0n))).toBe(true);

    const afterEverything = balanceSheet(accounts, splits, "2026-02-10");
    expect(equalsMoney(afterEverything.assets, money(115_000n, 100n))).toBe(true);

    const trialBeforeTheSale = trialBalance(accounts, splits, "2026-01-31");
    expect(trialBeforeTheSale.rows).toHaveLength(2);
    expect(equalsMoney(trialBeforeTheSale.totalDebits, money(100_000n, 100n))).toBe(
      true,
    );
  });

  // The register drill-down link (`Book.accountRegisterLink`) needs each
  // row's own guid and placeholder flag -- a placeholder account can never
  // receive a posting, so never shows a nonzero balance here anyway, but
  // the field must still carry through correctly for a real leaf account.
  it("each row carries its account's own guid and placeholder flag", () => {
    const report = trialBalance(accounts, splits);
    const bankRow = report.rows.find((row) => row.name === "Bank");
    expect(bankRow?.guid).toBe("bank");
    expect(bankRow?.placeholder).toBe(false);

    const placeholderAccounts: ReportAccount[] = [
      { guid: "assets", name: "Assets", account_type: "ASSET", placeholder: true },
    ];
    const placeholderSplits: ReportSplit[] = [
      { accountGuid: "assets", value: money(5_000n, 100n), date: "2026-01-01" },
    ];
    const placeholderReport = trialBalance(placeholderAccounts, placeholderSplits);
    expect(placeholderReport.rows[0]?.placeholder).toBe(true);
  });

  it("income statement is a range: only activity between from and to counts", () => {
    const wholeYear = incomeStatement(accounts, splits, {
      from: "2026-01-01",
      to: "2026-12-31",
    });
    expect(equalsMoney(wholeYear.netIncome, money(15_000n, 100n))).toBe(true);

    const beforeTheSale = incomeStatement(accounts, splits, {
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(equalsMoney(beforeTheSale.revenue, money(0n))).toBe(true);
    expect(equalsMoney(beforeTheSale.expenses, money(0n))).toBe(true);

    const onlyFebruary = incomeStatement(accounts, splits, {
      from: "2026-02-01",
      to: "2026-02-28",
    });
    expect(equalsMoney(onlyFebruary.revenue, money(20_000n, 100n))).toBe(true);
    expect(equalsMoney(onlyFebruary.expenses, money(5_000n, 100n))).toBe(true);
  });
});

// The *FromTotals siblings (trialBalanceFromTotals, balanceSheetFromTotals,
// accountSummaryFromTotals, incomeStatementFromTotals) exist so a caller
// with a pre-computed per-account totals map -- e.g. from
// `GncXmlDocument.accountBalanceAsOf` per account, instead of summing every
// split in the whole book -- can get the exact same report without ever
// building a `ReportSplit[]`. Each one must produce byte-identical output
// to its existing, already-tested `splits`-taking counterpart given the
// equivalent totals.
describe("*FromTotals report variants", () => {
  // All-time totals for the module-level `accounts`/`splits` fixture above,
  // pre-normalized (lowest terms, like `addMoney`'s own output) so a
  // `toEqual` comparison against the splits-summing path below isn't
  // fragile to an equivalent-but-unreduced fraction (e.g. 20_000n/100n
  // instead of the 200n/1n `addMoney` itself would always produce).
  const allTimeTotals = new Map([
    ["bank", money(1_150n)],
    ["equity", money(-1_000n)],
    ["sales", money(-200n)],
    ["rent", money(50n)],
  ]);
  // As of 2026-01-31: only the opening balance has posted yet.
  const beforeTheSaleTotals = new Map([
    ["bank", money(1_000n)],
    ["equity", money(-1_000n)],
  ]);

  it("trialBalanceFromTotals matches trialBalance given the equivalent totals", () => {
    expect(trialBalanceFromTotals(accounts, allTimeTotals)).toEqual(
      trialBalance(accounts, splits),
    );
    expect(trialBalanceFromTotals(accounts, beforeTheSaleTotals)).toEqual(
      trialBalance(accounts, splits, "2026-01-31"),
    );
  });

  it("balanceSheetFromTotals matches balanceSheet given the equivalent totals", () => {
    expect(balanceSheetFromTotals(accounts, allTimeTotals)).toEqual(
      balanceSheet(accounts, splits),
    );
    expect(balanceSheetFromTotals(accounts, beforeTheSaleTotals)).toEqual(
      balanceSheet(accounts, splits, "2026-01-31"),
    );
  });

  it("accountSummaryFromTotals matches accountSummary given the equivalent totals", () => {
    expect(accountSummaryFromTotals(accounts, allTimeTotals)).toEqual(
      accountSummary(accounts, splits),
    );
    expect(accountSummaryFromTotals(accounts, beforeTheSaleTotals)).toEqual(
      accountSummary(accounts, splits, "2026-01-31"),
    );
  });

  it("incomeStatementFromTotals matches incomeStatement given the equivalent period totals", () => {
    // Period activity = balance(to) - balance(just before from) -- for the
    // "whole year" period starting 2026-01-01, "just before from" is
    // before any split, i.e. zero for every account.
    expect(incomeStatementFromTotals(accounts, allTimeTotals)).toEqual(
      incomeStatement(accounts, splits, { from: "2026-01-01", to: "2026-12-31" }),
    );
    // "Only February": subtract the pre-February (= beforeTheSale) totals.
    const onlyFebruaryTotals = new Map(
      accounts.map(({ guid }) => [
        guid,
        addMoney(
          allTimeTotals.get(guid) ?? money(0n),
          negateMoney(beforeTheSaleTotals.get(guid) ?? money(0n)),
        ),
      ]),
    );
    expect(incomeStatementFromTotals(accounts, onlyFebruaryTotals)).toEqual(
      incomeStatement(accounts, splits, { from: "2026-02-01", to: "2026-02-28" }),
    );
  });
});

// Cash flow fixture: an opening deposit, a cash sale, a rent payment, and a
// cash-to-cash transfer (ATM withdrawal into petty cash) that must net to
// zero and be excluded, the same as desktop GnuCash's own Cash Flow report.
const cashFlowAccounts: ReportAccount[] = [
  { guid: "bank", name: "Bank", account_type: "BANK" },
  { guid: "petty", name: "Petty cash", account_type: "CASH" },
  { guid: "equity", name: "Opening Balances", account_type: "EQUITY" },
  { guid: "sales", name: "Sales", account_type: "INCOME" },
  { guid: "rent", name: "Rent", account_type: "EXPENSE" },
];

const cashFlowSplits: ReportSplit[] = [
  {
    accountGuid: "bank",
    value: money(100_000n, 100n),
    date: "2026-01-01",
    transactionGuid: "tx1",
  },
  {
    accountGuid: "equity",
    value: money(-100_000n, 100n),
    date: "2026-01-01",
    transactionGuid: "tx1",
  },
  {
    accountGuid: "bank",
    value: money(20_000n, 100n),
    date: "2026-02-10",
    transactionGuid: "tx2",
  },
  {
    accountGuid: "sales",
    value: money(-20_000n, 100n),
    date: "2026-02-10",
    transactionGuid: "tx2",
  },
  {
    accountGuid: "bank",
    value: money(-5_000n, 100n),
    date: "2026-02-10",
    transactionGuid: "tx3",
  },
  {
    accountGuid: "rent",
    value: money(5_000n, 100n),
    date: "2026-02-10",
    transactionGuid: "tx3",
  },
  {
    accountGuid: "bank",
    value: money(-3_000n, 100n),
    date: "2026-02-15",
    transactionGuid: "tx4",
  },
  {
    accountGuid: "petty",
    value: money(3_000n, 100n),
    date: "2026-02-15",
    transactionGuid: "tx4",
  },
];

describe("cashFlowStatement", () => {
  it("excludes cash-to-cash transfers and groups the rest by counter-account", () => {
    const report = cashFlowStatement(cashFlowAccounts, cashFlowSplits);
    expect(report.rows.map((row) => row.account)).toEqual([
      "Opening Balances",
      "Rent",
      "Sales",
    ]);
    const byAccount = new Map(report.rows.map((row) => [row.account, row.amount]));
    expect(
      equalsMoney(
        byAccount.get("Opening Balances") ?? money(-1n),
        money(100_000n, 100n),
      ),
    ).toBe(true);
    expect(equalsMoney(byAccount.get("Rent") ?? money(-1n), money(-5_000n, 100n))).toBe(
      true,
    );
    expect(
      equalsMoney(byAccount.get("Sales") ?? money(-1n), money(20_000n, 100n)),
    ).toBe(true);
    expect(equalsMoney(report.cashIn, money(120_000n, 100n))).toBe(true);
    expect(equalsMoney(report.cashOut, money(5_000n, 100n))).toBe(true);
    expect(equalsMoney(report.netChange, money(115_000n, 100n))).toBe(true);
    // No lower bound on the period: beginning cash is 0 since inception.
    expect(equalsMoney(report.beginningCash, money(0n))).toBe(true);
    expect(equalsMoney(report.endingCash, money(115_000n, 100n))).toBe(true);
  });

  it("is a range: beginning cash carries forward what came before it", () => {
    const report = cashFlowStatement(cashFlowAccounts, cashFlowSplits, {
      from: "2026-02-01",
      to: "2026-02-28",
    });
    // Only tx2 and tx3 fall in February; tx4 (cash-to-cash) is excluded regardless.
    expect(equalsMoney(report.beginningCash, money(100_000n, 100n))).toBe(true);
    expect(equalsMoney(report.cashIn, money(20_000n, 100n))).toBe(true);
    expect(equalsMoney(report.cashOut, money(5_000n, 100n))).toBe(true);
    expect(equalsMoney(report.netChange, money(15_000n, 100n))).toBe(true);
    // Ending cash still ties to the real cumulative cash balance as of
    // end-Feb: bank (100000+20000-5000-3000) + petty (3000) = 115000.
    expect(equalsMoney(report.endingCash, money(115_000n, 100n))).toBe(true);
  });

  it("groups a multi-leg transaction under Split transaction rather than guessing an allocation", () => {
    const splitTxSplits: ReportSplit[] = [
      {
        accountGuid: "bank",
        value: money(10_000n, 100n),
        date: "2026-03-01",
        transactionGuid: "tx5",
      },
      {
        accountGuid: "sales",
        value: money(-6_000n, 100n),
        date: "2026-03-01",
        transactionGuid: "tx5",
      },
      {
        accountGuid: "rent",
        value: money(-4_000n, 100n),
        date: "2026-03-01",
        transactionGuid: "tx5",
      },
    ];
    const report = cashFlowStatement(cashFlowAccounts, splitTxSplits);
    expect(report.rows.map((row) => row.account)).toEqual(["Split transaction"]);
    expect(
      equalsMoney(report.rows[0]?.amount ?? money(-1n), money(10_000n, 100n)),
    ).toBe(true);
    // No single real account to attribute a multi-leg transaction to, so
    // there's no guid to link a register drill-down to.
    expect(report.rows[0]?.guid).toBeUndefined();
  });

  it("carries the single real account's guid on a row attributed to it", () => {
    const report = cashFlowStatement(cashFlowAccounts, cashFlowSplits);
    const salesRow = report.rows.find((row) => row.account === "Sales");
    expect(salesRow?.guid).toBe("sales");
    expect(salesRow?.placeholder).toBe(false);
  });

  it("uses beginningCashOverride verbatim instead of deriving it from splits, when given", () => {
    // Only the in-period splits (tx2, tx3) are passed -- no pre-period
    // history at all -- so the original from-splits computation would see
    // zero cash-account activity before Feb and report a beginningCash of
    // 0. The override lets a caller that already knows the real pre-period
    // balance (e.g. via a per-account checkpoint index) supply it directly.
    const inPeriodOnly = cashFlowSplits.filter(
      (split) => split.date >= "2026-02-01" && split.date <= "2026-02-28",
    );
    const report = cashFlowStatement(
      cashFlowAccounts,
      inPeriodOnly,
      { from: "2026-02-01", to: "2026-02-28" },
      money(100_000n, 100n),
    );
    expect(equalsMoney(report.beginningCash, money(100_000n, 100n))).toBe(true);
    expect(equalsMoney(report.cashIn, money(20_000n, 100n))).toBe(true);
    expect(equalsMoney(report.cashOut, money(5_000n, 100n))).toBe(true);
    expect(equalsMoney(report.endingCash, money(115_000n, 100n))).toBe(true);
  });
});

describe("isCashAccountType", () => {
  it("treats BANK and CASH as cash, everything else as not", () => {
    expect(isCashAccountType("BANK")).toBe(true);
    expect(isCashAccountType("CASH")).toBe(true);
    expect(isCashAccountType("EQUITY")).toBe(false);
    expect(isCashAccountType("INCOME")).toBe(false);
    expect(isCashAccountType("EXPENSE")).toBe(false);
  });
});

// Two-level hierarchy: a placeholder "Assets" parent over two bank children.
const hierarchyAccounts: ReportAccount[] = [
  { guid: "assets", name: "Assets", account_type: "ASSET", parent_guid: null },
  { guid: "checking", name: "Checking", account_type: "BANK", parent_guid: "assets" },
  { guid: "savings", name: "Savings", account_type: "BANK", parent_guid: "assets" },
  {
    guid: "equity",
    name: "Opening Balances",
    account_type: "EQUITY",
    parent_guid: null,
  },
];

const hierarchySplits: ReportSplit[] = [
  { accountGuid: "checking", value: money(30_000n, 100n), date: "2026-01-01" },
  { accountGuid: "savings", value: money(70_000n, 100n), date: "2026-01-01" },
  { accountGuid: "equity", value: money(-100_000n, 100n), date: "2026-01-01" },
];

describe("accountSummary", () => {
  it("rolls each parent's total up from its own balance plus every descendant", () => {
    const report = accountSummary(hierarchyAccounts, hierarchySplits);
    expect(report.rows.map((row) => [row.name, row.depth])).toEqual([
      ["Assets", 0],
      ["Checking", 1],
      ["Savings", 1],
      ["Opening Balances", 0],
    ]);
    const assets = report.rows.find((row) => row.guid === "assets");
    expect(equalsMoney(assets?.balance ?? money(-1n), money(0n))).toBe(true);
    expect(equalsMoney(assets?.total ?? money(-1n), money(100_000n, 100n))).toBe(true);
    const checking = report.rows.find((row) => row.guid === "checking");
    expect(equalsMoney(checking?.total ?? money(-1n), money(30_000n, 100n))).toBe(true);
    expect(
      equalsMoney(report.totalsByType.get("BANK") ?? money(0n), money(100_000n, 100n)),
    ).toBe(true);
  });

  it("is as-of a single date, cumulative since inception", () => {
    const beforeAnyPosting = accountSummary(
      hierarchyAccounts,
      hierarchySplits,
      "2025-12-31",
    );
    const assets = beforeAnyPosting.rows.find((row) => row.guid === "assets");
    expect(equalsMoney(assets?.total ?? money(-1n), money(0n))).toBe(true);
  });

  it("carries each account's own placeholder flag, defaulting to false when absent", () => {
    const report = accountSummary(hierarchyAccounts, hierarchySplits);
    // None of this fixture's accounts are placeholders.
    expect(report.rows.every((row) => row.placeholder === false)).toBe(true);

    const withPlaceholder: ReportAccount[] = [
      { guid: "assets", name: "Assets", account_type: "ASSET", placeholder: true },
      {
        guid: "checking",
        name: "Checking",
        account_type: "BANK",
        parent_guid: "assets",
      },
    ];
    const summary = accountSummary(withPlaceholder, hierarchySplits);
    expect(summary.rows.find((row) => row.guid === "assets")?.placeholder).toBe(true);
    expect(summary.rows.find((row) => row.guid === "checking")?.placeholder).toBe(
      false,
    );
  });
});

describe("transactionReport", () => {
  const ledgerAccounts: ReportAccount[] = [
    { guid: "bank", name: "Bank", account_type: "BANK" },
    { guid: "sales", name: "Sales", account_type: "INCOME" },
  ];
  const ledgerSplits: ReportSplit[] = [
    {
      accountGuid: "bank",
      value: money(20_000n, 100n),
      date: "2026-02-10",
      transactionGuid: "tx1",
      description: "Counter sale",
    },
    {
      accountGuid: "sales",
      value: money(-20_000n, 100n),
      date: "2026-02-10",
      transactionGuid: "tx1",
      description: "Counter sale",
    },
    {
      accountGuid: "bank",
      value: money(5_000n, 100n),
      date: "2026-02-15",
      transactionGuid: "tx2",
      description: "Another sale",
    },
  ];

  it("lists every account's activity with no running balance when no account is given", () => {
    const report = transactionReport(ledgerAccounts, ledgerSplits);
    expect(report.rows).toHaveLength(3);
    expect(report.rows.every((row) => row.runningBalance === undefined)).toBe(true);
    expect(equalsMoney(report.totalDebits, money(25_000n, 100n))).toBe(true);
    expect(equalsMoney(report.totalCredits, money(20_000n, 100n))).toBe(true);
    // Each row carries its own account's real guid/placeholder flag (the
    // register drill-down link's "Account" column needs this), independent
    // of `row.account`'s display name.
    expect(report.rows.map((row) => row.accountGuid)).toEqual([
      "bank",
      "sales",
      "bank",
    ]);
    expect(report.rows.every((row) => row.placeholder === false)).toBe(true);
  });

  it("filters to one account and carries a running balance, oldest first", () => {
    const report = transactionReport(ledgerAccounts, ledgerSplits, {
      accountGuid: "bank",
    });
    expect(report.rows.map((row) => row.description)).toEqual([
      "Counter sale",
      "Another sale",
    ]);
    expect(
      equalsMoney(report.rows[0]?.runningBalance ?? money(-1n), money(20_000n, 100n)),
    ).toBe(true);
    expect(
      equalsMoney(report.rows[1]?.runningBalance ?? money(-1n), money(25_000n, 100n)),
    ).toBe(true);
  });

  it("breaks a same-timestamp tie by transaction guid, regardless of input order", () => {
    const sameInstant: ReportSplit[] = [
      {
        accountGuid: "bank",
        value: money(1_000n, 100n),
        date: "2026-02-10 00:00:00 +0000",
        transactionGuid: "ccc",
        description: "Third",
      },
      {
        accountGuid: "bank",
        value: money(2_000n, 100n),
        date: "2026-02-10 00:00:00 +0000",
        transactionGuid: "aaa",
        description: "First",
      },
      {
        accountGuid: "bank",
        value: money(3_000n, 100n),
        date: "2026-02-10 00:00:00 +0000",
        transactionGuid: "bbb",
        description: "Second",
      },
    ];
    const forwardOrder = transactionReport(ledgerAccounts, sameInstant);
    const reversedOrder = transactionReport(ledgerAccounts, [...sameInstant].reverse());
    const expectedOrder = ["First", "Second", "Third"]; // guid ascending: aaa, bbb, ccc
    expect(forwardOrder.rows.map((row) => row.description)).toEqual(expectedOrder);
    expect(reversedOrder.rows.map((row) => row.description)).toEqual(expectedOrder);
  });
});

// Real-fixture regression check: the Gronewald December 2024 general ledger
// slice (22 accounts, 2429 transactions) rather than a hand-built toy book,
// so a report bug that only shows up with real-world account types,
// multi-currency splits or deep hierarchy doesn't hide behind a tidy fixture.
const gronewaldFixture = fileURLToPath(
  new URL("../../../fixtures/books/gronewald-gl-2024-12.gnucash", import.meta.url),
);

let gronewaldLoad:
  | Promise<{
      accounts: ReportAccount[];
      splits: ReportSplit[];
    }>
  | undefined;

/** Parse the read-only Gronewald fixture once per test file, not once per test. */
function loadGronewald(): Promise<{
  accounts: ReportAccount[];
  splits: ReportSplit[];
}> {
  gronewaldLoad ??= (async () => {
    const xml = gunzipSync(await readFile(gronewaldFixture)).toString("utf8");
    const document = GncXmlDocument.parse(xml);
    const accounts: ReportAccount[] = document.accounts().map((account) => ({
      guid: account.guid,
      name: account.name,
      account_type: account.type,
      parent_guid: account.parentGuid,
    }));
    const splits: ReportSplit[] = document.transactions().flatMap((transaction) =>
      transaction.splits.map((split) => ({
        accountGuid: split.accountGuid,
        value: split.value,
        date: transaction.datePosted,
        transactionGuid: transaction.guid,
        description: transaction.description,
      })),
    );
    return { accounts, splits };
  })();
  return gronewaldLoad;
}

describe("reports against the real Gronewald fixture", () => {
  it("trial balance and balance sheet both tie out over real data", async () => {
    const { accounts, splits } = await loadGronewald();
    const trial = trialBalance(accounts, splits);
    expect(trial.balanced).toBe(true);
    expect(trial.rows.length).toBeGreaterThan(0);

    const sheet = balanceSheet(accounts, splits);
    expect(sheet.balanced).toBe(true);
  });

  it("income statement's all-time net income matches the balance sheet's all-time retained earnings", async () => {
    const { accounts, splits } = await loadGronewald();
    const pnl = incomeStatement(accounts, splits);
    const sheet = balanceSheet(accounts, splits);
    expect(equalsMoney(pnl.netIncome, sheet.retainedEarnings)).toBe(true);
  });

  it("account summary covers every account exactly once and nets to zero across all of them", async () => {
    const { accounts, splits } = await loadGronewald();
    const summary = accountSummary(accounts, splits);
    expect(summary.rows).toHaveLength(accounts.length);
    expect(new Set(summary.rows.map((row) => row.guid)).size).toBe(accounts.length);
    // Every posted split lands on exactly one account's own balance, and
    // every transaction's splits sum to zero in its own currency, so the
    // sum of every account's own (non-rolled-up) balance across the whole
    // book is exactly zero -- the same invariant trial balance's `balanced`
    // flag checks, just computed a different way.
    const grandTotal = summary.rows.reduce(
      (sum, row) => ({
        num: sum.num * row.balance.denom + row.balance.num * sum.denom,
        denom: sum.denom * row.balance.denom,
      }),
      money(0n),
    );
    expect(grandTotal.num).toBe(0n);
  });

  it("cash flow statement's net change matches the real cumulative cash-account balance", async () => {
    const { accounts, splits } = await loadGronewald();
    const flow = cashFlowStatement(accounts, splits);
    const cashGuids = new Set(
      accounts
        .filter(
          (account) =>
            account.account_type === "BANK" || account.account_type === "CASH",
        )
        .map((account) => account.guid),
    );
    const cumulativeCash = splits
      .filter((split) => cashGuids.has(split.accountGuid))
      .reduce(
        (sum, split) => ({
          num: sum.num * split.value.denom + split.value.num * sum.denom,
          denom: sum.denom * split.value.denom,
        }),
        money(0n),
      );
    expect(equalsMoney(flow.endingCash, cumulativeCash)).toBe(true);
  });

  it("transaction report's unfiltered debit/credit totals tie out across the whole ledger", async () => {
    const { accounts, splits } = await loadGronewald();
    const report = transactionReport(accounts, splits);
    expect(report.rows).toHaveLength(splits.length);
    expect(equalsMoney(report.totalDebits, report.totalCredits)).toBe(true);
  });

  it("schedule C/E totals tie out to the income statement once every account is explicitly mapped", async () => {
    const { accounts: baseAccounts, splits } = await loadGronewald();
    // Map every INCOME account to one Schedule C income line and every
    // EXPENSE account to one Schedule C expense line -- not a realistic
    // mapping, just enough to exercise the real engine end to end over
    // real-world account types, multi-currency splits and deep hierarchy,
    // mirroring PR #135's own regression style for the other reports.
    const accounts: ReportAccount[] = baseAccounts.map((account) => ({
      ...account,
      taxLineCode:
        account.account_type === "INCOME"
          ? "N293"
          : account.account_type === "EXPENSE"
            ? "N304"
            : null,
    }));
    const pnl = incomeStatement(accounts, splits);
    const scheduleC = scheduleCReport(accounts, splits);
    expect(equalsMoney(scheduleC.totalIncome, pnl.revenue)).toBe(true);
    expect(equalsMoney(scheduleC.totalExpenses, pnl.expenses)).toBe(true);
    expect(equalsMoney(scheduleC.netAmount, pnl.netIncome)).toBe(true);
    expect(scheduleC.unmapped).toHaveLength(0);
    // Everything was mapped to Schedule C, so Schedule E sees no activity.
    const scheduleE = scheduleEReport(accounts, splits);
    expect(scheduleE.rows).toHaveLength(0);
  });

  it("every real income/expense account with activity is mapped or reported as unmapped, never dropped", async () => {
    const { accounts, splits } = await loadGronewald();
    const scheduleC = scheduleCReport(accounts, splits);
    const mappedGuids = new Set(
      scheduleC.rows.flatMap((row) => row.accounts.map((a) => a.guid)),
    );
    const unmappedGuids = new Set(scheduleC.unmapped.map((row) => row.guid));
    const pnl = incomeStatement(accounts, splits);
    for (const row of pnl.rows) {
      const account = accounts.find((a) => a.name === row.name);
      expect(
        (account && mappedGuids.has(account.guid)) ||
          (account && unmappedGuids.has(account.guid)),
      ).toBe(true);
    }
  });
});

describe("scheduleCReport / scheduleEReport", () => {
  const freelancerAccounts: ReportAccount[] = [
    { guid: "consulting", name: "Consulting Income", account_type: "INCOME" },
    { guid: "travel", name: "Travel", account_type: "EXPENSE" },
    { guid: "office", name: "Office Supplies", account_type: "EXPENSE" },
    // No clean real-world Schedule C line (self-employed health insurance is
    // a Schedule 1 adjustment, not a Schedule C expense) -- must stay unmapped.
    { guid: "health", name: "Health Insurance", account_type: "EXPENSE" },
  ];
  const freelancerSplits: ReportSplit[] = [
    { accountGuid: "consulting", value: money(-500_000n, 100n), date: "2026-03-01" },
    { accountGuid: "travel", value: money(12_000n, 100n), date: "2026-03-05" },
    { accountGuid: "office", value: money(3_000n, 100n), date: "2026-03-06" },
    { accountGuid: "health", value: money(40_000n, 100n), date: "2026-03-07" },
  ];

  it("applies the freelancer template's default mapping, flagging each row as suggested", () => {
    const report = scheduleCReport(freelancerAccounts, freelancerSplits, {
      templateId: "freelancer",
    });
    const byCode = new Map(report.rows.map((row) => [row.code, row]));
    expect(
      equalsMoney(byCode.get("N293")?.amount ?? money(-1n), money(500_000n, 100n)),
    ).toBe(true);
    expect(byCode.get("N293")?.accounts[0]?.suggested).toBe(true);
    expect(
      equalsMoney(byCode.get("N317")?.amount ?? money(-1n), money(12_000n, 100n)),
    ).toBe(true);
    expect(
      equalsMoney(byCode.get("N301")?.amount ?? money(-1n), money(3_000n, 100n)),
    ).toBe(true);
    // Health Insurance has no clean Schedule C line even under the
    // freelancer template's defaults -- it must show up as unmapped, never
    // silently folded into some other line.
    expect(report.unmapped).toHaveLength(1);
    expect(report.unmapped[0]).toMatchObject({
      guid: "health",
      name: "Health Insurance",
      accountType: "EXPENSE",
    });
    expect(
      equalsMoney(report.unmapped[0]?.amount ?? money(-1n), money(40_000n, 100n)),
    ).toBe(true);
    expect(equalsMoney(report.totalIncome, money(500_000n, 100n))).toBe(true);
    expect(equalsMoney(report.totalExpenses, money(15_000n, 100n))).toBe(true);
  });

  it("an explicit per-account mapping always wins over the template default", () => {
    const accounts: ReportAccount[] = freelancerAccounts.map((account) =>
      account.guid === "travel" ? { ...account, taxLineCode: "N304" } : account,
    );
    const report = scheduleCReport(accounts, freelancerSplits, {
      templateId: "freelancer",
    });
    const advertisingRow = report.rows.find((row) => row.code === "N304");
    expect(advertisingRow?.accounts[0]?.name).toBe("Travel");
    expect(advertisingRow?.accounts[0]?.suggested).toBe(false);
    // The default-mapped "Travel" -> N317 row must not also exist.
    expect(report.rows.some((row) => row.code === "N317")).toBe(false);
  });

  it("never applies a template's default mapping to a different template's book", () => {
    // "Rental Income" only means Schedule E rents under the rental
    // templates; a freelancer book with an account of that name must not
    // be auto-mapped.
    const accounts: ReportAccount[] = [
      { guid: "rental", name: "Rental Income", account_type: "INCOME" },
    ];
    const splits: ReportSplit[] = [
      { accountGuid: "rental", value: money(-1_000n, 100n), date: "2026-01-01" },
    ];
    const report = scheduleEReport(accounts, splits, { templateId: "freelancer" });
    expect(report.rows).toHaveLength(0);
    expect(report.unmapped).toHaveLength(1);
  });

  it("a QJV split also gives each filer their own income, expense and net totals that tie out exactly", () => {
    // Each spouse files their own Schedule C under a QJV election, so each
    // needs their own totals and net profit -- not just per-line shares.
    const accounts: ReportAccount[] = [
      { guid: "sales", name: "Sales", account_type: "INCOME", taxLineCode: "N293" },
      { guid: "other", name: "Other", account_type: "INCOME", taxLineCode: "N303" },
      { guid: "ads", name: "Ads", account_type: "EXPENSE", taxLineCode: "N304" },
      { guid: "travel", name: "Travel", account_type: "EXPENSE", taxLineCode: "N317" },
    ];
    const splits: ReportSplit[] = [
      { accountGuid: "sales", value: money(-10_001n, 100n), date: "2026-01-01" },
      { accountGuid: "other", value: money(-3n, 100n), date: "2026-01-02" },
      { accountGuid: "ads", value: money(1_001n, 100n), date: "2026-01-03" },
      { accountGuid: "travel", value: money(7n, 100n), date: "2026-01-04" },
    ];
    const report = scheduleCReport(accounts, splits, {
      qjvFilerAPercent: money(3333n, 100n),
    });
    const totals = report.filerTotals;
    if (!totals) throw new Error("expected per-filer totals on a QJV report");
    const sumOf = (kind: "income" | "expense", filer: "filerA" | "filerB") =>
      report.rows
        .filter((row) => row.kind === kind)
        .reduce((sum, row) => addMoney(sum, row[filer] ?? money(0n)), money(0n));
    // Each filer's total is exactly the sum of their own line shares...
    expect(equalsMoney(totals.income.filerA, sumOf("income", "filerA"))).toBe(true);
    expect(equalsMoney(totals.income.filerB, sumOf("income", "filerB"))).toBe(true);
    expect(equalsMoney(totals.expenses.filerA, sumOf("expense", "filerA"))).toBe(true);
    expect(equalsMoney(totals.expenses.filerB, sumOf("expense", "filerB"))).toBe(true);
    // ...the two filers' totals sum exactly to the combined totals...
    expect(
      equalsMoney(
        addMoney(totals.income.filerA, totals.income.filerB),
        report.totalIncome,
      ),
    ).toBe(true);
    expect(
      equalsMoney(
        addMoney(totals.expenses.filerA, totals.expenses.filerB),
        report.totalExpenses,
      ),
    ).toBe(true);
    expect(
      equalsMoney(addMoney(totals.net.filerA, totals.net.filerB), report.netAmount),
    ).toBe(true);
    // ...and each filer's net is their own income less their own expenses.
    expect(
      equalsMoney(
        totals.net.filerA,
        addMoney(
          totals.income.filerA,
          money(-totals.expenses.filerA.num, totals.expenses.filerA.denom),
        ),
      ),
    ).toBe(true);
    // No split, no per-filer totals.
    expect(scheduleCReport(accounts, splits).filerTotals).toBeUndefined();
  });

  it("Schedule E applies the property-rental template's defaults and splits by QJV with exact rounding", () => {
    const accounts: ReportAccount[] = [
      { guid: "rent", name: "Rental Income", account_type: "INCOME" },
      { guid: "mortgage", name: "Mortgage Interest", account_type: "EXPENSE" },
      // No clean Schedule E line -- depreciation needs Form 4562 detail.
      { guid: "depreciation", name: "Depreciation", account_type: "EXPENSE" },
    ];
    const splits: ReportSplit[] = [
      { accountGuid: "rent", value: money(-100_001n, 100n), date: "2026-01-01" },
      { accountGuid: "mortgage", value: money(40_000n, 100n), date: "2026-01-02" },
      { accountGuid: "depreciation", value: money(10_000n, 100n), date: "2026-01-03" },
    ];
    const report = scheduleEReport(accounts, splits, {
      templateId: "property-rental",
      qjvFilerAPercent: money(50n),
    });
    const rentRow = report.rows.find((row) => row.code === "N326");
    expect(rentRow?.filerA && rentRow?.filerB).toBeTruthy();
    if (rentRow?.filerA && rentRow?.filerB) {
      // $1,000.01 split 50/50 doesn't divide evenly -- the two halves must
      // still sum exactly back to the real total, to the cent.
      expect(
        equalsMoney(addMoney(rentRow.filerA, rentRow.filerB), rentRow.amount),
      ).toBe(true);
    }
    expect(report.unmapped.map((row) => row.name)).toEqual(["Depreciation"]);
  });
});
