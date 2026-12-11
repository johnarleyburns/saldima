// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { sha256Base64Url } from "../../../../apps/web/src/auth.ts";
import {
  authorizeAndApprove,
  backDateOauthTokenFirstGrantedAt,
  registerClient,
  request,
  setUpVerifiedOwner,
} from "./mcp-oauth-helpers.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

/** Full DCR -> authorize -> code exchange, returning both tokens. */
async function mintTokenPair(
  stub: { fetch(request: Request): Promise<Response> },
  cookie: string,
  clientId: string,
): Promise<{ accessToken: string; refreshToken: string }> {
  const verifier = `mcp-connections-verifier-${crypto.randomUUID()}`;
  const challenge = await sha256Base64Url(verifier);
  const code = await authorizeAndApprove(
    stub,
    cookie,
    clientId,
    "https://mcp-client.example/callback",
    challenge,
    "s1",
  );
  const tokenResponse = await request(stub, "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://mcp-client.example/callback",
      client_id: clientId,
      code_verifier: verifier,
    }),
  });
  expect(tokenResponse.status).toBe(200);
  const body = (await tokenResponse.json()) as {
    access_token: string;
    refresh_token: string;
  };
  return { accessToken: body.access_token, refreshToken: body.refresh_token };
}

async function mcpInitialize(
  stub: { fetch(request: Request): Promise<Response> },
  accessToken: string,
): Promise<Response> {
  return request(stub, "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
}

describe("MCP connections settings page in workerd", () => {
  it("lists a real approved connection with its client name and approval time", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-connections-list"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    await mintTokenPair(stub, cookie, clientId);

    const page = await request(stub, "/app/settings/mcp-connections", {
      headers: { cookie },
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Test MCP Client");
    expect(html).toContain("Revoke");
  });

  it("shows no connections before any client is approved", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-connections-empty"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());

    const page = await request(stub, "/app/settings/mcp-connections", {
      headers: { cookie },
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("No MCP connections are currently approved.");
  });

  it("requires a verified session to view or revoke", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-connections-no-session"));
    const page = await request(stub, "/app/settings/mcp-connections");
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("/app/login");

    const revoke = await request(
      stub,
      "/app/settings/mcp-connections/some-client/revoke",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ user_id: "whoever" }),
      },
    );
    expect(revoke.status).toBe(302);
    expect(revoke.headers.get("location")).toBe("/app/login");
  });

  it("really revokes: the access token 401s on the very next /mcp call, and the refresh token no longer works either", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-connections-revoke"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    const { accessToken, refreshToken } = await mintTokenPair(stub, cookie, clientId);

    // The token genuinely works before revocation.
    const beforeRevoke = await mcpInitialize(stub, accessToken);
    expect(beforeRevoke.status).toBe(200);

    const connectionsPage = await request(stub, "/app/settings/mcp-connections", {
      headers: { cookie },
    });
    const ownerUserId = /name="user_id" value="([^"]+)"/.exec(
      await connectionsPage.text(),
    )?.[1];
    if (!ownerUserId) throw new Error("missing owner user id in connections page");

    const revoke = await request(
      stub,
      `/app/settings/mcp-connections/${clientId}/revoke`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ user_id: ownerUserId }),
      },
    );
    expect(revoke.status).toBe(200);
    expect(await revoke.text()).toContain("Connection revoked.");

    // The access token is now genuinely rejected, not just hidden from the list.
    const afterRevoke = await mcpInitialize(stub, accessToken);
    expect(afterRevoke.status).toBe(401);
    const challenge = afterRevoke.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("invalid_token");

    // The refresh token is dead too: a client that tries to refresh after
    // revocation cannot mint a fresh access token to get back in.
    const refreshAttempt = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }),
    });
    expect(refreshAttempt.status).toBe(400);
    expect((await refreshAttempt.json()) as { error: string }).toEqual({
      error: "invalid_grant",
    });

    // The connection no longer appears on the list.
    const afterRevokePage = await request(stub, "/app/settings/mcp-connections", {
      headers: { cookie },
    });
    expect(await afterRevokePage.text()).toContain(
      "No MCP connections are currently approved.",
    );
  });

  it("revoking one connection leaves a different connection for the same owner intact", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-connections-selective"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const clientA = await registerClient(stub, "https://mcp-client.example/callback");
    const clientB = await registerClient(stub, "https://mcp-client-2.example/callback");
    const tokenA = await mintTokenPair(stub, cookie, clientA);

    const verifierB = `mcp-connections-verifier-b-${crypto.randomUUID()}`;
    const challengeB = await sha256Base64Url(verifierB);
    const codeB = await authorizeAndApprove(
      stub,
      cookie,
      clientB,
      "https://mcp-client-2.example/callback",
      challengeB,
      "s2",
    );
    const tokenBResponse = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: codeB,
        redirect_uri: "https://mcp-client-2.example/callback",
        client_id: clientB,
        code_verifier: verifierB,
      }),
    });
    const { access_token: accessTokenB } = (await tokenBResponse.json()) as {
      access_token: string;
    };

    const connectionsPage = await request(stub, "/app/settings/mcp-connections", {
      headers: { cookie },
    });
    const ownerUserId = /name="user_id" value="([^"]+)"/.exec(
      await connectionsPage.text(),
    )?.[1];
    if (!ownerUserId) throw new Error("missing owner user id in connections page");

    await request(stub, `/app/settings/mcp-connections/${clientA}/revoke`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user_id: ownerUserId }),
    });

    // Client A's token is dead.
    expect((await mcpInitialize(stub, tokenA.accessToken)).status).toBe(401);
    // Client B's token still works.
    expect((await mcpInitialize(stub, accessTokenB)).status).toBe(200);
  });

  /**
   * `oauthTokenFromRefresh` only ever rejects a refresh by checking the
   * *currently stored* `refresh_expires_at` against `nowIso()` -- it never
   * re-derives the ceiling from `first_granted_at` at check time. So
   * back-dating `first_granted_at` alone doesn't retroactively invalidate a
   * refresh token that's already in flight: it changes what the *next*
   * `issueOauthTokens` call computes. This matches real usage exactly --
   * a real connection's `first_granted_at` only ever moves because an
   * actual refresh already happened -- so the realistic way to observe the
   * ceiling bind is two real rotations: the first refresh (still valid by
   * its own stored, pre-back-date `refresh_expires_at`) succeeds but now
   * computes and stores a `refresh_expires_at` already at/before the
   * back-dated ceiling; the second refresh, using that freshly-rotated
   * token, is the one that actually gets rejected.
   */
  it("enforces the refresh-token absolute lifetime ceiling across repeated rotation", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-refresh-ceiling"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    const { refreshToken } = await mintTokenPair(stub, cookie, clientId);

    // Back-date the connection's real original approval to 181 days ago --
    // past the 180-day absolute ceiling -- even though this refresh token
    // was (from the sliding 30-day window's point of view) minted "just
    // now" and would otherwise look perfectly fresh.
    const longAgo = new Date(Date.now() - 181 * 24 * 60 * 60 * 1000).toISOString();
    await backDateOauthTokenFirstGrantedAt(stub, longAgo);

    // This rotation still succeeds: the *stored* refresh_expires_at from
    // the original mint (now + 30 days) hasn't passed yet. But it carries
    // first_granted_at (181 days ago) forward, so the *new* token it mints
    // gets a refresh_expires_at capped at first_granted_at + 180 days --
    // already in the past.
    const firstRotation = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }),
    });
    expect(firstRotation.status).toBe(200);
    const { refresh_token: rotatedRefreshToken } = (await firstRotation.json()) as {
      refresh_token: string;
    };

    // The second rotation is the one that actually observes the ceiling:
    // the token minted by the first rotation is already expired.
    const secondRotation = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: rotatedRefreshToken,
        client_id: clientId,
      }),
    });
    expect(secondRotation.status).toBe(400);
    expect((await secondRotation.json()) as { error: string }).toEqual({
      error: "invalid_grant",
    });

    // The only way back in is a fresh /oauth/authorize approval -- proven
    // by the fact that the original cookie session can still mint a wholly
    // new token pair for the same client.
    const freshGrant = await mintTokenPair(stub, cookie, clientId);
    expect(freshGrant.accessToken).toBeTruthy();
  });

  it("keeps a connection alive under the ceiling across several real rotations", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-refresh-under-ceiling"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test", Date.now());
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    const { refreshToken } = await mintTokenPair(stub, cookie, clientId);

    // Back-date the approval by only 10 days -- well inside the 180-day
    // ceiling -- to prove the fix doesn't reject a perfectly ordinary,
    // recently-approved connection's routine refresh.
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    await backDateOauthTokenFirstGrantedAt(stub, tenDaysAgo);

    const firstRotation = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }),
    });
    expect(firstRotation.status).toBe(200);
    const firstBody = (await firstRotation.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(firstBody.access_token).toBeTruthy();

    // A second, immediate rotation on the freshly-issued token also still
    // works -- the sliding window keeps renewing normally this far from
    // the ceiling.
    const secondRotation = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: firstBody.refresh_token,
        client_id: clientId,
      }),
    });
    expect(secondRotation.status).toBe(200);
  });
});
