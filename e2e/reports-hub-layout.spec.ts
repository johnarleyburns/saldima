// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Desktop/mobile layout audit: on the Reports hub the Export card -- three
 * QuickBooks download links plus a paragraph about third-party importers --
 * was one 15rem cell of the auto-fit .grid, so on a real desktop screen its
 * paragraph wrapped into a tall, narrow column (~900px tall) beside empty
 * space. It now spans the grid row on desktop.
 */
import { expect, type Page, test } from "@playwright/test";

import { bookUrl, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

function exportCard(page: Page) {
  return page
    .locator(".card")
    .filter({ has: page.getByRole("heading", { name: "Export", exact: true }) });
}

test("desktop: the Reports hub's Export card spans the full grid row", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const book = `hubwide${Date.now()}`;
  await setUpOwnerAndSignIn(
    page,
    testInfo,
    book,
    `hubwide-${testInfo.project.name}@example.test`,
  );
  await page.goto(bookUrl(book, testInfo, "/app/reports"));

  const card = await exportCard(page).boundingBox();
  const grid = await page.locator(".grid").first().boundingBox();
  expect(card).not.toBeNull();
  expect(grid).not.toBeNull();
  if (!card || !grid) return;
  expect(card.width).toBeGreaterThan(grid.width * 0.95);
  expect(card.height).toBeLessThan(320);
});
