// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";

import { expect, type Page, type TestInfo, test } from "@playwright/test";

const PORT = 8789;
const SETUP_TOKEN = process.env.E2E_SETUP_TOKEN ?? "local-setup-token";
const PASSWORD = "correct horse battery staple";

test.setTimeout(60_000);

function bookUrl(name: string, testInfo: TestInfo, path = ""): string {
  return `http://${name}-${testInfo.project.name}.localhost:${PORT}${path}`;
}

function base32Decode(secret: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = secret.toUpperCase().replace(/=+$/, "");
  const bytes: number[] = [];
  let value = 0;
  let bits = 0;
  for (const character of clean) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error(`invalid base32 character ${character}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function totp(secret: string): string {
  const counter = Math.floor(Date.now() / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, "0");
}

async function setUpOwnerAndSignIn(
  page: Page,
  testInfo: TestInfo,
  book: string,
  email: string,
): Promise<void> {
  await page.goto(bookUrl(book, testInfo, "/app/setup"));
  await page.getByLabel("Setup token").fill(SETUP_TOKEN);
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

test("reports: a period filter changes P&L and the as-of date changes the balance sheet", async ({
  page,
}, testInfo) => {
  const book = "grace";
  const email = `grace-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await page.goto(bookUrl(book, testInfo, "/app/accounts/new"));
  await page.getByLabel("Name", { exact: true }).fill("E2E Bank");
  await page.getByLabel("Type").selectOption("BANK");
  await page.getByRole("button", { name: "Add account" }).click();
  await expect(page.getByText("E2E Bank")).toBeVisible();

  await page.goto(bookUrl(book, testInfo, "/app/accounts/new"));
  await page.getByLabel("Name", { exact: true }).fill("E2E Sales");
  await page.getByLabel("Type").selectOption("INCOME");
  await page.getByRole("button", { name: "Add account" }).click();
  await page.waitForURL((url) => !/\/(new|edit)$/.test(url.pathname));

  // January sale, then a separate February sale -- a period filter should
  // be able to tell them apart.
  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));
  await page.getByLabel("Description").fill("January sale");
  await page.locator("#date").fill("2026-01-15");
  await page.locator("#split-account-0").selectOption({ label: "E2E Bank" });
  await page.locator("#split-amount-0").fill("100.00");
  await page.locator("#split-account-1").selectOption({ label: "E2E Sales" });
  await page.locator("#split-amount-1").fill("-100.00");
  await page.getByRole("button", { name: "Post transaction" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();

  await page.goto(bookUrl(book, testInfo, "/app/journal/new"));
  await page.getByLabel("Description").fill("February sale");
  await page.locator("#date").fill("2026-02-15");
  await page.locator("#split-account-0").selectOption({ label: "E2E Bank" });
  await page.locator("#split-amount-0").fill("40.00");
  await page.locator("#split-account-1").selectOption({ label: "E2E Sales" });
  await page.locator("#split-amount-1").fill("-40.00");
  await page.getByRole("button", { name: "Post transaction" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();

  // The Reports landing page itself is just a list of report names -- no
  // dates, no preview figures. Each report's own date semantics (a range
  // for Income Statement, a single as-of date for Balance Sheet) only
  // make sense on that report's own page.
  await page.goto(bookUrl(book, testInfo, "/app/reports"));
  await expect(
    page.getByRole("heading", { name: "Reports", exact: true }),
  ).toBeVisible();
  await expect(page.locator("#from")).toHaveCount(0);
  await expect(page.locator("#as_of")).toHaveCount(0);

  const incomeTable = page.locator("table");

  // Income Statement, all time: both sales count.
  await page.getByRole("link", { name: "Income Statement" }).click();
  await expect(page.getByRole("heading", { name: "Income Statement" })).toBeVisible();
  await expect(incomeTable.getByText("140.00").first()).toBeVisible();

  // January only: just the January sale.
  await page.locator("#from").fill("2026-01-01");
  await page.locator("#to").fill("2026-01-31");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(incomeTable.getByText("100.00").first()).toBeVisible();
  await expect(incomeTable.getByText("140.00")).toHaveCount(0);

  // Clicking the "E2E Sales" row jumps to that account's register (the
  // General Journal) pre-filtered to the exact same January period the
  // report was just showing -- the owner's "I expect to jump to that
  // account register ... set to the same time period as the report" ask.
  await page.getByRole("link", { name: "E2E Sales" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();
  await expect(page).toHaveURL(
    /\/app\/journal\?account=\w+&from=2026-01-01&to=2026-01-31/,
  );
  await expect(page.getByText("January sale")).toBeVisible();
  await expect(page.getByText("February sale")).toHaveCount(0);
  await expect(page.getByText("2026-01-01 to 2026-01-31")).toBeVisible();

  // "Clear filter" returns to the unfiltered journal, showing both sales again.
  await page.getByRole("link", { name: "Clear filter" }).click();
  await expect(page.getByText("January sale")).toBeVisible();
  await expect(page.getByText("February sale")).toBeVisible();

  await page.goto(bookUrl(book, testInfo, "/app/reports/income-statement"));
  await page.locator("#from").fill("2026-01-01");
  await page.locator("#to").fill("2026-01-31");
  await page.getByRole("button", { name: "Apply" }).click();

  // "All time" clears the range and lands back on the full total.
  await page.getByRole("link", { name: "All time" }).click();
  await expect(incomeTable.getByText("140.00").first()).toBeVisible();

  // Balance Sheet, as of the end of January: the February sale hasn't
  // happened yet, so total assets should only reflect the January sale.
  await page.goto(bookUrl(book, testInfo, "/app/reports/balance-sheet"));
  await expect(page.getByRole("heading", { name: "Balance Sheet" })).toBeVisible();
  await page.locator("#as_of").fill("2026-01-31");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator("#as_of")).toHaveValue("2026-01-31");
  const totalAssetsRow = page.locator("tr", { hasText: "Total assets" });
  await expect(totalAssetsRow.locator(".amount")).toHaveText("100.00");

  // A snapshot report (balance sheet) links with the as-of date as the
  // register's upper bound only -- no lower bound, so the register shows
  // every posting up to that date, not just one period.
  await page.getByRole("link", { name: "E2E Bank" }).click();
  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();
  await expect(page).toHaveURL(/\/app\/journal\?account=\w+&to=2026-01-31/);
  await expect(page.getByText("January sale")).toBeVisible();
  await expect(page.getByText("February sale")).toHaveCount(0);
});
