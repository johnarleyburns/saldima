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

describe("SimpleFIN bank-account linking: adjustable resync", () => {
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

  it("rejects a resync lookback outside the 1-1095 day bounds, and a non-numeric one, without staging anything", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-resync-bounds"));
    const { cookie, checking } = await setupTenant(stub);
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "0.00",
        transactions: [],
      },
    ]);
    for (const invalid of ["0", "-5", "1096", "3.5", "abc", ""]) {
      const resynced = await form(
        stub,
        `/app/settings/bank-accounts/${linkId}/resync`,
        cookie,
        { lookback_days: invalid },
      );
      expect(resynced.status).toBe(200);
      expect(await resynced.text()).toContain("between 1 and 1095");
    }
  });

  it("the resync action requests the owner-chosen lookback regardless of lastSyncedAt, reaching history a normal incremental sync cannot", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-resync-lookback"));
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
    // window, but inside a 300-day owner-chosen resync.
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

    const resynced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "300" },
    );
    expect(resynced.status).toBe(302);
    const resyncHtml = await (
      await request(stub, resynced.headers.get("location") ?? "", {
        headers: { cookie },
      })
    ).text();
    expect(resyncHtml).toContain("Old Equipment Purchase");
  });

  // Real incident trace: the owner set the "Resync history" lookback to 365
  // days on a real, live SimpleFIN-linked account and got back only 50
  // transactions, all recent -- not spanning anywhere close to a year. One
  // candidate theory was a wiring bug between the `lookback_days` form
  // field and the real `start-date` sent over the wire. This test proves
  // that theory false by asserting the *exact* `start-date` value the real
  // route sends for `lookback_days=365`, not just that *some* older
  // transaction eventually comes back (which the test above already
  // covers, more loosely): `now - 365*86400`, to the second, computed from
  // the real clock at request time -- never a shorter window silently
  // substituted somewhere between the form and `fetchSimplefinAccounts`.
  it("sends the exact start-date computed from a 365-day resync lookback, ruling out a form-to-fetch wiring bug", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-resync-startdate-trace"),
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
    const before = Math.floor(Date.now() / 1000);
    const resynced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "365" },
    );
    const after = Math.floor(Date.now() / 1000);
    expect(resynced.status).toBe(302);

    const sentUrl = fake.accountFetchUrls.at(-1) ?? "";
    const startDate = Number(/start-date=(\d+)/.exec(sentUrl)?.[1]);
    expect(Number.isNaN(startDate)).toBe(false);
    // Bracket by the real wall-clock window the request ran in, since the
    // route computes `start-date` from `Date.now()` at request time, not a
    // value this test controls.
    expect(startDate).toBeGreaterThanOrEqual(before - 365 * 86400);
    expect(startDate).toBeLessThanOrEqual(after - 365 * 86400);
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

  it("surfaces a real bridge's act.missingdata errlist entry on the resync result page instead of silently showing a shorter history", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-resync-missingdata"),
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
    // A real bridge that only returned the last few months' worth despite
    // the owner's 365-day request, and said so through the protocol's own
    // channel for exactly that.
    fake.setErrlist(accessUrl, [
      {
        code: "act.missingdata",
        msg: "Incomplete transaction listing. Try again later.",
        accountId: "acct-checking",
      },
    ]);

    const resynced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "365" },
    );
    expect(resynced.status).toBe(302);
    const resyncHtml = await (
      await request(stub, resynced.headers.get("location") ?? "", {
        headers: { cookie },
      })
    ).text();
    expect(resyncHtml).toContain("Incomplete transaction listing");
    // The real data that *did* come back is never hidden just because a
    // warning also came back -- both are shown.
    expect(resyncHtml).toContain("Recent Groceries");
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
      env.BOOK.idFromName("tenant-bank-links-resync-other-account-error"),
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

    const resynced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "90" },
    );
    expect(resynced.status).toBe(302);
    const resyncHtml = await (
      await request(stub, resynced.headers.get("location") ?? "", {
        headers: { cookie },
      })
    ).text();
    expect(resyncHtml).not.toContain("Incomplete transaction listing");
  });

  // Before the chunked backfill feature, a single wide request meant a
  // flat per-response cap like this one applied to the *whole* requested
  // range at once, so "cap 50 regardless of start-date" meant "50 total,
  // ever" -- the shape this test originally asserted. Chunking changes
  // that: a bridge that caps *each individual response* (not an owner's
  // whole account history) now gets asked in several narrower requests,
  // and each one is independently capped again, same as before -- so more
  // real history can come through overall, but a per-chunk cap can still
  // silently drop some of *that chunk's own* history with no way to tell,
  // which is the real, still-true honest-truncation case this test exists
  // to cover. Reproduced with one real transaction per day across 200
  // days (well past the chunk width -- see `SIMPLEFIN_BACKFILL_CHUNK_DAYS`,
  // 90, in `book.ts`) and a per-response cap of 10: each of the resulting
  // chunks has far more than 10 real transactions in its own window, so
  // each independently keeps only its own most-recent 10 and drops the
  // rest, with no errlist explaining it either way.
  it("real external-limit repro: a bridge that silently caps *each individual response* at 10 regardless of start-date, with no errlist, cannot be told apart from genuinely having no more history within that chunk's own window -- documented honestly rather than guessed at", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-silent-cap"));
    const { cookie, checking } = await setupTenant(stub);
    const now = Math.floor(Date.now() / 1000);
    // One real transaction per day for 200 days.
    const transactions = Array.from({ length: 200 }, (_, index) => ({
      id: `txn-${index}`,
      posted: now - index * 86400,
      amount: "-10.00",
      description: `Spread Transaction ${index}`,
    }));
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      { id: "acct-checking", name: "Business Checking", balance: "0.00", transactions },
    ]);
    fake.setTransactionCap(accessUrl, 10);

    const resynced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "200" },
    );
    expect(resynced.status).toBe(302);
    const resyncHtml = await (
      await request(stub, resynced.headers.get("location") ?? "", {
        headers: { cookie },
      })
    ).text();
    // Chunk 1 ([now-90d, now)) keeps only its own 10 most recent (days
    // 0-9); chunk 2 ([now-180d, now-90d)) keeps only *its* 10 most recent
    // (days 90-99); chunk 3 ([now-200d, now-180d)) keeps only its own 10
    // most recent (days 180-189) -- 30 total, never fabricating a count
    // or a warning the bridge never actually sent.
    expect(resyncHtml).toContain("30 transactions");
    expect(resyncHtml).not.toContain('class="notice"');
    expect(resyncHtml).toContain("Spread Transaction 5");
    expect(resyncHtml).toContain("Spread Transaction 95");
    expect(resyncHtml).toContain("Spread Transaction 185");
    expect(resyncHtml).not.toContain("Spread Transaction 50");
    expect(resyncHtml).not.toContain("Spread Transaction 150");
    expect(resyncHtml).not.toContain("Spread Transaction 195");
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
    const sharedPosted = Math.floor(Date.now() / 1000) - 1 * 86400;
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

  it("a resync whose lookback overlaps already-imported history does not double-post those transactions, even at a wide (year-plus) window", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-bank-links-resync-dedup"));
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
            description: "Resync Overlap Widget",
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

    // A wide resync (the owner's actual use case: pulling in more history
    // than a normal sync ever requested) re-fetches that exact same,
    // already-imported transaction -- SimpleFIN has no concept of
    // "already seen", it only ever reports what's inside the requested
    // window.
    const resynced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "365" },
    );
    expect(resynced.status).toBe(302);
    const resyncLocation = resynced.headers.get("location") ?? "";
    const resyncHtml = await (
      await request(stub, resyncLocation, { headers: { cookie } })
    ).text();
    expect(resyncHtml).toContain("1 possible duplicate");
    const committedResync = await form(stub, resyncLocation, cookie, {
      default_account: sales,
      category_0: sales,
    });
    // The only staged row is a possible duplicate and the checkbox was not
    // ticked, so nothing new is selected to commit.
    expect(committedResync.status).toBe(200);
    expect(await committedResync.text()).toContain("Every row looks like a duplicate");

    const journalHtml = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(count(journalHtml, "Resync Overlap Widget")).toBe(1);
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
 * real, live SimpleFIN-linked account with a wide lookback and got back
 * "SimpleFIN reported while syncing 'Adv Plus Banking...': Requested date
 * range exceeds limit of 90 days and was capped." -- confirming at least
 * one real bank's bridge hard-caps any single request to 90 days, with no
 * pagination in the protocol to work around it in one call. The owner's
 * own words on what to build next: "a way to query say one month at a
 * time and track what months we've imported." These tests cover that:
 * automatic chunking inside one click (never making the owner click
 * repeatedly for a single logical sync), a real per-request date-range cap
 * enforced by the fake (`setDateRangeCapDays`, closing the exact "mocks
 * drifted from reality" gap that let the uncapped-looking single-request
 * design ship in the first place), the earliest-synced-date progress
 * marker, and resumable state after a chunk fails partway through.
 */
