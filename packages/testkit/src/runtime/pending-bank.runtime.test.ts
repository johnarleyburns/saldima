// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import type { SimplefinAccount } from "@saldima/importers";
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

interface SqlStateLike {
  storage: { sql: { exec(query: string, ...bindings: unknown[]): unknown } };
}

/** Ages every staged batch and sync watermark, as if the sync happened then. */
async function ageStagedSync(stub: unknown, iso: string): Promise<void> {
  await runInDurableObject(
    stub as Parameters<typeof runInDurableObject>[0],
    (_instance: unknown, state: unknown) => {
      const { sql } = (state as SqlStateLike).storage;
      sql.exec("UPDATE gcw_import_batches SET created_at = ?", iso);
      sql.exec("UPDATE gcw_bank_links SET last_synced_at = ?", iso);
    },
  );
}

describe("SimpleFIN: a synced but unreviewed transaction is never lost", () => {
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

  it("still offers Monday's unreviewed transaction after Wednesday's sync", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-pending-bank-not-lost"));
    const { cookie, checking } = await setupTenant(stub);
    const now = Math.floor(Date.now() / 1000);
    const { linkId } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "500.00",
        transactions: [
          {
            id: "txn-old",
            posted: now - 10 * 86400,
            amount: "-84.17",
            description: "OFFICE DEPOT 1123",
          },
          {
            id: "txn-new",
            posted: now - 3600,
            amount: "-12.00",
            description: "PARKING",
          },
        ],
      },
    ]);
    const sync = () =>
      form(stub, `/app/settings/bank-accounts/${linkId}/sync`, cookie, {});
    const review = async (response: Response) =>
      (
        await request(stub, response.headers.get("location") ?? "", {
          headers: { cookie },
        })
      ).text();

    // First sync finds both. The owner looks, but doesn't import.
    expect(await review(await sync())).toContain("OFFICE DEPOT 1123");
    await ageStagedSync(stub, new Date(Date.now() - 2 * 86400_000).toISOString());

    // Two days later: the unreviewed transaction must still be offered.
    const second = await review(await sync());
    expect(second).toContain("PARKING");
    expect(second).toContain("OFFICE DEPOT 1123");
  });

  it("leaves rows waiting when a review is cancelled", async () => {
    const { cookie, sync, review, stub } = await linkedBook("tenant-pending-cancel");
    const batch = (await sync()).headers.get("location") ?? "";
    await form(stub, `${batch}/cancel`, cookie, {});
    expect(await review(await sync())).toContain("OFFICE DEPOT 1123");
  });

  it("offers an imported transaction never again, and its id travels in the exported file", async () => {
    const { cookie, checking, sync, review, stub } = await linkedBook(
      "tenant-pending-imported",
    );
    const batch = (await sync()).headers.get("location") ?? "";
    const page = await (await request(stub, batch, { headers: { cookie } })).text();
    const defaultAccount =
      /<select id="default-account"[\s\S]*?value="([0-9a-f]{32})"[^>]*selected/.exec(
        page,
      )?.[1];
    if (!defaultAccount) throw new Error("missing default account");
    const importAll = (path: string) =>
      form(stub, path, cookie, {
        default_account: defaultAccount,
        include_duplicates: "on",
      });
    expect((await importAll(batch)).status).toBe(302);
    const journal = async () =>
      (
        await (await request(stub, "/app/journal", { headers: { cookie } })).text()
      ).split("OFFICE DEPOT 1123").length - 1;
    const before = await journal();
    expect(before).toBeGreaterThan(0);

    // The same bank transactions come back in the next sync's overlap.
    const again = await sync();
    expect(await review(again)).not.toContain("OFFICE DEPOT 1123");
    expect(await review(again)).not.toContain("PARKING");
    await importAll(again.headers.get("location") ?? "");
    expect(await journal()).toBe(before);

    // Even with the queue itself gone, the ids are in the book.
    await runInDurableObject(
      stub as unknown as Parameters<typeof runInDurableObject>[0],
      (_instance: unknown, state: unknown) => {
        (state as SqlStateLike).storage.sql.exec("DELETE FROM gcw_pending_bank_rows");
      },
    );
    const exported = await request(stub, "/app/export/xml", { headers: { cookie } });
    const xml = await new Response(
      exported.body?.pipeThrough(new DecompressionStream("gzip")),
    ).text();
    expect(xml).toContain("<slot:key>saldima/simplefin-id</slot:key>");
    expect(xml).toContain("txn-old");
    expect(await review(await sync())).not.toContain("OFFICE DEPOT 1123");
    expect(checking).toMatch(/^[0-9a-f]{32}$/);
  });

  it("looks back 90 days once, to recover what earlier syncs lost", async () => {
    const { linkId, sync, review, stub, accessUrl } = await linkedBook(
      "tenant-pending-recovery",
    );
    const now = Math.floor(Date.now() / 1000);
    const day = 86400;
    // A link from before the queue existed, synced yesterday.
    await runInDurableObject(
      stub as unknown as Parameters<typeof runInDurableObject>[0],
      (_instance: unknown, state: unknown) => {
        const { sql } = (state as SqlStateLike).storage;
        const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
        sql.exec(
          `UPDATE gcw_bank_links
           SET queue_started_at = NULL, last_synced_at = ?, earliest_synced_at = ?
           WHERE id = ?`,
          iso(now - day),
          iso(now - 60 * day),
          linkId,
        );
      },
    );
    fake.setAccounts(accessUrl, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "500.00",
        transactions: [
          { id: "lost", posted: now - 40 * day, amount: "-31.10", description: "LOST" },
          { id: "new", posted: now - 3600, amount: "-12.00", description: "PARKING" },
        ],
      },
    ]);
    const startDates: number[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const start = new URL(
        input instanceof Request ? input.url : input,
      ).searchParams.get("start-date");
      if (start) startDates.push(Number(start));
      return real(input, init);
    }) as typeof fetch;

    const recovered = await review(await sync());
    expect(recovered).toContain("LOST");
    expect(recovered).toContain("PARKING");
    expect(Math.min(...startDates)).toBeLessThanOrEqual(now - 90 * day + 60);
    expect(Math.min(...startDates)).toBeGreaterThan(now - 91 * day);

    // From then on, only the normal one-day overlap.
    startDates.length = 0;
    await sync();
    expect(startDates.length).toBeGreaterThan(0);
    expect(Math.min(...startDates)).toBeGreaterThan(now - 2 * day);
  });

  it("posts once when the import button is pressed twice", async () => {
    const { cookie, checking, sync, stub } = await linkedBook("tenant-pending-double");
    const batch = (await sync()).headers.get("location") ?? "";
    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const sales = accountGuid(accounts, "Sales");
    expect(sales).not.toBe(checking);
    const press = () => form(stub, batch, cookie, { default_account: sales });
    const statuses = (await Promise.all([press(), press()])).map((r) => r.status);
    expect(statuses).toContain(302);
    expect(statuses.filter((status) => status === 302)).toHaveLength(1);
    const journal = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(journal.split("OFFICE DEPOT 1123").length - 1).toBe(1);
  });

  it("keeps a possible duplicate waiting when it is left out of an import", async () => {
    const { cookie, sync, review, stub, checking } = await linkedBook(
      "tenant-pending-duplicate",
    );
    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    // Typed in by hand on the same day, before the bank reported it.
    const other = /data-account-guid="([0-9a-f]{32})" data-account-name="Rent"/.exec(
      accounts,
    )?.[1];
    if (!other) throw new Error("missing Rent account");
    const posted = await form(stub, "/app/journal", cookie, {
      date: new Date(Date.now() - 10 * 86400_000).toISOString().slice(0, 10),
      description: "Paper",
      "split-account-0": checking,
      "split-amount-0": "-84.17",
      "split-account-1": other,
      "split-amount-1": "84.17",
    });
    expect(posted.status).toBe(302);
    const batch = (await sync()).headers.get("location") ?? "";
    const imported = await form(stub, batch, cookie, { default_account: other });
    expect(imported.status).toBe(302);
    const next = await review(await sync());
    expect(next).toContain("OFFICE DEPOT 1123");
    expect(next).toContain("Possible duplicate");
    expect(next).not.toContain("PARKING");
  });

  /** A book linked to one bank account holding the same two transactions as above. */
  async function linkedBook(tenant: string) {
    const stub = env.BOOK.get(env.BOOK.idFromName(tenant));
    const { cookie, checking } = await setupTenant(stub);
    const now = Math.floor(Date.now() / 1000);
    const { linkId, accessUrl } = await claimAndLink(stub, cookie, fake, checking, [
      {
        id: "acct-checking",
        name: "Everyday Checking",
        balance: "500.00",
        transactions: [
          {
            id: "txn-old",
            posted: now - 10 * 86400,
            amount: "-84.17",
            description: "OFFICE DEPOT 1123",
          },
          {
            id: "txn-new",
            posted: now - 3600,
            amount: "-12.00",
            description: "PARKING",
          },
        ],
      },
    ]);
    return {
      accessUrl,
      stub,
      cookie,
      checking,
      linkId,
      sync: () => form(stub, `/app/settings/bank-accounts/${linkId}/sync`, cookie, {}),
      review: async (response: Response) =>
        (
          await request(stub, response.headers.get("location") ?? "", {
            headers: { cookie },
          })
        ).text(),
    };
  }
});
