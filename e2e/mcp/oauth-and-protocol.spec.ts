// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";

import { expect, type TestInfo, test } from "@playwright/test";

import {
  authorizeAndApprove,
  bookOrigin,
  type E2eClock,
  EXERCISED_TOOL_NAMES,
  exchangeCodeForTokens,
  listTools,
  MCP_ORIGIN,
  mcpRequest,
  mintAccessToken,
  PASSWORD,
  refreshTokens,
  registerClient,
  setUpVerifiedOwner,
  sha256Base64Url,
  UNEXERCISED_TOOL_NAMES,
} from "./helpers.ts";

test.setTimeout(60_000);

// These are HTTP/JSON-RPC-only checks: running them on every device project
// would just repeat the same assertions four times over. Run once.
// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test.beforeEach(({}, testInfo: TestInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium");
});

function book(prefix: string, testInfo: TestInfo): string {
  return `${prefix}-${testInfo.project.name.replace("desktop-", "")}`.toLowerCase();
}

// Duplicated per spec file -- see the matching comment in read-tools.spec.ts.
function base32Decode(secret: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = secret.toUpperCase().replace(/=+$/, "");
  const bytes: number[] = [];
  let value = 0;
  let bits = 0;
  for (const character of clean) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error(`invalid base32 character ${character}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function totp(secret: string, steps = 0): string {
  const counter = Math.floor(Date.now() / 1000 / 30) + steps;
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, "0");
}

const clock: E2eClock = {
  totp,
  nowSeconds: () => Math.floor(Date.now() / 1000),
};

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("DCR -> real login/TOTP + consent -> code exchange -> refresh -> full MCP handshake, over the real network", async ({}, testInfo) => {
  const b = book("mcp-oauth-happy", testInfo);
  const email = `owner-${b}@example.test`;
  const origin = MCP_ORIGIN;

  const asMetadata = (await (
    await fetch(`${origin}/.well-known/oauth-authorization-server`)
  ).json()) as Record<string, unknown>;
  expect(asMetadata.issuer).toBe(origin);
  expect(asMetadata.authorization_endpoint).toBe(`${origin}/oauth/authorize`);
  expect(asMetadata.token_endpoint).toBe(`${origin}/oauth/token`);
  expect(asMetadata.registration_endpoint).toBe(`${origin}/oauth/register`);
  expect(asMetadata.code_challenge_methods_supported).toEqual(["S256"]);

  const prMetadata = (await (
    await fetch(`${origin}/.well-known/oauth-protected-resource`)
  ).json()) as Record<string, unknown>;
  expect(prMetadata.resource).toBe(`${origin}/mcp`);
  expect(prMetadata.authorization_servers).toEqual([origin]);

  const clientId = await registerClient();
  const verifier = "mcp-e2e-happy-path-pkce-verifier-0123456789abcdefghijk";
  const challenge = sha256Base64Url(verifier);

  // GET /oauth/authorize never approves anything by itself: it shows the
  // connector's own sign-in form, which posts back the entire original request.
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://127.0.0.1:4321/callback",
    scope: "mcp",
    state: "state-happy",
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  const unauthed = await fetch(`${origin}/oauth/authorize?${query}`, {
    redirect: "manual",
  });
  expect(unauthed.status).toBe(200);
  const signInPage = await unauthed.text();
  expect(signInPage).toContain("Sign in to Saldima");
  expect(signInPage).toContain(
    `action="/oauth/authorize?${query.replaceAll("&", "&amp;")}"`,
  );
  expect(signInPage).not.toContain('name="handle"');
  // Someone who found the connector by searching has no book yet.
  expect(signInPage).toContain("New to Saldima?");
  expect(signInPage).toContain(
    // The test server has sign-up on; the link while it is off is unit tested.
    'screen_hint=signup">Create an account</a>',
  );

  // Real owner provisioning + real TOTP enrollment (driving the actual
  // /app/setup and /app/security/totp forms the way a human/browser would).
  const owner = await setUpVerifiedOwner(b, email, clock);
  const code = await authorizeAndApprove(
    owner,
    clock,
    clientId,
    challenge,
    "state-happy",
  );
  const tokens = await exchangeCodeForTokens(clientId, code, verifier);
  expect(tokens.accessToken).toBeTruthy();
  expect(tokens.refreshToken).toBeTruthy();

  // Single-use: redeeming the same code again must fail even with the right verifier.
  const replayResponse = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: "http://127.0.0.1:4321/callback",
      client_id: clientId,
      code_verifier: verifier,
    }),
  });
  expect(replayResponse.status).toBe(400);
  expect(await replayResponse.json()).toEqual({ error: "invalid_grant" });

  // Refresh rotates both tokens; the pre-refresh access token stops working.
  const refreshed = await refreshTokens(clientId, tokens.refreshToken);
  expect(refreshed.status).toBe(200);
  const rotated = (await refreshed.json()) as {
    access_token: string;
    refresh_token: string;
  };
  expect(rotated.access_token).not.toBe(tokens.accessToken);
  expect(rotated.refresh_token).not.toBe(tokens.refreshToken);

  const oldAccessRejected = await mcpRequest(b, tokens.accessToken, {
    method: "tools/list",
  });
  expect(oldAccessRejected.status).toBe(401);

  const reuseOldRefresh = await refreshTokens(clientId, tokens.refreshToken);
  expect(reuseOldRefresh.status).toBe(400);

  // Full real MCP handshake over the rotated token: initialize, notifications/initialized,
  // tools/list, and a real tools/call -- the entire protocol surface, over the real network.
  const initialize = await mcpRequest(b, rotated.access_token, {
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "saldima-mcp-e2e", version: "0.0.1" },
    },
  });
  expect(initialize.status).toBe(200);
  const initBody = (await initialize.json()) as {
    result: { protocolVersion: string; serverInfo: { name: string } };
  };
  expect(initBody.result.protocolVersion).toBe("2025-11-25");
  expect(initBody.result.serverInfo.name).toBe("Saldima");

  const initializedNotification = await mcpRequest(b, rotated.access_token, {
    method: "notifications/initialized",
    id: undefined,
  });
  expect(initializedNotification.status).toBe(202);
  expect(await initializedNotification.text()).toBe("");

  const toolsListBody = (await (
    await mcpRequest(b, rotated.access_token, { method: "tools/list" })
  ).json()) as { result: { tools: Array<{ name: string }> } };
  expect(toolsListBody.result.tools.length).toBeGreaterThan(0);

  const unknownMethod = await mcpRequest(b, rotated.access_token, {
    method: "resources/list",
  });
  expect(unknownMethod.status).toBe(200);
  expect(((await unknownMethod.json()) as { error: { code: number } }).error.code).toBe(
    -32601,
  );

  const toolCall = await mcpRequest(b, rotated.access_token, {
    method: "tools/call",
    params: { name: "list_accounts", arguments: { type: "BANK" } },
  });
  expect(toolCall.status).toBe(200);
  const toolCallBody = (await toolCall.json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  expect(toolCallBody.result.isError).toBeUndefined();
  const accounts = (
    JSON.parse(toolCallBody.result.content[0]?.text ?? "{}") as {
      accounts: Array<{ path: string }>;
    }
  ).accounts;
  expect(accounts.map((a) => a.path).sort()).toEqual([
    "Assets:Bank",
    "Assets:Bank:Checking",
    "Assets:Bank:Savings",
  ]);

  const unknownTool = await mcpRequest(b, rotated.access_token, {
    method: "tools/call",
    params: { name: "delete_everything", arguments: {} },
  });
  expect(((await unknownTool.json()) as { error: { code: number } }).error.code).toBe(
    -32602,
  );
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("ping and protocolVersion negotiation keep working over the real network (regressions for #128/#129)", async ({}, testInfo) => {
  const b = book("mcp-proto", testInfo);
  const { accessToken } = await mintAccessToken(b, `owner-${b}@example.test`, clock);

  // #128: ping is a base-spec MUST, regardless of declared capabilities --
  // never a method-not-found error -- because real clients (notably
  // ChatGPT's connector health-check) treat anything else as a dead server.
  const pingWithId = await mcpRequest(b, accessToken, { method: "ping" });
  expect(pingWithId.status).toBe(200);
  const pingBody = (await pingWithId.json()) as {
    id: number;
    result?: Record<string, never>;
    error?: unknown;
  };
  expect(pingBody.id).toBe(1);
  expect(pingBody.error).toBeUndefined();
  expect(pingBody.result).toEqual({});

  const pingNotification = await mcpRequest(b, accessToken, {
    method: "ping",
    id: undefined,
  });
  expect(pingNotification.status).toBe(202);
  expect(await pingNotification.text()).toBe("");

  // #129: every real legacy MCP protocol version we claim to support must be
  // echoed back verbatim (the spec's negotiation rule), and an unrecognized
  // version must fall back to one of *our own* real, current, legacy-era
  // versions -- never the modern "2026-07-28" string that broke real
  // clients in production.
  const realLegacyVersions = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
  for (const requested of realLegacyVersions) {
    const response = await mcpRequest(b, accessToken, {
      method: "initialize",
      params: {
        protocolVersion: requested,
        capabilities: {},
        clientInfo: { name: "saldima-mcp-e2e", version: "0.0.1" },
      },
    });
    const body = (await response.json()) as { result: { protocolVersion: string } };
    expect(body.result.protocolVersion).toBe(requested);
  }

  const fallback = await mcpRequest(b, accessToken, {
    method: "initialize",
    params: {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "saldima-mcp-e2e", version: "0.0.1" },
    },
  });
  const fallbackBody = (await fallback.json()) as {
    result: { protocolVersion: string };
  };
  expect(realLegacyVersions).toContain(fallbackBody.result.protocolVersion);
  expect(fallbackBody.result.protocolVersion).not.toBe("2026-07-28");
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("the real /mcp endpoint rejects a missing/unknown bearer token (401) and non-POST methods (405)", async ({}, testInfo) => {
  const b = book("mcp-gate", testInfo);
  const origin = MCP_ORIGIN;

  const noAuth = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(noAuth.status).toBe(401);
  expect(noAuth.headers.get("www-authenticate")).toContain("Bearer");
  expect(noAuth.headers.get("www-authenticate")).toContain(
    `resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
  );

  const badToken = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: "Bearer not-a-real-token",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(badToken.status).toBe(401);

  const { accessToken } = await mintAccessToken(b, `owner-${b}@example.test`, clock);
  const getAttempt = await fetch(`${origin}/mcp`, {
    method: "GET",
    headers: { authorization: `Bearer ${accessToken}` },
  });
  expect(getAttempt.status).toBe(405);
  expect(getAttempt.headers.get("allow")).toBe("POST");
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("an access token minted for one book never reaches another, and books no longer serve /mcp themselves", async ({}, testInfo) => {
  const bookA = book("mcp-isoa", testInfo);
  const bookB = book("mcp-isob", testInfo);
  const a = await mintAccessToken(bookA, `owner-${bookA}@example.test`, clock);
  const b = await mintAccessToken(bookB, `owner-${bookB}@example.test`, clock);

  expect(
    (await mcpRequest(bookA, a.accessToken, { method: "tools/list" })).status,
  ).toBe(200);
  expect(
    (await mcpRequest(bookB, b.accessToken, { method: "tools/list" })).status,
  ).toBe(200);

  // The connector routes by the book named inside the token
  // (`smp1.<book>.<secret>`). Pointing book A's secret at book B must fail:
  // B's own Book DO is the verifier, and it never issued that secret.
  const [version, , secretA] = a.accessToken.split(".");
  const [, tenantB] = b.accessToken.split(".");
  const forged = `${version}.${tenantB}.${secretA}`;
  expect((await mcpRequest(bookB, forged, { method: "tools/list" })).status).toBe(401);

  // A book's own address is not a connector address any more.
  const direct = await fetch(`${bookOrigin(bookA)}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${a.accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(direct.status).toBe(404);
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("an MCP access token keeps working after the owner logs out of the web session (cache-clear path, #130)", async ({}, testInfo) => {
  const b = book("mcp-logout", testInfo);
  const email = `owner-${b}@example.test`;
  const owner = await setUpVerifiedOwner(b, email, clock);
  const clientId = await registerClient();
  const verifier = "mcp-e2e-logout-pkce-verifier-0123456789abcdefghijklmno";
  const challenge = sha256Base64Url(verifier);
  const code = await authorizeAndApprove(
    owner,
    clock,
    clientId,
    challenge,
    "state-logout",
  );
  const { accessToken } = await exchangeCodeForTokens(clientId, code, verifier);

  // A real tools/call to prime the Book DO's in-memory decrypted-book cache.
  const before = await mcpRequest(b, accessToken, {
    method: "tools/call",
    params: { name: "list_accounts", arguments: {} },
  });
  expect(before.status).toBe(200);

  // Real sign-out through the actual web session (the same route that now
  // calls `BookXmlStore.clearAll()`, per #130). This is the web session's
  // own cookie -- entirely separate from the MCP OAuth bearer token.
  const origin = bookOrigin(b);
  const logout = await fetch(`${origin}/app/logout`, {
    method: "POST",
    headers: { cookie: owner.cookie, origin },
    redirect: "manual",
  });
  expect(logout.status).toBe(302);

  // The MCP bearer token is unaffected by a web-session logout: it keeps
  // working, and the next call must re-decrypt correctly (not serve a
  // dangling reference to whatever `clearAll()` just evicted).
  const after = await mcpRequest(b, accessToken, {
    method: "tools/call",
    params: { name: "list_accounts", arguments: {} },
  });
  expect(after.status).toBe(200);
  const afterBody = (await after.json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  expect(afterBody.result.isError).toBeUndefined();
  const accounts = (
    JSON.parse(afterBody.result.content[0]?.text ?? "{}") as { accounts: unknown[] }
  ).accounts;
  expect(Array.isArray(accounts)).toBe(true);
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("the live tools/list exactly matches the tools this E2E suite accounts for (coverage canary)", async ({}, testInfo) => {
  const b = book("mcp-coverage", testInfo);
  const { accessToken } = await mintAccessToken(b, `owner-${b}@example.test`, clock);
  const tools = await listTools(b, accessToken);
  const liveNames = tools.map((tool) => tool.name).sort();
  const accountedFor = [...EXERCISED_TOOL_NAMES, ...UNEXERCISED_TOOL_NAMES].sort();
  expect(
    liveNames,
    "a tool was added/renamed/removed on the server without matching E2E coverage in " +
      "e2e/mcp/{read,write}-tools.spec.ts (update EXERCISED_TOOL_NAMES in e2e/mcp/helpers.ts " +
      "once it's covered)",
  ).toEqual(accountedFor);
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("the real login form still rejects a wrong TOTP code before any access token exists", async ({}, testInfo) => {
  const b = book("mcp-totp-wrong", testInfo);
  const email = `owner-${b}@example.test`;
  const origin = bookOrigin(b);
  await setUpVerifiedOwner(b, email, clock);

  const login = await fetch(`${origin}/app/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin },
    body: new URLSearchParams({ email, password: PASSWORD }),
    redirect: "manual",
  });
  expect(login.status).toBe(302);
  const cookie = login.headers.getSetCookie?.()[0]?.split(";")[0] ?? "";

  const wrongCode = await fetch(`${origin}/app/security/totp`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded", origin },
    body: new URLSearchParams({ code: "000000" }),
    redirect: "manual",
  });
  // A wrong code must never leave the session TOTP-verified: no OAuth
  // consent page would be reachable, and no access token can follow.
  expect(wrongCode.status).not.toBe(302);
});
