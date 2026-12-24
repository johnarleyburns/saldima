// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";

import { expect, type TestInfo, test } from "@playwright/test";

import {
  callTool,
  callToolExpectError,
  type E2eClock,
  mintAccessToken,
} from "./helpers.ts";

test.setTimeout(60_000);

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test.beforeEach(({}, testInfo: TestInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium");
});

// Duplicated in every e2e/mcp/*.spec.ts and every other e2e/*.spec.ts in
// this repo (see e.g. e2e/auth.setup.spec.ts) rather than shared from
// helpers.ts: it needs real wall-clock time, which the AST gate
// (`scripts/gates/rules.mjs`'s `direct-clock` rule) only allows inside a
// `.spec.ts`/`.test.ts` file.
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

function totp(secret: string, steps = 0): string {
  const counter = Math.floor(Date.now() / 1000 / 30) + steps;
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, "0");
}

const clock: E2eClock = {
  totp,
  nowSeconds: () => Math.floor(Date.now() / 1000),
};

interface AccountView {
  readonly guid: string;
  readonly name: string;
  readonly path: string;
  readonly type: string;
  readonly currency: string | null;
  readonly placeholder: boolean;
}

/**
 * Every read-only MCP tool, called for real over the network against a
 * freshly-provisioned "personal" template book -- the known fixture is the
 * template's own fixed chart of accounts (`packages/gnucash/src/templates.ts`'s
 * `PERSONAL`), not anything this test seeds itself, so a result that
 * doesn't match it is a real bug in the tool, not a fixture mismatch.
 */
// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("read-only tools report the personal template's real, known chart of accounts and reports", async ({}, testInfo) => {
  const book = `mcp-ro-${testInfo.project.name.replace("desktop-", "")}`.toLowerCase();
  const { accessToken } = await mintAccessToken(
    book,
    `owner-${book}@example.test`,
    clock,
    "personal",
  );

  const { accounts } = await callTool<{ accounts: AccountView[] }>(
    book,
    accessToken,
    "list_accounts",
  );
  const paths = accounts.map((a) => a.path).sort();
  expect(paths).toEqual(
    [
      "Assets",
      "Assets:Bank",
      "Assets:Bank:Checking",
      "Assets:Bank:Savings",
      "Assets:Investments",
      "Equity",
      "Equity:Opening Balances",
      "Expenses",
      "Expenses:Groceries",
      "Expenses:Rent",
      "Expenses:Utilities",
      "Income",
      "Income:Interest",
      "Income:Salary",
      "Liabilities",
      "Liabilities:Credit Card",
    ].sort(),
  );
  expect(accounts.every((a) => a.currency === "USD")).toBe(true);
  const investments = accounts.find((a) => a.path === "Assets:Investments");
  expect(investments?.placeholder).toBe(true);

  const bankOnly = await callTool<{ accounts: AccountView[] }>(
    book,
    accessToken,
    "list_accounts",
    { type: "BANK" },
  );
  expect(bankOnly.accounts.map((a) => a.path).sort()).toEqual([
    "Assets:Bank",
    "Assets:Bank:Checking",
    "Assets:Bank:Savings",
  ]);

  const found = await callTool<{ accounts: AccountView[] }>(
    book,
    accessToken,
    "find_account",
    {
      query: "checking",
    },
  );
  expect(found.accounts).toHaveLength(1);
  expect(found.accounts[0]?.path).toBe("Assets:Bank:Checking");
  const checkingGuid = found.accounts[0]?.guid;
  expect(checkingGuid).toBeTruthy();

  const noMatch = await callTool<{ accounts: AccountView[] }>(
    book,
    accessToken,
    "find_account",
    {
      query: "zzz-does-not-exist",
    },
  );
  expect(noMatch.accounts).toEqual([]);

  // A freshly set up book has no transactions yet: every money-bearing
  // read tool must report exactly that, not an error or stale data.
  const balance = await callTool<{ balance: string; currency: string | null }>(
    book,
    accessToken,
    "get_account_balance",
    { account_id: checkingGuid },
  );
  expect(balance).toEqual({
    account_id: checkingGuid,
    currency: "USD",
    balance: "0.00",
  });

  const trial = await callTool<{
    rows: unknown[];
    totalDebits: string;
    totalCredits: string;
    balanced: boolean;
  }>(book, accessToken, "trial_balance");
  expect(trial).toEqual({
    rows: [],
    totalDebits: "0.00",
    totalCredits: "0.00",
    balanced: true,
  });

  const sheet = await callTool<{
    assets: string;
    liabilities: string;
    equity: string;
    retainedEarnings: string;
    total: string;
    balanced: boolean;
  }>(book, accessToken, "balance_sheet");
  expect(sheet).toEqual({
    rows: [],
    assets: "0.00",
    liabilities: "0.00",
    equity: "0.00",
    retainedEarnings: "0.00",
    total: "0.00",
    balanced: true,
  });

  const pnl = await callTool<{ revenue: string; expenses: string; netIncome: string }>(
    book,
    accessToken,
    "income_statement",
  );
  expect(pnl).toEqual({
    rows: [],
    revenue: "0.00",
    expenses: "0.00",
    netIncome: "0.00",
  });

  const { transactions } = await callTool<{ transactions: unknown[] }>(
    book,
    accessToken,
    "search_transactions",
  );
  expect(transactions).toEqual([]);

  const { statements } = await callTool<{ statements: unknown[] }>(
    book,
    accessToken,
    "list_statements",
  );
  expect(statements).toEqual([]);

  const { budgets } = await callTool<{ budgets: unknown[] }>(
    book,
    accessToken,
    "list_budgets",
  );
  expect(budgets).toEqual([]);

  const { prices } = await callTool<{ prices: unknown[] }>(
    book,
    accessToken,
    "list_prices",
  );
  expect(prices).toEqual([]);

  const { scheduled_transactions: scheduledTransactions } = await callTool<{
    scheduled_transactions: unknown[];
  }>(book, accessToken, "list_scheduled_transactions");
  expect(scheduledTransactions).toEqual([]);

  const overview = await callTool<{
    totals: { net_worth: string; complete: boolean };
    accounts: Array<{ id: string; path: string }>;
  }>(book, accessToken, "get_overview");
  expect(overview.totals).toMatchObject({ net_worth: "0.00", complete: true });
  const [firstAccount] = overview.accounts;
  expect(
    await callTool(book, accessToken, "get_account_activity", {
      account_id: firstAccount?.id,
    }),
  ).toMatchObject({ balance: "0.00", entries: [], next_cursor: null });

  // No bank is linked, so a refresh has nobody to ask.
  expect(await callTool(book, accessToken, "list_bank_links")).toEqual({ links: [] });
  expect(await callTool(book, accessToken, "sync_bank_links")).toEqual({
    results: [],
    pending: 0,
  });
  expect(await callTool(book, accessToken, "list_pending_bank_transactions")).toEqual({
    items: [],
    total: 0,
    next_cursor: null,
  });
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("read-only tools report a real, informative error for an unknown id (never a 500)", async ({}, testInfo) => {
  const book =
    `mcp-ro-err-${testInfo.project.name.replace("desktop-", "")}`.toLowerCase();
  const { accessToken } = await mintAccessToken(
    book,
    `owner-${book}@example.test`,
    clock,
  );
  const bogusGuid = "f".repeat(32);

  const balanceError = await callToolExpectError(
    book,
    accessToken,
    "get_account_balance",
    {
      account_id: bogusGuid,
    },
  );
  expect(balanceError).toContain("unknown account_id");

  const statementError = await callToolExpectError(book, accessToken, "get_statement", {
    statement_id: bogusGuid,
  });
  expect(statementError).toContain("unknown statement_id");

  const budgetError = await callToolExpectError(book, accessToken, "get_budget", {
    budget_id: bogusGuid,
  });
  expect(budgetError).toContain("unknown budget_id");

  const reviewError = await callToolExpectError(
    book,
    accessToken,
    "commit_pending_bank_transactions",
    { items: [{ id: bogusGuid, action: "skip" }] },
  );
  expect(reviewError).toContain("no longer here");

  const receiptError = await callToolExpectError(book, accessToken, "get_receipt", {
    transaction_id: bogusGuid,
  });
  expect(receiptError).toContain("no longer in your book");
});
