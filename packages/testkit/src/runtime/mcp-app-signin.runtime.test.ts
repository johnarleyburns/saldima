// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { sha256Base64Url, totpCode } from "../../../../apps/web/src/auth.ts";
import type { KvNamespaceLike } from "../../../../apps/web/src/ports/cloudflare-kv.ts";
import { request, setUpVerifiedOwnerWithSecret } from "./mcp-oauth-helpers.ts";

interface NamespaceStub {
  fetch(request: Request): Promise<Response>;
}
interface NamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): NamespaceStub;
}
declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: NamespaceLike;
    MCP_GATEWAY: NamespaceLike;
    KV: KvNamespaceLike;
  }
}
interface SqlStateLike {
  storage: {
    sql: { exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] } };
  };
}
interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

const ORIGIN = "https://mcp.saldima.com";
const APP = "saldima-ios";
const APP_REDIRECT = "https://saldima.com/ios/callback";
const VERIFIER = "app-sign-in-test-verifier-0123456789abcdefghij";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** One disposable book and a gateway of its own to sign in through. */
async function setUp(name: string) {
  const host = `${name}.saldima.com`;
  const email = `${name}@example.test`;
  const book = env.BOOK.get(env.BOOK.idFromName(`tenant-${name}`));
  const { cookie, secret } = await setUpVerifiedOwnerWithSecret(
    book,
    email,
    Date.now(),
    host,
  );
  await env.KV.put(`host:${host}`, `tenant-${name}`);
  await env.KV.put(
    `tenant:tenant-${name}`,
    JSON.stringify({ name, host, plan: "monthly", email }),
  );
  const gateway = env.MCP_GATEWAY.get(env.MCP_GATEWAY.idFromName(`gateway-${name}`));
  const send = (path: string, init: RequestInit = {}) =>
    gateway.fetch(
      new Request(`${ORIGIN}${path}`, {
        redirect: "manual",
        ...init,
        headers: { Origin: ORIGIN, ...(init.headers ?? {}) },
      }),
    );
  const post = (path: string, values: Record<string, string>) =>
    send(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(values),
    });
  const register = (clientName: string) =>
    send("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: ["https://client.example/callback"],
      }),
    });
  const query = async (client: string, redirect: string, more = {}) =>
    new URLSearchParams({
      response_type: "code",
      client_id: client,
      redirect_uri: redirect,
      state: "app-state",
      code_challenge: await sha256Base64Url(VERIFIER),
      code_challenge_method: "S256",
      ...more,
    }).toString();
  const sql = (statement: string, ...bindings: unknown[]) =>
    runInDurableObject(
      book as unknown as Parameters<typeof runInDurableObject>[0],
      (_instance: unknown, state: unknown) =>
        (state as SqlStateLike).storage.sql.exec(statement, ...bindings).toArray(),
    ) as Promise<Array<Record<string, unknown>>>;
  const logIn = async (client = APP, redirect = APP_REDIRECT) => {
    // A code works once; forget the last one rather than wait for the next.
    await sql("UPDATE gcw_credentials SET totp_last_counter = NULL");
    const totp = await totpCode(secret, Date.now());
    return post(`/oauth/authorize?${await query(client, redirect)}`, {
      email,
      password: "correct horse battery staple",
      totp,
      book: "",
    });
  };
  const exchange = async (location: string | null, client = APP) => {
    const url = new URL(location ?? "");
    const response = await post("/oauth/token", {
      grant_type: "authorization_code",
      code: url.searchParams.get("code") ?? "",
      redirect_uri: `${url.origin}${url.pathname}`,
      client_id: client,
      code_verifier: VERIFIER,
    });
    expect(response.status).toBe(200);
    return (await response.json()) as Tokens;
  };
  const setBooks = (books: unknown) =>
    runInDurableObject(
      gateway as unknown as Parameters<typeof runInDurableObject>[0],
      (instance: unknown) => {
        const gatewayObject = instance as { env: object };
        gatewayObject.env = { ...gatewayObject.env, BOOK: books };
      },
    );
  /** Runs `during` with every book answering only this. */
  const whileBookAnswers = async (status: number, during: () => Promise<void>) => {
    await setBooks({
      idFromName: (id: string) => env.BOOK.idFromName(id),
      get: () => ({ fetch: async () => new Response("no", { status }) }),
    });
    await during();
    await setBooks(env.BOOK);
  };
  const refresh = (token: string, client = APP) =>
    post("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: token,
      client_id: client,
    });
  const refreshed = async (token: string, client = APP) => {
    const response = await refresh(token, client);
    expect(response.status).toBe(200);
    return (await response.json()) as Tokens;
  };
  const rpc = (token: string, method: string, params: object = {}) =>
    send("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const use = async (token: string) => (await rpc(token, "tools/list")).status;
  const signIn = async () => exchange((await logIn()).headers.get("location"));
  return {
    book,
    cookie,
    host,
    send,
    post,
    register,
    query,
    logIn,
    exchange,
    refresh,
    refreshed,
    whileBookAnswers,
    rpc,
    use,
    sql,
    signIn,
  };
}

