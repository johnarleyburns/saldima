// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Desktop layout audit (docs/ops/desktop-layout-audit-2026-12-16.md, item
 * 4): every link styled as a button -- `<a class="button">`, used app-wide
 * for the report period presets and Summary/Detailed toggle (#227), the
 * Accounts toolbar (Back/Add account/Import/Export), Add client/vendor/
 * receipt, New invoice/bill, Reconcile, Clear, Cancel and more -- kept the
 * browser's default link underline, because the shared `button, .button`
 * rule in design.ts never reset `text-decoration`. They looked like a
 * button with underlined link text inside. This checks the real computed
 * style on real pages, not a class name.
 */
import { expect, type Page, test } from "@playwright/test";

import { bookUrl, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

const PAGES: ReadonlyArray<readonly [string, readonly string[]]> = [
  [
    "/app/reports/income-statement",
    ["This month", "This quarter", "This year", "All time", "Summary", "Detailed"],
  ],
  ["/app/accounts", ["Back", "Add account", "Import", "Export"]],
  ["/app/customers", ["Add client"]],
  ["/app/invoices", ["New invoice", "Clients"]],
];

async function expectNoUnderline(page: Page, path: string, name: string) {
  const link = page.locator("main").getByRole("link", { name, exact: true }).first();
  await expect(link, `${path}: ${name}`).toBeVisible();
  const decoration = await link.evaluate(
    (element) => getComputedStyle(element).textDecorationLine,
  );
  expect(decoration, `${path}: "${name}" must not be underlined like a text link`).toBe(
    "none",
  );
}

for (const [viewport, size] of [
  ["desktop", { width: 1280, height: 720 }],
  ["mobile", { width: 393, height: 852 }],
] as const) {
  test(`${viewport}: link-buttons (presets, toggles, toolbar actions) render without a link underline`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(size);
    const book = `btnlink${viewport[0]}${Date.now()}`;
    await setUpOwnerAndSignIn(
      page,
      testInfo,
      book,
      `${book}-${testInfo.project.name}@example.test`,
    );
    for (const [path, names] of PAGES) {
      await page.goto(bookUrl(book, testInfo, path));
      for (const name of names) await expectNoUnderline(page, path, name);
    }

    // A plain prose link still keeps its underline (only buttons change).
    await page.goto(bookUrl(book, testInfo, "/app/reports/income-statement"));
    const footerLink = page.getByRole("link", { name: "Source code" });
    expect(
      await footerLink.evaluate(
        (element) => getComputedStyle(element).textDecorationLine,
      ),
    ).toBe("underline");
  });
}
