// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { FakeSimplefin } from "@saldima/testkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tenantGatewayClientId } from "../../../../apps/web/src/mcp-gateway-shared.ts";
import { companionContract } from "../companion-contract.ts";
import { accountGuid, form, request, setupTenant } from "./bank-helpers.ts";
import { mcpClient } from "./mcp-client.ts";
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
  storage: {
    sql: { exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] } };
  };
}

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const image = { mime_type: "image/png", data_base64: PNG };
const key = (name: string) => `key-${name}-0123456789abcdef`;

async function book(tenant: string) {
  const stub = env.BOOK.get(env.BOOK.idFromName(tenant));
  const { cookie, checking } = await setupTenant(stub, Date.now());
  const accounts = await (
    await request(stub, "/app/accounts", { headers: { cookie } })
  ).text();
  // As the server reads it, with sealed text opened.
  const sql = (query: string, ...bindings: unknown[]) =>
    runInDurableObject(
      stub as unknown as Parameters<typeof runInDurableObject>[0],
      (instance: unknown) =>
        (instance as SqlStateLike["storage"]).sql.exec(query, ...bindings).toArray(),
    ) as Promise<Array<Record<string, unknown>>>;
  const assistantToken = await mintAccessTokenForExistingOwner(stub, cookie);
  const appToken = await mintAccessTokenForExistingOwner(stub, cookie);
  // Shortcut: the real sign-in is covered by mcp-app-signin.runtime.test.ts.
  await sql(
    `UPDATE gcw_oauth_tokens SET client_id = ?
     WHERE rowid = (SELECT MAX(rowid) FROM gcw_oauth_tokens)`,
    tenantGatewayClientId("saldima-ios"),
  );
  return {
    stub,
    cookie,
    checking,
    rent: accountGuid(accounts, "Rent"),
    sql,
    tokens: { app: appToken, assistant: assistantToken },
    assistant: mcpClient(stub, assistantToken),
    ...mcpClient(stub, appToken),
  };
}

type Book = Awaited<ReturnType<typeof book>>;

const expense = (t: Book, name: string, more: Record<string, unknown> = {}) => ({
  idempotency_key: key(name),
  image,
  date: "2026-01-05",
  description: "Harbor Office Supply",
  amount: "31.08",
  expense_account_id: t.rent,
  payment_account_id: t.checking,
  ...more,
});

const activity = async (t: Book) =>
  (await t.ok("get_account_activity", { account_id: t.checking })).entries;

interface BucketLike {
  put(...args: unknown[]): Promise<unknown>;
  list(options: { prefix: string }): Promise<{ objects: Array<{ key: string }> }>;
}

const bucket = () => (env as unknown as { R2: BucketLike }).R2;

async function receiptCount(): Promise<number> {
  const { objects } = await bucket().list({ prefix: "tenants/" });
  return objects.filter((object) => object.key.includes("/receipts/")).length;
}

