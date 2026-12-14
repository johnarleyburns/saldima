// SPDX-License-Identifier: AGPL-3.0-only
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: "http://localhost:8789",
    trace: "retain-on-failure",
  },
  webServer: {
    // The two --var values are test-only, local-only placeholders (never real
    // secrets): they switch on the Stripe webhook and the edge-to-Book
    // internal calls so e2e/billing-lifecycle.spec.ts can send real,
    // signed Stripe events through the real stack.
    command:
      "pnpm exec wrangler dev --ip :: --port 8789 --persist-to .wrangler/e2e-state --var STRIPE_WEBHOOK_SECRET:whsec_e2e_local_only --var PROVISION_SECRET:e2e-provision-secret-local-only",
    url: "http://localhost:8789/health",
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    { name: "iphone", use: { ...devices["iPhone 15"] } },
    { name: "android", use: { ...devices["Pixel 7"] } },
    { name: "desktop-chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "desktop-firefox", use: { ...devices["Desktop Firefox"] } },
  ],
});
