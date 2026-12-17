// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />

/**
 * Shared workerd-runtime helpers for driving a `Book` Durable Object
 * through the MCP OAuth 2.1 flow (DCR -> authorize -> code exchange),
 * reused by both `mcp-oauth.runtime.test.ts` (the authorization server
 * itself) and `mcp-tools.runtime.test.ts` (the `tools/call` surface it
 * gates) -- one implementation of the flow, not two drifting copies.
 */

import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import { sha256Base64Url, totpCode } from "../../../../apps/web/src/auth.ts";

export interface BookStubLike {
  fetch(request: Request): Promise<Response>;
}

interface SqlStateLike {
  storage: {
    sql: { exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] } };
  };
}

/**
 * Reaches past the Book DO's own `fetch` handler, straight into its real
 * SQLite storage, to back-date every session row this tenant has -- the
 * deterministic, no-sleeping way to put a session outside its 1-hour
 * inactivity window (see `INACTIVITY_SECONDS` in `book.ts`) for OAuth-flow
 * tests that need a session cookie which *exists* but fails the inactivity
 * check, as opposed to no cookie at all.
 */
export async function setSessionLastActiveAt(
  stub: BookStubLike,
  iso: string,
): Promise<void> {
  await runInDurableObject(
    stub as Parameters<typeof runInDurableObject>[0],
    (_instance: unknown, state: unknown) => {
      (state as SqlStateLike).storage.sql.exec(
        "UPDATE gcw_sessions SET last_active_at = ?",
        iso,
      );
    },
  );
}

/**
 * Reaches past the Book DO's own `fetch` handler, straight into its real
 * SQLite storage, to back-date every `gcw_oauth_tokens` row this tenant
 * has -- the deterministic, no-sleeping way to put a connection's real
 * original-approval instant far enough in the past for a refresh-token
 * absolute-lifetime-ceiling test to observe the ceiling actually binding,
 * without waiting 180 real days. Same pattern as `setSessionLastActiveAt`.
 */
export async function backDateOauthTokenFirstGrantedAt(
  stub: BookStubLike,
  iso: string,
): Promise<void> {
  await runInDurableObject(
    stub as Parameters<typeof runInDurableObject>[0],
    (_instance: unknown, state: unknown) => {
      (state as SqlStateLike).storage.sql.exec(
        "UPDATE gcw_oauth_tokens SET first_granted_at = ?",
        iso,
      );
    },
  );
}

export function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing session cookie");
  return header.split(";")[0] ?? "";
}

export async function request(
  stub: BookStubLike,
  path: string,
  init: RequestInit = {},
  host = "alice.localhost",
): Promise<Response> {
  return stub.fetch(
    new Request(`https://${host}${path}`, {
      redirect: "manual",
      ...init,
      headers: {
        Origin: `https://${host}`,
        ...(init.headers ?? {}),
      },
    }),
  );
}

/**
 * Owner provisioning + TOTP enrollment, matching `book.runtime.test.ts`'s
 * flow. `now` is the caller's own `Date.now()` (this file is not a clock
 * adapter and must not read wall-clock time itself -- the AST gate
 * enforces that even in test support code), used only to compute the TOTP
 * code this step submits.
 */
export async function setUpVerifiedOwnerWithSecret(
  stub: BookStubLike,
  email: string,
  now: number,
  host = "alice.localhost",
): Promise<{ cookie: string; secret: string }> {
  const setup = await request(
    stub,
    "/app/setup",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "local-setup-token",
        name: "MCP Owner",
        email,
        password: "correct horse battery staple",
        template: "personal",
      }),
    },
    host,
  );
  expect(setup.status).toBe(302);
  const cookie = cookieFrom(setup);
  const totpPage = await request(
    stub,
    "/app/security/totp",
    { headers: { cookie } },
    host,
  );
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await totpPage.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  const verified = await request(
    stub,
    "/app/security/totp",
    {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: await totpCode(secret, now) }),
    },
    host,
  );
  expect(verified.status).toBe(302);
  return { cookie, secret };
}

