// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Desktop/mobile layout audit: every "<label><input type=checkbox> Text
 * </label>" in the app inherited the text-input sizing (`input { width:
 * 100%; min-height: 2.9rem }`) from apps/web/src/design.ts, so the checkbox
 * rendered as a large empty square centred on its own line, with its label
 * text pushed onto the line below -- on desktop and mobile alike. A checkbox
 * must be checkbox-sized and sit on the same line as its own label text.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";

import { bookUrl, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

const VIEWPORTS = [
  ["desktop", { width: 1440, height: 900 }],
  ["mobile", { width: 390, height: 844 }],
] as const;

async function isInlineCheckbox(checkbox: Locator, what: string): Promise<void> {
  const box = await checkbox.boundingBox();
  const labelBox = await checkbox.locator("xpath=..").boundingBox();
  expect(box, `${what}: checkbox must be visible`).not.toBeNull();
  expect(labelBox, `${what}: label must be visible`).not.toBeNull();
  if (!box || !labelBox) return;
  expect(box.width, `${what}: checkbox width`).toBeLessThanOrEqual(24);
  expect(box.height, `${what}: checkbox height`).toBeLessThanOrEqual(24);
  // Inline with its text: the checkbox starts its label and sits on the
  // label's first line (not centred above a separate line of text). A long
  // label may still wrap -- Schedule C's QJV option does in a 30rem card.
  expect(box.x - labelBox.x, `${what}: checkbox starts its label`).toBeLessThanOrEqual(
    2,
  );
  expect(
    box.y - labelBox.y,
    `${what}: checkbox on the first text line`,
  ).toBeLessThanOrEqual(8);
  expect(labelBox.width - box.width, `${what}: text beside the box`).toBeGreaterThan(
    40,
  );
}

async function openEditChecking(page: Page): Promise<void> {
  await page.getByRole("link", { name: "Checking", exact: true }).click();
  await page.getByRole("link", { name: "Edit account" }).click();
  await expect(page.getByRole("heading", { name: "Edit account" })).toBeVisible();
}

for (const [label, viewport] of VIEWPORTS) {
  test(`${label}: checkboxes sit inline with their label text (Edit account, Schedule C, New scheduled transaction)`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    const book = `checkbox${label}${Date.now()}`;
    const email = `checkbox-${label}-${testInfo.project.name}@example.test`;
    await setUpOwnerAndSignIn(page, testInfo, book, email);

    await page.goto(bookUrl(book, testInfo, "/app/accounts"));
    await openEditChecking(page);
    await isInlineCheckbox(
      page.locator('input[name="hidden"]'),
      "Edit account: Hidden",
    );
    await isInlineCheckbox(
      page.locator('input[name="placeholder"]'),
      "Edit account: Placeholder",
    );

    await page.goto(bookUrl(book, testInfo, "/app/reports/schedule-c"));
    await isInlineCheckbox(page.locator('input[name="qjv"]'), "Schedule C: QJV");

    await page.goto(bookUrl(book, testInfo, "/app/scheduled/new"));
    await isInlineCheckbox(
      page.locator('input[name="auto_create"]'),
      "Scheduled: Post automatically",
    );
  });
}

test("mobile: the visually hidden nav-toggle checkbox stays hidden (component class still wins)", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const book = `checkboxnav${Date.now()}`;
  await setUpOwnerAndSignIn(
    page,
    testInfo,
    book,
    `checkboxnav-${testInfo.project.name}@example.test`,
  );
  const box = await page.locator("#nav-toggle").boundingBox();
  expect(box?.width ?? 0).toBeLessThanOrEqual(1);
  const opacity = await page
    .locator("#nav-toggle")
    .evaluate((el) => getComputedStyle(el).opacity);
  expect(opacity).toBe("0");
});
