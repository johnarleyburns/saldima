// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";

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
 * mirrored here (setup -> TOTP -> DCR -> authorize -> approve -> token) is
 * intentionally the same sequence, so a bug that only shows up over a real
 * network boundary (routing, cookies, redirects, timing) has somewhere to
 * be caught that the runtime tests structurally cannot catch.
 *
 * Cookies are tracked explicitly (captured from `set-cookie`, replayed via
 * an explicit `Cookie` header) rather than relied on from any client-side
 * jar, the same explicit style `mcp-oauth-helpers.ts` already uses -- this
 * file's `fetch` calls are plain, cookie-jar-free Node `fetch`.
 */

export const PORT = 8789;
export const SETUP_TOKEN = process.env.E2E_SETUP_TOKEN ?? "local-setup-token";
export const PASSWORD = "correct horse battery staple";

/** A loopback redirect URI, the convention real local MCP clients register. */
export const REDIRECT_URI = "http://127.0.0.1:4321/callback";

export function bookOrigin(book: string): string {
  return `http://${book}.localhost:${PORT}`;
}

/**
 * A TOTP secret -> current 6-digit code function. Deliberately not
 * implemented here: computing it needs the real wall-clock time
 * (`Date.now()`), which this repo's AST gate (`scripts/gates/rules.mjs`'s
 * `direct-clock` rule) forbids outside a `.spec.ts`/`.test.ts` file or the
 * injected Clock port -- neither of which this plain helper module is.
 * Every `*.spec.ts` file in this suite defines its own `totp()` (the same
 * small, duplicated function every other `e2e/*.spec.ts` file in this repo
 * already defines locally, e.g. `e2e/auth.setup.spec.ts`) and passes it in.
 */
export type TotpCode = (secret: string) => string;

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

/** Owner provisioning + TOTP enrollment over real HTTP; returns the session cookie. */
export async function setUpVerifiedOwner(
  book: string,
  email: string,
  totpCode: TotpCode,
  template?: string,
): Promise<string> {
  const origin = bookOrigin(book);
  const setup = await request(origin, "/app/setup", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: SETUP_TOKEN,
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
    body: new URLSearchParams({ code: totpCode(secret) }),
  });
  expect(verified.status).toBe(302);
  return cookie;
}

export async function registerClient(
  book: string,
  redirectUri: string = REDIRECT_URI,
  clientName = "Saldima MCP E2E client",
): Promise<string> {
  const origin = bookOrigin(book);
  const response = await request(origin, "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri] }),
  });
  const body = await expectJson<{ client_id: string }>(response, 201);
  expect(body.client_id).toBeTruthy();
  return body.client_id;
}

/** Drives GET+POST /oauth/authorize (real login/TOTP session, real consent form) to a code. */
export async function authorizeAndApprove(
  book: string,
  cookie: string,
  clientId: string,
  codeChallenge: string,
  state: string,
  redirectUri: string = REDIRECT_URI,
): Promise<string> {
  const origin = bookOrigin(book);
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "mcp",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  }).toString();

  const consentPage = await request(origin, `/oauth/authorize?${query}`, {
    headers: { cookie },
  });
  expect(consentPage.status).toBe(200);
  const handle = /name="handle" value="([^"]+)"/.exec(await consentPage.text())?.[1];
  if (!handle) throw new Error("missing consent handle");

  const decision = await request(origin, "/oauth/authorize", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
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
  book: string,
  clientId: string,
  code: string,
  verifier: string,
  redirectUri: string = REDIRECT_URI,
): Promise<TokenPair> {
  const origin = bookOrigin(book);
  const response = await request(origin, "/oauth/token", {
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

export async function refreshTokens(
  book: string,
  clientId: string,
  refreshToken: string,
) {
  const origin = bookOrigin(book);
  return request(origin, "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    }),
  });
}

/** Full DCR -> authorize (real login/TOTP) -> approve -> code exchange, over real HTTP. */
export async function mintAccessToken(
  book: string,
  email: string,
  totpCode: TotpCode,
  template?: string,
): Promise<TokenPair> {
  const cookie = await setUpVerifiedOwner(book, email, totpCode, template);
  const clientId = await registerClient(book);
  const verifier = `${book}-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz`;
  const challenge = sha256Base64Url(verifier);
  const code = await authorizeAndApprove(
    book,
    cookie,
    clientId,
    challenge,
    `state-${book}`,
  );
  return exchangeCodeForTokens(book, clientId, code, verifier);
}

// MARK: - JSON-RPC / tools/call

export interface JsonRpcEnvelope {
  readonly jsonrpc: "2.0";
  readonly id?: number | string | null | undefined;
  readonly method: string;
  readonly params?: unknown;
}

export async function mcpRequest(
  book: string,
  accessToken: string,
  envelope: Partial<JsonRpcEnvelope> & { method: string },
): Promise<Response> {
  const origin = bookOrigin(book);
  return request(origin, "/mcp", {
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
 * here is caught the same way.
 */
export const EXERCISED_TOOL_NAMES: readonly string[] = [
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