export async function setUpVerifiedOwner(
  stub: BookStubLike,
  email: string,
  now: number,
  host = "alice.localhost",
): Promise<string> {
  return (await setUpVerifiedOwnerWithSecret(stub, email, now, host)).cookie;
}

export async function registerClient(
  stub: BookStubLike,
  redirectUri: string,
  host = "alice.localhost",
): Promise<string> {
  const response = await request(
    stub,
    "/oauth/register",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Test MCP Client",
        redirect_uris: [redirectUri],
      }),
    },
    host,
  );
  expect(response.status).toBe(201);
  const body = (await response.json()) as { client_id: string };
  expect(body.client_id).toBeTruthy();
  return body.client_id;
}

/** Drives GET+POST /oauth/authorize to a freshly-issued, unredeemed code. */
export async function authorizeAndApprove(
  stub: BookStubLike,
  cookie: string,
  clientId: string,
  redirectUri: string,
  codeChallenge: string,
  state: string,
  host = "alice.localhost",
): Promise<string> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "mcp",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  }).toString();

  const consentPage = await request(
    stub,
    `/oauth/authorize?${query}`,
    { headers: { cookie } },
    host,
  );
  expect(consentPage.status).toBe(200);
  const handle = /name="handle" value="([^"]+)"/.exec(await consentPage.text())?.[1];
  if (!handle) throw new Error("missing consent handle");

  const decision = await request(
    stub,
    "/oauth/authorize",
    {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle, decision: "approve" }),
    },
    host,
  );
  expect(decision.status).toBe(302);
  const redirectUrl = new URL(decision.headers.get("location") ?? "");
  expect(redirectUrl.searchParams.get("state")).toBe(state);
  const code = redirectUrl.searchParams.get("code");
  if (!code) throw new Error("missing authorization code");
  return code;
}

/** Full DCR -> authorize -> code exchange, returning a ready-to-use access token. */
export async function mintAccessToken(
  stub: BookStubLike,
  email: string,
  now: number,
  host = "alice.localhost",
): Promise<string> {
  const cookie = await setUpVerifiedOwner(stub, email, now, host);
  const clientId = await registerClient(
    stub,
    "https://mcp-client.example/callback",
    host,
  );
  const verifier = "mcp-tools-runtime-test-verifier-0123456789abcdefghijk";
  const challenge = await sha256Base64Url(verifier);
  const code = await authorizeAndApprove(
    stub,
    cookie,
    clientId,
    "https://mcp-client.example/callback",
    challenge,
    "s1",
    host,
  );
  const tokenResponse = await request(
    stub,
    "/oauth/token",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://mcp-client.example/callback",
        client_id: clientId,
        code_verifier: verifier,
      }),
    },
    host,
  );
  expect(tokenResponse.status).toBe(200);
  const { access_token } = (await tokenResponse.json()) as { access_token: string };
  return access_token;
}

/**
 * A second (or third, ...) independent access token for an owner who has
 * already completed setup + TOTP enrollment and handed us their session
 * cookie -- registers its own OAuth client and runs its own code exchange,
 * so the returned token is a wholly separate `gcw_oauth_tokens` row (and,
 * for `switch_book`, a wholly separate "current book") from any other
 * token minted the same way for the same owner.
 */
export async function mintAccessTokenForExistingOwner(
  stub: BookStubLike,
  cookie: string,
  host = "alice.localhost",
): Promise<string> {
  const clientId = await registerClient(
    stub,
    "https://mcp-client.example/callback",
    host,
  );
  const verifier = `existing-owner-verifier-${crypto.randomUUID()}`;
  const challenge = await sha256Base64Url(verifier);
  const code = await authorizeAndApprove(
    stub,
    cookie,
    clientId,
    "https://mcp-client.example/callback",
    challenge,
    "s1",
    host,
  );
  const tokenResponse = await request(
    stub,
    "/oauth/token",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://mcp-client.example/callback",
        client_id: clientId,
        code_verifier: verifier,
      }),
    },
    host,
  );
  expect(tokenResponse.status).toBe(200);
  const { access_token } = (await tokenResponse.json()) as { access_token: string };
  return access_token;
}
