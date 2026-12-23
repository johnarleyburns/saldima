// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Reproduces the real collision a GnuCash-compatibility round-trip check
 * hit: the "personal" book template seeds "Assets:Bank:Checking", and a
 * second, differently-nested account also named "Checking" is entirely
 * legitimate accounting (the same leaf name under a different parent, like
 * two different "Checking" accounts in two different top-level categories).
 * Before this fix, every account picker -- including the New Transaction
 * form's split-account `<select>` -- rendered only the leaf name, so the two
 * were indistinguishable in the dropdown and a transaction could silently
 * post to the wrong one. This test clicks through the real form and proves
 * a human can now tell them apart and post to the one they actually meant.
 */
import { expect, test } from "@playwright/test";
import { bookUrl, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

test("New Transaction form disambiguates two accounts that share a leaf name, so a split can target the right one", async ({
  page,
}, testInfo) => {
  const book = "collide";
  const email = `collide-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  // A second, top-level "Checking" -- a different real account from the
  // template-seeded "Assets:Bank:Checking", not a duplicate of it. Not using
  // the shared `addAccount` helper here: its own success check
  // (`getByText(name)`) hits a Playwright strict-mode violation once a
  // second "Checking" exists, because the real Accounts tree (a true
  // nested `<ul>/<li>` tree, unlike a flat `<select>`) deliberately still
  // shows each account's bare leaf name -- real tree indentation already
  // disambiguates there the way desktop GnuCash's own account tree does, so
  // that page is intentionally untouched by this fix. Checking the link
  // *count* instead sidesteps that ambiguity rather than depending on it.
  await page.goto(bookUrl(book, testInfo, "/app/accounts/new"));
  await page.getByLabel("Name", { exact: true }).fill("Checking");
  await page.getByLabel("Type").selectOption("CASH");
  await page.getByRole("button", { name: "Add account" }).click();
  await expect(page.getByRole("link", { name: "Checking", exact: true })).toHaveCount(
    2,
  );

  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));
  const firstSplitAccount = page.locator("#split-account-0");

  // The whole point: the dropdown now offers each one under its own,
  // distinguishable label -- never two identical "Checking" entries.
  const optionLabels = await firstSplitAccount.locator("option").allTextContents();
  expect(optionLabels).toContain("Assets:Bank:Checking");
  expect(optionLabels).toContain("Checking");
  expect(optionLabels.filter((label) => label === "Checking")).toHaveLength(1);

  // Selecting by the disambiguated label actually lands the split on the
  // nested account, not the top-level one sharing its leaf name.
  await page.getByLabel("Description").fill("Paycheck deposit");
  await page.locator("#date").fill("2026-04-01");
  await firstSplitAccount.selectOption({ label: "Assets:Bank:Checking" });
  await page.locator("#split-amount-0").fill("500.00");
  await page.locator("#split-account-1").selectOption({ label: "Income:Salary" });
  await page.locator("#split-amount-1").fill("-500.00");
  await page.getByRole("button", { name: "Post transaction" }).click();
  await page.waitForURL((url) => !/\/(new|edit)$/.test(url.pathname));

  await page.goto(bookUrl(book, testInfo, "/app/accounts"));
  await page.getByRole("link", { name: "Checking", exact: true }).first().click();
  await expect(page.getByText("Paycheck deposit")).toBeVisible();

  // The top-level "Checking" account the split was never meant for stays
  // untouched.
  await page.goto(bookUrl(book, testInfo, "/app/accounts"));
  await page.getByRole("link", { name: "Checking", exact: true }).last().click();
  await expect(page.getByText("Paycheck deposit")).toHaveCount(0);
});
