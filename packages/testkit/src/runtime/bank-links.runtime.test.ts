// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { fetchSimplefinAccounts, type SimplefinAccount } from "@saldima/importers";
import { FakeSimplefin } from "@saldima/testkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

const PASSWORD = "correct horse battery staple";

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing cookie");
  return header.split(";")[0] ?? "";
}

async function request(
  stub: { fetch(request: Request): Promise<Response> },
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return stub.fetch(
    new Request(`https://alice.localhost${path}`, {
      redirect: "manual",
      ...init,
      headers: {
        Origin: "https://alice.localhost",
        ...(init.headers ?? {}),
      },
    }),
  );
}

function form(
  stub: { fetch(request: Request): Promise<Response> },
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

async function setupTenant(stub: {
  fetch(request: Request): Promise<Response>;
}): Promise<{ cookie: string; checking: string }> {
  const setup = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "Bank Link Owner",
    email: "banklinks@example.test",
    password: PASSWORD,
    template: "small-business",
  });
  expect(setup.status).toBe(302);
  const cookie = cookieFrom(setup);
  const enrollment = await request(stub, "/app/security/totp", {
    headers: { cookie },
  });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await enrollment.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  await form(stub, "/app/security/totp", cookie, {
    code: await totpCode(secret, Date.now()),
  });
  const accounts = await request(stub, "/app/accounts", { headers: { cookie } });
  const html = await accounts.text();
  return { cookie, checking: accountGuid(html, "Business Checking") };
}

