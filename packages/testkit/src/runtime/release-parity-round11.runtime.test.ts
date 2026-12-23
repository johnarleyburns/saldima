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

async function callToolRaw(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string }> {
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
  return {
    isError: Boolean(body.result.isError),
    text: body.result.content[0]?.text ?? "",
  };
}

async function callTool(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
  // biome-ignore lint/suspicious/noExplicitAny: each tool's result shape differs; callers narrow it.
): Promise<any> {
  const raw = await callToolRaw(stub, accessToken, name, args);
  expect(raw.isError, raw.text).toBe(false);
  return JSON.parse(raw.text);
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

function redirectId(response: Response, prefix: string): string {
  const location = response.headers.get("location") ?? "";
  const escaped = prefix.replaceAll("/", "\\/");
  const match = new RegExp(`${escaped}/([0-9a-f]{32})$`).exec(location);
  if (!match?.[1]) throw new Error(`missing id in ${location}`);
  return match[1];
}

describe("release parity round 11 (workerd)", () => {
  it("saves GnuCash Income Tax Identity through Book Options web form and MCP", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-round11-tax"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "round11-tax@example.test",
      Date.now(),
    );
    const token = await mintAccessTokenForExistingOwner(stub, cookie);

    await callTool(stub, token, "update_book_options", {
      tax_name: "Northwind Partners",
      tax_type: "F1065",
    });
    expect(await callTool(stub, token, "get_book_options")).toMatchObject({
      tax_name: "Northwind Partners",
      tax_type: "F1065",
    });

    const settings = await request(stub, "/app/settings", { headers: { cookie } });
    expect(settings.status).toBe(200);
    const settingsHtml = await settings.text();
    expect(settingsHtml).toContain('name="tax_name"');
    expect(settingsHtml).toContain('value="Northwind Partners"');
    expect(settingsHtml).toContain('value="F1065" selected');

    // Save the Book Options form with a different entity type, preserving
    // unrelated defaults the form sends.
    const saved = await form(stub, "/app/settings/business", cookie, {
      book_options_form: "1",
      auto_read_only_days: "0",
      fancy_date_format: "us",
      fancy_date_months: "number",
      fancy_date_custom: "",
      tax_number: "TX-11",
      tax_name: "Harbor LLC",
      tax_type: "F1120S",
    });
    expect(saved.status).toBe(302);
    expect(await callTool(stub, token, "get_book_options")).toMatchObject({
      tax_number: "TX-11",
      tax_name: "Harbor LLC",
      tax_type: "F1120S",
    });
    const invalid = await callToolRaw(stub, token, "update_book_options", {
      tax_type: "F9999",
    });
    expect(invalid.isError).toBe(true);
  });

  it("shows the GnuCash Cash Flow Barchart on web and MCP with external Money In/Out", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-round11-cashflow"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "round11-cashflow@example.test",
      Date.now(),
    );
    const token = await mintAccessTokenForExistingOwner(stub, cookie);
    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checking = accountGuid(accounts, "Checking");
    const salary = accountGuid(accounts, "Salary");
    const rent = accountGuid(accounts, "Rent");
    await callTool(stub, token, "create_transaction", {
      date: "2026-01-05",
      description: "January salary",
      splits: [
        { account_id: checking, amount: "1000.00" },
        { account_id: salary, amount: "-1000.00" },
      ],
    });
    await callTool(stub, token, "create_transaction", {
      date: "2026-01-10",
      description: "January rent",
      splits: [
        { account_id: checking, amount: "-250.00" },
        { account_id: rent, amount: "250.00" },
      ],
    });
    const mcp = await callTool(stub, token, "chart_report", {
      kind: "cash-flow-barchart",
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(mcp).toMatchObject({
      kind: "cash-flow-barchart",
      total_in: "1000.00",
      total_out: "250.00",
      total_net: "750.00",
    });
    expect(mcp.points[0]).toMatchObject({
      period: "2026-01",
      money_in: "1000.00",
      money_out: "250.00",
      net: "750.00",
    });
    const page = await request(
      stub,
      "/app/reports/charts?kind=cash-flow-barchart&from=2026-01-01&to=2026-01-31",
      { headers: { cookie } },
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Cash Flow Barchart");
    expect(html).toContain("Money In");
    expect(html).toContain("Money Out");
    expect(html).toContain("Net Flow");
    expect(html).toContain("1000.00");
    expect(html).toContain("250.00");
    expect(html).toContain("750.00");
  });

  it("lets the user map unusual CSV columns and choose a date order before posting", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-round11-csv"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "round11-csv@example.test",
      Date.now(),
    );
    const token = await mintAccessTokenForExistingOwner(stub, cookie);
    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checking = accountGuid(accounts, "Checking");
    const rent = accountGuid(accounts, "Rent");

    const csv = `When;Narrative;Money left;Tag;Our ref
03/04/2024;March rent;-1200,00;Housing;A-1
`;
    const data = new FormData();
    data.set("target", checking);
    data.set("date_format", "dmy");
    data.set("manual_columns", "1");
    data.set("file", new File([csv], "unusual.csv", { type: "text/csv" }));
    const mapping = await request(stub, "/app/import/transactions", {
      method: "POST",
      headers: { cookie },
      body: data,
    });
    expect(mapping.status).toBe(200);
    const mappingHtml = await mapping.text();
    expect(mappingHtml).toContain("Map CSV columns");
    expect(mappingHtml).toContain("March rent");
    expect(mappingHtml).toContain("dmy");

    const uploaded = await form(stub, "/app/import/transactions", cookie, {
      target: checking,
      manual_map: "1",
      filename: "unusual.csv",
      csv_text: csv,
      date_format: "dmy",
      date_col: "0",
      description_col: "1",
      amount_col: "2",
      debit_col: "",
      credit_col: "",
      memo_col: "",
      category_col: "3",
      reference_col: "4",
    });
    expect(uploaded.status).toBe(302);
    const batchId = redirectId(uploaded, "/app/import/transactions");
    const mapPage = await request(stub, `/app/import/transactions/${batchId}`, {
      headers: { cookie },
    });
    expect(mapPage.status).toBe(200);
    const mapHtml = await mapPage.text();
    expect(mapHtml).toContain("March rent");
    const committed = await form(stub, `/app/import/transactions/${batchId}`, cookie, {
      default_account: rent,
      category_0: rent,
    });
    expect(committed.status).toBe(302);
    const found = await callTool(stub, token, "search_transactions", {
      query: "March rent",
    });
    expect(found.transactions).toHaveLength(1);
    const tx = await callTool(stub, token, "get_transaction", {
      transaction_id: found.transactions[0].guid,
    });
    expect(tx.transaction.date).toBe("2024-04-03");
  });

  it("imports investment QIF through the web mapping flow into a new STOCK account", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-round11-invest"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "round11-invest@example.test",
      Date.now(),
    );
    const token = await mintAccessTokenForExistingOwner(stub, cookie);
    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checking = accountGuid(accounts, "Checking");
    const rent = accountGuid(accounts, "Rent");

    const qif = `!Type:Invst
D01/15/2024
NBuy
YACME
I10.00
Q10
T100.00
O9.00
PBroker
MBuy shares
^
`;
    const data = new FormData();
    data.set("target", checking);
    data.set("file", new File([qif], "brokerage.qif", { type: "text/plain" }));
    const uploaded = await request(stub, "/app/import/transactions", {
      method: "POST",
      headers: { cookie },
      body: data,
    });
    expect(uploaded.status).toBe(302);
    const batchId = redirectId(uploaded, "/app/import/investments");
    const mapping = await request(stub, `/app/import/investments/${batchId}`, {
      headers: { cookie },
    });
    expect(mapping.status).toBe(200);
    const mappingHtml = await mapping.text();
    expect(mappingHtml).toContain("Map investment transactions");
    expect(mappingHtml).toContain("ACME");
    expect(mappingHtml).toContain("Create new STOCK account");
    expect(mappingHtml).toContain("Commission");

    const committed = await form(stub, `/app/import/investments/${batchId}`, cookie, {
      security_acme: "new",
      security_parent: "",
      default_account: rent,
      category_0: rent,
    });
    expect(committed.status).toBe(302);
    const journal = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(journal).toContain("Broker");
    const afterAccounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(afterAccounts).toContain("ACME");
    const found = await callTool(stub, token, "search_transactions", {
      query: "Broker",
    });
    expect(found.transactions).toHaveLength(1);
    const tx = await callTool(stub, token, "get_transaction", {
      transaction_id: found.transactions[0].guid,
    });
    const splits = tx.transaction.splits as Array<{
      accountGuid: string;
      amount: string;
      action: string;
    }>;
    // Commission is carved out of the 100.00 cash total, leaving 91.00 cost
    // basis for the 10 shares plus 9.00 expensed commission.
    expect(splits.find((split) => split.accountGuid === checking)?.amount).toBe(
      "-100.00",
    );
    expect(splits.find((split) => split.accountGuid === rent)?.amount).toBe("9.00");
    expect(splits.find((split) => split.action === "Buy")?.amount).toBe("91.00");
  });

  it("reconciles statement subaccounts through MCP include_subaccounts", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-round11-reconcile"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "round11-reconcile@example.test",
      Date.now(),
    );
    const token = await mintAccessTokenForExistingOwner(stub, cookie);
    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const bank = accountGuid(accounts, "Bank");
    const checking = accountGuid(accounts, "Checking");
    const savings = accountGuid(accounts, "Savings");
    const rent = accountGuid(accounts, "Rent");
    const state = await callTool(stub, token, "create_statement", {
      account_id: bank,
      period_start: "2026-01-01",
      period_end: "2026-02-10",
      beginning_balance: "0.00",
      ending_balance: "130.00",
    });
    const checkingTx = await callTool(stub, token, "create_transaction", {
      date: "2026-01-05",
      description: "Checking deposit",
      splits: [
        { account_id: checking, amount: "100.00" },
        { account_id: rent, amount: "-100.00" },
      ],
    });
    await callTool(stub, token, "create_transaction", {
      date: "2026-02-10",
      description: "Checking rent",
      splits: [
        { account_id: checking, amount: "-20.00" },
        { account_id: rent, amount: "20.00" },
      ],
    });
    const savingTx = await callTool(stub, token, "create_transaction", {
      date: "2026-02-10",
      description: "Savings deposit",
      splits: [
        { account_id: savings, amount: "50.00" },
        { account_id: rent, amount: "-50.00" },
      ],
    });
    expect(
      await callTool(stub, token, "complete_statement_reconciliation", {
        statement_id: state.statement_id,
      }),
    ).toMatchObject({ reconciled: false, live_balance: "0.00", difference: "-130.00" });
    expect(
      await callTool(stub, token, "complete_statement_reconciliation", {
        statement_id: state.statement_id,
        include_subaccounts: true,
      }),
    ).toMatchObject({
      reconciled: true,
      statement_id: state.statement_id,
      transactions_reconciled: 3,
      splits_reconciled: 3,
    });
    const fetchedSaving = await callTool(stub, token, "get_transaction", {
      transaction_id: savingTx.transaction_id,
    });
    expect(
      (
        fetchedSaving.transaction.splits as Array<{
          accountGuid: string;
          reconcileState: string;
        }>
      ).find((split) => split.accountGuid === savings)?.reconcileState,
    ).toBe("y");
    const fetchedChecking = await callTool(stub, token, "get_transaction", {
      transaction_id: checkingTx.transaction_id,
    });
    expect(
      (
        fetchedChecking.transaction.splits as Array<{
          accountGuid: string;
          reconcileState: string;
        }>
      ).find((split) => split.accountGuid === checking)?.reconcileState,
    ).toBe("y");
  });
});
