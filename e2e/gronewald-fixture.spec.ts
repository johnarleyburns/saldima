// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

import { expect, type Page, type TestInfo, test } from "@playwright/test";

const PORT = 8789;
const SETUP_TOKEN = process.env.E2E_SETUP_TOKEN ?? "local-setup-token";
const PASSWORD = "correct horse battery staple";

test.setTimeout(120_000);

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

async function setUpOwner(
  page: Page,
  testInfo: TestInfo,
  book: string,
  email: string,
): Promise<string> {
  await page.goto(bookUrl(book, testInfo, "/app/setup"));
  await page.getByLabel("Setup token").fill(SETUP_TOKEN);
  await page.getByLabel("Name", { exact: true }).fill(`Owner ${book}`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Create owner" }).click();
  await expect(page.getByRole("heading", { name: "Set up two-factor" })).toBeVisible();
  const secret = await page.locator("[data-secret]").getAttribute("data-secret");
  if (!secret) throw new Error("missing TOTP secret");
  await page.getByLabel("6-digit code").fill(totp(secret));
  await page.getByRole("button", { name: "Enable two-factor" }).click();
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();
  return secret;
}

/**
 * Nav links live behind a collapsed Menu toggle below the desktop
 * breakpoint, and -- since the hierarchical main menu (#136) -- most links
 * also live inside a `<details class="nav-group">` disclosure that starts
 * closed, so an unopened group's own links are present in the DOM but not
 * visible/clickable. Opens that link's own group first if needed (same
 * `.nav-group` + `<summary>` pattern `nav-hierarchy.spec.ts`/
 * `mobile-nav.spec.ts` use directly) before clicking it.
 */
async function clickNavLink(page: Page, name: string): Promise<void> {
  const toggle = page.locator(".nav-toggle-label");
  if (await toggle.isVisible()) await toggle.click();
  const link = page.getByRole("navigation").getByRole("link", { name, exact: true });
  if (!(await link.isVisible().catch(() => false))) {
    const group = page.locator(".nav-group", { hasText: name }).first();
    if ((await group.count()) > 0) await group.locator("summary").click();
  }
  await link.click();
}

test("gronewald: bulk-imports a complex German SME ledger and the numbers tie out", async ({
  page,
}, testInfo) => {
  const email = `gronewald-${testInfo.project.name}@example.test`;
  await setUpOwner(page, testInfo, "gronewald", email);

  // Import into its own company so the seeded default book is untouched.
  // Creating a company activates it immediately and lands on its Accounts
  // page, so no separate "Select" step is needed here.
  await clickNavLink(page, "Books");
  await page.getByLabel("Book name").fill("Gronewald GL Demo");
  await page.getByLabel("Chart of accounts").selectOption("personal");
  await page.getByRole("button", { name: "Create book" }).click();
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();

  await page.goto(bookUrl("gronewald", testInfo, "/app/import"));
  await page.getByLabel("Book file").setInputFiles({
    name: "gronewald-gl-2023-01.gnucash",
    mimeType: "application/gzip",
    buffer: readFileSync("fixtures/books/gronewald-gl-2023-01.gnucash"),
  });
  await page.getByRole("button", { name: "Import" }).click();

  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();
  await expect(page.getByText("Bank (Postbank)")).toBeVisible();
  await expect(page.getByText("Trade payables")).toBeVisible();
  await expect(page.getByText("Revenue, 19%")).toBeVisible();

  // Since the Reports restructure into dedicated per-report pages behind a
  // landing list (#140/#148/#149), "Reports" in the nav lands on a plain
  // list of report links -- no inline report, no dates -- and Trial Balance
  // is one click further in.
  await clickNavLink(page, "Reports");
  await expect(
    page.getByRole("heading", { name: "Reports", exact: true }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Trial Balance" }).click();
  await expect(page.getByRole("heading", { name: "Trial Balance" })).toBeVisible();
  // 3,305 balanced journal entries across 22 real GnuCash accounts must still
  // balance once rolled up into a trial balance by this app's own engine.
  await expect(page.getByText("Debits equal credits.")).toBeVisible();

  // The dedicated report pages (balance sheet, income statement, trial
  // balance, cash flow, account summary, transaction report) all read this
  // same imported fixture through their own route -- a real multi-
  // thousand-transaction GnuCash book, not a hand-built toy one.
  await page.goto(bookUrl("gronewald", testInfo, "/app/reports"));
  await page.getByRole("link", { name: "Balance Sheet" }).click();
  await expect(page.getByRole("heading", { name: "Balance Sheet" })).toBeVisible();
  await expect(
    page.getByText("Assets equal total liabilities and equity."),
  ).toBeVisible();

  await page.goto(bookUrl("gronewald", testInfo, "/app/reports/trial-balance"));
  await expect(page.getByRole("heading", { name: "Trial Balance" })).toBeVisible();
  await expect(page.getByText("Debits equal credits.")).toBeVisible();

  await page.goto(bookUrl("gronewald", testInfo, "/app/reports/income-statement"));
  await expect(page.getByRole("heading", { name: "Income Statement" })).toBeVisible();
  await expect(page.getByText("Total revenue")).toBeVisible();

  await page.goto(bookUrl("gronewald", testInfo, "/app/reports/cash-flow"));
  await expect(
    page.getByRole("heading", { name: "Cash Flow Statement" }),
  ).toBeVisible();
  await expect(page.getByText("Ending cash")).toBeVisible();

  await page.goto(bookUrl("gronewald", testInfo, "/app/reports/account-summary"));
  await expect(page.getByRole("heading", { name: "Account Summary" })).toBeVisible();
  await expect(page.getByText("Bank (Postbank)")).toBeVisible();

  await page.goto(bookUrl("gronewald", testInfo, "/app/reports/transaction"));
  await expect(page.getByRole("heading", { name: "Transaction Report" })).toBeVisible();

  // The print view drops the app chrome (no nav bar) but keeps the report.
  await page.goto(bookUrl("gronewald", testInfo, "/app/reports/balance-sheet/print"));
  await expect(page.getByRole("heading", { name: "Balance Sheet" })).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Print / Save as PDF" })).toBeVisible();

  await page.goto(bookUrl("gronewald", testInfo, "/app/journal"));
  await expect(
    page.getByText("Showing the most recent 200 of 3305 transactions."),
  ).toBeVisible();
});

test("sqlite: imports a desktop GnuCash SQLite book and gives it back as XML", async ({
  page,
}, testInfo) => {
  const email = `sqlite-${testInfo.project.name}@example.test`;
  await setUpOwner(page, testInfo, "sqlite", email);

  // The same wrangler bundle production runs, so this also proves sql.js's
  // `.wasm` engine is bundled and instantiated by the real build.
  await page.goto(bookUrl("sqlite", testInfo, "/app/import"));
  await page.getByLabel("Book file").setInputFiles({
    name: "sqlite-fidelity.sqlite.gnucash",
    mimeType: "application/vnd.sqlite3",
    buffer: readFileSync("fixtures/books/sqlite-fidelity.sqlite.gnucash"),
  });
  await page.getByRole("button", { name: "Import" }).click();

  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();
  await expect(page.getByText("Checking éè & <co>")).toBeVisible();
  await expect(page.getByText("Euro Savings")).toBeVisible();

  await page.goto(bookUrl("sqlite", testInfo, "/app/reports/trial-balance"));
  await expect(page.getByRole("heading", { name: "Trial Balance" })).toBeVisible();
  await expect(page.getByText("Debits equal credits.")).toBeVisible();

  await page.goto(bookUrl("sqlite", testInfo, "/app/scheduled"));
  await expect(page.getByText("Monthly rent & fees").first()).toBeVisible();

  const exported = await page.request.get(
    bookUrl("sqlite", testInfo, "/app/export/xml"),
  );
  expect(exported.status()).toBe(200);
  const body = await exported.body();
  expect([body[0], body[1]]).toEqual([0x1f, 0x8b]);
});

test("journal: a simple two-leg payment posts through the UI", async ({
  page,
}, testInfo) => {
  const email = `journal2-${testInfo.project.name}@example.test`;
  await setUpOwner(page, testInfo, "journal2", email);
  await clickNavLink(page, "Accounts");

  await clickNavLink(page, "Journal");
  await page.getByRole("link", { name: "New transaction" }).click();
  await page.getByLabel("Description").fill("Coffee for the office");
  // Account picker options now show the full path, not just the leaf
  // name, so two accounts that happen to share one stay distinguishable.
  await page
    .locator("#split-account-0")
    .selectOption({ label: "Assets:Bank:Checking" });
  await page.locator("#split-amount-0").fill("-18.50");
  await page.locator("#split-account-1").selectOption({ label: "Expenses:Groceries" });
  await page.locator("#split-amount-1").fill("18.50");
  await page.getByRole("button", { name: "Post transaction" }).click();

  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();
  await expect(page.getByText("Coffee for the office")).toBeVisible();
});

test("journal: a three-leg expense + tax + payable entry posts, and an unbalanced one is rejected", async ({
  page,
}, testInfo) => {
  const email = `journal3-${testInfo.project.name}@example.test`;
  await setUpOwner(page, testInfo, "journal3", email);
  await clickNavLink(page, "Books");
  await page.getByLabel("Book name").fill("Multi-split demo");
  await page.getByLabel("Chart of accounts").selectOption("small-business");
  await page.getByRole("button", { name: "Create book" }).click();
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();

  await page.goto(bookUrl("journal3", testInfo, "/app/journal/new"));
  await page.getByLabel("Description").fill("Supplier invoice with input tax");
  // Account picker options now show the full path, not just the leaf
  // name, so two accounts that happen to share one stay distinguishable.
  await page.locator("#split-account-0").selectOption({ label: "Expenses:Supplies" });
  await page.locator("#split-amount-0").fill("100.00");
  await page
    .locator("#split-account-1")
    .selectOption({ label: "Assets:Business Checking" });
  await page.locator("#split-amount-1").fill("19.00");
  await page
    .locator("#split-account-2")
    .selectOption({ label: "Liabilities:Accounts Payable" });
  await page.locator("#split-amount-2").fill("-119.00");
  await page.getByRole("button", { name: "Post transaction" }).click();

  await expect(page.getByRole("heading", { name: "General Journal" })).toBeVisible();
  await expect(page.getByText("Supplier invoice with input tax")).toBeVisible();

  await page.goto(bookUrl("journal3", testInfo, "/app/journal/new"));
  await page.getByLabel("Description").fill("Should not post");
  await page.locator("#split-account-0").selectOption({ label: "Expenses:Supplies" });
  await page.locator("#split-amount-0").fill("10.00");
  await page
    .locator("#split-account-1")
    .selectOption({ label: "Liabilities:Accounts Payable" });
  await page.locator("#split-amount-1").fill("-5.00");
  await page.getByRole("button", { name: "Post transaction" }).click();
  await expect(page.getByText("The splits must sum to zero.")).toBeVisible();

  await clickNavLink(page, "Journal");
  await expect(page.getByText("Should not post")).toHaveCount(0);
});
