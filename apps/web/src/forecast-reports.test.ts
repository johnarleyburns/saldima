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
  balanceForecastReport,
  transactionBreakdownReport,
} from "./forecast-reports.ts";
import type { ReportAccount, ReportSplit } from "./reports.ts";

const USD = { space: "CURRENCY", id: "USD" };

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

describe("Balance Forecast report", () => {
  it("projects selected account balances from posted entries plus enabled scheduled transactions", () => {
    const { document, root } = blankBook();
    const bank = document.createAccount(
      { name: "Checking", type: "BANK", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const rent = document.createAccount(
      { name: "Rent", type: "EXPENSE", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const salary = document.createAccount(
      { name: "Salary", type: "INCOME", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-01 10:59:00 +0000",
        dateEntered: "2026-01-01 10:59:00 +0000",
        description: "Opening",
        splits: [
          { accountGuid: bank.guid, value: money(100000n, 100n) },
          { accountGuid: salary.guid, value: money(-100000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    document.createScheduledTransaction(
      {
        name: "Rent",
        description: "Monthly rent",
        currency: USD,
        start: "2026-02-01",
        recurrence: {
          periodType: "month",
          multiplier: 1,
          start: "2026-02-01",
          weekendAdjust: "none",
        },
        templateSplits: [
          { accountGuid: rent.guid, value: money(30000n, 100n) },
          { accountGuid: bank.guid, value: money(-30000n, 100n) },
        ],
      },
      {
        scheduledTransaction: newGuid(),
        templateAccount: newGuid(),
        templateTransaction: newGuid(),
        templateSplits: [newGuid(), newGuid()],
        templateRoot: newGuid(),
      },
    );
    document.createScheduledTransaction(
      {
        name: "Salary",
        description: "Monthly salary",
        currency: USD,
        start: "2026-02-15",
        recurrence: {
          periodType: "month",
          multiplier: 1,
          start: "2026-02-15",
          weekendAdjust: "none",
        },
        templateSplits: [
          { accountGuid: bank.guid, value: money(200000n, 100n) },
          { accountGuid: salary.guid, value: money(-200000n, 100n) },
        ],
      },
      {
        scheduledTransaction: newGuid(),
        templateAccount: newGuid(),
        templateTransaction: newGuid(),
        templateSplits: [newGuid(), newGuid()],
        templateRoot: newGuid(),
      },
    );
    const accounts: ReportAccount[] = [
      { guid: bank.guid, name: "Checking", account_type: "BANK" },
      { guid: rent.guid, name: "Rent", account_type: "EXPENSE" },
      { guid: salary.guid, name: "Salary", account_type: "INCOME" },
    ];
    const report = balanceForecastReport(document, accounts, {
      accountGuids: [bank.guid],
      from: "2026-01-01",
      to: "2026-04-30",
      interval: "month",
      currency: "USD",
    });
    expect(report.accountGuids).toEqual([bank.guid]);
    expect(report.points.map((point) => point.date)).toEqual([
      "2026-01-01",
      "2026-02-01",
      "2026-03-01",
      "2026-04-01",
      "2026-04-30",
    ]);
    expect(
      report.points.map((point) => point.balance.num / point.balance.denom),
    ).toEqual([1000n, 700n, 2400n, 4100n, 6100n]);
    expect(equalsMoney(report.minimumBalance, money(700n))).toBe(true);
    expect(equalsMoney(report.endingBalance, money(6100n))).toBe(true);
    expect(report.scheduledOccurrences).toHaveLength(6);
    expect(
      report.points.map(
        (point) => point.scheduledChange.num / point.scheduledChange.denom,
      ),
    ).toEqual([0n, -300n, 1700n, 1700n, 2000n]);
  });

  it("validates dates and defaults to bank/cash accounts when none are selected", () => {
    const { document, root } = blankBook();
    const bank = document.createAccount(
      { name: "Cash", type: "CASH", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const salary = document.createAccount(
      { name: "Salary", type: "INCOME", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-02 10:59:00 +0000",
        dateEntered: "2026-01-02 10:59:00 +0000",
        description: "Sale",
        splits: [
          { accountGuid: bank.guid, value: money(5000n, 100n) },
          { accountGuid: salary.guid, value: money(-5000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    const accounts: ReportAccount[] = [
      { guid: bank.guid, name: "Cash", account_type: "CASH" },
      { guid: salary.guid, name: "Salary", account_type: "INCOME" },
    ];
    const report = balanceForecastReport(document, accounts, {
      from: "2026-01-01",
      to: "2026-01-05",
      interval: "day",
      currency: "USD",
    });
    expect(report.accountGuids).toEqual([bank.guid]);
    expect(report.points).toHaveLength(5);
    expect(equalsMoney(report.points.at(-1)?.balance ?? money(1n), money(50n))).toBe(
      true,
    );
    expect(() =>
      balanceForecastReport(document, accounts, {
        from: "2026-02-01",
        to: "2026-01-01",
        interval: "day",
        currency: "USD",
      }),
    ).toThrow(/before/i);
  });
});

describe("Transaction Breakdown report", () => {
  const accounts: ReportAccount[] = [
    { guid: "bank", name: "Checking", account_type: "BANK" },
    { guid: "rent", name: "Rent", account_type: "EXPENSE" },
    { guid: "food", name: "Groceries", account_type: "EXPENSE" },
  ];
  const splits: ReportSplit[] = [
    {
      accountGuid: "bank",
      value: money(-50000n, 100n),
      date: "2026-01-05",
      transactionGuid: "t1",
      description: "January rent",
      transactionNum: "101",
    },
    {
      accountGuid: "rent",
      value: money(50000n, 100n),
      date: "2026-01-05",
      transactionGuid: "t1",
      description: "January rent",
      transactionNum: "101",
    },
    {
      accountGuid: "bank",
      value: money(-5000n, 100n),
      date: "2026-01-08",
      transactionGuid: "t2",
      description: "Market",
      transactionNum: "102",
    },
    {
      accountGuid: "food",
      value: money(5000n, 100n),
      date: "2026-01-08",
      transactionGuid: "t2",
      description: "Market",
      transactionNum: "102",
    },
    {
      accountGuid: "bank",
      value: money(-9000n, 100n),
      date: "2026-02-01",
      transactionGuid: "t3",
      description: "February rent",
      transactionNum: "103",
    },
    {
      accountGuid: "rent",
      value: money(9000n, 100n),
      date: "2026-02-01",
      transactionGuid: "t3",
      description: "February rent",
      transactionNum: "103",
    },
  ];

  it("shows one row per transaction with a column for every linked account plus totals", () => {
    const report = transactionBreakdownReport(accounts, splits, {
      accountGuid: "bank",
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(report.accountGuid).toBe("bank");
    expect(report.columns.map((column) => column.accountGuid)).toEqual([
      "rent",
      "food",
    ]);
    expect(report.rows).toHaveLength(2);
    expect(report.rows[0]).toMatchObject({
      date: "2026-01-05",
      num: "101",
      description: "January rent",
    });
    expect(equalsMoney(report.rows[0]?.total ?? money(1n), money(-50000n, 100n))).toBe(
      true,
    );
    expect(
      equalsMoney(
        report.rows[0]?.amounts.get("rent") ?? money(1n),
        money(50000n, 100n),
      ),
    ).toBe(true);
    expect(equalsMoney(report.totals.total ?? money(1n), money(-55000n, 100n))).toBe(
      true,
    );
    expect(
      equalsMoney(
        report.totals.byAccount.get("rent") ?? money(1n),
        money(50000n, 100n),
      ),
    ).toBe(true);
    expect(
      equalsMoney(report.totals.byAccount.get("food") ?? money(1n), money(5000n, 100n)),
    ).toBe(true);

    const filtered = transactionBreakdownReport(accounts, splits, {
      accountGuid: "bank",
      from: "2026-01-01",
      to: "2026-01-31",
      descriptionFilter: "rent",
    });
    expect(filtered.rows).toHaveLength(1);
    expect(filtered.rows[0]?.description).toBe("January rent");
    expect(() =>
      transactionBreakdownReport(accounts, splits, {
        accountGuid: "missing",
        from: "2026-01-01",
        to: "2026-01-31",
      }),
    ).toThrow(/unknown account/i);
  });
});
