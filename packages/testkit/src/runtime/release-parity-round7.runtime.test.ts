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

describe("release parity round 7 (workerd)", () => {
  it("serves Customer Summary, Register Report and Receipt layout on web + MCP", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-parity-round7"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round7@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const bank = await callTool(stub, accessToken, "create_account", {
      name: "Round 7 Bank",
      type: "BANK",
    });
    const sales = await callTool(stub, accessToken, "create_account", {
      name: "Round 7 Sales",
      type: "INCOME",
    });
    const receivable = await callTool(stub, accessToken, "create_account", {
      name: "Round 7 Receivable",
      type: "RECEIVABLE",
    });
    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Round 7 Client",
    });
    const invoice = await callTool(stub, accessToken, "create_invoice", {
      customer_id: customer.customer_id,
      invoice_number: "R7-INV-1",
      date_opened: "2026-03-01",
    });
    await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: invoice.invoice_id,
      date: "2026-03-01",
      description: "Round 7 services",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: sales.account_id,
    });
    await callTool(stub, accessToken, "post_invoice", {
      invoice_id: invoice.invoice_id,
      receivable_account_id: receivable.account_id,
      posted_date: "2026-03-02",
    });
    await callTool(stub, accessToken, "pay_invoice", {
      invoice_id: invoice.invoice_id,
      account_id: bank.account_id,
      amount: "40.00",
      date: "2026-03-05",
    });

    const summary = await callTool(stub, accessToken, "customer_summary", {
      from: "2026-01-01",
      to: "2026-12-31",
    });
    expect(summary.rows).toContainEqual(
      expect.objectContaining({
        name: "Round 7 Client",
        currency: "USD",
        sales: "100.00",
        expense: "0.00",
        profit: "100.00",
        markup_percent: "100",
      }),
    );

    const register = await callTool(stub, accessToken, "register_report", {
      account_id: bank.account_id,
      from: "2026-01-01",
      to: "2026-12-31",
    });
    expect(register.account).toMatchObject({
      account_id: bank.account_id,
      name: "Round 7 Bank",
    });
    expect(register.rows).toHaveLength(1);
    expect(register.rows[0]).toMatchObject({
      description: expect.stringContaining("R7-INV-1"),
      amount: "40.00",
      balance: "40.00",
    });

    for (const [path, expected] of [
      ["/app/reports/customer-summary?from=2026-01-01&to=2026-12-31", "Round 7 Client"],
      [
        "/app/reports/customer-summary/print?from=2026-01-01&to=2026-12-31",
        "Customer Summary",
      ],
      [
        `/app/reports/register?account=${bank.account_id}&from=2026-01-01&to=2026-12-31`,
        "Register Report",
      ],
      [
        `/app/reports/register/print?account=${bank.account_id}&from=2026-01-01&to=2026-12-31`,
        "Round 7 Bank",
      ],
      ["/app/reports", "/app/reports/customer-summary"],
      ["/app/reports", "/app/reports/register"],
      [`/app/invoices/${invoice.invoice_id}/print?style=receipt`, "RECEIPT"],
      [`/app/invoices/${invoice.invoice_id}/print?style=receipt`, "Amount Due:"],
    ] as const) {
      const response = await request(stub, path, { headers: { cookie } });
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toContain(expected);
    }

    await callTool(stub, accessToken, "save_report", {
      name: "Round 7 Customer Summary",
      report_type: "customer-summary",
      params: "from=2026-01-01&to=2026-12-31",
    });
    await callTool(stub, accessToken, "save_report", {
      name: "Round 7 Register",
      report_type: "register",
      params: `account=${bank.account_id}&from=2026-01-01&to=2026-12-31`,
    });
    const saved = await callTool(stub, accessToken, "list_saved_reports");
    expect(saved.saved_reports.map((report: { name: string }) => report.name)).toEqual(
      expect.arrayContaining(["Round 7 Customer Summary", "Round 7 Register"]),
    );
  }, 20_000);
});
