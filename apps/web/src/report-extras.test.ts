// SPDX-License-Identifier: AGPL-3.0-only

import { equalsMoney, money, type XmlScheduledTransaction } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  budgetReport,
  futureScheduledTransactionsSummary,
  reconciliationReport,
} from "./report-extras.ts";
import type { ReportAccount, ReportSplit } from "./reports.ts";

const accounts: ReportAccount[] = [
  { guid: "bank", name: "Checking", account_type: "BANK" },
  { guid: "sales", name: "Sales", account_type: "INCOME" },
  { guid: "rent", name: "Rent", account_type: "EXPENSE" },
];

describe("reconciliationReport", () => {
  const splits: ReportSplit[] = [
    {
      accountGuid: "bank",
      value: money(100_000n, 100n),
      date: "2026-01-01",
      transactionGuid: "t1",
      description: "Opening",
      reconcileState: "y",
      reconcileDate: "2026-01-31 00:00:00 +0000",
    },
    {
      accountGuid: "bank",
      value: money(20_000n, 100n),
      date: "2026-02-01",
      transactionGuid: "t2",
      description: "Deposit",
      reconcileState: "c",
    },
    {
      accountGuid: "bank",
      value: money(-5_000n, 100n),
      date: "2026-02-10",
      transactionGuid: "t3",
      description: "Rent",
      reconcileState: "n",
    },
    {
      accountGuid: "bank",
      value: money(0n, 100n),
      date: "2026-02-15",
      transactionGuid: "t4",
      description: "Void",
      reconcileState: "v",
      voided: true,
    },
  ];

  it("summarizes balance, cleared, reconciled and uncleared per account through as_of", () => {
    const report = reconciliationReport(accounts, splits, { asOf: "2026-02-28" });
    expect(report.summary).toHaveLength(1);
    expect(report.summary[0]).toMatchObject({
      guid: "bank",
      name: "Checking",
      accountType: "BANK",
    });
    expect(equalsMoney(report.endingBalance, money(115_000n, 100n))).toBe(true);
    expect(equalsMoney(report.clearedBalance, money(120_000n, 100n))).toBe(true);
    expect(equalsMoney(report.reconciledBalance, money(100_000n, 100n))).toBe(true);
    expect(equalsMoney(report.unreconciledBalance, money(-5_000n, 100n))).toBe(true);
    // as_of excludes later splits
    const earlier = reconciliationReport(accounts, splits, { asOf: "2026-01-31" });
    expect(equalsMoney(earlier.endingBalance, money(100_000n, 100n))).toBe(true);
    expect(equalsMoney(earlier.reconciledBalance, money(100_000n, 100n))).toBe(true);
  });

  it("returns one account's register with running/cleared/reconciled balances", () => {
    const report = reconciliationReport(accounts, splits, {
      accountGuid: "bank",
      asOf: "2026-02-28",
    });
    expect(report.selectedAccount).toEqual({ guid: "bank", name: "Checking" });
    expect(report.rows.map((row) => row.description)).toEqual([
      "Opening",
      "Deposit",
      "Rent",
    ]);
    expect(report.rows[2]?.reconcileState).toBe("n");
    expect(
      equalsMoney(report.rows[2]?.runningBalance ?? money(0n), money(115_000n, 100n)),
    ).toBe(true);
    expect(
      equalsMoney(report.rows[2]?.clearedBalance ?? money(0n), money(120_000n, 100n)),
    ).toBe(true);
    expect(
      equalsMoney(
        report.rows[2]?.reconciledBalance ?? money(0n),
        money(100_000n, 100n),
      ),
    ).toBe(true);
    expect(() =>
      reconciliationReport(accounts, splits, { accountGuid: "missing" }),
    ).toThrow(/unknown account_id/);
  });
});