describe("SimpleFIN bank-account linking: claim and link flow", () => {
  let originalFetch: typeof fetch;
  let fake: FakeSimplefin;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fake = new FakeSimplefin();
    globalThis.fetch = fake.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("claims a setup token, lists the SimpleFIN account, links it, and can unlink it", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-claim"));
    const { cookie, checking } = await setupTenant(stub);

    const emptyList = await request(stub, "/app/settings/bank-accounts", {
      headers: { cookie },
    });
    expect(emptyList.status).toBe(200);
    expect(await emptyList.text()).toContain("Link a bank account");

    const { setupToken } = fake.addConnection([
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "500.00",
        transactions: [],
      },
    ]);

    const claimPage = await request(stub, "/app/settings/bank-accounts/new", {
      headers: { cookie },
    });
    expect(claimPage.status).toBe(200);
    expect(await claimPage.text()).toContain("Setup token");

    const claimed = await form(stub, "/app/settings/bank-accounts/new", cookie, {
      setup_token: setupToken,
    });
    expect(claimed.status).toBe(200);
    const claimedHtml = await claimed.text();
    expect(fake.claims).toHaveLength(1);
    expect(claimedHtml).toContain("Everyday Checking");
    expect(claimedHtml).toContain("Business Checking");

    const connectionId = /name="connection_id" value="([0-9a-f]{32})"/.exec(
      claimedHtml,
    )?.[1];
    const simplefinAccountId = /name="simplefin_account_id" value="([^"]+)"/.exec(
      claimedHtml,
    )?.[1];
    if (!connectionId || !simplefinAccountId) {
      throw new Error("missing claimed-connection fields in response");
    }

    const linked = await form(stub, "/app/settings/bank-accounts/new", cookie, {
      connection_id: connectionId,
      simplefin_account_id: simplefinAccountId,
      simplefin_account_name: "Everyday Checking",
      target_account: checking,
    });
    expect(linked.status).toBe(302);
    expect(linked.headers.get("location")).toBe("/app/settings/bank-accounts");

    const list = await request(stub, "/app/settings/bank-accounts", {
      headers: { cookie },
    });
    const listHtml = await list.text();
    expect(listHtml).toContain("Everyday Checking");
    expect(listHtml).toContain("Business Checking");
    expect(listHtml).toContain("Never");

    const linkId = /\/app\/settings\/bank-accounts\/([0-9a-f]{32})\/delete/.exec(
      listHtml,
    )?.[1];
    if (!linkId) throw new Error("missing link id in list page");

    const unlinked = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/delete`,
      cookie,
      {},
    );
    expect(unlinked.status).toBe(302);
    const afterUnlink = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    expect(afterUnlink).not.toContain("Everyday Checking");
  });

  it("refuses to claim the same setup token twice", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-double-claim"));
    const { cookie } = await setupTenant(stub);
    const { setupToken } = fake.addConnection([
      { id: "acct-1", name: "Checking", balance: "0.00", transactions: [] },
    ]);
    const claimed = await form(stub, "/app/settings/bank-accounts/new", cookie, {
      setup_token: setupToken,
    });
    expect(claimed.status).toBe(200);
    expect(await claimed.text()).toContain("Checking");

    const secondClaim = await form(stub, "/app/settings/bank-accounts/new", cookie, {
      setup_token: setupToken,
    });
    expect(secondClaim.status).toBe(200);
    expect(await secondClaim.text()).toContain("could not be claimed");
  });

  it("refuses to claim a setup token when there is no BANK account to link it to, so the one-time token is never wasted", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-no-targets"));
    const { cookie, checking } = await setupTenant(stub);
    const deleted = await form(stub, `/app/accounts/${checking}/delete`, cookie, {});
    expect(deleted.status).toBe(302);

    const newPage = await request(stub, "/app/settings/bank-accounts/new", {
      headers: { cookie },
    });
    expect(newPage.status).toBe(200);
    const newHtml = await newPage.text();
    expect(newHtml).toContain("Add a bank account first");
    expect(newHtml).not.toContain("Setup token");

    const { setupToken } = fake.addConnection([
      { id: "acct-1", name: "Checking", balance: "0.00", transactions: [] },
    ]);
    const claimed = await form(stub, "/app/settings/bank-accounts/new", cookie, {
      setup_token: setupToken,
    });
    expect(claimed.status).toBe(200);
    expect(await claimed.text()).toContain("Add a bank account first");
    expect(fake.claims).toHaveLength(0);
  });

  it("surfaces SimpleFIN's real failure detail when listing accounts fails after a successful claim, instead of a generic swallowed message", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-accounts-fail"));
    const { cookie } = await setupTenant(stub);
    const { setupToken } = fake.addConnection([
      { id: "acct-1", name: "Checking", balance: "0.00", transactions: [] },
    ]);
    fake.faults.failNext("simplefin.accounts", new Error("ECONNRESET"));

    const claimed = await form(stub, "/app/settings/bank-accounts/new", cookie, {
      setup_token: setupToken,
    });
    expect(claimed.status).toBe(200);
    const html = await claimed.text();
    expect(html).toContain("ECONNRESET");
    expect(fake.claims).toHaveLength(1);
  });

  it("rejects a target account that is not a BANK-type account", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-non-bank"));
    const { cookie } = await setupTenant(stub);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const sales = accountGuid(accountsHtml, "Sales");
    const { setupToken } = fake.addConnection([
      { id: "acct-1", name: "Checking", balance: "0.00", transactions: [] },
    ]);
    const claimed = await form(stub, "/app/settings/bank-accounts/new", cookie, {
      setup_token: setupToken,
    });
    const claimedHtml = await claimed.text();
    const connectionId = /name="connection_id" value="([0-9a-f]{32})"/.exec(
      claimedHtml,
    )?.[1];
    if (!connectionId) throw new Error("missing connection id");

    const linked = await form(stub, "/app/settings/bank-accounts/new", cookie, {
      connection_id: connectionId,
      simplefin_account_id: "acct-1",
      simplefin_account_name: "Checking",
      target_account: sales,
    });
    expect(linked.status).toBe(200);
    expect(await linked.text()).toContain("Choose a bank account");

    const list = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    expect(list).not.toContain("Checking");
  });
});

async function claimAndLink(
  stub: { fetch(request: Request): Promise<Response> },
  cookie: string,
  fake: FakeSimplefin,
  targetGuid: string,
  simplefinAccounts: SimplefinAccount[],
): Promise<{ linkId: string; accessUrl: string }> {
  const { setupToken, accessUrl } = fake.addConnection(simplefinAccounts);
  const claimed = await form(stub, "/app/settings/bank-accounts/new", cookie, {
    setup_token: setupToken,
  });
  const claimedHtml = await claimed.text();
  const connectionId = /name="connection_id" value="([0-9a-f]{32})"/.exec(
    claimedHtml,
  )?.[1];
  const simplefinAccountId = /name="simplefin_account_id" value="([^"]+)"/.exec(
    claimedHtml,
  )?.[1];
  if (!connectionId || !simplefinAccountId) {
    throw new Error("missing claimed-connection fields in response");
  }
  const linked = await form(stub, "/app/settings/bank-accounts/new", cookie, {
    connection_id: connectionId,
    simplefin_account_id: simplefinAccountId,
    simplefin_account_name: simplefinAccounts[0]?.name ?? "",
    target_account: targetGuid,
  });
  if (linked.status !== 302) throw new Error("linking the account failed");
  const listHtml = await (
    await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
  ).text();
  const linkId = /\/app\/settings\/bank-accounts\/([0-9a-f]{32})\/delete/.exec(
    listHtml,
  )?.[1];
  if (!linkId) throw new Error("missing link id in list page");
  return { linkId, accessUrl };
}

describe("SimpleFIN bank-account linking: sync now", () => {
  let originalFetch: typeof fetch;
  let fake: FakeSimplefin;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fake = new FakeSimplefin();
    globalThis.fetch = fake.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("syncs onto the real import mapping screen, skips pending rows, and commits a correctly-mapped transaction", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-sync"));
    const { cookie, checking } = await setupTenant(stub);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const sales = accountGuid(accountsHtml, "Sales");

    // Recent-relative-to-now, not a fixed historical epoch: a real sync
    // now always sends a `start-date` (see `SIMPLEFIN_FIRST_SYNC_LOOKBACK_
    // SECONDS` in book.ts), which the fake enforces for real, so a fixed
    // timestamp from the past would eventually fall outside that window
    // and silently stop being returned.
    const postedRecently = Math.floor(Date.now() / 1000) - 3 * 86400;
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "500.00",
        transactions: [
          {
            id: "txn-1",
            posted: postedRecently,
            amount: "-42.50",
            description: "Coffee shop",
          },
          {
            id: "txn-pending",
            posted: 0,
            amount: "-5.00",
            description: "Pending charge",
          },
        ],
      },
    ]);

    const synced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    expect(synced.status).toBe(302);
    const location = synced.headers.get("location") ?? "";
    expect(location).toMatch(/^\/app\/import\/transactions\/[0-9a-f]{32}$/);

    const mapping = await request(stub, location, { headers: { cookie } });
    expect(mapping.status).toBe(200);
    const mappingHtml = await mapping.text();
    expect(mappingHtml).toContain("Coffee shop");
    expect(mappingHtml).not.toContain("Pending charge");
    expect(mappingHtml).toContain("SIMPLEFIN");

    const committed = await form(stub, location, cookie, {
      default_account: sales,
      category_0: sales,
    });
    expect(committed.status).toBe(302);
    expect(committed.headers.get("location")).toBe("/app/journal");

    const journalHtml = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(journalHtml).toContain("Coffee shop");
    const reportsHtml = await (
      await request(stub, "/app/reports/trial-balance", { headers: { cookie } })
    ).text();
    expect(reportsHtml).toContain("42.50");

    const listHtml = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    expect(listHtml).not.toContain("Never");
  });

  it("real bug repro: a first sync without an explicit start-date returns 0 transactions for an account with real history; with the fix it does not", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-zero-tx-bug"));
    const { cookie, checking } = await setupTenant(stub);
    const historied = Math.floor(Date.now() / 1000) - 10 * 86400;
    const { setupToken, accessUrl } = fake.addConnection([
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "500.00",
        transactions: [
          {
            id: "txn-1",
            posted: historied,
            amount: "-42.50",
            description: "Coffee shop",
          },
        ],
      },
    ]);

    // The bug this test guards against: the real production code used to
    // call `fetchSimplefinAccounts(fetchImpl, accessUrl)` with no third
    // argument at all, which this fake models faithfully (see
    // fake-simplefin.ts) as a real SimpleFIN bridge: no `start-date` means
    // no transaction history back, even though the account has real
    // history. Confirm that's still true of the raw library call (the
    // fake's own fidelity)...
    const withoutStartDate = await fetchSimplefinAccounts(fake.fetch, accessUrl);
    expect(withoutStartDate[0]?.transactions).toEqual([]);

    // ...then confirm the real web route no longer makes that call: it
    // always sends a start-date now, so a real sync gets the real history.
    const claimed = await form(stub, "/app/settings/bank-accounts/new", cookie, {
      setup_token: setupToken,
    });
    const claimedHtml = await claimed.text();
    const connectionId = /name="connection_id" value="([0-9a-f]{32})"/.exec(
      claimedHtml,
    )?.[1];
    const simplefinAccountId = /name="simplefin_account_id" value="([^"]+)"/.exec(
      claimedHtml,
    )?.[1];
    if (!connectionId || !simplefinAccountId) throw new Error("missing claim fields");
    const linked = await form(stub, "/app/settings/bank-accounts/new", cookie, {
      connection_id: connectionId,
      simplefin_account_id: simplefinAccountId,
      simplefin_account_name: "Everyday Checking",
      target_account: checking,
    });
    expect(linked.status).toBe(302);
    const listHtml = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    const linkId = /\/app\/settings\/bank-accounts\/([0-9a-f]{32})\/delete/.exec(
      listHtml,
    )?.[1];
    if (!linkId) throw new Error("missing link id");

    const synced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    expect(synced.status).toBe(302);
    const mappingHtml = await (
      await request(stub, synced.headers.get("location") ?? "", { headers: { cookie } })
    ).text();
    expect(mappingHtml).toContain("1 transaction");
    expect(mappingHtml).toContain("Coffee shop");
    expect(mappingHtml).not.toContain("0 transactions");
  });

  it("real bug repro: a zero-transaction sync must not advance the watermark, or a later sync can never recover real history even with hundreds of transactions this year", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-stuck-watermark-bug"),
    );
    const { cookie, checking } = await setupTenant(stub);

    // Link an account that starts out with zero transactions -- this models
    // every real-world way a link's *first* sync can come back empty: the
    // pre-#151 bug (start-date omitted entirely), a dormant stretch, or a
    // transient empty response. PR #151 only restores the 90-day lookback
    // when `lastSyncedAt` is still null; it never asks whether that first
    // sync actually found anything before treating the link as "caught up".
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "12345.67",
        transactions: [],
      },
    ]);

    const firstSync = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    expect(firstSync.status).toBe(302);
    const firstMappingHtml = await (
      await request(stub, firstSync.headers.get("location") ?? "", {
        headers: { cookie },
      })
    ).text();
    expect(firstMappingHtml).toContain("0 transactions");

    // Now hundreds of real transactions exist -- the exact owner-reported
    // shape ("hundreds of transactions in my bank account this year").
    // Every one is well inside a fresh 90-day lookback (5-89 days ago), but
    // older than the 1-day-overlap window a *second* sync would use if the
    // empty first sync had wrongly advanced the watermark to "now".
    const nowSeconds = Math.floor(Date.now() / 1000);
    const manyTransactions = Array.from({ length: 250 }, (_, i) => ({
      id: `txn-${i}`,
      posted: nowSeconds - (5 + (i % 85)) * 86400,
      amount: i % 2 === 0 ? "-12.34" : "56.78",
      description: `Business expense ${i}`,
    }));
    fake.setAccounts(accessUrl, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "12345.67",
        transactions: manyTransactions,
      },
    ]);

    const secondSync = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    expect(secondSync.status).toBe(302);
    const secondMappingHtml = await (
      await request(stub, secondSync.headers.get("location") ?? "", {
        headers: { cookie },
      })
    ).text();
    // With the fix: the empty first sync never advanced the watermark, so
    // this sync still uses the full 90-day lookback and finds the real
    // history instead of being stuck re-querying a 1-day window forever.
    expect(secondMappingHtml).toContain("250 transactions");
    expect(secondMappingHtml).not.toContain(
      "SIMPLEFIN statement for <strong>Business Checking</strong> · 0 transactions",
    );
  });

  it("real bug repro: a real bridge omitting `transactions` entirely used to crash the sync route with an uncaught exception; it now surfaces a friendly error instead", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-malformed-tx-bug"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "500.00",
        transactions: [],
      },
    ]);
    // Simulate a real bridge response that omits the (per the SimpleFIN
    // protocol spec, optional) `transactions` field entirely for this
    // account on this particular sync -- the shape that, before this fix,
    // threw an uncaught "TypeError: account.transactions is not iterable"
    // inside `mapSimplefinTransactionsToImportRows` and crashed the whole
    // request with a raw, unbranded 500, which read to a real user as
    // "the import action errored and redirected away from Saldima".
    fake.setAccounts(accessUrl, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "500.00",
      } as unknown as SimplefinAccount,
    ]);

    const synced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    // Before this fix this request threw inside the Worker (a real,
    // reproduced stack trace: "TypeError: account.transactions is not
    // iterable" at mapSimplefinTransactionsToImportRows, called from
    // Book.syncBankAccountLink) and surfaced as a raw 500 "Internal Server
    // Error" with none of the app's own markup -- this assertion is the
    // regression test for that crash. With the fix, a missing
    // `transactions` field is treated as no transactions, same as a real
    // `[]`, so the sync still succeeds.
    expect(synced.status).not.toBe(500);
    expect(synced.status).toBe(302);
    const mapping = await request(stub, synced.headers.get("location") ?? "", {
      headers: { cookie },
    });
    expect(mapping.status).toBe(200);
    expect(await mapping.text()).toContain("0 transactions");
  });

  it("surfaces a friendly error, not a 500, when a transaction itself has an unparsable amount", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-malformed-amount-bug"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "500.00",
        transactions: [],
      },
    ]);
    fake.setAccounts(accessUrl, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "500.00",
        transactions: [
          {
            id: "txn-1",
            posted: Math.floor(Date.now() / 1000) - 86400,
            amount: "not-a-number",
            description: "Garbled row",
          },
        ],
      },
    ]);

    const synced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    expect(synced.status).not.toBe(500);
    expect(synced.status).toBe(200);
    expect(await synced.text()).toContain("could not be read");
  });

  it("reports an error and does not stage a batch when SimpleFIN no longer lists the linked account", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-sync-gone"));
    const { cookie, checking } = await setupTenant(stub);
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "0.00",
        transactions: [],
      },
    ]);
    fake.setAccounts(accessUrl, []);

    const synced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    expect(synced.status).toBe(200);
    expect(await synced.text()).toContain("no longer lists");

    const listHtml = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    expect(listHtml).toContain("Never");
  });

  it("reports an error when the linked Saldima account no longer exists", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-sync-no-target"));
    const { cookie, checking } = await setupTenant(stub);
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "0.00",
        transactions: [],
      },
    ]);
    const deleted = await form(stub, `/app/accounts/${checking}/delete`, cookie, {});
    expect(deleted.status).toBe(302);

    const synced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    expect(synced.status).toBe(200);
    expect(await synced.text()).toContain("no longer exists");
  });
});
