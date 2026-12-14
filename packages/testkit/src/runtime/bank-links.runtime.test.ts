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

function count(html: string, text: string): number {
  return html.split(text).length - 1;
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
    // Real, independent, in-app evidence of when *this* connection was
    // actually established -- surfaced directly rather than relying on the
    // owner's memory, after a real incident where that question (owner vs.
    // bridge recency) mattered a great deal. `link.createdAt` was already
    // stored but never shown anywhere until now.
    expect(listHtml).toContain("Linked on:");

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

/**
 * Finds the real link id for a given SimpleFIN account name on the linked
 * bank accounts list -- by name, not by taking the first `.../delete` match
 * in the page, since with more than one link in the same test (the bulk
 * "sync all" scenario) the first match is not reliably the one that was
 * just linked. Relies on each link's `<li ... id="bank-link-<guid>">`.
 */
function bankLinkIdFor(listHtml: string, simplefinAccountName: string): string {
  const items = listHtml.split('<li class="card" id="bank-link-').slice(1);
  for (const item of items) {
    if (item.includes(`<strong>${simplefinAccountName}</strong>`)) {
      const id = /^([0-9a-f]{32})"/.exec(item)?.[1];
      if (id) return id;
    }
  }
  throw new Error(`missing link id for "${simplefinAccountName}" in list page`);
}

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
  const simplefinAccountName = simplefinAccounts[0]?.name ?? "";
  const linked = await form(stub, "/app/settings/bank-accounts/new", cookie, {
    connection_id: connectionId,
    simplefin_account_id: simplefinAccountId,
    simplefin_account_name: simplefinAccountName,
    target_account: targetGuid,
  });
  if (linked.status !== 302) throw new Error("linking the account failed");
  const listHtml = await (
    await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
  ).text();
  const linkId = bankLinkIdFor(listHtml, simplefinAccountName);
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
    expect(withoutStartDate.accounts[0]?.transactions).toEqual([]);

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

describe("SimpleFIN bank-account linking: first-sync lookback is 365 days", () => {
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

  it("a brand-new link's first sync requests a 365-day lookback, not the old 90-day one", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-365-lookback"));
    const { cookie, checking } = await setupTenant(stub);
    // 200 days ago is outside a 90-day window but inside a 365-day one --
    // this transaction tells the two policies apart for real.
    const postedDaysAgo = Math.floor(Date.now() / 1000) - 200 * 86400;
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "500.00",
        transactions: [
          {
            id: "txn-200-days",
            posted: postedDaysAgo,
            amount: "-12.00",
            description: "Two Hundred Days Ago Widget",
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
    const mappingHtml = await (
      await request(stub, synced.headers.get("location") ?? "", { headers: { cookie } })
    ).text();
    expect(mappingHtml).toContain("1 transaction");
    expect(mappingHtml).toContain("Two Hundred Days Ago Widget");
  });
});

/**
 * Creates a backfill job via the real `POST .../backfill` route (see
 * `apps/web/src/book.ts`'s `createBackfillJob`) and returns the raw
 * response -- callers that expect it to fail (bad range) check its status
 * and body directly; callers that expect it to succeed use
 * `backfillJobIdFromLocation`/`runBackfill` below.
 */
function createBackfillJob(
  stub: { fetch(request: Request): Promise<Response> },
  cookie: string,
  linkId: string,
  from: string,
  to: string,
): Promise<Response> {
  return form(stub, `/app/settings/bank-accounts/${linkId}/backfill`, cookie, {
    from,
    to,
  });
}

function backfillJobIdFromLocation(location: string): string {
  const jobId = /\/backfill\/([0-9a-f]{32})$/.exec(location)?.[1];
  if (!jobId) throw new Error(`missing backfill job id in location: ${location}`);
  return jobId;
}

/**
 * Drives an already-created backfill job's `hx-trigger="load"` chain step
 * by step through the real `POST .../step` route, the same one real month
 * at a time shape a browser running htmx would -- bounded so a bug that
 * never finishes fails the test instead of hanging it.
 */
async function stepBackfillToCompletion(
  stub: { fetch(request: Request): Promise<Response> },
  cookie: string,
  linkId: string,
  jobId: string,
): Promise<string> {
  let html = "";
  for (let i = 0; i < 64; i++) {
    const stepped = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/backfill/${jobId}/step`,
      cookie,
      {},
    );
    if (stepped.status !== 200) {
      throw new Error(
        `backfill step returned ${stepped.status}: ${await stepped.text()}`,
      );
    }
    html = await stepped.text();
    if (html.includes("<strong>Done.</strong>")) return html;
  }
  throw new Error("backfill did not complete within 64 steps");
}

/** Creates a backfill job and drives it to completion in one call -- the
 * common case every test below except bounds-validation needs. */
async function runBackfill(
  stub: { fetch(request: Request): Promise<Response> },
  cookie: string,
  linkId: string,
  from: string,
  to: string,
): Promise<{ jobId: string; finalHtml: string }> {
  const created = await createBackfillJob(stub, cookie, linkId, from, to);
  if (created.status !== 302) {
    throw new Error(
      `failed to create backfill job: ${created.status} ${await created.text()}`,
    );
  }
  const jobId = backfillJobIdFromLocation(created.headers.get("location") ?? "");
  const finalHtml = await stepBackfillToCompletion(stub, cookie, linkId, jobId);
  return { jobId, finalHtml };
}

/**
 * The dedicated Backfill page (see `apps/web/src/book.ts`'s
 * `backfillNewPage`/`createBackfillJob`/`backfillProgressPage`/
 * `backfillStep`) that replaced PR #167's "Pull back further" day-count
 * input entirely: a real owner incident with that feature returned only 52
 * records and a bare ">45 day date range" warning with no further
 * explanation -- the narrow-and-continue loop apparently never actually
 * kept going past that tighter-than-expected real-world cap. The owner's
 * own replacement design: a separate screen, an owner-chosen date range
 * split into real calendar months, one real request per month, with
 * progress shown as it goes. These tests cover the new page's own range
 * validation and that it genuinely reaches further back than a normal
 * incremental sync, regardless of `lastSyncedAt`.
 */
describe("SimpleFIN bank-account linking: Backfill page", () => {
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

  it("rejects an invalid or out-of-bounds date range without creating a job", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-backfill-bounds"));
    const { cookie, checking } = await setupTenant(stub);
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "0.00",
        transactions: [],
      },
    ]);
    const today = new Date().toISOString().slice(0, 10);

    const inverted = await createBackfillJob(stub, cookie, linkId, today, "2020-01-01");
    expect(inverted.status).toBe(200);
    expect(await inverted.text()).toContain("must be on or before");

    const future = await createBackfillJob(
      stub,
      cookie,
      linkId,
      "2020-01-01",
      "2099-01-01",
    );
    expect(future.status).toBe(200);
    expect(await future.text()).toContain("cannot be in the future");

    const tooWide = await createBackfillJob(
      stub,
      cookie,
      linkId,
      "2015-01-01",
      "2020-01-01",
    );
    expect(tooWide.status).toBe(200);
    expect(await tooWide.text()).toContain("at most 1095 days");

    const malformed = await createBackfillJob(
      stub,
      cookie,
      linkId,
      "not-a-date",
      today,
    );
    expect(malformed.status).toBe(200);
    expect(await malformed.text()).toContain("valid");
  });

  it("reaches history a normal incremental sync cannot, over an owner-chosen range, regardless of lastSyncedAt", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-backfill-lookback"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const recentPosted = Math.floor(Date.now() / 1000) - 2 * 86400;
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [
          {
            id: "txn-recent",
            posted: recentPosted,
            amount: "-5.00",
            description: "Recent Coffee",
          },
        ],
      },
    ]);
    const firstSync = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    expect(firstSync.status).toBe(302);
    // `lastSyncedAt` is now set to roughly now, from the sync above.

    // 200 days ago is well outside the next normal sync's 1-day overlap
    // window, but inside a wide owner-chosen backfill range.
    const oldPosted = Math.floor(Date.now() / 1000) - 200 * 86400;
    fake.setAccounts(accessUrl, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [
          {
            id: "txn-recent",
            posted: recentPosted,
            amount: "-5.00",
            description: "Recent Coffee",
          },
          {
            id: "txn-old",
            posted: oldPosted,
            amount: "-77.00",
            description: "Old Equipment Purchase",
          },
        ],
      },
    ]);

    const normalSync = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    expect(normalSync.status).toBe(302);
    const normalHtml = await (
      await request(stub, normalSync.headers.get("location") ?? "", {
        headers: { cookie },
      })
    ).text();
    expect(normalHtml).not.toContain("Old Equipment Purchase");

    const today = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 250 * 86400 * 1000).toISOString().slice(0, 10);
    const { finalHtml } = await runBackfill(stub, cookie, linkId, from, today);
    const batchId = /\/app\/import\/transactions\/([0-9a-f]{32})/.exec(finalHtml)?.[1];
    if (!batchId) throw new Error("missing batch id in final backfill page");
    const mappingHtml = await (
      await request(stub, `/app/import/transactions/${batchId}`, {
        headers: { cookie },
      })
    ).text();
    expect(mappingHtml).toContain("Old Equipment Purchase");
  });

  // Real incident trace: the owner's live backfill attempt (under PR #167's
  // design) got back only 52 records and a bare ">45 day date range"
  // warning, suggesting the narrow-and-continue loop never actually kept
  // going. This test proves the replacement design sidesteps that class of
  // bug entirely by asserting the *exact* UTC `start-date`/`end-date` the
  // real route sends for one chosen calendar month -- deterministic, never
  // dependent on the real wall clock the way a day-count lookback was.
  it("sends the exact UTC start-date/end-date for a chosen month, ruling out a form-to-fetch wiring bug", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-backfill-exact-dates"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [],
      },
    ]);
    await runBackfill(stub, cookie, linkId, "2024-03-01", "2024-03-31");
    const sentUrl = fake.accountFetchUrls.at(-1) ?? "";
    const startDate = Number(/start-date=(\d+)/.exec(sentUrl)?.[1]);
    const endDate = Number(/end-date=(\d+)/.exec(sentUrl)?.[1]);
    expect(startDate).toBe(Math.floor(Date.UTC(2024, 2, 1, 0, 0, 0, 0) / 1000));
    // Exclusive, per the real protocol -- the day *after* the chosen
    // month's last day, not the last day itself.
    expect(endDate).toBe(Math.floor(Date.UTC(2024, 3, 1, 0, 0, 0, 0) / 1000));
  });
});

/**
 * Real incident, step 2: the owner's live resync also never showed any
 * indication *why* only 50 recent transactions came back instead of a
 * year's worth. Investigating found the real root cause was not our
 * `start-date` wiring (proved correct above) but that `fetchSimplefinAccounts`
 * fetched and silently discarded the one honest signal the real SimpleFIN
 * protocol gives a bridge for exactly this situation: `errlist`
 * (simplefin.org/protocol.html v2.0.0), whose `act.missingdata` code means
 * "Incomplete transaction listing. Try again later." These tests cover the
 * fix: that signal now reaches the owner on the sync/resync result page
 * instead of vanishing.
 */
describe("SimpleFIN bank-account linking: honest truncation signalling (errlist)", () => {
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

  it("surfaces a real bridge's act.missingdata errlist entry on a backfill month's own result instead of silently showing a shorter history", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-backfill-missingdata"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const recentPosted = Math.floor(Date.now() / 1000) - 5 * 86400;
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [
          {
            id: "txn-recent",
            posted: recentPosted,
            amount: "-12.00",
            description: "Recent Groceries",
          },
        ],
      },
    ]);
    // A real bridge that only returned a shorter history than the owner's
    // chosen range, and said so through the protocol's own channel for
    // exactly that.
    fake.setErrlist(accessUrl, [
      {
        code: "act.missingdata",
        msg: "Incomplete transaction listing. Try again later.",
        accountId: "acct-checking",
      },
    ]);

    const today = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 20 * 86400 * 1000).toISOString().slice(0, 10);
    const { finalHtml } = await runBackfill(stub, cookie, linkId, from, today);
    expect(finalHtml).toContain("Incomplete transaction listing");
    // The real data that *did* come back is never hidden just because a
    // warning also came back -- both are shown, on that same month's own
    // successful result.
    expect(finalHtml).toContain("1 transaction found");
  });

  it("surfaces the same errlist warning on the bulk 'sync all linked bank accounts' summary page", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-syncall-missingdata"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const { accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [],
      },
    ]);
    fake.setErrlist(accessUrl, [
      { code: "act.missingdata", msg: "Incomplete transaction listing." },
    ]);

    const summary = await form(stub, "/app/accounts/bank-links/sync", cookie, {});
    expect(summary.status).toBe(200);
    expect(await summary.text()).toContain("Incomplete transaction listing");
  });

  it("does not surface an errlist entry scoped to a different account on the same connection", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-backfill-other-account-error"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [],
      },
    ]);
    fake.setErrlist(accessUrl, [
      {
        code: "act.missingdata",
        msg: "Incomplete transaction listing.",
        accountId: "some-other-account-entirely",
      },
    ]);

    const today = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 20 * 86400 * 1000).toISOString().slice(0, 10);
    const { finalHtml } = await runBackfill(stub, cookie, linkId, from, today);
    expect(finalHtml).not.toContain("Incomplete transaction listing");
  });

  // Reproduced with one real transaction per day across 3 full calendar
  // months (Jan-Mar 2024, fixed rather than wall-clock-relative so the
  // exact survivors below are deterministic) and a per-response cap of 5:
  // each month's own single request has far more than 5 real transactions
  // in its own window, so each independently keeps only its own
  // most-recent 5 and drops the rest, with no errlist explaining it either
  // way -- the real, still-true honest-truncation case a flat per-response
  // cap creates, now scoped to one calendar month instead of one wide,
  // narrowing chunk.
  it("real external-limit repro: a bridge that silently caps *each individual response* with no errlist truncates each backfill month independently, never conflated with genuinely having no more history", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-backfill-silent-cap"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const transactions: Array<{
      id: string;
      posted: number;
      amount: string;
      description: string;
    }> = [];
    for (const [month, days] of [
      [1, 31],
      [2, 29],
      [3, 31],
    ] as const) {
      for (let day = 1; day <= days; day++) {
        transactions.push({
          id: `txn-2024-${month}-${day}`,
          posted: Math.floor(Date.UTC(2024, month - 1, day, 12) / 1000),
          amount: "-10.00",
          description: `Spread ${month}/${day}`,
        });
      }
    }
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      { id: "acct-checking", name: "Business Checking", balance: "0.00", transactions },
    ]);
    fake.setTransactionCap(accessUrl, 5);

    const { finalHtml } = await runBackfill(
      stub,
      cookie,
      linkId,
      "2024-01-01",
      "2024-03-31",
    );
    // 5 survivors per month, 3 months -- 15 total, never fabricating a
    // count or a warning the bridge never actually sent.
    expect(finalHtml).toContain("15 transactions");
    expect(finalHtml).not.toContain('class="notice"');

    const batchId = /\/app\/import\/transactions\/([0-9a-f]{32})/.exec(finalHtml)?.[1];
    if (!batchId) throw new Error("missing batch id");
    const mappingHtml = await (
      await request(stub, `/app/import/transactions/${batchId}`, {
        headers: { cookie },
      })
    ).text();
    expect(mappingHtml).toContain("Spread 1/31");
    expect(mappingHtml).toContain("Spread 1/27");
    expect(mappingHtml).not.toContain("Spread 1/26");
    expect(mappingHtml).toContain("Spread 2/29");
    expect(mappingHtml).toContain("Spread 2/25");
    expect(mappingHtml).not.toContain("Spread 2/24");
    expect(mappingHtml).toContain("Spread 3/31");
    expect(mappingHtml).toContain("Spread 3/27");
    expect(mappingHtml).not.toContain("Spread 3/26");
  });
});

describe("SimpleFIN bank-account linking: dedup holds across every sync path", () => {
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

  it("two consecutive normal syncs whose 1-day overlap window re-fetches an already-imported transaction do not double-post it (the everyday 'just bring it up to date' case)", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-overlap-dedup"));
    const { cookie, checking } = await setupTenant(stub);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const sales = accountGuid(accountsHtml, "Sales");
    // Comfortably inside the 1-day (`SIMPLEFIN_SYNC_OVERLAP_SECONDS`) window
    // the second sync re-requests -- never exactly on its edge. This test's
    // own `Date.now()` read here and production's own later `nowIso()` read
    // (captured only once the first sync's SimpleFIN round trip resolves,
    // when `lastSyncedAt` is set) are two independent reads of the real
    // wall clock a few instructions apart, same risk `rangeEnd`'s `+ 1`
    // slack in `stageBankLinkSync` already guards against on the window's
    // *end* boundary (see its own comment). There is no equivalent slack on
    // the *start* boundary, so a `sharedPosted` placed exactly one day
    // before "now" sits right on that edge: if a whole-second boundary
    // happens to fall between this read and production's later one (a few
    // milliseconds of real scheduling jitter -- not something tied to real
    // UTC midnight specifically, just to *any* second tick landing between
    // the two reads), `windowStart` ends up a second *after* `sharedPosted`
    // and the fake's `posted >= start-date` filter silently drops this
    // transaction from the second fetch entirely -- it's never re-fetched
    // at all, so the mapping page shows 0 duplicates instead of 1. Confirmed
    // by forcing exactly that crossing with a pinned clock: this exact
    // assertion fails the same way CI saw, and passes again with this
    // half-day margin, at any clock position. 12 hours of margin tolerates
    // any real scheduling gap far larger than the few ms ever seen between
    // these two reads, while still proving the real "normal sync re-fetches
    // something inside its overlap window" behavior this test is named for.
    const sharedPosted = Math.floor(Date.now() / 1000) - 12 * 60 * 60;
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [
          {
            id: "txn-a",
            posted: sharedPosted,
            amount: "-33.00",
            description: "Overlap Widget A",
          },
        ],
      },
    ]);
    const firstSync = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    const firstLocation = firstSync.headers.get("location") ?? "";
    const committedFirst = await form(stub, firstLocation, cookie, {
      default_account: sales,
      category_0: sales,
    });
    expect(committedFirst.status).toBe(302);

    // The real bank bridge still reports the same transaction, posted
    // within the normal sync's 1-day overlap window, alongside one
    // genuinely new one -- this is the real, everyday shape of a second
    // "just bring the account up to date" sync, not a contrived one.
    fake.setAccounts(accessUrl, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [
          {
            id: "txn-a",
            posted: sharedPosted,
            amount: "-33.00",
            description: "Overlap Widget A",
          },
          {
            id: "txn-b",
            posted: Math.floor(Date.now() / 1000),
            amount: "-44.00",
            description: "Overlap Widget B",
          },
        ],
      },
    ]);
    const secondSync = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    const secondLocation = secondSync.headers.get("location") ?? "";
    const secondMappingHtml = await (
      await request(stub, secondLocation, { headers: { cookie } })
    ).text();
    expect(secondMappingHtml).toContain("1 possible duplicate");
    const committedSecond = await form(stub, secondLocation, cookie, {
      default_account: sales,
      category_0: sales,
    });
    expect(committedSecond.status).toBe(302);

    const journalHtml = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    // The real assertion: exactly one real posting of the overlapping
    // transaction, never two, while the genuinely new one still lands.
    expect(count(journalHtml, "Overlap Widget A")).toBe(1);
    expect(count(journalHtml, "Overlap Widget B")).toBe(1);
  });

  it("a backfill whose range overlaps already-imported history does not double-post those transactions, even over a wide (year-plus) range", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-backfill-dedup"));
    const { cookie, checking } = await setupTenant(stub);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const sales = accountGuid(accountsHtml, "Sales");
    const oldPosted = Math.floor(Date.now() / 1000) - 100 * 86400;
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [
          {
            id: "txn-old",
            posted: oldPosted,
            amount: "-55.55",
            description: "Backfill Overlap Widget",
          },
        ],
      },
    ]);
    const firstSync = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    const committed = await form(
      stub,
      firstSync.headers.get("location") ?? "",
      cookie,
      {
        default_account: sales,
        category_0: sales,
      },
    );
    expect(committed.status).toBe(302);

    // A wide backfill (the owner's actual use case: pulling in more
    // history than a normal sync ever requested) re-fetches that exact
    // same, already-imported transaction -- SimpleFIN has no concept of
    // "already seen", it only ever reports what's inside the requested
    // window.
    const today = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 400 * 86400 * 1000).toISOString().slice(0, 10);
    const { finalHtml } = await runBackfill(stub, cookie, linkId, from, today);
    const batchId = /\/app\/import\/transactions\/([0-9a-f]{32})/.exec(finalHtml)?.[1];
    if (!batchId) throw new Error("missing batch id");
    const mappingHtml = await (
      await request(stub, `/app/import/transactions/${batchId}`, {
        headers: { cookie },
      })
    ).text();
    expect(mappingHtml).toContain("1 possible duplicate");
    const committedBackfill = await form(
      stub,
      `/app/import/transactions/${batchId}`,
      cookie,
      { default_account: sales, category_0: sales },
    );
    // The only staged row is a possible duplicate and the checkbox was not
    // ticked, so nothing new is selected to commit.
    expect(committedBackfill.status).toBe(200);
    expect(await committedBackfill.text()).toContain(
      "Every row looks like a duplicate",
    );

    const journalHtml = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(count(journalHtml, "Backfill Overlap Widget")).toBe(1);
  });
});

describe("Accounts page: bulk 'Sync all linked bank accounts'", () => {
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

  it("syncs every linked bank account with the normal incremental lookback, staging one batch per link", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-sync-all"));
    const { cookie, checking } = await setupTenant(stub);
    const secondCreated = await form(stub, "/app/accounts", cookie, {
      name: "Second Checking",
      type: "BANK",
    });
    expect(secondCreated.status).toBe(302);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const secondGuid = accountGuid(accountsHtml, "Second Checking");

    const { linkId: firstLinkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-1",
        name: "Everyday Checking",
        balance: "0.00",
        transactions: [
          {
            id: "txn-1",
            posted: Math.floor(Date.now() / 1000) - 5 * 86400,
            amount: "-10.00",
            description: "Bulk Sync Widget One",
          },
        ],
      },
    ]);
    const { linkId: secondLinkId } = await claimAndLink(
      stub,
      cookie,
      fake,
      secondGuid,
      [
        {
          id: "acct-2",
          name: "Second Bank",
          balance: "0.00",
          transactions: [
            {
              id: "txn-2",
              posted: Math.floor(Date.now() / 1000) - 5 * 86400,
              amount: "-20.00",
              description: "Bulk Sync Widget Two",
            },
          ],
        },
      ],
    );
    expect(firstLinkId).not.toBe(secondLinkId);

    const bulkSynced = await form(stub, "/app/accounts/bank-links/sync", cookie, {});
    expect(bulkSynced.status).toBe(200);
    const summaryHtml = await bulkSynced.text();
    expect(summaryHtml).toContain("Everyday Checking");
    expect(summaryHtml).toContain("Second Bank");
    expect(count(summaryHtml, "transaction found")).toBe(2);

    const batchIds = [
      ...summaryHtml.matchAll(/\/app\/import\/transactions\/([0-9a-f]{32})/g),
    ]
      .map((match) => match[1])
      .filter((value): value is string => Boolean(value));
    expect(batchIds).toHaveLength(2);
    for (const batchId of batchIds) {
      const mapping = await request(stub, `/app/import/transactions/${batchId}`, {
        headers: { cookie },
      });
      expect(mapping.status).toBe(200);
      expect(await mapping.text()).toContain("1 transaction");
    }

    // Both links' watermarks advanced, same as a normal single sync.
    const linksHtml = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    expect(count(linksHtml, "Never")).toBe(0);
  });

  it("shows 'No bank accounts linked yet' instead of an empty summary when nothing is linked", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-sync-all-empty"));
    const { cookie } = await setupTenant(stub);
    const bulkSynced = await form(stub, "/app/accounts/bank-links/sync", cookie, {});
    expect(bulkSynced.status).toBe(200);
    expect(await bulkSynced.text()).toContain("No bank accounts linked yet");
  });

  // "View all linked bank accounts" used to live on each BANK account's own
  // edit page (PR #171); the owner asked for it moved here instead, next to
  // the existing "Sync all linked bank accounts" bulk action, since it isn't
  // really a per-account concern.
  it("shows 'View all linked bank accounts', linking to the overview page, regardless of whether anything is linked yet", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-view-all-link"));
    const { cookie } = await setupTenant(stub);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accountsHtml).toContain("View all linked bank accounts");
    expect(accountsHtml).toContain('href="/app/settings/bank-accounts"');
  });
});

describe("per-account bank-link discoverability (the account's own edit page)", () => {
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

  it("shows a 'Link bank account' action, pre-selecting this account on the next page, for an unlinked BANK account", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-discoverability"));
    const { cookie, checking } = await setupTenant(stub);
    const editPage = await request(stub, `/app/accounts/${checking}/edit`, {
      headers: { cookie },
    });
    expect(editPage.status).toBe(200);
    const editHtml = await editPage.text();
    expect(editHtml).toContain("Link bank account");
    expect(editHtml).toContain(`/app/settings/bank-accounts/new?target=${checking}`);
    // "View all linked bank accounts" moved to the top-level Accounts page
    // (not per-account) -- see "Accounts page: 'View all linked bank
    // accounts'" below. It no longer appears here.
    expect(editHtml).not.toContain("View all linked bank accounts");

    const newPage = await request(
      stub,
      `/app/settings/bank-accounts/new?target=${checking}`,
      { headers: { cookie } },
    );
    expect(newPage.status).toBe(200);
    expect(await newPage.text()).toContain(
      `<input type="hidden" name="preselect_target" value="${checking}">`,
    );
  });

  it("shows 'View bank account link' linking straight to the real link once one exists", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-discoverability-linked"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "0.00",
        transactions: [],
      },
    ]);
    const editPage = await request(stub, `/app/accounts/${checking}/edit`, {
      headers: { cookie },
    });
    const editHtml = await editPage.text();
    expect(editHtml).toContain("View bank account link");
    expect(editHtml).toContain(`/app/settings/bank-accounts#bank-link-${linkId}`);
    expect(editHtml).not.toContain("Link bank account");
    // "View all linked bank accounts" moved to the top-level Accounts page
    // (not per-account); it no longer appears here either.
    expect(editHtml).not.toContain("View all linked bank accounts");

    const linksPage = await request(stub, "/app/settings/bank-accounts", {
      headers: { cookie },
    });
    expect(await linksPage.text()).toContain(`id="bank-link-${linkId}"`);
  });

  it("shows no bank-link action at all for a non-BANK account", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-discoverability-non-bank"),
    );
    const { cookie } = await setupTenant(stub);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const sales = accountGuid(accountsHtml, "Sales");
    const editPage = await request(stub, `/app/accounts/${sales}/edit`, {
      headers: { cookie },
    });
    const editHtml = await editPage.text();
    expect(editHtml).not.toContain("Link bank account");
    expect(editHtml).not.toContain("Bank link");
  });
});