describe("budgetReport", () => {
  it("computes per-period budget, actual and difference plus totals, omitting empty accounts", () => {
    const periods = [
      { index: 0, start: "2026-01-01", end: "2026-02-01" },
      { index: 1, start: "2026-02-01", end: "2026-03-01" },
    ];
    const cells = new Map([
      [
        "sales",
        [
          { budgeted: money(-100_000n, 100n), actual: money(-90_000n, 100n) },
          { budgeted: money(-100_000n, 100n), actual: money(-110_000n, 100n) },
        ],
      ],
      [
        "rent",
        [
          { budgeted: money(20_000n, 100n), actual: money(20_000n, 100n) },
          { budgeted: null, actual: money(0n) },
        ],
      ],
      [
        "bank",
        [
          { budgeted: null, actual: money(0n) },
          { budgeted: null, actual: money(0n) },
        ],
      ],
    ]);
    const report = budgetReport(accounts, periods, cells);
    expect(report.rows.map((row) => row.guid)).toEqual(["rent", "sales"]);
    const sales = report.rows.find((row) => row.guid === "sales");
    expect(
      equalsMoney(sales?.cells[1]?.budgeted ?? money(1n), money(-100_000n, 100n)),
    ).toBe(true);
    expect(
      equalsMoney(sales?.cells[1]?.actual ?? money(1n), money(-110_000n, 100n)),
    ).toBe(true);
    expect(
      equalsMoney(sales?.cells[1]?.difference ?? money(1n), money(10_000n, 100n)),
    ).toBe(true);
    expect(equalsMoney(sales?.totalBudgeted ?? money(1n), money(-200_000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(sales?.totalActual ?? money(1n), money(-200_000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(sales?.totalDifference ?? money(1n), money(0n))).toBe(true);
    expect(
      equalsMoney(
        report.totalsByPeriod[0]?.budgeted ?? money(1n),
        money(-80_000n, 100n),
      ),
    ).toBe(true);
    expect(
      equalsMoney(report.totalsByPeriod[0]?.actual ?? money(1n), money(-70_000n, 100n)),
    ).toBe(true);
    expect(
      equalsMoney(
        report.totalsByPeriod[0]?.difference ?? money(1n),
        money(-10_000n, 100n),
      ),
    ).toBe(true);
    expect(equalsMoney(report.totalBudgeted, money(-180_000n, 100n))).toBe(true);
  });
});

describe("futureScheduledTransactionsSummary", () => {
  const schedule = (
    overrides: Partial<XmlScheduledTransaction> = {},
  ): XmlScheduledTransaction => ({
    guid: "s1",
    name: "Rent",
    description: "Monthly rent",
    currency: { space: "CURRENCY", id: "USD" },
    enabled: true,
    autoCreate: false,
    autoCreateNotify: false,
    advanceCreateDays: 0,
    advanceRemindDays: 0,
    start: "2026-01-15",
    lastOccurred: "2026-01-15",
    instanceCount: 1,
    end: null,
    recurrence: {
      periodType: "month",
      multiplier: 1,
      start: "2026-01-15",
      weekendAdjust: "none",
    },
    templateAccountGuid: "tpl",
    templateSplits: [
      { accountGuid: "rent", value: money(10_000n, 100n) },
      { accountGuid: "bank", value: money(-10_000n, 100n) },
    ],
    ...overrides,
  });

  it("expands occurrences after lastOccurred within the range and totals by account", () => {
    const summary = futureScheduledTransactionsSummary(accounts, [schedule()], {
      from: "2026-02-01",
      to: "2026-04-30",
    });
    expect(summary.occurrences.map((occurrence) => occurrence.date)).toEqual([
      "2026-02-15",
      "2026-03-15",
      "2026-04-15",
    ]);
    expect(
      equalsMoney(
        summary.totalsByAccount.find((row) => row.accountGuid === "rent")?.total ??
          money(0n),
        money(30_000n, 100n),
      ),
    ).toBe(true);
  });

  it("respects disabled schedules and end date/occurrence limits", () => {
    const disabled = futureScheduledTransactionsSummary(
      accounts,
      [schedule({ enabled: false })],
      { from: "2026-02-01", to: "2026-04-30" },
    );
    expect(disabled.occurrences).toEqual([]);
    const dateEnded = futureScheduledTransactionsSummary(
      accounts,
      [schedule({ end: { date: "2026-03-31" } })],
      { from: "2026-02-01", to: "2026-04-30" },
    );
    expect(dateEnded.occurrences.map((occurrence) => occurrence.date)).toEqual([
      "2026-02-15",
      "2026-03-15",
    ]);
    const countEnded = futureScheduledTransactionsSummary(
      accounts,
      [schedule({ end: { occurrences: 2 } })],
      { from: "2026-02-01", to: "2026-04-30" },
    );
    expect(countEnded.occurrences.map((occurrence) => occurrence.date)).toEqual([
      "2026-02-15",
    ]);
  });
});
