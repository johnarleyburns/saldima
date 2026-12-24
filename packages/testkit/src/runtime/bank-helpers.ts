// SPDX-License-Identifier: AGPL-3.0-only
import type { SimplefinAccount } from "@saldima/importers";
import type { FakeSimplefin } from "@saldima/testkit";
import { expect } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";

/** Drives the real sign-up and bank-linking pages for bank runtime tests. */

const PASSWORD = "correct horse battery staple";

export function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing cookie");
  return header.split(";")[0] ?? "";
}

export async function request(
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

export function form(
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

export function accountGuid(html: string, name: string): string {
  const match = new RegExp(
    `data-account-guid="([0-9a-f]{32})" data-account-name="${name}"`,
  ).exec(html);
  if (!match?.[1]) throw new Error(`missing account ${name}`);
  return match[1];
}

export async function setupTenant(
  stub: {
    fetch(request: Request): Promise<Response>;
  },
  now: number,
): Promise<{ cookie: string; checking: string }> {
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
    code: await totpCode(secret, now),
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
export function bankLinkIdFor(listHtml: string, simplefinAccountName: string): string {
  const items = listHtml.split('<li class="card" id="bank-link-').slice(1);
  for (const item of items) {
    if (item.includes(`<strong>${simplefinAccountName}</strong>`)) {
      const id = /^([0-9a-f]{32})"/.exec(item)?.[1];
      if (id) return id;
    }
  }
  throw new Error(`missing link id for "${simplefinAccountName}" in list page`);
}

export async function claimAndLink(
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
