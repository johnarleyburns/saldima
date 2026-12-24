// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { sha256Base64Url, totpCode } from "../../../../apps/web/src/auth.ts";
import {
  decodeGatewayToken,
  encodeGatewayToken,
} from "../../../../apps/web/src/mcp-gateway-shared.ts";
import type { KvNamespaceLike } from "../../../../apps/web/src/ports/cloudflare-kv.ts";
import {
  request as bookRequest,
  cookieFrom,
  setUpVerifiedOwnerWithSecret,
} from "./mcp-oauth-helpers.ts";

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
    PROVISION_SECRET: string;
  }
}

const PASSWORD = "correct horse battery staple";
const GATEWAY_ORIGIN = "https://mcp.saldima.com";

function gatewayRequest(
  stub: NamespaceStub,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return stub.fetch(
    new Request(`${GATEWAY_ORIGIN}${path}`, {
      redirect: "manual",
      ...init,
      headers: {
        Origin: GATEWAY_ORIGIN,
        ...(init.headers ?? {}),
      },
    }),
  );
}

function formRequest(
  stub: NamespaceStub,
  path: string,
  values: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return gatewayRequest(stub, path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(values),
  });
}

async function seedTenant(
  tenantId: string,
  host: string,
  email: string,
  name: string,
): Promise<{ cookie: string; secret: string; stub: NamespaceStub }> {
  const stub = env.BOOK.get(env.BOOK.idFromName(tenantId));
  const { cookie, secret } = await setUpVerifiedOwnerWithSecret(
    stub,
    email,
    Date.now(),
    host,
  );
  await env.KV.put(`host:${host}`, tenantId);
  await env.KV.put(
    `tenant:${tenantId}`,
    JSON.stringify({ name, host, plan: "monthly", email }),
  );
  return { cookie, secret, stub };
}

