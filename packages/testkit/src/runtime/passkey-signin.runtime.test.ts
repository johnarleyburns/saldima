// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../../../apps/web/src/app.ts";
import { sha256Base64Url } from "../../../../apps/web/src/auth.ts";
import type { KvNamespaceLike } from "../../../../apps/web/src/ports/cloudflare-kv.ts";
import { passkeyDevice } from "../passkey-device.ts";
import { request, setUpVerifiedOwnerWithSecret } from "./mcp-oauth-helpers.ts";

interface Stub {
  fetch(request: Request): Promise<Response>;
}
interface NamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): Stub;
}
declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: NamespaceLike;
    MCP_GATEWAY: NamespaceLike;
    KV: KvNamespaceLike;
  }
}

const PASSWORD = "correct horse battery staple";
const GATEWAY = "https://mcp.saldima.com";
const SITE = "https://saldima.com";
const REFUSED = /That passkey didn('|&#39;)t work/;
const APP_REDIRECT = "https://saldima.com/ios/callback";
const VERIFIER = "passkey-sign-in-test-verifier-0123456789abcdefg";

type Device = Awaited<ReturnType<typeof passkeyDevice>>;

/**
 * A disposable book whose owner has one passkey. Here no shared site id is
 * set, so each page's own host is the id, and the stand-in device signs for
 * whichever page asks.
 */
async function ownerWithPasskey(name: string, counter = 0) {
  const host = `${name}.saldima.com`;
  const book = env.BOOK.get(env.BOOK.idFromName(`tenant-${name}`));
  const { cookie } = await setUpVerifiedOwnerWithSecret(
    book,
    `${name}@example.test`,
    Date.now(),
    host,
  );
  await env.KV.put(`host:${host}`, `tenant-${name}`);
  await env.KV.put(
    `tenant:tenant-${name}`,
    JSON.stringify({ name, host, email: `${name}@example.test` }),
  );
  const json = async (path: string, body: object) =>
    request(
      book,
      path,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      host,
    );
  const options = (await (
    await json("/app/settings/passkeys/options", { password: PASSWORD })
  ).json()) as { challenge: string; rpId: string; userHandle: string };
  const device = await passkeyDevice();
  const added = await json("/app/settings/passkeys", {
    name: "Phone",
    challenge: options.challenge,
    ...(await device.create({
      challenge: options.challenge,
      origin: `https://${host}`,
      rpId: options.rpId,
      counter,
    })),
  });
  expect(added.status).toBe(201);
  return { host, book, device, handle: options.userHandle };
}

const gateway = env.MCP_GATEWAY.get(env.MCP_GATEWAY.idFromName("passkey-gateway"));
const site = createApp();

/** Sends a form or empty post to one of the three sign-in pages. */
function post(url: string, fields: Record<string, string> = {}, origin?: string) {
  const target = new URL(url);
  const sent = new Request(url, {
    method: "POST",
    redirect: "manual",
    headers: {
      Origin: origin ?? target.origin,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields),
  });
  if (target.origin === GATEWAY) return gateway.fetch(sent);
  if (target.origin === SITE) return site.fetch(sent, env as never);
  const name = target.hostname.split(".")[0];
  return env.BOOK.get(env.BOOK.idFromName(`tenant-${name}`)).fetch(sent);
}

/** Presses the passkey button on a page and returns what would be posted. */
async function press(
  page: string,
  owner: { device: Device; handle: string },
  change: Record<string, unknown> = {},
): Promise<Record<string, string>> {
  const offered = await post(page);
  expect(offered.status).toBe(200);
  expect(offered.headers.get("cache-control")).toBe("no-store");
  const { challenge, rpId } = (await offered.json()) as {
    challenge: string;
    rpId: string;
  };
  return {
    challenge,
    userHandle: owner.handle,
    credentialId: owner.device.credentialId,
    ...(await owner.device.get({
      challenge,
      origin: new URL(page).origin,
      rpId,
      ...change,
    })),
  };
}

const authorizeQuery = async () =>
  new URLSearchParams({
    response_type: "code",
    client_id: "saldima-ios",
    redirect_uri: APP_REDIRECT,
    state: "s",
    code_challenge: await sha256Base64Url(VERIFIER),
    code_challenge_method: "S256",
  }).toString();

const pages = async (host: string) => [
  {
    ask: `${GATEWAY}/oauth/passkey-challenge`,
    send: `${GATEWAY}/oauth/passkey?${await authorizeQuery()}`,
    lands: APP_REDIRECT,
  },
  {
    ask: `${SITE}/signin/passkey-challenge`,
    send: `${SITE}/signin/passkey`,
    lands: `https://${host}/app/login/handoff`,
  },
  {
    ask: `https://${host}/app/login/passkey-challenge`,
    send: `https://${host}/app/login/passkey`,
    lands: "/app/accounts",
  },
];

describe("signing in with a passkey", () => {
  it("works on all three pages, once for each answer", async () => {
    const owner = await ownerWithPasskey("pks-all");
    for (const page of await pages(owner.host)) {
      const answer = await press(page.ask, owner);
      const signedIn = await post(page.send, answer);
      expect(signedIn.status, page.send).toBe(302);
      expect(signedIn.headers.get("location"), page.send).toMatch(
        new RegExp(`^${page.lands.replaceAll(/[.?/]/g, "\\$&")}`),
      );
      const again = await post(page.send, answer);
      expect(again.status).toBe(200);
      expect(await again.text()).toMatch(REFUSED);
    }
  });

  it("gives the app a working token", async () => {
    const owner = await ownerWithPasskey("pks-token");
    const answer = await press(`${GATEWAY}/oauth/passkey-challenge`, owner);
    const signedIn = await post(
      `${GATEWAY}/oauth/passkey?${await authorizeQuery()}`,
      answer,
    );
    const code = new URL(signedIn.headers.get("location") ?? "").searchParams.get(
      "code",
    );
    const reply = await post(`${GATEWAY}/oauth/token`, {
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: APP_REDIRECT,
      client_id: "saldima-ios",
      code_verifier: VERIFIER,
    });
    expect(reply.status).toBe(200);
    const { access_token: token } = (await reply.json()) as { access_token: string };
    const listed = await gateway.fetch(
      new Request(`${GATEWAY}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(await listed.text()).toContain("get_overview");
  });

  it("opens a session that needs no 6-digit code, and the link works once", async () => {
    const owner = await ownerWithPasskey("pks-session");
    const answer = await press(`${SITE}/signin/passkey-challenge`, owner);
    const sent = await post(`${SITE}/signin/passkey`, answer);
    const link = new URL(sent.headers.get("location") ?? "");
    const open = () =>
      request(owner.book, `${link.pathname}${link.search}`, {}, owner.host);
    const opened = await open();
    expect(opened.headers.get("location")).toBe("/app/accounts");
    const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const accounts = await request(
      owner.book,
      "/app/accounts",
      { headers: { cookie } },
      owner.host,
    );
    expect(accounts.status).toBe(200);
    expect((await open()).status).toBe(400);
  });
});

describe("what is refused", () => {
  it("says exactly the same thing whatever went wrong", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const owner = await ownerWithPasskey("pks-refuse");
    const other = await ownerWithPasskey("pks-other");
    for (const page of await pages(owner.host)) {
      const good = () => press(page.ask, owner);
      const cases: Array<Record<string, string>> = [
        {},
        { ...(await good()), userHandle: "nobody" },
        { ...(await good()), userHandle: "x".repeat(4000) },
        { ...(await good()), userHandle: other.handle },
        { ...(await good()), credentialId: other.device.credentialId },
        { ...(await good()), challenge: "bm90IG91cnM" },
        await press(page.ask, { device: other.device, handle: owner.handle }),
        await press(page.ask, owner, { origin: "https://evil.example" }),
        await press(page.ask, owner, { flags: 0b00001 }),
      ];
      const bodies = new Set<string>();
      for (const answer of cases) {
        const refused = await post(page.send, answer);
        expect(refused.status).toBe(200);
        expect(refused.headers.get("set-cookie")).toBeNull();
        bodies.add(await refused.text());
      }
      expect(bodies.size, page.send).toBe(1);
      expect([...bodies][0]).toMatch(REFUSED);
      const posted = await post(page.send, await good(), "https://evil.example");
      expect(posted.status).toBe(403);
    }
    quiet.mockRestore();
  });

  it("does not accept an answer made for another page", async () => {
    const owner = await ownerWithPasskey("pks-crossed");
    const [gatewayPage, sitePage] = await pages(owner.host);
    const answer = await press(gatewayPage?.ask ?? "", owner);
    const refused = await post(sitePage?.send ?? "", answer);
    expect(await refused.text()).toMatch(REFUSED);
  });

  it("notices a copied passkey by its counter", async () => {
    const owner = await ownerWithPasskey("pks-counter", 5);
    const page = (await pages(owner.host))[2];
    const at = async (counter: number) =>
      (await post(page?.send ?? "", await press(page?.ask ?? "", owner, { counter })))
        .status;
    expect(await at(6)).toBe(302);
    expect(await at(6)).toBe(200);
    expect(await at(7)).toBe(302);
  });

  it("does not answer strangers on the internal route", async () => {
    const owner = await ownerWithPasskey("pks-internal");
    const reply = await request(
      owner.book,
      "/internal/passkey/authenticate",
      { method: "POST", body: "{}" },
      owner.host,
    );
    expect(reply.status).toBe(403);
  });
});
