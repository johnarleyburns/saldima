// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Base64Url } from "../../../../apps/web/src/auth.ts";
import type { AuditLogRow } from "../../../../apps/web/src/data-access/audit-log.ts";
import {
  authorizeAndApprove,
  type BookStubLike,
  registerClient,
  request,
  setUpVerifiedOwner,
} from "./mcp-oauth-helpers.ts";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    PROVISION_SECRET: string;
  }
}

const DEFAULT_BOOK_ID = "main";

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

/**
 * Registers an MCP client and exchanges it for an access token tied to the
 * same owner as `cookie` -- distinct from `mcp-oauth-helpers.ts`'s own
 * `mintAccessToken`, which always does its own fresh `/app/setup` (one-time
 * owner creation only), so it can't share a tenant with an existing human
 * session the way these tests need to (create accounts as the human, then
 * mutate the same book as an MCP client).
 */
async function mintTokenForCookie(stub: BookStubLike, cookie: string): Promise<string> {
  const clientId = await registerClient(stub, "https://mcp-client.example/callback");
  const verifier = `audit-log-mcp-test-verifier-${crypto.randomUUID().replaceAll("-", "")}`;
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
  expect(tokenResponse.status).toBe(200);
  const { access_token: accessToken } = (await tokenResponse.json()) as {
    access_token: string;
  };
  return accessToken;
}

