// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac } from "node:crypto";

import { expect } from "@playwright/test";

/**
 * Real end-to-end helpers for the `/mcp` surface: every function here makes
 * a genuine HTTP request over the network to a real `wrangler dev` instance
 * (started by `playwright.config.ts`'s `webServer` on port 8789, the same
 * instance `e2e/*.spec.ts` already drives through a browser), never an
 * in-process Durable Object stub. This is the deliberate difference from
 * `packages/testkit/src/runtime/mcp-oauth-helpers.ts`, which drives the same
 * protocol steps against a `BookStub` inside the same Vitest/workerd
 * process -- a real, strong test, but not an end-to-end one. The flow
 * mirrored here (provision -> setup -> TOTP -> DCR -> gateway sign-in ->
 * approve -> token) is what a real assistant goes through at the one shared
 * connector address (`MCP_HOST` in wrangler.jsonc; books no longer serve
 * `/mcp` or `/oauth/*` themselves), so a bug that only shows up over a real
 * network boundary (routing, cookies, redirects, timing) has somewhere to
 * be caught that the runtime tests structurally cannot catch.
 *
 * Cookies are tracked explicitly (captured from `set-cookie`, replayed via
 * an explicit `Cookie` header) rather than relied on from any client-side
 * jar, the same explicit style `mcp-oauth-helpers.ts` already uses -- this
 * file's `fetch` calls are plain, cookie-jar-free Node `fetch`.
 */

export const PORT = 8789;
export const PASSWORD = "correct horse battery staple";

/** A loopback redirect URI, the convention real local MCP clients register. */
export const REDIRECT_URI = "http://127.0.0.1:4321/callback";

/** The shared connector host every book is reached through. */
export const MCP_ORIGIN = `http://mcp.localhost:${PORT}`;

/** Matches the `STRIPE_WEBHOOK_SECRET` playwright.config.ts gives wrangler. */
const WEBHOOK_SECRET = "whsec_e2e_local_only";

export function bookOrigin(book: string): string {
  return `http://${book}.localhost:${PORT}`;
}

/**
 * The wall-clock parts of the flow. Deliberately not implemented here: they
 * need the real time (`Date.now()`), which this repo's AST gate
 * (`scripts/gates/rules.mjs`'s `direct-clock` rule) forbids outside a
 * `.spec.ts`/`.test.ts` file or the injected Clock port -- neither of which
 * this plain helper module is. Every `*.spec.ts` file in this suite defines
 * its own and passes it in.
 */
export interface E2eClock {
  /** The 6-digit code `steps` 30-second windows from now (0 = current). */
  readonly totp: (secret: string, steps?: number) => string;
  readonly nowSeconds: () => number;
}

/** A provisioned book's owner, with what a sign-in at the connector needs. */
export interface Owner {
  readonly book: string;
  readonly email: string;
  readonly totpSecret: string;
  /** The owner's web session at the book's own address. */
  readonly cookie: string;
}

/** PKCE S256 code_challenge for a given verifier. */
export function sha256Base64Url(input: string): string {
  return createHash("sha256").update(input).digest("base64url");
}

function cookieFrom(response: Response): string {
  const header =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()[0]
      : response.headers.get("set-cookie");
  if (!header) throw new Error("missing session cookie");
  return header.split(";")[0] ?? "";
}

/**
 * Real HTTP request against a real `wrangler dev` instance -- plain `fetch`,
 * manual redirects (so we can read `Location`/`Set-Cookie` without the
 * client following into a nonexistent target), origin header set the way a
 * real browser would for this same-origin form post.
 */
async function request(
  origin: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(`${origin}${path}`, {
    redirect: "manual",
    ...init,
    headers: { Origin: origin, ...(init.headers ?? {}) },
  });
}

/**
 * Reads the body exactly once (a `Response` body can only be consumed
 * once), asserting the expected status with that same body as the failure
 * diagnostic, then parses it as JSON.
 */
async function expectJson<T>(response: Response, expectedStatus: number): Promise<T> {
  const text = await response.text();
  expect(response.status, text).toBe(expectedStatus);
  return JSON.parse(text) as T;
}

/**
 * Provisions the book the way a paid signup does -- a real, signed Stripe
 * Checkout event -- and returns its setup token. The connector only knows
 * books that were provisioned, so opening `<name>.localhost` is not enough.
 */
