// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  type BookStubLike,
  mintAccessToken,
  mintAccessTokenForExistingOwner,
  request,
  setUpVerifiedOwner,
} from "./mcp-oauth-helpers.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): BookStubLike;
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

interface ToolCallResult {
  readonly result: {
    readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
    readonly isError?: boolean;
  };
}

/** Calls one MCP tool over the real `/mcp` endpoint and returns its parsed JSON payload. */
async function callTool(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
  // biome-ignore lint/suspicious/noExplicitAny: each tool's result shape differs; callers narrow it.
): Promise<any> {
  const response = await request(stub, "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as ToolCallResult;
  expect(body.result.isError).toBeUndefined();
  return JSON.parse(body.result.content[0]?.text ?? "null");
}

async function callToolExpectingError(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const response = await request(stub, "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as ToolCallResult;
  expect(body.result.isError).toBe(true);
  return body.result.content[0]?.text ?? "";
}

describe("MCP read-only tools (workerd)", () => {
  it("returns an object result as structuredContent too, for legacy and 2026-07-28 clients", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-tools-structured"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);
    const modernVersion = "2026-07-28";
    const requests = [
      { headers: {}, meta: {} },
      {
        headers: {
          "mcp-protocol-version": modernVersion,
          "mcp-method": "tools/call",
          "mcp-name": "list_books",
        },
        meta: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": modernVersion,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
    ];
    const results: Array<Record<string, unknown>> = [];
    for (const { headers, meta } of requests) {
      const response = await request(stub, "/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_books", arguments: {}, ...meta },
        }),
      });
      const { result } = (await response.json()) as {
        result: Record<string, unknown> & { content: Array<{ text: string }> };
      };
      expect(result.structuredContent).toEqual(
        JSON.parse(result.content[0]?.text ?? "null"),
      );
      expect(result.structuredContent).toHaveProperty("books");
      results.push(result);
    }
    expect(results[0]).not.toHaveProperty("resultType");
    expect(results[1]).toHaveProperty("resultType", "complete");
  });

  it("covers list/find/search/balance/report tools end to end over a seeded book", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-tools-happy-path"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());

    const journal = await request(stub, "/app/journal", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        date: "2026-01-05",
        description: "January salary",
        "split-account-0": await accountGuid(stub, cookie, "Assets:Bank:Checking"),
        "split-amount-0": "2000.00",
        "split-account-1": await accountGuid(stub, cookie, "Income:Salary"),
        "split-amount-1": "-2000.00",
      }),
    });
    expect(journal.status).toBe(302);

    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const { accounts } = await callTool(stub, accessToken, "list_accounts", {
      type: "BANK",
    });
    expect(accounts.map((a: { path: string }) => a.path).sort()).toEqual([
      "Assets:Bank",
      "Assets:Bank:Checking",
      "Assets:Bank:Savings",
    ]);

    const checkingGuid = accounts.find(
      (a: { path: string }) => a.path === "Assets:Bank:Checking",
    ).guid;

    const found = await callTool(stub, accessToken, "find_account", {
      query: "checking",
    });
    expect(found.accounts).toHaveLength(1);
    expect(found.accounts[0].guid).toBe(checkingGuid);

    const emptyFind = await callTool(stub, accessToken, "find_account", {
      query: "nonexistent",
    });
    expect(emptyFind.accounts).toEqual([]);

    const search = await callTool(stub, accessToken, "search_transactions", {
      query: "salary",
    });
    expect(search.transactions).toHaveLength(1);
    expect(search.transactions[0].description).toBe("January salary");

    const emptySearch = await callTool(stub, accessToken, "search_transactions", {
      query: "nonexistent",
    });
    expect(emptySearch.transactions).toEqual([]);

    const balance = await callTool(stub, accessToken, "get_account_balance", {
      account_id: checkingGuid,
    });
    expect(balance).toEqual({
      account_id: checkingGuid,
      currency: "USD",
      balance: "2000.00",
    });

    const balanceError = await callToolExpectingError(
      stub,
      accessToken,
      "get_account_balance",
      {
        account_id: "f".repeat(32),
      },
    );
    expect(balanceError).toContain("unknown account_id");

    const trial = await callTool(stub, accessToken, "trial_balance", {});
    expect(trial.balanced).toBe(true);

    const sheet = await callTool(stub, accessToken, "balance_sheet", {});
    expect(sheet.balanced).toBe(true);
    expect(sheet.assets).toBe("2000.00");

    const pnl = await callTool(stub, accessToken, "income_statement", {});
    expect(pnl.revenue).toBe("2000.00");
  });

  it("reports empty results for a freshly seeded book with no statements, budgets, prices or schedules", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-tools-empty"));
    const accessToken = await mintAccessToken(
      stub,
      "owner-empty@example.test",
      Date.now(),
      "bob.localhost",
    );

    expect(
      (await callTool(stub, accessToken, "list_statements", {})).statements,
    ).toEqual([]);
    expect((await callTool(stub, accessToken, "list_budgets", {})).budgets).toEqual([]);
    expect((await callTool(stub, accessToken, "list_prices", {})).prices).toEqual([]);
    expect(
      (await callTool(stub, accessToken, "list_scheduled_transactions", {}))
        .scheduled_transactions,
    ).toEqual([]);

    const statementError = await callToolExpectingError(
      stub,
      accessToken,
      "get_statement",
      {
        statement_id: "f".repeat(32),
      },
    );
    expect(statementError).toContain("unknown statement_id");

    const budgetError = await callToolExpectingError(stub, accessToken, "get_budget", {
      budget_id: "f".repeat(32),
    });
    expect(budgetError).toContain("unknown budget_id");
  });

  it("creates and reads a budget, a price and a scheduled transaction through the real /app routes", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-tools-budget-price-sx"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "owner@example.test",
      Date.now(),
      "carol.localhost",
    );
    const rentGuid = await accountGuid(
      stub,
      cookie,
      "Expenses:Rent",
      "carol.localhost",
    );
    const checkingGuid = await accountGuid(
      stub,
      cookie,
      "Assets:Bank:Checking",
      "carol.localhost",
    );

    const budgetCreated = await request(
      stub,
      "/app/budgets",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "2026 household",
          description: "",
          start: "2026-01-01",
          period_type: "month",
          multiplier: "1",
          weekend_adjust: "none",
          period_count: "2",
        }),
      },
      "carol.localhost",
    );
    expect(budgetCreated.status).toBe(302);
    const budgetsPage = await request(
      stub,
      "/app/budgets",
      { headers: { cookie } },
      "carol.localhost",
    );
    const budgetGuid = /\/app\/budgets\/([0-9a-f]{32})">Open<\/a>/.exec(
      await budgetsPage.text(),
    )?.[1];
    if (!budgetGuid) throw new Error("missing budget guid in /app/budgets");

    const amountsSet = await request(
      stub,
      `/app/budgets/${budgetGuid}`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ [`amount-${rentGuid}-1`]: "25.00" }),
      },
      "carol.localhost",
    );
    expect(amountsSet.status).toBe(302);

    // An invalid cell later in the grid must reject the whole update without
    // leaving earlier cells mutated in the live cached document.
    const invalidAmounts = await request(
      stub,
      `/app/budgets/${budgetGuid}`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          [`amount-${rentGuid}-0`]: "777.77",
          [`amount-${rentGuid}-1`]: "not-a-number",
        }),
      },
      "carol.localhost",
    );
    expect(invalidAmounts.status).toBe(200);
    expect(await invalidAmounts.text()).toContain("valid amount");
    const gridAfterInvalid = await (
      await request(
        stub,
        `/app/budgets/${budgetGuid}`,
        { headers: { cookie } },
        "carol.localhost",
      )
    ).text();
    expect(gridAfterInvalid).not.toContain("777.77");
    expect(gridAfterInvalid).toContain("25.00");

    const priceCreated = await request(
      stub,
      "/app/prices",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          commodity_space: "CURRENCY",
          commodity_id: "EUR",
          currency_space: "CURRENCY",
          currency_id: "USD",
          date: "2026-01-01",
          type: "last",
          value: "1.08",
        }),
      },
      "carol.localhost",
    );
    expect(priceCreated.status).toBe(302);

    const scheduledCreated = await request(
      stub,
      "/app/scheduled",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "Rent",
          description: "Monthly rent",
          start: "2026-03-01",
          period_type: "month",
          multiplier: "1",
          weekend_adjust: "none",
          end_type: "",
          "split-account-0": rentGuid,
          "split-amount-0": "20.00",
          "split-formula-0": "10+10",
          "split-memo-0": "Rent memo",
          "split-action-0": "Rent",
          "split-account-1": checkingGuid,
          "split-amount-1": "-20.00",
          "split-formula-1": "10+10",
          "split-memo-1": "Bank memo",
          "split-action-1": "Withdraw",
        }),
      },
      "carol.localhost",
    );
    expect(scheduledCreated.status).toBe(302);

    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const { budgets } = await callTool(stub, accessToken, "list_budgets", {});
    expect(budgets).toHaveLength(1);
    expect(budgets[0].name).toBe("2026 household");

    const budget = await callTool(stub, accessToken, "get_budget", {
      budget_id: budgets[0].budget_id,
      account_id: rentGuid,
    });
    expect(budget.accounts).toEqual([
      {
        account_id: rentGuid,
        account_path: "Expenses:Rent",
        amounts: [
          { period_index: 0, budgeted: null, actual: "0.00", note: null },
          { period_index: 1, budgeted: "25.00", actual: "0.00", note: null },
        ],
      },
    ]);

    const { prices } = await callTool(stub, accessToken, "list_prices", {});
    expect(prices).toEqual([
      {
        price_id: prices[0].price_id,
        commodity: "CURRENCY:EUR",
        currency: "CURRENCY:USD",
        // 10:59:00, not literal midnight: see packages/gnucash/src/gnc-date.ts.
        time: "2026-01-01 10:59:00 +0000",
        source: "user:price-editor",
        type: "last",
        value: "1.08",
      },
    ]);

    const { scheduled_transactions } = await callTool(
      stub,
      accessToken,
      "list_scheduled_transactions",
      {},
    );
    expect(scheduled_transactions).toHaveLength(1);
    expect(scheduled_transactions[0]).toMatchObject({
      name: "Rent",
      enabled: true,
      template_splits: [
        {
          account_id: rentGuid,
          account_path: "Expenses:Rent",
          amount: "20.00",
          formula: "10+10",
          memo: "Rent memo",
          action: "Rent",
        },
        {
          account_id: checkingGuid,
          account_path: "Assets:Bank:Checking",
          amount: "-20.00",
          formula: "10+10",
          memo: "Bank memo",
          action: "Withdraw",
        },
      ],
    });

    const scheduleId = scheduled_transactions[0].scheduled_transaction_id as string;
    const editPage = await request(
      stub,
      `/app/scheduled/${scheduleId}/edit`,
      { headers: { cookie } },
      "carol.localhost",
    );
    const editHtml = await editPage.text();
    expect(editHtml).toContain('name="currency"');
    expect(editHtml).toContain('name="period_type"');
    expect(editHtml).toContain('name="multiplier"');
    expect(editHtml).toContain('name="weekend_adjust"');
    expect(editHtml).toContain('name="end_type"');
    expect(editHtml).toContain('name="split-account-0"');
    expect(editHtml).toContain('name="split-formula-0"');
    expect(editHtml).toContain('name="split-memo-0"');
    expect(editHtml).toContain('name="split-action-0"');
    expect(editHtml).toContain("20.00");
    expect(editHtml).not.toContain("can't be changed here");

    const updateBody = new URLSearchParams({
      name: "Rent updated",
      description: "Updated rent schedule",
      currency: "EUR",
      start: "2026-04-15",
      period_type: "week",
      multiplier: "2",
      weekend_adjust: "forward",
      end_type: "occurrences",
      end_occurrences: "5",
      end_date: "",
      enabled: "y",
      advance_create_days: "3",
      advance_remind_days: "4",
      "split-account-0": rentGuid,
      "split-amount-0": "35.00",
      "split-formula-0": "20+15",
      "split-memo-0": "Updated rent",
      "split-action-0": "Rent",
      "split-account-1": checkingGuid,
      "split-amount-1": "-35.00",
      "split-formula-1": "20+15",
      "split-memo-1": "Updated bank",
      "split-action-1": "Withdraw",
    });
    const updatedSchedule = await request(
      stub,
      `/app/scheduled/${scheduleId}/edit`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: updateBody,
      },
      "carol.localhost",
    );
    expect(updatedSchedule.status).toBe(302);
    const { scheduled_transactions: updatedSchedules } = await callTool(
      stub,
      accessToken,
      "list_scheduled_transactions",
      {},
    );
    expect(updatedSchedules[0]).toMatchObject({
      name: "Rent updated",
      description: "Updated rent schedule",
      currency: "EUR",
      enabled: true,
      auto_create: false,
      start: "2026-04-15",
      last_occurred: null,
      recurrence: {
        periodType: "week",
        multiplier: 2,
        start: "2026-04-15",
        weekendAdjust: "forward",
      },
      end: { occurrences: 5 },
      advance_create_days: 3,
      advance_remind_days: 4,
      template_splits: [
        {
          account_id: rentGuid,
          account_path: "Expenses:Rent",
          amount: "35.00",
          formula: "20+15",
          memo: "Updated rent",
          action: "Rent",
        },
        {
          account_id: checkingGuid,
          account_path: "Assets:Bank:Checking",
          amount: "-35.00",
          formula: "20+15",
          memo: "Updated bank",
          action: "Withdraw",
        },
      ],
    });

    const invalidBody = new URLSearchParams(updateBody);
    invalidBody.set("split-amount-1", "-10.00");
    invalidBody.set("split-formula-1", "10");
    const invalidUpdate = await request(
      stub,
      `/app/scheduled/${scheduleId}/edit`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: invalidBody,
      },
      "carol.localhost",
    );
    expect(invalidUpdate.status).toBe(200);
    expect(await invalidUpdate.text()).toContain("sum to zero");
    const { scheduled_transactions: afterInvalid } = await callTool(
      stub,
      accessToken,
      "list_scheduled_transactions",
      {},
    );
    expect(afterInvalid[0].template_splits).toEqual(
      updatedSchedules[0].template_splits,
    );
    expect(afterInvalid[0].recurrence).toEqual(updatedSchedules[0].recurrence);

    const clearedBody = new URLSearchParams(updateBody);
    clearedBody.set("end_type", "none");
    clearedBody.set("end_occurrences", "");
    const clearedUpdate = await request(
      stub,
      `/app/scheduled/${scheduleId}/edit`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: clearedBody,
      },
      "carol.localhost",
    );
    expect(clearedUpdate.status).toBe(302);
    const { scheduled_transactions: clearedSchedules } = await callTool(
      stub,
      accessToken,
      "list_scheduled_transactions",
      {},
    );
    expect(clearedSchedules[0].end).toBeNull();
  });
});