const registered = async (response: Response) => {
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
};

describe("the iPhone app's fixed client", () => {
  it("goes straight back to the app after sign-in; other clients still ask", async () => {
    const t = await setUp("app-direct");
    const signedIn = await t.logIn();
    expect(signedIn.status).toBe(302);
    const back = new URL(signedIn.headers.get("location") ?? "");
    expect(`${back.origin}${back.pathname}`).toBe(APP_REDIRECT);
    expect(back.searchParams.get("state")).toBe("app-state");
    const tokens = await t.exchange(back.toString());
    expect(await t.use(tokens.access_token)).toBe(200);

    // The code works once.
    const again = await t.post("/oauth/token", {
      grant_type: "authorization_code",
      code: back.searchParams.get("code") ?? "",
      redirect_uri: APP_REDIRECT,
      client_id: APP,
      code_verifier: VERIFIER,
    });
    expect(again.status).toBe(400);

    const page = await (
      await request(
        t.book,
        "/app/settings/mcp-connections",
        { headers: { cookie: t.cookie } },
        t.host,
      )
    ).text();
    expect(page).toContain("Saldima for iPhone");

    const other = await registered(await t.register("Some assistant"));
    const consent = await t.logIn(other, "https://client.example/callback");
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("Approve MCP access");
  });

  it("refuses any other redirect, and sign-in without PKCE", async () => {
    const t = await setUp("app-redirects");
    for (const redirect of [
      `${APP_REDIRECT}/`,
      `${APP_REDIRECT}?x=1`,
      "https://www.saldima.com/ios/callback",
      "http://saldima.com/ios/callback",
      "https://evil.example/ios/callback",
      "http://127.0.0.1:9999/callback",
    ]) {
      const page = await t.send(`/oauth/authorize?${await t.query(APP, redirect)}`);
      expect(page.status, redirect).toBe(400);
      expect((await t.logIn(APP, redirect)).status, redirect).toBe(400);
    }
    for (const more of [{ code_challenge: "" }, { code_challenge_method: "plain" }]) {
      const page = await t.send(
        `/oauth/authorize?${await t.query(APP, APP_REDIRECT, more)}`,
      );
      expect(page.status).toBe(302);
      expect(page.headers.get("location")).toContain("error=invalid_request");
    }
  });

  it("cannot be impersonated by registering its name", async () => {
    const t = await setUp("app-name");
    for (const name of [
      "Saldima for iPhone",
      " saldima  FOR iphone ",
      "Saldima-for-iPhone",
    ]) {
      const refused = await t.register(name);
      expect(refused.status, name).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "invalid_client_metadata" });
      const onBook = await request(
        t.book,
        "/oauth/register",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: name,
            redirect_uris: ["https://client.example/callback"],
          }),
        },
        t.host,
      );
      expect(onBook.status, name).toBe(400);
    }
    // A stranger's client reaches none of the app's own tools.
    const other = await registered(await t.register("Saldima helper"));
    const consent = await (
      await t.logIn(other, "https://client.example/callback")
    ).text();
    const approved = await t.post("/oauth/authorize/decision", {
      handle: /name="handle" value="([^"]+)"/.exec(consent)?.[1] ?? "",
      decision: "approve",
    });
    const tokens = await t.exchange(approved.headers.get("location"), other);
    const call = await t.rpc(tokens.access_token, "tools/call", {
      name: "create_receipt",
      arguments: {},
    });
    expect(await call.text()).toContain("app_only");
    const listed = await (await t.rpc(tokens.access_token, "tools/list")).text();
    expect(listed).not.toContain('"create_receipt"');
  });
});