async function provisionBook(
  book: string,
  email: string,
  clock: E2eClock,
): Promise<string> {
  const sessionId = `cs_${book}`;
  const timestamp = clock.nowSeconds();
  const payload = JSON.stringify({
    id: `evt_${book}`,
    type: "checkout.session.completed",
    created: timestamp,
    data: {
      object: {
        id: sessionId,
        object: "checkout.session",
        customer: `cus_${book}`,
        subscription: `sub_${book}`,
        customer_email: email,
        metadata: { tenantName: book, plan: "monthly", email },
      },
    },
  });
  const signature = createHmac("sha256", WEBHOOK_SECRET)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  const webhook = await fetch(`http://localhost:${PORT}/stripe/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": `t=${timestamp},v1=${signature}`,
    },
    body: payload,
  });
  expect(webhook.status, await webhook.text()).toBe(200);

  const success = await fetch(
    `http://localhost:${PORT}/billing/success?session_id=${sessionId}`,
  );
  const token = /\/app\/setup\?token=([^"&]+)/.exec(await success.text())?.[1];
  if (!token) throw new Error("missing setup token");
  return decodeURIComponent(token);
}

/** Book provisioning, owner setup and TOTP enrollment over real HTTP. */
export async function setUpVerifiedOwner(
  book: string,
  email: string,
  clock: E2eClock,
  template?: string,
): Promise<Owner> {
  const origin = bookOrigin(book);
  const token = await provisionBook(book, email, clock);
  const setup = await request(origin, "/app/setup", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token,
      name: `Owner ${book}`,
      email,
      password: PASSWORD,
      ...(template ? { template } : {}),
    }),
  });
  expect(setup.status, await setup.text().catch(() => "")).toBe(302);
  const cookie = cookieFrom(setup);

  const totpPage = await request(origin, "/app/security/totp", { headers: { cookie } });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await totpPage.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  const verified = await request(origin, "/app/security/totp", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: clock.totp(secret) }),
  });
  expect(verified.status).toBe(302);
  return { book, email, totpSecret: secret, cookie };
}

export async function registerClient(
  redirectUri: string = REDIRECT_URI,
  clientName = "Saldima MCP E2E client",
): Promise<string> {
  const response = await request(MCP_ORIGIN, "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri] }),
  });
  const body = await expectJson<{ client_id: string }>(response, 201);
  expect(body.client_id).toBeTruthy();
  return body.client_id;
}

/**
 * Signs in on the connector's own page (email, password, 6-digit code, book
 * address), then approves the real consent form, returning the code.
 */
