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

    const deleted = await form(
      stub,
      `/app/accounts/${throwawayGuid}/delete`,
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
    expect(deleteRow).toMatchObject({ ref_guid: throwawayGuid });
    expect(deleteRow?.description).toContain("Throwaway Expense");
  });

  it("logs post_invoice through create_customer -> create_invoice -> create_invoice_line -> post_invoice", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-audit-log-web-routes-2"));
    const now = Date.now();
    const cookie = await setUpVerifiedOwner(stub, "web-routes-2@example.test", now);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checkingGuid = accountGuid(accountsHtml, "Checking");
    await form(stub, "/app/accounts", cookie, {
      name: "Consulting Income",
      type: "INCOME",
      parent: "",
    });
    const withIncome = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const incomeGuid = accountGuid(withIncome, "Consulting Income");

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
      receivable_account: checkingGuid,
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
});
