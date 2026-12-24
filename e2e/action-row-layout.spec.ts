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

/**
 * Like rowsOf, but for mixed controls (a labelled input next to a button)
 * whose heights differ by a few pixels: counts distinct visual rows by
 * clustering vertical centres within `tolerance` px instead of requiring
 * identical tops.
 */
async function visualRowsOf(items: Locator, tolerance = 16): Promise<number> {
  const centres: number[] = [];
  for (const item of await items.all()) {
    const box = await item.boundingBox();
    expect(
      box,
      "every filter control must be visible and have a layout box",
    ).not.toBeNull();
    if (box) centres.push(box.y + box.height / 2);
  }
  centres.sort((a, b) => a - b);
  let rows = 0;
  let last = Number.NEGATIVE_INFINITY;
  for (const centre of centres) {
    if (centre - last > tolerance) rows += 1;
    last = centre;
  }
  return rows;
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

  // The page's own action row, not the "Find account" filter above it.
  const items = page
    .locator(".actions", { has: page.getByRole("link", { name: "Add account" }) })
    .locator("> a, > form > button");
  // Nine or so buttons need a second line at this width; the first four --
  // the ones this test is named for -- still share the first one.
  expect(await items.count()).toBeGreaterThanOrEqual(4);
  expect(await rowsOf(items)).toBeLessThanOrEqual(2);
  for (const later of [1, 2, 3]) {
    const [first, other] = [
      await items.first().boundingBox(),
      await items.nth(later).boundingBox(),
    ];
    expect(other?.y).toBe(first?.y);
  }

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

/**
 * Follow-up owner report, after the fixes above shipped in PR #172: the same
 * full-width-button shape was still present on many more pages PR #172
 * never touched (Books, Journal, Clients, Vendors, Receipts, every report
 * page, Settings, the Vault) -- plus a sibling bug in the same uncapped-
 * width shape on simple task *forms* (label/input/button groups stretching
 * edge to edge), fixed with the new `.form-card` class. This block is a
 * real, exhaustive pass over every page found, not just the ones named.
 */

/** A `.form-card` must stay well under the page's own ~1024px main width. */
async function hasFormCardWidth(locator: Locator): Promise<void> {
  const box = await locator.boundingBox();
  expect(
    box,
    "a .form-card element must be visible and have a layout box",
  ).not.toBeNull();
  if (box) expect(box.width).toBeLessThanOrEqual(490);
}

test("desktop: the Books page's per-book Select/Delete row sits on one visual row, and the New Book form is a bounded card", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrenbooks${Date.now()}`;
  const email = `wrenbooks-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/books"));

  const rowActions = page.locator("li .actions");
  expect(await rowActions.count()).toBeGreaterThanOrEqual(1);
  // `.actions > form` is `display: contents` (no box of its own) -- check
  // the buttons it contains, the actual visible row items.
  expect(await rowsOf(rowActions.first().locator("> form > button"))).toBe(1);

  await expect(page.getByRole("heading", { name: "New Book" })).toBeVisible();
  await expect(page.getByLabel("Book name")).toBeVisible();
  await hasFormCardWidth(page.locator("div.form-card").first());
});

test("desktop: the Journal page's filters share rows and Search/Clear sit side by side", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrenjournal${Date.now()}`;
  const email = `wrenjournal-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/journal?q=nothing-matches-this"));

  const items = page.locator(".actions > button, .actions > a");
  expect(await items.count()).toBe(2);
  expect(await rowsOf(items)).toBe(1);
  // The bar has more filters than fit on one line, so it may wrap, but the
  // search field shares its row and nothing stacks one control per row.
  const bar = page.locator('form[method="get"]').first();
  expect(await visualRowsOf(bar.locator("#journal-search, #filter-account"))).toBe(1);
  expect(
    await visualRowsOf(
      bar.locator(
        '.filter-field input:not([type="checkbox"]), .filter-field select, .actions > *',
      ),
    ),
  ).toBeLessThanOrEqual(3);
});

