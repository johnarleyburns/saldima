// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Desktop layout audit (docs/ops/desktop-layout-audit-2026-12-16.md, item
 * 2): the bank-statement mapping page (/app/import/transactions/:id) put
 * its category -> account mapping table inside a 30rem `.form-card`, so on
 * desktop the table was squeezed into a 480px column (long category names
 * wrapped onto three lines, the selects truncated) while the Preview card
 * directly below it spanned the full content width. The QuickBooks review
 * page (/app/import/quickbooks/:id) had the identical shape for its New
 * accounts table. Each mapping table now spans the same width as its
 * Preview; only the trailing default-account picker and Import button stay
 * a bounded form column.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";

import { bookUrl, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

const DESKTOP = { width: 1280, height: 720 };
const MOBILE = { width: 393, height: 852 };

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
D03/09/2024
T1250.00
PClient payment
LConsulting revenue (wholesale accounts)
^
`;

const IIF = [
  ["!ACCNT", "NAME", "ACCNTTYPE", "DESC", "ACCNUM"],
  ["ACCNT", "Assets:Bank:Checking", "BANK", "", ""],
  ["ACCNT", "Income:Consulting", "INC", "Consulting income", ""],
  ["!TRNS", "TRNSID", "TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO", "CLEAR"],
  ["!SPL", "SPLID", "TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO", "CLEAR"],
  ["!ENDTRNS"],
  ["TRNS", "", "", "2/1/2024", "Assets:Bank:Checking", "500.00", "1", "Client", "N"],
  ["SPL", "", "", "2/1/2024", "Income:Consulting", "-500.00", "1", "", "N"],
  ["ENDTRNS"],
]
  .map((row) => row.join("\t"))
  .join("\n");

function card(page: Page, heading: string): Locator {
  return page
    .locator(".card")
    .filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
}

async function width(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box, "measured element must be visible").not.toBeNull();
  return box?.width ?? 0;
}

async function stageBankImport(
  page: Page,
  book: string,
  testInfo: Parameters<typeof bookUrl>[1],
) {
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
}

async function stageQuickbooksImport(
  page: Page,
  book: string,
  testInfo: Parameters<typeof bookUrl>[1],
) {
  await page.goto(bookUrl(book, testInfo, "/app/import/quickbooks"));
  await page.getByLabel("IIF file").setInputFiles({
    name: "sample.iif",
    mimeType: "text/plain",
    buffer: Buffer.from(IIF, "utf8"),
  });
  await page.getByRole("button", { name: "Continue to preview" }).click();
  await expect(
    page.getByRole("heading", { name: "Review QuickBooks import" }),
  ).toBeVisible();
}

test("desktop: the bank-import mapping table and QuickBooks New accounts table span the same width as their Preview", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `mapwide${Date.now()}`;
  await setUpOwnerAndSignIn(
    page,
    testInfo,
    book,
    `mapwide-${testInfo.project.name}@example.test`,
  );

  await stageBankImport(page, book, testInfo);
  const preview = await width(card(page, "Preview"));
  expect(await width(card(page, "Categories"))).toBeGreaterThan(preview * 0.95);
  // The header no longer wraps: one line of text, not two.
  const header = page.getByRole("columnheader", { name: "Statement category" });
  expect((await header.boundingBox())?.height ?? 99).toBeLessThan(40);
  // The longest category name fits on one line beside its select.
  const longRow = page.getByRole("row", { name: /Consulting revenue/ });
  const lines = await longRow
    .getByRole("cell")
    .first()
    .evaluate((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)))
        .size;
    });
  expect(lines).toBe(1);
  // The default-account picker and Import button stay a bounded column.
  expect(
    await width(page.getByRole("button", { name: /^Import 3 transactions$/ })),
  ).toBeLessThan(520);

  await stageQuickbooksImport(page, book, testInfo);
  expect(await width(card(page, "New accounts"))).toBeGreaterThan(
    (await width(card(page, "Preview"))) * 0.95,
  );
});

test("mobile: the bank-import mapping page still fits the viewport with no horizontal scroll", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(MOBILE);
  const book = `mapwidem${Date.now()}`;
  await setUpOwnerAndSignIn(
    page,
    testInfo,
    book,
    `mapwidem-${testInfo.project.name}@example.test`,
  );

  await stageBankImport(page, book, testInfo);
  const preview = await width(card(page, "Preview"));
  expect(await width(card(page, "Categories"))).toBeGreaterThan(preview * 0.95);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  // The Import button is still a full-width, easy-to-tap control.
  expect(
    await width(page.getByRole("button", { name: /^Import 3 transactions$/ })),
  ).toBeGreaterThan(preview * 0.9);
});