describe("app-only tools", () => {
  const appTools = companionContract.tools.filter((tool) => tool.visibility === "app");

  it("are listed for, and answer, the Saldima app alone", async () => {
    const t = await book("tenant-app-only");
    const list = async (token: string) => {
      const response = await request(t.stub, "/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const body = (await response.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      return body.result.tools.map((tool) => tool.name);
    };
    const live = await list(t.tokens.app);
    const seen = await list(t.tokens.assistant);
    expect(live).toContain("create_receipt");
    expect(live).toEqual(expect.arrayContaining(seen));
    for (const tool of appTools) expect(seen).not.toContain(tool.name);

    // Guessing the name does not help.
    for (const name of [
      "create_receipt",
      "claim_simplefin_token",
      "delete_bank_link",
    ]) {
      expect(await t.assistant.refused(name, expense(t, "guess"))).toMatchObject({
        code: "app_only",
      });
    }
    expect(await activity(t)).toEqual([]);
  });
});

describe("receipts from the app", () => {
  it("posts one expense for one key, however often or at once it is sent", async () => {
    const t = await book("tenant-app-receipt");
    const [first, second] = await Promise.all([
      t.ok("create_receipt", expense(t, "one")),
      t.ok("create_receipt", expense(t, "one")),
    ]);
    expect(second).toEqual(first);
    expect(await t.ok("create_receipt", expense(t, "one"))).toEqual(first);
    const entries = await activity(t);
    expect(entries).toMatchObject([
      {
        transaction_id: first.transaction_id,
        amount: "-31.08",
        has_receipt: true,
        counter_account: { id: t.rent },
      },
    ]);
    await t.ok("create_receipt", expense(t, "two"));
    expect(await activity(t)).toHaveLength(2);

    // A day later the key is forgotten.
    await t.sql(
      "UPDATE gcw_idempotency SET created_at = ?",
      new Date(Date.now() - 25 * 3600_000).toISOString(),
    );
    await t.ok("create_receipt", expense(t, "one"));
    expect(await activity(t)).toHaveLength(3);
  });

  it("refuses a bad photo or account and keeps nothing", async () => {
    const t = await book("tenant-app-receipt-bad");
    const [assets] = (await t.ok("get_overview")).accounts.filter(
      (account: { placeholder: boolean }) => account.placeholder,
    );
    const before = await receiptCount();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ image: { ...image, mime_type: "image/jpeg" } }, "invalid_argument"],
      [{ image: { ...image, data_base64: "not base64!" } }, "invalid_argument"],
      [
        { image: { ...image, data_base64: "A".repeat(4 * 1024 * 1024 * 2) } },
        "too_large",
      ],
      [{ image: undefined }, "invalid_argument"],
      [{ amount: "0.00" }, "invalid_argument"],
      [{ amount: "-5" }, "invalid_argument"],
      [{ date: "2026-02-30" }, "invalid_argument"],
      [{ description: "   " }, "invalid_argument"],
      [{ expense_account_id: t.checking }, "invalid_argument"],
      [{ expense_account_id: "f".repeat(32) }, "not_found"],
      ...(assets
        ? [
            [{ expense_account_id: assets.id }, "invalid_argument"] as [
              Record<string, unknown>,
              string,
            ],
          ]
        : []),
    ];
    for (const [change, code] of cases) {
      expect(
        await t.refused("create_receipt", expense(t, "bad", change)),
        JSON.stringify(change).slice(0, 80),
      ).toMatchObject({ code });
    }
    expect(await activity(t)).toEqual([]);
    expect(await receiptCount()).toBe(before);
    // None of those failures used the key up.
    await t.ok("create_receipt", expense(t, "bad"));
    expect(await activity(t)).toHaveLength(1);
  });

  it("deletes the photo again when the book cannot be saved", async () => {
    const t = await book("tenant-app-receipt-save");
    const before = await receiptCount();
    const put = bucket().put.bind(bucket());
    const broken = vi
      .spyOn(bucket(), "put")
      .mockImplementation((...args: unknown[]) => {
        if (!String(args[0]).includes("/receipts/")) {
          return Promise.reject(new Error("storage is down"));
        }
        return put(...args);
      });
    const failed = await t.call("create_receipt", expense(t, "save"));
    const intercepted = broken.mock.calls.length > 0;
    broken.mockRestore();
    if (intercepted) {
      expect(failed.isError).toBe(true);
      expect(await receiptCount()).toBe(before);
      expect(await activity(t)).toEqual([]);
    }
    expect(intercepted).toBe(true);
  });

  it("previews without posting and points at what may already record it", async () => {
    const t = await book("tenant-app-receipt-preview");
    for (const [date, description, amount] of [
      ["2026-01-08", "Card payment", "-31.08"],
      ["2026-01-04", "HARBOR OFFICE 0231", "-31.08"],
      ["2026-01-05", "Something else", "-31.09"],
      ["2026-01-12", "Too late", "-31.08"],
    ] as const) {
      await form(t.stub, "/app/journal", t.cookie, {
        date,
        description,
        "split-account-0": t.checking,
        "split-amount-0": amount,
        "split-account-1": t.rent,
        "split-amount-1": amount.slice(1),
      });
    }
    const preview = await t.ok(
      "create_receipt",
      expense(t, "preview", { image: undefined, dry_run: true }),
    );
    expect(preview).toMatchObject({ transaction_id: null, dry_run: true });
    expect(
      preview.possible_matches.map(
        (match: { description: string }) => match.description,
      ),
    ).toEqual(["HARBOR OFFICE 0231", "Card payment"]);
    expect(await activity(t)).toHaveLength(4);
  });

  it("attaches to a transaction once, and replaces only when asked", async () => {
    const t = await book("tenant-app-attach");
    await form(t.stub, "/app/journal", t.cookie, {
      date: "2026-01-04",
      description: "HARBOR OFFICE",
      "split-account-0": t.checking,
      "split-amount-0": "-31.08",
      "split-account-1": t.rent,
      "split-amount-1": "31.08",
    });
    const [entry] = await activity(t);
    const attach = (name: string, more: Record<string, unknown> = {}) => ({
      idempotency_key: key(name),
      transaction_id: entry.transaction_id,
      image,
      ...more,
    });
    const before = await receiptCount();
    const done = await t.ok("attach_receipt", attach("a"));
    expect(done).toEqual({ transaction_id: entry.transaction_id, replaced: false });
    expect(await t.ok("attach_receipt", attach("a"))).toEqual(done);
    expect(await receiptCount()).toBe(before + 1);
    expect(await t.refused("attach_receipt", attach("b"))).toMatchObject({
      code: "conflict",
    });
    expect(await t.ok("attach_receipt", attach("b", { replace: true }))).toMatchObject({
      replaced: true,
    });
    // The old photo is gone, the new one is readable, nothing new was posted.
    expect(await receiptCount()).toBe(before + 1);
    await t.ok("get_receipt", { transaction_id: entry.transaction_id });
    expect(await activity(t)).toHaveLength(1);
    expect(
      await t.refused(
        "attach_receipt",
        attach("c", { transaction_id: "f".repeat(32) }),
      ),
    ).toMatchObject({ code: "not_found" });
  });
});

