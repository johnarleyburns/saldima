// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Universal remote MCP gateway for `https://mcp.saldima.com`.
 *
 * This is deliberately its own Durable Object class and module: it never
 * imports accounting/XML/book code and never touches primary R2 book data.
 * It stores only short-lived OAuth flow state and encrypted transient tenant
 * token pairs (for the one-time code exchange) in its own SQLite; every
 * customer's users, TOTP secrets, tokens, and books stay inside that
 * customer's isolated `Book` DO. Access tokens handed to MCP clients are
 * tenant-prefixed wrappers around the tenant's own opaque token: the tenant
 * `Book` DO remains the sole verifier and can revoke a connection immediately,
 * and this gateway can only route the wrapped token to the tenant encoded in
 * its prefix (and only after resolving that tenant through KV).
 */

import {
  base64ToBytes,
  bearerSecretMatches,
  bytesToBase64,
  escapeHtml,
  newSessionToken,
  sha256Base64Url,
  sha256Hex,
  timingSafeStringEqual,
} from "./auth.ts";
import { decryptBookBytes, encryptBookBytes } from "./book-encryption.ts";
import { purgeGatewayTenant } from "./data-access/gateway-purge.ts";
import {
  deleteGatewayCode,
  deleteGatewayPendingAuthorization,
} from "./data-access/mcp-gateway.ts";
import { rememberedTenant } from "./data-access/signups.ts";
import type { EmailEnv } from "./email/port.ts";
import { indexEmailForHost } from "./email-lookup.ts";
import { featureEnabled } from "./feature-flags.ts";
import {
  firstPartyClient,
  isReservedClientName,
  RESERVED_CLIENT_NAME_ERROR,
} from "./first-party-client.ts";
import {
  decodeGatewayToken,
  encodeGatewayToken,
  FIRST_PARTY_CLIENT_ID,
  GATEWAY_CODE_SECONDS,
  GATEWAY_DEFAULT_SCOPE,
  GATEWAY_PENDING_AUTHORIZATION_SECONDS,
  GATEWAY_SCOPES_SUPPORTED,
  isAllowedOauthRedirectUri,
  tenantGatewayClientId,
} from "./mcp-gateway-shared.ts";
import {
  PASSKEY_SIGNIN_ERROR,
  passkeyBook,
  passkeyChallenge,
  passkeySignInForm,
  readPasskeyAnswer,
} from "./passkey-signin.ts";
import type { KvNamespaceLike } from "./ports/cloudflare-kv.ts";
import { RECOVER_PATH, RecoverFlow } from "./recover-flow.ts";
import { SIGNUP_PATH, SignupFlow, type SignupHost } from "./signup-flow.ts";
import { epochMs, isoAfter, isoAfterSeconds, nowIso } from "./time/system-clock.ts";

const REGISTER_MAX_REDIRECT_URIS = 10;
const REGISTER_MAX_REDIRECT_URI_LENGTH = 2048;
const REGISTER_MAX_REQUESTS_PER_WINDOW = 20;
const REGISTER_WINDOW_SECONDS = 60 * 60;

interface SqlCursorLike {
  toArray(): Array<Record<string, unknown>>;
}

interface SqlStorageLike {
  exec(query: string, ...bindings: Array<string | number | null>): SqlCursorLike;
}

interface DurableObjectStateLike {
  readonly id: { toString(): string };
  readonly storage: { readonly sql: SqlStorageLike };
}

export interface GatewayBookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface McpGatewayEnv extends EmailEnv {
  KV: Pick<KvNamespaceLike, "get" | "put" | "list">;
  BOOK: GatewayBookNamespaceLike;
  ENVIRONMENT?: string;
  APP_SIGNUP?: string;
  MASTER_KEY?: string;
  PASSKEY_RP_ID?: string;
  PROVISION_SECRET?: string;
  TENANT_DOMAIN?: string;
  TENANT_SUFFIX?: string;
  OPENAI_APPS_CHALLENGE_TOKEN?: string;
  /** Exact isolated public demo tenant hostname for one-click demo login. */
  DEMO_HOST?: string;
}

interface GatewayClientRow {
  client_id: string;
  client_name: string;
  redirect_uris: string;
}

interface PendingAuthorizationRow {
  handle_hash: string;
  client_id: string;
  redirect_uri: string;
  scope: string;
  state: string | null;
  code_challenge: string;
  tenant_id: string;
  tenant_host: string;
  user_id: string;
  user_email: string;
  book_name: string;
  expires_at: string;
}

interface GatewayCodeRow {
  code_hash: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  tenant_id: string;
  scope: string;
  tenant_tokens: string;
  expires_at: string;
}

interface TenantRecord {
  readonly tenantId: string;
  readonly host: string;
  readonly name: string;
  readonly email: string | null;
}

interface GatewayClient {
  readonly client_id: string;
  readonly client_name: string;
  readonly redirectUris: readonly string[];
}

interface AuthorizeRequest {
  readonly client: GatewayClient;
  readonly redirectUri: string;
  readonly scope: string;
  readonly state: string;
  readonly codeChallenge: string;
  readonly origin: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function formValue(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value : "";
}

async function parseFormBody(request: Request): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  const form = await request.formData();
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") body[key] = value;
  }
  return body;
}

