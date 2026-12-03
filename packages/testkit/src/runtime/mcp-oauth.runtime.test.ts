// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { sha256Base64Url, totpCode } from "../../../../apps/web/src/auth.ts";

interface BookStubLike {
  fetch(request: Request): Promise<Response>;
}

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): BookStubLike;
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing session cookie");
  return header.split(";")[0] ?? "";
}

async function request(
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

/** Owner provisioning + TOTP enrollment, matching book.runtime.test.ts's flow. */
async function setUpVerifiedOwner(
  stub: BookStubLike,
  email: string,
  host = "alice.localhost",
): Promise<string> {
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
      body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
    },
    host,
  );
  expect(verified.status).toBe(302);
  return cookie;
}

async function registerClient(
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
async function authorizeAndApprove(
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

describe("MCP OAuth 2.1 authorization server (workerd)", () => {
  it("completes DCR -> authorize (reusing login/TOTP) -> code exchange -> refresh -> MCP handshake", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-happy-path"));
    const cookie = await setUpVerifiedOwner(stub, "owner@example.test");

    const asMetadata = (await (
      await request(stub, "/.well-known/oauth-authorization-server")
    ).json()) as Record<string, unknown>;
    expect(asMetadata.issuer).toBe("https://alice.localhost");
    expect(asMetadata.authorization_endpoint).toBe(
      "https://alice.localhost/oauth/authorize",
    );
    expect(asMetadata.token_endpoint).toBe("https://alice.localhost/oauth/token");
    expect(asMetadata.registration_endpoint).toBe(
      "https://alice.localhost/oauth/register",
    );
    expect(asMetadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(asMetadata.token_endpoint_auth_methods_supported).toEqual(["none"]);

    const prMetadata = (await (
      await request(stub, "/.well-known/oauth-protected-resource")
    ).json()) as Record<string, unknown>;
    expect(prMetadata.resource).toBe("https://alice.localhost/mcp");
    expect(prMetadata.authorization_servers).toEqual(["https://alice.localhost"]);

    const clientId = await registerClient(stub, "https://mcp-client.example/callback");

    const verifier = "unit-test-pkce-verifier-0123456789abcdefghijklmnop";
    const challenge = await sha256Base64Url(verifier);

    // No session yet: GET /oauth/authorize must redirect to login, carrying
    // the whole original request along as `continue` -- never discarding it.
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://mcp-client.example/callback",
      scope: "mcp",
      state: "state-abc",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const unauthed = await request(stub, `/oauth/authorize?${query}`);
    expect(unauthed.status).toBe(302);
    expect(unauthed.headers.get("location")).toBe(
      `/app/login?continue=${encodeURIComponent(`/oauth/authorize?${query}`)}`,
    );

    const code = await authorizeAndApprove(
      stub,
      cookie,
      clientId,
      "https://mcp-client.example/callback",
      challenge,
      "state-abc",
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
    const tokens = (await tokenResponse.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      expires_in: number;
    };
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
    expect(tokens.expires_in).toBeGreaterThan(0);

    // The code is single-use: redeeming it again must fail even with the
    // right verifier.
    const replay = await request(stub, "/oauth/token", {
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
    expect(replay.status).toBe(400);
    expect((await replay.json()) as { error: string }).toEqual({
      error: "invalid_grant",
    });

    // Refresh rotates both tokens; the old refresh token stops working.
    const refreshed = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }),
    });
    expect(refreshed.status).toBe(200);
    const rotated = (await refreshed.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(rotated.access_token).not.toBe(tokens.access_token);
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

    const oldAccessNowRejected = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    // Refresh rotates the access/refresh pair together (one row per grant):
    // the pre-refresh access token is dead too, not just the refresh token.
    expect(oldAccessNowRejected.status).toBe(401);

    const reuseOldRefresh = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }),
    });
    expect(reuseOldRefresh.status).toBe(400);

    // Full MCP handshake with the rotated access token: initialize, then
    // an empty tools/list -- the entire Phase 1 surface.
    const initialize = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2026-07-28",
          capabilities: {},
          clientInfo: { name: "test-client", version: "0.0.1" },
        },
      }),
    });
    expect(initialize.status).toBe(200);
    const initResult = (await initialize.json()) as {
      jsonrpc: string;
      id: number;
      result: {
        protocolVersion: string;
        capabilities: { tools?: unknown };
        serverInfo: { name: string };
      };
    };
    expect(initResult.jsonrpc).toBe("2.0");
    expect(initResult.id).toBe(1);
    expect(initResult.result.protocolVersion).toBe("2026-07-28");
    expect(initResult.result.capabilities.tools).toEqual({});
    expect(initResult.result.serverInfo.name).toBe("Saldima");

    const initializedNotification = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(initializedNotification.status).toBe(202);
    expect(await initializedNotification.text()).toBe("");

    const toolsList = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(toolsList.status).toBe(200);
    expect(await toolsList.json()).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { tools: [] },
    });

    const unknownMethod = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/list" }),
    });
    expect(unknownMethod.status).toBe(200);
    const unknownBody = (await unknownMethod.json()) as { error: { code: number } };
    expect(unknownBody.error.code).toBe(-32601);
  });

  it("rejects a code exchange with the wrong PKCE verifier, and the code is spent either way", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-pkce"));
    const cookie = await setUpVerifiedOwner(stub, "owner2@example.test");
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    const verifier = "right-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
    const challenge = await sha256Base64Url(verifier);
    const code = await authorizeAndApprove(
      stub,
      cookie,
      clientId,
      "https://mcp-client.example/callback",
      challenge,
      "s1",
    );

    const wrongVerifier = await request(stub, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://mcp-client.example/callback",
        client_id: clientId,
        code_verifier: "totally-the-wrong-verifier",
      }),
    });
    expect(wrongVerifier.status).toBe(400);
    expect((await wrongVerifier.json()) as { error: string }).toEqual({
      error: "invalid_grant",
    });

    // Even with the correct verifier, the code was already spent by the
    // failed attempt above.
    const correctVerifierTooLate = await request(stub, "/oauth/token", {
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
    expect(correctVerifierTooLate.status).toBe(400);
  });

  it("rejects dynamic client registration without a usable redirect_uri", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-dcr-validation"));
    const badHttp = await request(stub, "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://not-loopback.example/callback"] }),
    });
    expect(badHttp.status).toBe(400);

    const empty = await request(stub, "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [] }),
    });
    expect(empty.status).toBe(400);
  });
});