describe("MCP write tools (workerd)", () => {
  it("posts a transaction via create_transaction and reconciles one of its splits", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-write-tools-round-trip"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const checkingGuid = await accountGuid(stub, cookie, "Assets:Bank:Checking");
    const salaryGuid = await accountGuid(stub, cookie, "Income:Salary");
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const dryRun = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-04-01",
      description: "April salary",
      splits: [
        { account_id: checkingGuid, amount: "3000.00" },
        { account_id: salaryGuid, amount: "-3000.00" },
      ],
      dry_run: true,
    });
    expect(dryRun).toMatchObject({ dry_run: true, preview: { balanced: true } });
    const afterDryRun = await callTool(stub, accessToken, "search_transactions", {
      query: "April salary",
    });
    expect(afterDryRun.transactions).toEqual([]);

    const posted = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-04-01",
      description: "April salary",
      splits: [
        { account_id: checkingGuid, amount: "3000.00" },
        { account_id: salaryGuid, amount: "-3000.00" },
      ],
    });
    expect(posted.dry_run).toBe(false);
    const transactionId: string = posted.transaction_id;
    expect(transactionId).toMatch(/^[0-9a-f]{32}$/);

    const reconciled = await callTool(stub, accessToken, "reconcile_split", {
      transaction_id: transactionId,
      account_id: checkingGuid,
      state: "y",
      reconcile_date: "2026-04-02",
    });
    expect(reconciled).toEqual({
      dry_run: false,
      transaction_id: transactionId,
      account_id: checkingGuid,
      state: "y",
    });
  });

  it("creates a statement, imports a transaction under it, and completes reconciliation end to end", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-mcp-write-tools-statement-chain"),
    );
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const checkingGuid = await accountGuid(stub, cookie, "Assets:Bank:Checking");
    const rentGuid = await accountGuid(stub, cookie, "Expenses:Rent");
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    // Checking starts at 0.00 (a fresh seeded book, no postings yet), so an
    // ending balance of -50.00 is exactly what it will be once the 50.00
    // rent payment below posts -- the statement already matches the live
    // balance it describes, so reconciliation can succeed on the first try.
    const statement = await callTool(stub, accessToken, "create_statement", {
      account_id: checkingGuid,
      period_start: "2026-05-01",
      period_end: "2026-05-31",
      beginning_balance: "0.00",
      ending_balance: "-50.00",
    });
    expect(statement).toMatchObject({
      dry_run: false,
      account_id: checkingGuid,
      beginning_balance: "0.00",
      ending_balance: "-50.00",
      reconciled_at: null,
    });
    const statementId: string = statement.statement_id;

    const imported = await callTool(stub, accessToken, "import_transaction", {
      statement_id: statementId,
      date: "2026-05-15",
      description: "May rent",
      splits: [
        { account_id: rentGuid, amount: "50.00" },
        { account_id: checkingGuid, amount: "-50.00" },
      ],
    });
    expect(imported).toEqual({
      dry_run: false,
      transaction_id: imported.transaction_id,
      statement_id: statementId,
    });

    const reconciliation = await callTool(
      stub,
      accessToken,
      "complete_statement_reconciliation",
      { statement_id: statementId },
    );
    expect(reconciliation).toEqual({
      dry_run: false,
      reconciled: true,
      statement_id: statementId,
      transactions_reconciled: 1,
      splits_reconciled: 1,
    });

    const afterReconciliation = await callTool(stub, accessToken, "get_statement", {
      statement_id: statementId,
    });
    expect(afterReconciliation.reconciled_at).not.toBeNull();

    const search = await callTool(stub, accessToken, "search_transactions", {
      query: "May rent",
    });
    const reconciledSplits = search.transactions[0].splits as Array<{
      accountGuid: string;
      reconcileState: string;
    }>;
    expect(
      reconciledSplits.find((split) => split.accountGuid === checkingGuid)
        ?.reconcileState,
    ).toBe("y");
    expect(
      reconciledSplits.find((split) => split.accountGuid === rentGuid)?.reconcileState,
    ).toBe("n");
  });

  it("updates/enables/disables/deletes schedules and voids/unvoids/reverses transactions with dry_run support over MCP", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-write-tools-advanced"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const checkingGuid = await accountGuid(stub, cookie, "Assets:Bank:Checking");
    const rentGuid = await accountGuid(stub, cookie, "Expenses:Rent");
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const created = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-06-01",
      description: "June rent original",
      splits: [
        { account_id: rentGuid, amount: "100.00" },
        { account_id: checkingGuid, amount: "-100.00" },
      ],
    });
    const txId: string = created.transaction_id;

    // reverse_transaction dry_run reports the reversal without posting it.
    const reverseDry = await callTool(stub, accessToken, "reverse_transaction", {
      transaction_id: txId,
      dry_run: true,
    });
    expect(reverseDry).toMatchObject({
      dry_run: true,
      reverses_transaction_id: txId,
      date: "2026-06-01",
      description: "June rent original",
    });
    expect(
      (
        await callTool(stub, accessToken, "search_transactions", {
          query: "June rent original",
        })
      ).transactions,
    ).toHaveLength(1);

    const reversed = await callTool(stub, accessToken, "reverse_transaction", {
      transaction_id: txId,
      date: "2026-06-15",
      description: "Reversal entry",
    });
    expect(reversed).toMatchObject({
      dry_run: false,
      reverses_transaction_id: txId,
      date: "2026-06-15",
      description: "Reversal entry",
    });
    expect(reversed.transaction_id).not.toBe(txId);
    const reversalSearch = await callTool(stub, accessToken, "search_transactions", {
      query: "Reversal entry",
    });
    expect(reversalSearch.transactions).toHaveLength(1);
    expect(
      reversalSearch.transactions[0].splits.map(
        (split: { accountPath: string; amount: string }) => [
          split.accountPath,
          split.amount,
        ],
      ),
    ).toEqual([
      ["Expenses:Rent", "-100.00"],
      ["Assets:Bank:Checking", "100.00"],
    ]);
    // Original + reversal net to zero.
    expect(
      (
        await callTool(stub, accessToken, "get_account_balance", {
          account_id: checkingGuid,
        })
      ).balance,
    ).toBe("0.00");

    // void_transaction: dry_run leaves the original active, real void zeroes it.
    const voidDry = await callTool(stub, accessToken, "void_transaction", {
      transaction_id: txId,
      reason: "Entered in error",
      dry_run: true,
    });
    expect(voidDry).toMatchObject({ dry_run: true, voided: true });
    let originalSearch = await callTool(stub, accessToken, "search_transactions", {
      query: "June rent original",
    });
    expect(originalSearch.transactions[0].voided).toBe(false);

    const voided = await callTool(stub, accessToken, "void_transaction", {
      transaction_id: txId,
      reason: "Entered in error",
    });
    expect(voided).toMatchObject({ dry_run: false, voided: true });
    originalSearch = await callTool(stub, accessToken, "search_transactions", {
      query: "June rent original",
    });
    expect(originalSearch.transactions[0].voided).toBe(true);
    expect(
      (
        await callTool(stub, accessToken, "get_account_balance", {
          account_id: checkingGuid,
        })
      ).balance,
    ).toBe("100.00");

    // unvoid_transaction: dry_run leaves it voided, real unvoid restores it.
    const unvoidDry = await callTool(stub, accessToken, "unvoid_transaction", {
      transaction_id: txId,
      dry_run: true,
    });
    expect(unvoidDry).toMatchObject({ dry_run: true, voided: false });
    originalSearch = await callTool(stub, accessToken, "search_transactions", {
      query: "June rent original",
    });
    expect(originalSearch.transactions[0].voided).toBe(true);

    const unvoided = await callTool(stub, accessToken, "unvoid_transaction", {
      transaction_id: txId,
    });
    expect(unvoided).toMatchObject({ dry_run: false, voided: false });
    originalSearch = await callTool(stub, accessToken, "search_transactions", {
      query: "June rent original",
    });
    expect(originalSearch.transactions[0].voided).toBe(false);
    expect(
      (
        await callTool(stub, accessToken, "get_account_balance", {
          account_id: checkingGuid,
        })
      ).balance,
    ).toBe("0.00");

    // Scheduled transaction update/enable/disable/delete, each with dry_run.
    const scheduled = await callTool(
      stub,
      accessToken,
      "create_scheduled_transaction",
      {
        name: "Rent schedule",
        description: "Monthly rent schedule",
        start: "2026-07-01",
        period_type: "month",
        splits: [
          { account_id: rentGuid, amount: "50.00" },
          { account_id: checkingGuid, amount: "-50.00" },
        ],
      },
    );
    const scheduleId: string = scheduled.scheduled_transaction_id;

    const updateDry = await callTool(
      stub,
      accessToken,
      "update_scheduled_transaction",
      {
        scheduled_transaction_id: scheduleId,
        name: "Ghost schedule",
        advance_create_days: 2,
        dry_run: true,
      },
    );
    expect(updateDry).toMatchObject({
      dry_run: true,
      name: "Ghost schedule",
      advance_create_days: 2,
    });
    const restructureDry = await callTool(
      stub,
      accessToken,
      "update_scheduled_transaction",
      {
        scheduled_transaction_id: scheduleId,
        start: "2026-08-15",
        period_type: "week",
        multiplier: 2,
        weekend_adjust: "back",
        end_occurrences: 4,
        currency: "EUR",
        splits: [
          { account_id: rentGuid, amount: "60.00" },
          { account_id: checkingGuid, amount: "-60.00" },
        ],
        dry_run: true,
      },
    );
    expect(restructureDry).toMatchObject({
      dry_run: true,
      start: "2026-08-15",
      currency: "EUR",
      recurrence: {
        periodType: "week",
        multiplier: 2,
        start: "2026-08-15",
        weekendAdjust: "back",
      },
      end: { occurrences: 4 },
      template_splits: [
        { account_id: rentGuid, amount: "60.00" },
        { account_id: checkingGuid, amount: "-60.00" },
      ],
    });
    const listSchedules = async () =>
      (await callTool(stub, accessToken, "list_scheduled_transactions", {}))
        .scheduled_transactions as Array<{
        scheduled_transaction_id: string;
        name: string;
        enabled: boolean;
        description: string;
        currency: string;
        start: string;
        recurrence: {
          periodType: string;
          multiplier: number;
          start: string;
          weekendAdjust: string;
        };
        end: { occurrences?: number; date?: string } | null;
        template_splits: Array<{
          account_id: string;
          account_path: string;
          amount: string;
        }>;
      }>;
    let schedules = await listSchedules();
    expect(schedules[0]).toMatchObject({
      name: "Rent schedule",
      enabled: true,
      currency: "USD",
      start: "2026-07-01",
      end: null,
    });

    const updated = await callTool(stub, accessToken, "update_scheduled_transaction", {
      scheduled_transaction_id: scheduleId,
      name: "Rent schedule updated",
      description: "Updated rent schedule",
      currency: "EUR",
      start: "2026-08-15",
      period_type: "week",
      multiplier: 2,
      weekend_adjust: "back",
      end_occurrences: 4,
      auto_create: true,
      advance_create_days: 3,
      advance_remind_days: 4,
      splits: [
        { account_id: rentGuid, amount: "60.00" },
        { account_id: checkingGuid, amount: "-60.00" },
      ],
    });
    expect(updated).toMatchObject({
      dry_run: false,
      scheduled_transaction_id: scheduleId,
      name: "Rent schedule updated",
      description: "Updated rent schedule",
      currency: "EUR",
      enabled: true,
      auto_create: true,
      advance_create_days: 3,
      advance_remind_days: 4,
      start: "2026-08-15",
      recurrence: {
        periodType: "week",
        multiplier: 2,
        start: "2026-08-15",
        weekendAdjust: "back",
      },
      end: { occurrences: 4 },
      template_splits: [
        { account_id: rentGuid, account_path: "Expenses:Rent", amount: "60.00" },
        {
          account_id: checkingGuid,
          account_path: "Assets:Bank:Checking",
          amount: "-60.00",
        },
      ],
    });
    schedules = await listSchedules();
    expect(schedules[0]).toMatchObject({
      name: "Rent schedule updated",
      description: "Updated rent schedule",
      currency: "EUR",
      start: "2026-08-15",
      recurrence: {
        periodType: "week",
        multiplier: 2,
        start: "2026-08-15",
        weekendAdjust: "back",
      },
      end: { occurrences: 4 },
      template_splits: [
        { account_id: rentGuid, account_path: "Expenses:Rent", amount: "60.00" },
        {
          account_id: checkingGuid,
          account_path: "Assets:Bank:Checking",
          amount: "-60.00",
        },
      ],
    });

    const disableDry = await callTool(
      stub,
      accessToken,
      "disable_scheduled_transaction",
      { scheduled_transaction_id: scheduleId, dry_run: true },
    );
    expect(disableDry).toMatchObject({ dry_run: true, enabled: false });
    schedules = await listSchedules();
    expect(schedules[0]?.enabled).toBe(true);

    const disabled = await callTool(
      stub,
      accessToken,
      "disable_scheduled_transaction",
      { scheduled_transaction_id: scheduleId },
    );
    expect(disabled).toMatchObject({ dry_run: false, enabled: false });
    schedules = await listSchedules();
    expect(schedules[0]?.enabled).toBe(false);

    const enableDry = await callTool(
      stub,
      accessToken,
      "enable_scheduled_transaction",
      { scheduled_transaction_id: scheduleId, dry_run: true },
    );
    expect(enableDry).toMatchObject({ dry_run: true, enabled: true });
    schedules = await listSchedules();
    expect(schedules[0]?.enabled).toBe(false);

    const enabled = await callTool(stub, accessToken, "enable_scheduled_transaction", {
      scheduled_transaction_id: scheduleId,
    });
    expect(enabled).toMatchObject({ dry_run: false, enabled: true });
    schedules = await listSchedules();
    expect(schedules[0]?.enabled).toBe(true);

    const deleteDry = await callTool(
      stub,
      accessToken,
      "delete_scheduled_transaction",
      { scheduled_transaction_id: scheduleId, dry_run: true },
    );
    expect(deleteDry).toMatchObject({
      dry_run: true,
      scheduled_transaction_id: scheduleId,
      name: "Rent schedule updated",
      deleted: true,
    });
    schedules = await listSchedules();
    expect(schedules).toHaveLength(1);

    const deleted = await callTool(stub, accessToken, "delete_scheduled_transaction", {
      scheduled_transaction_id: scheduleId,
    });
    expect(deleted).toMatchObject({
      dry_run: false,
      scheduled_transaction_id: scheduleId,
      deleted: true,
    });
    schedules = await listSchedules();
    expect(schedules).toEqual([]);
  });

  it("exposes business objects, reports, CRUD updates and web reversal end to end over MCP", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-mcp-business-reports-parity"),
    );
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const checkingGuid = await accountGuid(stub, cookie, "Assets:Bank:Checking");
    const rentGuid = await accountGuid(stub, cookie, "Expenses:Rent");
    const salaryGuid = await accountGuid(stub, cookie, "Income:Salary");
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);
    const receivable = await callTool(stub, accessToken, "create_account", {
      name: "Test Receivable",
      type: "RECEIVABLE",
    });
    const payable = await callTool(stub, accessToken, "create_account", {
      name: "Test Payable",
      type: "PAYABLE",
    });

    const bank = await callTool(stub, accessToken, "account_summary", {});
    expect(
      bank.rows.some((row: { account_id: string }) => row.account_id === checkingGuid),
    ).toBe(true);

    const tempAccount = await callTool(stub, accessToken, "create_account", {
      name: "Temporary Account",
      type: "EXPENSE",
    });
    const updatedAccount = await callTool(stub, accessToken, "update_account", {
      account_id: tempAccount.account_id,
      name: "Temporary Account Updated",
      tax_us_code: "N293",
    });
    expect(updatedAccount).toMatchObject({
      account_id: tempAccount.account_id,
      path: "Temporary Account Updated",
    });
    const deletedAccount = await callTool(stub, accessToken, "delete_account", {
      account_id: tempAccount.account_id,
    });
    expect(deletedAccount).toMatchObject({ deleted: true });

    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Acme LLC",
      email: "billing@acme.test",
    });
    expect(customer).toMatchObject({ name: "Acme LLC", active: true });
    expect(
      await callTool(stub, accessToken, "update_customer", {
        customer_id: customer.customer_id,
        phone: "555-0100",
      }),
    ).toMatchObject({ phone: "555-0100" });
    expect(
      (await callTool(stub, accessToken, "list_customers", {})).customers,
    ).toHaveLength(1);
    expect(
      await callTool(stub, accessToken, "get_customer", {
        customer_id: customer.customer_id,
      }),
    ).toMatchObject({ customer_id: customer.customer_id });

    const invoice = await callTool(stub, accessToken, "create_invoice", {
      customer_id: customer.customer_id,
      invoice_number: "INV-1",
      date_opened: "2026-03-01",
    });
    const lineOne = await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: invoice.invoice_id,
      date: "2026-03-01",
      description: "Consulting",
      quantity: "2",
      unit_price: "50.00",
      income_account_id: salaryGuid,
    });
    const lineTwo = await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: invoice.invoice_id,
      date: "2026-03-01",
      description: "Extra",
      quantity: "1",
      unit_price: "5.00",
      income_account_id: salaryGuid,
    });
    await callTool(stub, accessToken, "delete_invoice_line", {
      invoice_id: invoice.invoice_id,
      line_id: lineTwo.line_id,
    });
    expect(lineOne).toMatchObject({ amount: "100.00" });
    const previewedInvoice = await callTool(stub, accessToken, "update_invoice", {
      invoice_id: invoice.invoice_id,
      notes: "Preview note",
      dry_run: true,
    });
    expect(previewedInvoice).toMatchObject({ notes: "Preview note" });
    expect(
      (
        await callTool(stub, accessToken, "get_invoice", {
          invoice_id: invoice.invoice_id,
        })
      ).notes,
    ).toBe("");
    const updatedInvoice = await callTool(stub, accessToken, "update_invoice", {
      invoice_id: invoice.invoice_id,
      billing_id: "PO-77",
      notes: "March billing",
    });
    expect(updatedInvoice).toMatchObject({
      billing_id: "PO-77",
      notes: "March billing",
    });
    const updatedLine = await callTool(stub, accessToken, "update_invoice_line", {
      invoice_id: invoice.invoice_id,
      line_id: lineOne.line_id,
      description: "Consulting updated",
      quantity: "2",
      unit_price: "50.00",
    });
    expect(updatedLine).toMatchObject({
      line_id: lineOne.line_id,
      description: "Consulting updated",
      amount: "100.00",
    });
    const postedInvoice = await callTool(stub, accessToken, "post_invoice", {
      invoice_id: invoice.invoice_id,
      receivable_account_id: receivable.account_id,
      posted_date: "2026-03-05",
    });
    expect(postedInvoice).toMatchObject({ total: "100.00" });
    expect(
      await callTool(stub, accessToken, "get_invoice", {
        invoice_id: invoice.invoice_id,
      }),
    ).toMatchObject({
      date_posted: "2026-03-05",
      posted_transaction_id: postedInvoice.transaction_id,
      lines: [{ line_id: lineOne.line_id, amount: "100.00" }],
    });
    expect(
      (await callTool(stub, accessToken, "list_invoices", {})).invoices,
    ).toHaveLength(1);

    const vendor = await callTool(stub, accessToken, "create_vendor", {
      name: "Landlord LLC",
    });
    expect(
      await callTool(stub, accessToken, "update_vendor", {
        vendor_id: vendor.vendor_id,
        vendor_number: "V-1",
      }),
    ).toMatchObject({ vendor_number: "V-1" });
    const bill = await callTool(stub, accessToken, "create_bill", {
      vendor_id: vendor.vendor_id,
      bill_number: "BILL-1",
      date_opened: "2026-03-02",
    });
    const billLine = await callTool(stub, accessToken, "add_bill_line", {
      bill_id: bill.bill_id,
      date: "2026-03-02",
      description: "March rent",
      quantity: "1",
      unit_price: "20.00",
      expense_account_id: rentGuid,
    });
    expect(
      await callTool(stub, accessToken, "update_bill", {
        bill_id: bill.bill_id,
        billing_id: "VPO-1",
        notes: "March bill",
      }),
    ).toMatchObject({ billing_id: "VPO-1", notes: "March bill" });
    expect(
      await callTool(stub, accessToken, "update_bill_line", {
        bill_id: bill.bill_id,
        line_id: billLine.line_id,
        description: "March rent updated",
        quantity: "1",
        unit_price: "20.00",
      }),
    ).toMatchObject({
      line_id: billLine.line_id,
      description: "March rent updated",
      amount: "20.00",
    });
    const postedBill = await callTool(stub, accessToken, "post_bill", {
      bill_id: bill.bill_id,
      payable_account_id: payable.account_id,
      posted_date: "2026-03-03",
    });
    expect(postedBill).toMatchObject({ total: "20.00" });
    expect(
      await callTool(stub, accessToken, "get_bill", { bill_id: bill.bill_id }),
    ).toMatchObject({
      posted_transaction_id: postedBill.transaction_id,
      lines: [{ amount: "20.00" }],
    });
    for (const printPath of [
      `/app/invoices/${invoice.invoice_id}/print`,
      `/app/bills/${bill.bill_id}/print`,
    ]) {
      const printed = await request(stub, printPath, { headers: { cookie } });
      expect(printed.status, printPath).toBe(200);
      expect(await printed.text()).toContain("Print");
    }

    const ledger = await callTool(stub, accessToken, "transaction_report", {
      from: "2026-03-01",
      to: "2026-03-31",
      account_id: receivable.account_id,
    });
    expect(
      ledger.rows.some(
        (row: { description: string; running_balance?: string }) =>
          row.description === "Invoice INV-1" && row.running_balance !== undefined,
      ),
    ).toBe(true);
    const cashFlow = await callTool(stub, accessToken, "cash_flow_statement", {
      from: "2026-03-01",
      to: "2026-03-31",
    });
    expect(cashFlow.ending_cash).toBeDefined();
    const tax = await callTool(stub, accessToken, "tax_schedule", { schedule: "C" });
    expect(tax.disclaimer).toMatch(/not tax advice/i);

    const ownerCustomer = await callTool(stub, accessToken, "owner_report", {
      kind: "customer",
      owner_id: customer.customer_id,
      as_of: "2026-03-31",
    });
    expect(ownerCustomer).toMatchObject({
      kind: "customer",
      owner: { name: "Acme LLC" },
      totals: { charged: "100.00", paid: "0.00", outstanding: "100.00" },
      aging: { totals: { outstanding: "100.00" } },
    });
    expect(ownerCustomer.events).toHaveLength(1);
    const ownerVendor = await callTool(stub, accessToken, "owner_report", {
      kind: "vendor",
      owner_id: vendor.vendor_id,
      as_of: "2026-03-31",
    });
    expect(ownerVendor.totals.outstanding).toBe("20.00");
    const equity = await callTool(stub, accessToken, "equity_statement", {
      from: "2026-03-01",
      to: "2026-03-31",
    });
    expect(equity.balanced).toBe(true);
    expect(equity.totals.ending).toBeDefined();
    for (const reportPath of [
      `/app/reports/owner?kind=customer&owner=${customer.customer_id}&as_of=2026-03-31`,
      "/app/reports/owner/print?kind=customer&owner=" +
        customer.customer_id +
        "&as_of=2026-03-31",
      "/app/reports/equity-statement",
      "/app/reports/equity-statement/print?from=2026-03-01&to=2026-03-31",
    ]) {
      const page = await request(stub, reportPath, { headers: { cookie } });
      expect(page.status, reportPath).toBe(200);
      const html = await page.text();
      if (reportPath.includes("/owner")) expect(html).toContain("Acme LLC");
      if (reportPath.includes("/equity-statement")) {
        expect(html).toContain("Equity Statement");
      }
    }

    const detail = await callTool(stub, accessToken, "get_transaction", {
      transaction_id: postedInvoice.transaction_id,
    });
    expect(detail.transaction).toMatchObject({
      guid: postedInvoice.transaction_id,
      description: "Invoice INV-1",
    });
    expect(detail.transaction.splits.length).toBeGreaterThanOrEqual(2);
    const editable = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-03-15",
      description: "Editable MCP transaction",
      splits: [
        { account_id: rentGuid, amount: "5.00" },
        { account_id: checkingGuid, amount: "-5.00" },
      ],
    });
    const preview = await callTool(stub, accessToken, "update_transaction", {
      transaction_id: editable.transaction_id,
      description: "Previewed edit",
      dry_run: true,
    });
    expect(preview.transaction_id).toBe(editable.transaction_id);
    expect(
      (
        await callTool(stub, accessToken, "get_transaction", {
          transaction_id: editable.transaction_id,
        })
      ).transaction.description,
    ).toBe("Editable MCP transaction");
    const updated = await callTool(stub, accessToken, "update_transaction", {
      transaction_id: editable.transaction_id,
      description: "Edited MCP transaction",
      date: "2026-03-16",
      splits: [
        { account_id: rentGuid, amount: "7.50" },
        { account_id: checkingGuid, amount: "-7.50" },
      ],
    });
    expect(updated.transaction_id).toBe(editable.transaction_id);
    expect(
      (
        await callTool(stub, accessToken, "get_transaction", {
          transaction_id: editable.transaction_id,
        })
      ).transaction,
    ).toMatchObject({ description: "Edited MCP transaction", date: "2026-03-16" });
    const deleted = await callTool(stub, accessToken, "delete_transaction", {
      transaction_id: editable.transaction_id,
    });
    expect(deleted).toMatchObject({
      transaction_id: editable.transaction_id,
      deleted: true,
    });

    expect(
      await callToolExpectingError(stub, accessToken, "update_invoice", {
        invoice_id: invoice.invoice_id,
        notes: "not allowed",
      }),
    ).toMatch(/posted invoice cannot be edited/i);
    expect(
      await callToolExpectingError(stub, accessToken, "update_bill_line", {
        bill_id: bill.bill_id,
        line_id: billLine.line_id,
        description: "not allowed",
      }),
    ).toMatch(/posted bill cannot be edited/i);

    // Web draft header + line editing round-trip.
    const webDraft = await request(stub, "/app/invoices", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        customer: customer.customer_id,
        invoice_number: "INV-WEB",
        date_opened: "2026-03-20",
      }),
    });
    expect(webDraft.status).toBe(302);
    const webDraftGuid = new URL(
      webDraft.headers.get("location") ?? "",
      "https://alice.localhost",
    ).pathname
      .split("/")
      .pop();
    if (!webDraftGuid) throw new Error("missing web draft id");
    const webEditPage = await request(stub, `/app/invoices/${webDraftGuid}/edit`, {
      headers: { cookie },
    });
    expect(webEditPage.status).toBe(200);
    expect(await webEditPage.text()).toContain("Edit invoice");
    const webHeaderSave = await request(stub, `/app/invoices/${webDraftGuid}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        customer: customer.customer_id,
        invoice_number: "INV-WEB-2",
        date_opened: "2026-03-21",
        billing_id: "WEB-PO",
        terms: "",
        notes: "Edited in browser",
      }),
    });
    expect(webHeaderSave.status).toBe(302);
    expect(
      await callTool(stub, accessToken, "get_invoice", { invoice_id: webDraftGuid }),
    ).toMatchObject({
      invoice_number: "INV-WEB-2",
      date_opened: "2026-03-21",
      billing_id: "WEB-PO",
      notes: "Edited in browser",
    });
    const webLineAdd = await request(stub, `/app/invoices/${webDraftGuid}/lines`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        description: "Browser line",
        line_date: "2026-03-21",
        quantity: "1",
        unit_price: "12.00",
        income_account: salaryGuid,
      }),
    });
    expect(webLineAdd.status).toBe(302);
    const webAddedInvoice = await callTool(stub, accessToken, "get_invoice", {
      invoice_id: webDraftGuid,
    });
    const webLineId = webAddedInvoice.lines[0]?.line_id;
    if (!webLineId) throw new Error("missing web draft line");
    const webLinePage = await request(
      stub,
      `/app/invoices/${webDraftGuid}/lines/${webLineId}/edit`,
      { headers: { cookie } },
    );
    expect(webLinePage.status).toBe(200);
    expect(await webLinePage.text()).toContain("Edit invoice line");
    const webLineSave = await request(
      stub,
      `/app/invoices/${webDraftGuid}/lines/${webLineId}`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          description: "Browser line edited",
          line_date: "2026-03-22",
          quantity: "2",
          unit_price: "6.00",
          income_account: salaryGuid,
        }),
      },
    );
    expect(webLineSave.status).toBe(302);
    expect(
      await callTool(stub, accessToken, "get_invoice", { invoice_id: webDraftGuid }),
    ).toMatchObject({
      total: "12.00",
      lines: [
        {
          line_id: webLineId,
          description: "Browser line edited",
          quantity: "2",
          unit_price: "6.00",
        },
      ],
    });
    const webBill = await request(stub, "/app/bills", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        vendor: vendor.vendor_id,
        bill_number: "BILL-WEB",
        date_opened: "2026-03-22",
      }),
    });
    expect(webBill.status).toBe(302);
    const webBillGuid = new URL(
      webBill.headers.get("location") ?? "",
      "https://alice.localhost",
    ).pathname
      .split("/")
      .pop();
    if (!webBillGuid) throw new Error("missing web bill id");
    const webBillSave = await request(stub, `/app/bills/${webBillGuid}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        vendor: vendor.vendor_id,
        bill_number: "BILL-WEB-2",
        date_opened: "2026-03-23",
        billing_id: "BILL-PO",
        terms: "",
        notes: "Bill edited in browser",
      }),
    });
    expect(webBillSave.status).toBe(302);
    expect(
      await callTool(stub, accessToken, "get_bill", { bill_id: webBillGuid }),
    ).toMatchObject({
      bill_number: "BILL-WEB-2",
      date_opened: "2026-03-23",
      billing_id: "BILL-PO",
      notes: "Bill edited in browser",
    });

    const reverseResponse = await request(
      stub,
      `/app/journal/${postedInvoice.transaction_id}/reverse`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ date: "2026-03-10", description: "Reverse INV-1" }),
      },
    );
    expect(reverseResponse.status).toBe(302);
    const reversed = await callTool(stub, accessToken, "search_transactions", {
      query: "Reverse INV-1",
    });
    expect(reversed.transactions).toHaveLength(1);
    const original = await callTool(stub, accessToken, "search_transactions", {
      query: "Invoice INV-1",
    });
    expect(original.transactions[0].reversedBy).toBe(reversed.transactions[0].guid);
  });

  it("reports budgets/reconciliation/future schedules, closes books and exposes the web parity pages", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-mcp-parity-close-budget-reconciliation"),
    );
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const checkingGuid = await accountGuid(stub, cookie, "Assets:Bank:Checking");
    const salaryGuid = await accountGuid(stub, cookie, "Income:Salary");
    const rentGuid = await accountGuid(stub, cookie, "Expenses:Rent");
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const incomeTx = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-01-05",
      description: "January salary",
      splits: [
        { account_id: checkingGuid, amount: "2000.00" },
        { account_id: salaryGuid, amount: "-2000.00" },
      ],
    });
    expect(incomeTx.dry_run).toBe(false);
    await callTool(stub, accessToken, "create_transaction", {
      date: "2026-02-10",
      description: "February rent",
      splits: [
        { account_id: rentGuid, amount: "500.00" },
        { account_id: checkingGuid, amount: "-500.00" },
      ],
    });

    const reconciliation = await callTool(stub, accessToken, "reconciliation_report", {
      account_id: checkingGuid,
      as_of: "2026-02-28",
    });
    expect(reconciliation.selected_account).toMatchObject({ account_id: checkingGuid });
    expect(reconciliation.ending_balance).toBe("1500.00");
    expect(reconciliation.rows).toHaveLength(2);

    const budget = await callTool(stub, accessToken, "create_budget", {
      name: "2026 plan",
      start: "2026-01-01",
      period_type: "month",
      period_count: 12,
    });
    await callTool(stub, accessToken, "set_budget_amount", {
      budget_id: budget.budget_id,
      account_id: salaryGuid,
      period_index: 0,
      amount: "-2000.00",
    });
    await callTool(stub, accessToken, "set_budget_amount", {
      budget_id: budget.budget_id,
      account_id: rentGuid,
      period_index: 1,
      amount: "500.00",
    });
    const budgetReport = await callTool(stub, accessToken, "budget_report", {
      budget_id: budget.budget_id,
    });
    expect(budgetReport.rows).toHaveLength(3);
    expect(budgetReport.total_budgeted).toBe("-1500.00");
    expect(budgetReport.total_actual).toBe("0.00");
    const updatedBudget = await callTool(stub, accessToken, "update_budget", {
      budget_id: budget.budget_id,
      period_type: "week",
      multiplier: 2,
      start: "2026-01-01",
    });
    expect(updatedBudget.recurrence).toMatchObject({
      periodType: "week",
      multiplier: 2,
      start: "2026-01-01",
    });

    await callTool(stub, accessToken, "create_scheduled_transaction", {
      name: "Future rent schedule",
      description: "Monthly future rent",
      start: "2026-03-01",
      period_type: "month",
      splits: [
        { account_id: rentGuid, amount: "50.00" },
        { account_id: checkingGuid, amount: "-50.00" },
      ],
    });
    const future = await callTool(
      stub,
      accessToken,
      "future_scheduled_transactions_summary",
      { from: "2026-03-01", to: "2026-05-31" },
    );
    expect(future.occurrences.map((row: { date: string }) => row.date)).toEqual([
      "2026-03-01",
      "2026-04-01",
      "2026-05-01",
    ]);
    expect(
      future.totals_by_account.find(
        (row: { account_id: string }) => row.account_id === rentGuid,
      ).total,
    ).toBe("150.00");

    const equity = await callTool(stub, accessToken, "create_account", {
      name: "Retained Earnings",
      type: "EQUITY",
    });
    const closeDry = await callTool(stub, accessToken, "close_book", {
      date: "2026-12-31",
      income_equity_account_id: equity.account_id,
      expense_equity_account_id: equity.account_id,
      dry_run: true,
    });
    expect(closeDry).toMatchObject({ dry_run: true, accounts_closed: 2 });
    const beforeClose = await callTool(stub, accessToken, "search_transactions", {
      query: "Closing Entries",
    });
    expect(beforeClose.transactions).toEqual([]);

    const closed = await callTool(stub, accessToken, "close_book", {
      date: "2026-12-31",
      income_equity_account_id: equity.account_id,
      expense_equity_account_id: equity.account_id,
    });
    expect(closed.dry_run).toBe(false);
    expect(closed.closing_transactions).toHaveLength(2);
    const pnl = await callTool(stub, accessToken, "income_statement", {
      from: "2026-01-01",
      to: "2026-12-31",
    });
    expect(pnl).toMatchObject({
      revenue: "2000.00",
      expenses: "500.00",
      netIncome: "1500.00",
    });
    expect(pnl.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "Salary",
          type: "INCOME",
          section: "INCOME",
          amount: "2000.00",
        }),
        expect.objectContaining({
          name: "Rent",
          type: "EXPENSE",
          section: "EXPENSE",
          amount: "500.00",
        }),
      ]),
    );
    const ledgerDefault = await callTool(stub, accessToken, "transaction_report", {
      from: "2026-01-01",
      to: "2026-12-31",
    });
    expect(
      ledgerDefault.rows.some(
        (row: { description: string }) => row.description === "Closing Entries",
      ),
    ).toBe(false);
    const ledgerWithClosing = await callTool(stub, accessToken, "transaction_report", {
      from: "2026-01-01",
      to: "2026-12-31",
      include_closing: true,
    });
    expect(
      ledgerWithClosing.rows.some(
        (row: { description: string }) => row.description === "Closing Entries",
      ),
    ).toBe(true);

    for (const path of [
      "/app/reports/reconciliation",
      `/app/reports/reconciliation?account=${checkingGuid}&as_of=2026-02-28`,
      "/app/reports/future-scheduled?from=2026-03-01&to=2026-05-31",
      `/app/budgets/${budget.budget_id}/report`,
      `/app/budgets/${budget.budget_id}/report/print`,
      "/app/tools/close-book",
      "/app/prices/convert?amount=10&from_space=CURRENCY&from_id=USD&to_space=CURRENCY&to_id=USD&as_of=2026-01-01",
    ]) {
      const page = await request(stub, path, { headers: { cookie } });
      expect(page.status, path).toBe(200);
    }
    const noOpClose = await request(stub, "/app/tools/close-book", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        date: "2026-12-31",
        income_equity_account_id: equity.account_id,
        expense_equity_account_id: equity.account_id,
        description: "Closing Entries",
      }),
    });
    expect(noOpClose.status).toBe(200);
    expect(await noOpClose.text()).toContain("nothing was posted");
  });

  it("supports tax/discount invoicing, Proximo discounts, customer currency and tax-table guards on web and MCP", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-deep-parity"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const checkingGuid = await accountGuid(stub, cookie, "Assets:Bank:Checking");
    const salaryGuid = await accountGuid(stub, cookie, "Income:Salary");
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);
    const eurReceivable = await callTool(stub, accessToken, "create_account", {
      name: "EUR Receivable",
      type: "RECEIVABLE",
      currency: "EUR",
    });

    const taxAccount = await callTool(stub, accessToken, "create_account", {
      name: "Sales Tax Payable",
      type: "LIABILITY",
      code: "2200",
      description: "Sales tax collected",
      hidden: false,
    });

    // The web tax-table form validates account GUIDs instead of accepting raw text.
    const invalidTax = await request(stub, "/app/tax-tables", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "Bad table",
        entries: `${"f".repeat(32)},PERCENT,7`,
      }),
    });
    expect(invalidTax.status).toBe(200);
    expect(await invalidTax.text()).toContain("Unknown tax-table account");

    const validTax = await request(stub, "/app/tax-tables", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "Sales 7%",
        entries: `${taxAccount.account_id},PERCENT,7`,
      }),
    });
    expect(validTax.status).toBe(302);
    const { tax_tables } = await callTool(stub, accessToken, "list_tax_tables", {});
    const table = tax_tables.find(
      (entry: { name: string }) => entry.name === "Sales 7%",
    );
    if (!table) throw new Error("missing created tax table");
    expect(table.entries[0]).toMatchObject({
      account_id: taxAccount.account_id,
      type: "PERCENT",
    });

    // Proximo billing terms carry discount days and discount percent through the web form.
    const proximo = await request(stub, "/app/billing-terms", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "Proximo 2/10",
        description: "Proximo with discount",
        term_kind: "proximo",
        due_days: "",
        discount_days: "5",
        discount: "2",
        due_day: "15",
        cutoff_day: "25",
      }),
    });
    expect(proximo.status).toBe(302);
    const { billing_terms } = await callTool(
      stub,
      accessToken,
      "list_billing_terms",
      {},
    );
    const term = billing_terms.find(
      (entry: { name: string }) => entry.name === "Proximo 2/10",
    );
    expect(term).toMatchObject({
      due_days: null,
      discount_days: 5,
      discount: "2.0000",
      cutoff_day: 25,
      due_day: 15,
    });

    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Euro Client",
      currency: "EUR",
      tax_included: "NO",
      address_name: "Billing",
      address_line1: "1 Main St",
      address_line2: "Suite 2",
      email: "euro@example.test",
    });
    expect(customer).toMatchObject({
      currency: "EUR",
      address_name: "Billing",
      address_line2: "Suite 2",
    });
    expect(
      await callTool(stub, accessToken, "update_customer", {
        customer_id: customer.customer_id,
        currency: "GBP",
        address_name: "Billing 2",
      }),
    ).toMatchObject({ currency: "GBP", address_name: "Billing 2" });

    const invoice = await callTool(stub, accessToken, "create_invoice", {
      customer_id: customer.customer_id,
      invoice_number: "INV-TAX-1",
      date_opened: "2026-03-01",
      terms_id: term.billing_term_id,
      billing_id: "PO-TAX",
      currency: "EUR",
    });
    expect(invoice).toMatchObject({
      currency: "EUR",
      terms_id: term.billing_term_id,
      billing_id: "PO-TAX",
    });
    const line = await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: invoice.invoice_id,
      date: "2026-03-01",
      description: "Taxed consulting",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: salaryGuid,
      taxable: true,
      tax_table_id: table.tax_table_id,
      discount: "10",
      discount_type: "PERCENT",
      discount_how: "PRETAX",
    });
    expect(line).toMatchObject({
      discount_amount: "10.00",
      net_amount: "90.00",
      tax: "6.30",
    });
    const detail = await callTool(stub, accessToken, "get_invoice", {
      invoice_id: invoice.invoice_id,
    });
    expect(detail).toMatchObject({ total: "96.30", currency: "EUR" });
    const posted = await callTool(stub, accessToken, "post_invoice", {
      invoice_id: invoice.invoice_id,
      receivable_account_id: eurReceivable.account_id,
      posted_date: "2026-03-05",
    });
    expect(posted).toMatchObject({ total: "96.30", posted_date: "2026-03-05" });
    const postedTransaction = await callTool(stub, accessToken, "get_transaction", {
      transaction_id: posted.transaction_id,
    });
    expect(postedTransaction.transaction.currency).toBe("EUR");
    expect(postedTransaction.transaction.splits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountGuid: salaryGuid, amount: "-90.00" }),
        expect.objectContaining({
          accountGuid: taxAccount.account_id,
          amount: "-6.30",
        }),
        expect.objectContaining({
          accountGuid: eurReceivable.account_id,
          amount: "96.30",
        }),
      ]),
    );

    expect(
      await callToolExpectingError(stub, accessToken, "delete_tax_table", {
        tax_table_id: table.tax_table_id,
      }),
    ).toMatch(/cannot be deleted/);
    const blockedWebDelete = await request(
      stub,
      `/app/tax-tables/${table.tax_table_id}/delete`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({}),
      },
    );
    expect(blockedWebDelete.status).toBe(200);
    expect(await blockedWebDelete.text()).toContain("cannot be deleted");

    expect(
      await callToolExpectingError(stub, accessToken, "create_employee", {
        username: "badcard",
        ccard_account_id: checkingGuid,
      }),
    ).toMatch(/credit card or liability/);
  });

  it("rejects an unauthenticated create_account call the same way it rejects every read tool", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-write-tools-auth-gate"));

    const noAuth = await request(stub, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_account",
          arguments: { name: "Should never exist", type: "EXPENSE" },
        },
      }),
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toContain("Bearer");

    const badToken = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer not-a-real-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_account",
          arguments: { name: "Should never exist", type: "EXPENSE" },
        },
      }),
    });
    expect(badToken.status).toBe(401);
  });
});

/** Looks an account's guid up by its full path via the real `/app/accounts` page -- no direct DB access. */
async function accountGuid(
  stub: BookStubLike,
  cookie: string,
  path: string,
  host = "alice.localhost",
): Promise<string> {
  const page = await request(stub, "/app/accounts", { headers: { cookie } }, host);
  const html = await page.text();
  const leaf = path.split(":").pop() ?? path;
  const match = new RegExp(
    `data-account-guid="([0-9a-f]{32})" data-account-name="${leaf}"`,
  ).exec(html);
  if (!match?.[1]) throw new Error(`account not found in /app/accounts: ${path}`);
  return match[1];
}
