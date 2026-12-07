// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Coverage for a real desktop-browser bug report: the main nav (present on
 * every `appPage()` page) would intermittently render "scrunched" --
 * narrow content with the menu items crammed together -- on real desktop
 * windows, not just when manually resizing toward mobile widths.
 *
 * Two independent root causes, both in `apps/web/src/design.ts`:
 *
 * 1. The nav's desktop breakpoint (`@media (min-width: 56rem)`, 896px) was
 *    never widened when the hierarchical nav (Books, 5 disclosure groups
 *    incl. "Connect AI", Help) replaced the shorter flat nav. Between
 *    896px and ~1030px of real viewport width, "desktop mode" engaged
 *    (no hamburger) but the row didn't fit and silently wrapped onto two
 *    cramped lines -- an accidental in-between state on viewport widths a
 *    real, non-maximized desktop window regularly sits at. Fixed by
 *    raising the breakpoint to 72rem (1152px), with real margin above the
 *    measured fit point, and `flex-wrap: nowrap` so any future overflow
 *    fails visibly instead of silently degrading again.
 * 2. `main.narrow, main:has(> form) { width: min(28rem, 100% - 2.5rem) }`
 *    was meant to narrow standalone login/signup-style single-form cards.
 *    `:has(> form)` matched far more broadly than intended: any
 *    `appPage()` route whose body put a `<form>` directly under its
 *    heading (not wrapped in a `.card`) -- Settings, Audit, every
 *    dedicated report page, the Journal page, every "new X" form -- also
 *    got its *entire app shell*, nav included, squeezed to that 28rem
 *    card width, on every desktop width including 1440px+. The nav's own
 *    breakpoint is keyed to the viewport, not to `<main>`'s rendered
 *    width, so it kept rendering its full unwrapped desktop row -- forced
 *    into a 448px box. That is what made the bug look like "flipping":
 *    navigating from a page without a bare top-level form (full-width,
 *    comfortable nav) to one with one (crushed, scrunched nav) and back,
 *    on an unchanging, real, wide desktop window. Fixed by making page
 *    width an explicit choice (`page(title, body, { narrow })`) instead
 *    of an accidental one inferred from markup shape.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";

import { bookUrl, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };

/** The hierarchical nav's own top-level entries (flat links + group summaries). */
function navTopLevelItems(page: Page): Locator {
  return page.locator(".nav-panel > a, .nav-panel > details > summary");
}

async function rowsOf(items: Locator): Promise<number> {
  const boxes = await Promise.all(
    (await items.all()).map((item) => item.boundingBox()),
  );
  const tops = new Set<number>();
  for (const box of boxes) {
    expect(
      box,
      "every top-level nav item must be visible and have a layout box",
    ).not.toBeNull();
    if (box) tops.add(Math.round(box.y));
  }
  return tops.size;
}

test("desktop: the full hierarchical nav renders on one unwrapped row on a page with no bare top-level form", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = "wren";
  const email = `wren-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/accounts"));

  await expect(page.locator(".nav-toggle-label")).toBeHidden();
  const items = navTopLevelItems(page);
  expect(await items.count()).toBeGreaterThan(1);
  expect(await rowsOf(items)).toBe(1);
});

test("desktop: a page whose body puts a form directly under the heading (Settings) still gets the full-width app shell and an unwrapped nav", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = "petra";
  const email = `petra-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/settings"));

  // The full-width app shell caps at 64rem (1024px) -- nowhere near the
  // 28rem (448px) card width this page used to collapse to just because
  // its "Rename company" form sits directly under the heading.
  const mainBox = await page.locator("main").boundingBox();
  expect(mainBox).not.toBeNull();
  expect(mainBox?.width ?? 0).toBeGreaterThan(900);

  await expect(page.locator(".nav-toggle-label")).toBeHidden();
  const items = navTopLevelItems(page);
  expect(await items.count()).toBeGreaterThan(1);
  expect(await rowsOf(items)).toBe(1);
});

test("desktop: the dedicated Income Statement report page (also a bare top-level form) gets the same full-width shell", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = "ivo";
  const email = `ivo-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/reports/income-statement"));

  const mainBox = await page.locator("main").boundingBox();
  expect(mainBox).not.toBeNull();
  expect(mainBox?.width ?? 0).toBeGreaterThan(900);
  expect(await rowsOf(navTopLevelItems(page))).toBe(1);
});

test("mobile: the nav still collapses behind the Menu toggle on a real phone viewport", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(MOBILE);
  const book = "soo";
  const email = `soo-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/accounts"));

  await expect(page.locator(".nav-toggle-label")).toBeVisible();
  await expect(navTopLevelItems(page).first()).toBeHidden();
});

test("pre-auth: the login card stays a narrow, centered card at a real desktop width", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  await page.goto(bookUrl("quill", testInfo, "/app/login"));

  const mainBox = await page.locator("main").boundingBox();
  expect(mainBox).not.toBeNull();
  expect(mainBox?.width ?? 0).toBeLessThan(500);
});
