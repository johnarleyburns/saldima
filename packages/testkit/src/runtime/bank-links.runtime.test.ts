// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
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
