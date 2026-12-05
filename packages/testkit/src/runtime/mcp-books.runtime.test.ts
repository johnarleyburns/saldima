// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  type BookStubLike,
  mintAccessToken,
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

async function callToolExpectingError(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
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
  expect(body.result.isError).toBe(true);
  return body.result.content[0]?.text ?? "";
}

async function toolsList(
  stub: BookStubLike,
  accessToken: string,
): Promise<Array<{ name: string }>> {
  const response = await request(stub, "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const body = (await response.json()) as {
    result: { tools: Array<{ name: string }> };
  };
  return body.result.tools;
}

describe("MCP book-switching tools (workerd)", () => {
  it("gives each MCP session its own book, independent of another session for the same owner", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-books-sessions"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const sessionA = await mintAccessTokenForExistingOwner(stub, cookie);
    const sessionB = await mintAccessTokenForExistingOwner(stub, cookie);

    // Both sessions start on the tenant's one (default) book.
    const initialListA = await callTool(stub, sessionA, "list_books");
    expect(initialListA.books).toHaveLength(1);
    expect(initialListA.books[0]).toMatchObject({ name: "My book", active: true });

    const accountsBeforeA = await callTool(stub, sessionA, "list_accounts");
    expect(accountsBeforeA.accounts.map((a: { name: string }) => a.name)).toContain(
      "Savings",
    );

    // Session A creates a second book -- this does not switch to it.
    const created = await callTool(stub, sessionA, "create_book", {
      name: "Acme Ltd",
      template: "small-business",
      currency: "EUR",
    });
    expect(created).toMatchObject({
      name: "Acme Ltd",
      template_id: "small-business",
      template: "Small business",
      currency: "EUR",
      dry_run: false,
    });
    expect(created.book_id).toMatch(/^[0-9a-f]{32}$/);

    const accountsAfterCreateA = await callTool(stub, sessionA, "list_accounts");
    expect(
      accountsAfterCreateA.accounts.map((a: { name: string }) => a.name),
    ).toContain("Savings");

    const listAfterCreateA = await callTool(stub, sessionA, "list_books");
    expect(listAfterCreateA.books).toHaveLength(2);
    expect(
      listAfterCreateA.books.find((b: { active: boolean }) => b.active)?.name,
    ).toBe("My book");

    // dry_run validates and previews without creating anything.
    const dryRun = await callTool(stub, sessionA, "create_book", {
      name: "Should not exist",
      dry_run: true,
    });
    expect(dryRun).toMatchObject({ name: "Should not exist", dry_run: true });
    expect(dryRun.book_id).toBeUndefined();
    expect((await callTool(stub, sessionA, "list_books")).books).toHaveLength(2);

    // Session A switches to the new book: every subsequent tool call in
    // *this* session now operates on it.
    const switched = await callTool(stub, sessionA, "switch_book", {
      book_id: created.book_id,
    });
    expect(switched).toMatchObject({ book_id: created.book_id, name: "Acme Ltd" });

    const accountsAfterSwitchA = await callTool(stub, sessionA, "list_accounts");
    const namesAfterSwitchA = accountsAfterSwitchA.accounts.map(
      (a: { name: string }) => a.name,
    );
    expect(namesAfterSwitchA).toContain("Business Checking");
    expect(namesAfterSwitchA).not.toContain("Savings");

    const listAfterSwitchA = await callTool(stub, sessionA, "list_books");
    expect(
      listAfterSwitchA.books.find((b: { active: boolean }) => b.active)?.name,
    ).toBe("Acme Ltd");

    // Session B -- a wholly separate access token for the same owner -- is
    // completely untouched by A's switch.
    const accountsB = await callTool(stub, sessionB, "list_accounts");
    const namesB = accountsB.accounts.map((a: { name: string }) => a.name);
    expect(namesB).toContain("Savings");
    expect(namesB).not.toContain("Business Checking");

    const listBooksB = await callTool(stub, sessionB, "list_books");
    expect(listBooksB.books.find((b: { active: boolean }) => b.active)?.name).toBe(
      "My book",
    );

    // switch_book rejects an unknown book id and changes nothing.
    const badSwitch = await callToolExpectingError(stub, sessionA, "switch_book", {
      book_id: "not-a-real-book",
    });
    expect(badSwitch).toContain("unknown book_id");
    const stillSwitchedA = await callTool(stub, sessionA, "list_accounts");
    expect(stillSwitchedA.accounts.map((a: { name: string }) => a.name)).toContain(
      "Business Checking",
    );
  });

  it("scopes list_books (and every book a token can see) to that token's own tenant", async () => {
    const stubA = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-books-tenant-a"));
    const stubB = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-books-tenant-b"));
    const tokenA = await mintAccessToken(stubA, "owner-a@example.test", Date.now());
    const tokenB = await mintAccessToken(stubB, "owner-b@example.test", Date.now());

    await callTool(stubA, tokenA, "create_book", { name: "Tenant A Co" });
    const listA = await callTool(stubA, tokenA, "list_books");
    expect(listA.books.map((b: { name: string }) => b.name)).toContain("Tenant A Co");

    const listB = await callTool(stubB, tokenB, "list_books");
    expect(listB.books).toHaveLength(1);
    expect(listB.books.map((b: { name: string }) => b.name)).not.toContain(
      "Tenant A Co",
    );

    // Tenant A's token is meaningless against tenant B's Durable Object --
    // a fresh DO's gcw_oauth_tokens has never seen that token's hash.
    const crossTenant = await request(stubB, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_books", arguments: {} },
      }),
    });
    expect(crossTenant.status).toBe(401);
  });

  it("advertises list_books/create_book/switch_book but never a delete_book tool", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-books-no-delete"));
    const accessToken = await mintAccessToken(stub, "owner@example.test", Date.now());
    const names = (await toolsList(stub, accessToken)).map((tool) => tool.name);
    expect(names).toContain("list_books");
    expect(names).toContain("create_book");
    expect(names).toContain("switch_book");
    expect(names).not.toContain("delete_book");
  });
});