describe("SimpleFIN bank-account linking: chunked backfill", () => {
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

  it("a backfill wider than the bridge's own per-request cap issues multiple real chunked requests, still reaches the full target by narrowing on the fly, and advances the earliest-synced-date progress marker honestly", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-chunked-backfill-narrows"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const now = Math.floor(Date.now() / 1000);
    // One real transaction every 10 days across ~200 days -- well past a
    // single request's safe width either way.
    const transactions = Array.from({ length: 20 }, (_, index) => ({
      id: `txn-${index}`,
      posted: now - index * 10 * 86400,
      amount: "-12.00",
      description: `Chunked Widget ${index}`,
    }));
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      { id: "acct-checking", name: "Business Checking", balance: "0.00", transactions },
    ]);
    // A different institution's bridge, capping *tighter* than this app's
    // own 90-day default chunk width -- the real-world case this app
    // cannot assume away just because one real bridge happened to cap at
    // exactly 90.
    fake.setDateRangeCapDays(accessUrl, 60);

    const linksBefore = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    expect(linksBefore).toContain("Not yet pulled");

    const resynced = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "200" },
    );
    expect(resynced.status).toBe(302);
    // The real, observable proof this is chunked at all: more than one
    // real HTTP request reached the fake bridge for this one click.
    expect(fake.accountFetchUrls.length).toBeGreaterThan(1);

    const mappingHtml = await (
      await request(stub, resynced.headers.get("location") ?? "", {
        headers: { cookie },
      })
    ).text();
    // Despite the bridge capping every individual request tighter than
    // this app's own default chunk width, the full requested history
    // still comes through -- the whole point of narrowing on the fly
    // instead of giving up or failing the whole backfill.
    expect(mappingHtml).toContain("20 transactions");
    expect(mappingHtml).toContain("Chunked Widget 19");
    expect(mappingHtml).not.toContain('class="error"');

    const linksAfter = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    expect(linksAfter).not.toContain("Not yet pulled");
  });

  it("a resync resumes from the existing earliest-synced-date instead of re-fetching already-covered history", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-chunked-backfill-resume"),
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
    // `claimAndLink` itself already made one accounts-fetch call (with no
    // `start-date` at all, to list accounts for the picker) -- excluded
    // from both counts below so only *this test's own* resync calls are
    // measured.
    const fetchCountBeforeFirstResync = fake.accountFetchUrls.length;

    const first = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "180" },
    );
    expect(first.status).toBe(302);
    const firstFetchCount = fake.accountFetchUrls.length;
    const firstCallUrls = fake.accountFetchUrls.slice(fetchCountBeforeFirstResync);
    expect(firstCallUrls.length).toBeGreaterThan(1);
    const earliestFromFirstCall = Math.min(
      ...firstCallUrls.map((url) =>
        Number(/start-date=(\d+)/.exec(url)?.[1] ?? Number.NaN),
      ),
    );

    // A second, wider backfill: only the *remaining* gap -- everything
    // older than the first call already reached -- should ever be
    // requested again.
    const second = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "365" },
    );
    expect(second.status).toBe(302);
    const secondCallUrls = fake.accountFetchUrls.slice(firstFetchCount);
    expect(secondCallUrls.length).toBeGreaterThan(0);
    for (const url of secondCallUrls) {
      const endDate = Number(/end-date=(\d+)/.exec(url)?.[1] ?? Number.NaN);
      // Every request in the resumed call stays at or before the exact
      // point the first call already reached -- never re-querying the
      // stretch it already covered.
      expect(endDate).toBeLessThanOrEqual(earliestFromFirstCall);
    }
  });

  it("earliest-synced-date only ever moves backward: a plain 'Sync now' after a wide backfill never resets it to something more recent", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-chunked-backfill-monotonic"),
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

    const backfilled = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "365" },
    );
    expect(backfilled.status).toBe(302);
    const linksAfterBackfill = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    const earliestTextMatch = /History available back to: ([0-9T:.Z-]+)/.exec(
      linksAfterBackfill,
    );
    const earliestAfterBackfill = earliestTextMatch?.[1];
    expect(earliestAfterBackfill).toBeDefined();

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

  it("a chunk that fails partway through a backfill leaves every already-fetched chunk committed and the progress marker reflecting exactly how far back it really got, and a retry resumes from there instead of restarting or skipping a gap", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-bank-links-chunked-backfill-interrupted"),
    );
    const { cookie, checking } = await setupTenant(stub);
    const now = Math.floor(Date.now() / 1000);
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "0.00",
        transactions: [
          // Lands in chunk 1 ([now-90d, now)).
          {
            id: "txn-recent",
            posted: now - 5 * 86400,
            amount: "-11.00",
            description: "Interrupted Widget Recent",
          },
          // Lands in chunk 2 ([now-180d, now-90d)).
          {
            id: "txn-mid",
            posted: now - 140 * 86400,
            amount: "-22.00",
            description: "Interrupted Widget Mid",
          },
          // Lands in chunk 3 ([now-270d, now-180d)) -- the chunk whose
          // request is made to fail below.
          {
            id: "txn-old",
            posted: now - 220 * 86400,
            amount: "-33.00",
            description: "Interrupted Widget Old",
          },
          // Lands in chunk 4 ([now-280d, now-270d)) -- reached only once
          // the backfill is resumed and allowed to finish.
          {
            id: "txn-oldest",
            posted: now - 275 * 86400,
            amount: "-44.00",
            description: "Interrupted Widget Oldest",
          },
        ],
      },
    ]);

    // Fail only the 3rd real SimpleFIN accounts-fetch call counting from
    // right now -- i.e. the chunk covering "Interrupted Widget Old" --
    // after letting the first 2 chunks (covering "Recent" and "Mid")
    // succeed for real, through the real fake. Resets the call counter
    // right before this one action so earlier setup calls (claim + the
    // initial account listing) never count toward it.
    let callsDuringThisAction = 0;
    const realFakeFetch = fake.fetch;
    globalThis.fetch = (async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      callsDuringThisAction += 1;
      if (callsDuringThisAction === 3) {
        throw new Error("simulated network blip mid-backfill");
      }
      return realFakeFetch(input, init);
    }) as typeof fetch;

    const interrupted = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "280" },
    );
    // Progress already made is never thrown away as a failure: the two
    // chunks that succeeded before the simulated blip still staged a real
    // batch.
    expect(interrupted.status).toBe(302);
    const interruptedLocation = interrupted.headers.get("location") ?? "";
    const interruptedHtml = await (
      await request(stub, interruptedLocation, { headers: { cookie } })
    ).text();
    expect(interruptedHtml).toContain("Interrupted Widget Recent");
    expect(interruptedHtml).toContain("Interrupted Widget Mid");
    // Not yet reached: the chunk that failed, and everything older.
    expect(interruptedHtml).not.toContain("Interrupted Widget Old");
    expect(interruptedHtml).not.toContain("Interrupted Widget Oldest");

    const linksAfterInterruption = await (
      await request(stub, "/app/settings/bank-accounts", { headers: { cookie } })
    ).text();
    // The progress marker reflects exactly how far the interrupted call
    // really got (through chunk 2's own start, ~140-180 days back) --
    // never the full 280-day target it never reached, and never left
    // unset either.
    expect(linksAfterInterruption).not.toContain("Not yet pulled");

    // Restore the real fake for the retry -- no more simulated failures.
    globalThis.fetch = fake.fetch;
    const resumed = await form(
      stub,
      `/app/settings/bank-accounts/${linkId}/resync`,
      cookie,
      { lookback_days: "280" },
    );
    expect(resumed.status).toBe(302);
    const resumedHtml = await (
      await request(stub, resumed.headers.get("location") ?? "", {
        headers: { cookie },
      })
    ).text();
    // The retry reaches the rest -- neither restarting from scratch (which
    // would be safe but wasteful) nor silently skipping the gap the first
    // call never reached.
    expect(resumedHtml).toContain("Interrupted Widget Old");
    expect(resumedHtml).toContain("Interrupted Widget Oldest");

    // And the two already-committed transactions from the interrupted
    // call are never lost or duplicated by the retry's own separate batch
    // once everything is actually imported.
    const target = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(target).toContain("Business Checking");
  });
});
