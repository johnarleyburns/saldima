// SPDX-License-Identifier: AGPL-3.0-only
import { expect, type Page, type TestInfo, test } from "@playwright/test";

import {
  addAccount,
  bookUrl,
  clickNavLink,
  PASSWORD,
  SETUP_TOKEN,
  totp,
} from "./helpers.ts";

test.setTimeout(60_000);

/**
 * Like `setUpOwnerAndSignIn` in `helpers.ts`, but also picks the book's
 * starter template -- needed here to exercise the smart tax-line default,
 * which is looked up by the book's own `template_id`.
 */
async function setUpOwnerWithTemplate(
  page: Page,
  testInfo: TestInfo,
  book: string,
  email: string,
  template: string,
): Promise<void> {
  await page.goto(bookUrl(book, testInfo, "/app/setup"));
  await page.getByLabel("Setup token").fill(SETUP_TOKEN);
  await page.getByLabel("Chart of accounts").selectOption(template);
  await page.getByLabel("Name", { exact: true }).fill(`Owner ${book}`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Create owner" }).click();

  await expect(page.getByRole("heading", { name: "Set up two-factor" })).toBeVisible();
  const secret = await page.locator("[data-secret]").getAttribute("data-secret");
  expect(secret).toBeTruthy();
  if (!secret) throw new Error("missing TOTP secret");
  await page.getByLabel("6-digit code").fill(totp(secret));
  await page.getByRole("button", { name: "Enable two-factor" }).click();
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();
}

test("schedule C: an explicit tax-line mapping shows up on the report, with the disclaimer and unmapped accounts both visible", async ({
  page,
}, testInfo) => {
  // Unique across the whole e2e suite: "priya" was already
  // bank-link-sync's own tenant on the shared dev server.
  const book = "taxonia";
  const email = `taxonia-${testInfo.project.name}@example.test`;
  await setUpOwnerWithTemplate(page, testInfo, book, email, "personal");

  await addAccount(page, testInfo, book, "E2E Consulting Income", "INCOME");
  await addAccount(page, testInfo, book, "E2E Travel", "EXPENSE");
  await addAccount(page, testInfo, book, "E2E Unmapped Expense", "EXPENSE");
  await addAccount(page, testInfo, book, "E2E Bank", "BANK");

  // Post a sale and a travel expense so both accounts have real activity.
  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));
  await page.getByLabel("Description").fill("Consulting invoice");
  await page.locator("#date").fill("2026-03-01");
  await page.locator("#split-account-0").selectOption({ label: "E2E Bank" });
  await page.locator("#split-amount-0").fill("1000.00");
  await page
    .locator("#split-account-1")
    .selectOption({ label: "E2E Consulting Income" });
  await page.locator("#split-amount-1").fill("-1000.00");
  await page.getByRole("button", { name: "Post transaction" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();

  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));
  await page.getByLabel("Description").fill("Flight to client site");
  await page.locator("#date").fill("2026-03-02");
  await page.locator("#split-account-0").selectOption({ label: "E2E Bank" });
  await page.locator("#split-amount-0").fill("-250.00");
  await page.locator("#split-account-1").selectOption({ label: "E2E Travel" });
  await page.locator("#split-amount-1").fill("250.00");
  await page.getByRole("button", { name: "Post transaction" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();

  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));
  await page.getByLabel("Description").fill("Something with no clean line");
  await page.locator("#date").fill("2026-03-03");
  await page.locator("#split-account-0").selectOption({ label: "E2E Bank" });
  await page.locator("#split-amount-0").fill("-40.00");
  await page
    .locator("#split-account-1")
    .selectOption({ label: "E2E Unmapped Expense" });
  await page.locator("#split-amount-1").fill("40.00");
  await page.getByRole("button", { name: "Post transaction" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();

  // Set each account's real tax-line mapping explicitly, through the real
  // account edit screen -- never guessed for a "personal" book.
  await clickNavLink(page, "Accounts");
  await page.getByRole("link", { name: "E2E Consulting Income" }).click();
  await page.getByRole("link", { name: "Edit account" }).click();
  await page
    .getByLabel("Tax line (Schedule C/E, or any GnuCash tax code)")
    .fill("N293"); // Gross receipts or sales
  await page.getByRole("button", { name: "Save account" }).click();
  await page.waitForURL((url) => !/\/(new|edit)$/.test(url.pathname));

  await clickNavLink(page, "Accounts");
  await page.getByRole("link", { name: "E2E Travel" }).click();
  await page.getByRole("link", { name: "Edit account" }).click();
  await page
    .getByLabel("Tax line (Schedule C/E, or any GnuCash tax code)")
    .fill("N317"); // Travel
  await page.getByRole("button", { name: "Save account" }).click();
  await page.waitForURL((url) => !/\/(new|edit)$/.test(url.pathname));

  await page.goto(bookUrl(book, testInfo, "/app/reports/schedule-c"));
  await expect(page.getByRole("heading", { name: "Schedule C" })).toBeVisible();
  await expect(page.getByText("Not tax advice.")).toBeVisible();
  await page.locator("#from").fill("2026-01-01");
  await page.locator("#to").fill("2026-12-31");
  // Schedule C's own page has a second "Apply" button inside the (collapsed)
  // Qualified Joint Venture form below the period filter -- scope to the
  // period form specifically, by its "#from" input, to avoid the ambiguity.
  await page
    .locator("form", { has: page.locator("#from") })
    .getByRole("button", { name: "Apply" })
    .click();

  await expect(page.getByText("Gross receipts or sales")).toBeVisible();
  await expect(page.getByText("E2E Consulting Income")).toBeVisible();
  const grossReceiptsRow = page.locator("tr", { hasText: "Gross receipts or sales" });
  await expect(grossReceiptsRow.locator(".amount").first()).toHaveText("1000.00");

  const travelRow = page
    .locator("tr", { hasText: "N317" })
    .or(page.locator("tr", { hasText: "Travel" }));
  await expect(travelRow.first()).toBeVisible();

  // The unmapped account is surfaced, not silently dropped from the totals.
  await expect(page.getByText("E2E Unmapped Expense")).toBeVisible();
  await expect(page.getByText(/set its tax line/)).toBeVisible();

  // CSV export: a real downloadable file with the expected rows.
  const csvDownloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export CSV" }).click();
  const csvDownload = await csvDownloadPromise;
  expect(csvDownload.suggestedFilename()).toMatch(/\.csv$/);
  const csvPath = await csvDownload.path();
  expect(csvPath).toBeTruthy();
  if (!csvPath) throw new Error("CSV download produced no local path");
  const csvText = await import("node:fs").then((fs) =>
    fs.promises.readFile(csvPath, "utf8"),
  );
  expect(csvText).toContain("Not tax advice");
  expect(csvText).toContain("It is not tax advice, and Saldima is not a tax preparer.");
  expect(csvText).toContain("N293,Gross receipts or sales,income,1000.00");
  // The account left out of the totals is named in the file itself, so a
  // tax professional reading only the export still sees it.
  expect(csvText).toMatch(
    /Not included in the totals \(no Schedule C line mapped\): E2E Unmapped Expense \(expense, /,
  );

  // XLSX export: real zip-magic-byte bytes, not a stub.
  const xlsxDownloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export Excel" }).click();
  const xlsxDownload = await xlsxDownloadPromise;
  expect(xlsxDownload.suggestedFilename()).toMatch(/\.xlsx$/);
  const xlsxPath = await xlsxDownload.path();
  expect(xlsxPath).toBeTruthy();
  if (!xlsxPath) throw new Error("XLSX download produced no local path");
  const xlsxBytes = await import("node:fs").then((fs) =>
    fs.promises.readFile(xlsxPath),
  );
  expect(xlsxBytes.subarray(0, 2)).toEqual(Buffer.from([0x50, 0x4b]));
  // Excel opens on the disclaimer sheet first.
  // `@e965/xlsx` is `packages/gnucash`'s own dependency (the reader behind
  // the writer this export uses), so resolve it from there.
  const { createRequire } = await import("node:module");
  const xlsxReader = createRequire(`${process.cwd()}/packages/gnucash/package.json`)(
    "@e965/xlsx",
  ) as {
    read(
      data: Uint8Array,
      options: { type: "buffer" },
    ): {
      SheetNames: string[];
      Sheets: Record<string, unknown>;
    };
    utils: { sheet_to_json<T>(sheet: unknown, options?: { header: 1 }): T[] };
  };
  const { read, utils } = xlsxReader;
  const workbook = read(xlsxBytes, { type: "buffer" });
  expect(workbook.SheetNames[0]).toBe("Not tax advice - read first");
  const notes = utils
    .sheet_to_json<string[]>(workbook.Sheets["Not tax advice - read first"], {
      header: 1,
    })
    .flat()
    .join("\n");
  expect(notes).toContain("It is not tax advice, and Saldima is not a tax preparer.");
  expect(notes).toContain("E2E Unmapped Expense");
});

test("schedule C: the Qualified Joint Venture split shows two filer columns summing to the real total", async ({
  page,
}, testInfo) => {
  const book = "owen";
  const email = `owen-${testInfo.project.name}@example.test`;
  await setUpOwnerWithTemplate(page, testInfo, book, email, "personal");

  await addAccount(page, testInfo, book, "E2E QJV Income", "INCOME");
  await addAccount(page, testInfo, book, "E2E Bank", "BANK");
  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));
  await page.getByLabel("Description").fill("Odd-cent sale");
  await page.locator("#date").fill("2026-04-01");
  await page.locator("#split-account-0").selectOption({ label: "E2E Bank" });
  await page.locator("#split-amount-0").fill("100.01");
  await page.locator("#split-account-1").selectOption({ label: "E2E QJV Income" });
  await page.locator("#split-amount-1").fill("-100.01");
  await page.getByRole("button", { name: "Post transaction" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();

  await clickNavLink(page, "Accounts");
  await page.getByRole("link", { name: "E2E QJV Income" }).click();
  await page.getByRole("link", { name: "Edit account" }).click();
  await page
    .getByLabel("Tax line (Schedule C/E, or any GnuCash tax code)")
    .fill("N293"); // Gross receipts or sales
  await page.getByRole("button", { name: "Save account" }).click();
  await page.waitForURL((url) => !/\/(new|edit)$/.test(url.pathname));

  await page.goto(bookUrl(book, testInfo, "/app/reports/schedule-c"));
  await page.locator("#from").fill("2026-01-01");
  await page.locator("#to").fill("2026-12-31");
  await page.getByLabel(/Split as a Qualified Joint Venture/).check();

  await expect(page.getByLabel("Filer A name")).toBeVisible();
  await expect(page.getByLabel("Filer B name")).toBeVisible();
  await page.getByLabel("Filer A name").fill("Alex");
  await page.getByLabel("Filer B name").fill("Sam");
  await page.getByRole("button", { name: "Apply split" }).click();

  await expect(page.getByRole("columnheader", { name: "Alex" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Sam" })).toBeVisible();
  // $100.01 split 50/50 doesn't divide evenly -- the two halves shown must
  // still sum exactly to the real total.
  const row = page.locator("tr", { hasText: "Gross receipts or sales" });
  await expect(row.locator(".amount").nth(1)).toHaveText("50.01");
  await expect(row.locator(".amount").nth(2)).toHaveText("50.00");

  // Each spouse files their own Schedule C, so each needs their own totals
  // and net profit, not just per-line shares.
  const netRow = page.locator("tr", { hasText: "Net profit or loss" });
  await expect(netRow.locator(".amount").nth(0)).toHaveText("100.01");
  await expect(netRow.locator(".amount").nth(1)).toHaveText("50.01");
  await expect(netRow.locator(".amount").nth(2)).toHaveText("50.00");

  // ...and the CSV a tax professional receives carries the same totals.
  const csvDownloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export CSV" }).click();
  const csvPath = await (await csvDownloadPromise).path();
  if (!csvPath) throw new Error("CSV download produced no local path");
  const csvText = await import("node:fs").then((fs) =>
    fs.promises.readFile(csvPath, "utf8"),
  );
  expect(csvText).toContain("Code,Line,Type,Total,Alex,Sam");
  expect(csvText).toContain(",Total income,total,100.01,50.01,50.00");
  expect(csvText).toContain(",Net profit or loss,total,100.01,50.01,50.00");

  // An out-of-range share is never silently shown as if it were applied.
  const params = new URLSearchParams({
    from: "2026-01-01",
    to: "2026-12-31",
    qjv: "on",
    filer_a_percent: "150",
  });
  await page.goto(bookUrl(book, testInfo, `/app/reports/schedule-c?${params}`));
  await expect(
    page.getByText(/Filer A's share must be a number from 0 to 100/),
  ).toBeVisible();
  await expect(page.getByLabel("Filer A's share (%)")).toHaveValue("50");
});

test("schedule E: the property-rental template's default mapping shows a suggested (unconfirmed) line", async ({
  page,
}, testInfo) => {
  const book = "mina";
  const email = `mina-${testInfo.project.name}@example.test`;
  await setUpOwnerWithTemplate(page, testInfo, book, email, "property-rental");

  // The template's own "Rental Income" and "Mortgage Interest" accounts
  // already exist from the seeded chart of accounts; find the real bank
  // account the template seeds too so a transaction has somewhere to post.
  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));
  await page.getByLabel("Description").fill("April rent");
  await page.locator("#date").fill("2026-04-05");
  await page
    .locator("#split-account-0")
    .selectOption({ label: "Assets:Bank:Operating Account" });
  await page.locator("#split-amount-0").fill("1200.00");
  await page
    .locator("#split-account-1")
    .selectOption({ label: "Income:Rental Income" });
  await page.locator("#split-amount-1").fill("-1200.00");
  await page.getByRole("button", { name: "Post transaction" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();

  // Never edited the account's tax line -- the report must still show the
  // smart default, but visibly marked as a suggestion to confirm, not a
  // silent guess.
  await page.goto(bookUrl(book, testInfo, "/app/reports/schedule-e"));
  await page.locator("#from").fill("2026-01-01");
  await page.locator("#to").fill("2026-12-31");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("Rents received")).toBeVisible();
  await expect(page.getByText("Rental Income")).toBeVisible();
  await expect(page.getByText(/suggested/)).toBeVisible();
  const rentsRow = page.locator("tr", { hasText: "Rents received" });
  await expect(rentsRow.locator(".amount").first()).toHaveText("1200.00");

  // Confirming it through Edit account persists the real slot; the
  // "suggested" flag then disappears for that account.
  await page.getByRole("link", { name: "confirm" }).click();
  await expect(
    page.getByLabel("Tax line (Schedule C/E, or any GnuCash tax code)"),
  ).toHaveValue("N326");
  await page.getByRole("button", { name: "Save account" }).click();
  await page.waitForURL((url) => !/\/(new|edit)$/.test(url.pathname));

  await page.goto(bookUrl(book, testInfo, "/app/reports/schedule-e"));
  await page.locator("#from").fill("2026-01-01");
  await page.locator("#to").fill("2026-12-31");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText(/suggested/)).toHaveCount(0);
});
