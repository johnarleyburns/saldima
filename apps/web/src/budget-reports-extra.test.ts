// SPDX-License-Identifier: AGPL-3.0-only

import { money } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { budgetChartReport, budgetFlowReport } from "./budget-reports-extra.ts";
import type { ReportAccount } from "./reports.ts";

const accounts: ReportAccount[] = [
  { guid: "p", name: "Expenses", account_type: "EXPENSE", parent_guid: null },
  { guid: "r", name: "Rent", account_type: "EXPENSE", parent_guid: "p" },
  { guid: "f", name: "Food", account_type: "EXPENSE", parent_guid: "p" },
  { guid: "i", name: "Income", account_type: "INCOME", parent_guid: null },
  { guid: "s", name: "Sales", account_type: "INCOME", parent_guid: "i" },
];

const cells = new Map([
  [
    "r",
    [
      { budgeted: money(100000n, 100n), actual: money(90000n, 100n) },
      { budgeted: money(100000n, 100n), actual: money(110000n, 100n) },
    ],
  ],
  [
    "f",
    [
      { budgeted: money(50000n, 100n), actual: money(20000n, 100n) },
      { budgeted: money(50000n, 100n), actual: money(30000n, 100n) },
    ],
  ],
  [
    "s",
    [
      { budgeted: money(-200000n, 100n), actual: money(-180000n, 100n) },
      { budgeted: money(-200000n, 100n), actual: money(-210000n, 100n) },
    ],
  ],
]);

describe("Budget Flow and Budget Chart reports", () => {
  it("shows one period for leaf accounts with budgeted, actual and difference plus totals", () => {
    const flow = budgetFlowReport(accounts, cells, 0);
    expect(flow.rows.map((row) => row.account_id)).toEqual(["f", "r", "s"]);
    expect(flow.rows[0]).toMatchObject({
      account_id: "f",
      budgeted: money(50000n, 100n),
      actual: money(20000n, 100n),
      difference: money(300n),
    });
    expect(flow.totals).toEqual({
      budgeted: money(-500n),
      actual: money(-700n),
      difference: money(200n),
    });
    expect(() => budgetFlowReport(accounts, cells, 9)).not.toThrow();
    expect(budgetFlowReport(accounts, cells, 9).rows).toEqual([]);
  });

  it("builds per-account chart series with running sums and optional account filter", () => {
    const chart = budgetChartReport(accounts, cells, { runningSum: true });
    expect(chart.accounts.map((account) => account.account_id)).toEqual([
      "f",
      "r",
      "s",
    ]);
    const rent = chart.accounts.find((account) => account.account_id === "r");
    expect(rent?.points[0]).toMatchObject({
      budgeted: money(100000n, 100n),
      actual: money(90000n, 100n),
      cumulative_budgeted: money(1000n),
      cumulative_actual: money(900n),
    });
    expect(rent?.points[1]).toMatchObject({
      budgeted: money(100000n, 100n),
      actual: money(110000n, 100n),
      cumulative_budgeted: money(2000n),
      cumulative_actual: money(2000n),
    });
    expect(rent?.budgeted_total).toEqual(money(2000n));
    const filtered = budgetChartReport(accounts, cells, {
      runningSum: false,
      accountGuid: "s",
    });
    expect(filtered.accounts).toHaveLength(1);
    expect(filtered.accounts[0]?.points[1]?.actual).toEqual(money(-210000n, 100n));
    expect(
      budgetChartReport(accounts, new Map(), { runningSum: true }).accounts,
    ).toEqual([]);
    // Selecting a parent account charts its leaf descendants.
    const parentFiltered = budgetChartReport(accounts, cells, {
      runningSum: false,
      accountGuid: "p",
    });
    expect(parentFiltered.accounts.map((account) => account.account_id)).toEqual([
      "f",
      "r",
    ]);
  });
});
