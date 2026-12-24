// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { sha256Base64Url } from "../../../../apps/web/src/auth.ts";
import {
  authorizeAndApprove,
  type BookStubLike,
  cookieFrom,
  registerClient,
  request,
  setSessionLastActiveAt,
  setUpVerifiedOwner,
} from "./mcp-oauth-helpers.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): BookStubLike;
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
    PROVISION_SECRET: string;
  }
}

interface McpToolCallResult {
  readonly result: {
    readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
    readonly isError?: boolean;
  };
}

/** Calls one MCP tool over the real `/mcp` endpoint and returns its parsed JSON payload. */
async function callMcpTool(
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
  const body = (await response.json()) as McpToolCallResult;
  expect(body.result.isError).toBeUndefined();
  return JSON.parse(body.result.content[0]?.text ?? "null");
}

describe("MCP OAuth 2.1 authorization server (workerd)", () => {
  it("completes DCR -> authorize (reusing login/TOTP) -> code exchange -> refresh -> MCP handshake", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-happy-path"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());

    const asMetadata = (await (
      await request(stub, "/.well-known/oauth-authorization-server")
    ).json()) as Record<string, unknown>;
    expect(asMetadata.issuer).toBe("https://alice.localhost");
    expect(asMetadata.authorization_endpoint).toBe(
      "https://alice.localhost/oauth/authorize",
    );
    expect(asMetadata.token_endpoint).toBe("https://alice.localhost/oauth/token");
    expect(asMetadata.registration_endpoint).toBe(
      "https://alice.localhost/oauth/register",
    );
    expect(asMetadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(asMetadata.token_endpoint_auth_methods_supported).toEqual(["none"]);

    const prMetadata = (await (
      await request(stub, "/.well-known/oauth-protected-resource")
    ).json()) as Record<string, unknown>;
    expect(prMetadata.resource).toBe("https://alice.localhost/mcp");
    expect(prMetadata.authorization_servers).toEqual(["https://alice.localhost"]);

    const clientId = await registerClient(stub, "https://mcp-client.example/callback");

    const verifier = "unit-test-pkce-verifier-0123456789abcdefghijklmnop";
    const challenge = await sha256Base64Url(verifier);

    // No session yet: GET /oauth/authorize must redirect to login, carrying
    // the whole original request along as `continue` -- never discarding it.
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://mcp-client.example/callback",
      scope: "mcp",
      state: "state-abc",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const unauthed = await request(stub, `/oauth/authorize?${query}`);
    expect(unauthed.status).toBe(302);
    expect(unauthed.headers.get("location")).toBe(
      `/app/login?continue=${encodeURIComponent(`/oauth/authorize?${query}`)}`,
    );

    const code = await authorizeAndApprove(
      stub,
      cookie,
      clientId,
      "https://mcp-client.example/callback",
      challenge,
      "state-abc",
    );

    const tokenResponse = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://mcp-client.example/callback",
        client_id: clientId,
        code_verifier: verifier,
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = (await tokenResponse.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      expires_in: number;
    };
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
    expect(tokens.expires_in).toBeGreaterThan(0);

    // The code is single-use: redeeming it again must fail even with the
    // right verifier.
    const replay = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://mcp-client.example/callback",
        client_id: clientId,
        code_verifier: verifier,
      }),
    });
    expect(replay.status).toBe(400);
    expect((await replay.json()) as { error: string }).toEqual({
      error: "invalid_grant",
    });

    // Refresh rotates both tokens; the old refresh token stops working.
    const refreshed = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }),
    });
    expect(refreshed.status).toBe(200);
    const rotated = (await refreshed.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(rotated.access_token).not.toBe(tokens.access_token);
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

    const oldAccessNowRejected = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    // Refresh rotates the access/refresh pair together (one row per grant):
    // the pre-refresh access token is dead too, not just the refresh token.
    expect(oldAccessNowRejected.status).toBe(401);

    const reuseOldRefresh = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }),
    });
    expect(reuseOldRefresh.status).toBe(400);

    // Full MCP handshake with the rotated access token: initialize, then
    // an empty tools/list -- the entire Phase 1 surface.
    const initialize = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          // "2025-11-25" is the latest real MCP spec revision that still
          // uses the classic initialize-handshake negotiation this server
          // implements ("legacy", per the spec's own terminology). "2026-07-28"
          // is the current spec revision overall, but it replaced the
          // handshake with per-request `_meta` versioning and a mandatory
          // `server/discover` RPC this server doesn't implement -- it is
          // never a valid value to negotiate *through* `initialize`.
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test-client", version: "0.0.1" },
        },
      }),
    });
    expect(initialize.status).toBe(200);
    const initResult = (await initialize.json()) as {
      jsonrpc: string;
      id: number;
      result: {
        protocolVersion: string;
        capabilities: { tools?: unknown };
        serverInfo: { name: string };
      };
    };
    expect(initResult.jsonrpc).toBe("2.0");
    expect(initResult.id).toBe(1);
    // The spec's negotiation rule (Lifecycle / Version Negotiation): "If the
    // server supports the requested protocol version, it MUST respond with
    // the same version." The client asked for a version we genuinely
    // support, so we must echo it back verbatim, not substitute anything
    // else.
    expect(initResult.result.protocolVersion).toBe("2025-11-25");
    expect(initResult.result.capabilities.tools).toEqual({});
    expect(initResult.result.serverInfo.name).toBe("Saldima");

    // Real MCP spec protocol version strings this server's handshake-based
    // ("legacy") initialize surface may legitimately negotiate. "2026-07-28"
    // (the modern, no-handshake era) is deliberately excluded: this server
    // only implements the minimal initialize/tools-list/tools-call/
    // notifications-initialized/ping surface from PRs #121-124, which is a
    // legacy-era implementation and must never claim a modern-only version.
    const realLegacyMcpProtocolVersions = [
      "2024-11-05",
      "2025-03-26",
      "2025-06-18",
      "2025-11-25",
    ];

    // Every legacy version we claim to support must be echoed back exactly,
    // per the same negotiation rule exercised above.
    for (const requested of realLegacyMcpProtocolVersions) {
      const echoCheck = await request(stub, "/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${rotated.access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "initialize",
          params: {
            protocolVersion: requested,
            capabilities: {},
            clientInfo: { name: "test-client", version: "0.0.1" },
          },
        }),
      });
      const echoResult = (await echoCheck.json()) as {
        result: { protocolVersion: string };
      };
      expect(echoResult.result.protocolVersion).toBe(requested);
    }

    // "If [the server does not support the requested version], the server
    // MUST respond with another protocol version it supports. This SHOULD
    // be the latest version supported by the server." A client requesting a
    // version we don't recognize at all must get back one of our own real,
    // current, legacy-negotiable versions -- never an arbitrary, future, or
    // modern-only string such as "2026-07-28" (the bug that broke both
    // ChatGPT's and Claude Code's real MCP clients).
    const fallbackCheck = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "initialize",
        params: {
          protocolVersion: "1900-01-01",
          capabilities: {},
          clientInfo: { name: "test-client", version: "0.0.1" },
        },
      }),
    });
    const fallbackResult = (await fallbackCheck.json()) as {
      result: { protocolVersion: string };
    };
    expect(realLegacyMcpProtocolVersions).toContain(
      fallbackResult.result.protocolVersion,
    );
    expect(fallbackResult.result.protocolVersion).not.toBe("2026-07-28");
    // The fallback SHOULD be our latest supported version.
    expect(fallbackResult.result.protocolVersion).toBe("2025-11-25");

    const initializedNotification = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(initializedNotification.status).toBe(202);
    expect(await initializedNotification.text()).toBe("");

    const toolsList = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(toolsList.status).toBe(200);
    const toolsListBody = (await toolsList.json()) as {
      jsonrpc: string;
      id: number;
      result: { tools: Array<{ name: string }> };
    };
    expect(toolsListBody.jsonrpc).toBe("2.0");
    expect(toolsListBody.id).toBe(2);
    const toolNames = toolsListBody.result.tools.map((tool) => tool.name).sort();
    expect(toolNames).toEqual(
      [
        "commit_pending_bank_transactions",
        "get_account_activity",
        "get_overview",
        "get_receipt",
        "list_bank_links",
        "list_pending_bank_transactions",
        "sync_bank_links",
        "account_summary",
        "add_bill_line",
        "add_invoice_line",
        "advanced_portfolio",
        "aging_report",
        "apply_credit",
        "approve_scheduled_instance",
        "assign_split_lot",
        "auto_clear_account",
        "average_balance",
        "balance_forecast",
        "balance_sheet",
        "budget_balance_sheet",
        "budget_chart",
        "budget_flow",
        "budget_income_statement",
        "budget_report",
        "business_summary",
        "capital_gains",
        "cascade_account_properties",
        "cash_flow_statement",
        "chart_report",
        "check_and_repair",
        "check_due_scheduled_transactions",
        "close_book",
        "complete_statement_reconciliation",
        "convert_money",
        "copy_budget",
        "create_account",
        "create_bill",
        "create_billing_term",
        "create_book",
        "create_budget",
        "create_customer",
        "create_employee",
        "create_invoice",
        "create_job",
        "create_lot",
        "create_opening_balance",
        "create_price",
        "create_scheduled_transaction",
        "create_security",
        "create_statement",
        "create_tax_table",
        "create_transaction",
        "create_vendor",
        "custom_multicolumn_report",
        "customer_summary",
        "dashboard_report",
        "delete_account",
        "delete_bill",
        "delete_bill_line",
        "delete_billing_term",
        "delete_budget",
        "delete_customer",
        "delete_employee",
        "delete_invoice",
        "delete_invoice_line",
        "delete_job",
        "delete_lot",
        "delete_price",
        "delete_saved_report",
        "delete_scheduled_transaction",
        "delete_security",
        "delete_statement",
        "delete_tax_table",
        "delete_transaction",
        "delete_vendor",
        "disable_scheduled_transaction",
        "due_reminders",
        "duplicate_transaction",
        "enable_scheduled_transaction",
        "equity_statement",
        "estimate_budget",
        "fetch_quotes",
        "financial_calculator",
        "find_account",
        "future_scheduled_transactions_summary",
        "general_journal",
        "general_ledger",
        "get_account_balance",
        "get_bill",
        "get_book_options",
        "get_budget",
        "get_customer",
        "get_invoice",
        "get_statement",
        "get_transaction",
        "get_vendor",
        "ifrs_cost_basis",
        "import_accounts",
        "import_bills_invoices",
        "import_customers_vendors",
        "import_prices",
        "import_transaction",
        "income_gst_statement",
        "income_statement",
        "investment_lots",
        "list_accounts",
        "list_billable_entries",
        "list_billing_terms",
        "list_bills",
        "list_books",
        "list_budgets",
        "list_customers",
        "list_employees",
        "list_invoices",
        "list_jobs",
        "list_lots",
        "list_prices",
        "list_saved_reports",
        "list_scheduled_transactions",
        "list_securities",
        "list_statements",
        "list_tax_tables",
        "list_vendors",
        "loan_repayment_schedule",
        "multicolumn_report",
        "owner_report",
        "pay_bill",
        "pay_invoice",
        "portfolio_report",
        "post_bill",
        "post_invoice",
        "post_trading_exchange",
        "postpone_scheduled_instance",
        "price_scatter",
        "pull_billable_entries",
        "reconcile_split",
        "reconciliation_report",
        "record_interest_payment",
        "record_prepayment",
        "refund_prepayment",
        "register_report",
        "renumber_subaccounts",
        "reverse_transaction",
        "sales_tax_summary",
        "save_report",
        "scrub_account",
        "search_transactions",
        "set_budget_amount",
        "set_budget_amounts",
        "set_budget_note",
        "set_default_budget",
        "skip_scheduled_instance",
        "stock_split",
        "stock_transaction_assistant",
        "switch_book",
        "tax_schedule",
        "transaction_breakdown",
        "transaction_report",
        "trial_balance",
        "txf_export",
        "unpost_bill",
        "unpost_invoice",
        "unvoid_transaction",
        "update_account",
        "update_bill",
        "update_bill_line",
        "update_billing_term",
        "update_book_options",
        "update_budget",
        "update_customer",
        "update_employee",
        "update_invoice",
        "update_invoice_line",
        "update_job",
        "update_lot",
        "update_price",
        "update_scheduled_transaction",
        "update_security",
        "update_statement",
        "update_tax_table",
        "update_transaction",
        "update_vendor",
        "void_transaction",
      ].sort(),
    );
    // Deliberate: book deletion is never exposed over MCP, even though the
    // human `/app/books` page has it -- the owner wants no MCP-reachable
    // way to delete a book's data.
    expect(toolNames).not.toContain("delete_book");

    const unknownMethod = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/list" }),
    });
    expect(unknownMethod.status).toBe(200);
    const unknownBody = (await unknownMethod.json()) as { error: { code: number } };
    expect(unknownBody.error.code).toBe(-32601);

    // The base MCP spec's Ping utility is a MUST regardless of declared
    // capabilities: "The receiver MUST respond promptly with an empty
    // response" (`{"result": {}}`), never a method-not-found error. A
    // client (ChatGPT's connector health-check, in particular) that treats
    // any non-empty-result reply to `ping` as a dead/unhealthy connection
    // would otherwise see this server as broken even though every other
    // method works.
    const ping = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" }),
    });
    expect(ping.status).toBe(200);
    const pingBody = (await ping.json()) as {
      jsonrpc: string;
      id: number;
      result?: Record<string, never>;
      error?: unknown;
    };
    expect(pingBody.jsonrpc).toBe("2.0");
    expect(pingBody.id).toBe(5);
    expect(pingBody.error).toBeUndefined();
    expect(pingBody.result).toEqual({});

    // A real tools/call round trip: list_accounts against the "personal"
    // template this owner was seeded with on setup, end to end through the
    // rotated access token -- the same token the handshake above has been
    // using throughout.
    const toolCall = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "list_accounts", arguments: { type: "BANK" } },
      }),
    });
    expect(toolCall.status).toBe(200);
    const toolCallBody = (await toolCall.json()) as {
      jsonrpc: string;
      id: number;
      result: { content: Array<{ type: string; text: string }>; isError?: boolean };
    };
    expect(toolCallBody.jsonrpc).toBe("2.0");
    expect(toolCallBody.id).toBe(4);
    expect(toolCallBody.result.isError).toBeUndefined();
    const accounts = (
      JSON.parse(toolCallBody.result.content[0]?.text ?? "{}") as {
        accounts: Array<{ path: string; type: string }>;
      }
    ).accounts;
    expect(accounts.map((account) => account.path).sort()).toEqual([
      "Assets:Bank",
      "Assets:Bank:Checking",
      "Assets:Bank:Savings",
    ]);
    expect(accounts.every((account) => account.type === "BANK")).toBe(true);

    // An unknown tool is a protocol-level error, the same -32602 family as
    // a malformed request -- never a thrown/500 response.
    const unknownTool = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "delete_everything", arguments: {} },
      }),
    });
    expect(unknownTool.status).toBe(200);
    const unknownToolBody = (await unknownTool.json()) as { error: { code: number } };
    expect(unknownToolBody.error.code).toBe(-32602);

    // A tool execution error (unknown account_id) comes back as a normal
    // JSON-RPC success carrying `isError: true` in the result, matching
    // MCP's own CallToolResult convention -- never a JSON-RPC error.
    const notFound = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "get_account_balance",
          arguments: { account_id: "f".repeat(32) },
        },
      }),
    });
    expect(notFound.status).toBe(200);
    const notFoundBody = (await notFound.json()) as {
      result: { content: Array<{ text: string }>; isError: boolean };
    };
    expect(notFoundBody.result.isError).toBe(true);
    expect(notFoundBody.result.content[0]?.text).toContain("unknown account_id");
  });

  it("rejects a code exchange with the wrong PKCE verifier, and the code is spent either way", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-pkce"));
    const cookie = await setUpVerifiedOwner(stub, "owner2@example.test", Date.now());
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    const verifier = "right-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
    const challenge = await sha256Base64Url(verifier);
    const code = await authorizeAndApprove(
      stub,
      cookie,
      clientId,
      "https://mcp-client.example/callback",
      challenge,
      "s1",
    );

    const wrongVerifier = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://mcp-client.example/callback",
        client_id: clientId,
        code_verifier: "totally-the-wrong-verifier",
      }),
    });
    expect(wrongVerifier.status).toBe(400);
    expect((await wrongVerifier.json()) as { error: string }).toEqual({
      error: "invalid_grant",
    });

    // Even with the correct verifier, the code was already spent by the
    // failed attempt above.
    const correctVerifierTooLate = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://mcp-client.example/callback",
        client_id: clientId,
        code_verifier: verifier,
      }),
    });
    expect(correctVerifierTooLate.status).toBe(400);
  });

  it("GET /oauth/authorize with a session cookie that exists but fails the 1-hour inactivity check redirects cleanly to login, never 500s", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-stale-session"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "stale-session@example.test",
      Date.now(),
    );
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    const verifier = "stale-session-verifier-0123456789abcdefghijklmnop";
    const challenge = await sha256Base64Url(verifier);

    // Back-date the owner's session past the 1-hour inactivity window --
    // this cookie is real and was genuinely valid at sign-in, unlike the
    // "no cookie at all" case already covered above.
    await setSessionLastActiveAt(
      stub,
      new Date(Date.now() - 61 * 60 * 1000).toISOString(),
    );

    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://mcp-client.example/callback",
      scope: "mcp",
      state: "stale-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const staleAuthorize = await request(stub, `/oauth/authorize?${query}`, {
      headers: { cookie },
    });
    expect(staleAuthorize.status).toBe(302);
    expect(staleAuthorize.headers.get("location")).toBe(
      `/app/login?continue=${encodeURIComponent(`/oauth/authorize?${query}`)}`,
    );

    // The POST decision endpoint must behave the same way for a stale
    // session presenting a (now-nonexistent, since nothing above ever
    // reached the consent page) handle.
    const staleDecision = await request(stub, "/oauth/authorize", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle: "irrelevant", decision: "approve" }),
    });
    expect(staleDecision.status).toBe(302);
    expect(staleDecision.headers.get("location")).toBe("/app/login");
  });

  it("rejects dynamic client registration without a usable redirect_uri", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-dcr-validation"));
    const badHttp = await request(stub, "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://not-loopback.example/callback"] }),
    });
    expect(badHttp.status).toBe(400);

    const empty = await request(stub, "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [] }),
    });
    expect(empty.status).toBe(400);
  });

  // Go-live readiness audit finding: a freshly issued MCP token always
  // started on `bookRows()[0]` (the oldest book), not whichever book the
  // owner's browser actually had open (the `book` cookie) at the moment
  // they clicked "Approve" -- so a tenant with more than one book always
  // got MCP access bound to its very first book, regardless of which one
  // was open.
  it("binds a freshly issued OAuth token to whichever book the owner's browser had open at approval, not the oldest book", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-book-binding"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());

    // The owner creates and switches their browser to a second book --
    // `createBook`'s own Set-Cookie response is exactly what a real
    // browser would carry into the next request, just like `selectBook`'s
    // would for an owner who switched back to an older book.
    const createResponse = await request(stub, "/app/books", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "Acme Ltd",
        template: "small-business",
        currency: "EUR",
      }),
    });
    expect(createResponse.status).toBe(302);
    const bookCookiePair = cookieFrom(createResponse);
    expect(bookCookiePair).toMatch(/^book=/);
    const browserCookie = `${cookie}; ${bookCookiePair}`;

    const redirectUri = "https://mcp-client.example/callback";
    const clientId = await registerClient(stub, redirectUri);
    const verifier = "book-binding-verifier-0123456789abcdefghijklmnop";
    const challenge = await sha256Base64Url(verifier);
    const code = await authorizeAndApprove(
      stub,
      browserCookie,
      clientId,
      redirectUri,
      challenge,
      "s1",
    );
    const tokenResponse = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const { access_token: accessToken } = (await tokenResponse.json()) as {
      access_token: string;
    };

    const list = await callMcpTool(stub, accessToken, "list_books");
    expect(list.books).toHaveLength(2);
    expect(list.books.find((book: { active: boolean }) => book.active)?.name).toBe(
      "Acme Ltd",
    );

    // A second token minted later, with the browser back on its original
    // (default) book, binds to that one instead -- proving this reads the
    // cookie at approval time, not some sticky per-tenant default.
    const secondCode = await authorizeAndApprove(
      stub,
      cookie,
      clientId,
      redirectUri,
      await sha256Base64Url("book-binding-verifier-second-0123456789abcdef"),
      "s2",
    );
    const secondTokenResponse = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: secondCode,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: "book-binding-verifier-second-0123456789abcdef",
      }),
    });
    expect(secondTokenResponse.status).toBe(200);
    const { access_token: secondAccessToken } = (await secondTokenResponse.json()) as {
      access_token: string;
    };
    const secondList = await callMcpTool(stub, secondAccessToken, "list_books");
    expect(
      secondList.books.find((book: { active: boolean }) => book.active)?.name,
    ).toBe("My book");
  });
});

