// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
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

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("release parity gaps (workerd)", () => {
  it("runs tax info, opening balance, book options/print layouts, investment reports and quote fetching end to end", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-parity-audit"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-parity@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checking = accountGuid(accountsHtml, "Checking");
    const sales = accountGuid(accountsHtml, "Salary");

    // Account tax info (GnuCash Income Tax Info fields) via web + MCP.
    const taxUpdate = await form(stub, `/app/accounts/${sales}`, cookie, {
      name: "Salary",
      type: "INCOME",
      tax_info: "1",
      tax_line: "N293",
      tax_related: "on",
      tax_us_payer_name_source: "parent",
      tax_us_copy_number: "4",
    });
    expect(taxUpdate.status).toBe(302);
    const accountList = await callTool(stub, accessToken, "list_accounts", {});
    expect(
      accountList.accounts.find((account: { guid: string }) => account.guid === sales),
    ).toMatchObject({
      taxRelated: true,
      taxUsCode: "N293",
      taxUsPayerNameSource: "parent",
      taxUsCopyNumber: "4",
    });
    const editHtml = await (
      await request(stub, `/app/accounts/${sales}/edit`, { headers: { cookie } })
    ).text();
    expect(editHtml).toContain('name="tax_us_payer_name_source"');
    expect(editHtml).toContain('value="parent"');
    expect(editHtml).toContain('value="4"');

    // Opening balance helper via web route.
    const opening = await form(
      stub,
      `/app/accounts/${checking}/opening-balance`,
      cookie,
      {
        date: "2025-01-01",
        amount: "1250.00",
        description: "Opening Balance",
      },
    );
    expect(opening.status).toBe(302);
    expect(
      await callTool(stub, accessToken, "get_account_balance", {
        account_id: checking,
      }),
    ).toMatchObject({ balance: "1250.00" });
    const afterOpening = await callTool(stub, accessToken, "list_accounts", {});
    expect(
      afterOpening.accounts.some(
        (account: { name: string; equityType: string | null }) =>
          account.name === "Opening Balances" &&
          account.equityType === "opening-balance",
      ),
    ).toBe(true);

    // Book Business options + invoice print layouts.
    const business = await form(stub, "/app/settings/business", cookie, {
      company_name: "Acme Release Co",
      company_address: "1 Main St\nHouston, TX",
      company_id: "TAX-42",
      company_phone: "555-0100",
      company_fax: "555-0101",
      company_website_url: "https://acme.example",
      company_email: "billing@acme.example",
      company_contact_person: "Sam Lee",
      invoice_style: "formal",
      invoice_footer: "Thank you for your business.",
    });
    expect(business.status).toBe(302);
    expect(await callTool(stub, accessToken, "get_book_options", {})).toMatchObject({
      company_name: "Acme Release Co",
      company_id: "TAX-42",
      invoice_style: "formal",
      invoice_footer: "Thank you for your business.",
    });
    const updatedOptions = await callTool(stub, accessToken, "update_book_options", {
      company_name: "Acme Release Co",
      invoice_style: "formal",
    });
    expect(updatedOptions).toMatchObject({
      companyName: "Acme Release Co",
      invoiceStyle: "formal",
    });

    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Print Client",
      email: "client@example.test",
    });
    const invoice = await callTool(stub, accessToken, "create_invoice", {
      customer_id: customer.customer_id,
      invoice_number: "REL-1",
      date_opened: "2026-01-05",
    });
    await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: invoice.invoice_id,
      date: "2026-01-05",
      description: "Consulting",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: sales,
    });
    const defaultPrint = await (
      await request(stub, `/app/invoices/${invoice.invoice_id}/print`, {
        headers: { cookie },
      })
    ).text();
    expect(defaultPrint).toContain("Acme Release Co");
    expect(defaultPrint).toContain("TAX-42");
    expect(defaultPrint).toContain("Thank you for your business.");
    expect(defaultPrint).toContain("Authorized signature");
    const taxPrint = await (
      await request(stub, `/app/invoices/${invoice.invoice_id}/print?style=tax`, {
        headers: { cookie },
      })
    ).text();
    expect(taxPrint).toContain("TAX INVOICE");
    const compactPrint = await (
      await request(stub, `/app/invoices/${invoice.invoice_id}/print?style=compact`, {
        headers: { cookie },
      })
    ).text();
    expect(compactPrint).toContain("Acme Release Co");
    expect(compactPrint).not.toContain("Authorized signature");
    expect(
      (
        await callTool(stub, accessToken, "get_invoice", {
          invoice_id: invoice.invoice_id,
        })
      ).invoice_id,
    ).toBe(invoice.invoice_id);

    // Investment reports over real posted stock transactions + stored price.
    await callTool(stub, accessToken, "create_security", {
      space: "NASDAQ",
      id: "ACME",
      name: "Acme Corp",
      fraction: 10000,
    });
    const brokerage = await callTool(stub, accessToken, "create_account", {
      name: "Brokerage",
      type: "STOCK",
      commodity_space: "NASDAQ",
      commodity_id: "ACME",
    });
    const buy = await callTool(stub, accessToken, "create_transaction", {
      date: "2025-01-10",
      description: "Buy ACME",
      splits: [
        {
          account_id: brokerage.account_id,
          amount: "1000.00",
          quantity: "10",
          action: "Buy",
        },
        { account_id: checking, amount: "-1000.00" },
      ],
    });
    await callTool(stub, accessToken, "create_transaction", {
      date: "2025-06-10",
      description: "Sell ACME",
      splits: [
        {
          account_id: brokerage.account_id,
          amount: "-600.00",
          quantity: "-4",
          action: "Sell",
        },
        { account_id: checking, amount: "600.00" },
      ],
    });
    await callTool(stub, accessToken, "create_price", {
      commodity_space: "NASDAQ",
      commodity_id: "ACME",
      currency_space: "CURRENCY",
      currency_id: "USD",
      time: "2025-08-31",
      type: "last",
      value: "150.00",
    });
    const advanced = await callTool(stub, accessToken, "advanced_portfolio", {
      as_of: "2025-08-31",
      currency: "USD",
      basis_method: "fifo",
    });
    expect(advanced.holdings[0]).toMatchObject({
      account_id: brokerage.account_id,
      symbol: "ACME",
      units: "6",
      basis: "600.00",
      realized_gain: "200.00",
      unrealized_gain: "300.00",
      total_gain: "500.00",
    });
    const ifrs = await callTool(stub, accessToken, "ifrs_cost_basis", {
      from: "2025-01-01",
      to: "2025-12-31",
      account_id: brokerage.account_id,
      currency: "USD",
    });
    expect(ifrs.rows.map((row: { type: string }) => row.type)).toEqual([
      "Open Long",
      "Sell",
    ]);
    expect(ifrs.rows[1]).toMatchObject({
      average_cost_basis_of_sale: "400.00",
      gain_post_commission: "200.00",
    });
    const scatter = await callTool(stub, accessToken, "price_scatter", {
      commodity_space: "NASDAQ",
      commodity_id: "ACME",
      currency: "USD",
      from: "2025-01-01",
      to: "2025-12-31",
      source: "pricedb",
    });
    expect(scatter.points).toHaveLength(1);
    const lots = await callTool(stub, accessToken, "investment_lots", {
      as_of: "2025-08-31",
      currency: "USD",
    });
    expect(Array.isArray(lots.rows)).toBe(true);

    const advancedPage = await request(
      stub,
      "/app/reports/advanced-portfolio?as_of=2025-08-31&currency=USD&basis_method=fifo",
      {
        headers: { cookie },
      },
    );
    expect(advancedPage.status).toBe(200);
    const advancedHtml = await advancedPage.text();
    expect(advancedHtml).toContain("Advanced Portfolio");
    expect(advancedHtml).toContain("Brokerage");
    expect(advancedHtml).toContain("500.00");
    expect(
      (
        await request(
          stub,
          `/app/reports/advanced-portfolio/print?as_of=2025-08-31&currency=USD`,
          {
            headers: { cookie },
          },
        )
      ).status,
    ).toBe(200);
    const lotsPage = await request(
      stub,
      "/app/reports/investment-lots?as_of=2025-08-31&currency=USD",
      {
        headers: { cookie },
      },
    );
    expect(lotsPage.status).toBe(200);
    expect(await lotsPage.text()).toContain("Investment Lots");
    const ifrsPage = await request(
      stub,
      `/app/reports/ifrs-cost-basis?from=2025-01-01&to=2025-12-31&currency=USD&account=${brokerage.account_id}`,
      { headers: { cookie } },
    );
    expect(ifrsPage.status).toBe(200);
    expect(await ifrsPage.text()).toContain("IFRS weighted-average cost basis report");
    const scatterPage = await request(
      stub,
      "/app/reports/price-scatter?commodity=NASDAQ:ACME&currency=USD&from=2025-01-01&to=2025-12-31&source=pricedb",
      { headers: { cookie } },
    );
    expect(scatterPage.status).toBe(200);
    const scatterHtml = await scatterPage.text();
    expect(scatterHtml).toContain("<svg");
    expect(scatterHtml).toContain("Price Scatter");
    const forecast = await callTool(stub, accessToken, "balance_forecast", {
      from: "2025-01-01",
      to: "2025-04-30",
      interval: "month",
      currency: "USD",
      account_id: checking,
    });
    expect(forecast.account_ids).toEqual([checking]);
    expect(forecast.points.length).toBeGreaterThan(1);
    expect(forecast).toHaveProperty("minimum_balance");
    const breakdown = await callTool(stub, accessToken, "transaction_breakdown", {
      account_id: checking,
      from: "2025-01-01",
      to: "2025-12-31",
    });
    expect(breakdown.account_id).toBe(checking);
    expect(breakdown.columns.length).toBeGreaterThan(0);
    expect(breakdown.rows.length).toBeGreaterThan(0);
    const forecastPage = await request(
      stub,
      `/app/reports/balance-forecast?from=2025-01-01&to=2025-04-30&interval=month&currency=USD&account=${checking}`,
      { headers: { cookie } },
    );
    expect(forecastPage.status).toBe(200);
    const forecastHtml = await forecastPage.text();
    expect(forecastHtml).toContain("Balance Forecast");
    expect(forecastHtml).toContain("<svg");
    const breakdownPage = await request(
      stub,
      `/app/reports/transaction-breakdown?account=${checking}&from=2025-01-01&to=2025-12-31`,
      { headers: { cookie } },
    );
    expect(breakdownPage.status).toBe(200);
    expect(await breakdownPage.text()).toContain("Transaction Breakdown");

    // Online quote fetching via web + MCP against a fake provider.
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toContain("query1.finance.yahoo.com/v8/finance/chart/");
      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: {
                  currency: "USD",
                  symbol: "AAPL",
                  regularMarketPrice: 182.64,
                  regularMarketTime: 1767225540,
                },
              },
            ],
            error: null,
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const quotePage = await form(stub, "/app/prices/fetch-quotes", cookie, {
      symbols: "AAPL",
      currency: "USD",
      commodity_space: "NASDAQ",
    });
    expect(quotePage.status).toBe(200);
    const quoteHtml = await quotePage.text();
    expect(quoteHtml).toContain("Fetched 1 quote: AAPL");
    expect(quoteHtml).toContain("yahoo");
    const prices = await callTool(stub, accessToken, "list_prices", {});
    expect(prices.prices).toContainEqual(
      expect.objectContaining({
        commodity: "NASDAQ:AAPL",
        source: "yahoo",
        value: "182.64",
      }),
    );
    const mcpDryRun = await callTool(stub, accessToken, "fetch_quotes", {
      symbols: ["AAPL"],
      dry_run: true,
    });
    expect(mcpDryRun).toMatchObject({
      dry_run: true,
      quotes: [expect.objectContaining({ symbol: "AAPL", price: "182.64" })],
    });
    const mcpSaved = await callTool(stub, accessToken, "fetch_quotes", {
      symbols: ["AAPL"],
    });
    expect(mcpSaved).toMatchObject({
      dry_run: false,
      quotes: [expect.objectContaining({ symbol: "AAPL", source: "yahoo" })],
    });
    expect(buy.transaction_id).toBeTruthy();
  });

  it("supports transaction check numbers, currency, linked locations, autocomplete, filters, account-tree CSV export and MCP search filters", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-transaction-parity"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "transaction-parity@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accountsHtml).toContain('href="/app/export/accounts.csv"');
    const checking = accountGuid(accountsHtml, "Checking");
    const salary = accountGuid(accountsHtml, "Salary");

    const created = await form(stub, "/app/journal", cookie, {
      date: "2026-04-01",
      description: "Parity coffee",
      num: "CHK-900",
      currency: "USD",
      doc_link: "https://example.test/receipt?id=1",
      notes: "Team coffee",
      "split-account-0": checking,
      "split-amount-0": "-25.00",
      "split-account-1": salary,
      "split-amount-1": "25.00",
    });
    expect(created.status).toBe(302);
    const search = await callTool(stub, accessToken, "search_transactions", {
      query: "Parity coffee",
    });
    expect(search.transactions).toHaveLength(1);
    const transactionId = search.transactions[0].guid as string;
    expect(search.transactions[0]).toMatchObject({
      num: "CHK-900",
      currency: "USD",
      docLink: "https://example.test/receipt?id=1",
      notes: "Team coffee",
    });

    const newHtml = await (
      await request(stub, "/app/journal/new", { headers: { cookie } })
    ).text();
    expect(newHtml).toContain('<datalist id="transaction-descriptions">');
    expect(newHtml).toContain('<option value="Parity coffee"></option>');
    expect(newHtml).toContain('name="num"');
    expect(newHtml).toContain('name="currency"');
    expect(newHtml).toContain('name="doc_link"');

    const detailHtml = await (
      await request(stub, `/app/journal/${transactionId}`, { headers: { cookie } })
    ).text();
    expect(detailHtml).toContain('href="https://example.test/receipt?id=1"');
    expect(detailHtml).toContain(`/app/journal?account=${checking}`);

    const editHtml = await (
      await request(stub, `/app/journal/${transactionId}/edit`, {
        headers: { cookie },
      })
    ).text();
    expect(editHtml).toContain('value="CHK-900"');
    expect(editHtml).toContain('value="USD"');
    expect(editHtml).toContain('value="https://example.test/receipt?id=1"');
    const split0 = /name="split-id-0" value="([0-9a-f]{32})"/.exec(editHtml)?.[1];
    const split1 = /name="split-id-1" value="([0-9a-f]{32})"/.exec(editHtml)?.[1];
    if (!split0 || !split1) throw new Error("missing split ids in edit form");

    const updated = await form(stub, `/app/journal/${transactionId}`, cookie, {
      date: "2026-04-01",
      description: "Parity coffee",
      num: "CHK-901",
      currency: "USD",
      doc_link: "https://example.test/receipt?id=2",
      notes: "Team coffee",
      "split-id-0": split0,
      "split-account-0": checking,
      "split-amount-0": "-25.00",
      "split-id-1": split1,
      "split-account-1": salary,
      "split-amount-1": "25.00",
    });
    expect(updated.status).toBe(302);
    expect(
      await callTool(stub, accessToken, "get_transaction", {
        transaction_id: transactionId,
      }),
    ).toMatchObject({
      transaction: {
        num: "CHK-901",
        docLink: "https://example.test/receipt?id=2",
      },
    });

    await callTool(stub, accessToken, "reconcile_split", {
      transaction_id: transactionId,
      account_id: checking,
      state: "c",
    });
    const filteredHtml = await (
      await request(stub, "/app/journal?min_amount=20&max_amount=30&reconcile=c", {
        headers: { cookie },
      })
    ).text();
    expect(filteredHtml).toContain("Parity coffee");
    expect(filteredHtml).toContain("reconcile state cleared");
    expect(filteredHtml).toContain("amount 20 to 30");
    const excludedHtml = await (
      await request(stub, "/app/journal?min_amount=100", {
        headers: { cookie },
      })
    ).text();
    expect(excludedHtml).not.toContain("Parity coffee");

    const mcpCreated = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-04-02",
      description: "MCP linked",
      doc_link: "https://example.test/mcp",
      splits: [
        { account_id: checking, amount: "-10.00" },
        { account_id: salary, amount: "10.00" },
      ],
    });
    expect(
      await callTool(stub, accessToken, "get_transaction", {
        transaction_id: mcpCreated.transaction_id,
      }),
    ).toMatchObject({
      transaction: { docLink: "https://example.test/mcp" },
    });
    const mcpFiltered = await callTool(stub, accessToken, "search_transactions", {
      min_amount: "20.00",
      max_amount: "30.00",
      reconcile_state: "c",
    });
    expect(
      mcpFiltered.transactions.map((tx: { description: string }) => tx.description),
    ).toEqual(["Parity coffee"]);

    const exportResp = await request(stub, "/app/export/accounts.csv", {
      headers: { cookie },
    });
    expect(exportResp.status).toBe(200);
    expect(exportResp.headers.get("content-type")).toContain("text/csv");
    const csv = await exportResp.text();
    expect(csv).toContain(
      "Type,Full Account Name,Account Name,Account Code,Description,Account Color,Notes,Symbol,Namespace,Hidden,Tax Info,Placeholder",
    );
    expect(csv).toContain("Checking");
  });
});