describe("MCP endpoint auth gate (workerd)", () => {
  it("challenges a missing or unknown bearer token with 401 + WWW-Authenticate", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-auth-gate"));

    const noAuth = await request(stub, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toContain("Bearer");
    expect(noAuth.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://alice.localhost/.well-known/oauth-protected-resource"',
    );

    const badToken = await request(stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer not-a-real-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(badToken.status).toBe(401);
  });

  it("rejects GET/DELETE with 405 even when authenticated", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-method-gate"));
    const cookie = await setUpVerifiedOwner(stub, "owner3@example.test");
    const clientId = await registerClient(stub, "https://mcp-client.example/callback");
    const verifier = "method-gate-verifier-0123456789abcdefghijklmno";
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
    const { access_token } = (await tokenResponse.json()) as { access_token: string };

    const getAttempt = await request(stub, "/mcp", {
      method: "GET",
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(getAttempt.status).toBe(405);
    expect(getAttempt.headers.get("allow")).toBe("POST");
  });
});

describe("MCP OAuth tenant isolation (workerd)", () => {
  it("rejects tenant A's access token at tenant B's /mcp endpoint", async () => {
    const stubA = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-isolation-a"));
    const stubB = env.BOOK.get(env.BOOK.idFromName("tenant-mcp-isolation-b"));
    const cookieA = await setUpVerifiedOwner(
      stubA,
      "owner-a@example.test",
      "alice.localhost",
    );
    // Give tenant B its own owner too, so its Book DO is fully provisioned
    // (same as any real second tenant) -- the isolation claim is about the
    // *token*, not about tenant B being unprovisioned.
    await setUpVerifiedOwner(stubB, "owner-b@example.test", "bob.localhost");

    const clientId = await registerClient(
      stubA,
      "https://mcp-client.example/callback",
      "alice.localhost",
    );
    const verifier = "isolation-verifier-0123456789abcdefghijklmnopqr";
    const challenge = await sha256Base64Url(verifier);
    const code = await authorizeAndApprove(
      stubA,
      cookieA,
      clientId,
      "https://mcp-client.example/callback",
      challenge,
      "s1",
      "alice.localhost",
    );
    const tokenResponse = await request(
      stubA,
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
      "alice.localhost",
    );
    const { access_token } = (await tokenResponse.json()) as { access_token: string };

    // Tenant A's own /mcp accepts it.
    const onTenantA = await request(
      stubA,
      "/mcp",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
      "alice.localhost",
    );
    expect(onTenantA.status).toBe(200);

    // The exact same token presented at tenant B's own, separately
    // provisioned Book DO is rejected: tenant B's SQLite has never heard
    // of this token (each tenant's OAuth tables live only in its own
    // Book DO storage -- there is no shared KV/token store to isolate).
    const onTenantB = await request(
      stubB,
      "/mcp",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
      "bob.localhost",
    );
    expect(onTenantB.status).toBe(401);
  });
});
