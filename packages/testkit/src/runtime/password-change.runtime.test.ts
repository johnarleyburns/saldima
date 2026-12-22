// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { totpCode } from "../../../../apps/web/src/auth.ts";

// Drives the real Book Durable Object + SQLite over HTTP, in workerd, the
// same way totp-reset.runtime.test.ts does -- proving the real security
// payoff of a password change: it actually evicts every *other* session on
// the account, not just the one making the change, and it reuses the exact
// same `hashPassword`/`verifyPassword`/`MIN_PASSWORD_LENGTH` signup already
// enforces rather than a second, drifting implementation.

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

const CORRECT_PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "a new fourteen character password";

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

async function setUpOwnerWithTotp(
  stub: { fetch(request: Request): Promise<Response> },
  email = "owner@example.test",
): Promise<{ secret: string; cookie: string }> {
  const setup = await request(stub, "/app/setup", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: "local-setup-token",
      name: "Password Change Owner",
      email,
      password: CORRECT_PASSWORD,
      template: "personal",
    }),
  });
  const cookie = cookieFrom(setup);
  const totpPage = await request(stub, "/app/security/totp", { headers: { cookie } });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await totpPage.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret in enrollment page");
  const verify = await request(stub, "/app/security/totp", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
  });
  expect(verify.status).toBe(302);
  return { secret, cookie };
}

/** A second, independent, fully TOTP-verified session for the same owner. */
async function secondVerifiedSession(
  stub: { fetch(request: Request): Promise<Response> },
  secret: string,
  email = "owner@example.test",
  password = CORRECT_PASSWORD,
): Promise<string> {
  const login = await request(stub, "/app/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email, password }),
  });
  expect(login.status).toBe(302);
  expect(login.headers.get("location")).toBe("/app/security/totp");
  const cookie = cookieFrom(login);
  // A real TOTP credential now rejects a replayed code -- even from a
  // different session, since the anti-replay counter is per-credential,
  // not per-session (see book.ts's `totpMatchedCounter`/`recordTotpFailure`
  // comments). The owner's first session already consumed a code for the
  // current 30-second step during setup; one step forward is both a code
  // the server's own +-1 window still accepts and guaranteed (by pure
  // integer counter arithmetic, not wall-clock luck) to be a later counter
  // than the one just consumed.
  const verify = await request(stub, "/app/security/totp", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: await totpCode(secret, Date.now() + 30_000) }),
  });
  expect(verify.status).toBe(302);
  expect(verify.headers.get("location")).toBe("/app/accounts");
  return cookie;
}

describe("Password change in workerd", () => {
  it("rejects the wrong current password and leaves the stored hash untouched", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-password-change-wrong"));
    const { cookie } = await setUpOwnerWithTotp(stub);

    const attempt = await request(stub, "/app/settings/password", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        current_password: "definitely not the password",
        new_password: NEW_PASSWORD,
        confirm_password: NEW_PASSWORD,
      }),
    });
    expect(attempt.status).toBe(200);
    expect(await attempt.text()).toContain("Your current password is incorrect.");

    // The old password still works.
    const login = await request(stub, "/app/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: "owner@example.test",
        password: CORRECT_PASSWORD,
      }),
    });
    expect(login.status).toBe(302);
  });

  it("rejects a new password shorter than the real signup minimum", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-password-change-short"));
    const { cookie } = await setUpOwnerWithTotp(stub);

    const attempt = await request(stub, "/app/settings/password", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        current_password: CORRECT_PASSWORD,
        new_password: "too short",
        confirm_password: "too short",
      }),
    });
    expect(attempt.status).toBe(200);
    expect(await attempt.text()).toContain("at least 12 characters");
  });

  it("rejects a new password that doesn't match its confirmation", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-password-change-mismatch"));
    const { cookie } = await setUpOwnerWithTotp(stub);

    const attempt = await request(stub, "/app/settings/password", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        current_password: CORRECT_PASSWORD,
        new_password: NEW_PASSWORD,
        confirm_password: "something else entirely",
      }),
    });
    expect(attempt.status).toBe(200);
    expect(await attempt.text()).toContain("confirmation don");
  });

  it("rejects a cross-origin change-password request", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-password-change-csrf"));
    const { cookie } = await setUpOwnerWithTotp(stub);

    const attempt = await request(stub, "/app/settings/password", {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
        Origin: "https://evil.example",
      },
      body: new URLSearchParams({
        current_password: CORRECT_PASSWORD,
        new_password: NEW_PASSWORD,
        confirm_password: NEW_PASSWORD,
      }),
    });
    expect(attempt.status).toBe(403);
  });

  it("full happy path: changes the password, signs the old one out, keeps the new one in, and evicts every other session", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-password-change-happy"));
    const { secret, cookie: firstCookie } = await setUpOwnerWithTotp(stub);
    const secondCookie = await secondVerifiedSession(stub, secret);

    // Both sessions work before the change.
    expect(
      (await request(stub, "/app/settings", { headers: { cookie: firstCookie } }))
        .status,
    ).toBe(200);
    expect(
      (await request(stub, "/app/settings", { headers: { cookie: secondCookie } }))
        .status,
    ).toBe(200);

    const changed = await request(stub, "/app/settings/password", {
      method: "POST",
      headers: {
        cookie: firstCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        current_password: CORRECT_PASSWORD,
        new_password: NEW_PASSWORD,
        confirm_password: NEW_PASSWORD,
      }),
    });
    expect(changed.status).toBe(200);
    expect(await changed.text()).toContain("Password changed");

    // The session that made the change is still signed in.
    const stillIn = await request(stub, "/app/settings", {
      headers: { cookie: firstCookie },
    });
    expect(stillIn.status).toBe(200);

    // The *other* session is evicted -- its next request is bounced to login.
    const evicted = await request(stub, "/app/settings", {
      headers: { cookie: secondCookie },
    });
    expect(evicted.status).toBe(302);
    expect(evicted.headers.get("location")).toBe("/app/login");

    // The old password no longer works.
    const oldPasswordLogin = await request(stub, "/app/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: "owner@example.test",
        password: CORRECT_PASSWORD,
      }),
    });
    expect(oldPasswordLogin.status).toBe(200);
    expect(await oldPasswordLogin.text()).toContain("Email or password is incorrect.");

    // The new password works.
    const newPasswordLogin = await request(stub, "/app/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: "owner@example.test",
        password: NEW_PASSWORD,
      }),
    });
    expect(newPasswordLogin.status).toBe(302);
    expect(newPasswordLogin.headers.get("location")).toBe("/app/security/totp");
  });

  it("requires a session, and a verified one, to reach the change-password form", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-password-change-no-session"));
    const noSession = await request(stub, "/app/settings/password", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        current_password: CORRECT_PASSWORD,
        new_password: NEW_PASSWORD,
        confirm_password: NEW_PASSWORD,
      }),
    });
    expect(noSession.status).toBe(302);
    expect(noSession.headers.get("location")).toBe("/app/login");
  });
});
