// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "@playwright/test";

test.describe("the logged-out marketing page", () => {
  test("states positioning, pricing, zero lock-in, encryption, the AI connector and the real GnuCash/parso.guru links", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(
      page.getByRole("heading", { name: /Your GnuCash books/ }),
    ).toBeVisible();
    await expect(
      page.locator(".eyebrow", { hasText: "Compatible with GnuCash" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Leave any time. Zero lock-in." }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Your file, encrypted" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "$5 a month. Cancel any time." }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", {
        name: "Connect Claude or ChatGPT to your book — free",
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "GnuCash", exact: true }).first(),
    ).toHaveAttribute("href", "https://www.gnucash.org");
    await expect(
      page.getByRole("link", { name: "parso.guru" }).first(),
    ).toHaveAttribute("href", "https://parso.guru");
    await expect(
      page.locator(".section-lede", { hasText: "Saldima is created and run by" }),
    ).toBeVisible();
  });

  test("Start and Sign in are prominent and both work", async ({ page }) => {
    await page.goto("/");
    await page
      .getByRole("link", { name: "Start your book — $5/month" })
      .first()
      .click();
    await expect(page.getByRole("heading", { name: "Start your book" })).toBeVisible();

    await page.goto("/");
    await page.getByRole("link", { name: "Sign in", exact: true }).first().click();
    await expect(
      page.getByRole("heading", { name: "Sign in to your book" }),
    ).toBeVisible();

    // A returning user's convenience redirect to their own book's address --
    // not a login itself (that happens on the destination book's own page).
    await page.getByLabel("Book address").fill("acme");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page).toHaveURL(/^http:\/\/acme\.localhost:8789\//);
  });

  test("every product screenshot is a real, self-hosted PNG that actually loads", async ({
    page,
    request,
  }) => {
    await page.goto("/");
    const sources = await page
      .locator("main img")
      .evaluateAll((imgs) =>
        imgs.map((img) => (img as HTMLImageElement).getAttribute("src")),
      );
    expect(sources.length).toBeGreaterThanOrEqual(8); // 4 pages x desktop + mobile
    for (const src of sources) {
      expect(src).toMatch(/^\/screenshots\/[\w-]+\.png$/);
      const response = await request.get(String(src));
      expect(response.status()).toBe(200);
      expect(response.headers()["content-type"]).toBe("image/png");
      const bytes = await response.body();
      // Real gzip... no -- real PNG magic bytes, not an empty/stub file.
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

    await page.goto("/");
    await expect(page.locator("script")).toHaveCount(0);
    await expect(page.locator('link[href*="fonts.googleapis.com"]')).toHaveCount(0);
    await expect(page.locator('link[href*="fonts.gstatic.com"]')).toHaveCount(0);

    const origin = new URL(page.url()).origin;
    const thirdParty = requestUrls.filter((url) => !url.startsWith(origin));
    expect(thirdParty).toEqual([]);
  });

  test("keeps the AGPL source offer in the footer", async ({ page }) => {
    await page.goto("/");
    const footer = page.locator("footer.appfoot");
    await expect(footer).toContainText("AGPL-3.0-only");
    await expect(footer.getByRole("link", { name: "Source code" })).toHaveAttribute(
      "href",
      "https://github.com/johnarleyburns/saldima",
    );
  });
});