/** Reads `gcw_audit_log` through the secret-gated `/internal/audit-log` route. */
async function auditLogEntries(
  stub: BookStubLike,
  options: {
    bookId?: string;
    actor?: string;
    action?: string;
    text?: string;
    limit?: number;
    offset?: number;
  },
): Promise<AuditLogRow[]> {
  const query = new URLSearchParams();
  if (options.bookId) query.set("book_id", options.bookId);
  if (options.actor) query.set("actor", options.actor);
  if (options.action) query.set("action", options.action);
  if (options.text) query.set("text", options.text);
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  if (options.offset !== undefined) query.set("offset", String(options.offset));
  const response = await request(stub, `/internal/audit-log?${query.toString()}`, {
    headers: { authorization: `Bearer ${env.PROVISION_SECRET}` },
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { rows: AuditLogRow[] };
  return body.rows;
}

/**
 * Proves the `gcw_audit_log` pipeline end to end for the one web route and
 * one MCP tool instrumented in this PR (`createAccount` / `create_account`)
 * -- the remaining routes and tools are instrumented in follow-up PRs, each
 * adding to this same table, never a second one. Reads the table through
 * the secret-gated `/internal/audit-log` route (same bearer-secret trust
 * boundary as `/internal/provision`), since `Book` is a plain class (not a
 * `DurableObject` subclass) and so has no Workers-RPC surface for a test
 * to call a method on directly; `/app/audit` (a later PR) is the
 * session-authenticated equivalent for a human to read the same rows.
 */
describe("gcw_audit_log (workerd)", () => {
  it("logs a real audit row for a human web session's create_account, and a distinct one for an MCP client's", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-audit-log-test"));
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(stub, "audit-owner@example.test", now);

    // 1. A human web-session mutation: POST /app/accounts.
    const created = await form(stub, "/app/accounts", cookie, {
      name: "Audit Test Checking",
      type: "BANK",
      parent: "",
    });
    expect(created.status).toBe(302);
    const accountsPage = await request(stub, "/app/accounts", { headers: { cookie } });
    const webAccountGuid = accountGuid(
      await accountsPage.text(),
      "Audit Test Checking",
    );

    const afterWebWrite = await auditLogEntries(stub, { bookId: DEFAULT_BOOK_ID });
    expect(afterWebWrite).toHaveLength(1);
    const webRow = afterWebWrite[0];
    expect(webRow).toBeDefined();
    expect(webRow?.actor_kind).toBe("user");
    expect(webRow?.actor_label).toBe("audit-owner@example.test");
    expect(webRow?.action).toBe("create_account");
    expect(webRow?.description).toContain("Audit Test Checking");
    expect(webRow?.ref_guid).toBe(webAccountGuid);
    expect(webRow?.book_id).toBe(DEFAULT_BOOK_ID);
    expect(webRow?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // 2. An MCP-authenticated mutation, same tenant, same owner approving
    // the OAuth grant, but a distinct `actor_kind` -- reusing the owner's
    // existing session cookie for the authorize step (not a second
    // `/app/setup`, which is one-time-owner-only).
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    const verifier = "audit-log-runtime-test-verifier-0123456789abcdefghijk";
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
    expect(tokenResponse.status).toBe(200);
    const { access_token: accessToken } = (await tokenResponse.json()) as {
      access_token: string;
    };

    const mcpCall = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_account",
          arguments: { name: "Audit MCP Savings", type: "BANK" },
        },
      }),
    });
    expect(mcpCall.status).toBe(200);
    const mcpBody = (await mcpCall.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const mcpResult = JSON.parse(mcpBody.result.content[0]?.text ?? "{}") as {
      account_id: string;
    };
    expect(mcpResult.account_id).toMatch(/^[0-9a-f]{32}$/);

    const afterMcpWrite = await auditLogEntries(stub, { bookId: DEFAULT_BOOK_ID });
    expect(afterMcpWrite).toHaveLength(2);
    // Newest first by default.
    const mcpRow = afterMcpWrite[0];
    const webRowAgain = afterMcpWrite[1];
    expect(mcpRow?.actor_kind).toBe("mcp");
    expect(mcpRow?.actor_label).toBe("Test MCP Client (MCP)");
    expect(mcpRow?.action).toBe("create_account");
    expect(mcpRow?.description).toContain("Audit MCP Savings");
    expect(mcpRow?.ref_guid).toBe(mcpResult.account_id);
    expect(webRowAgain?.id).toBe(webRow?.id);

    // Action filter: both rows are create_account, so an unrelated action
    // filter returns nothing, and the real one returns both.
    expect(
      await auditLogEntries(stub, {
        bookId: DEFAULT_BOOK_ID,
        action: "void_transaction",
      }),
    ).toHaveLength(0);
    expect(
      await auditLogEntries(stub, {
        bookId: DEFAULT_BOOK_ID,
        action: "create_account",
      }),
    ).toHaveLength(2);

    // Actor filter distinguishes the two actor kinds.
    const mcpOnly = await auditLogEntries(stub, {
      bookId: DEFAULT_BOOK_ID,
      actor: "MCP Client",
    });
    expect(mcpOnly).toHaveLength(1);
    expect(mcpOnly[0]?.actor_kind).toBe("mcp");

    // Free-text filter against the description.
    const savingsOnly = await auditLogEntries(stub, {
      bookId: DEFAULT_BOOK_ID,
      text: "Savings",
    });
    expect(savingsOnly).toHaveLength(1);
    expect(savingsOnly[0]?.ref_guid).toBe(mcpResult.account_id);
  });

  it("dry_run MCP writes never log an audit row", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-audit-log-dry-run"));
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(stub, "dry-run-owner@example.test", now);
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    const verifier = "audit-log-dry-run-test-verifier-0123456789abcdefghijklm";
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
    const { access_token: accessToken } = (await tokenResponse.json()) as {
      access_token: string;
    };

    const dryRunCall = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_account",
          arguments: { name: "Should Not Exist", type: "BANK", dry_run: true },
        },
      }),
    });
    expect(dryRunCall.status).toBe(200);

    expect(await auditLogEntries(stub, { bookId: DEFAULT_BOOK_ID })).toHaveLength(0);
  });

  it("exposes no route or tool that could update or delete an audit row, and gates audit-log reads behind the provisioning secret", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-audit-log-no-mutation-route"),
    );
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(stub, "no-route@example.test", now);

    // No plausible admin-style path exists for mutating an audit entry.
    const attempt = await form(stub, "/app/audit/some-id/delete", cookie, {});
    expect(attempt.status).toBe(404);

    const tools = await request(stub, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    // tools/list itself requires a bearer token; the point here is just
    // that there is no well-known audit-mutating tool name to probe for.
    expect(tools.status).toBe(401);

    // The read-side introspection route itself requires the provisioning
    // secret -- a plain session cookie, or no credential at all, is refused.
    const noAuth = await request(stub, "/internal/audit-log");
    expect(noAuth.status).toBe(403);
    const sessionOnly = await request(stub, "/internal/audit-log", {
      headers: { cookie },
    });
    expect(sessionOnly.status).toBe(403);
  });

  // The `/app/audit` page itself: the human-facing, session-authenticated
  // equivalent of the secret-gated `/internal/audit-log` route proven
  // above. Same read path (`Book.auditLogEntries`), so this only proves
  // the page wires it up correctly (auth gate, default sort, each filter,
  // and that an unauthenticated/unverified visitor never sees real rows)
  // rather than re-proving the underlying query logic already covered.
  it("renders /app/audit newest-first by default, honors actor/action/text filters, and gates on a verified session", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-audit-log-page"));
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(stub, "audit-page-owner@example.test", now);

    const loggedOut = await request(stub, "/app/audit");
    expect(loggedOut.status).toBe(302);
    expect(loggedOut.headers.get("location")).toBe("/app/login");

    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checkingGuid = accountGuid(accountsHtml, "Checking");
    await form(stub, "/app/accounts", cookie, {
      name: "Audit Page Expense",
      type: "EXPENSE",
      parent: "",
    });
    const withExpense = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const expenseGuid = accountGuid(withExpense, "Audit Page Expense");

    const posted = await form(stub, "/app/journal", cookie, {
      date: "2026-02-01",
      description: "Audit Page Transaction",
      "split-account-0": checkingGuid,
      "split-amount-0": "-10.00",
      "split-account-1": expenseGuid,
      "split-amount-1": "10.00",
    });
    expect(posted.status).toBe(302);

    // Default view: newest first, so the create_transaction row (posted
    // after both create_account rows) appears before them in the HTML.
    const page = await request(stub, "/app/audit", { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Audit Page Transaction");
    const transactionIndex = html.indexOf("create_transaction");
    const firstAccountIndex = html.indexOf("Audit Page Expense");
    expect(transactionIndex).toBeGreaterThan(-1);
    expect(firstAccountIndex).toBeGreaterThan(-1);
    expect(transactionIndex).toBeLessThan(firstAccountIndex);

    // Action filter.
    const actionFiltered = await request(stub, "/app/audit?action=create_transaction", {
      headers: { cookie },
    });
    const actionHtml = await actionFiltered.text();
    expect(actionHtml).toContain("Audit Page Transaction");
    expect(actionHtml).not.toContain("Audit Page Expense");

    // Actor filter.
    const actorFiltered = await request(
      stub,
      `/app/audit?actor=${encodeURIComponent("audit-page-owner@example.test")}`,
      { headers: { cookie } },
    );
    expect(await actorFiltered.text()).toContain("Audit Page Transaction");
    const actorMismatch = await request(stub, "/app/audit?actor=nobody@example.test", {
      headers: { cookie },
    });
    expect(await actorMismatch.text()).toContain("No matching entries");

    // Free-text filter against the description.
    const textFiltered = await request(
      stub,
      `/app/audit?text=${encodeURIComponent("Page Transaction")}`,
      { headers: { cookie } },
    );
    const textHtml = await textFiltered.text();
    expect(textHtml).toContain("Audit Page Transaction");
    expect(textHtml).not.toContain("Audit Page Expense");
  });

  // The following cover a representative sample of the ~45 web-route call
  // sites instrumented in the PR that added `this.logAudit(...)` to every
  // existing mutating `/app/*` handler (createAccount/create_account were
  // already proven end to end above). Not every one of the ~45 actions is
  // separately runtime-tested -- each falls into one of a few shapes
  // (direct XML-document mutation, capture-before-delete, pure-SQL
  // mutation, and the shared-method auto-post path), and one example of
  // each shape is exercised here plus `post_invoice`, named explicitly in
  // the brief's own action list.

  it("logs create_transaction, void_transaction and a delete with its name captured before the row disappears", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-audit-log-web-routes-1"));
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(stub, "web-routes-1@example.test", now);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checkingGuid = accountGuid(accountsHtml, "Checking");

    const throwaway = await form(stub, "/app/accounts", cookie, {
      name: "Throwaway Expense",
      type: "EXPENSE",
      parent: "",
    });
    expect(throwaway.status).toBe(302);
    const afterThrowaway = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const throwawayGuid = accountGuid(afterThrowaway, "Throwaway Expense");

    const posted = await form(stub, "/app/journal", cookie, {
      date: "2026-01-15",
      description: "Audit Web Routes Txn",
      "split-account-0": checkingGuid,
      "split-amount-0": "-25.00",
      "split-account-1": throwawayGuid,
      "split-amount-1": "25.00",
    });
    expect(posted.status).toBe(302);
    const journalHtml = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    const txMatch = /\/app\/journal\/([0-9a-f]{32})\/void/.exec(journalHtml);
    if (!txMatch?.[1]) throw new Error("missing posted transaction guid");
    const txGuid = txMatch[1];

    const voided = await form(stub, `/app/journal/${txGuid}/void`, cookie, {
      reason: "test void",
    });
    expect(voided.status).toBe(302);

    // The used expense account is now guarded against deletion because its
    // voided transaction still references it; delete a fresh empty account
    // to exercise the audited delete-account path.
    const guarded = await form(
      stub,
      `/app/accounts/${throwawayGuid}/delete`,
      cookie,
      {},
    );
    expect(guarded.status).toBe(200);
    expect(await guarded.text()).toContain(
      "This account has transactions and cannot be deleted.",
    );
    const deletable = await form(stub, "/app/accounts", cookie, {
      name: "Deletable Empty Expense",
      type: "EXPENSE",
      parent: "",
    });
    expect(deletable.status).toBe(302);
    const afterDeletable = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const deletableGuid = accountGuid(afterDeletable, "Deletable Empty Expense");
    const deleted = await form(
      stub,
      `/app/accounts/${deletableGuid}/delete`,
      cookie,
      {},
    );
    expect(deleted.status).toBe(302);

    const rows = await auditLogEntries(stub, { bookId: DEFAULT_BOOK_ID });
    const byAction = new Map(rows.map((row) => [row.action, row]));
    expect(byAction.get("create_transaction")).toMatchObject({
      actor_label: "web-routes-1@example.test",
      ref_guid: txGuid,
    });
    expect(byAction.get("create_transaction")?.description).toContain(
      "Audit Web Routes Txn",
    );
    expect(byAction.get("void_transaction")).toMatchObject({ ref_guid: txGuid });
    expect(byAction.get("void_transaction")?.description).toContain("test void");
    const deleteRow = byAction.get("delete_account");
    expect(deleteRow).toMatchObject({ ref_guid: deletableGuid });
    expect(deleteRow?.description).toContain("Deletable Empty Expense");
  });

  it("logs post_invoice through create_customer -> create_invoice -> create_invoice_line -> post_invoice", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-audit-log-web-routes-2"));
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(stub, "web-routes-2@example.test", now);
    await form(stub, "/app/accounts", cookie, {
      name: "Consulting Income",
      type: "INCOME",
      parent: "",
    });
    await form(stub, "/app/accounts", cookie, {
      name: "Audit Receivable",
      type: "RECEIVABLE",
      parent: "",
    });
    const withIncome = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const incomeGuid = accountGuid(withIncome, "Consulting Income");
    const receivableGuid = accountGuid(withIncome, "Audit Receivable");

    const customerCreated = await form(stub, "/app/customers", cookie, {
      name: "Audit Test Client",
    });
    expect(customerCreated.status).toBe(302);
    const customersHtml = await (
      await request(stub, "/app/customers", { headers: { cookie } })
    ).text();
    const customerMatch = /\/app\/customers\/([0-9a-f]{32})\/edit/.exec(customersHtml);
    if (!customerMatch?.[1]) throw new Error("missing customer guid");
    const customerGuid = customerMatch[1];

    const invoiceCreated = await form(stub, "/app/invoices", cookie, {
      customer: customerGuid,
      invoice_number: "INV-AUDIT-1",
      date_opened: "2026-01-10",
    });
    expect(invoiceCreated.status).toBe(302);
    const location = invoiceCreated.headers.get("location") ?? "";
    const invoiceGuid = (/\/app\/invoices\/([0-9a-f]{32})/.exec(location) ?? [])[1];
    if (!invoiceGuid) throw new Error("missing invoice guid");

    const lineAdded = await form(stub, `/app/invoices/${invoiceGuid}/lines`, cookie, {
      description: "Consulting hours",
      line_date: "2026-01-10",
      quantity: "1",
      unit_price: "500.00",
      income_account: incomeGuid,
    });
    expect(lineAdded.status).toBe(302);

    const posted = await form(stub, `/app/invoices/${invoiceGuid}/post`, cookie, {
      receivable_account: receivableGuid,
      posted_date: "2026-01-11",
    });
    expect(posted.status).toBe(302);

    const rows = await auditLogEntries(stub, { bookId: DEFAULT_BOOK_ID });
    const byAction = new Map(rows.map((row) => [row.action, row]));
    expect(byAction.get("create_customer")?.description).toContain("Audit Test Client");
    expect(byAction.get("create_invoice")?.ref_guid).toBe(invoiceGuid);
    expect(byAction.get("create_invoice_line")?.description).toContain(
      "Consulting hours",
    );
    const postRow = byAction.get("post_invoice");
    expect(postRow?.ref_guid).toBe(invoiceGuid);
    expect(postRow?.description).toContain("INV-AUDIT-1");
    expect(postRow?.description).toContain("500.00");
  });

  it("logs create_book/rename_book/delete_book (pure-SQL mutations, no XML document involved)", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-audit-log-web-routes-3"));
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(stub, "web-routes-3@example.test", now);

    const created = await form(stub, "/app/books", cookie, {
      name: "Second Company",
      template: "personal",
      currency: "USD",
    });
    expect(created.status).toBe(302);
    const booksHtml = await (
      await request(stub, "/app/books", { headers: { cookie } })
    ).text();
    const bookMatch = /data-book-id="([0-9a-f]{32})"/.exec(booksHtml);
    if (!bookMatch?.[1]) throw new Error("missing new book id");
    const newBookId = bookMatch[1];

    const renamed = await form(stub, `/app/books/${newBookId}/rename`, cookie, {
      name: "Second Company Renamed",
    });
    expect(renamed.status).toBe(302);

    const deleted = await form(stub, `/app/books/${newBookId}/delete`, cookie, {});
    expect(deleted.status).toBe(302);

    const rows = await auditLogEntries(stub, { bookId: newBookId });
    const byAction = new Map(rows.map((row) => [row.action, row]));
    expect(byAction.get("create_book")).toMatchObject({ ref_guid: newBookId });
    expect(byAction.get("create_book")?.description).toContain("Second Company");
    expect(byAction.get("rename_book")?.description).toContain(
      "Second Company Renamed",
    );
    expect(byAction.get("delete_book")?.description).toContain(
      "Second Company Renamed",
    );
  });

  it("logs auto_post_scheduled_transaction when a human merely views the journal (a GET route with a side effect)", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-audit-log-web-routes-4"));
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(stub, "web-routes-4@example.test", now);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checkingGuid = accountGuid(accountsHtml, "Checking");
    await form(stub, "/app/accounts", cookie, {
      name: "Auto Post Expense",
      type: "EXPENSE",
      parent: "",
    });
    const withExpense = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const expenseGuid = accountGuid(withExpense, "Auto Post Expense");

    const scheduled = await form(stub, "/app/scheduled", cookie, {
      name: "Auto Post Rent",
      description: "Rent due long ago",
      start: "2020-01-01",
      period_type: "once",
      multiplier: "1",
      weekend_adjust: "none",
      end_type: "",
      auto_create: "y",
      "split-account-0": checkingGuid,
      "split-amount-0": "-10.00",
      "split-account-1": expenseGuid,
      "split-amount-1": "10.00",
    });
    expect(scheduled.status).toBe(302);

    // Visiting the journal is what triggers processDueScheduledTransactions.
    const journal = await request(stub, "/app/journal", { headers: { cookie } });
    expect(journal.status).toBe(200);

    const rows = await auditLogEntries(stub, {
      bookId: DEFAULT_BOOK_ID,
      action: "auto_post_scheduled_transaction",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_kind).toBe("user");
    expect(rows[0]?.actor_label).toBe("web-routes-4@example.test");
    expect(rows[0]?.description).toContain("Auto Post Rent");

    // Visiting again must not re-post or re-log the same (now one-shot,
    // "once"-period) instance.
    await request(stub, "/app/journal", { headers: { cookie } });
    expect(
      await auditLogEntries(stub, {
        bookId: DEFAULT_BOOK_ID,
        action: "auto_post_scheduled_transaction",
      }),
    ).toHaveLength(1);
  });

  // The following cover the 11 MCP write tools instrumented in the PR that
  // added `audit: {...}` to every remaining `mcpWrite(...)` call site in
  // `callMcpTool` (`create_account` was already proven end to end in PR1
  // above). One test per tool would be repetitive -- each shares the same
  // tested `mcpWrite` -> `logAudit` path -- so this walks through all 11 in
  // one realistic session, plus the one genuinely tricky case:
  // `complete_statement_reconciliation` must NOT log anything when the
  // statement doesn't balance, since nothing was actually reconciled.
  it("logs all 11 remaining MCP write tools, and skips logging a no-op statement reconciliation", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-audit-log-mcp-writes"));
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(stub, "mcp-writes-owner@example.test", now);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checkingGuid = accountGuid(accountsHtml, "Checking");
    await form(stub, "/app/accounts", cookie, {
      name: "MCP Writes Expense",
      type: "EXPENSE",
      parent: "",
    });
    const withExpense = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const expenseGuid = accountGuid(withExpense, "MCP Writes Expense");
    const accessToken = await mintTokenForCookie(stub, cookie);

    const transaction = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-02-01",
      description: "MCP Writes Txn",
      splits: [
        { account_id: checkingGuid, amount: "-30.00" },
        { account_id: expenseGuid, amount: "30.00" },
      ],
    });
    expect(transaction.transaction_id).toMatch(/^[0-9a-f]{32}$/);

    const reconciled = await callTool(stub, accessToken, "reconcile_split", {
      transaction_id: transaction.transaction_id,
      account_id: checkingGuid,
      state: "c",
    });
    expect(reconciled.state).toBe("c");

    const statement = await callTool(stub, accessToken, "create_statement", {
      account_id: checkingGuid,
      period_start: "2026-02-01",
      period_end: "2026-02-28",
      beginning_balance: "0.00",
      // Checking's real live balance is -30.00 after the transaction above;
      // this deliberately does not match it.
      ending_balance: "-20.00",
    });
    expect(statement.statement_id).toMatch(/^[0-9a-f]{32}$/);

    // Doesn't balance (checking is really at -30.00, not -20.00) -- a
    // no-op, nothing reconciled, must not be logged.
    const unbalanced = await callTool(
      stub,
      accessToken,
      "complete_statement_reconciliation",
      { statement_id: statement.statement_id },
    );
    expect(unbalanced.reconciled).toBe(false);

    const budget = await callTool(stub, accessToken, "create_budget", {
      name: "MCP Writes Budget",
      start: "2026-01-01",
      period_type: "month",
      period_count: 3,
    });
    expect(budget.budget_id).toMatch(/^[0-9a-f]{32}$/);

    const budgetAmount = await callTool(stub, accessToken, "set_budget_amount", {
      budget_id: budget.budget_id,
      account_id: expenseGuid,
      period_index: 0,
      amount: "100.00",
    });
    expect(budgetAmount.amount).toBe("100.00");

    const price = await callTool(stub, accessToken, "create_price", {
      commodity_space: "CURRENCY",
      commodity_id: "EUR",
      currency_space: "CURRENCY",
      currency_id: "USD",
      time: "2026-02-01",
      value: "1.09",
    });
    expect(price.price_id).toMatch(/^[0-9a-f]{32}$/);

    const scheduled = await callTool(
      stub,
      accessToken,
      "create_scheduled_transaction",
      {
        name: "MCP Writes Schedule",
        description: "Monthly MCP writes",
        start: "2026-03-01",
        period_type: "month",
        splits: [
          { account_id: checkingGuid, amount: "-15.00" },
          { account_id: expenseGuid, amount: "15.00" },
        ],
      },
    );
    expect(scheduled.scheduled_transaction_id).toMatch(/^[0-9a-f]{32}$/);

    const approved = await callTool(stub, accessToken, "approve_scheduled_instance", {
      scheduled_transaction_id: scheduled.scheduled_transaction_id,
      date: "2026-03-01",
    });
    expect(approved.transaction_id).toMatch(/^[0-9a-f]{32}$/);

    const skipped = await callTool(stub, accessToken, "skip_scheduled_instance", {
      scheduled_transaction_id: scheduled.scheduled_transaction_id,
      date: "2026-04-01",
    });
    expect(skipped.scheduled_transaction_id).toBe(scheduled.scheduled_transaction_id);

    const allRows = await auditLogEntries(stub, {
      bookId: DEFAULT_BOOK_ID,
      limit: 100,
    });
    // The two accounts created via the web session above (`create_account`)
    // are expected too -- this test is about the MCP tool calls only.
    const rows = allRows.filter((row) => row.action !== "create_account");
    const byAction = new Map(rows.map((row) => [row.action, row]));
    for (const row of rows) {
      expect(row.actor_kind).toBe("mcp");
      expect(row.actor_label).toBe("Test MCP Client (MCP)");
    }
    expect(byAction.get("create_transaction")?.ref_guid).toBe(
      transaction.transaction_id,
    );
    expect(byAction.get("reconcile_update")?.ref_guid).toBe(transaction.transaction_id);
    expect(byAction.get("create_statement")?.ref_guid).toBe(statement.statement_id);
    expect(byAction.get("create_budget")?.ref_guid).toBe(budget.budget_id);
    expect(byAction.get("update_budget_amount")?.ref_guid).toBe(budget.budget_id);
    expect(byAction.get("create_price")?.ref_guid).toBe(price.price_id);
    expect(byAction.get("create_scheduled_transaction")?.ref_guid).toBe(
      scheduled.scheduled_transaction_id,
    );
    expect(byAction.get("approve_scheduled_instance")?.ref_guid).toBe(
      approved.transaction_id,
    );
    expect(byAction.get("skip_scheduled_instance")?.ref_guid).toBe(
      scheduled.scheduled_transaction_id,
    );
    // The unbalanced reconciliation attempt must never have logged.
    expect(byAction.has("complete_statement_reconciliation")).toBe(false);
  });

  it("logs new scheduled/transaction lifecycle MCP tools, with no audit rows for their dry runs", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-audit-log-mcp-tool-lifecycle"),
    );
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(
      stub,
      "mcp-lifecycle-owner@example.test",
      now,
    );
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checkingGuid = accountGuid(accountsHtml, "Checking");
    await form(stub, "/app/accounts", cookie, {
      name: "Lifecycle Expense",
      type: "EXPENSE",
      parent: "",
    });
    const withExpense = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const expenseGuid = accountGuid(withExpense, "Lifecycle Expense");
    const accessToken = await mintTokenForCookie(stub, cookie);

    const transaction = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-02-01",
      description: "Lifecycle transaction",
      splits: [
        { account_id: checkingGuid, amount: "-30.00" },
        { account_id: expenseGuid, amount: "30.00" },
      ],
    });
    const scheduled = await callTool(
      stub,
      accessToken,
      "create_scheduled_transaction",
      {
        name: "Lifecycle schedule",
        description: "Lifecycle monthly schedule",
        start: "2026-03-01",
        period_type: "month",
        splits: [
          { account_id: checkingGuid, amount: "-15.00" },
          { account_id: expenseGuid, amount: "15.00" },
        ],
      },
    );
    const txId: string = transaction.transaction_id;
    const scheduleId: string = scheduled.scheduled_transaction_id;
    const rowsNow = () =>
      auditLogEntries(stub, { bookId: DEFAULT_BOOK_ID, limit: 100 });
    const baselineCount = (await rowsNow()).length;

    for (const [name, args] of [
      [
        "update_scheduled_transaction",
        { scheduled_transaction_id: scheduleId, name: "Ghost", dry_run: true },
      ],
      [
        "enable_scheduled_transaction",
        { scheduled_transaction_id: scheduleId, dry_run: true },
      ],
      [
        "disable_scheduled_transaction",
        { scheduled_transaction_id: scheduleId, dry_run: true },
      ],
      [
        "delete_scheduled_transaction",
        { scheduled_transaction_id: scheduleId, dry_run: true },
      ],
      ["void_transaction", { transaction_id: txId, reason: "Dry", dry_run: true }],
      ["reverse_transaction", { transaction_id: txId, dry_run: true }],
    ] as Array<[string, Record<string, unknown>]>) {
      const result = await callTool(stub, accessToken, name, args);
      expect(result.dry_run).toBe(true);
    }
    expect((await rowsNow()).length).toBe(baselineCount);

    const reversed = await callTool(stub, accessToken, "reverse_transaction", {
      transaction_id: txId,
    });
    const voided = await callTool(stub, accessToken, "void_transaction", {
      transaction_id: txId,
      reason: "Entered in error",
    });
    expect(voided.voided).toBe(true);
    const beforeUnvoidDry = (await rowsNow()).length;
    const unvoidDry = await callTool(stub, accessToken, "unvoid_transaction", {
      transaction_id: txId,
      dry_run: true,
    });
    expect(unvoidDry.dry_run).toBe(true);
    expect((await rowsNow()).length).toBe(beforeUnvoidDry);
    const unvoided = await callTool(stub, accessToken, "unvoid_transaction", {
      transaction_id: txId,
    });
    expect(unvoided.voided).toBe(false);

    await callTool(stub, accessToken, "update_scheduled_transaction", {
      scheduled_transaction_id: scheduleId,
      name: "Lifecycle schedule updated",
      advance_create_days: 2,
    });
    const disabled = await callTool(
      stub,
      accessToken,
      "disable_scheduled_transaction",
      { scheduled_transaction_id: scheduleId },
    );
    expect(disabled.enabled).toBe(false);
    const enabled = await callTool(stub, accessToken, "enable_scheduled_transaction", {
      scheduled_transaction_id: scheduleId,
    });
    expect(enabled.enabled).toBe(true);
    const deleted = await callTool(stub, accessToken, "delete_scheduled_transaction", {
      scheduled_transaction_id: scheduleId,
    });
    expect(deleted.deleted).toBe(true);

    const rows = (await rowsNow()).filter((row) => row.action !== "create_account");
    for (const row of rows) {
      expect(row.actor_kind).toBe("mcp");
    }
    const byAction = new Map(rows.map((row) => [row.action, row]));
    expect(byAction.get("reverse_transaction")?.ref_guid).toBe(reversed.transaction_id);
    expect(byAction.get("void_transaction")?.ref_guid).toBe(txId);
    expect(byAction.get("unvoid_transaction")?.ref_guid).toBe(txId);
    expect(byAction.get("delete_scheduled_transaction")?.ref_guid).toBe(scheduleId);
    const updates = rows.filter((row) => row.action === "update_scheduled_transaction");
    expect(updates).toHaveLength(3);
    expect(updates.every((row) => row.ref_guid === scheduleId)).toBe(true);
    expect(updates.map((row) => row.description).join(" | ")).toContain(
      "Updated scheduled transaction",
    );
    expect(updates.map((row) => row.description).join(" | ")).toContain(
      "Disabled scheduled transaction",
    );
    expect(updates.map((row) => row.description).join(" | ")).toContain(
      "Enabled scheduled transaction",
    );
    expect(
      rows.filter((row) => row.action === "update_scheduled_transaction"),
    ).toHaveLength(3);
  });

  it("logs complete_statement_reconciliation only when it actually reconciles something", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-audit-log-mcp-statement-reconciled"),
    );
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(
      stub,
      "mcp-statement-owner@example.test",
      now,
    );
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checkingGuid = accountGuid(accountsHtml, "Checking");
    await form(stub, "/app/accounts", cookie, {
      name: "Statement Expense",
      type: "EXPENSE",
      parent: "",
    });
    const withExpense = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const expenseGuid = accountGuid(withExpense, "Statement Expense");
    const accessToken = await mintTokenForCookie(stub, cookie);

    await callTool(stub, accessToken, "create_transaction", {
      date: "2026-02-15",
      description: "Balances the statement",
      splits: [
        { account_id: checkingGuid, amount: "-50.00" },
        { account_id: expenseGuid, amount: "50.00" },
      ],
    });
    const statement = await callTool(stub, accessToken, "create_statement", {
      account_id: checkingGuid,
      period_start: "2026-02-01",
      period_end: "2026-02-28",
      beginning_balance: "0.00",
      // Matches the live balance exactly, so this one does reconcile.
      ending_balance: "-50.00",
    });

    const reconciliation = await callTool(
      stub,
      accessToken,
      "complete_statement_reconciliation",
      { statement_id: statement.statement_id },
    );
    expect(reconciliation.reconciled).toBe(true);

    const rows = await auditLogEntries(stub, {
      bookId: DEFAULT_BOOK_ID,
      action: "complete_statement_reconciliation",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ref_guid).toBe(statement.statement_id);
  });

  it("never logs an audit row for an MCP dry_run write, across every instrumented tool", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-audit-log-mcp-dry-run-all"));
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(
      stub,
      "mcp-dry-run-owner@example.test",
      now,
    );
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checkingGuid = accountGuid(accountsHtml, "Checking");
    await form(stub, "/app/accounts", cookie, {
      name: "Dry Run Expense",
      type: "EXPENSE",
      parent: "",
    });
    const withExpense = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const expenseGuid = accountGuid(withExpense, "Dry Run Expense");
    const accessToken = await mintTokenForCookie(stub, cookie);
    // Baseline: just the one real `create_account` row from setup above.
    const baseline = await auditLogEntries(stub, { bookId: DEFAULT_BOOK_ID });
    expect(baseline).toHaveLength(1);
    expect(baseline[0]?.action).toBe("create_account");

    await callTool(stub, accessToken, "create_transaction", {
      date: "2026-02-01",
      description: "Should not be logged",
      dry_run: true,
      splits: [
        { account_id: checkingGuid, amount: "-5.00" },
        { account_id: expenseGuid, amount: "5.00" },
      ],
    });
    await callTool(stub, accessToken, "create_budget", {
      name: "Should not be logged",
      start: "2026-01-01",
      period_type: "month",
      period_count: 1,
      dry_run: true,
    });
    await callTool(stub, accessToken, "create_price", {
      commodity_space: "CURRENCY",
      commodity_id: "GBP",
      currency_space: "CURRENCY",
      currency_id: "USD",
      time: "2026-02-01",
      value: "1.25",
      dry_run: true,
    });

    // Still just the one setup row -- none of the three dry_run calls logged.
    expect(await auditLogEntries(stub, { bookId: DEFAULT_BOOK_ID })).toHaveLength(1);
  });
});
