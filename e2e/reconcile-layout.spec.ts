// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Desktop layout audit (docs/ops/desktop-layout-audit-2026-12-16.md, item
 * 3): Reconcile's Statement date and Statement ending balance inputs had no
 * width of their own, so on desktop each stretched across the full ~64rem
 * content width (a 1,000px-wide date input) and they stacked on two rows
 * above the checklist. They now sit side by side at a fixed field width
 * (the same .filter-fields/.filter-field layout as the report filter bars,
 * #227); on mobile they still stack full width. The checklist below keeps
 * the full width it needs.
 */
import { expect, type Page, type TestInfo, test } from "@playwright/test";

import { bookUrl, setUpOwnerAndSignIn, visualRowsOf } from "./helpers.ts";

test.setTimeout(60_000);

async function openReconcile(page: Page, testInfo: TestInfo, book: string) {
  await setUpOwnerAndSignIn(
    page,
    testInfo,
    book,
    `${book}-${testInfo.project.name}@example.test`,
  );
  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));
  await page.getByLabel("Description").fill("Interest payment");
  await page
    .locator("#split-account-0")
    .selectOption({ label: "Assets:Bank:Checking" });
  await page.locator("#split-amount-0").fill("25.00");
  await page.locator("#split-account-1").selectOption({ index: 2 });
  await page.locator("#split-amount-1").fill("-25.00");
  await page.getByRole("button", { name: "Post transaction" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();
  await page.goto(bookUrl(book, testInfo, "/app/accounts"));
  await page.getByRole("link", { name: "Checking" }).first().click();
  await page.getByRole("link", { name: "Edit account" }).click();
  await page.getByRole("link", { name: "Reconcile" }).click();
  await expect(page.getByRole("heading", { name: /^Reconcile / })).toBeVisible();
}

test("desktop: Reconcile's statement date and ending balance sit side by side at a fixed width", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openReconcile(page, testInfo, `recwide${Date.now()}`);

  const fields = page.locator("#statement-date, #statement-balance");
  expect(await visualRowsOf(fields)).toBe(1);
  for (const id of ["#statement-date", "#statement-balance"]) {
    expect(
      (await page.locator(id).boundingBox())?.width ?? 999,
      id,
    ).toBeLessThanOrEqual(260);
  }
  // The checklist below still uses the full content width.
  const main = await page.locator("main").boundingBox();
  const list = await page.locator("ul.journal").boundingBox();
  expect(list?.width ?? 0).toBeGreaterThan((main?.width ?? 0) * 0.9);
});

test("mobile: Reconcile's statement fields still stack full width", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await openReconcile(page, testInfo, `recwidem${Date.now()}`);

  const fields = page.locator("#statement-date, #statement-balance");
  expect(await visualRowsOf(fields)).toBe(2);
  const main = await page.locator("main").boundingBox();
  const balance = await page.locator("#statement-balance").boundingBox();
  expect(balance?.width ?? 0).toBeGreaterThan((main?.width ?? 0) * 0.85);
});
