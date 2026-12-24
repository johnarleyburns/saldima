// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";

import { type APIRequestContext, expect, test } from "@playwright/test";

import { bookUrl, PASSWORD, PORT, totp } from "./helpers.ts";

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

function totpAt(secret: string, nowMs: number): string {
  const counter = Math.floor(nowMs / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, "0");
}

const WEBHOOK_SECRET = "whsec_e2e_local_only";

async function sendStripeEvent(
  request: APIRequestContext,
  event: Record<string, unknown>,
): Promise<void> {
  const payload = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", WEBHOOK_SECRET)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  const response = await request.post(`http://localhost:${PORT}/stripe/webhook`, {
    headers: {
      "content-type": "application/json",
      "stripe-signature": `t=${timestamp},v1=${signature}`,
    },
    data: payload,
  });
  expect(response.status(), await response.text()).toBe(200);
}

test.setTimeout(90_000);

test("unified login: apex email+password takes the owner straight into their tenant and active book", async ({
  page,
  request,
}, testInfo) => {
  const project = testInfo.project.name;
  const tenantName = `unilogin-${project}`;
  const email = `unilogin-${project}@example.test`;
  const customer = `cus_unilogin_${project}`;
  const sessionId = `cs_unilogin_${project}`;
  const now = Math.floor(Date.now() / 1000);

  await sendStripeEvent(request, {
    id: `evt_unilogin_${project}`,
    type: "checkout.session.completed",
    created: now,
    data: {
      object: {
        id: sessionId,
        object: "checkout.session",
        customer,
        subscription: `sub_unilogin_${project}`,
        customer_email: email,
        metadata: { tenantName, plan: "monthly", email },
      },
    },
  });
  const success = await request.get(
    `http://localhost:${PORT}/billing/success?session_id=${sessionId}`,
  );
  const setupToken = /\/app\/setup\?token=([^"&]+)/.exec(await success.text())?.[1];
  expect(setupToken, "setup link on the success page").toBeTruthy();
  if (!setupToken) throw new Error("missing setup token");

  await page.goto(
    bookUrl("unilogin", testInfo, `/app/setup?token=${encodeURIComponent(setupToken)}`),
  );
  await page.getByLabel("Name", { exact: true }).fill("Unified Login Owner");
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Create owner" }).click();
  await expect(page.getByRole("heading", { name: "Set up two-factor" })).toBeVisible();
  const secret = await page.locator("[data-secret]").getAttribute("data-secret");
  if (!secret) throw new Error("missing TOTP secret");
  await page.getByLabel("6-digit code").fill(totp(secret));
  await page.getByRole("button", { name: "Enable two-factor" }).click();
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();

  // Start signed out from the tenant, then sign in once from the apex with
  // only email + password -- no book address and no Books chooser.
  await page.goto(bookUrl("unilogin", testInfo, "/app/settings"));
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.goto(`http://localhost:${PORT}/signin`);
  await expect(page.getByRole("heading", { name: "Sign in to Saldima" })).toBeVisible();
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page).toHaveURL(
    new RegExp(`^http://unilogin-${project}\\.localhost:${PORT}/app/security/totp`),
  );
  await page.getByLabel("6-digit code").fill(totpAt(secret, Date.now() + 30_000));
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page).toHaveURL(
    new RegExp(`^http://unilogin-${project}\\.localhost:${PORT}/app/accounts`),
  );
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();
});