async function registerGatewayClient(
  gateway: NamespaceStub,
  redirectUri = "https://client.example/callback",
): Promise<string> {
  const response = await gatewayRequest(gateway, "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test MCP Client",
      redirect_uris: [redirectUri],
    }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

describe("universal MCP gateway (workerd)", () => {
  it("serves discovery metadata and the OpenAI domain challenge, and challenges unauthenticated /mcp", async () => {
    const gateway = env.MCP_GATEWAY.get(env.MCP_GATEWAY.idFromName("global-meta"));
    const pr = await gatewayRequest(gateway, "/.well-known/oauth-protected-resource");
    expect(await pr.json()).toEqual({
      resource: `${GATEWAY_ORIGIN}/mcp`,
      authorization_servers: [GATEWAY_ORIGIN],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp", "openid", "email", "offline_access"],
    });
    const as = (await (
      await gatewayRequest(gateway, "/.well-known/oauth-authorization-server")
    ).json()) as Record<string, unknown>;
    expect(as.issuer).toBe(GATEWAY_ORIGIN);
    expect(as.registration_endpoint).toBe(`${GATEWAY_ORIGIN}/oauth/register`);
    expect(as.userinfo_endpoint).toBe(`${GATEWAY_ORIGIN}/oauth/userinfo`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.scopes_supported).toEqual(["mcp", "openid", "email", "offline_access"]);

    const challenge = await gatewayRequest(
      gateway,
      "/.well-known/openai-apps-challenge",
    );
    expect(challenge.status).toBe(200);
    expect(await challenge.text()).toBe("test-openai-apps-challenge");

    const unauthenticated = await gatewayRequest(gateway, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("www-authenticate")).toContain(
      `${GATEWAY_ORIGIN}/.well-known/oauth-protected-resource`,
    );
  });

  it("signs in an existing test3-dev book by email on the root gateway, proxies only its tenant token, supports userinfo/refresh, and revocation in the Book DO kills access", async () => {
    const tenantId = "tenant-gateway-test3";
    const host = "test3-dev.saldima.com";
    const email = "existing@example.test";
    const {
      cookie,
      secret,
      stub: bookStub,
    } = await seedTenant(tenantId, host, email, "test3");
    const gateway = env.MCP_GATEWAY.get(env.MCP_GATEWAY.idFromName("global-flow"));
    const clientId = await registerGatewayClient(gateway);

    // No `email:` KV index exists (like current legacy production books):
    // login must still find the tenant from `tenant:<id>` records.
    expect(await env.KV.get(`email:${email}`)).toBeNull();

    const verifier = "gateway-runtime-test-verifier-0123456789abcdef";
    const challenge = await sha256Base64Url(verifier);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://client.example/callback",
      scope: "mcp openid email offline_access",
      state: "gateway-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${GATEWAY_ORIGIN}/mcp`,
    }).toString();

    const loginPage = await gatewayRequest(gateway, `/oauth/authorize?${query}`);
    expect(loginPage.status).toBe(200);
    const loginHtml = await loginPage.text();
    expect(loginHtml).toContain("Sign in to Saldima");
    expect(loginHtml).toContain(
      'New to Saldima? <a href="https://saldima.com/signup">Create an account</a>',
    );

    const submitted = await formRequest(gateway, `/oauth/authorize?${query}`, {
      email,
      password: PASSWORD,
      totp: await totpCode(secret, Date.now() + 30_000),
      book: "",
    });
    expect(submitted.status).toBe(200);
    const submittedHtml = await submitted.text();
    expect(submittedHtml).toContain("Approve MCP access");
    const handle = /name="handle" value="([^"]+)"/.exec(submittedHtml)?.[1];
    if (!handle) throw new Error("missing consent handle");

    const approved = await formRequest(gateway, "/oauth/authorize/decision", {
      handle,
      decision: "approve",
    });
    expect(approved.status).toBe(302);
    const redirect = new URL(approved.headers.get("location") ?? "");
    expect(redirect.origin).toBe("https://client.example");
    expect(redirect.searchParams.get("state")).toBe("gateway-state");
    const code = redirect.searchParams.get("code");
    if (!code) throw new Error("missing gateway code");

    const tokenResponse = await formRequest(gateway, "/oauth/token", {
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://client.example/callback",
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = (await tokenResponse.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      expires_in: number;
      scope: string;
    };
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.expires_in).toBeGreaterThan(0);
    expect(decodeGatewayToken(tokens.access_token)?.tenantId).toBe(tenantId);
    // Email lookup was lazily backfilled for returning legacy books.
    expect(await env.KV.get(`email:${email}`)).toContain(host);

    const list = await gatewayRequest(gateway, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as {
      result: {
        tools: Array<{
          name: string;
          title?: string;
          annotations?: Record<string, boolean>;
        }>;
      };
    };
    const accountsTool = listBody.result.tools.find(
      (tool) => tool.name === "list_accounts",
    );
    expect(accountsTool?.title).toBe("List accounts");
    expect(accountsTool?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });

    const userinfo = await gatewayRequest(gateway, "/oauth/userinfo", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(userinfo.status).toBe(200);
    expect(await userinfo.json()).toMatchObject({
      email,
      email_verified: true,
    });

    // Prefix forgery: pointing tenant A's secret at tenant B must be rejected
    // by tenant B's own Book DO (gateway never grants cross-tenant access).
    const otherTenantId = "tenant-gateway-other";
    await seedTenant(
      otherTenantId,
      "other-dev.saldima.com",
      "other@example.test",
      "other",
    );
    const forged = encodeGatewayToken(
      otherTenantId,
      decodeGatewayToken(tokens.access_token)?.tenantToken ?? "",
    );
    const crossTenant = await gatewayRequest(gateway, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${forged}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(crossTenant.status).toBe(401);

    const refreshed = await formRequest(gateway, "/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(refreshed.status).toBe(200);
    const rotated = (await refreshed.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(rotated.access_token).not.toBe(tokens.access_token);
    const oldRefresh = await formRequest(gateway, "/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(oldRefresh.status).toBe(400);

    // Revoke in the tenant's own Settings -> MCP connections.
    const connectionsPage = await bookRequest(
      bookStub,
      "/app/settings/mcp-connections",
      {
        headers: { cookie },
      },
      host,
    );
    const connectionsHtml = await connectionsPage.text();
    expect(connectionsHtml).toContain("Test MCP Client");
    const ownerUserId = /name="user_id" value="([^"]+)"/.exec(connectionsHtml)?.[1];
    if (!ownerUserId) throw new Error("missing owner user id");
    const tenantClientId = `saldima-mcp-gateway:${clientId}`;
    const revoked = await bookRequest(
      bookStub,
      `/app/settings/mcp-connections/${encodeURIComponent(tenantClientId)}/revoke`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ user_id: ownerUserId }),
      },
      host,
    );
    expect(revoked.status).toBe(200);

    const afterRevoke = await gatewayRequest(gateway, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(afterRevoke.status).toBe(401);
    const refreshAfterRevoke = await formRequest(gateway, "/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: rotated.refresh_token,
      client_id: clientId,
    });
    expect(refreshAfterRevoke.status).toBe(400);
  });

  it("offers the book chooser when one email owns multiple indexed books, then signs in to the selected book", async () => {
    const email = "multi-book@example.test";
    const firstHost = "first-multi-dev.saldima.com";
    const secondHost = "second-multi-dev.saldima.com";
    await seedTenant(
      "tenant-gateway-multi-first",
      firstHost,
      email,
      "First multi book",
    );
    const second = await seedTenant(
      "tenant-gateway-multi-second",
      secondHost,
      email,
      "Second multi book",
    );
    // Production's email lookup index lists every host owned by the email.
    // The old resolver returned only the first host, silently trying that
    // tenant's password/TOTP and saying "Email, password or code is
    // incorrect." even though explicitly entering the second book worked.
    await env.KV.put(`email:${email}`, JSON.stringify([firstHost, secondHost]));
    const gateway = env.MCP_GATEWAY.get(
      env.MCP_GATEWAY.idFromName("global-multi-book"),
    );
    const clientId = await registerGatewayClient(gateway);
    const verifier = "multi-book-verifier-0123456789abcdefghijkl";
    const challenge = await sha256Base64Url(verifier);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://client.example/callback",
      scope: "mcp",
      state: "multi-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const code = await totpCode(second.secret, Date.now() + 30_000);

    // Leaving the optional book field blank must not guess the first book.
    const selector = await formRequest(gateway, `/oauth/authorize?${query}`, {
      email,
      password: PASSWORD,
      totp: code,
      book: "",
    });
    expect(selector.status).toBe(200);
    const selectorHtml = await selector.text();
    expect(selectorHtml).toContain(
      "That email has more than one Saldima book. Choose the book and sign in again.",
    );
    expect(selectorHtml).toContain(`<option value="${firstHost}"`);
    expect(selectorHtml).toContain(`<option value="${secondHost}"`);

    // Choosing the matching book with the same credentials succeeds.
    const chosen = await formRequest(gateway, `/oauth/authorize?${query}`, {
      email,
      password: PASSWORD,
      totp: code,
      book: secondHost,
    });
    expect(chosen.status).toBe(200);
    const chosenHtml = await chosen.text();
    expect(chosenHtml).toContain("Approve MCP access");
    expect(chosenHtml).toContain(email);
  });

  it("allows password-only gateway login only for the configured isolated reviewer demo host", async () => {
    const tenantId = "tenant-gateway-reviewer";
    const host = "reviewer.localhost";
    const email = "reviewer@example.test";
    await seedTenant(tenantId, host, email, "Saldima reviewer demo");
    const gateway = env.MCP_GATEWAY.get(env.MCP_GATEWAY.idFromName("global-reviewer"));
    const clientId = await registerGatewayClient(gateway);
    const verifier = "reviewer-verifier-0123456789abcdefghijkl";
    const challenge = await sha256Base64Url(verifier);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://client.example/callback",
      scope: "mcp",
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();

    // Wrong host: missing TOTP is rejected.
    const otherEmail = "normal-review-check@example.test";
    await seedTenant(
      "tenant-gateway-normal",
      "normal-dev.saldima.com",
      otherEmail,
      "normal",
    );
    const normal = await formRequest(gateway, `/oauth/authorize?${query}`, {
      email: otherEmail,
      password: PASSWORD,
      totp: "",
      book: "normal-dev.saldima.com",
    });
    expect(normal.status).toBe(200);
    expect(await normal.text()).not.toContain("Approve MCP access");

    // Reviewer demo host: password-only login succeeds without a TOTP code.
    const reviewer = await formRequest(gateway, `/oauth/authorize?${query}`, {
      email,
      password: PASSWORD,
      totp: "",
      book: host,
    });
    expect(reviewer.status).toBe(200);
    expect(await reviewer.text()).toContain("Approve MCP access");
  });

  it("supports one-click gateway demo login only for the configured demo host", async () => {
    const host = "demo.localhost";
    const email = "demo-oauth@example.test";
    await seedTenant("tenant-gateway-demo-oauth", host, email, "Saldima demo");
    await seedTenant(
      "tenant-gateway-demo-other",
      "alice.localhost",
      "alice-demo-check@example.test",
      "Alice book",
    );
    const gateway = env.MCP_GATEWAY.get(env.MCP_GATEWAY.idFromName("global-demo"));
    const clientId = await registerGatewayClient(gateway);
    const verifier = "demo-verifier-0123456789abcdefghijklmn";
    const challenge = await sha256Base64Url(verifier);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://client.example/callback",
      scope: "mcp",
      state: "demo-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();

    const loginPage = await gatewayRequest(gateway, `/oauth/authorize?${query}`);
    expect(loginPage.status).toBe(200);
    expect(await loginPage.text()).toContain("Try the demo book");

    // The demo button needs no email/password and resolves only DEMO_HOST.
    const demo = await formRequest(gateway, `/oauth/authorize?${query}`, {
      demo: "1",
    });
    expect(demo.status).toBe(200);
    const consentHtml = await demo.text();
    expect(consentHtml).toContain("Approve MCP access");
    expect(consentHtml).toContain(email);
    expect(consentHtml).not.toContain("alice-demo-check@example.test");
    const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)?.[1] ?? "";
    expect(handle).not.toBe("");

    const decision = await formRequest(gateway, "/oauth/authorize/decision", {
      handle,
      decision: "approve",
    });
    expect(decision.status).toBe(302);
    const code = new URL(decision.headers.get("location") ?? "").searchParams.get(
      "code",
    );
    expect(code).toBeTruthy();
    const tokenResponse = await formRequest(gateway, "/oauth/token", {
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: "https://client.example/callback",
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = (await tokenResponse.json()) as { access_token?: string };
    expect(tokens.access_token).toBeTruthy();
    const tools = await gatewayRequest(gateway, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token ?? ""}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(tools.status).toBe(200);
    expect(await tools.text()).toContain("list_accounts");
  });

  it("serves modern 2026-07-28 MCP discovery and tools through the gateway", async () => {
    const host = "demo.localhost";
    const email = "modern@example.test";
    await seedTenant("tenant-gateway-modern", host, email, "Saldima modern");
    const gateway = env.MCP_GATEWAY.get(env.MCP_GATEWAY.idFromName("global-modern"));
    const clientId = await registerGatewayClient(gateway);
    const verifier = "modern-verifier-0123456789abcdefghijklmn";
    const challenge = await sha256Base64Url(verifier);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://client.example/callback",
      scope: "mcp",
      state: "modern-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const demo = await formRequest(gateway, `/oauth/authorize?${query}`, {
      demo: "1",
    });
    const consentHtml = await demo.text();
    expect(consentHtml).toContain("Approve MCP access");
    const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)?.[1] ?? "";
    const decision = await formRequest(gateway, "/oauth/authorize/decision", {
      handle,
      decision: "approve",
    });
    expect(decision.status).toBe(302);
    const code = new URL(decision.headers.get("location") ?? "").searchParams.get(
      "code",
    );
    expect(code).toBeTruthy();
    const tokenResponse = await formRequest(gateway, "/oauth/token", {
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: "https://client.example/callback",
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = (await tokenResponse.json()) as { access_token?: string };
    const access = tokens.access_token ?? "";
    expect(access).not.toBe("");

    const meta = {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": {
          name: "openai-mcp",
          version: "1.1.1",
        },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
    const modernRequest = (
      method: string,
      params: Record<string, unknown>,
      id: string = "1",
      extraHeaders: Record<string, string> = {},
    ) =>
      gatewayRequest(gateway, "/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${access}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...extraHeaders,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });

    const discover = await modernRequest("server/discover", meta, "discover-1");
    expect(discover.status).toBe(200);
    const discoverBody = (await discover.json()) as {
      result?: {
        supportedVersions?: string[];
        resultType?: string;
        capabilities?: { tools?: unknown };
      };
    };
    expect(discoverBody.result?.resultType).toBe("complete");
    expect(discoverBody.result?.supportedVersions).toContain("2026-07-28");
    expect(discoverBody.result?.capabilities?.tools).toEqual({});

    const list = await modernRequest("tools/list", meta, "list-1");
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as {
      result?: { resultType?: string; tools?: Array<{ name?: string }> };
    };
    expect(listBody.result?.resultType).toBe("complete");
    expect(listBody.result?.tools?.some((tool) => tool.name === "list_accounts")).toBe(
      true,
    );

    const call = await modernRequest(
      "tools/call",
      { ...meta, name: "trial_balance", arguments: {} },
      "call-1",
      { "mcp-name": "trial_balance" },
    );
    expect(call.status).toBe(200);
    const callBody = (await call.json()) as {
      result?: { resultType?: string; content?: Array<{ text?: string }> };
    };
    expect(callBody.result?.resultType).toBe("complete");
    expect(callBody.result?.content?.[0]?.text).toContain('"balanced": true');
  });
});

describe("one-click demo web login (workerd)", () => {
  it("starts a verified session only on the configured demo host", async () => {
    const host = "demo.localhost";
    await seedTenant(
      "tenant-gateway-demo-web",
      host,
      "demo-web@example.test",
      "Saldima demo",
    );
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-gateway-demo-web"));

    const loginPage = await bookRequest(stub, "/app/login", {}, host);
    expect(loginPage.status).toBe(200);
    expect(await loginPage.text()).toContain("Open the demo book");

    const demo = await bookRequest(stub, "/app/demo", {}, host);
    expect(demo.status).toBe(302);
    expect(demo.headers.get("location")).toBe("/app");
    const cookie = cookieFrom(demo);
    const books = await bookRequest(stub, "/app/books", { headers: { cookie } }, host);
    expect(books.status).toBe(200);

    const denied = await bookRequest(stub, "/app/demo", {}, "alice.localhost");
    expect(denied.status).toBe(404);

    const internalDenied = await bookRequest(
      stub,
      "/internal/mcp-gateway/demo-authenticate",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.PROVISION_SECRET}`,
          "content-type": "application/json",
        },
        body: "{}",
      },
      "alice.localhost",
    );
    expect(internalDenied.status).toBe(404);
  });
});
