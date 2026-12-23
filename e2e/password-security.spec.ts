// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";

import { expect, test } from "@playwright/test";

import {
  bookUrl,
  clickNavLink,
  PASSWORD,
  SETUP_TOKEN,
  setUpOwnerAndSignIn,
  totp,
} from "./helpers.ts";

test.setTimeout(60_000);

const NEW_PASSWORD = "a brand new fourteen char password";

// Duplicated per spec file, matching this directory's own convention (see
// e2e/mcp/oauth-and-protocol.spec.ts's identical comment) -- except this
// one takes an explicit `nowMs` rather than always reading `Date.now()`.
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

/**
 * A real TOTP credential rejects a replayed code -- even one submitted
 * from a *different* browser session -- since the anti-replay counter
 * (`gcw_credentials.totp_last_counter`) is per-credential, not per-session
 * (see book.ts's `totpMatchedCounter`/`recordTotpFailure`). Under fast,
 * parallel e2e execution, two real TOTP submissions for the same owner can
 * land inside the same 30-second step, so a second, independent session's
 * code must target a counter strictly later than whatever the first one
 * just consumed. One step (30s) forward is guaranteed later by pure
 * integer counter arithmetic, and still lands inside the server's own
 * +-1-step acceptance window relative to real time when the request
 * actually arrives moments later.
 */
function totpAt(secret: string, nowMs: number): string {
  const counter = Math.floor(nowMs / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, "0");
}

test("password change: evicts every other session, old password stops working, new one does", async ({
  page,
  browser,
}, testInfo) => {
  const book = "password-change";
  const email = `password-change-${testInfo.project.name}@example.test`;

  // Set up manually (rather than via setUpOwnerAndSignIn) so the real TOTP
  // secret stays in scope -- it's needed again below to verify a *second*
  // browser session for the same owner.
  await page.goto(bookUrl(book, testInfo, "/app/setup"));
  await page.getByLabel("Setup token").fill(SETUP_TOKEN);
  await page.getByLabel("Name", { exact: true }).fill(`Owner ${book}`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Create owner" }).click();
  const secret = await page.locator("[data-secret]").getAttribute("data-secret");
  expect(secret).toBeTruthy();
  if (!secret) throw new Error("missing TOTP secret");
  await page.getByLabel("6-digit code").fill(totp(secret));
  await page.getByRole("button", { name: "Enable two-factor" }).click();
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();

  // A second, independent browser session for the same owner -- this is
  // the session the password change must evict.
  const otherContext = await browser.newContext();
  const otherPage = await otherContext.newPage();
  await otherPage.goto(bookUrl(book, testInfo, "/app/login"));
  await otherPage.getByLabel("Email").fill(email);
  await otherPage.getByLabel("Password").fill(PASSWORD);
  await otherPage.getByRole("button", { name: "Sign in" }).click();
  await expect(
    otherPage.getByRole("heading", { name: "Two-factor code" }),
  ).toBeVisible();
  await otherPage.getByLabel("6-digit code").fill(totpAt(secret, Date.now() + 30_000));
  await otherPage.getByRole("button", { name: "Verify" }).click();
  await expect(otherPage.getByRole("heading", { name: "Accounts" })).toBeVisible();
  await otherPage.goto(bookUrl(book, testInfo, "/app/settings"));
  await expect(otherPage.getByRole("heading", { name: "Settings" })).toBeVisible();

  // Change the password from the first (original) session.
  await clickNavLink(page, "Settings");
  await page.locator("#current-password").fill(PASSWORD);
  await page.locator("#new-password").fill(NEW_PASSWORD);
  await page.locator("#confirm-password").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("Password changed.")).toBeVisible();

  // The session making the change is still signed in.
  await page.goto(bookUrl(book, testInfo, "/app/settings"));
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();

  // The other session is evicted -- its next navigation bounces to login.
  await otherPage.goto(bookUrl(book, testInfo, "/app/settings"));
  await expect(otherPage.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await otherContext.close();

  // Sign out the first session, then prove the old password is dead and
  // the new one works.
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL(/\/app\/login/);
  await page.goto(bookUrl(book, testInfo, "/app/login"));
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Email or password is incorrect.")).toBeVisible();

  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Two-factor code" })).toBeVisible();
});

test("password change rejects a wrong current password and a too-short new one", async ({
  page,
}, testInfo) => {
  const book = "password-change-validation";
  const email = `password-change-validation-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await clickNavLink(page, "Settings");
  await page.locator("#current-password").fill("definitely not the password");
  await page.locator("#new-password").fill(NEW_PASSWORD);
  await page.locator("#confirm-password").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("Your current password is incorrect.")).toBeVisible();

  await page.locator("#current-password").fill(PASSWORD);
  await page.locator("#new-password").fill("too short");
  await page.locator("#confirm-password").fill("too short");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText(/at least 12 characters/)).toBeVisible();
});

test("forgot password: reachable from sign-in, enumeration-safe response, rejects an invalid token", async ({
  page,
}, testInfo) => {
  const book = "forgot-password";
  const email = `forgot-password-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await clickNavLink(page, "Settings");
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL(/\/app\/login/);

  await page.goto(bookUrl(book, testInfo, "/app/login"));
  await page.getByRole("link", { name: "Forgot password?" }).click();
  await expect(page.getByRole("heading", { name: "Forgot password" })).toBeVisible();

  // A real account gets the same response copy as a made-up one.
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByText(/If that email matches an account/)).toBeVisible();

  await page.goto(bookUrl(book, testInfo, "/app/login/forgot"));
  await page.getByLabel("Email").fill("no-such-account@example.test");
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByText(/If that email matches an account/)).toBeVisible();

  // An invalid/fabricated token is rejected, and the original password
  // keeps working -- nothing was changed.
  await page.goto(
    bookUrl(book, testInfo, "/app/login/forgot/confirm?token=not-a-real-token"),
  );
  await page.locator("#new-password").fill(NEW_PASSWORD);
  await page.locator("#confirm-password").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Set new password" }).click();
  await expect(page.getByRole("heading", { name: /no longer valid/i })).toBeVisible();

  await page.goto(bookUrl(book, testInfo, "/app/login"));
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Two-factor code" })).toBeVisible();
});
