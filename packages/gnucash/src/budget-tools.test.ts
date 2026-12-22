// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { applyBudgetAllPeriods, copyBudget, estimateBudget } from "./budget-tools.ts";
import { equalsMoney, money } from "./money.ts";
import { newGuid } from "./new-guid.ts";
import { GncXmlDocument } from "./xml-document.ts";
import { writeGnuCashXml } from "./xml-writer.ts";

const USD = { space: "CURRENCY", id: "USD" };

function fixture() {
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
  const bank = document.createAccount(
    { name: "Checking", type: "BANK", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  const sales = document.createAccount(
    { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  const budget = document.createBudget(
    {
      name: "2026 plan",
      description: "Monthly plan",
      periodCount: 3,
      recurrence: {
        periodType: "month",
        multiplier: 1,
        start: "2026-01-01",
        weekendAdjust: "none",
      },
    },
    newGuid(),
  );
  return { document, bank, sales, budget };
}

function post(
  document: GncXmlDocument,
  bankGuid: string,
  salesGuid: string,
  date: string,
  amount: bigint,
): string {
  return document.postTransaction(
    {
      currency: USD,
      datePosted: `${date} 10:00:00 +0000`,
      dateEntered: `${date} 10:00:00 +0000`,
      description: "Activity",
      splits: [
        { accountGuid: bankGuid, value: money(amount, 100n) },
        { accountGuid: salesGuid, value: money(-amount, 100n) },
      ],
    },
    { transaction: newGuid(), splits: [newGuid(), newGuid()] },
  ).guid;
}

describe("GnuCash budget Edit-menu tools", () => {
  it("copies a budget with its recurrence, description and per-period amounts", () => {
    const { document, bank, budget } = fixture();
    document.setBudgetAmount(budget.guid, bank.guid, 0, money(10000n, 100n));
    document.setBudgetAmount(budget.guid, bank.guid, 1, money(20000n, 100n));
    document.setBudgetNote(budget.guid, bank.guid, 0, "original note");
    const copied = copyBudget(document, budget.guid, newGuid());
    expect(copied.guid).not.toBe(budget.guid);
    expect(copied.name).toBe("Copy of 2026 plan");
    expect(copied.description).toBe("Monthly plan");
    expect(copied.periodCount).toBe(3);
    expect(copied.recurrence).toEqual(budget.recurrence);
    expect(
      equalsMoney(
        document.budgetAmount(copied.guid, bank.guid, 0) ?? money(0n),
        money(100n),
      ),
    ).toBe(true);
    expect(
      equalsMoney(
        document.budgetAmount(copied.guid, bank.guid, 1) ?? money(0n),
        money(200n),
      ),
    ).toBe(true);
    expect(document.budgetAmount(copied.guid, bank.guid, 2)).toBeNull();
    expect(document.budgetNote(copied.guid, bank.guid, 0)).toBeNull();
  });

  it("estimates budget values per period and as an average from past transactions, excluding closing entries", () => {
    const { document, bank, sales, budget } = fixture();
    post(document, bank.guid, sales.guid, "2025-01-15", 100000n);
    post(document, bank.guid, sales.guid, "2025-02-15", 120000n);
    const closing = post(document, bank.guid, sales.guid, "2025-01-31", -5000n);
    document.setTransactionClosing(closing, true);
    const estimated = estimateBudget(document, {
      budget_id: budget.guid,
      account_ids: [bank.guid, sales.guid],
      start_date: "2025-01-01",
      use_average: false,
      round_digits: 2,
    });
    expect(estimated.updated).toHaveLength(2);
    expect(
      equalsMoney(
        document.budgetAmount(budget.guid, bank.guid, 0) ?? money(0n),
        money(1000n),
      ),
    ).toBe(true);
    expect(
      equalsMoney(
        document.budgetAmount(budget.guid, bank.guid, 1) ?? money(0n),
        money(1200n),
      ),
    ).toBe(true);
    expect(
      equalsMoney(
        document.budgetAmount(budget.guid, bank.guid, 2) ?? money(1n),
        money(0n),
      ),
    ).toBe(true);
    expect(
      equalsMoney(
        document.budgetAmount(budget.guid, sales.guid, 0) ?? money(0n),
        money(-1000n),
      ),
    ).toBe(true);
    expect(
      equalsMoney(
        document.budgetAmount(budget.guid, sales.guid, 1) ?? money(0n),
        money(-1200n),
      ),
    ).toBe(true);
    expect(
      equalsMoney(
        document.budgetAmount(budget.guid, sales.guid, 2) ?? money(1n),
        money(0n),
      ),
    ).toBe(true);

    estimateBudget(document, {
      budget_id: budget.guid,
      account_ids: [bank.guid],
      start_date: "2025-01-01",
      use_average: true,
      round_digits: 2,
    });
    for (let period = 0; period < 3; period += 1) {
      expect(
        equalsMoney(
          document.budgetAmount(budget.guid, bank.guid, period) ?? money(0n),
          money(73333n, 100n),
        ),
      ).toBe(true);
    }
  });

  it("sets, adds, multiplies and unsets selected accounts across all periods", () => {
    const { document, bank, sales, budget } = fixture();
    document.setBudgetAmount(budget.guid, bank.guid, 0, money(5000n, 100n));
    const set = applyBudgetAllPeriods(document, {
      budget_id: budget.guid,
      account_ids: [bank.guid],
      mode: "set",
      value: "50.00",
    });
    expect(set.mode).toBe("set");
    for (let period = 0; period < 3; period += 1) {
      expect(
        equalsMoney(
          document.budgetAmount(budget.guid, bank.guid, period) ?? money(0n),
          money(50n),
        ),
      ).toBe(true);
    }
    applyBudgetAllPeriods(document, {
      budget_id: budget.guid,
      account_ids: [bank.guid],
      mode: "add",
      value: "25.00",
    });
    expect(
      equalsMoney(
        document.budgetAmount(budget.guid, bank.guid, 2) ?? money(0n),
        money(75n),
      ),
    ).toBe(true);
    applyBudgetAllPeriods(document, {
      budget_id: budget.guid,
      account_ids: [bank.guid, sales.guid],
      mode: "multiply",
      value: "2",
    });
    expect(
      equalsMoney(
        document.budgetAmount(budget.guid, bank.guid, 2) ?? money(0n),
        money(150n),
      ),
    ).toBe(true);
    expect(
      equalsMoney(
        document.budgetAmount(budget.guid, sales.guid, 0) ?? money(1n),
        money(0n),
      ),
    ).toBe(true);
    applyBudgetAllPeriods(document, {
      budget_id: budget.guid,
      account_ids: [bank.guid],
      mode: "unset",
    });
    for (let period = 0; period < 3; period += 1) {
      expect(document.budgetAmount(budget.guid, bank.guid, period)).toBeNull();
    }
  });

  it("validates budget, account, dates, modes and missing values", () => {
    const { document, bank, budget } = fixture();
    expect(() => copyBudget(document, "f".repeat(32), newGuid())).toThrow(
      /unknown budget/,
    );
    expect(copyBudget(document, budget.guid, newGuid(), "  Named copy  ").name).toBe(
      "Named copy",
    );
    expect(copyBudget(document, budget.guid, newGuid(), "   ").name).toBe(
      "Copy of 2026 plan",
    );
    expect(() =>
      estimateBudget(document, {
        budget_id: "f".repeat(32),
        account_ids: [bank.guid],
      }),
    ).toThrow(/unknown budget/);
    expect(() =>
      estimateBudget(document, {
        budget_id: budget.guid,
        account_ids: ["f".repeat(32)],
      }),
    ).toThrow(/unknown account/);
    expect(() =>
      estimateBudget(document, {
        budget_id: budget.guid,
        account_ids: [],
      }),
    ).toThrow(/at least one account/);
    for (const bad of ["2025-13-01", "2025-00-01", "2025-02-29", "not-a-date"]) {
      expect(() =>
        estimateBudget(document, {
          budget_id: budget.guid,
          account_ids: [bank.guid],
          start_date: bad,
        }),
      ).toThrow(/YYYY-MM-DD/);
    }
    expect(() =>
      estimateBudget(document, {
        budget_id: budget.guid,
        account_ids: [bank.guid],
        start_date: "2024-02-29",
        round_digits: 9,
      }),
    ).toThrow(/round_digits/);
    expect(() =>
      applyBudgetAllPeriods(document, {
        budget_id: "f".repeat(32),
        account_ids: [bank.guid],
        mode: "unset",
      }),
    ).toThrow(/unknown budget/);
    expect(() =>
      applyBudgetAllPeriods(document, {
        budget_id: budget.guid,
        account_ids: [],
        mode: "unset",
      }),
    ).toThrow(/at least one account/);
    expect(() =>
      applyBudgetAllPeriods(document, {
        budget_id: budget.guid,
        account_ids: [bank.guid],
        mode: "bogus" as "set",
      }),
    ).toThrow(/mode must be/);
    expect(() =>
      applyBudgetAllPeriods(document, {
        budget_id: budget.guid,
        account_ids: [bank.guid],
        mode: "set",
      }),
    ).toThrow(/value is required/);
    expect(() =>
      applyBudgetAllPeriods(document, {
        budget_id: budget.guid,
        account_ids: [bank.guid],
        mode: "set",
        value: "not-money",
      }),
    ).toThrow(/not a valid decimal/);
    expect(() =>
      applyBudgetAllPeriods(document, {
        budget_id: budget.guid,
        account_ids: ["f".repeat(32)],
        mode: "unset",
      }),
    ).toThrow(/unknown account/);
    const estimated = estimateBudget(document, {
      budget_id: budget.guid,
      account_ids: [bank.guid],
      start_date: "2024-02-29",
      round_digits: 0,
    });
    expect(estimated.updated[0]?.amounts.length).toBe(3);
    expect(document.budgetAmount(budget.guid, bank.guid, 0)).not.toBeNull();
    expect(equalsMoney(money(0n), money(0n, 5n))).toBe(true);
  });
});