export async function authorizeAndApprove(
  owner: Owner,
  clock: E2eClock,
  clientId: string,
  codeChallenge: string,
  state: string,
  redirectUri: string = REDIRECT_URI,
): Promise<string> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "mcp",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  }).toString();

  const consentPage = await request(MCP_ORIGIN, `/oauth/authorize?${query}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      email: owner.email,
      password: PASSWORD,
      // Codes are single-use, and setup may have just used the current one.
      totp: clock.totp(owner.totpSecret, 1),
      book: `${owner.book}.localhost`,
    }),
  });
  const consentHtml = await consentPage.text();
  expect(consentPage.status, consentHtml).toBe(200);
  const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)?.[1];
  if (!handle) {
    const reason = /class="error">([^<]+)</.exec(consentHtml)?.[1] ?? "unknown reason";
    throw new Error(`missing consent handle: ${reason}`);
  }

  const decision = await request(MCP_ORIGIN, "/oauth/authorize/decision", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  expect(decision.status).toBe(302);
  const location = decision.headers.get("location");
  if (!location) throw new Error("missing redirect location");
  const redirectUrl = new URL(location);
  expect(redirectUrl.searchParams.get("state")).toBe(state);
  const code = redirectUrl.searchParams.get("code");
  if (!code) throw new Error("missing authorization code");
  return code;
}

export interface TokenPair {
  readonly accessToken: string;
  readonly refreshToken: string;
}

export async function exchangeCodeForTokens(
  clientId: string,
  code: string,
  verifier: string,
  redirectUri: string = REDIRECT_URI,
): Promise<TokenPair> {
  const response = await request(MCP_ORIGIN, "/oauth/token", {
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
  const body = await expectJson<{
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
  }>(response, 200);
  expect(body.token_type).toBe("Bearer");
  return { accessToken: body.access_token, refreshToken: body.refresh_token };
}

export async function refreshTokens(clientId: string, refreshToken: string) {
  return request(MCP_ORIGIN, "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    }),
  });
}

/** Provision -> DCR -> connector sign-in -> approve -> code exchange, over real HTTP. */
export async function mintAccessToken(
  book: string,
  email: string,
  clock: E2eClock,
  template?: string,
): Promise<TokenPair> {
  const owner = await setUpVerifiedOwner(book, email, clock, template);
  const clientId = await registerClient();
  const verifier = `${book}-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz`;
  const challenge = sha256Base64Url(verifier);
  const code = await authorizeAndApprove(
    owner,
    clock,
    clientId,
    challenge,
    `state-${book}`,
  );
  return exchangeCodeForTokens(clientId, code, verifier);
}

// MARK: - JSON-RPC / tools/call

export interface JsonRpcEnvelope {
  readonly jsonrpc: "2.0";
  readonly id?: number | string | null | undefined;
  readonly method: string;
  readonly params?: unknown;
}

/**
 * `_book` only labels the call site: every book shares one address, and the
 * access token alone decides which book the connector reaches.
 */
export async function mcpRequest(
  _book: string,
  accessToken: string,
  envelope: Partial<JsonRpcEnvelope> & { method: string },
): Promise<Response> {
  return request(MCP_ORIGIN, "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...envelope }),
  });
}

export class McpToolError extends Error {}

/** Calls a tool and returns its parsed JSON result, throwing on a protocol or tool error. */
export async function callTool<T = unknown>(
  book: string,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const response = await mcpRequest(book, accessToken, {
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    error?: { code: number; message: string };
    result?: { content: Array<{ type: string; text: string }>; isError?: boolean };
  };
  if (body.error) {
    throw new Error(
      `JSON-RPC error calling ${name}: ${body.error.code} ${body.error.message}`,
    );
  }
  if (!body.result) throw new Error(`missing result calling ${name}`);
  const text = body.result.content[0]?.text ?? "{}";
  if (body.result.isError) throw new McpToolError(text);
  return JSON.parse(text) as T;
}

/** Calls a tool expecting it to fail (CallToolResult.isError), returning the error text. */
export async function callToolExpectError(
  book: string,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const response = await mcpRequest(book, accessToken, {
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: { content: Array<{ type: string; text: string }>; isError?: boolean };
  };
  expect(body.result.isError, JSON.stringify(body)).toBe(true);
  return body.result.content[0]?.text ?? "";
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

/** Calls the real `tools/list` and returns the server's own, current tool definitions. */
export async function listTools(
  book: string,
  accessToken: string,
): Promise<McpToolDescriptor[]> {
  const response = await mcpRequest(book, accessToken, { method: "tools/list" });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result: { tools: McpToolDescriptor[] } };
  return body.result.tools;
}

/**
 * The tool names this E2E suite (read-tools.spec.ts + write-tools.spec.ts
 * combined) actually calls. `oauth-and-protocol.spec.ts` asserts the live
 * server's own `tools/list` names this exact set -- never the other way
 * around -- so a new tool landing without matching E2E coverage fails loudly
 * here instead of silently shipping untested, and a tool renamed/removed
 * here is caught the same way. Tools that shipped without a call here are
 * named in `UNEXERCISED_TOOL_NAMES` below, never silently ignored.
 */
export const EXERCISED_TOOL_NAMES: readonly string[] = [
  "get_overview",
  "get_account_activity",
  "get_receipt",
  "list_bank_links",
  "sync_bank_links",
  "list_pending_bank_transactions",
  "commit_pending_bank_transactions",
  "account_summary",
  "add_bill_line",
  "add_invoice_line",
  "approve_scheduled_instance",
  "balance_sheet",
  "budget_report",
  "cash_flow_statement",
  "check_due_scheduled_transactions",
  "close_book",
  "complete_statement_reconciliation",
  "convert_money",
  "create_account",
  "create_bill",
  "create_book",
  "create_budget",
  "create_customer",
  "create_invoice",
  "create_price",
  "create_scheduled_transaction",
  "create_statement",
  "create_transaction",
  "create_vendor",
  "delete_account",
  "delete_bill",
  "delete_bill_line",
  "delete_budget",
  "delete_customer",
  "delete_invoice",
  "delete_invoice_line",
  "delete_price",
  "delete_scheduled_transaction",
  "delete_statement",
  "delete_vendor",
  "disable_scheduled_transaction",
  "enable_scheduled_transaction",
  "find_account",
  "future_scheduled_transactions_summary",
  "get_account_balance",
  "get_bill",
  "get_budget",
  "get_customer",
  "get_invoice",
  "get_statement",
  "get_vendor",
  "import_transaction",
  "income_statement",
  "list_accounts",
  "list_bills",
  "list_books",
  "list_budgets",
  "list_customers",
  "list_invoices",
  "list_prices",
  "list_scheduled_transactions",
  "list_statements",
  "list_vendors",
  "post_bill",
  "post_invoice",
  "reconcile_split",
  "reconciliation_report",
  "reverse_transaction",
  "search_transactions",
  "set_budget_amount",
  "skip_scheduled_instance",
  "switch_book",
  "tax_schedule",
  "transaction_report",
  "trial_balance",
  "unvoid_transaction",
  "update_account",
  "update_budget",
  "update_customer",
  "update_price",
  "update_scheduled_transaction",
  "update_statement",
  "update_vendor",
  "void_transaction",
];

/**
 * Live tools this suite does not call yet: they landed while the suite could
 * not reach the shared connector, and are covered by Vitest only. This list
 * may only shrink -- move a name to `EXERCISED_TOOL_NAMES` when a spec calls
 * it. A new tool belongs in that list, with a real call, not in this one.
 */
export const UNEXERCISED_TOOL_NAMES: readonly string[] = [
  "advanced_portfolio",
  "aging_report",
  "apply_credit",
  "assign_split_lot",
  "auto_clear_account",
  "average_balance",
  "balance_forecast",
  "budget_balance_sheet",
  "budget_chart",
  "budget_flow",
  "budget_income_statement",
  "business_summary",
  "capital_gains",
  "cascade_account_properties",
  "chart_report",
  "check_and_repair",
  "copy_budget",
  "create_billing_term",
  "create_employee",
  "create_job",
  "create_lot",
  "create_opening_balance",
  "create_security",
  "create_tax_table",
  "custom_multicolumn_report",
  "customer_summary",
  "dashboard_report",
  "delete_billing_term",
  "delete_employee",
  "delete_job",
  "delete_lot",
  "delete_saved_report",
  "delete_security",
  "delete_tax_table",
  "delete_transaction",
  "due_reminders",
  "duplicate_transaction",
  "equity_statement",
  "estimate_budget",
  "fetch_quotes",
  "financial_calculator",
  "general_journal",
  "general_ledger",
  "get_book_options",
  "get_transaction",
  "ifrs_cost_basis",
  "import_accounts",
  "import_bills_invoices",
  "import_customers_vendors",
  "import_prices",
  "income_gst_statement",
  "investment_lots",
  "list_billable_entries",
  "list_billing_terms",
  "list_employees",
  "list_jobs",
  "list_lots",
  "list_saved_reports",
  "list_securities",
  "list_tax_tables",
  "loan_repayment_schedule",
  "multicolumn_report",
  "owner_report",
  "pay_bill",
  "pay_invoice",
  "portfolio_report",
  "post_trading_exchange",
  "postpone_scheduled_instance",
  "price_scatter",
  "pull_billable_entries",
  "record_interest_payment",
  "record_prepayment",
  "refund_prepayment",
  "register_report",
  "renumber_subaccounts",
  "sales_tax_summary",
  "save_report",
  "scrub_account",
  "set_budget_amounts",
  "set_budget_note",
  "set_default_budget",
  "stock_split",
  "stock_transaction_assistant",
  "transaction_breakdown",
  "txf_export",
  "unpost_bill",
  "unpost_invoice",
  "update_bill",
  "update_bill_line",
  "update_billing_term",
  "update_book_options",
  "update_employee",
  "update_invoice",
  "update_invoice_line",
  "update_job",
  "update_lot",
  "update_security",
  "update_tax_table",
  "update_transaction",
];
