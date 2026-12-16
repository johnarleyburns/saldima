// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "@playwright/test";

import { bookUrl, clickNavLink, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

/**
 * A small, hand-built QuickBooks Desktop `.iif` export, matching the exact
 * tab-delimited `!ACCNT`/`ACCNT` and `!TRNS`/`TRNS`/`!SPL`/`SPL`/`ENDTRNS`
 * column order `serializeIif` writes (see `packages/gnucash/src/iif.ts`'s
 * own doc comment for the research behind that shape). Deliberately mixes:
 *  - two accounts that already exist in the "personal" template under
 *    their real casing/path ("Assets:Bank:Checking", "Equity:Opening
 *    Balances") -- these must be *matched*, never duplicated;
 *  - two accounts the template does not have ("Income:Consulting",
 *    "Expenses:Office Supplies") -- these must be *staged as new*, with
 *    account type inferred from their IIF `ACCNTTYPE` (INC -> INCOME,
 *    EXP -> EXPENSE, both "confident" mappings);
 *  - three balanced two-split transactions whose net effect on Checking
 *    (1000.00 + 500.00 - 75.00 = 1425.00) is asserted after import.
 */
const IIF = [
  ["!ACCNT", "NAME", "ACCNTTYPE", "DESC", "ACCNUM"],
  ["ACCNT", "Assets:Bank:Checking", "BANK", "", ""],
  ["ACCNT", "Equity:Opening Balances", "EQUITY", "", ""],
  ["ACCNT", "Income:Consulting", "INC", "Consulting income", ""],
  ["ACCNT", "Expenses:Office Supplies", "EXP", "Office supplies", ""],
  ["!TRNS", "TRNSID", "TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO", "CLEAR"],
  ["!SPL", "SPLID", "TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO", "CLEAR"],
  ["!ENDTRNS"],
  [
    "TRNS",
    "",
    "",
    "1/15/2024",
    "Assets:Bank:Checking",
    "1000.00",
    "1001",
    "Opening balance",
    "N",
  ],
  ["SPL", "", "", "1/15/2024", "Equity:Opening Balances", "-1000.00", "1001", "", "N"],
  ["ENDTRNS"],
  [
    "TRNS",
    "",
    "",
    "2/1/2024",
    "Assets:Bank:Checking",
    "500.00",
    "1002",
    "Client payment",
    "N",
  ],
  ["SPL", "", "", "2/1/2024", "Income:Consulting", "-500.00", "1002", "", "N"],
  ["ENDTRNS"],
  [
    "TRNS",
    "",
    "",
    "2/5/2024",
    "Expenses:Office Supplies",
    "75.00",
    "1003",
    "Staples run",
    "N",
  ],
  ["SPL", "", "", "2/5/2024", "Assets:Bank:Checking", "-75.00", "1003", "", "N"],
  ["ENDTRNS"],
]
  .map((row) => row.join("\t"))
  .join("\n");

test("quickbooks import: a hand-built .iif round-trips through upload, preview and confirm", async ({
  page,
}, testInfo) => {
  const book = "qbimport";
  const email = `qbimport-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await clickNavLink(page, "Accounts");
  await expect(page.getByText("Checking")).toBeVisible();

  await page.goto(bookUrl(book, testInfo, "/app/import"));
  await page.getByRole("link", { name: "Import QuickBooks (.IIF)" }).click();
  await expect(
    page.getByRole("heading", { name: "Import from QuickBooks (.IIF)" }),
  ).toBeVisible();

  await page.getByLabel("IIF file").setInputFiles({
    name: "sample.iif",
    mimeType: "text/plain",
    buffer: Buffer.from(IIF, "utf8"),
  });
  await page.getByRole("button", { name: "Continue to preview" }).click();

  // Preview: two genuinely new accounts, two already-existing ones matched
  // (never duplicated), all three transactions ready, nothing rejected.
  await expect(
    page.getByRole("heading", { name: "Review QuickBooks import" }),
  ).toBeVisible();
  await expect(page.getByText("2 new accounts to create")).toBeVisible();
  await expect(page.getByText("3 transactions ready to import")).toBeVisible();
  await expect(page.getByText("rejected")).toHaveCount(0);
  // "Income:Consulting"/"Expenses:Office Supplies" each appear twice on the
  // page (once as a new-account table cell, once in the transaction
  // preview's split list below), so scope to the table cell specifically.
  await expect(page.getByRole("cell", { name: "Income:Consulting" })).toBeVisible();
  await expect(
    page.getByRole("cell", { name: "Expenses:Office Supplies" }),
  ).toBeVisible();
  // The two already-existing accounts are matched, not re-listed as new.
  await expect(page.getByRole("cell", { name: "Assets:Bank:Checking" })).toHaveCount(0);
  await expect(page.getByRole("cell", { name: "Equity:Opening Balances" })).toHaveCount(
    0,
  );
  // Scoped with the transaction's own date prefix: "Opening balance" alone
  // is also a substring of "Equity:Opening Balances" (an account path
  // repeated in this same preview's amount summary), so a bare text match
  // is ambiguous.
  await expect(page.getByText(/2024-01-15.*Opening balance/)).toBeVisible();
  await expect(page.getByText(/2024-02-01.*Client payment/)).toBeVisible();
  await expect(page.getByText(/2024-02-05.*Staples run/)).toBeVisible();

  await page
    .getByRole("button", { name: /^Import 2 accounts and 3 transactions$/ })
    .click();

  // Confirm lands back in Accounts with the new accounts created, and no
  // duplicate of either existing one.
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();
  await expect(page.getByText("Consulting")).toBeVisible();
  await expect(page.getByText("Office Supplies")).toBeVisible();

  // Each posted transaction renders as its own card, titled with its
  // description -- a heading, so "Opening balance" is unambiguous here
  // even though "Opening Balances" is one of its own splits' accounts.
  await page.goto(bookUrl(book, testInfo, "/app/journal"));
  await expect(
    page.getByRole("heading", { name: "Opening balance", level: 2 }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Client payment", level: 2 }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Staples run", level: 2 }),
  ).toBeVisible();

  // The real double-entry invariant: every posted split still balances,
  // and Checking's own balance reflects all three transactions net
  // (1000.00 + 500.00 - 75.00 = 1425.00).
  await page.goto(bookUrl(book, testInfo, "/app/reports/trial-balance"));
  await expect(page.getByRole("heading", { name: "Trial Balance" })).toBeVisible();
  await expect(page.getByText("Debits equal credits.")).toBeVisible();
  await expect(page.getByText("1425.00")).toBeVisible();
});

test("quickbooks import: an unbalanced transaction is rejected while the rest of the file still imports", async ({
  page,
}, testInfo) => {
  const book = "qbreject";
  const email = `qbreject-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  const badIif = [
    ["!ACCNT", "NAME", "ACCNTTYPE", "DESC", "ACCNUM"],
    ["ACCNT", "Assets:Bank:Checking", "BANK", "", ""],
    ["ACCNT", "Income:Consulting", "INC", "", ""],
    [
      "!TRNS",
      "TRNSID",
      "TRNSTYPE",
      "DATE",
      "ACCNT",
      "AMOUNT",
      "DOCNUM",
      "MEMO",
      "CLEAR",
    ],
    ["!SPL", "SPLID", "TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO", "CLEAR"],
    ["!ENDTRNS"],
    // Good transaction: balances to zero.
    [
      "TRNS",
      "",
      "",
      "3/1/2024",
      "Assets:Bank:Checking",
      "200.00",
      "2001",
      "Good payment",
      "N",
    ],
    ["SPL", "", "", "3/1/2024", "Income:Consulting", "-200.00", "2001", "", "N"],
    ["ENDTRNS"],
    // Bad transaction: splits sum to 5.00, not zero.
    [
      "TRNS",
      "",
      "",
      "3/2/2024",
      "Assets:Bank:Checking",
      "100.00",
      "2002",
      "Bad payment",
      "N",
    ],
    ["SPL", "", "", "3/2/2024", "Income:Consulting", "-95.00", "2002", "", "N"],
    ["ENDTRNS"],
  ]
    .map((row) => row.join("\t"))
    .join("\n");

  await page.goto(bookUrl(book, testInfo, "/app/import/quickbooks"));
  await page.getByLabel("IIF file").setInputFiles({
    name: "bad.iif",
    mimeType: "text/plain",
    buffer: Buffer.from(badIif, "utf8"),
  });
  await page.getByRole("button", { name: "Continue to preview" }).click();

  await expect(
    page.getByRole("heading", { name: "Review QuickBooks import" }),
  ).toBeVisible();
  await expect(page.getByText("1 transaction ready to import")).toBeVisible();
  await expect(page.getByText("1 rejected")).toBeVisible();
  await expect(page.getByText("Bad payment")).toBeVisible();
  await expect(page.getByText(/splits sum to \+5\.00 instead of 0\.00/)).toBeVisible();

  await page
    .getByRole("button", { name: /^Import 1 account and 1 transaction$/ })
    .click();

  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();
  await page.goto(bookUrl(book, testInfo, "/app/journal"));
  await expect(page.getByText("Good payment")).toBeVisible();
  await expect(page.getByText("Bad payment")).toHaveCount(0);
});
