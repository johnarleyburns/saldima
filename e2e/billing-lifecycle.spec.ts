// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";

import { type APIRequestContext, expect, test } from "@playwright/test";

import { addAccount, bookUrl, PASSWORD, PORT, totp } from "./helpers.ts";

// The real cancellation path, end to end against the real local stack
// (`wrangler dev`, real Book DO, real KV/R2): hand-crafted Stripe events
// signed with Stripe's real scheme and the test-only webhook secret
// playwright.config.ts passes to wrangler dev, sent through app.ts's real
// signature check -- the same thing `stripe trigger` would do, without the
// Stripe CLI or a network round-trip to Stripe.
const WEBHOOK_SECRET = "whsec_e2e_local_only";

test.setTimeout(90_000);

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

test("billing: cancelling pauses the hosted app, keeps the data exportable, and resubscribing restores it", async ({
  page,
  request,
}, testInfo) => {
  const project = testInfo.project.name;
  const tenantName = `bill-${project}`;
  const email = `bill-${project}@example.test`;
  const customer = `cus_e2e_${project}`;
  const now = Math.floor(Date.now() / 1000);

  // 1. Checkout completes: Stripe's real event shape for a subscription-mode
  //    session provisions the book and links the customer to it.
  await sendStripeEvent(request, {
    id: `evt_e2e_checkout_${project}`,
    type: "checkout.session.completed",
    created: now,
    data: {
      object: {
        id: `cs_e2e_${project}`,
        object: "checkout.session",
        customer,
        subscription: `sub_e2e_${project}`,
        customer_email: email,
        metadata: { tenantName, plan: "monthly", email },
      },
    },
  });
  const success = await request.get(
    `http://localhost:${PORT}/billing/success?session_id=cs_e2e_${project}`,
  );
  const token = /\/app\/setup\?token=([^"&]+)/.exec(await success.text())?.[1];
  expect(token, "setup link on the success page").toBeTruthy();

  // 2. The owner sets up the provisioned book and records some real data.
  await page.goto(bookUrl("bill", testInfo, `/app/setup?token=${token}`));
  await page.getByLabel("Name").fill("Billing Owner");
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Create owner" }).click();
  await expect(page.getByRole("heading", { name: "Set up two-factor" })).toBeVisible();
  const secret = await page.locator("[data-secret]").getAttribute("data-secret");
  if (!secret) throw new Error("missing TOTP secret");
  await page.getByLabel("6-digit code").fill(totp(secret));
  await page.getByRole("button", { name: "Enable two-factor" }).click();
  await expect(page.getByRole("heading", { name: "Books" })).toBeVisible();
  await addAccount(page, testInfo, "bill", "Lapse E2E Checking", "BANK");

  // 3. The subscription is cancelled (e.g. from the Stripe portal).
  await sendStripeEvent(request, {
    id: `evt_e2e_deleted_${project}`,
    type: "customer.subscription.deleted",
    created: now + 10,
    data: {
      object: {
        id: `sub_e2e_${project}`,
        object: "subscription",
        customer,
        status: "canceled",
        cancel_at_period_end: false,
        cancel_at: null,
      },
    },
  });

  // The hosted app is paused...
  const gated = await page.goto(bookUrl("bill", testInfo, "/app/accounts"));
  expect(gated?.status()).toBe(402);
  await expect(
    page.getByRole("heading", { name: "This book's subscription isn't active" }),
  ).toBeVisible();
  await expect(page.getByText("Nothing has been deleted.")).toBeVisible();

  // ...but the full .gnucash export still works and still has the data.
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download .gnucash file" }).click();
  const download = await downloadPromise;
  const path = await download.path();
  if (!path) throw new Error("download produced no local path");
  const { gunzipSync } = await import("node:zlib");
  const { readFile } = await import("node:fs/promises");
  expect(gunzipSync(await readFile(path)).toString("utf8")).toContain(
    "Lapse E2E Checking",
  );

  // Settings stays reachable and explains what happened.
  await page.goto(bookUrl("bill", testInfo, "/app/settings"));
  await expect(page.getByText("Your subscription has ended.")).toBeVisible();

  // 4. Resubscribing (a new subscription for the same customer) restores
  //    access to exactly the same data.
  await sendStripeEvent(request, {
    id: `evt_e2e_resubscribed_${project}`,
    type: "customer.subscription.updated",
    created: now + 20,
    data: {
      object: {
        id: `sub_e2e_${project}_2`,
        object: "subscription",
        customer,
        status: "active",
        cancel_at_period_end: false,
        cancel_at: null,
      },
    },
  });
  const restored = await page.goto(bookUrl("bill", testInfo, "/app/accounts"));
  expect(restored?.status()).toBe(200);
  await expect(page.getByText("Lapse E2E Checking")).toBeVisible();
});
