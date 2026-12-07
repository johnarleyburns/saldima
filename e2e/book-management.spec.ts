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

  await clickNavLink(page, "Settings");
  await expect(page.getByText(/Active company: My book/)).toBeVisible();
  await page.getByLabel("Rename company").fill("Ophelia Consulting");
  await page.getByRole("button", { name: "Rename company" }).click();
  await expect(page.getByText(/Active company: Ophelia Consulting/)).toBeVisible();

  // The renamed book shows its new name on the Books list too.
  await clickNavLink(page, "Books");
  await expect(page.getByText("Ophelia Consulting")).toBeVisible();
  await expect(page.getByText("My book")).toHaveCount(0);

  // A second company, created from the Books page form, doesn't rename the
  // first -- switching back and forth keeps each company's own name.
  // Creating a company also switches to it immediately, landing on its own
  // (empty) Accounts page.
  await page.getByLabel("Company name").fill("Second Co");
  await page.getByLabel("Chart of accounts").selectOption("small-business");
  await page.getByLabel("Currency").selectOption("EUR");
  await page.getByRole("button", { name: "Create company" }).click();
  await expect(page.getByText(/Company: Second Co/)).toBeVisible();

  await clickNavLink(page, "Books");
  await expect(page.getByText("Second Co")).toBeVisible();
  await expect(page.getByText("Ophelia Consulting")).toBeVisible();

  const firstBook = page
    .locator("[data-book-id]")
    .filter({ hasText: "Ophelia Consulting" });
  await firstBook.getByRole("button", { name: "Select" }).click();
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

  await page.getByLabel("Company name").fill("Mullins Rental Property");
  await page.getByLabel("Chart of accounts").selectOption("property-rental");
  await page.getByRole("button", { name: "Create company" }).click();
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
