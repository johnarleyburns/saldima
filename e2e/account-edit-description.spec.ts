// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Edit account's description <textarea> never read the account's current
 * description into its value when rendering the form, so it always rendered
 * empty -- even for an account that already had a real description. Saving
 * that form (even completely unchanged) then wiped the description to ""
 * because the server treats an absent/empty field as "clear it" here (unlike
 * the tax-line field on the same form, which is deliberately `undefined`
 * when absent so other saves don't clobber it -- see book.ts's
 * `taxLineSubmitted` comment). This reproduces both the rendering bug and
 * its user-visible consequence end to end.
 */
import { expect, type Page, type TestInfo, test } from "@playwright/test";

import { addAccount, bookUrl, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

const DESCRIPTION = "Reserved for the Q4 office supplies budget";

async function openEditAccount(
  page: Page,
  testInfo: TestInfo,
  book: string,
  accountName: string,
): Promise<void> {
  await page.goto(bookUrl(book, testInfo, "/app/accounts"));
  await page.getByRole("link", { name: accountName, exact: true }).click();
  await page.getByRole("link", { name: "Edit account" }).click();
  await expect(page.getByRole("heading", { name: "Edit account" })).toBeVisible();
}

test("saving the edit-account form no longer wipes an existing description", async ({
  page,
}, testInfo) => {
  const book = `acctdesc${Date.now()}`;
  const email = `acct-desc-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  // The "Add account" form has no description field, so give the account a
  // real description the same way a user would: open the edit form once and
  // save it there. (This first save is not itself the bug -- the submitted
  // value round-trips correctly; the bug is in what the *next* render of the
  // form shows, and what a second, unchanged save then does to it.)
  await addAccount(page, testInfo, book, "Office Supplies", "EXPENSE");
  await openEditAccount(page, testInfo, book, "Office Supplies");
  await page.locator("#description").fill(DESCRIPTION);
  await page.getByRole("button", { name: "Save account" }).click();
  await expect(page).toHaveURL(bookUrl(book, testInfo, "/app/accounts"));

  // Re-open the edit form: the account now genuinely has a description, so
  // the textarea must come up pre-populated with it.
  await openEditAccount(page, testInfo, book, "Office Supplies");
  await expect(page.locator("#description")).toHaveValue(DESCRIPTION);

  // Save the form completely unchanged (no field touched). A save that
  // doesn't touch the description must not alter it.
  await page.getByRole("button", { name: "Save account" }).click();
  await expect(page).toHaveURL(bookUrl(book, testInfo, "/app/accounts"));

  await openEditAccount(page, testInfo, book, "Office Supplies");
  await expect(page.locator("#description")).toHaveValue(DESCRIPTION);
});
