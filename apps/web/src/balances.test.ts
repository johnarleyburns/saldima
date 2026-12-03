// SPDX-License-Identifier: AGPL-3.0-only

import { equalsMoney, money } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  accountBalanceAsOf,
  bookTotals,
  rolledUpTotals,
  sumSplitBalances,
} from "./balances";

describe("account balances", () => {
  it("sums split values per account exactly", () => {
    const balances = sumSplitBalances([
      { accountGuid: "bank", value: money(250_000n, 100n) },
      { accountGuid: "salary", value: money(-250_000n, 100n) },
      { accountGuid: "bank", value: money(-1n, 3n) },
    ]);
    const bank = balances.get("bank");
    const salary = balances.get("salary");
    expect(bank && equalsMoney(bank, money(7_499n, 3n))).toBe(true);
    expect(salary && equalsMoney(salary, money(-250_000n, 100n))).toBe(true);
  });

  it("rolls child balances into parents", () => {
    const accounts = [
      { guid: "assets", account_type: "ASSET", parent_guid: null },
      { guid: "bank", account_type: "BANK", parent_guid: "assets" },
      { guid: "checking", account_type: "BANK", parent_guid: "bank" },
      { guid: "card", account_type: "CREDIT", parent_guid: "liabilities" },
    ];
    const balances = sumSplitBalances([
      { accountGuid: "checking", value: money(100_000n, 100n) },
      { accountGuid: "card", value: money(-20_000n, 100n) },
    ]);
    const totals = rolledUpTotals(accounts, balances);
    expect(equalsMoney(totals.get("assets") ?? money(0n), money(100_000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(totals.get("bank") ?? money(0n), money(100_000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(totals.get("card") ?? money(0n), money(-20_000n, 100n))).toBe(
      true,
    );
  });

  it("computes net assets and profit like the apps", () => {
    const accounts = [
      { guid: "bank", account_type: "BANK" },
      { guid: "card", account_type: "CREDIT" },
      { guid: "sales", account_type: "INCOME" },
      { guid: "rent", account_type: "EXPENSE" },
    ];
    const balances = sumSplitBalances([
      { accountGuid: "bank", value: money(115_000n, 100n) },
      { accountGuid: "card", value: money(-20_000n, 100n) },
      { accountGuid: "sales", value: money(-20_000n, 100n) },
      { accountGuid: "rent", value: money(5_000n, 100n) },
    ]);
    const totals = bookTotals(accounts, balances);
    expect(equalsMoney(totals.netAssets, money(135_000n, 100n))).toBe(true);
    expect(equalsMoney(totals.profit, money(15_000n, 100n))).toBe(true);
  });
});

describe("accountBalanceAsOf", () => {
  const splits = [
    { accountGuid: "bank", value: money(100_000n, 100n), date: "2026-01-01" },
    { accountGuid: "bank", value: money(20_000n, 100n), date: "2026-02-10" },
    { accountGuid: "sales", value: money(-20_000n, 100n), date: "2026-02-10" },
  ];

  it("sums only the named account's splits, all time when asOf is omitted", () => {
    expect(equalsMoney(accountBalanceAsOf(splits, "bank"), money(120_000n, 100n))).toBe(
      true,
    );
  });

  it("excludes splits posted after the asOf date", () => {
    expect(
      equalsMoney(
        accountBalanceAsOf(splits, "bank", "2026-01-31"),
        money(100_000n, 100n),
      ),
    ).toBe(true);
  });

  it("returns zero for an account with no splits", () => {
    expect(equalsMoney(accountBalanceAsOf(splits, "unknown"), money(0n))).toBe(true);
  });
});
