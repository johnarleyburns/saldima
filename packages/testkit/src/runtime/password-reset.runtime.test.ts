// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Drives the real Book Durable Object + SQLite over HTTP, in workerd, the
// same way totp-reset.runtime.test.ts does. No SMTP is configured in this
// test environment (see wrangler.test.jsonc), which mirrors how this
// deployment behaves with no SMTP set up: requests still validate,
// rate-limit and persist for real, the send is just skipped -- and since
// the raw token is by design never persisted anywhere but the email that
// would have been sent, it isn't recoverable from this suite. The full
// token round trip (request -> email -> confirm -> password changed ->
// sessions invalidated) is covered at the unit level in
// apps/web/src/password-reset.test.ts, which injects a fake Email port and
// reads the token straight out of the captured message -- this suite
// proves the HTTP/CSRF/rate-limit/enumeration-safety plumbing around that
// logic is wired correctly against the real runtime.

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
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

async function setUpOwner(
  stub: { fetch(request: Request): Promise<Response> },
  email = "owner@example.test",
): Promise<void> {
  const setup = await request(stub, "/app/setup", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: "local-setup-token",
      name: "Forgot Password Owner",
      email,
      password: "correct horse battery staple",
      template: "personal",
    }),
  });
  expect(setup.status).toBe(302);
}

describe("Forgot-password flow in workerd", () => {
  it("serves the request form pre-auth, with no session required", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-forgot-password-page"));
    const page = await request(stub, "/app/login/forgot");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Send reset link");
  });

  it("gives an identical response for a real account and a made-up email", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-forgot-password-enum"));
    await setUpOwner(stub, "real-owner@example.test");

    const realAccount = await request(stub, "/app/login/forgot", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "real-owner@example.test" }),
    });
    const noAccount = await request(stub, "/app/login/forgot", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "no-such-account@example.test" }),
    });

    const realAccountText = await realAccount.text();
    const noAccountText = await noAccount.text();
    expect(realAccount.status).toBe(noAccount.status);
    expect(realAccountText).toBe(noAccountText);
    expect(realAccountText).toContain("If that email matches an account");
  });

  it("rate-limits repeated requests for the same email, matched or not", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-forgot-password-rate-limit"));
    await setUpOwner(stub);

    for (let i = 0; i < 3; i += 1) {
      const sent = await request(stub, "/app/login/forgot", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email: "owner@example.test" }),
      });
      expect(sent.status).toBe(200);
      expect(await sent.text()).toContain("If that email matches an account");
    }

    const limited = await request(stub, "/app/login/forgot", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "owner@example.test" }),
    });
    expect(limited.status).toBe(200);
    expect(await limited.text()).toContain("Too many reset requests");
  }, 20_000);

  it("rejects a cross-origin reset request", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-forgot-password-csrf"));
    const attempt = await request(stub, "/app/login/forgot", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        Origin: "https://evil.example",
      },
      body: new URLSearchParams({ email: "owner@example.test" }),
    });
    expect(attempt.status).toBe(403);
  });

  it("rejects an invalid or missing confirm token without changing anything", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-forgot-password-invalid-token"),
    );
    await setUpOwner(stub);

    const missingToken = await request(stub, "/app/login/forgot/confirm");
    expect(missingToken.status).toBe(404);

    const confirmPage = await request(
      stub,
      "/app/login/forgot/confirm?token=not-a-real-token",
    );
    expect(confirmPage.status).toBe(200);
    expect(await confirmPage.text()).toContain("Set a new password");

    const confirmed = await request(stub, "/app/login/forgot/confirm", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "not-a-real-token",
        new_password: "a brand new password here",
        confirm_password: "a brand new password here",
      }),
    });
    expect(confirmed.status).toBe(400);
    expect(await confirmed.text()).toContain("no longer valid");

    // The original password still works: nothing was changed by the
    // rejected confirmation attempt.
    const login = await request(stub, "/app/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: "owner@example.test",
        password: "correct horse battery staple",
      }),
    });
    expect(login.status).toBe(302);
  });

  it("rejects a cross-origin confirm request", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-forgot-password-confirm-csrf"),
    );
    const attempt = await request(stub, "/app/login/forgot/confirm", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        Origin: "https://evil.example",
      },
      body: new URLSearchParams({
        token: "whatever",
        new_password: "a brand new password here",
        confirm_password: "a brand new password here",
      }),
    });
    expect(attempt.status).toBe(403);
  });
});
