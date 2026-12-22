// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  type BookStubLike,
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
  expect(body.result.isError, JSON.stringify(body)).toBeUndefined();
  return JSON.parse(body.result.content[0]?.text ?? "null");
}

function form(
  stub: BookStubLike,
  path: string,
  cookie: string,
  values: Record<string, string>,
): Promise<Response> {
  return request(stub, path, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values),
  });
}

describe("release parity round 6 (workerd)", () => {
  it("serves auto-clear, find account, subaccounts, export accounts and budget actions on web + MCP", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-parity-round6"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round6@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const accounts = await callTool(stub, accessToken, "list_accounts");
    const bank = accounts.accounts.find(
      (account: { account_type?: string; type?: string }) =>
        (account.account_type ?? account.type) === "BANK",
    );
    if (!bank) throw new Error("demo book has no bank account");

    // Web Find Account search renders only matching branches.
    const found = await request(stub, `/app/accounts?q=${encodeURIComponent("bank")}`, {
      headers: { cookie },
    });
    expect(found.status).toBe(200);
    const foundText = await found.text();
    expect(foundText).toContain("Find account");
    expect(foundText).toContain(bank.name);

    // Account export / auto-clear pages exist.
    for (const path of [
      `/app/accounts/${bank.guid}/auto-clear`,
      "/app/export/accounts.gnucash",
    ]) {
      const response = await request(stub, path, { headers: { cookie } });
      expect(response.status, path).toBe(200);
    }
    const accountsCsv = await request(stub, "/app/export/accounts.gnucash", {
      headers: { cookie },
    });
    expect(accountsCsv.headers.get("content-type")).toBe("application/gzip");

    // MCP budget actions: create, estimate from transactions, bulk set, copy.
    const budget = await callTool(stub, accessToken, "create_budget", {
      name: "Round 6 Plan",
      start: "2026-01-01",
      period_type: "month",
      period_count: 2,
    });
    const estimated = await callTool(stub, accessToken, "estimate_budget", {
      budget_id: budget.budget_id,
      account_ids: [bank.guid],
      start_date: "2020-01-01",
    });
    expect(estimated.updated).toHaveLength(1);
    const bulk = await callTool(stub, accessToken, "set_budget_amounts", {
      budget_id: budget.budget_id,
      account_ids: [bank.guid],
      mode: "set",
      value: "42.00",
    });
    expect(bulk.periods).toBe(2);
    const copied = await callTool(stub, accessToken, "copy_budget", {
      budget_id: budget.budget_id,
    });
    expect(copied.name).toBe("Copy of Round 6 Plan");

    // MCP auto-clear preview works on a fresh account with one uncleared deposit (dry_run leaves state unchanged).
    const bankNew = await callTool(stub, accessToken, "create_account", {
      name: "Round 6 Bank",
      type: "BANK",
    });
    const offset = await callTool(stub, accessToken, "create_account", {
      name: "Round 6 Offset",
      type: "INCOME",
    });
    await callTool(stub, accessToken, "create_transaction", {
      date: "2026-06-01",
      description: "Round 6 deposit",
      splits: [
        { account_id: bankNew.account_id, amount: "10.00" },
        { account_id: offset.account_id, amount: "-10.00" },
      ],
    });
    const autoCleared = await callTool(stub, accessToken, "auto_clear_account", {
      account_id: bankNew.account_id,
      ending_balance: "10.00",
      dry_run: true,
    });
    expect(autoCleared.count).toBe(1);
    expect(autoCleared.dry_run).toBe(true);
    const webAutoClear = await form(
      stub,
      `/app/accounts/${bankNew.account_id}/auto-clear`,
      cookie,
      { ending_balance: "10.00" },
    );
    expect(webAutoClear.status).toBe(200);
    expect(await webAutoClear.text()).toContain("Auto-clear complete");

    // Web budget estimate/all-periods forms post and redirect back to the grid.
    const webEstimate = await form(
      stub,
      `/app/budgets/${budget.budget_id}/estimate`,
      cookie,
      {
        account_id: bank.guid,
        start_date: "2020-01-01",
        round_digits: "2",
      },
    );
    expect(webEstimate.status).toBe(302);
    const webAllPeriods = await form(
      stub,
      `/app/budgets/${budget.budget_id}/all-periods`,
      cookie,
      { account_id: bank.guid, mode: "set", value: "42.00" },
    );
    expect(webAllPeriods.status).toBe(302);

    // Web budget pages render the new controls.
    const grid = await request(stub, `/app/budgets/${budget.budget_id}`, {
      headers: { cookie },
    });
    expect(grid.status).toBe(200);
    const gridText = await grid.text();
    expect(gridText).toContain("Estimate from past transactions");
    expect(gridText).toContain("All periods");
    const copiedResponse = await form(
      stub,
      `/app/budgets/${budget.budget_id}/copy`,
      cookie,
      {},
    );
    expect(copiedResponse.status).toBe(302);
    expect(copiedResponse.headers.get("location")).toContain("/app/budgets/");

    // Web journal include-subaccounts filter renders the checkbox.
    const journal = await request(
      stub,
      `/app/journal?account=${bank.guid}&subaccounts=1`,
      { headers: { cookie } },
    );
    expect(journal.status).toBe(200);
    expect(await journal.text()).toContain("Include subaccounts");

    // Desktop Tools -> Transaction Linked Documents view and MCP filter.
    await callTool(stub, accessToken, "create_transaction", {
      date: "2026-06-02",
      description: "Linked document entry",
      doc_link: "https://example.com/receipt.pdf",
      splits: [
        { account_id: bankNew.account_id, amount: "5.00" },
        { account_id: offset.account_id, amount: "-5.00" },
      ],
    });
    const linked = await callTool(stub, accessToken, "search_transactions", {
      has_doc_link: true,
      limit: 50,
    });
    expect(
      linked.transactions.map((tx: { description: string }) => tx.description),
    ).toContain("Linked document entry");
    const linkedPage = await request(stub, "/app/tools/linked-documents", {
      headers: { cookie },
    });
    expect(linkedPage.status).toBe(200);
    const linkedHtml = await linkedPage.text();
    expect(linkedHtml).toContain("Transaction Linked Documents");
    expect(linkedHtml).toContain("Linked document entry");
    expect(linkedHtml).toContain("https://example.com/receipt.pdf");
  });
});
