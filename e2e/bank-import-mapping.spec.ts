// SPDX-License-Identifier: AGPL-3.0-only
import { expect, type Page, test } from "@playwright/test";

import { bookUrl, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

/**
 * Two statement rows, each with a QIF category (`L` line):
 *  - "Supermarket" matches no account in the "personal" template, so the
 *    mapping page preselects the Imbalance account for it and the user
 *    must pick "Expenses:Groceries" by hand;
 *  - "Utilities" matches the template's own "Expenses:Utilities" by name,
 *    so the mapping page preselects it and the user leaves it alone.
 * Both choices must reach the commit POST from a real browser submission:
 * the per-category `<select>`s have to be inside (or explicitly linked to)
 * the `<form>` the Import button submits, or every row silently falls back
 * to the default account.
 */
const QIF = `!Type:Bank
D03/02/2024
T-42.17
PCorner Market
LSupermarket
^
D03/05/2024
T-88.40
PCity Power Co
LUtilities
^
`;

function journalCard(page: Page, description: string) {
  return page
    .locator(".card")
    .filter({ has: page.getByRole("heading", { name: description, exact: true }) });
}

test("bank import: per-category account choices are submitted and posted", async ({
  page,
}, testInfo) => {
  const book = "bankmap";
  const email = `bankmap-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await page.goto(bookUrl(book, testInfo, "/app/import/transactions"));
  await page
    .getByLabel("Statement account")
    .selectOption({ label: "Assets:Bank:Checking (Bank)" });
  await page.getByLabel("Statement file").setInputFiles({
    name: "statement.qif",
    mimeType: "text/plain",
    buffer: Buffer.from(QIF, "utf8"),
  });
  await page.getByRole("button", { name: "Continue to mapping" }).click();
  await expect(page.getByRole("heading", { name: "Map transactions" })).toBeVisible();

  const supermarket = page.getByRole("row", { name: /Supermarket/ }).locator("select");
  const utilities = page.getByRole("row", { name: /Utilities/ }).locator("select");
  // Preconditions: the unmatched category defaults to Imbalance, the
  // name-matched one is preselected to its own account.
  await expect(supermarket.locator("option:checked")).toHaveText(/^Imbalance/);
  await expect(utilities.locator("option:checked")).toHaveText(
    "Expenses:Utilities (Expense)",
  );
  await supermarket.selectOption({ label: "Expenses:Groceries (Expense)" });
  // The default account stays on Imbalance, so a dropped category field
  // would land the row there instead.
  await expect(page.getByLabel("Default account").locator("option:checked")).toHaveText(
    /^Imbalance/,
  );

  await page.getByRole("button", { name: "Import 2 transactions" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();

  const market = journalCard(page, "Corner Market");
  await expect(market).toBeVisible();
  await expect(
    market.locator("ul.journal li").filter({ hasText: "Groceries" }),
  ).toHaveCount(1);
  await expect(
    market.locator("ul.journal li").filter({ hasText: "Imbalance" }),
  ).toHaveCount(0);

  const power = journalCard(page, "City Power Co");
  await expect(power).toBeVisible();
  await expect(
    power.locator("ul.journal li").filter({ hasText: "Utilities" }),
  ).toHaveCount(1);
  await expect(
    power.locator("ul.journal li").filter({ hasText: "Imbalance" }),
  ).toHaveCount(0);
});