describe("connecting a bank from the app", () => {
  let originalFetch: typeof fetch;
  let fake: FakeSimplefin;
  let down: boolean;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fake = new FakeSimplefin();
    down = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (down && url.includes("/accounts")) return new Response("", { status: 503 });
      return fake.fetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const accounts = () => [
    {
      id: "acct-1",
      name: "Business Checking 4417",
      balance: "0.00",
      transactions: [
        {
          id: "t1",
          posted: Math.floor(Date.now() / 1000) - 86400,
          amount: "-5.00",
          description: "COFFEE",
        },
        {
          id: "t2",
          posted: Math.floor(Date.now() / 1000) - 86400,
          amount: "-6.00",
          description: "TEA",
        },
      ],
    },
  ];

  it("claims, links, syncs and unlinks, naming the account itself", async () => {
    const t = await book("tenant-app-bank");
    const { setupToken } = fake.addConnection(accounts());
    const claimed = await t.ok("claim_simplefin_token", { setup_token: setupToken });
    expect(claimed.bank_accounts).toEqual([
      { simplefin_account_id: "acct-1", name: "Business Checking 4417", linked: false },
    ]);
    expect(
      claimed.eligible_accounts.map(
        (account: { account_id: string }) => account.account_id,
      ),
    ).toContain(t.checking);

    const link = {
      connection_id: claimed.connection_id,
      simplefin_account_id: "acct-1",
      account_id: t.checking,
    };
    expect(
      await t.refused("create_bank_link", { ...link, account_id: t.rent }),
    ).toMatchObject({ code: "invalid_argument" });
    expect(
      await t.refused("create_bank_link", { ...link, simplefin_account_id: "other" }),
    ).toMatchObject({ code: "not_found" });
    const { link_id } = await t.ok("create_bank_link", link);
    // Sent twice, linked once.
    expect(await t.ok("create_bank_link", link)).toEqual({ link_id });
    expect((await t.ok("list_bank_links")).links).toMatchObject([
      { id: link_id, bank_account_name: "Business Checking 4417" },
    ]);

    await t.ok("sync_bank_links");
    const { items } = await t.ok("list_pending_bank_transactions");
    await t.ok("commit_pending_bank_transactions", {
      items: [{ id: items[0].id, action: "import", account_id: t.rent }],
    });
    expect(await t.ok("delete_bank_link", { link_id })).toEqual({
      deleted: true,
      discarded_pending: 1,
    });
    expect((await t.ok("list_pending_bank_transactions")).total).toBe(0);
    expect(await activity(t)).toHaveLength(1);
    expect(await t.refused("delete_bank_link", { link_id })).toMatchObject({
      code: "not_found",
    });
  });

  it("picks a claim up again after a lost reply, but never reuses a spent token", async () => {
    const t = await book("tenant-app-bank-token");
    const { setupToken } = fake.addConnection(accounts());
    down = true;
    expect(
      await t.refused("claim_simplefin_token", { setup_token: setupToken }),
    ).toMatchObject({ code: "bank_unreachable", retryable: true });
    down = false;
    const claimed = await t.ok("claim_simplefin_token", { setup_token: setupToken });
    expect(await t.ok("claim_simplefin_token", { setup_token: setupToken })).toEqual(
      claimed,
    );
    await t.ok("create_bank_link", {
      connection_id: claimed.connection_id,
      simplefin_account_id: "acct-1",
      account_id: t.checking,
    });
    expect(
      await t.refused("claim_simplefin_token", { setup_token: setupToken }),
    ).toMatchObject({ code: "bank_token_used" });
    // Nor from another book.
    const other = await book("tenant-app-bank-token-other");
    expect(
      await other.refused("claim_simplefin_token", { setup_token: setupToken }),
    ).toMatchObject({ code: "bank_token_used" });
    expect(
      await other.refused("claim_simplefin_token", { setup_token: "bm90IGEgdXJs" }),
    ).toMatchObject({ code: "bank_token_used" });
  });

  it("never writes the token to a log or the audit trail", async () => {
    const t = await book("tenant-app-bank-secret");
    const { setupToken, accessUrl } = fake.addConnection(accounts());
    const written: string[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        written.push(args.map(String).join(" "));
      });
    }
    down = true;
    await t.refused("claim_simplefin_token", { setup_token: setupToken });
    down = false;
    await t.ok("claim_simplefin_token", { setup_token: setupToken });
    const stored = JSON.stringify([
      await t.sql("SELECT * FROM gcw_audit_log"),
      await t.sql("SELECT * FROM gcw_simplefin_connections"),
      written,
    ]);
    expect(stored).toContain("Connected SimpleFIN");
    for (const secret of [setupToken, atob(setupToken), accessUrl]) {
      expect(stored).not.toContain(secret);
    }
  });
});
