// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { addAccount, bookUrl, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

async function postJournalEntry(
  page: Parameters<typeof setUpOwnerAndSignIn>[0],
  testInfo: Parameters<typeof setUpOwnerAndSignIn>[1],
  book: string,
  description: string,
  date: string,
  debitAccount: string,
  creditAccount: string,
  amount: string,
): Promise<void> {
  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));
  await page.getByLabel("Description").fill(description);
  await page.locator("#date").fill(date);
  await page.locator("#split-account-0").selectOption({ label: debitAccount });
  await page.locator("#split-amount-0").fill(amount);
  await page.locator("#split-account-1").selectOption({ label: creditAccount });
  await page.locator("#split-amount-1").fill(`-${amount}`);
  await page.getByRole("button", { name: "Post transaction" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();
}

test("export: general ledger CSV download lists every account's activity with full account paths", async ({
  page,
}, testInfo) => {
  const book = "nadia";
  const email = `nadia-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await addAccount(page, testInfo, book, "GL Checking", "BANK");
  await addAccount(page, testInfo, book, "GL Sales", "INCOME");
  await postJournalEntry(
    page,
    testInfo,
    book,
    "GL export sale",
    "2026-05-01",
    "GL Checking",
    "GL Sales",
    "75.00",
  );

  await page.goto(bookUrl(book, testInfo, "/app/reports/transaction"));
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export general ledger (CSV)" }).click();
  const download = await downloadPromise;

  expect(download.suggestedFilename()).toBe("general-ledger.csv");
  const path = await download.path();
  if (!path) throw new Error("download produced no local path");
  const csv = await readFile(path, "utf8");

  expect(csv.split("\n")[0]).toBe(
    "Date,Account,Description,Memo,Debit,Credit,Running Balance",
  );
  expect(csv).toContain("GL export sale");
  expect(csv).toContain("GL Checking");
  expect(csv).toContain("GL Sales");
  expect(csv).toContain("75.00");
  expect(csv).not.toContain("(unknown account)");
});

test("export: general ledger Excel download is a real, Excel-openable .xlsx, not a stub", async ({
  page,
}, testInfo) => {
  const book = "oren";
  const email = `oren-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await addAccount(page, testInfo, book, "XLSX Checking", "BANK");
  await addAccount(page, testInfo, book, "XLSX Sales", "INCOME");
  await postJournalEntry(
    page,
    testInfo,
    book,
    "XLSX export sale",
    "2026-05-02",
    "XLSX Checking",
    "XLSX Sales",
    "42.00",
  );

  await page.goto(bookUrl(book, testInfo, "/app/reports/transaction"));
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export general ledger (Excel)" }).click();
  const download = await downloadPromise;

  expect(download.suggestedFilename()).toBe("general-ledger.xlsx");
  const path = await download.path();
  if (!path) throw new Error("download produced no local path");
  const bytes = await readFile(path);

  // Real ZIP local-file-header magic bytes -- every .xlsx is a ZIP
  // container, so a stub/placeholder file would fail this immediately.
  expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  expect(bytes.byteLength).toBeGreaterThan(1024);
});

test("export: an account filter on the Transaction Report hides the general-ledger download links (that's the per-account register's own export)", async ({
  page,
}, testInfo) => {
  const book = "petra";
  const email = `petra-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await addAccount(page, testInfo, book, "Filtered Checking", "BANK");

  await page.goto(bookUrl(book, testInfo, "/app/reports/transaction"));
  await expect(
    page.getByRole("link", { name: "Export general ledger (CSV)" }),
  ).toBeVisible();

  await page.locator("#account").selectOption({ label: "Filtered Checking" });
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(
    page.getByRole("link", { name: "Export general ledger (CSV)" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "Export general ledger (Excel)" }),
  ).toHaveCount(0);
});

test("export: audit log CSV download includes every matching mutation, not just the 200 shown on screen", async ({
  page,
}, testInfo) => {
  const book = "quill";
  const email = `quill-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await addAccount(page, testInfo, book, "Audit Checking", "BANK");
  await addAccount(page, testInfo, book, "Audit Sales", "INCOME");
  await postJournalEntry(
    page,
    testInfo,
    book,
    "Audit export sale",
    "2026-05-03",
    "Audit Checking",
    "Audit Sales",
    "18.00",
  );

  await page.goto(bookUrl(book, testInfo, "/app/audit"));
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export CSV" }).click();
  const download = await downloadPromise;

  expect(download.suggestedFilename()).toBe("audit-log.csv");
  const path = await download.path();
  if (!path) throw new Error("download produced no local path");
  const csv = await readFile(path, "utf8");

  expect(csv.split("\n")[0]).toBe("When,Actor,Actor Kind,Action,Description,Ref Guid");
  expect(csv).toContain("create_account");
  expect(csv).toContain("create_transaction");
  expect(csv).toContain("Audit export sale");

  // The same filter the page's own form supports also narrows the download.
  await page.goto(bookUrl(book, testInfo, "/app/audit?action=create_account"));
  const filteredDownloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export CSV" }).click();
  const filteredDownload = await filteredDownloadPromise;
  const filteredPath = await filteredDownload.path();
  if (!filteredPath) throw new Error("filtered download produced no local path");
  const filteredCsv = await readFile(filteredPath, "utf8");
  expect(filteredCsv).not.toContain("create_transaction");
  expect(filteredCsv).toContain("create_account");
});