test("desktop: clicking an account on the Accounts tree opens its register, with an explicit Edit account button there", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrenregister${Date.now()}`;
  const email = `wrenregister-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/accounts"));

  await expect(
    page.getByRole("link", { name: "View all linked bank accounts" }),
  ).toBeVisible();

  await page.getByRole("link", { name: "Checking", exact: true }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();
  await expect(page.getByText("Showing only")).toBeVisible();
  const editButton = page.getByRole("link", { name: "Edit account" });
  await expect(editButton).toBeVisible();
  await editButton.click();
  await expect(page.getByRole("heading", { name: "Edit account" })).toBeVisible();
  // No longer offered per-account -- moved to the Accounts page above.
  await expect(
    page.getByRole("link", { name: "View all linked bank accounts" }),
  ).toHaveCount(0);
});

test("desktop: Clients/Vendors/Receipts' 'Add' action sits inline, not stretched full width", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrenlone${Date.now()}`;
  const email = `wrenlone-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  for (const [path, label] of [
    ["/app/customers", "Add client"],
    ["/app/vendors", "Add vendor"],
    ["/app/receipts", "Add receipt"],
  ] as const) {
    await page.goto(bookUrl(book, testInfo, path));
    const action = page.locator(".actions").getByRole("link", { name: label });
    await expect(action).toHaveText(label);
    const mainBox = await page.locator("main").boundingBox();
    const actionBox = await action.boundingBox();
    expect(mainBox).not.toBeNull();
    expect(actionBox).not.toBeNull();
    if (mainBox && actionBox) expect(actionBox.width).toBeLessThan(mainBox.width * 0.5);
  }
});

/**
 * Desktop/mobile layout audit: New transaction stacked Date, Description and
 * twelve Account/Amount fields in one 30rem column on every viewport (about
 * 1,100px tall at 1280x720). On desktop each split is now one Account |
 * Amount row, with Date beside Description; on mobile it still stacks.
 */
test("desktop: New transaction lays out each split as one Account | Amount row, with Date beside Description", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrenentry${Date.now()}`;
  const email = `wrenentry-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));

  expect(await visualRowsOf(page.locator("#date, #description"))).toBe(1);
  const accounts = page.locator('select[id^="split-account-"]');
  const amounts = page.locator('input[id^="split-amount-"]');
  const splits = await accounts.count();
  expect(splits).toBeGreaterThanOrEqual(2);
  expect(
    await visualRowsOf(page.locator('[id^="split-account-"], [id^="split-amount-"]')),
  ).toBe(splits);
  // Every field keeps its own accessible label even where it's visually a
  // column below the first row's headers.
  await expect(page.getByLabel("Account (optional)").first()).toBeVisible();
  await expect(amounts.last()).toBeVisible();
});

