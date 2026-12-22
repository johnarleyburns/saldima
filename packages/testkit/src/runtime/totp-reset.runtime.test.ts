// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { totpCode } from "../../../../apps/web/src/auth.ts";

// This suite drives the real Book Durable Object + SQLite over HTTP, in
// workerd, the same way `book.runtime.test.ts` does. The test environment
// has no SMTP configured (see wrangler.test.jsonc), which mirrors how this
// deployment already behaves when email isn't set up: requests still
// validate, rate-limit and persist for real, the send is just skipped.
// That means the raw reset token -- by design never persisted anywhere,
// only ever held in the email that would have been sent -- isn't
// recoverable from this test. The full token round trip (request -> email
// -> confirm -> credential cleared) is covered at the unit level in
// `apps/web/src/totp-reset.test.ts`, which injects a fake Email port and
// reads the token straight out of the captured message. This suite instead
// proves the HTTP/session/CSRF/rate-limit plumbing around that logic is
// wired correctly against the real runtime.

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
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

async function setUpOwnerWithTotp(stub: {
  fetch(request: Request): Promise<Response>;
}) {
  const setup = await request(stub, "/app/setup", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: "local-setup-token",
      name: "Reset Flow Owner",
      email: "owner@example.test",
      password: "correct horse battery staple",
      template: "personal",
    }),
  });
  const cookie = cookieFrom(setup);
  const totpPage = await request(stub, "/app/security/totp", { headers: { cookie } });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await totpPage.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret in enrollment page");
  await request(stub, "/app/security/totp", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
  });
  return { secret };
}

async function loginAwaitingTotp(
  stub: { fetch(request: Request): Promise<Response> },
  password = "correct horse battery staple",
): Promise<string> {
  const login = await request(stub, "/app/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: "owner@example.test", password }),
  });
  expect(login.status).toBe(302);
  expect(login.headers.get("location")).toBe("/app/security/totp");
  return cookieFrom(login);
}

describe("TOTP reset flow in workerd", () => {
  it("offers a reset link only once a credential exists, and gates it on a session", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-totp-reset-link"));

    const setup = await request(stub, "/app/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "local-setup-token",
        name: "Link Owner",
        email: "link-owner@example.test",
        password: "correct horse battery staple",
        template: "personal",
      }),
    });
    const cookie = cookieFrom(setup);

    const enrolling = await request(stub, "/app/security/totp", {
      headers: { cookie },
    });
    const enrollingHtml = await enrolling.text();
    expect(enrollingHtml).not.toContain("Lost access to your authenticator?");

    const secret = /data-secret="([A-Z2-7]+)"/.exec(enrollingHtml)?.[1];
    if (!secret) throw new Error("missing TOTP secret");
    await request(stub, "/app/security/totp", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
    });

    const login = await request(stub, "/app/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: "link-owner@example.test",
        password: "correct horse battery staple",
      }),
    });
    const loginCookie = cookieFrom(login);
    const pendingTotp = await request(stub, "/app/security/totp", {
      headers: { cookie: loginCookie },
    });
    expect(await pendingTotp.text()).toContain(
      'href="/app/security/totp/reset">Lost access to your authenticator?</a>',
    );

    const noSession = await request(stub, "/app/security/totp/reset");
    expect(noSession.status).toBe(302);
    expect(noSession.headers.get("location")).toBe("/app/login");
  });

  it("requires the current password, leaves the credential alone on a wrong one", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-totp-reset-wrong-password"));
    const { secret } = await setUpOwnerWithTotp(stub);
    const cookie = await loginAwaitingTotp(stub);

    const resetPage = await request(stub, "/app/security/totp/reset", {
      headers: { cookie },
    });
    expect(resetPage.status).toBe(200);
    expect(await resetPage.text()).toContain("Send reset link");

    const wrongPassword = await request(stub, "/app/security/totp/reset", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "definitely not the password" }),
    });
    expect(wrongPassword.status).toBe(200);
    expect(await wrongPassword.text()).toContain("That password is incorrect.");

    // The credential was never touched: the original secret still verifies
    // -- with a fresh code for the *next* step, since `setUpOwnerWithTotp`
    // already spent the one for `Date.now()` enrolling (a spent code is
    // now rejected as a replay; see book.runtime.test.ts's TOTP
    // lockout/replay suite).
    const verified = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: await totpCode(secret, Date.now() + 30_000) }),
    });
    expect(verified.status).toBe(302);
    expect(verified.headers.get("location")).toBe("/app/accounts");
  });

  it("accepts a correct password request and then rate-limits repeats", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-totp-reset-rate-limit"));
    await setUpOwnerWithTotp(stub);
    const cookie = await loginAwaitingTotp(stub);

    for (let i = 0; i < 3; i += 1) {
      const sent = await request(stub, "/app/security/totp/reset", {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ password: "correct horse battery staple" }),
      });
      expect(sent.status).toBe(200);
      expect(await sent.text()).toContain("Check your email");
    }

    const limited = await request(stub, "/app/security/totp/reset", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "correct horse battery staple" }),
    });
    expect(limited.status).toBe(200);
    expect(await limited.text()).toContain("Too many reset requests");
  }, 20_000);

  it("rejects a confirm with an invalid token without ever clearing the credential", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-totp-reset-invalid-token"));
    const { secret } = await setUpOwnerWithTotp(stub);
    const cookie = await loginAwaitingTotp(stub);

    const confirmPage = await request(
      stub,
      "/app/security/totp/reset/confirm?token=not-a-real-token",
    );
    expect(confirmPage.status).toBe(200);
    expect(await confirmPage.text()).toContain("Reset two-factor authentication");

    const missingToken = await request(stub, "/app/security/totp/reset/confirm");
    expect(missingToken.status).toBe(404);

    const confirmed = await request(stub, "/app/security/totp/reset/confirm", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "not-a-real-token",
        password: "correct horse battery staple",
      }),
    });
    expect(confirmed.status).toBe(400);
    expect(await confirmed.text()).toContain("no longer valid");

    // The credential is intact: the original enrollment still verifies --
    // with a fresh code for the next step (see the comment in the "wrong
    // password" test above for why).
    const verified = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: await totpCode(secret, Date.now() + 30_000) }),
    });
    expect(verified.status).toBe(302);
    expect(verified.headers.get("location")).toBe("/app/accounts");
  });
});