describe("staying signed in on the phone", () => {
  it("survives a refresh whose reply was lost", async () => {
    const t = await setUp("app-lost-reply");
    const first = await t.signIn();
    expect(await t.use(first.access_token)).toBe(200);
    const lost = await t.refreshed(first.refresh_token);
    const second = await t.refreshed(first.refresh_token);
    // Only the newest pair is good.
    expect(await t.use(lost.access_token)).toBe(401);
    expect((await t.refresh(lost.refresh_token)).status).toBe(400);
    expect(await t.use(second.access_token)).toBe(200);
    expect(await t.use(first.access_token)).toBe(401);
    const third = await t.refreshed(second.refresh_token);
    expect(await t.use(third.access_token)).toBe(200);
  });

  it("leaves one working pair when two refreshes race", async () => {
    const t = await setUp("app-race");
    const first = await t.signIn();
    const pairs = await Promise.all([
      t.refreshed(first.refresh_token),
      t.refreshed(first.refresh_token),
    ]);
    const statuses = [];
    for (const pair of pairs) statuses.push(await t.use(pair.access_token));
    expect(statuses.sort()).toEqual([200, 401]);
  });

  it("signs the phone out when an old token returns after the new one was used", async () => {
    const t = await setUp("app-stolen");
    const first = await t.signIn();
    const second = await t.refreshed(first.refresh_token);
    expect(await t.use(second.access_token)).toBe(200);
    expect((await t.refresh(first.refresh_token)).status).toBe(400);
    expect(await t.use(second.access_token)).toBe(401);
    expect((await t.refresh(second.refresh_token)).status).toBe(400);
  });

  it("treats a second refresh as use of the pair", async () => {
    const t = await setUp("app-chain");
    const first = await t.signIn();
    const second = await t.refreshed(first.refresh_token);
    const third = await t.refreshed(second.refresh_token);
    expect((await t.refresh(first.refresh_token)).status).toBe(400);
    expect(await t.use(third.access_token)).toBe(401);
  });

  it("allows the retry for 24 hours only", async () => {
    const t = await setUp("app-retry-window");
    const first = await t.signIn();
    await t.refreshed(first.refresh_token);
    await t.sql(
      "UPDATE gcw_oauth_tokens SET superseded_at = ? WHERE superseded_at IS NOT NULL",
      new Date(Date.now() - DAY - HOUR).toISOString(),
    );
    expect((await t.refresh(first.refresh_token)).status).toBe(400);
  });

  it("slides for 90 days with no overall limit, and forgets expired pairs", async () => {
    const t = await setUp("app-window");
    const first = await t.signIn();
    await t.sql(
      "UPDATE gcw_oauth_tokens SET first_granted_at = ?",
      new Date(Date.now() - 400 * DAY).toISOString(),
    );
    const second = await t.refreshed(first.refresh_token);
    const [live] = await t.sql(
      "SELECT refresh_expires_at FROM gcw_oauth_tokens WHERE superseded_at IS NULL",
    );
    const left = Date.parse(String(live?.refresh_expires_at)) - Date.now();
    expect(left).toBeGreaterThan(89 * DAY);
    expect(left).toBeLessThanOrEqual(90 * DAY);

    const past = new Date(Date.now() - HOUR).toISOString();
    await t.sql(
      "UPDATE gcw_oauth_tokens SET refresh_expires_at = ? WHERE superseded_at IS NOT NULL",
      past,
    );
    const third = await t.refreshed(second.refresh_token);
    expect(await t.sql("SELECT 1 FROM gcw_oauth_tokens")).toHaveLength(2);
    await t.sql("UPDATE gcw_oauth_tokens SET refresh_expires_at = ?", past);
    expect((await t.refresh(third.refresh_token)).status).toBe(400);
  });

  it("is asked to try again, not signed out, while the book cannot answer", async () => {
    const t = await setUp("app-outage");
    const first = await t.signIn();
    for (const status of [500, 503, 429]) {
      await t.whileBookAnswers(status, async () => {
        const response = await t.refresh(first.refresh_token);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: "temporarily_unavailable" });
      });
    }
    // Nothing was lost: the same token still works.
    await t.refreshed(first.refresh_token);
  });

  it("belongs to the app: another client id cannot refresh or disturb it", async () => {
    const t = await setUp("app-wrong-client");
    const first = await t.signIn();
    expect((await t.refresh(first.refresh_token, "someone-else")).status).toBe(400);
    expect(await t.use(first.access_token)).toBe(200);
  });
});

describe("signing out", () => {
  it("ends the whole sign-in from either token, and always answers 200", async () => {
    const t = await setUp("app-revoke");
    const metadata = (await (
      await t.send("/.well-known/oauth-authorization-server")
    ).json()) as Record<string, unknown>;
    expect(metadata.revocation_endpoint).toBe(`${ORIGIN}/oauth/revoke`);

    const first = await t.signIn();
    const second = await t.refreshed(first.refresh_token);
    const wrong = await t.post("/oauth/revoke", {
      token: second.refresh_token,
      client_id: "someone-else",
    });
    expect(wrong.status).toBe(200);
    expect(await t.use(second.access_token)).toBe(200);

    const out = await t.post("/oauth/revoke", {
      token: second.access_token,
      client_id: APP,
    });
    expect(out.status).toBe(200);
    expect(await t.use(second.access_token)).toBe(401);
    expect((await t.refresh(second.refresh_token)).status).toBe(400);
    expect((await t.refresh(first.refresh_token)).status).toBe(400);
    expect(await t.sql("SELECT 1 FROM gcw_oauth_tokens")).toHaveLength(0);

    for (const token of ["", "nonsense", second.refresh_token]) {
      const reply = await t.post("/oauth/revoke", { token, client_id: APP });
      expect(reply.status).toBe(200);
    }
  });

  it("leaves another phone signed in", async () => {
    const t = await setUp("app-two-phones");
    const phone = await t.signIn();
    const other = await t.signIn();
    await t.post("/oauth/revoke", { token: phone.refresh_token, client_id: APP });
    expect(await t.use(phone.access_token)).toBe(401);
    expect(await t.use(other.access_token)).toBe(200);
  });
});
