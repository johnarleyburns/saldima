// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "@playwright/test";

import { clickNavLink, setUpOwnerAndSignIn } from "./helpers.ts";

test.describe("the public getting-started guide", () => {
  test("is reachable by clicking through from the marketing page, and shows the real first-run journey", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "Guide", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Using Saldima: a real walkthrough" }),
    ).toBeVisible();
    for (const heading of [
      "Create your first book",
      "The Accounts page, and adding your own account",
      "Post a transaction in the Journal",
      "Run a report",
      "Export for your accountant: QuickBooks, Excel, and tax schedules",
      "Already use GnuCash? Import your file",
      "Link a bank account (optional)",
    ]) {
      await expect(
        page.getByRole("heading", { name: heading, level: 2 }),
      ).toBeVisible();
    }

    // The hero's own inline mention is a second, independent path in.
    await page.goto("/");
    await page
      .getByRole("link", { name: "Read the real, step-by-step getting-started guide" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Using Saldima: a real walkthrough" }),
    ).toBeVisible();
  });

  test("every guide screenshot is a real, self-hosted PNG that actually loads", async ({
    page,
    request,
  }) => {
    await page.goto("/guide");
    const sources = await page
      .locator("main img")
      .evaluateAll((imgs) =>
        imgs.map((img) => (img as HTMLImageElement).getAttribute("src")),
      );
    expect(sources.length).toBeGreaterThanOrEqual(13);
    for (const src of sources) {
      expect(src).toMatch(/^\/screenshots\/guide-[\w-]+\.png$/);
      const response = await request.get(String(src));
      expect(response.status()).toBe(200);
      expect(response.headers()["content-type"]).toBe("image/png");
      const bytes = await response.body();
      expect(bytes.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
    }
  });

  test("loads nothing from a third party: no script tags and no cross-origin requests", async ({
    page,
  }) => {
    const requestUrls: string[] = [];
    page.on("request", (req) => requestUrls.push(req.url()));

    await page.goto("/guide");
    await expect(page.locator("script")).toHaveCount(0);
    await expect(page.locator('link[href*="fonts.googleapis.com"]')).toHaveCount(0);
    await expect(page.locator('link[href*="fonts.gstatic.com"]')).toHaveCount(0);

    const origin = new URL(page.url()).origin;
    const thirdParty = requestUrls.filter((url) => !url.startsWith(origin));
    expect(thirdParty).toEqual([]);
  });

  test("Help links to the same real guide, reachable without leaving the signed-in book", async ({
    page,
  }, testInfo) => {
    const book = "guidehelp";
    const email = `guidehelp-${testInfo.project.name}@example.test`;
    await setUpOwnerAndSignIn(page, testInfo, book, email);

    await clickNavLink(page, "Help");
    await expect(page.getByRole("heading", { name: "Help", level: 1 })).toBeVisible();
    await page
      .getByRole("link", { name: "getting-started guide", exact: true })
      .click();

    // /guide is served on this book's own host too -- no redirect away from it.
    await expect(page).toHaveURL(/\/guide$/);
    await expect(
      page.getByRole("heading", { name: "Using Saldima: a real walkthrough" }),
    ).toBeVisible();
    await expect(page).not.toHaveURL(/\/app\/help\/connect-ai/);
  });
});