/**
 * The feature this whole file's real incident led to: the owner resynced a
 * real, live SimpleFIN-linked account under PR #167's design and got back
 * "SimpleFIN reported while syncing 'Adv Plus Banking...': Requested date
 * range exceeds limit of 90 days and was capped." -- confirming at least
 * one real bank's bridge hard-caps any single request to 90 days, with no
 * pagination in the protocol to work around it in one call. A second real
 * incident against that same feature (52 records, a bare ">45 day date
 * range" warning, no further explanation) is what prompted this page's own
 * replacement design: the owner's own words, "a way to query say one month
 * at a time and track what months we've imported" -- taken literally
 * rather than through a day-count heuristic. These tests cover: real
 * sequential per-month requests (never one server-side loop), the
 * `earliestSyncedAt` progress marker advancing honestly, the within-month
 * narrowing fallback (`fetchBackfillMonthRows`) for the rare case a bridge
 * caps even one month's own request, and a month that fails partway
 * through being reported honestly while the job still continues and
 * finishes the rest.
 */
describe("SimpleFIN bank-account linking: Backfill page month-by-month processing", () => {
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

  it("earliest-synced-date only ever moves backward: a plain 'Sync now' after a backfill never resets it to something more recent", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-backfill-monotonic"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [],
      },
    ]);

    const linksBefore = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    expect(linksBefore).toContain("Not yet pulled");

    const today = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 365 * 86400 * 1000).toISOString().slice(0, 10);
    await runBackfill(stub, cookie, linkId, from, today);
    // The real, observable proof this is month-by-month at all: more than
    // one real HTTP request reached the fake bridge for this one job.
    expect(fake.accountFetchUrls.length).toBeGreaterThan(1);

    const linksAfterBackfill = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    const earliestAfterBackfill = /History available back to: ([0-9T:.Z-]+)/.exec(
      linksAfterBackfill,
    )?.[1];
    expect(earliestAfterBackfill).toBeDefined();
    expect(linksAfterBackfill).not.toContain("Not yet pulled");

    // A real, recent transaction so the plain sync below finds something
    // and genuinely has a reason to touch its own watermarks.
    fake.setAccounts(accessUrl, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [
          {
            id: "txn-recent",
            posted: Math.floor(Date.now() / 1000) - 86400,
            amount: "-9.00",
            description: "Plain Sync Widget",
          },
        ],
      },
    ]);
    const plainSync = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/sync`,
      cookie,
      {},
    );
    expect(plainSync.status).toBe(302);

    const linksAfterPlainSync = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    const earliestAfterPlainSync = /History available back to: ([0-9T:.Z-]+)/.exec(
      linksAfterPlainSync,
    )?.[1];
    // Unchanged: a small, recent incremental sync never regresses the
    // backward-reaching progress marker a much wider backfill already set.
    expect(earliestAfterPlainSync).toBe(earliestAfterBackfill);
  });

  it("a bridge that caps even a single month's own request narrows automatically within that month instead of losing history", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-backfill-month-cap"),
    );
    const { cookie, checking } = await setupTenant(stub);
    // One real transaction every 5 days across March 2024 (31 days).
    const transactions = Array.from({ length: 7 }, (_, index) => ({
      id: `txn-${index}`,
      posted: Math.floor(Date.UTC(2024, 2, 1 + index * 5, 12) / 1000),
      amount: "-12.00",
      description: `March Widget ${index}`,
    }));
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      { id: "acct-checking", name: "Business Checking", balance: "0.00", transactions },
    ]);
    // An unusually strict bridge: even this one month's own ~31-day
    // request gets capped tighter than that -- the real-world case
    // `BACKFILL_MONTH_MAX_SUBCHUNKS` exists to handle, one level down from
    // the calendar-month split itself.
    fake.setDateRangeCapDays(accessUrl, 10);

    const before = fake.accountFetchUrls.length;
    const { finalHtml } = await runBackfill(
      stub,
      cookie,
      linkId,
      "2024-03-01",
      "2024-03-31",
    );
    const during = fake.accountFetchUrls.length - before;
    // More than one real HTTP request reached the fake bridge for this
    // one calendar month -- the real, observable proof the within-month
    // narrowing fired, not just the across-month splitting.
    expect(during).toBeGreaterThan(1);
    expect(finalHtml).toContain("7 transactions");
    expect(finalHtml).not.toContain('class="error"');
  });

  // Real owner incident right after #168 shipped: a full Jan-Dec 2026
  // backfill on "Adv Plus Banking" (the same real, flaky bridge from
  // #162/#167's incidents) came back "Done. 12 of 12 months succeeded"
  // with January through August each reporting "0 transactions found" and
  // September through December reporting real counts -- and the owner
  // confirmed against their own real bank statement that February onward
  // genuinely has transactions. Investigating ruled out every form of
  // request-construction bug this file already covers: `splitIntoCalendarMonths`
  // and `dateToEpochSecondsUtc` produce byte-exact correct UTC month
  // boundaries (confirmed by hand and by the "exact UTC start-date/end-date"
  // test above); `backfillStep` never routes through `stageBankLinkSync`'s
  // engine at all, so there is nothing there to reinterpret a month
  // boundary; neither `earliestSyncedAt` nor `lastSyncedAt` is ever read
  // (only written) anywhere in `createBackfillJob`/`backfillStep`/
  // `fetchBackfillMonthRows`; and `informationalWarning` is attached to a
  // month's result unconditionally whenever the bridge's own `errlist` says
  // anything at all, never swallowed on a technically-"successful" month.
  // Reproducing it for real (below) needed a *new* bridge behaviour this
  // file's existing fake couldn't yet express: `setHistoryAvailableFrom`
  // models a bridge whose backing store genuinely has no transaction record
  // before a fixed instant, applied before -- not after -- the request's
  // own date filtering, so no `start-date` we send can ever retrieve what
  // the bridge itself never kept, and (unlike `setDateRangeCapDays`) the
  // bridge never says so through `errlist` because nothing is being
  // withheld from its own point of view. That is the real root cause: an
  // external data-availability floor, not a retrieval bug -- so the real
  // fix is not "ask harder" (impossible by construction here) but to stop
  // the final summary implying unqualified success when the result's own
  // shape -- a run of confirmed-zero months immediately followed by a
  // month that did find real transactions -- is itself a strong signal
  // that "0 found" may not mean "genuinely nothing to find".
  it("real bug repro: a bridge with no history before a fixed instant reports every earlier month as a plain, unexplained 0 -- and the final summary now says so honestly instead of implying there is genuinely nothing there", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-backfill-history-floor"),
    );
    const { cookie, checking } = await setupTenant(stub);
    // One real transaction on the 15th of every month, Feb through Dec
    // 2024 -- mirrors the owner's own real pattern (real history from
    // February onward).
    const transactions = Array.from({ length: 11 }, (_, index) => ({
      id: `txn-month-${index + 2}`,
      posted: Math.floor(Date.UTC(2024, index + 1, 15, 12) / 1000),
      amount: "-10.00",
      description: `Real Widget month ${index + 2}`,
    }));
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      { id: "acct-checking", name: "Business Checking", balance: "0.00", transactions },
    ]);
    // The bridge's own backing store has nothing before September 1st,
    // 2024, no matter what start-date a request sends -- real February
    // through August transactions are registered above but can never come
    // back from this fake, exactly like the real incident.
    fake.setHistoryAvailableFrom(accessUrl, Math.floor(Date.UTC(2024, 8, 1) / 1000));

    const { finalHtml } = await runBackfill(
      stub,
      cookie,
      linkId,
      "2024-01-01",
      "2024-12-31",
    );

    expect(finalHtml).toContain("January 2024: 0 transactions found");
    expect(finalHtml).toContain("August 2024: 0 transactions found");
    expect(finalHtml).toContain("September 2024: 1 transaction found");
    expect(finalHtml).toContain("December 2024: 1 transaction found");
    // Never a fabricated error -- the bridge gave us no errlist, so this
    // isn't a failure to surface honestly, it's a structurally suspicious
    // *shape* (confirmed leading zeros, then real data) worth flagging on
    // its own.
    expect(finalHtml).not.toContain('class="error"');
    // The actual fix: an honest caveat on the final summary instead of a
    // bare "12 of 12 months succeeded" that implies January-August are
    // genuinely, confidently empty.
    expect(finalHtml).toContain("January 2024");
    expect(finalHtml).toContain("August 2024");
    expect(finalHtml).toMatch(
      /may not (?:actually |genuinely )?(?:provide|have|return)|bank's own connection|does not (?:actually )?(?:go|reach) back that far|check your (?:own )?bank/i,
    );
  });

  // The owner's own sharp follow-up to the incident above: "it's behaving
  // exactly as if you are just asking for the last 90 days of transactions
  // and that's all you are getting" -- i.e. maybe `fetchBackfillMonthRows`
  // doesn't really send each month's own boundaries at all, and is instead
  // silently clamped (by this code, not the bridge) to a window measured
  // from the real current moment. The single-month "exact UTC start-date/
  // end-date" test above already proves one isolated month is correct, but
  // always against a date fixed years in the past -- it can't catch a bug
  // that behaves differently depending on how far *today's real wall clock*
  // is from the requested month. This test runs the full job, this instant,
  // under the real `Date.now()` (never a manual/fake clock), from January
  // of the current year through today, and inspects every single one of
  // the real outgoing `start-date`/`end-date` values the route actually
  // sent, not just the last one -- hard, reproducible evidence rather than
  // re-asserting the shape is "probably fine". If this code were clamping
  // to a trailing ~90-day window regardless of the month asked for, the
  // early months' captured `start-date` values would land near "now minus
  // 90 days" instead of their own real January/February/March boundaries;
  // they don't.
  it("real-time repro: every month of a Jan-through-today backfill run right now sends that month's own real UTC boundaries, never a window clamped near the current moment", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-backfill-realtime-dates"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [],
      },
    ]);

    const now = new Date();
    const year = now.getUTCFullYear();
    const today = now.toISOString().slice(0, 10);
    const before = fake.accountFetchUrls.length;
    await runBackfill(stub, cookie, linkId, `${year}-01-01`, today);
    const sentUrls = fake.accountFetchUrls.slice(before);

    const currentMonth = now.getUTCMonth() + 1; // 1-12
    expect(sentUrls).toHaveLength(currentMonth);
    sentUrls.forEach((url, index) => {
      const month = index + 1;
      const startDate = Number(/start-date=(\d+)/.exec(url)?.[1]);
      const endDate = Number(/end-date=(\d+)/.exec(url)?.[1]);
      expect(startDate).toBe(Math.floor(Date.UTC(year, month - 1, 1) / 1000));
      // Exclusive end: the day after this calendar month's last real day
      // (or, for the current/partial month, the day after "today").
      const expectedEnd =
        month === currentMonth
          ? Math.floor(Date.UTC(year, month - 1, now.getUTCDate() + 1) / 1000)
          : Math.floor(Date.UTC(year, month, 1) / 1000);
      expect(endDate).toBe(expectedEnd);
    });
  });

  // Point 2 of the same investigation: if there's no harder protocol-level
  // proof available for "why is this month empty", the real fallback is to
  // stop leaving a future investigation with nothing at all to look at --
  // `fetchBackfillMonthRows` now logs a real diagnostic line via
  // `console.error` (the exact payload shape is unit-tested directly in
  // `book-backfill-diagnostics.test.ts`, in Node, since a Durable Object's
  // own `console` is a separate binding from this runtime test file's and
  // can't be reliably spied on across that boundary). This test stays at
  // the level this runtime suite *can* actually prove: a month with zero
  // transactions and no `errlist` still completes cleanly through the real
  // route, never throwing or surfacing a 500, now that it also tries to log
  // a diagnostic on that path.
  it("a zero-transaction, no-errlist backfill month still completes cleanly through the real route (the new diagnostic log never breaks the request)", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-backfill-zero-diagnostics"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [],
      },
    ]);
    const { finalHtml } = await runBackfill(
      stub,
      cookie,
      linkId,
      "2024-03-01",
      "2024-03-31",
    );
    expect(finalHtml).toContain("March 2024: 0 transactions found");
    expect(finalHtml).not.toContain('class="error"');
  });

  it("a month that fails is reported as that month's own error and the backfill continues to (and finishes) the remaining months, with every other month's rows still committed", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-backfill-month-error"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [
          {
            id: "txn-jan",
            posted: Math.floor(Date.UTC(2024, 0, 15, 12) / 1000),
            amount: "-11.00",
            description: "January Widget",
          },
          {
            id: "txn-feb",
            posted: Math.floor(Date.UTC(2024, 1, 15, 12) / 1000),
            amount: "-22.00",
            description: "February Widget",
          },
          {
            id: "txn-mar",
            posted: Math.floor(Date.UTC(2024, 2, 15, 12) / 1000),
            amount: "-33.00",
            description: "March Widget",
          },
        ],
      },
    ]);

    const created = await createBackfillJob(
      stub,
      cookie,
      linkId,
      "2024-01-01",
      "2024-03-31",
    );
    expect(created.status).toBe(302);
    const jobId = backfillJobIdFromLocation(created.headers.get("location") ?? "");

    // Fail only February's own request (the 2nd of 3 real month-steps),
    // letting January succeed first and March succeed afterward for real,
    // through the real fake. The counter only starts once the job itself
    // begins stepping, so `claimAndLink`'s own setup call never counts.
    let monthRequests = 0;
    const realFakeFetch = fake.fetch;
    globalThis.fetch = (async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/accounts?")) {
        monthRequests += 1;
        if (monthRequests === 2) {
          throw new Error("simulated network blip on February");
        }
      }
      return realFakeFetch(input, init);
    }) as typeof fetch;

    const finalHtml = await stepBackfillToCompletion(stub, cookie, linkId, jobId);
    globalThis.fetch = fake.fetch;

    expect(finalHtml).toContain("2 of 3 months succeeded, 1 failed");
    expect(finalHtml).toContain("February 2024");
    expect(finalHtml).toContain('class="error"');

    const batchId = /\/app\/import\/transactions\/([0-9a-f]{32})/.exec(finalHtml)?.[1];
    if (!batchId) throw new Error("missing batch id");
    const mappingHtml = await (
      await request(stub, `/app/import/transactions/${batchId}`, {
        headers: { cookie },
      })
    ).text();
    expect(mappingHtml).toContain("January Widget");
    expect(mappingHtml).toContain("March Widget");
    expect(mappingHtml).not.toContain("February Widget");
  });
});
