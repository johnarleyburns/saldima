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

function accountGuid(html: string, name: string): string {
  const match = new RegExp(
    `data-account-guid="([0-9a-f]{32})" data-account-name="${name}"`,
  ).exec(html);
  if (!match?.[1]) throw new Error(`missing account ${name}`);
  return match[1];
}

describe("release parity round 2 (workerd)", () => {
  it("exposes account maintenance, CSV imports, interest payment, due reminders and budget flow/chart on web and MCP", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-parity-round2"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round2@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const assets = accountGuid(accountsHtml, "Assets");
    const checking = accountGuid(accountsHtml, "Checking");
    const salary = accountGuid(accountsHtml, "Salary");

    // Renumber + Cascade forms on an account with subaccounts.
    const assetsEdit = await request(stub, `/app/accounts/${assets}/edit`, {
      headers: { cookie },
    });
    expect(assetsEdit.status).toBe(200);
    const assetsHtml = await assetsEdit.text();
    expect(assetsHtml).toContain("Renumber subaccounts");
    expect(assetsHtml).toContain("Cascade account values");
    const renumbered = await form(stub, `/app/accounts/${assets}/renumber`, cookie, {
      prefix: "10",
      interval: "5",
      digits: "2",
    });
    expect(renumbered.status).toBe(302);
    expect(
      await callTool(stub, accessToken, "list_accounts", { type: "BANK" }),
    ).toMatchObject({
      accounts: expect.arrayContaining([
        expect.objectContaining({ name: "Bank", code: "10-05" }),
      ]),
    });
    const updatedAssets = await form(stub, `/app/accounts/${assets}`, cookie, {
      name: "Assets",
      type: "ASSET",
      parent: "",
      code: "10",
      description: "",
      notes: "",
      color: "#123456",
      hidden: "on",
    });
    expect(updatedAssets.status).toBe(302);
    const cascaded = await form(stub, `/app/accounts/${assets}/cascade`, cookie, {
      cascade_hidden: "on",
      cascade_color: "on",
    });
    expect(cascaded.status).toBe(302);
    expect(await callTool(stub, accessToken, "list_accounts", {})).toMatchObject({
      accounts: expect.arrayContaining([
        expect.objectContaining({
          name: "Checking",
          hidden: true,
          color: "#123456",
        }),
      ]),
    });

    // Check & Repair web page and MCP dry-run/repair on a balanced book.
    const checkPage = await request(stub, "/app/tools/check-repair", {
      headers: { cookie },
    });
    expect(checkPage.status).toBe(200);
    expect(await checkPage.text()).toContain("No problems found");
    expect(
      await callTool(stub, accessToken, "check_and_repair", { dry_run: true }),
    ).toMatchObject({ balanced: true, dry_run: true, repaired: false });

    // CSV imports via web and MCP.
    const importAccounts = await form(stub, "/app/import/accounts", cookie, {
      csv: "Type,Full Account Name,Account Name,Code\nASSET,CSV Assets,CSV Assets,9000\nBANK,CSV Assets:CSV Checking,CSV Checking,9010\n",
    });
    expect(importAccounts.status).toBe(200);
    expect(await importAccounts.text()).toContain("Created 2 account(s)");
    const importedPrices = await form(stub, "/app/import/prices", cookie, {
      csv: "Date,Namespace,Symbol,Currency,Price\n2026-01-31,NASDAQ,ACME,USD,12.34\n",
    });
    expect(importedPrices.status).toBe(200);
    expect(await importedPrices.text()).toContain("Created 1 price(s)");
    expect(await callTool(stub, accessToken, "list_prices", {})).toMatchObject({
      prices: expect.arrayContaining([
        expect.objectContaining({ commodity: "NASDAQ:ACME", value: "12.34" }),
      ]),
    });
    expect(
      await callTool(stub, accessToken, "import_customers_vendors", {
        kind: "customer",
        csv: "Id,Name,Email\nC1,Web CSV Client,webcsv@example.test\n",
        dry_run: true,
      }),
    ).toMatchObject({
      created: [expect.objectContaining({ name: "Web CSV Client" })],
      dry_run: true,
    });

    // Interest payment during reconcile (web + MCP).
    const reconcilePage = await request(stub, `/app/accounts/${checking}/reconcile`, {
      headers: { cookie },
    });
    expect(reconcilePage.status).toBe(200);
    expect(await reconcilePage.text()).toContain("Enter interest payment");
    const interest = await form(
      stub,
      `/app/accounts/${checking}/reconcile/interest`,
      cookie,
      {
        other_account_id: salary,
        amount: "12.34",
        date: "2026-01-31",
        description: "Monthly interest",
      },
    );
    expect(interest.status).toBe(302);
    const found = await callTool(stub, accessToken, "search_transactions", {
      query: "Monthly interest",
    });
    expect(found.transactions).toHaveLength(1);

    // Auto interest transfer flag is honored on non-bank accounts too.
    const flaggedAsset = await callTool(stub, accessToken, "create_account", {
      name: "Interest-bearing asset",
      type: "ASSET",
      auto_interest_transfer: true,
    });
    const flaggedReconcile = await request(
      stub,
      `/app/accounts/${flaggedAsset.account_id}/reconcile`,
      { headers: { cookie } },
    );
    expect(flaggedReconcile.status).toBe(200);
    expect(await flaggedReconcile.text()).toContain("Enter interest payment");

    // Due reminders page and MCP.
    const duePage = await request(stub, "/app/due", { headers: { cookie } });
    expect(duePage.status).toBe(200);
    expect(await duePage.text()).toContain("Nothing due in this window.");
    expect(
      await callTool(stub, accessToken, "due_reminders", {
        as_of: "2026-01-31",
      }),
    ).toMatchObject({ due: [] });

    // Budget Flow and Budget Chart pages and MCP tools.
    const budget = await callTool(stub, accessToken, "create_budget", {
      name: "Round 2 budget",
      start: "2026-01-01",
      period_type: "month",
      period_count: 2,
    });
    expect(
      await callTool(stub, accessToken, "set_budget_amount", {
        budget_id: budget.budget_id,
        account_id: salary,
        period_index: 0,
        amount: "100.00",
      }),
    ).toMatchObject({ amount: "100.00" });
    const flowPage = await request(
      stub,
      `/app/budgets/${budget.budget_id}/flow?period=0`,
      { headers: { cookie } },
    );
    expect(flowPage.status).toBe(200);
    expect(await flowPage.text()).toContain("Budget Flow");
    const chartPage = await request(
      stub,
      `/app/budgets/${budget.budget_id}/chart?account=${salary}`,
      { headers: { cookie } },
    );
    expect(chartPage.status).toBe(200);
    expect(await chartPage.text()).toContain("Budget Chart");
    expect(
      await callTool(stub, accessToken, "budget_flow", {
        budget_id: budget.budget_id,
        period_index: 0,
      }),
    ).toMatchObject({
      rows: expect.arrayContaining([
        expect.objectContaining({ account_id: salary, budgeted: "100.00" }),
      ]),
    });
    expect(
      await callTool(stub, accessToken, "budget_chart", {
        budget_id: budget.budget_id,
        account_id: salary,
      }),
    ).toMatchObject({
      accounts: [expect.objectContaining({ account_id: salary })],
    });
  });
});