function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function challengeResponse(origin: string): Response {
  return new Response(JSON.stringify({ error: "invalid_token" }), {
    status: 401,
    headers: {
      "content-type": "application/json",
      "www-authenticate": `Bearer realm="saldima-mcp", error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
    },
  });
}

function errorRedirect(
  redirectUri: string,
  error: string,
  state: string | null,
  description?: string,
): string | null {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return null;
  }
  url.searchParams.set("error", error);
  if (description) url.searchParams.set("error_description", description);
  if (state) url.searchParams.set("state", state);
  return url.toString();
}

// No `form-action`: signing in ends in a redirect to the client's own address,
// which that directive would block. See `BOOK_TS_CSP`.
const GATEWAY_LOGIN_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

function gatewayPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f6fb;color:#17171d;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
main{box-sizing:border-box;width:min(31rem,calc(100% - 2rem));background:#fff;border:1px solid rgba(23,23,29,.10);border-radius:16px;padding:1.5rem;box-shadow:0 10px 30px rgba(24,24,40,.08)}
h1{font-size:1.35rem;margin:0 0 .75rem}label{display:block;margin-top:.75rem;font-weight:600}input,select{width:100%;box-sizing:border-box;margin-top:.25rem;padding:.55rem;border:1px solid #c7c7d6;border-radius:8px;font:inherit}
button{margin-top:1rem;padding:.55rem .9rem;border:0;border-radius:8px;background:#4f46e5;color:#fff;font:inherit;cursor:pointer}
button.secondary{background:#eef0ff;color:#17171d}.error{color:#b42318}.muted{color:#5d5d6b;font-size:.9rem}.actions{display:flex;gap:.5rem}
</style></head><body><main>${body}</main></body></html>`;
}

/** A page with a form of ours, and perhaps `/passkey.js`. */
function gatewayFormPage(title: string, body: string): Response {
  return new Response(gatewayPage(title, body), {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": GATEWAY_LOGIN_CSP,
      "cache-control": "no-store",
      // Not `no-referrer`: browsers then post our forms with `Origin: null`.
      "referrer-policy": "same-origin",
    },
  });
}

export class McpGateway {
  private readonly signup: SignupFlow;
  private readonly recover: RecoverFlow;

  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env: McpGatewayEnv,
  ) {
    this.migrate();
    const host: SignupHost = {
      refuseRequest: (origin, search) => {
        const request = this.authorizeRequest(
          new URL(`${origin}/oauth/authorize${search}`),
        );
        return "error" in request ? request.error : null;
      },
      booksForEmail: (email) => this.resolveByEmail(email),
      askBook: (book, path, body) =>
        this.tenantFetch({ ...book, email: null }, path, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.env.PROVISION_SECRET ?? ""}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      finish: (origin, search, account) => {
        const request = this.authorizeRequest(
          new URL(`${origin}/oauth/authorize${search}`),
        );
        if ("error" in request) return Promise.resolve(request.error);
        const { tenantId, host, userId, email, bookName } = account;
        return this.beginPendingAuthorization(
          request.value,
          { tenantId, host, name: bookName, email },
          userId,
          email,
          bookName,
          account.isNew
            ? `<p>Your book is ready. To use it, <a href="https://${escapeHtml(host)}/app" target="_blank" rel="noopener">choose how to pay</a>. First, finish connecting:</p>`
            : "",
        );
      },
      page: gatewayFormPage,
    };
    this.signup = new SignupFlow(this.sql, env, host);
    this.recover = new RecoverFlow(this.sql, env, host);
  }

  private get sql(): SqlStorageLike {
    return this.state.storage.sql;
  }

  private rows<T>(query: string, ...bindings: Array<string | number | null>): T[] {
    return this.sql.exec(query, ...bindings).toArray() as T[];
  }

  private migrate(): void {
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_gateway_clients (
        client_id TEXT PRIMARY KEY,
        client_name TEXT NOT NULL,
        redirect_uris TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_gateway_register_attempts (
        bucket_key TEXT PRIMARY KEY,
        window_started_at TEXT NOT NULL,
        request_count INTEGER NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_gateway_pending_authorizations (
        handle_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        scope TEXT NOT NULL,
        state TEXT,
        code_challenge TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        tenant_host TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_email TEXT NOT NULL,
        book_name TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_gateway_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        tenant_tokens TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      console.error(
        "mcp_gateway_error",
        error instanceof Error ? error.message : String(error),
      );
      return new Response(JSON.stringify({ error: "server_error" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/health") {
      return Response.json({ ok: true, gateway: true, host: url.hostname });
    }
    if (path === "/internal/purge/gateway") {
      const given = request.headers.get("authorization") ?? undefined;
      if (!bearerSecretMatches(given, this.env.PROVISION_SECRET)) {
        return new Response("Forbidden", { status: 403 });
      }
      const { tenantId } = (await request.json()) as { tenantId: string };
      const nowMs = epochMs();
      purgeGatewayTenant(this.sql, tenantId, nowMs, nowMs - 24 * 60 * 60 * 1000);
      return Response.json({ ok: true });
    }
    if (path === "/.well-known/openai-apps-challenge") {
      const token = this.env.OPENAI_APPS_CHALLENGE_TOKEN;
      if (!token) return new Response("Not found", { status: 404 });
      return new Response(token, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (
      path === "/.well-known/oauth-protected-resource" ||
      path === "/.well-known/oauth-protected-resource/mcp"
    ) {
      return Response.json({
        resource: `${url.origin}/mcp`,
        authorization_servers: [url.origin],
        bearer_methods_supported: ["header"],
        scopes_supported: [...GATEWAY_SCOPES_SUPPORTED],
      });
    }
    if (path === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: url.origin,
        authorization_endpoint: `${url.origin}/oauth/authorize`,
        token_endpoint: `${url.origin}/oauth/token`,
        registration_endpoint: `${url.origin}/oauth/register`,
        userinfo_endpoint: `${url.origin}/oauth/userinfo`,
        revocation_endpoint: `${url.origin}/oauth/revoke`,
        revocation_endpoint_auth_methods_supported: ["none"],
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [...GATEWAY_SCOPES_SUPPORTED],
      });
    }
    if (path === "/oauth/register" && request.method === "POST") {
      return this.registerClient(request);
    }
    if (path === "/oauth/authorize" && request.method === "GET") {
      return this.authorizePage(url);
    }
    if (path === "/oauth/authorize" && request.method === "POST") {
      return this.submitLogin(request, url);
    }
    if (path === "/oauth/passkey-challenge" && request.method === "POST") {
      return passkeyChallenge(this.env, url, epochMs());
    }
    if (path === "/oauth/passkey" && request.method === "POST") {
      return this.submitPasskey(request, url);
    }
    if (path === RECOVER_PATH && request.method === "GET") {
      const request = url.search ? this.authorizeRequest(url) : null;
      if (request && "error" in request) return request.error;
      return this.recover.startPage(url.search);
    }
    const recovering = path.startsWith(`${RECOVER_PATH}/`);
    if ((recovering || path.startsWith(SIGNUP_PATH)) && request.method === "POST") {
      if (!recovering && !featureEnabled(this.env, "APP_SIGNUP")) {
        return new Response("Not found", { status: 404 });
      }
      if (!sameOrigin(request)) return new Response("Forbidden", { status: 403 });
      const body = request.headers.get("content-type")?.includes("application/json")
        ? parseJsonObject(await request.text())
        : await parseFormBody(request);
      const flow = recovering ? this.recover : this.signup;
      return flow.handle(url, body ?? {}, clientIp(request), epochMs());
    }
    if (path === "/oauth/authorize/decision" && request.method === "POST") {
      return this.authorizeDecision(request);
    }
    if (path === "/oauth/token" && request.method === "POST") {
      return this.token(request);
    }
    if (path === "/oauth/revoke" && request.method === "POST") {
      return this.revoke(request);
    }
    if (
      path === "/oauth/userinfo" &&
      (request.method === "GET" || request.method === "POST")
    ) {
      return this.userInfo(request, url.origin);
    }
    if (path === "/mcp") {
      return this.mcpProxy(request, url.origin);
    }
    return new Response("Not found", { status: 404 });
  }

  private gatewayClient(clientId: string): GatewayClient | null {
    if (clientId === FIRST_PARTY_CLIENT_ID)
      return firstPartyClient(this.env.ENVIRONMENT);
    const row = this.rows<GatewayClientRow>(
      "SELECT client_id, client_name, redirect_uris FROM mcp_gateway_clients WHERE client_id = ? LIMIT 1",
      clientId,
    )[0];
    if (!row) return null;
    let redirectUris: string[];
    try {
      const parsed = JSON.parse(row.redirect_uris) as unknown;
      redirectUris = Array.isArray(parsed)
        ? parsed.filter((uri): uri is string => typeof uri === "string")
        : [];
    } catch {
      redirectUris = [];
    }
    return {
      client_id: row.client_id,
      client_name: row.client_name,
      redirectUris,
    };
  }

  private authorizeRequest(
    url: URL,
  ): { value: AuthorizeRequest } | { error: Response } {
    const responseType = url.searchParams.get("response_type") ?? "";
    const clientId = url.searchParams.get("client_id") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const scope = url.searchParams.get("scope") || GATEWAY_DEFAULT_SCOPE;
    const state = url.searchParams.get("state") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge") ?? "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
    const resource = url.searchParams.get("resource") ?? "";
    const client = this.gatewayClient(clientId);
    if (!client?.redirectUris.includes(redirectUri)) {
      return {
        error: new Response(
          "Unknown MCP client or redirect address. Reconnect from your MCP client.",
          { status: 400 },
        ),
      };
    }
    if (responseType !== "code") {
      const redirect = errorRedirect(
        redirectUri,
        "unsupported_response_type",
        state || null,
      );
      return {
        error: redirect
          ? new Response(null, { status: 302, headers: { location: redirect } })
          : new Response("Unsupported response_type.", { status: 400 }),
      };
    }
    if (codeChallengeMethod !== "S256" || !codeChallenge) {
      const redirect = errorRedirect(
        redirectUri,
        "invalid_request",
        state || null,
        "PKCE with S256 is required.",
      );
      return {
        error: redirect
          ? new Response(null, { status: 302, headers: { location: redirect } })
          : new Response("PKCE with S256 is required.", { status: 400 }),
      };
    }
    if (resource && resource !== `${url.origin}/mcp`) {
      const redirect = errorRedirect(redirectUri, "invalid_target", state || null);
      return {
        error: redirect
          ? new Response(null, { status: 302, headers: { location: redirect } })
          : new Response("Unknown resource.", { status: 400 }),
      };
    }
    return {
      value: {
        client,
        redirectUri,
        scope,
        state,
        codeChallenge,
        origin: url.origin,
      },
    };
  }

  private authorizePage(url: URL): Response {
    const request = this.authorizeRequest(url);
    if ("error" in request) return request.error;
    if (
      featureEnabled(this.env, "APP_SIGNUP") &&
      url.searchParams.get("screen_hint") === "signup"
    ) {
      return this.signup.startPage(url.search);
    }
    return this.renderLoginPage(request.value, url.search, {
      error: "",
      email: "",
      book: "",
      bookOptions: [],
    });
  }

  private renderLoginPage(
    auth: AuthorizeRequest,
    search: string,
    options: {
      error: string;
      email: string;
      book: string;
      bookOptions: readonly TenantRecord[];
    },
  ): Response {
    const bookField = options.bookOptions.length
      ? `<label for="book">Book</label>
<select id="book" name="book" required>
${options.bookOptions
  .map(
    (record) =>
      `<option value="${escapeHtml(record.host)}"${record.host === options.book ? " selected" : ""}>${escapeHtml(record.name)} (${escapeHtml(record.host)})</option>`,
  )
  .join("")}
</select>`
      : `<label for="book">Book address (optional if your email has one book)</label>
<input id="book" name="book" value="${escapeHtml(options.book)}" placeholder="your-book.saldima.com">`;
    const demoHost =
      typeof this.env.DEMO_HOST === "string"
        ? this.env.DEMO_HOST.trim().toLowerCase()
        : "";
    const demoForm = demoHost
      ? `<form method="post" action="/oauth/authorize${escapeHtml(search)}">
<input type="hidden" name="demo" value="1">
<div class="actions"><button type="submit" class="secondary">Try the demo book — no sign-in</button></div>
</form>
<p class="muted">Or just looking around? Try the shared demo book with sample accounts and transactions.</p>`
      : "";
    const join = new URLSearchParams(search);
    join.set("screen_hint", "signup");
    const joinLink = featureEnabled(this.env, "APP_SIGNUP")
      ? `/oauth/authorize?${escapeHtml(join.toString())}`
      : "https://saldima.com/signup";
    return gatewayFormPage(
      "Sign in to Saldima MCP",
      `<h1>Sign in to Saldima</h1>
<p class="muted">Connect <strong>${escapeHtml(auth.client.client_name)}</strong> to your Saldima book. If you use a password, have your 6-digit authenticator code ready.</p>
${options.error ? `<p class="error">${escapeHtml(options.error)}</p>` : ""}
${passkeySignInForm(`/oauth/passkey${search}`, "/oauth/passkey-challenge")}
<form method="post" action="/oauth/authorize${escapeHtml(search)}">
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="username" required value="${escapeHtml(options.email)}">
${bookField}
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<label for="totp">6-digit code</label>
<input id="totp" name="totp" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" placeholder="Reviewer demo accounts may leave this blank">
<div class="actions"><button type="submit">Continue</button></div>
</form>
<p><a href="${RECOVER_PATH}${escapeHtml(search)}">Lost your passkey?</a></p>
<p>New to Saldima? <a href="${joinLink}">Create an account</a></p>
${demoForm}
<p class="muted"><a href="https://saldima.com/">Saldima</a> · your book data stays in your own isolated Saldima book.</p>`,
    );
  }

  private renderConsent(
    handle: string,
    clientName: string,
    pending: PendingAuthorizationRow,
    notice = "",
  ): Response {
    let redirectHost = pending.redirect_uri;
    try {
      redirectHost = new URL(pending.redirect_uri).host;
    } catch {
      // validated at authorize time
    }
    return new Response(
      gatewayPage(
        "Approve MCP access",
        `<h1>Approve MCP access</h1>
${notice}
<p><strong>${escapeHtml(clientName)}</strong> wants to connect to your Saldima book <strong>${escapeHtml(pending.book_name)}</strong> (${escapeHtml(pending.user_email)}).</p>
<p class="muted">Requested access: ${escapeHtml(pending.scope)}. Approving redirects to <code>${escapeHtml(redirectHost)}</code>.</p>
<form method="post" action="/oauth/authorize/decision">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<div class="actions">
<button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny" class="secondary">Deny</button>
</div>
</form>`,
      ),
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  }

  private async registerClient(request: Request): Promise<Response> {
    if (this.registerRateLimited(`ip:${clientIp(request)}`)) {
      return Response.json(
        {
          error: "too_many_requests",
          error_description: "Too many registration attempts. Try again later.",
        },
        { status: 429 },
      );
    }
    let payload: Record<string, unknown>;
    try {
      payload = (await request.json()) as Record<string, unknown>;
    } catch {
      return Response.json(
        { error: "invalid_client_metadata", error_description: "Body must be JSON." },
        { status: 400 },
      );
    }
    const redirectUris = Array.isArray(payload.redirect_uris)
      ? payload.redirect_uris.filter(
          (value): value is string => typeof value === "string",
        )
      : [];
    if (
      redirectUris.length === 0 ||
      redirectUris.length > REGISTER_MAX_REDIRECT_URIS ||
      redirectUris.some((uri) => uri.length > REGISTER_MAX_REDIRECT_URI_LENGTH) ||
      !redirectUris.every(isAllowedOauthRedirectUri)
    ) {
      return Response.json(
        {
          error: "invalid_redirect_uri",
          error_description: `redirect_uris must be a non-empty array of at most ${REGISTER_MAX_REDIRECT_URIS} https (or loopback http) URIs, each at most ${REGISTER_MAX_REDIRECT_URI_LENGTH} characters.`,
        },
        { status: 400 },
      );
    }
    const clientName =
      typeof payload.client_name === "string" && payload.client_name.trim()
        ? payload.client_name.trim().slice(0, 200)
        : "MCP client";
    if (isReservedClientName(clientName)) {
      return Response.json(RESERVED_CLIENT_NAME_ERROR, { status: 400 });
    }
    const clientId = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO mcp_gateway_clients (client_id, client_name, redirect_uris, created_at)
       VALUES (?, ?, ?, ?)`,
      clientId,
      clientName,
      JSON.stringify(redirectUris),
      nowIso(),
    );
    return Response.json(
      {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        client_id_issued_at: Math.floor(epochMs() / 1000),
      },
      { status: 201 },
    );
  }

  private registerRateLimited(bucketKey: string): boolean {
    const now = nowIso();
    const existing =
      this.rows<{
        bucket_key: string;
        window_started_at: string;
        request_count: number;
      }>(
        `SELECT bucket_key, window_started_at, request_count
       FROM mcp_gateway_register_attempts WHERE bucket_key = ? LIMIT 1`,
        bucketKey,
      )[0] ?? null;
    const withinWindow =
      existing !== null &&
      isoAfter(existing.window_started_at, REGISTER_WINDOW_SECONDS) > now;
    const countSoFar = withinWindow && existing ? existing.request_count : 0;
    if (countSoFar >= REGISTER_MAX_REQUESTS_PER_WINDOW) return true;
    this.sql.exec(
      `INSERT INTO mcp_gateway_register_attempts (bucket_key, window_started_at, request_count)
       VALUES (?, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         window_started_at = excluded.window_started_at,
         request_count = excluded.request_count`,
      bucketKey,
      withinWindow && existing ? existing.window_started_at : now,
      countSoFar + 1,
    );
    return false;
  }

  private async tenantRecordById(tenantId: string): Promise<TenantRecord | null> {
    // A book made here a moment ago, which KV may not show yet.
    const made = rememberedTenant(this.sql, tenantId);
    if (made) return made;
    const raw = await this.env.KV.get(`tenant:${tenantId}`);
    const record = parseJsonObject(raw);
    if (!record) return null;
    const host = typeof record.host === "string" ? record.host.toLowerCase() : "";
    if (!host) return null;
    const name = typeof record.name === "string" ? record.name : host;
    const email = typeof record.email === "string" ? record.email.toLowerCase() : null;
    return { tenantId, host, name, email };
  }

  private async allTenantRecords(): Promise<TenantRecord[]> {
    const kv = this.env.KV;
    if (typeof kv.list !== "function") return [];
    const listing = await kv.list({ prefix: "tenant:" });
    const records: TenantRecord[] = [];
    for (const key of listing.keys) {
      const tenantId = key.name.slice("tenant:".length);
      const record = await this.tenantRecordById(tenantId);
      if (record) records.push(record);
    }
    return records;
  }

  private async resolveByBookAddress(input: string): Promise<TenantRecord[]> {
    const raw = input.trim().toLowerCase();
    if (!raw) return [];
    let host = raw;
    try {
      if (raw.includes("://")) host = new URL(raw).hostname.toLowerCase();
    } catch {
      // leave raw as host
    }
    const hostCandidates = new Set<string>([host]);
    const domain = this.env.TENANT_DOMAIN?.toLowerCase();
    if (domain && !host.includes(".")) {
      hostCandidates.add(`${host}.${domain}`);
      const suffix = this.env.TENANT_SUFFIX?.toLowerCase() ?? "";
      if (suffix && !host.endsWith(suffix)) {
        hostCandidates.add(`${host}${suffix}.${domain}`);
      }
    }
    for (const candidate of hostCandidates) {
      const tenantId = await this.env.KV.get(`host:${candidate}`);
      if (!tenantId) continue;
      const record = await this.tenantRecordById(tenantId);
      if (record) return [record];
    }
    const records = await this.allTenantRecords();
    return records.filter(
      (record) =>
        record.name.toLowerCase() === raw ||
        record.host.toLowerCase() === host ||
        record.host.toLowerCase().startsWith(`${raw}.`),
    );
  }

  private async resolveByEmail(emailInput: string): Promise<TenantRecord[]> {
    const email = emailInput.trim().toLowerCase();
    if (!email) return [];
    const rawHosts = await this.env.KV.get(`email:${email}`);
    const indexedHosts: string[] = [];
    if (rawHosts) {
      try {
        const parsed = JSON.parse(rawHosts) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string") indexedHosts.push(item.toLowerCase());
          }
        }
      } catch {
        // fall back to scanning tenant records below
      }
    }
    // One Saldima account email can own more than one book (for example an
    // older test book plus the customer's current book). Resolve EVERY
    // indexed host instead of stopping at the first one -- otherwise the
    // gateway silently tries to authenticate against the wrong tenant and
    // reports "Email, password or code is incorrect." even when the chosen
    // book's credentials are valid.
    const records = new Map<string, TenantRecord>();
    for (const host of indexedHosts) {
      const tenantId = await this.env.KV.get(`host:${host}`);
      if (!tenantId) continue;
      const record = await this.tenantRecordById(tenantId);
      if (record && record.email === email) {
        records.set(record.tenantId, record);
      }
    }
    // Existing books created before email-index writes (including current
    // production tenants) are still discoverable from `tenant:<id>` records.
    const all = await this.allTenantRecords();
    for (const record of all) {
      if (record.email !== email || records.has(record.tenantId)) continue;
      records.set(record.tenantId, record);
      if (!indexedHosts.includes(record.host)) {
        await indexEmailForHost(this.env.KV, email, record.host);
      }
    }
    return [...records.values()];
  }

  private async tenantFetch(
    record: TenantRecord,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const stub = this.env.BOOK.get(this.env.BOOK.idFromName(record.tenantId));
    const url = `https://${record.host}${path}`;
    return stub.fetch(new Request(url, { ...init, redirect: "manual" }));
  }

  private async submitLogin(request: Request, url: URL): Promise<Response> {
    if (!sameOrigin(request)) return new Response("Forbidden", { status: 403 });
    const auth = this.authorizeRequest(url);
    if ("error" in auth) return auth.error;
    const body = await parseFormBody(request);
    if (formValue(body, "demo") === "1") {
      return this.submitDemoLogin(auth.value, url, request);
    }
    const email = formValue(body, "email").trim().toLowerCase();
    const bookInput = formValue(body, "book").trim();
    const password = formValue(body, "password");
    const totp = formValue(body, "totp").trim();
    if (!email || !password) {
      return this.renderLoginPage(auth.value, url.search, {
        error: "Enter your email and password.",
        email,
        book: bookInput,
        bookOptions: [],
      });
    }
    let candidates: TenantRecord[];
    if (bookInput) {
      candidates = await this.resolveByBookAddress(bookInput);
      if (candidates.length === 0) {
        return this.renderLoginPage(auth.value, url.search, {
          error: "No Saldima book was found at that address.",
          email,
          book: bookInput,
          bookOptions: [],
        });
      }
    } else {
      candidates = await this.resolveByEmail(email);
      if (candidates.length === 0) {
        return this.renderLoginPage(auth.value, url.search, {
          error: "Email, password, or code is incorrect.",
          email,
          book: "",
          bookOptions: [],
        });
      }
      if (candidates.length > 1) {
        return this.renderLoginPage(auth.value, url.search, {
          error:
            "That email has more than one Saldima book. Choose the book and sign in again.",
          email,
          book: "",
          bookOptions: candidates,
        });
      }
    }
    const record = candidates[0];
    if (!record) {
      return this.renderLoginPage(auth.value, url.search, {
        error: "Email, password, or code is incorrect.",
        email,
        book: bookInput,
        bookOptions: [],
      });
    }
    if (!this.env.PROVISION_SECRET) {
      return new Response("Gateway is not configured.", { status: 503 });
    }
    const authResponse = await this.tenantFetch(
      record,
      "/internal/mcp-gateway/authenticate",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.env.PROVISION_SECRET}`,
          "content-type": "application/json",
          "CF-Connecting-IP": clientIp(request),
        },
        body: JSON.stringify({ email, password, totpCode: totp }),
      },
    );
    if (!authResponse.ok) {
      const errorBody = (await authResponse.json().catch(() => ({}))) as {
        error?: unknown;
      };
      const errorCode = typeof errorBody.error === "string" ? errorBody.error : "";
      let message = "Email, password, or code is incorrect.";
      if (authResponse.status === 429 || errorCode === "locked") {
        message = "Too many attempts. Try again later.";
      } else if (errorCode === "totp_not_enrolled") {
        message =
          "Two-factor setup is required first. Sign in to your Saldima book and enable two-factor authentication.";
      } else if (errorCode === "invalid_totp") {
        message = "That 6-digit code is not valid. Try the next one.";
      }
      return this.renderLoginPage(auth.value, url.search, {
        error: message,
        email,
        book: bookInput || (candidates.length === 1 ? record.host : ""),
        bookOptions: candidates.length > 1 ? candidates : [],
      });
    }
    const result = (await authResponse.json()) as {
      user?: { id?: unknown; email?: unknown };
      bookName?: unknown;
    };
    const userId = typeof result.user?.id === "string" ? result.user.id : "";
    if (!userId) {
      return new Response("Invalid gateway authentication response.", { status: 502 });
    }
    const bookName =
      typeof result.bookName === "string" && result.bookName
        ? result.bookName
        : record.name;
    return this.beginPendingAuthorization(auth.value, record, userId, email, bookName);
  }

  private async submitPasskey(request: Request, url: URL): Promise<Response> {
    if (!sameOrigin(request)) return new Response("Forbidden", { status: 403 });
    const auth = this.authorizeRequest(url);
    if ("error" in auth) return auth.error;
    const answer = readPasskeyAnswer(await parseFormBody(request));
    const refused = () =>
      this.renderLoginPage(auth.value, url.search, {
        error: PASSKEY_SIGNIN_ERROR,
        email: "",
        book: "",
        bookOptions: [],
      });
    const found = answer ? await passkeyBook(this.env.KV, answer) : null;
    if (!answer || !found) return refused();
    const record: TenantRecord = { ...found, name: found.host, email: null };
    if (!this.env.PROVISION_SECRET) {
      return new Response("Gateway is not configured.", { status: 503 });
    }
    const response = await this.tenantFetch(record, "/internal/passkey/authenticate", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.env.PROVISION_SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...answer, origin: url.origin }),
    });
    if (!response.ok) return refused();
    const { user, bookName } = (await response.json()) as {
      user: { id: string; email: string };
      bookName: string;
    };
    return this.beginPendingAuthorization(
      auth.value,
      record,
      user.id,
      user.email,
      bookName || record.name,
    );
  }

  /**
   * One-click public demo login. Only ever resolves and authenticates the
   * exact host configured in `DEMO_HOST`; the tenant Book DO independently
   * checks the same host before returning its demo owner identity. A real
   * customer tenant is therefore never reachable through this path.
   */
  private async submitDemoLogin(
    auth: AuthorizeRequest,
    url: URL,
    request: Request,
  ): Promise<Response> {
    const demoHost =
      typeof this.env.DEMO_HOST === "string"
        ? this.env.DEMO_HOST.trim().toLowerCase()
        : "";
    const unavailable = () =>
      this.renderLoginPage(auth, url.search, {
        error: "The demo book is not available right now.",
        email: "",
        book: "",
        bookOptions: [],
      });
    if (!demoHost) return unavailable();
    const tenantId = await this.env.KV.get(`host:${demoHost}`);
    const record = tenantId ? await this.tenantRecordById(tenantId) : null;
    if (!tenantId || !record || record.host !== demoHost) return unavailable();
    if (!this.env.PROVISION_SECRET) {
      return new Response("Gateway is not configured.", { status: 503 });
    }
    const authResponse = await this.tenantFetch(
      record,
      "/internal/mcp-gateway/demo-authenticate",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.env.PROVISION_SECRET}`,
          "content-type": "application/json",
          "CF-Connecting-IP": clientIp(request),
        },
        body: "{}",
      },
    );
    if (!authResponse.ok) {
      void (await authResponse.text().catch(() => ""));
      return unavailable();
    }
    const result = (await authResponse.json()) as {
      user?: { id?: unknown; email?: unknown };
      bookName?: unknown;
    };
    const userId = typeof result.user?.id === "string" ? result.user.id : "";
    if (!userId) return unavailable();
    const userEmail =
      typeof result.user?.email === "string" && result.user.email
        ? result.user.email
        : (record.email ?? "");
    const bookName =
      typeof result.bookName === "string" && result.bookName
        ? result.bookName
        : record.name;
    return this.beginPendingAuthorization(auth, record, userId, userEmail, bookName);
  }

  private async beginPendingAuthorization(
    auth: AuthorizeRequest,
    record: TenantRecord,
    userId: string,
    userEmail: string,
    bookName: string,
    notice = "",
  ): Promise<Response> {
    if (auth.client.client_id === FIRST_PARTY_CLIENT_ID) {
      // The app is Saldima, and only the app can receive this redirect, so
      // there is nobody else to approve.
      return this.finishAuthorization({
        client_id: auth.client.client_id,
        redirect_uri: auth.redirectUri,
        scope: auth.scope,
        state: auth.state || null,
        code_challenge: auth.codeChallenge,
        tenant_id: record.tenantId,
        tenant_host: record.host,
        user_id: userId,
        user_email: userEmail,
        book_name: bookName,
      });
    }
    const handle = await newSessionToken();
    const handleHash = await sha256Hex(handle);
    const expiresAt = isoAfterSeconds(GATEWAY_PENDING_AUTHORIZATION_SECONDS);
    this.sql.exec(
      `INSERT INTO mcp_gateway_pending_authorizations
       (handle_hash, client_id, redirect_uri, scope, state, code_challenge,
        tenant_id, tenant_host, user_id, user_email, book_name, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      handleHash,
      auth.client.client_id,
      auth.redirectUri,
      auth.scope,
      auth.state || null,
      auth.codeChallenge,
      record.tenantId,
      record.host,
      userId,
      userEmail,
      bookName,
      expiresAt,
      nowIso(),
    );
    const pending = this.rows<PendingAuthorizationRow>(
      `SELECT handle_hash, client_id, redirect_uri, scope, state, code_challenge,
              tenant_id, tenant_host, user_id, user_email, book_name, expires_at
       FROM mcp_gateway_pending_authorizations WHERE handle_hash = ? LIMIT 1`,
      handleHash,
    )[0];
    if (!pending)
      return new Response("Could not start authorization.", { status: 500 });
    return this.renderConsent(handle, auth.client.client_name, pending, notice);
  }

  private async encryptTenantTokens(
    tenantId: string,
    tokens: {
      access_token: string;
      refresh_token: string;
      expires_in: number;
      scope: string;
    },
  ): Promise<string> {
    if (!this.env.MASTER_KEY) throw new Error("MASTER_KEY is not configured");
    const encrypted = await encryptBookBytes(
      this.env.MASTER_KEY,
      `gateway:${tenantId}`,
      encoder.encode(JSON.stringify(tokens)),
    );
    return bytesToBase64(encrypted);
  }

  private async decryptTenantTokens(
    tenantId: string,
    encoded: string,
  ): Promise<{
    access_token: string;
    refresh_token: string;
    expires_in: number;
    scope: string;
  }> {
    if (!this.env.MASTER_KEY) throw new Error("MASTER_KEY is not configured");
    const plaintext = await decryptBookBytes(
      this.env.MASTER_KEY,
      `gateway:${tenantId}`,
      base64ToBytes(encoded),
    );
    const parsed = JSON.parse(decoder.decode(plaintext)) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
      scope?: unknown;
    };
    if (
      typeof parsed.access_token !== "string" ||
      typeof parsed.refresh_token !== "string" ||
      typeof parsed.expires_in !== "number" ||
      typeof parsed.scope !== "string"
    ) {
      throw new Error("invalid encrypted tenant token payload");
    }
    return {
      access_token: parsed.access_token,
      refresh_token: parsed.refresh_token,
      expires_in: parsed.expires_in,
      scope: parsed.scope,
    };
  }

  private async authorizeDecision(request: Request): Promise<Response> {
    if (!sameOrigin(request)) return new Response("Forbidden", { status: 403 });
    const body = await parseFormBody(request);
    const handle = formValue(body, "handle");
    const decision = formValue(body, "decision");
    const handleHash = await sha256Hex(handle);
    const pending = this.rows<PendingAuthorizationRow>(
      `SELECT handle_hash, client_id, redirect_uri, scope, state, code_challenge,
              tenant_id, tenant_host, user_id, user_email, book_name, expires_at
       FROM mcp_gateway_pending_authorizations WHERE handle_hash = ? LIMIT 1`,
      handleHash,
    )[0];
    if (pending) deleteGatewayPendingAuthorization(this.sql, handleHash);
    if (!pending || pending.expires_at <= nowIso()) {
      return new Response(
        "This approval request has expired. Reconnect from your MCP client.",
        { status: 400 },
      );
    }
    if (decision !== "approve") {
      const redirect = errorRedirect(
        pending.redirect_uri,
        "access_denied",
        pending.state,
      );
      return redirect
        ? new Response(null, { status: 302, headers: { location: redirect } })
        : new Response("Access denied.", { status: 200 });
    }
    return this.finishAuthorization(pending);
  }

  /** Issues the book's tokens and sends the client its one-time code. */
  private async finishAuthorization(
    pending: Omit<PendingAuthorizationRow, "handle_hash" | "expires_at">,
  ): Promise<Response> {
    if (!this.env.PROVISION_SECRET) {
      return new Response("Gateway is not configured.", { status: 503 });
    }
    const client = this.gatewayClient(pending.client_id);
    const tenantClientId = tenantGatewayClientId(pending.client_id);
    const record: TenantRecord = {
      tenantId: pending.tenant_id,
      host: pending.tenant_host,
      name: pending.book_name,
      email: pending.user_email,
    };
    const issue = await this.tenantFetch(record, "/internal/mcp-gateway/issue-token", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.env.PROVISION_SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        userId: pending.user_id,
        clientId: tenantClientId,
        clientName: client?.client_name ?? "Saldima MCP client",
        scope: pending.scope,
      }),
    });
    if (!issue.ok) {
      const redirect = errorRedirect(
        pending.redirect_uri,
        "server_error",
        pending.state,
        "Could not issue a Saldima token.",
      );
      return redirect
        ? new Response(null, { status: 302, headers: { location: redirect } })
        : new Response("Could not issue a Saldima token.", { status: 502 });
    }
    const issued = (await issue.json()) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
      scope?: unknown;
    };
    if (
      typeof issued.access_token !== "string" ||
      typeof issued.refresh_token !== "string" ||
      typeof issued.expires_in !== "number"
    ) {
      return new Response("Invalid tenant token response.", { status: 502 });
    }
    const tokenBlob = {
      access_token: issued.access_token,
      refresh_token: issued.refresh_token,
      expires_in: issued.expires_in,
      scope: typeof issued.scope === "string" ? issued.scope : pending.scope,
    };
    const encrypted = await this.encryptTenantTokens(pending.tenant_id, tokenBlob);
    const code = await newSessionToken();
    const codeHash = await sha256Hex(code);
    this.sql.exec(
      `INSERT INTO mcp_gateway_codes
       (code_hash, client_id, redirect_uri, code_challenge, tenant_id, scope,
        tenant_tokens, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      codeHash,
      pending.client_id,
      pending.redirect_uri,
      pending.code_challenge,
      pending.tenant_id,
      tokenBlob.scope,
      encrypted,
      isoAfterSeconds(GATEWAY_CODE_SECONDS),
      nowIso(),
    );
    const redirect = new URL(pending.redirect_uri);
    redirect.searchParams.set("code", code);
    if (pending.state) redirect.searchParams.set("state", pending.state);
    return new Response(null, {
      status: 302,
      headers: { location: redirect.toString() },
    });
  }

  private async token(request: Request): Promise<Response> {
    const body = await parseFormBody(request);
    const grantType = formValue(body, "grant_type");
    if (grantType === "authorization_code") return this.tokenFromCode(body);
    if (grantType === "refresh_token") return this.tokenFromRefresh(body);
    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }

  private async tokenFromCode(body: Record<string, unknown>): Promise<Response> {
    const code = formValue(body, "code");
    const redirectUri = formValue(body, "redirect_uri");
    const clientId = formValue(body, "client_id");
    const verifier = formValue(body, "code_verifier");
    if (!code || !redirectUri || !clientId || !verifier) {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }
    const codeHash = await sha256Hex(code);
    const row = this.rows<GatewayCodeRow>(
      `SELECT code_hash, client_id, redirect_uri, code_challenge, tenant_id, scope,
              tenant_tokens, expires_at
       FROM mcp_gateway_codes WHERE code_hash = ? LIMIT 1`,
      codeHash,
    )[0];
    if (row) deleteGatewayCode(this.sql, codeHash);
    if (
      !row ||
      row.expires_at <= nowIso() ||
      row.client_id !== clientId ||
      row.redirect_uri !== redirectUri
    ) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    const challenge = await sha256Base64Url(verifier);
    if (!timingSafeStringEqual(challenge, row.code_challenge)) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    const tokens = await this.decryptTenantTokens(row.tenant_id, row.tenant_tokens);
    return Response.json({
      access_token: encodeGatewayToken(row.tenant_id, tokens.access_token),
      token_type: "Bearer",
      expires_in: tokens.expires_in,
      refresh_token: encodeGatewayToken(row.tenant_id, tokens.refresh_token),
      scope: row.scope,
    });
  }

  private async tokenFromRefresh(body: Record<string, unknown>): Promise<Response> {
    const refreshToken = formValue(body, "refresh_token");
    const clientId = formValue(body, "client_id");
    if (!refreshToken || !clientId) {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }
    const decoded = decodeGatewayToken(refreshToken);
    if (!decoded) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const record = await this.tenantRecordById(decoded.tenantId);
    if (!record) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const response = await this.tenantFetch(record, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: decoded.tenantToken,
        client_id: tenantGatewayClientId(clientId),
      }).toString(),
    });
    // `invalid_grant` ends a sign-in for good, so it must never mean "busy".
    if (response.status >= 500 || response.status === 429) {
      return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
    }
    if (!response.ok) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    const issued = (await response.json()) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
      scope?: unknown;
    };
    if (
      typeof issued.access_token !== "string" ||
      typeof issued.refresh_token !== "string" ||
      typeof issued.expires_in !== "number"
    ) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    return Response.json({
      access_token: encodeGatewayToken(record.tenantId, issued.access_token),
      token_type: "Bearer",
      expires_in: issued.expires_in,
      refresh_token: encodeGatewayToken(record.tenantId, issued.refresh_token),
      scope: typeof issued.scope === "string" ? issued.scope : GATEWAY_DEFAULT_SCOPE,
    });
  }

  /** RFC 7009. Always 200, so it never says whether a token was real. */
  private async revoke(request: Request): Promise<Response> {
    const body = await parseFormBody(request);
    const decoded = decodeGatewayToken(formValue(body, "token"));
    const clientId = formValue(body, "client_id");
    const record = decoded ? await this.tenantRecordById(decoded.tenantId) : null;
    if (decoded && record && clientId) {
      const response = await this.tenantFetch(record, "/oauth/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: decoded.tenantToken,
          client_id: tenantGatewayClientId(clientId),
        }).toString(),
      });
      // A sign-out that did not happen must not look like one that did.
      if (!response.ok)
        return Response.json({ error: "server_error" }, { status: 503 });
    }
    return new Response(null, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }

  private async bearerTenant(
    request: Request,
  ): Promise<{ record: TenantRecord; tenantToken: string } | null> {
    const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
    const token = match?.[1]?.trim() ?? "";
    if (!token) return null;
    const decoded = decodeGatewayToken(token);
    if (!decoded) return null;
    const record = await this.tenantRecordById(decoded.tenantId);
    if (!record) return null;
    return { record, tenantToken: decoded.tenantToken };
  }

  private async userInfo(request: Request, origin: string): Promise<Response> {
    const auth = await this.bearerTenant(request);
    if (!auth) return challengeResponse(origin);
    const response = await this.tenantFetch(auth.record, "/oauth/userinfo", {
      method: "GET",
      headers: { authorization: `Bearer ${auth.tenantToken}` },
    });
    if (response.status === 401) return challengeResponse(origin);
    const headers = new Headers(response.headers);
    headers.delete("set-cookie");
    return new Response(response.body, { status: response.status, headers });
  }

  private async mcpProxy(request: Request, origin: string): Promise<Response> {
    const auth = await this.bearerTenant(request);
    if (!auth) return challengeResponse(origin);
    const headers = new Headers(request.headers);
    headers.delete("cookie");
    headers.delete("host");
    headers.set("authorization", `Bearer ${auth.tenantToken}`);
    let body: ArrayBuffer | undefined;
    if (request.method !== "GET" && request.method !== "HEAD") {
      body = await request.arrayBuffer();
    }
    const init: RequestInit = { method: request.method, headers };
    if (body !== undefined) init.body = body;
    const response = await this.tenantFetch(auth.record, "/mcp", init);
    if (response.status === 401) return challengeResponse(origin);
    const responseHeaders = new Headers(response.headers);
    responseHeaders.delete("set-cookie");
    return new Response(response.body, {
      status: response.status,
      headers: responseHeaders,
    });
  }
}
