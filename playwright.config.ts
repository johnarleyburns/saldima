// SPDX-License-Identifier: AGPL-3.0-only
import { generateKeyPairSync } from "node:crypto";

import { defineConfig, devices } from "@playwright/test";

// Made afresh each run: it signs requests to the stand-in App Store only.
const appStoreKey = generateKeyPairSync("ec", { namedCurve: "P-256" })
  .privateKey.export({ type: "pkcs8", format: "der" })
  .toString("base64");

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  // No retries: each test sets up its own book, and a second attempt would
  // find that book already owned, so it could only ever fail again.
  retries: 0,
  // Every assertion waits for a real server round trip; five seconds is too
  // tight on a loaded runner or a small laptop.
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: "http://localhost:8789",
    trace: "retain-on-failure",
  },
  webServer: [
    {
      // Local-only dummy SMTP server: test emails are never actually
      // delivered (and never reach the developer's real Zoho SMTP account,
      // even when `.dev.vars` holds production SMTP credentials).
      command: "node scripts/dummy-smtp.mjs --smtp-port 2525 --http-port 2526",
      url: "http://127.0.0.1:2526/health",
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      // The --var values override anything in an untracked local `.dev.vars`
      // for test safety and portability: SMTP points at the dummy sink above
      // (so password reset/provisioning test mail never hits Zoho -- and
      // causes real bounce notices); APP_ORIGIN/TENANT_DOMAIN keep sign-in
      // redirects on localhost:8789 instead of a developer's local dev origin;
      // and the Stripe/provision placeholders switch on the webhook and
      // edge-to-Book internal calls so e2e/billing-lifecycle.spec.ts can
      // send real, signed Stripe events.
      command: `pnpm exec wrangler dev --ip :: --port 8789 --persist-to .wrangler/e2e-state --var STRIPE_WEBHOOK_SECRET:whsec_e2e_local_only --var PROVISION_SECRET:e2e-provision-secret-local-only --var SMTP_HOST:127.0.0.1 --var SMTP_PORT:2525 --var SMTP_USER:test --var SMTP_PASS:test --var FROM_EMAIL:noreply@saldima.local --var EMAIL_SINK_URL:http://127.0.0.1:2526/messages --var APP_SIGNUP:on --var APPLE_BILLING:on --var ACCOUNT_DELETION:on --var APP_STORE_TEST_URL:http://127.0.0.1:2526 --var APPLE_IAP_KEY_ID:local --var APPLE_IAP_ISSUER_ID:local --var APPLE_IAP_KEY:${appStoreKey} --var APP_ORIGIN:http://localhost:8789 --var TENANT_DOMAIN:localhost`,
      url: "http://localhost:8789/health",
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
  projects: [
    { name: "iphone", use: { ...devices["iPhone 15"] } },
    { name: "android", use: { ...devices["Pixel 7"] } },
    { name: "desktop-chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "desktop-firefox", use: { ...devices["Desktop Firefox"] } },
  ],
});
