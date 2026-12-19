// SPDX-License-Identifier: AGPL-3.0-only
import { defineConfig } from "@playwright/test";

/**
 * Separate from playwright.config.ts on purpose: this runs against a real
 * local Chrome profile (ChatGPT sign-in) and the hosted public demo book,
 * not the disposable local wrangler server the normal E2E suite starts.
 * Run explicitly with `pnpm record:demo`.
 */
export default defineConfig({
  testDir: "./recording",
  testMatch: "demo-walkthrough.spec.ts",
  timeout: 720_000,
  workers: 1,
  fullyParallel: false,
  reporter: "list",
  outputDir: "test-results/recording",
});