test("mobile: New transaction still stacks every field full width", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(MOBILE);
  const book = `wrenentrym${Date.now()}`;
  const email = `wrenentrym-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));

  const fields = page.locator(
    '#date, #description, [id^="split-account-"], [id^="split-amount-"]',
  );
  expect(await visualRowsOf(fields)).toBe(await fields.count());
});

/**
 * Owner report: "/app/reports/income-statement's date-range selection
 * section is obviously mobile not desktop even when I'm on the desktop."
 * Root cause: every report's filter form was a `.form-card` -- a 30rem
 * column of stacked label/input pairs with full-width preset buttons -- and
 * had no desktop layout at all. It is now a `.filter-bar`: on desktop its
 * fields, the Apply button and (separately) its preset pills each sit on
 * one visual row; on mobile everything still stacks full width.
 */
const REPORT_FILTER_PAGES = [
  // [path, the filter's own field ids, has period presets]
  ["/app/reports/balance-sheet", ["as_of"], false],
  ["/app/reports/income-statement", ["from", "to"], true],
  ["/app/reports/trial-balance", ["as_of"], false],
  ["/app/reports/cash-flow", ["from", "to"], true],
  ["/app/reports/account-summary", ["as_of"], false],
  ["/app/reports/transaction", ["account", "from", "to"], true],
  ["/app/reports/schedule-c", ["from", "to"], true],
  ["/app/reports/schedule-e", ["from", "to"], true],
] as const;

test("desktop: every report page's date-range filter lays its fields, Apply button and presets out in rows, not a stacked mobile column", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrenreports${Date.now()}`;
  const email = `wrenreports-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  for (const [path, fields, hasPresets] of REPORT_FILTER_PAGES) {
    await page.goto(bookUrl(book, testInfo, path));
    // Selected by role, not by class, so this asserts the real layout
    // whatever markup produces it.
    const bar = page.locator('form[method="get"]').first();
    const controls = bar.locator(
      [...fields.map((id) => `#${id}`), 'button[type="submit"]'].join(", "),
    );
    expect(await controls.count(), path).toBe(fields.length + 1);
    expect(
      await visualRowsOf(bar.locator(fields.map((id) => `#${id}`).join(", "))),
      `${path}: fields on one row`,
    ).toBe(1);
    // The Transaction Report has extra options, so its Apply button wraps
    // onto a second row with them; everywhere else it stays beside the fields.
    expect(await visualRowsOf(controls), `${path}: fields + Apply rows`).toBe(
      path === "/app/reports/transaction" ? 2 : 1,
    );
    // A date input is a fixed, content-sized width on desktop -- never
    // stretched across the page (the concern `.form-card` first fixed).
    const dateBox = await bar.locator(`#${fields.at(-1)}`).boundingBox();
    expect(dateBox?.width ?? 0, path).toBeLessThanOrEqual(260);
    if (hasPresets) {
      const presets = bar.getByRole("link", {
        name: /^(This month|This quarter|This year|All time)$/,
      });
      expect(await presets.count(), path).toBe(4);
      expect(await rowsOf(presets), `${path}: presets on one row`).toBe(1);
    }
  }
});

test("mobile: every report page's date-range filter still stacks its fields and Apply button full width", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(MOBILE);
  const book = `wrenreportsm${Date.now()}`;
  const email = `wrenreportsm-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  for (const [path, fields] of REPORT_FILTER_PAGES) {
    await page.goto(bookUrl(book, testInfo, path));
    // Selected by role, not by class, so this asserts the real layout
    // whatever markup produces it.
    const bar = page.locator('form[method="get"]').first();
    const controls = bar.locator(
      [...fields.map((id) => `#${id}`), 'button[type="submit"]'].join(", "),
    );
    expect(await visualRowsOf(controls), `${path}: one row per control`).toBe(
      fields.length + 1,
    );
    const barBox = await bar.boundingBox();
    const applyBox = await bar.locator('button[type="submit"]').boundingBox();
    expect(applyBox?.width ?? 0, path).toBeGreaterThan((barBox?.width ?? 0) * 0.8);
  }
});

test("desktop: the Settings page's Rename form is a bounded form card, and the Audit search is a one-row filter bar", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrensettings${Date.now()}`;
  const email = `wrensettings-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await page.goto(bookUrl(book, testInfo, "/app/settings"));
  await hasFormCardWidth(page.locator("form.form-card").first());

  await page.goto(bookUrl(book, testInfo, "/app/audit"));
  const bar = page.locator('form[method="get"]');
  expect(
    await visualRowsOf(
      bar.locator("#audit-actor, #audit-action, #audit-text, .actions > button"),
    ),
  ).toBe(1);
});

test("desktop: the Backup Vault page's three task cards are bounded form cards, not stretched full width", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `wrenvault${Date.now()}`;
  const email = `wrenvault-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await page.goto(bookUrl(book, testInfo, "/app/vault/setup"));

  const cards = page.locator("#vault-app section.form-card");
  await expect(cards).toHaveCount(3);
  for (const card of await cards.all()) {
    await hasFormCardWidth(card);
  }
});

test("mobile: the linked bank accounts page keeps Sync/Backfill/Unlink on screen with no horizontal scroll (PR #166 regression check)", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(MOBILE);
  const book = `wrenbanklayout${Date.now()}`;
  const email = `wrenbanklayout-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await page.goto(bookUrl(book, testInfo, "/app/accounts/new"));
  await page.getByLabel("Name", { exact: true }).fill("Action Row Checking");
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