describe("MCP endpoint auth gate (workerd)", () => {
  it("challenges a missing or unknown bearer token with 401 + WWW-Authenticate", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-auth-gate"));

    const noAuth = await request(stub, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toContain("Bearer");
    expect(noAuth.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://alice.localhost/.well-known/oauth-protected-resource"',
    );

    const badToken = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer not-a-real-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(badToken.status).toBe(401);
  });

  it("rejects an unauthenticated tools/call the same way it rejects every other /mcp method", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-tools-call-auth-gate"));

    const noAuth = await request(stub, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_accounts", arguments: {} },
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
        params: { name: "list_accounts", arguments: {} },
      }),
    });
    expect(badToken.status).toBe(401);
  });

  it("rejects GET/DELETE with 405 even when authenticated", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-method-gate"));
    const cookie = await setUpVerifiedOwner(stub, "owner3@example.test", Date.now());
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    const verifier = "method-gate-verifier-0123456789abcdefghijklmno";
    const challenge = await sha256Base64Url(verifier);
    const code = await authorizeAndApprove(
      stub,
      cookie,
      clientId,
      "https://mcp-client.example/callback",
      challenge,
      "s1",
    );
    const tokenResponse = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://mcp-client.example/callback",
        client_id: clientId,
        code_verifier: verifier,
      }),
    });
    const { access_token } = (await tokenResponse.json()) as { access_token: string };

    const getAttempt = await request(stub, "/mcp", {
      method: "GET",
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(getAttempt.status).toBe(405);
    expect(getAttempt.headers.get("allow")).toBe("POST");
  });

  /**
   * Root-cause investigation for the owner's report that ChatGPT's "Saldima
   * MCP" connector persistently fails ("didn't expose a book-listing tool
   * in this chat"): `/mcp` is bearer-token gated and never sends the TOTP
   * session cookie a real MCP client would never have, yet the app's
   * *only* unhandled-error backstop (`Book.handleUnhandledError`, see
   * `book.runtime.test.ts`'s "an unhandled error on a request with no
   * valid session redirects to login instead of 500ing") was written for
   * human browser routes: it reacts to "no session" by redirecting to an
   * HTML `/app/login` page. Any exception thrown inside `/mcp` after
   * bearer-auth succeeds -- today, none has been found to actually occur
   * in production; the sandbox used to investigate this had no Cloudflare
   * credentials to check real Worker logs either -- would, before this
   * test's fix, escape to that same global backstop and hand a JSON-RPC
   * client an HTML 302 redirect instead of a parseable response, which is
   * exactly the kind of failure an MCP client would surface as "the
   * connector is broken" / an empty tool list.
   */
  it("an unhandled error inside an authenticated /mcp request returns a JSON-RPC error, never an HTML login redirect", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-error-boundary"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "owner-mcp-error@example.test",
      Date.now(),
    );
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    const verifier = "mcp-error-boundary-verifier-0123456789abcdefghijk";
    const challenge = await sha256Base64Url(verifier);
    const code = await authorizeAndApprove(
      stub,
      cookie,
      clientId,
      "https://mcp-client.example/callback",
      challenge,
      "s1",
    );
    const tokenResponse = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://mcp-client.example/callback",
        client_id: clientId,
        code_verifier: verifier,
      }),
    });
    const { access_token } = (await tokenResponse.json()) as { access_token: string };

    const res = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${access_token}`,
        "content-type": "application/json",
        "x-test-support-throw": env.PROVISION_SECRET,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    // Never an HTML redirect to a login page -- a JSON-RPC client cannot
    // follow that, and "redirect: manual" means we'd see the 302 directly
    // if the generic session-based backstop caught this instead of /mcp's
    // own error boundary.
    expect(res.status).not.toBe(302);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as {
      jsonrpc: string;
      id: null | number;
      error?: { code: number; message: string };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.error?.code).toBe(-32603);
  });
});

describe("MCP OAuth tenant isolation (workerd)", () => {
  it("rejects tenant A's access token at tenant B's /mcp endpoint", async () => {
    const stubA = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-isolation-a"));
    const stubB = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-isolation-b"));
    const cookieA = await setUpVerifiedOwner(
      stubA,
      "owner-a@example.test",
      Date.now(),
      "alice.localhost",
    );
    // Give tenant B its own owner too, so its Book DO is fully provisioned
    // (same as any real second tenant) -- the isolation claim is about the
    // *token*, not about tenant B being unprovisioned.
    await setUpVerifiedOwner(
      stubB,
      "owner-b@example.test",
      Date.now(),
      "bob.localhost",
    );

    const clientId = await registerClient(
      stubA,
      "https://mcp-client.example/callback",
      "alice.localhost",
    );
    const verifier = "isolation-verifier-0123456789abcdefghijklmnopqr";
    const challenge = await sha256Base64Url(verifier);
    const code = await authorizeAndApprove(
      stubA,
      cookieA,
      clientId,
      "https://mcp-client.example/callback",
      challenge,
      "s1",
      "alice.localhost",
    );
    const tokenResponse = await request(
      stubA,
      "/oauth/token",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: "https://mcp-client.example/callback",
          client_id: clientId,
          code_verifier: verifier,
        }),
      },
      "alice.localhost",
    );
    const { access_token } = (await tokenResponse.json()) as { access_token: string };

    // Tenant A's own /mcp accepts it.
    const onTenantA = await request(
      stubA,
      "/mcp",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
      "alice.localhost",
    );
    expect(onTenantA.status).toBe(200);

    // The exact same token presented at tenant B's own, separately
    // provisioned Book DO is rejected: tenant B's SQLite has never heard
    // of this token (each tenant's OAuth tables live only in its own
    // Book DO storage -- there is no shared KV/token store to isolate).
    const onTenantB = await request(
      stubB,
      "/mcp",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
      "bob.localhost",
    );
    expect(onTenantB.status).toBe(401);
  });
});

// Defense in depth against clickjacking: the consent page's one-click
// "Approve" grants an MCP client full read/write access to the book, so no
// Book response may render inside another site's frame. (SameSite=Lax
// already withholds the session cookie from a cross-site iframe, but not
// from a same-site one -- every tenant subdomain is same-site with every
// other -- and the header costs nothing.)
describe("Book responses refuse to be framed (workerd)", () => {
  function expectUnframeable(response: Response, label: string): void {
    expect(response.headers.get("x-frame-options"), label).toBe("DENY");
    expect(response.headers.get("content-security-policy") ?? "", label).toContain(
      "frame-ancestors 'none'",
    );
  }

  it("the OAuth consent page, a signed-in page and the login page all send anti-framing headers", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-anti-framing"));
    const cookie = await setUpVerifiedOwner(stub, "frame@example.test", Date.now());
    const redirectUri = "https://mcp-client.example/callback";
    const clientId = await registerClient(stub, redirectUri);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "mcp",
      state: "s",
      code_challenge: await sha256Base64Url(
        "anti-framing-verifier-0123456789abcdefghij",
      ),
      code_challenge_method: "S256",
    }).toString();

    const consent = await request(stub, `/oauth/authorize?${query}`, {
      headers: { cookie },
    });
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("Approve MCP access");
    expectUnframeable(consent, "consent page");

    const signedIn = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(signedIn.status).toBe(200);
    expectUnframeable(signedIn, "/app/accounts");

    const login = await request(stub, "/app/login");
    expect(login.status).toBe(200);
    expectUnframeable(login, "/app/login");
  });

  // Security audit finding: #178/#185 gave book.ts's pages anti-framing
  // headers and gave app.ts's own public pages a real `default-src 'none'`
  // CSP plus `X-Content-Type-Options: nosniff`, but book.ts's own
  // signed-in/consent/login pages were left with only a frame-ancestors-only
  // CSP and no nosniff at all. This brings book.ts up to the same bar.
  function expectSecureHeaders(response: Response, label: string): void {
    expectUnframeable(response, label);
    expect(response.headers.get("x-content-type-options"), label).toBe("nosniff");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp, label).toContain("default-src 'none'");
    // script-src 'self' for the self-hosted /htmx.min.js and /vault.js
    // <script> tags; 'unsafe-inline' only for the two
    // onclick="window.print()" buttons (reportPrintPage/printCheckPage) --
    // there is no nonce/hash infrastructure in this app, same tradeoff
    // app.ts already made for its own inline <style> blocks.
    expect(csp, label).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp, label).toContain("style-src 'unsafe-inline'");
    // img-src 'self' for the same-origin receipt thumbnails
    // (/app/receipts/image/<guid>).
    expect(csp, label).toContain("img-src 'self'");
    // connect-src 'self' for the Backfill page's htmx AJAX calls and the
    // zero-knowledge vault client's own fetch() calls (both same-origin).
    expect(csp, label).toContain("connect-src 'self'");
    expect(csp, label).toContain("base-uri 'none'");
    // No form-action: `/oauth/authorize`'s own POST "Approve" handler
    // deliberately 302s to the MCP client's cross-origin redirect_uri, the
    // exact kind of real redirect that broke `form-action 'self'` for
    // app.ts's /signin/go in #185 -- Chrome enforces that directive against
    // a form's post-redirect destination, not just its `action` URL.
    expect(csp, label).not.toContain("form-action");
  }

  it("also sends nosniff and a real (not just frame-ancestors) CSP on the consent, signed-in and login pages", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-secure-headers"));
    const cookie = await setUpVerifiedOwner(stub, "secure@example.test", Date.now());
    const redirectUri = "https://mcp-client.example/callback";
    const clientId = await registerClient(stub, redirectUri);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "mcp",
      state: "s",
      code_challenge: await sha256Base64Url(
        "secure-headers-verifier-0123456789abcdefghij",
      ),
      code_challenge_method: "S256",
    }).toString();

    const consent = await request(stub, `/oauth/authorize?${query}`, {
      headers: { cookie },
    });
    expect(consent.status).toBe(200);
    expectSecureHeaders(consent, "consent page");

    const signedIn = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(signedIn.status).toBe(200);
    expectSecureHeaders(signedIn, "/app/accounts");

    const login = await request(stub, "/app/login");
    expect(login.status).toBe(200);
    expectSecureHeaders(login, "/app/login");
  });
});
