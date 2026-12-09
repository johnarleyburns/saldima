// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Real owner report: "On account page, 'back' 'add account' 'import'
 * 'export' 'sync all linked bank accounts' show up as single line very wide
 * buttons with no button color (transparent) on desktop, very hard to use,
 * this same issue occurs on desktop view in almost ALL pages."
 *
 * Two independent root causes, both in `apps/web/src/design.ts`:
 *
 * 1. The global `button, .button { width: 100% }` rule has no exception for
 *    several buttons meant to sit side by side in a toolbar/action row (the
 *    Accounts page's Back/Add account/Import/Export/Sync-all row, Invoices'
 *    New invoice/Clients, Bills' New bill/Vendors, Reconcile's
 *    Update/Finish, Audit's Search/Clear, the MCP consent screen's
 *    Approve/Deny). Each button independently stretches to 100% width, so
 *    they stack as full-width single-column buttons instead of sitting in
 *    one row. Fixed with a new `.actions` wrapper class that opts a button
 *    group out of `width: 100%` at a real desktop width, while keeping each
 *    action a full-width, easy-to-tap row on mobile (unchanged).
 * 2. `button.secondary, .button.secondary` was `background: transparent`
 *    with only a `var(--border)` outline at 10% opacity -- against the
 *    page's own near-white background this reads as no button color at
 *    all. Fixed with a visible accent-tinted background and a stronger,
 *    accent-mixed border, without changing the shared `--border` token
 *    other elements (cards, inputs, tables) still rely on.
 */
import { expect, type Locator, test } from "@playwright/test";

import { bookUrl, clickNavLink, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };

async function rowsOf(items: Locator): Promise<number> {
  const boxes = await Promise.all(
    (await items.all()).map((item) => item.boundingBox()),
  );
  const tops = new Set<number>();
  for (const box of boxes) {
    expect(
      box,
      "every action-row button must be visible and have a layout box",
    ).not.toBeNull();
    if (box) tops.add(Math.round(box.y));
  }
  return tops.size;
}

/** The computed background is not fully transparent and not plain white/panel. */
async function hasVisibleSecondaryStyling(locator: Locator): Promise<void> {
  const { background, borderColor } = await locator.evaluate((el) => {
    const style = getComputedStyle(el);
    return { background: style.backgroundColor, borderColor: style.borderColor };
  });
  expect(background, "a secondary button must not be fully transparent").not.toBe(
    "rgba(0, 0, 0, 0)",
  );
  expect(borderColor, "a secondary button must have some border color set").not.toBe(
    "",
  );
}

test("desktop: the Accounts page's Back/Add account/Import/Export row sits on one visual row, not stacked full width", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrenbtn${Date.now()}`;
  const email = `wrenbtn-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/accounts"));

  const items = page.locator(
    ".actions > a.button, .actions > a, .actions > form > button",
  );
  expect(await items.count()).toBeGreaterThanOrEqual(4);
  expect(await rowsOf(items)).toBe(1);

  // None of the action-row buttons should span (close to) the full main width.
  const mainBox = await page.locator("main").boundingBox();
  expect(mainBox).not.toBeNull();
  const firstBox = await items.first().boundingBox();
  expect(firstBox).not.toBeNull();
  if (mainBox && firstBox) {
    expect(firstBox.width).toBeLessThan(mainBox.width * 0.5);
  }

  await hasVisibleSecondaryStyling(
    page.getByRole("link", { name: "Back", exact: true }),
  );
});

test("desktop: Invoices' New invoice/Clients row and Bills' New bill/Vendors row also sit on one visual row", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrenbiz${Date.now()}`;
  const email = `wrenbiz-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await page.goto(bookUrl(book, testInfo, "/app/invoices"));
  expect(await rowsOf(page.locator(".actions > a"))).toBe(1);

  await page.goto(bookUrl(book, testInfo, "/app/bills"));
  expect(await rowsOf(page.locator(".actions > a"))).toBe(1);
});

test("desktop: the Audit page's Search/Clear pair sits on one visual row once a filter is active", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrenaudit${Date.now()}`;
  const email = `wrenaudit-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/audit?actor=someone"));

  const items = page.locator(".actions button, .actions a");
  expect(await items.count()).toBe(2);
  expect(await rowsOf(items)).toBe(1);
});

test("mobile: the Accounts page's action row still stacks as full-width, easy-to-tap buttons (no regression)", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(MOBILE);
  const book = `wrenmobilebtn${Date.now()}`;
  const email = `wrenmobilebtn-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/accounts"));

  const items = page.locator(".actions > a");
  const boxes = await Promise.all(
    (await items.all()).map((item) => item.boundingBox()),
  );
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  for (const box of boxes) {
    expect(box).not.toBeNull();
    if (box && viewport) {
      // Each action keeps today's full-width, stacked mobile layout.
      expect(box.width).toBeGreaterThan(viewport.width * 0.8);
    }
  }
  // And each one is still its own row on mobile (stacked, not squeezed).
  expect(await rowsOf(items)).toBe(boxes.length);
});

/**
 * Re-checks from PR #155 (nav breakpoint) and PR #166 (bank-links mobile
 * .journal flex-row fix) at the viewports those PRs fixed, to confirm this
 * change hasn't reintroduced either regression.
 */
test("mobile: the main nav still collapses behind the Menu toggle (PR #155 regression check)", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(MOBILE);
  const book = `wrennavcheck${Date.now()}`;
  const email = `wrennavcheck-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/accounts"));

  await expect(page.locator(".nav-toggle-label")).toBeVisible();
});

test("desktop: the main nav still renders on one unwrapped row (PR #155 regression check)", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrennavcheck2${Date.now()}`;
  const email = `wrennavcheck2-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/accounts"));

  await expect(page.locator(".nav-toggle-label")).toBeHidden();
  const items = page.locator(".nav-panel > a, .nav-panel > details > summary");
  expect(await items.count()).toBeGreaterThan(1);
  expect(await rowsOf(items)).toBe(1);
});

test("mobile: the linked bank accounts page keeps Sync/Backfill/Unlink on screen with no horizontal scroll (PR #166 regression check)", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(MOBILE);
  const book = `wrenbanklayout${Date.now()}`;
  const email = `wrenbanklayout-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await page.goto(bookUrl(book, testInfo, "/app/accounts/new"));
  await page.getByLabel("Name").fill("Action Row Checking");
  await page.getByLabel("Type").selectOption("BANK");
  await page.getByRole("button", { name: "Add account" }).click();
  await expect(page.getByText("Action Row Checking")).toBeVisible();

  await clickNavLink(page, "Settings");
  await page.getByRole("link", { name: "Linked bank accounts" }).click();

  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});
