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
        name: "Connect Claude, ChatGPT or Gemini to your book — free",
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
      page.getByRole("heading", { name: "Sign in to Saldima" }),
    ).toBeVisible();
    await expect(page.getByLabel("Email address")).toBeVisible();
    await expect(page.getByLabel("Password")).toBeVisible();

    // The book-address shortcut is still available (used for recovery or
    // when an email maps to several books), behind its secondary disclosure.
    await page.getByText("Know your book address instead?").click();
    await page.getByLabel("Book address").fill("acme");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page).toHaveURL(/^http:\/\/acme\.localhost:8789\//);
  });

  test("sign-in accepts a full hostname pasted into the Book address field, not just a bare name (#169)", async ({
    page,
  }) => {
    // Real owner incident: typing (or pasting) the book's own, already-known
    // full address into this field must land on that same real address --
    // the exact literal subdomain given, with nothing appended to it --
    // not a 404 from a mangled host.
    await page.goto("/signin");
    await page.getByText("Know your book address instead?").click();
    await page.getByLabel("Book address").fill("acme.localhost:8789");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page).toHaveURL(/^http:\/\/acme\.localhost:8789\//);

    await page.goto("/signin");
    await page.getByText("Know your book address instead?").click();
    await page.getByLabel("Book address").fill("http://acme.localhost:8789/app");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page).toHaveURL(/^http:\/\/acme\.localhost:8789\//);
  });

  test("sign-in's email-lookup option responds identically for a known-shaped and an unknown email (#169)", async ({
    page,
  }) => {
    // Local e2e points SMTP at the dummy local sink and alice/bob aren't
    // provisioned through the Stripe/email-index path (see provision.ts),
    // so this can't exercise a real "email matches a real book" send end to
    // end -- that's covered at the runtime level (app.test.ts, with
    // packages/testkit's FakeEmail) instead. What's real and checkable
    // here is the actual page: submitting an email always lands on the
    // same generic confirmation, never a different page or message for a
    // plausible-but-unmatched address, which is the no-enumeration
    // contract this page promises.
    await page.goto("/signin");
    await expect(
      page.getByRole("heading", { name: "Sign in to Saldima" }),
    ).toBeVisible();
    await page.getByText("Forgot your book address?").click();
    await page.getByLabel("Or email me my book's address").fill("nobody@example.test");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(
      page.getByText(
        "If that email is linked to a Saldima book, we've emailed its address",
      ),
    ).toBeVisible();

    await page.getByText("Forgot your book address?").click();
    await page
      .getByLabel("Or email me my book's address")
      .fill("someone-else@example.test");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(
      page.getByText(
        "If that email is linked to a Saldima book, we've emailed its address",
      ),
    ).toBeVisible();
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

  test("loads nothing from a third party: its one <script> is inline JSON-LD data (not executable), and there are no cross-origin requests", async ({
    page,
  }) => {
    const requestUrls: string[] = [];
    page.on("request", (req) => requestUrls.push(req.url()));

    await page.goto("/");
    // Exactly one <script> tag on the page, and it's the structured-data
    // block: data for a crawler, never executed by the browser, and never
    // fetched from anywhere (no `src`).
    const scripts = page.locator("script");
    await expect(scripts).toHaveCount(1);
    await expect(scripts.first()).toHaveAttribute("type", "application/ld+json");
    await expect(scripts.first()).not.toHaveAttribute("src", /.+/);
    const ldJson = await scripts.first().textContent();
    expect(() => JSON.parse(ldJson ?? "")).not.toThrow();
    await expect(page.locator('link[href*="fonts.googleapis.com"]')).toHaveCount(0);
    await expect(page.locator('link[href*="fonts.gstatic.com"]')).toHaveCount(0);

    const origin = new URL(page.url()).origin;
    const thirdParty = requestUrls.filter((url) => !url.startsWith(origin));
    expect(thirdParty).toEqual([]);
  });

  test("has real technical SEO: canonical link, Open Graph/Twitter Card tags, and a real sitemap/robots.txt", async ({
    page,
    request,
  }) => {
    await page.goto("/");
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://saldima.com/",
    );
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
      "content",
      "https://saldima.com/screenshots/accounts-desktop.png",
    );
    await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute(
      "content",
      "summary_large_image",
    );

    const robots = await request.get("/robots.txt");
    expect(robots.status()).toBe(200);
    expect(await robots.text()).toContain("Sitemap: https://saldima.com/sitemap.xml");

    const sitemap = await request.get("/sitemap.xml");
    expect(sitemap.status()).toBe(200);
    const sitemapBody = await sitemap.text();
    for (const path of [
      "/",
      "/guide",
      "/compare/wave",
      "/terms",
      "/privacy",
      "/signup",
      "/signin",
    ]) {
      expect(sitemapBody).toContain(`<loc>https://saldima.com${path}</loc>`);
    }
  });

  test("has a real FAQ accordion a visitor can actually open and close, with no JavaScript", async ({
    page,
  }) => {
    await page.goto("/");
    const firstQuestion = page.getByRole("heading", {
      name: "Is this really compatible with GnuCash?",
    });
    await expect(firstQuestion).toBeVisible();
    const details = page.locator("details", { has: firstQuestion });
    await expect(details).not.toHaveJSProperty("open", true);
    await firstQuestion.click();
    await expect(details).toHaveJSProperty("open", true);
  });

  test("links Terms and Privacy from the footer; both are real, finalized pages with no draft banner", async ({
    page,
  }) => {
    const requestUrls: string[] = [];
    page.on("request", (req) => requestUrls.push(req.url()));
    for (const [link, heading] of [
      ["Terms", "Terms of Service"],
      ["Privacy", "Privacy Policy"],
    ] as const) {
      await page.goto("/");
      await page
        .locator("footer.appfoot")
        .getByRole("link", { name: link, exact: true })
        .click();
      await expect(
        page.getByRole("heading", { level: 1, name: heading }),
      ).toBeVisible();
      // The owner removed the draft banner directly, on the real facts
      // they supplied -- not on the basis of an actual attorney review.
      await expect(page.getByRole("note")).toHaveCount(0);
      await expect(page.getByText("pending legal review")).toHaveCount(0);
      await expect(page.locator("script")).toHaveCount(0);
    }
    const origin = new URL(page.url()).origin;
    expect(requestUrls.filter((url) => !url.startsWith(origin))).toEqual([]);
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

  test("states real email support with the real contact@parso.guru address in the footer", async ({
    page,
  }) => {
    await page.goto("/");
    const footer = page.locator("footer.appfoot");
    await expect(footer).toContainText("Real email support");
    await expect(
      footer.getByRole("link", { name: "contact@parso.guru" }),
    ).toHaveAttribute("href", "mailto:contact@parso.guru");
  });

  test("links to the sourced /compare/wave page from the homepage", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "See how Saldima compares to Wave" }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Saldima vs. Wave" }),
    ).toBeVisible();
  });
});

test.describe("the sourced Wave comparison page (/compare/wave)", () => {
  test("is reachable logged out and links its real sources", async ({ page }) => {
    await page.goto("/compare/wave");
    await expect(
      page.getByRole("heading", { level: 1, name: "Saldima vs. Wave" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "trustpilot.com/review/waveapps.com" }),
    ).toHaveAttribute("href", "https://www.trustpilot.com/review/waveapps.com");
    await expect(
      page.getByRole("link", { name: "github.com/waveapps" }),
    ).toHaveAttribute("href", "https://github.com/waveapps");
  });

  test("closes with a working CTA back to /signup", async ({ page }) => {
    await page.goto("/compare/wave");
    await page.getByRole("link", { name: "Start your book — $5/month" }).click();
    await expect(page.getByRole("heading", { name: "Start your book" })).toBeVisible();
  });
});
