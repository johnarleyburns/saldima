// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import type { SimplefinTransaction } from "@saldima/importers";
import {
  expectMatchesContract,
  expectMatchesContractError,
  FakeSimplefin,
} from "@saldima/testkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  accountGuid,
  claimAndLink,
  form,
  request,
  setupTenant,
} from "./bank-helpers.ts";
import {
  type BookStubLike,
  mintAccessTokenForExistingOwner,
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

interface SqlStateLike {
  storage: { sql: { exec(query: string, ...bindings: unknown[]): unknown } };
}

const DAY = 86400;
const day = (daysAgo: number) =>
  new Date(Date.now() - daysAgo * DAY * 1000).toISOString().slice(0, 10);

describe("MCP bank review tools", () => {
  let originalFetch: typeof fetch;
  let fake: FakeSimplefin;
  let bankRequests: number;
  const failingHosts = new Set<string>();

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fake = new FakeSimplefin();
    bankRequests = 0;
    failingHosts.clear();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/accounts")) bankRequests += 1;
      if (failingHosts.has(url.host)) return new Response("down", { status: 503 });
      return fake.fetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function bank(id: string, transactions: SimplefinTransaction[]) {
    return [{ id, name: `Bank ${id}`, balance: "0.00", transactions }];
  }

  const bought = (
    id: string,
    daysAgo: number,
    amount: string,
    description: string,
  ) => ({
    id,
    posted: Math.floor(Date.now() / 1000) - daysAgo * DAY,
    amount,
    description,
  });

  async function book(tenant: string, transactions: SimplefinTransaction[]) {
    const stub = env.BOOK.get(env.BOOK.idFromName(tenant));
    const { cookie, checking } = await setupTenant(stub, Date.now());
    const { linkId, accessUrl } = await claimAndLink(
      stub,
      cookie,
      fake,
      checking,
      bank("one", transactions),
    );
    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const token = await mintAccessTokenForExistingOwner(stub, cookie);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const response = await request(stub, "/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const { result } = (await response.json()) as {
        // biome-ignore lint/suspicious/noExplicitAny: each tool's shape differs; the contract checks it.
        result: { structuredContent: any; isError?: true };
      };
      return result;
    };
    return {
      stub,
      cookie,
      checking,
      linkId,
      accessUrl,
      supplies: accountGuid(accounts, "Rent"),
      /** A successful call, checked against the contract. */
      ok: async (name: string, args: Record<string, unknown> = {}) => {
        const result = await call(name, args);
        expect(
          result.isError,
          JSON.stringify(result.structuredContent),
        ).toBeUndefined();
        expectMatchesContract(name, result.structuredContent);
        return result.structuredContent;
      },
      /** A refused call's error, checked against the contract. */
      refused: async (name: string, args: Record<string, unknown> = {}) => {
        const result = await call(name, args);
        expect(result.isError, JSON.stringify(result.structuredContent)).toBe(true);
        expectMatchesContractError(result.structuredContent);
        return result.structuredContent.error;
      },
      sql: (query: string, ...bindings: unknown[]) =>
        runInDurableObject(
          stub as unknown as Parameters<typeof runInDurableObject>[0],
          (_instance: unknown, state: unknown) => {
            (state as SqlStateLike).storage.sql.exec(query, ...bindings);
          },
        ),
      journalCount: async (text: string) =>
        (
          await (await request(stub, "/app/journal", { headers: { cookie } })).text()
        ).split(text).length - 1,
      byHand: async (description: string, daysAgo: number, amount: string) => {
        const other = accountGuid(accounts, "Rent");
        const response = await form(stub, "/app/journal", cookie, {
          date: day(daysAgo),
          description,
          "split-account-0": checking,
          "split-amount-0": amount,
          "split-account-1": other,
          "split-amount-1": amount.startsWith("-") ? amount.slice(1) : `-${amount}`,
        });
        expect(response.status).toBe(302);
      },
    };
  }

  it("refreshes, lists and pages through what waits for review", async () => {
    const t = await book("tenant-mcp-bank-list", [
      bought("a", 1, "-46.20", "QUICK STOP FUEL"),
      bought("b", 2, "-84.17", "HARBOR OFFICE"),
      bought("c", 2, "-12.00", "PARKING"),
    ]);
    const before = (await t.ok("list_bank_links")).links;
    expect(before).toMatchObject([
      { id: t.linkId, account_id: t.checking, last_synced_at: null, pending: 0 },
    ]);
    expect(await t.ok("sync_bank_links")).toEqual({
      results: [{ link_id: t.linkId, status: "synced", new: 3, message: null }],
      pending: 3,
    });
    expect((await t.ok("list_bank_links")).links[0]).toMatchObject({ pending: 3 });

    const first = await t.ok("list_pending_bank_transactions", { limit: 2 });
    expect(first.total).toBe(3);
    expect(first.items[0].description).toBe("QUICK STOP FUEL");
    expect(first.items[0].amount).toBe("-46.20");
    const second = await t.ok("list_pending_bank_transactions", {
      limit: 2,
      cursor: first.next_cursor,
    });
    expect(second.next_cursor).toBeNull();
    expect(
      [...first.items, ...second.items].map((item) => item.description).sort(),
    ).toEqual(["HARBOR OFFICE", "PARKING", "QUICK STOP FUEL"]);

    // Posting nothing: the book itself is untouched by a refresh.
    expect(await t.journalCount("QUICK STOP FUEL")).toBe(0);
  });

  it("suggests an account from history and points at a likely match, never at one tied to another bank row", async () => {
    const t = await book("tenant-mcp-bank-hints", [
      bought("fuel-1", 20, "-46.20", "QUICK STOP FUEL"),
    ]);
    await t.byHand("Paper and pens", 3, "-84.17");
    await t.ok("sync_bank_links");
    const [fuel] = (await t.ok("list_pending_bank_transactions")).items;
    expect(fuel).toMatchObject({ possible_match: null });
    await t.ok("commit_pending_bank_transactions", {
      items: [{ id: fuel.id, action: "import", account_id: t.supplies }],
    });

    fake.setAccounts(
      t.accessUrl,
      bank("one", [
        bought("fuel-2", 19, "-46.20", "QUICK STOP FUEL"),
        bought("office", 2, "-84.17", "HARBOR OFFICE"),
      ]),
    );
    await t.sql(
      "UPDATE gcw_bank_links SET last_checked_at = NULL, last_synced_at = NULL",
    );
    await t.ok("sync_bank_links");
    const { items } = await t.ok("list_pending_bank_transactions");
    const find = (text: string) =>
      items.find((item: { description: string }) => item.description === text);
    // Same amount one day apart, but the first is known to be its own purchase.
    expect(find("QUICK STOP FUEL")).toMatchObject({
      suggestion: { account_id: t.supplies, source: "history" },
      possible_match: null,
    });
    expect(find("HARBOR OFFICE").possible_match).toMatchObject({
      description: "Paper and pens",
      date: day(3),
      has_receipt: false,
    });
  });

  it("keeps going when one bank fails, waits 15 minutes only after a success", async () => {
    const t = await book("tenant-mcp-bank-throttle", [bought("a", 1, "-5.00", "ONE")]);
    const second = await claimAndLink(
      t.stub,
      t.cookie,
      fake,
      t.checking,
      bank("two", [bought("a", 1, "-6.00", "TWO")]),
    );
    const secondHost = new URL(second.accessUrl).host;
    failingHosts.add(new URL(t.accessUrl).host);

    const first = await t.ok("sync_bank_links");
    expect(first.results).toMatchObject([
      { link_id: t.linkId, status: "failed", new: 0 },
      { link_id: second.linkId, status: "synced", new: 1 },
    ]);
    expect(first.results[0].message).toMatch(/try again/i);
    expect(first.pending).toBe(1);

    // The failed one is retried at once; the good one makes no request.
    failingHosts.clear();
    failingHosts.add(secondHost);
    bankRequests = 0;
    const retry = await t.ok("sync_bank_links");
    expect(retry.results).toMatchObject([
      { status: "synced", new: 1 },
      { status: "skipped_recent", new: 0 },
    ]);
    expect(bankRequests).toBeGreaterThan(0);

    bankRequests = 0;
    const third = await t.ok("sync_bank_links", { link_ids: [t.linkId] });
    expect(third.results).toMatchObject([{ status: "skipped_recent" }]);
    expect(bankRequests).toBe(0);
    expect(third.pending).toBe(2);

    expect(
      await t.refused("sync_bank_links", { link_ids: ["f".repeat(32)] }),
    ).toMatchObject({ code: "not_found", retryable: false });
  });

  it("does not ask again after a refresh that found nothing new", async () => {
    const t = await book("tenant-mcp-bank-empty", []);
    expect((await t.ok("sync_bank_links")).results[0].status).toBe("synced");
    expect((await t.ok("sync_bank_links")).results[0].status).toBe("skipped_recent");
    expect((await t.ok("list_bank_links")).links[0].last_synced_at).not.toBeNull();
  });

  it("imports, matches, skips and restores", async () => {
    const t = await book("tenant-mcp-bank-commit", [
      bought("import", 1, "-46.20", "FUEL"),
      bought("match", 2, "-84.17", "HARBOR OFFICE"),
      bought("skip", 3, "-1.00", "TRANSFER"),
    ]);
    await t.byHand("Paper and pens", 3, "-84.17");
    await t.ok("sync_bank_links");
    const { items } = await t.ok("list_pending_bank_transactions");
    const id = (text: string): string =>
      items.find((item: { description: string }) => item.description === text).id;
    const paper = items.find(
      (item: { description: string }) => item.description === "HARBOR OFFICE",
    ).possible_match.transaction_id;
    const request3 = {
      items: [
        { id: id("FUEL"), action: "import", account_id: t.supplies },
        { id: id("HARBOR OFFICE"), action: "match", transaction_id: paper },
        { id: id("TRANSFER"), action: "skip" },
      ],
    };

    const preview = await t.ok("commit_pending_bank_transactions", {
      ...request3,
      dry_run: true,
    });
    expect(preview).toMatchObject({
      dry_run: true,
      pending: 3,
      results: [{ status: "imported", transaction_id: null }, {}, {}],
    });
    expect(await t.journalCount("FUEL")).toBe(0);
    expect((await t.ok("list_pending_bank_transactions")).total).toBe(3);

    const done = await t.ok("commit_pending_bank_transactions", request3);
    expect(done).toMatchObject({
      dry_run: false,
      pending: 0,
      results: [
        { status: "imported" },
        { status: "matched", transaction_id: paper },
        { status: "skipped", transaction_id: null },
      ],
    });
    expect(await t.journalCount("FUEL")).toBe(1);
    // Matching posted nothing.
    expect(await t.journalCount("HARBOR OFFICE")).toBe(0);

    // A phone that lost the reply asks again and gets the same answer.
    const again = await t.ok("commit_pending_bank_transactions", request3);
    expect(again.results).toEqual(
      done.results.map((result: object) => ({ ...result, status: "already_done" })),
    );
    expect(await t.journalCount("FUEL")).toBe(1);

    const skipped = await t.ok("list_pending_bank_transactions", { status: "skipped" });
    expect(skipped.items).toMatchObject([{ description: "TRANSFER" }]);
    expect(
      await t.ok("commit_pending_bank_transactions", {
        items: [{ id: id("TRANSFER"), action: "restore" }],
      }),
    ).toMatchObject({ pending: 1, results: [{ status: "restored" }] });
  });

  it("writes nothing at all when one item is wrong", async () => {
    const t = await book("tenant-mcp-bank-atomic", [
      bought("a", 1, "-46.20", "FUEL"),
      bought("b", 2, "-84.17", "HARBOR OFFICE"),
      bought("c", 3, "-9.99", "STREAMING"),
    ]);
    await t.byHand("Paper and pens", 3, "-84.17");
    await t.ok("sync_bank_links");
    const { items } = await t.ok("list_pending_bank_transactions");
    const byName = Object.fromEntries(
      items.map((item: { description: string }) => [item.description, item]),
    );
    const good = [
      { id: byName.FUEL.id, action: "import", account_id: t.supplies },
      { id: byName.STREAMING.id, action: "skip" },
    ];
    const paper = byName["HARBOR OFFICE"].possible_match.transaction_id;
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ id: byName["HARBOR OFFICE"].id, action: "import" }, "invalid_argument"],
      [
        { id: byName["HARBOR OFFICE"].id, action: "import", account_id: t.checking },
        "invalid_argument",
      ],
      [
        {
          id: byName["HARBOR OFFICE"].id,
          action: "import",
          account_id: "f".repeat(32),
        },
        "not_found",
      ],
      [
        {
          id: byName["HARBOR OFFICE"].id,
          action: "match",
          transaction_id: "f".repeat(32),
        },
        "not_found",
      ],
      [{ id: "f".repeat(32), action: "skip" }, "not_found"],
      [{ id: byName.FUEL.id, action: "skip" }, "invalid_argument"],
      [{ id: byName["HARBOR OFFICE"].id, action: "delete" }, "invalid_argument"],
    ];
    for (const [item, code] of bad) {
      expect(
        await t.refused("commit_pending_bank_transactions", { items: [...good, item] }),
        JSON.stringify(item),
      ).toMatchObject({ code });
    }
    // Matching a transaction for a different amount.
    expect(
      await t.refused("commit_pending_bank_transactions", {
        items: [
          { id: byName.STREAMING.id, action: "skip" },
          { id: byName.FUEL.id, action: "match", transaction_id: paper },
        ],
      }),
    ).toMatchObject({ code: "conflict" });
    expect((await t.ok("list_pending_bank_transactions")).total).toBe(3);
    expect(await t.journalCount("FUEL")).toBe(0);
  });

  it("empties a link's queue when it is unlinked", async () => {
    const t = await book("tenant-mcp-bank-unlink", [bought("a", 1, "-5.00", "ONE")]);
    await t.ok("sync_bank_links");
    await form(t.stub, `/app/settings/bank-accounts/${t.linkId}/delete`, t.cookie, {});
    expect(await t.ok("list_pending_bank_transactions")).toEqual({
      items: [],
      total: 0,
      next_cursor: null,
    });
    expect(await t.ok("sync_bank_links")).toEqual({ results: [], pending: 0 });
  });
});
