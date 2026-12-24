// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "@playwright/test";

import { clickNavLink, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

test("books: renaming the active company through Settings sticks across a book switch", async ({
  page,
}, testInfo) => {
  const book = "ophelia";
  const email = `ophelia-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  // The time is the reader's own: the script that turns it from UTC has run.
  await expect(page.locator(".freshness time[data-local]").first()).toHaveText(
    /^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}\s[AP]M$/,
  );

  await clickNavLink(page, "Settings");
  await expect(page.getByText(/Active company: My book/)).toBeVisible();
  await page.getByLabel("Rename company").fill("Ophelia Consulting");
  await page.getByRole("button", { name: "Rename company" }).click();
  await expect(page.getByText(/Active company: Ophelia Consulting/)).toBeVisible();

  // One book is enough for the menu, which leads to the form for the next.
  await clickNavLink(page, "Add a book");
  await expect(page).toHaveURL(/\/app\/books#new-book$/);
  // The renamed book shows its new name on the Books list too.
  await clickNavLink(page, "Books");
  await expect(page.locator("[data-book-id]")).toContainText("Ophelia Consulting");
  await expect(page.getByText("My book")).toHaveCount(0);

  // A second company, created from the Books page form, doesn't rename the
  // first -- switching back and forth keeps each company's own name.
  // Creating a company also switches to it immediately, landing on its own
  // (empty) Accounts page.
  await page.getByLabel("Book name").fill("Second Co");
  await page.getByLabel("Chart of accounts").selectOption("small-business");
  await page.getByLabel("Currency").selectOption("EUR");
  await page.getByRole("button", { name: "Create book" }).click();
  await expect(page.getByText(/Company: Second Co/)).toBeVisible();

  // The menu ticks the open book and switches to the other in one step.
  const menu = page.locator(".nav-group").first();
  const openMenu = async () => {
    const toggle = page.locator(".nav-toggle-label");
    if (await toggle.isVisible()) await toggle.click();
  };
  await openMenu();
  await menu.locator("summary").click();
  await menu.getByRole("button", { name: "Ophelia Consulting" }).click();
  await expect(page.getByText(/Company: Ophelia Consulting/)).toBeVisible();
  await openMenu();
  await menu.locator("summary").click();
  await expect(menu.locator("[aria-current]")).toHaveText("Ophelia Consulting");
  await menu.getByRole("button", { name: "Second Co" }).click();
  await expect(page.getByText(/Company: Second Co/)).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);

  await clickNavLink(page, "Books");
  const rows = page.locator("[data-book-id]");
  await expect(rows.filter({ hasText: "Second Co" })).toBeVisible();
  await expect(rows.filter({ hasText: "Ophelia Consulting" })).toBeVisible();

  const firstBook = page
    .locator("[data-book-id]")
    .filter({ hasText: "Ophelia Consulting" });
  await Promise.all([
    page.waitForResponse((response) =>
      /\/app\/books\/[^/]+\/select$/.test(response.url()),
    ),
    firstBook.getByRole("button", { name: "Select" }).click(),
  ]);
  await clickNavLink(page, "Settings");
  await expect(page.getByText(/Active company: Ophelia Consulting/)).toBeVisible();
});

test("books: the property-rental industry template seeds landlord accounts", async ({
  page,
}, testInfo) => {
  const book = "mullins";
  const email = `mullins-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await clickNavLink(page, "Books");
  // The dropdown offers the industry template alongside personal/small-business.
  await expect(
    page
      .getByLabel("Chart of accounts")
      .locator("option", { hasText: "Property rental" }),
  ).toHaveCount(1);

  await page.getByLabel("Book name").fill("Mullins Rental Property");
  await page.getByLabel("Chart of accounts").selectOption("property-rental");
  await page.getByRole("button", { name: "Create book" }).click();
  await expect(page.getByText(/Company: Mullins Rental Property/)).toBeVisible();

  // Landlord-specific accounts from the property-rental template are seeded...
  await expect(
    page.getByRole("link", { name: "Security Deposits Held", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Rental Property", exact: true }),
  ).toBeVisible();
  // ...and it's not just the small-business template under a different name.
  await expect(
    page.getByRole("link", { name: "Business Checking", exact: true }),
  ).toHaveCount(0);
});

test("books: Delete is hidden for your only book and requires confirmation once you have more than one", async ({
  page,
}, testInfo) => {
  const book = "delia";
  const email = `delia-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await clickNavLink(page, "Books");
  const onlyBook = page.locator("[data-book-id]").filter({ hasText: "My book" });
  // Deleting your only company is never useful -- the action doesn't even
  // appear, instead of landing on a confusing "Keep at least one company"
  // error after the fact.
  await expect(onlyBook.getByRole("link", { name: "Delete" })).toHaveCount(0);
  await expect(onlyBook.getByRole("button", { name: "Delete" })).toHaveCount(0);

  await page.getByLabel("Book name").fill("Second Co");
  await page.getByLabel("Chart of accounts").selectOption("small-business");
  await page.getByRole("button", { name: "Create book" }).click();
  await expect(page.getByText(/Company: Second Co/)).toBeVisible();

  await clickNavLink(page, "Books");
  const secondBookRow = page.locator("[data-book-id]").filter({ hasText: "Second Co" });
  const firstBookRow = page.locator("[data-book-id]").filter({ hasText: "My book" });

  // With two books, Delete now shows -- but it's a confirmation step, not a
  // one-click destructive form submit right next to Select.
  await expect(secondBookRow.getByRole("link", { name: "Delete" })).toBeVisible();
  await secondBookRow.getByRole("link", { name: "Delete" }).click();
  await expect(
    page.getByRole("heading", { name: 'Delete "Second Co"?' }),
  ).toBeVisible();
  await expect(page.getByText(/cannot be undone/)).toBeVisible();

  // Cancelling leaves both books untouched.
  await page.getByRole("link", { name: "Cancel" }).click();
  await expect(page.getByRole("heading", { name: "Books" })).toBeVisible();
  await expect(secondBookRow).toBeVisible();
  await expect(firstBookRow).toBeVisible();

  await secondBookRow.getByRole("link", { name: "Delete" }).click();
  await page.getByRole("button", { name: "Yes, delete this company" }).click();
  await expect(page.getByRole("heading", { name: "Books" })).toBeVisible();
  await expect(page.getByText("Second Co")).toHaveCount(0);

  // Back down to one book -- Delete disappears again.
  await expect(firstBookRow.getByRole("link", { name: "Delete" })).toHaveCount(0);
});

test("accounts: a first-run nudge after signup points to Import and Accounts, and dismisses for good", async ({
  page,
}, testInfo) => {
  // Must be unique across the whole e2e suite, not just this file -- the
  // tenant hostname is `${book}-${project}`, and a real cross-file book-name
  // collision (both specs racing to be the first owner of the same tenant)
  // only shows up when the two files run concurrently in a full,
  // multi-worker suite run, not in isolation. "nadia" was already taken by
  // e2e/mobile-nav.spec.ts.
  const book = "nessa";
  const email = `nessa-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  // Lands directly on the active book's Accounts page right after signup
  // (no Books chooser detour), with a one-time nudge pointing a brand-new
  // owner at the two things the homepage promises: importing a real file,
  // and recording something themselves. Scoped to the nudge's own container
  // since "Accounts"/"Journal" are also real nav link names.
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();
  const nudge = page.locator("#first-run-nudge");
  await expect(nudge).toBeVisible();
  await expect(
    nudge.getByRole("link", { name: "Import your existing GnuCash file" }),
  ).toBeVisible();
  await expect(
    nudge.getByRole("link", { name: "Accounts", exact: true }),
  ).toBeVisible();
  await expect(nudge.getByRole("link", { name: "Journal", exact: true })).toBeVisible();

  await nudge.getByRole("button", { name: "Got it, don't show this again" }).click();
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();
  await expect(page.locator("#first-run-nudge")).toHaveCount(0);

  // Stays dismissed for good, not just for this page view.
  await page.reload();
  await expect(page.locator("#first-run-nudge")).toHaveCount(0);
});
