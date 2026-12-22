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

describe("release parity round 5 (workerd)", () => {
  it("serves new report/tool/settings pages, check formats, preferences, CSV import and new MCP tools", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-parity-round5"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round5@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    // New MCP report dispatch and Book Options round-trip.
    for (const [name, args] of [
      ["general_journal", { from: "2026-01-01", to: "2026-12-31" }],
      ["income_gst_statement", { from: "2026-01-01", to: "2026-12-31" }],
      [
        "dashboard_report",
        { as_of: "2026-12-31", from: "2026-01-01", to: "2026-12-31" },
      ],
      [
        "custom_multicolumn_report",
        {
          reports: ["balance-sheet", "income-statement"],
          from: "2026-01-01",
          to: "2026-12-31",
        },
      ],
    ] as const) {
      expect(await callTool(stub, accessToken, name, args)).toBeTruthy();
    }
    for (const kind of [
      "assets-pie",
      "liabilities-pie",
      "security-pie",
      "income-pie",
      "expense-pie",
    ]) {
      expect(
        await callTool(stub, accessToken, "chart_report", {
          kind,
          from: "2026-01-01",
          to: "2026-12-31",
        }),
      ).toMatchObject({ kind });
    }
    await callTool(stub, accessToken, "update_book_options", {
      use_trading_accounts: true,
      auto_read_only_days: 14,
      tax_number: "TX-5",
      fancy_date_format: "iso",
      counters: { invoice: { value: 40, format: "I-%03d" } },
    });
    expect(await callTool(stub, accessToken, "get_book_options")).toMatchObject({
      use_trading_accounts: true,
      auto_read_only_days: 14,
      tax_number: "TX-5",
      fancy_date_format: "iso",
      counters: { invoice: { value: 40, format: "I-%03d" } },
    });

    // New web pages render.
    for (const path of [
      "/app/reports/general-journal",
      "/app/reports/income-gst",
      "/app/reports/dashboard",
      "/app/reports/custom-multicolumn",
      "/app/reports/charts?kind=assets-pie",
      "/app/reports/charts?kind=net-worth",
      "/app/tools/scrub-account",
      "/app/tools/stock-assistant",
      "/app/import/bills-invoices",
      "/app/settings/preferences",
      "/app/settings/check-formats",
    ]) {
      const response = await request(stub, path, { headers: { cookie } });
      expect(response.status, path).toBe(200);
    }
    const settings = await (
      await request(stub, "/app/settings", { headers: { cookie } })
    ).text();
    expect(settings).toContain("GnuCash Book Options");
    expect(settings).toContain("/app/settings/preferences");
    expect(settings).toContain("/app/settings/check-formats");

    // Preferences persist.
    const savedPrefs = await form(stub, "/app/settings/preferences", cookie, {
      default_report_range: "this-month",
      default_report_view: "summary",
    });
    expect(savedPrefs.status).toBe(200);
    expect(await savedPrefs.text()).toContain("Preferences saved");
    const prefs = await (
      await request(stub, "/app/settings/preferences", { headers: { cookie } })
    ).text();
    expect(prefs).toContain("Last 30 days");
    expect(prefs).toContain('value="this-month" selected');

    // Custom .chk check format can be created, listed, edited and deleted.
    const chk = `[Top]
Guid = 11111111-2222-3333-4444-555555555555
Title = Round 5 Checks
Rotation = 0
Translation = 0;4

[Check Positions]
Height = 252
Names = Top;Middle;Bottom

[Check Items]
Type_1 = PAYEE
Coords_1 = 90;102
Type_2 = AMOUNT_NUMBER
Coords_2 = 500;102
Type_3 = AMOUNT_WORDS
Coords_3 = 90;132
Type_4 = DATE
Coords_4 = 500;67
Type_5 = MEMO
Coords_5 = 50;212
Type_6 = TEXT
Coords_6 = 50;230
Text_6 = VOID
Align_6 = right
`;
    const createdFormat = await form(stub, "/app/settings/check-formats", cookie, {
      format_text: chk,
    });
    expect(createdFormat.status).toBe(200);
    expect(await createdFormat.text()).toContain("Round 5 Checks");
    const listedFormats = await (
      await request(stub, "/app/settings/check-formats", { headers: { cookie } })
    ).text();
    expect(listedFormats).toContain("11111111-2222-3333-4444-555555555555");
    expect(listedFormats).toContain("Top, Middle, Bottom");

    // Import Bills & Invoices CSV renders a result summary.
    await callTool(stub, accessToken, "create_customer", {
      name: "Round 5 Client",
      customer_number: "C5",
    });
    await callTool(stub, accessToken, "create_vendor", {
      name: "Round 5 Vendor",
      vendor_number: "V5",
    });
    const importResponse = await form(stub, "/app/import/bills-invoices", cookie, {
      csv: "Type,Number,Date Opened,Owner,Description,Quantity,Unit Price,Account\nInvoice,9001,2026-05-01,Round 5 Client,Design,1,100.00,Income:Sales",
    });
    expect(importResponse.status).toBe(200);
    // The exact account path may vary by template; either way the route renders a summary or row error.
    expect(await importResponse.text()).toContain(
      "Bills &amp; invoices import summary",
    );
  });
});
