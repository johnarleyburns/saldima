// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, money, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { filterAccountRowsForFind } from "./account-view.ts";
import { MCP_TOOL_DEFINITIONS, toolSearchTransactions } from "./mcp-tools.ts";
import {
  toolAutoClearAccount,
  toolCopyBudget,
  toolEstimateBudget,
  toolSetBudgetAmounts,
} from "./mcp-write-tools.ts";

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
  const assets = document.createAccount(
    {
      name: "Assets",
      type: "ASSET",
      parentGuid: root.guid,
      commodity: USD,
      placeholder: true,
    },
    newGuid(),
  );
  const bank = document.createAccount(
    { name: "Checking", type: "BANK", parentGuid: assets.guid, commodity: USD },
    newGuid(),
  );
  const savings = document.createAccount(
    { name: "Savings", type: "BANK", parentGuid: assets.guid, commodity: USD },
    newGuid(),
  );
  const sales = document.createAccount(
    { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  return { document, assets, bank, savings, sales };
}

function post(
  document: GncXmlDocument,
  accountGuid: string,
  otherGuid: string,
  date: string,
  description: string,
  amount: bigint,
) {
  return document.postTransaction(
    {
      currency: USD,
      datePosted: `${date} 10:00:00 +0000`,
      dateEntered: `${date} 10:00:00 +0000`,
      description,
      splits: [
        { accountGuid, value: money(amount, 100n) },
        { accountGuid: otherGuid, value: money(-amount, 100n) },
      ],
    },
    { transaction: newGuid(), splits: [newGuid(), newGuid()] },
  );
}

describe("release parity round 6 MCP tools", () => {
  it("registers 174 annotated tools including auto-clear and budget Edit-menu actions", () => {
    expect(MCP_TOOL_DEFINITIONS).toHaveLength(174);
    const byName = new Map(MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
    for (const name of [
      "auto_clear_account",
      "copy_budget",
      "estimate_budget",
      "set_budget_amounts",
    ]) {
      const tool = byName.get(name);
      expect(tool, name).toBeDefined();
      expect(tool?.title.length).toBeGreaterThan(0);
      expect(typeof tool?.annotations.readOnlyHint).toBe("boolean");
    }
    const search = byName.get("search_transactions")?.inputSchema.properties as
      | Record<string, { type?: string }>
      | undefined;
    expect(search?.include_subaccounts?.type).toBe("boolean");
  });

  it("auto-clears an account and reports the cleared splits", () => {
    const { document, bank, sales } = fixture();
    const tx1 = post(document, bank.guid, sales.guid, "2026-01-02", "One", 10000n);
    const tx2 = post(document, bank.guid, sales.guid, "2026-01-03", "Two", 2500n);
    const result = toolAutoClearAccount(document, {
      account_id: bank.guid,
      ending_balance: "125.00",
    });
    expect(result.count).toBe(2);
    expect(result.already_cleared).toBe("0.00");
    expect(result.cleared.map((entry) => entry.transaction_id).sort()).toEqual(
      [tx1.guid, tx2.guid].sort(),
    );
    expect(result.cleared.every((entry) => typeof entry.split_id === "string")).toBe(
      true,
    );
  });

  it("copies, estimates and bulk-sets budget amounts", () => {
    const { document, bank, sales } = fixture();
    const budget = document.createBudget(
      {
        name: "Plan",
        periodCount: 2,
        recurrence: {
          periodType: "month",
          multiplier: 1,
          start: "2026-01-01",
          weekendAdjust: "none",
        },
      },
      newGuid(),
    );
    post(document, bank.guid, sales.guid, "2025-01-10", "Jan", 100000n);
    post(document, bank.guid, sales.guid, "2025-02-10", "Feb", 150000n);
    const estimated = toolEstimateBudget(document, {
      budget_id: budget.guid,
      account_ids: [bank.guid],
      start_date: "2025-01-01",
    });
    expect(estimated.updated[0]?.account_id).toBe(bank.guid);
    expect(estimated.updated[0]?.amounts).toEqual(["1000.00", "1500.00"]);
    const bulk = toolSetBudgetAmounts(document, {
      budget_id: budget.guid,
      account_ids: [bank.guid],
      mode: "add",
      value: "10.00",
    });
    expect(bulk.periods).toBe(2);
    expect(document.budgetAmount(budget.guid, bank.guid, 1)).toEqual(money(1510n));
    const copied = toolCopyBudget(document, { budget_id: budget.guid });
    expect(copied.name).toBe("Copy of Plan");
    expect(document.budgetAmount(copied.budget_id, bank.guid, 0)).toEqual(money(1010n));
  });

  it("search_transactions includes subaccounts when requested", () => {
    const { document, bank, savings, sales } = fixture();
    post(document, bank.guid, sales.guid, "2026-01-02", "Checking sale", 1000n);
    post(document, savings.guid, sales.guid, "2026-01-03", "Savings sale", 2000n);
    const exact = toolSearchTransactions(document, {
      account_id: bank.guid,
      limit: 50,
    });
    expect(exact.transactions).toHaveLength(1);
    const assets = document.accounts().find((account) => account.name === "Assets");
    if (!assets) throw new Error("missing assets");
    const subtree = toolSearchTransactions(document, {
      account_id: assets.guid,
      include_subaccounts: true,
      limit: 50,
    });
    expect(subtree.transactions).toHaveLength(2);
  });

  it("filters account rows for the web Find Account search including ancestors", () => {
    const { document, assets, bank } = fixture();
    const rows = document.accounts().map((account) => ({
      guid: account.guid,
      name: account.name,
      parent_guid: account.parentGuid,
      code: account.code,
      description: account.description,
      notes: account.notes,
    }));
    const found = filterAccountRowsForFind(rows, "checking");
    expect(found.map((row) => row.guid)).toContain(bank.guid);
    expect(found.map((row) => row.guid)).toContain(assets.guid);
    expect(found.some((row) => row.name === "Savings")).toBe(false);
    expect(filterAccountRowsForFind(rows, "missing-term")).toEqual([]);
  });
});
