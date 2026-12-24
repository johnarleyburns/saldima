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

// Duplicated per spec file -- see the matching comment in read-tools.spec.ts.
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
  readonly path: string;
}

interface TransactionSplitView {
  readonly accountGuid: string;
  readonly amount: string;
  readonly reconcileState: string;
}

interface TransactionView {
  readonly guid: string;
  readonly description: string;
  readonly voided: boolean;
  readonly reversedBy: string | null;
  readonly splits: readonly TransactionSplitView[];
}

async function findGuid(book: string, token: string, query: string): Promise<string> {
  const { accounts } = await callTool<{ accounts: AccountView[] }>(
    book,
    token,
    "find_account",
    {
      query,
    },
  );
  const guid = accounts[0]?.guid;
  if (!guid) throw new Error(`no account matched "${query}"`);
  return guid;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Accounts, balanced double-entry transactions, split reconciliation and
 * Saldima's statement-import/reconciliation flow -- every write tool is
 * called for real over the network, and every mutation is independently
 * re-verified through a *different* read-only tool (never just trusting the
 * write call's own echoed response), exactly like the sibling web E2E
 * suite's own "create -> reload -> assert" convention.
 */
// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("create_account, create_transaction, reconcile_split, statements: every write is verified via a read tool", async ({}, testInfo) => {
  const book =
    `mcp-wr-a-${testInfo.project.name.replace("desktop-", "")}`.toLowerCase();
  const { accessToken: token } = await mintAccessToken(
    book,
    `owner-${book}@example.test`,
    clock,
    "personal",
  );

  // create_account, including a dry run that must leave no trace.
  const ghostDryRun = await callTool<{
    account_id: string;
    path: string;
    dry_run: boolean;
  }>(book, token, "create_account", {
    name: "Ghost Account",
    type: "CASH",
    dry_run: true,
  });
  expect(ghostDryRun.dry_run).toBe(true);
  const ghostLookup = await callTool<{ accounts: AccountView[] }>(
    book,
    token,
    "find_account",
    {
      query: "ghost",
    },
  );
  expect(ghostLookup.accounts).toEqual([]);

  const pettyCash = await callTool<{
    account_id: string;
    path: string;
    dry_run: boolean;
  }>(book, token, "create_account", { name: "Petty Cash", type: "CASH" });
  expect(pettyCash.path).toBe("Petty Cash");
  expect(pettyCash.dry_run).toBe(false);
  const pettyCashLookup = await callTool<{ accounts: AccountView[] }>(
    book,
    token,
    "find_account",
    { query: "petty cash" },
  );
  expect(pettyCashLookup.accounts.map((a) => a.path)).toEqual(["Petty Cash"]);

  const checkingGuid = await findGuid(book, token, "checking");
  const groceriesGuid = await findGuid(book, token, "groceries");

  // create_transaction dry run: a real preview, but never persisted.
  const dryRunTx = await callTool<{ preview: unknown; dry_run: boolean }>(
    book,
    token,
    "create_transaction",
    {
      date: "2026-01-05",
      description: "Grocery run (preview only)",
      splits: [
        { account_id: checkingGuid, amount: "-50.00" },
        { account_id: groceriesGuid, amount: "50.00" },
      ],
      dry_run: true,
    },
  );
  expect(dryRunTx.dry_run).toBe(true);
  const noneYet = await callTool<{ transactions: unknown[] }>(
    book,
    token,
    "search_transactions",
    {
      query: "Grocery run (preview only)",
    },
  );
  expect(noneYet.transactions).toEqual([]);

  // create_transaction for real.
  const tx1 = await callTool<{ transaction_id: string; dry_run: boolean }>(
    book,
    token,
    "create_transaction",
    {
      date: "2026-01-05",
      description: "Grocery run",
      splits: [
        { account_id: checkingGuid, amount: "-50.00" },
        { account_id: groceriesGuid, amount: "50.00", memo: "weekly groceries" },
      ],
    },
  );
  expect(tx1.dry_run).toBe(false);

  const foundTx1 = await callTool<{ transactions: TransactionView[] }>(
    book,
    token,
    "search_transactions",
    { query: "Grocery run" },
  );
  expect(foundTx1.transactions).toHaveLength(1);
  expect(foundTx1.transactions[0]?.guid).toBe(tx1.transaction_id);
  const checkingSplit1 = foundTx1.transactions[0]?.splits.find(
    (s) => s.accountGuid === checkingGuid,
  );
  expect(checkingSplit1?.amount).toBe("-50.00");
  expect(checkingSplit1?.reconcileState).toBe("n");

  const balanceAfterTx1 = await callTool<{ balance: string }>(
    book,
    token,
    "get_account_balance",
    { account_id: checkingGuid },
  );
  expect(balanceAfterTx1.balance).toBe("-50.00");

  // reconcile_split: "n" -> "c" -> "y", verified via search_transactions each time.
  await callTool(book, token, "reconcile_split", {
    transaction_id: tx1.transaction_id,
    account_id: checkingGuid,
    state: "c",
  });
  const clearedLookup = await callTool<{ transactions: TransactionView[] }>(
    book,
    token,
    "search_transactions",
    { query: "Grocery run" },
  );
  expect(
    clearedLookup.transactions[0]?.splits.find((s) => s.accountGuid === checkingGuid)
      ?.reconcileState,
  ).toBe("c");

  // create_statement, then a genuine mismatch before the real balance catches up to it.
  const statement = await callTool<{ statement_id: string; ending_balance: string }>(
    book,
    token,
    "create_statement",
    {
      account_id: checkingGuid,
      period_start: "2026-01-01",
      period_end: "2026-01-31",
      beginning_balance: "0.00",
      ending_balance: "-70.00",
    },
  );

  const mismatch = await callTool<{
    reconciled: boolean;
    live_balance: string;
    statement_ending_balance: string;
    difference: string;
  }>(book, token, "complete_statement_reconciliation", {
    statement_id: statement.statement_id,
  });
  expect(mismatch.reconciled).toBe(false);
  expect(mismatch.live_balance).toBe("-50.00");
  expect(mismatch.statement_ending_balance).toBe("-70.00");
  expect(mismatch.difference).toBe("20.00");

  // import_transaction tags the posted transaction to this statement, and
  // brings the live balance to exactly what the statement claims.
  const imported = await callTool<{ transaction_id: string; statement_id: string }>(
    book,
    token,
    "import_transaction",
    {
      statement_id: statement.statement_id,
      date: "2026-01-10",
      description: "Pharmacy",
      splits: [
        { account_id: checkingGuid, amount: "-20.00" },
        { account_id: groceriesGuid, amount: "20.00" },
      ],
    },
  );
  expect(imported.statement_id).toBe(statement.statement_id);

  const balanceAfterImport = await callTool<{ balance: string }>(
    book,
    token,
    "get_account_balance",
    { account_id: checkingGuid },
  );
  expect(balanceAfterImport.balance).toBe("-70.00");

  const match = await callTool<{
    reconciled: boolean;
    transactions_reconciled: number;
    splits_reconciled: number;
  }>(book, token, "complete_statement_reconciliation", {
    statement_id: statement.statement_id,
  });
  // complete_statement_reconciliation goes through the same mcpWrite wrapper
  // as every other write tool, so a real (non-dry) call also carries
  // `dry_run: false` -- checked with toMatchObject rather than toEqual so
  // this assertion doesn't have to know every wrapper-added field.
  expect(match).toMatchObject({
    reconciled: true,
    statement_id: statement.statement_id,
    transactions_reconciled: 1,
    // Only the statement account's own split clears, never its counterpart.
    splits_reconciled: 1,
  });

  const importedTx = await callTool<{ transactions: TransactionView[] }>(
    book,
    token,
    "search_transactions",
    { query: "Pharmacy" },
  );
  const importedSplits = importedTx.transactions[0]?.splits ?? [];
  expect(importedSplits.map((s) => s.reconcileState).sort()).toEqual(["n", "y"]);
  expect(importedSplits.find((s) => s.reconcileState === "y")?.amount).toBe("-20.00");

  const statementAfter = await callTool<{ reconciled_at: string | null }>(
    book,
    token,
    "get_statement",
    { statement_id: statement.statement_id },
  );
  expect(statementAfter.reconciled_at).not.toBeNull();

  const listed = await callTool<{ statements: Array<{ statement_id: string }> }>(
    book,
    token,
    "list_statements",
    { account_id: checkingGuid },
  );
  expect(listed.statements.map((s) => s.statement_id)).toEqual([
    statement.statement_id,
  ]);
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("void_transaction, unvoid_transaction and reverse_transaction: dry-run, state changes and balances are verified via read tools", async ({}, testInfo) => {
  const book =
    `mcp-wr-lifecycle-${testInfo.project.name.replace("desktop-", "")}`.toLowerCase();
  const { accessToken: token } = await mintAccessToken(
    book,
    `owner-${book}@example.test`,
    clock,
    "personal",
  );
  const checkingGuid = await findGuid(book, token, "checking");
  const groceriesGuid = await findGuid(book, token, "groceries");

  const created = await callTool<{ transaction_id: string }>(
    book,
    token,
    "create_transaction",
    {
      date: "2026-02-01",
      description: "Lifecycle original",
      splits: [
        { account_id: checkingGuid, amount: "-25.00" },
        { account_id: groceriesGuid, amount: "25.00" },
      ],
    },
  );

  const reverseDry = await callTool<{
    dry_run: boolean;
    reverses_transaction_id: string;
  }>(book, token, "reverse_transaction", {
    transaction_id: created.transaction_id,
    dry_run: true,
  });
  expect(reverseDry).toMatchObject({
    dry_run: true,
    reverses_transaction_id: created.transaction_id,
  });
  expect(
    (
      await callTool<{ transactions: TransactionView[] }>(
        book,
        token,
        "search_transactions",
        { query: "Lifecycle original" },
      )
    ).transactions,
  ).toHaveLength(1);

  const reversed = await callTool<{
    transaction_id: string;
    reverses_transaction_id: string;
    date: string;
    description: string;
    dry_run: boolean;
  }>(book, token, "reverse_transaction", {
    transaction_id: created.transaction_id,
    date: "2026-02-05",
    description: "Lifecycle reversal",
  });
  expect(reversed).toMatchObject({
    dry_run: false,
    reverses_transaction_id: created.transaction_id,
    date: "2026-02-05",
    description: "Lifecycle reversal",
  });
  const reversalSearch = await callTool<{ transactions: TransactionView[] }>(
    book,
    token,
    "search_transactions",
    { query: "Lifecycle reversal" },
  );
  expect(reversalSearch.transactions).toHaveLength(1);
  expect(
    reversalSearch.transactions[0]?.splits.map((s) => [s.accountGuid, s.amount]),
  ).toEqual([
    [checkingGuid, "25.00"],
    [groceriesGuid, "-25.00"],
  ]);
  expect(
    (
      await callTool<{ balance: string }>(book, token, "get_account_balance", {
        account_id: checkingGuid,
      })
    ).balance,
  ).toBe("0.00");

  const voidDry = await callTool<{ dry_run: boolean; voided: boolean }>(
    book,
    token,
    "void_transaction",
    {
      transaction_id: created.transaction_id,
      reason: "Entered in error",
      dry_run: true,
    },
  );
  expect(voidDry).toMatchObject({ dry_run: true, voided: true });
  expect(
    (
      await callTool<{ transactions: TransactionView[] }>(
        book,
        token,
        "search_transactions",
        { query: "Lifecycle original" },
      )
    ).transactions[0]?.voided,
  ).toBe(false);

  const voided = await callTool<{ dry_run: boolean; voided: boolean }>(
    book,
    token,
    "void_transaction",
    {
      transaction_id: created.transaction_id,
      reason: "Entered in error",
    },
  );
  expect(voided).toMatchObject({ dry_run: false, voided: true });
  expect(
    (
      await callTool<{ transactions: TransactionView[] }>(
        book,
        token,
        "search_transactions",
        { query: "Lifecycle original" },
      )
    ).transactions[0]?.voided,
  ).toBe(true);
  expect(
    (
      await callTool<{ balance: string }>(book, token, "get_account_balance", {
        account_id: checkingGuid,
      })
    ).balance,
  ).toBe("25.00");

  const unvoidDry = await callTool<{ dry_run: boolean; voided: boolean }>(
    book,
    token,
    "unvoid_transaction",
    {
      transaction_id: created.transaction_id,
      dry_run: true,
    },
  );
  expect(unvoidDry).toMatchObject({ dry_run: true, voided: false });
  expect(
    (
      await callTool<{ transactions: TransactionView[] }>(
        book,
        token,
        "search_transactions",
        { query: "Lifecycle original" },
      )
    ).transactions[0]?.voided,
  ).toBe(true);

  const unvoided = await callTool<{ dry_run: boolean; voided: boolean }>(
    book,
    token,
    "unvoid_transaction",
    { transaction_id: created.transaction_id },
  );
  expect(unvoided).toMatchObject({ dry_run: false, voided: false });
  expect(
    (
      await callTool<{ transactions: TransactionView[] }>(
        book,
        token,
        "search_transactions",
        { query: "Lifecycle original" },
      )
    ).transactions[0]?.voided,
  ).toBe(false);
  expect(
    (
      await callTool<{ balance: string }>(book, token, "get_account_balance", {
        account_id: checkingGuid,
      })
    ).balance,
  ).toBe("0.00");
});

/**
 * Budgets, prices/currency conversion, and the scheduled-transaction
 * lifecycle (create -> due-check -> approve/skip, including a real
 * auto-create and a real dry run that must not persist anything).
 */
// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("create_budget/set_budget_amount, create_price/convert_money, and the scheduled-transaction lifecycle", async ({}, testInfo) => {
  const book =
    `mcp-wr-b-${testInfo.project.name.replace("desktop-", "")}`.toLowerCase();
  const { accessToken: token } = await mintAccessToken(
    book,
    `owner-${book}@example.test`,
    clock,
    "personal",
  );
  const checkingGuid = await findGuid(book, token, "checking");
  const groceriesGuid = await findGuid(book, token, "groceries");
  const rentGuid = await findGuid(book, token, "rent");
  const utilitiesGuid = await findGuid(book, token, "utilities");
  const interestGuid = await findGuid(book, token, "interest");

  // MARK: budgets
  const budget = await callTool<{ budget_id: string }>(book, token, "create_budget", {
    name: "2026 Household",
    start: "2026-01-01",
    period_type: "month",
    period_count: 12,
  });

  const setAmount = await callTool<{ amount: string | null }>(
    book,
    token,
    "set_budget_amount",
    {
      budget_id: budget.budget_id,
      account_id: groceriesGuid,
      period_index: 0,
      amount: "200.00",
    },
  );
  expect(setAmount.amount).toBe("200.00");

  await callTool(book, token, "create_transaction", {
    date: "2026-01-10",
    description: "January groceries",
    splits: [
      { account_id: checkingGuid, amount: "-75.00" },
      { account_id: groceriesGuid, amount: "75.00" },
    ],
  });

  const budgetView = await callTool<{
    periods: Array<{ period_index: number; start: string }>;
    accounts: Array<{
      account_id: string;
      amounts: Array<{ period_index: number; budgeted: string | null; actual: string }>;
    }>;
  }>(book, token, "get_budget", {
    budget_id: budget.budget_id,
    account_id: groceriesGuid,
  });
  expect(budgetView.periods).toHaveLength(12);
  expect(budgetView.periods[0]?.start).toBe("2026-01-01");
  const groceriesPeriod0 = budgetView.accounts[0]?.amounts.find(
    (a) => a.period_index === 0,
  );
  expect(groceriesPeriod0).toEqual({
    period_index: 0,
    budgeted: "200.00",
    actual: "75.00",
    note: null,
  });

  const cleared = await callTool<{ amount: string | null }>(
    book,
    token,
    "set_budget_amount",
    {
      budget_id: budget.budget_id,
      account_id: groceriesGuid,
      period_index: 0,
      amount: null,
    },
  );
  expect(cleared.amount).toBeNull();
  const budgetAfterClear = await callTool<{
    accounts: Array<{
      amounts: Array<{ period_index: number; budgeted: string | null }>;
    }>;
  }>(book, token, "get_budget", {
    budget_id: budget.budget_id,
    account_id: groceriesGuid,
  });
  expect(
    budgetAfterClear.accounts[0]?.amounts.find((a) => a.period_index === 0)?.budgeted,
  ).toBeNull();

  // MARK: prices / conversion
  const price = await callTool<{ price_id: string }>(book, token, "create_price", {
    commodity_space: "CURRENCY",
    commodity_id: "EUR",
    currency_space: "CURRENCY",
    currency_id: "USD",
    time: "2026-01-01",
    value: "1.08",
  });
  const prices = await callTool<{
    prices: Array<{
      price_id: string;
      commodity: string;
      currency: string;
      value: string;
    }>;
  }>(book, token, "list_prices");
  const createdPrice = prices.prices.find((p) => p.price_id === price.price_id);
  expect(createdPrice).toMatchObject({
    commodity: "CURRENCY:EUR",
    currency: "CURRENCY:USD",
    value: "1.08",
  });

  const converted = await callTool<{ amount: string; commodity: string }>(
    book,
    token,
    "convert_money",
    {
      amount: "50.00",
      from_space: "CURRENCY",
      from_id: "EUR",
      to_space: "CURRENCY",
      to_id: "USD",
      as_of: "2026-01-01",
    },
  );
  expect(converted).toEqual({ amount: "54.00", commodity: "CURRENCY:USD" });

  const noPriceError = await callToolExpectError(book, token, "convert_money", {
    amount: "50.00",
    from_space: "CURRENCY",
    from_id: "GBP",
    to_space: "CURRENCY",
    to_id: "USD",
    as_of: "2026-01-01",
  });
  expect(noPriceError).toContain("no price found");

  // MARK: scheduled transactions
  const now = new Date();
  const today = isoDate(now);
  const yesterday = isoDate(new Date(now.getTime() - 24 * 60 * 60 * 1000));

  const rentSx = await callTool<{ scheduled_transaction_id: string }>(
    book,
    token,
    "create_scheduled_transaction",
    {
      name: "Rent",
      description: "Monthly rent",
      start: yesterday,
      period_type: "once",
      splits: [
        { account_id: checkingGuid, amount: "-1000.00" },
        { account_id: rentGuid, amount: "1000.00" },
      ],
    },
  );
  const subscriptionSx = await callTool<{ scheduled_transaction_id: string }>(
    book,
    token,
    "create_scheduled_transaction",
    {
      name: "Subscription",
      description: "Streaming subscription",
      start: yesterday,
      period_type: "once",
      splits: [
        { account_id: checkingGuid, amount: "-15.00" },
        { account_id: utilitiesGuid, amount: "15.00" },
      ],
    },
  );
  const autoSx = await callTool<{ scheduled_transaction_id: string }>(
    book,
    token,
    "create_scheduled_transaction",
    {
      name: "Interest",
      description: "Monthly interest credit",
      start: yesterday,
      period_type: "once",
      auto_create: true,
      splits: [
        { account_id: checkingGuid, amount: "5.00" },
        { account_id: interestGuid, amount: "-5.00" },
      ],
    },
  );
  expect(autoSx.scheduled_transaction_id).toBeTruthy();

  interface DueCheckResult {
    auto_posted: number;
    needs_review: Array<{ scheduledTransactionGuid: string; date: string }>;
    dry_run: boolean;
  }

  // A dry run must report the auto-create candidate without posting it.
  const dryDueCheck = await callTool<DueCheckResult>(
    book,
    token,
    "check_due_scheduled_transactions",
    { as_of: today, dry_run: true },
  );
  expect(dryDueCheck.auto_posted).toBe(1);
  expect(dryDueCheck.dry_run).toBe(true);
  const reviewGuidsDry = dryDueCheck.needs_review.map(
    (r) => r.scheduledTransactionGuid,
  );
  expect(reviewGuidsDry).toContain(rentSx.scheduled_transaction_id);
  expect(reviewGuidsDry).toContain(subscriptionSx.scheduled_transaction_id);
  const interestNotYetPosted = await callTool<{ transactions: unknown[] }>(
    book,
    token,
    "search_transactions",
    { query: "Interest" },
  );
  expect(interestNotYetPosted.transactions).toEqual([]);

  // The real run: the auto-create one posts for real; the other two still need review.
  const dueCheck = await callTool<DueCheckResult>(
    book,
    token,
    "check_due_scheduled_transactions",
    { as_of: today },
  );
  expect(dueCheck.auto_posted).toBe(1);
  expect(dueCheck.dry_run).toBe(false);

  const interestPosted = await callTool<{ transactions: TransactionView[] }>(
    book,
    token,
    "search_transactions",
    { query: "Interest" },
  );
  expect(interestPosted.transactions).toHaveLength(1);

  const rentDue = dueCheck.needs_review.find(
    (r) => r.scheduledTransactionGuid === rentSx.scheduled_transaction_id,
  );
  const subscriptionDue = dueCheck.needs_review.find(
    (r) => r.scheduledTransactionGuid === subscriptionSx.scheduled_transaction_id,
  );
  if (!rentDue || !subscriptionDue)
    throw new Error("expected rent/subscription still due");

  const approved = await callTool<{ transaction_id: string }>(
    book,
    token,
    "approve_scheduled_instance",
    { scheduled_transaction_id: rentSx.scheduled_transaction_id, date: rentDue.date },
  );
  const rentPosted = await callTool<{ transactions: TransactionView[] }>(
    book,
    token,
    "search_transactions",
    { query: "Rent" },
  );
  expect(rentPosted.transactions.some((t) => t.guid === approved.transaction_id)).toBe(
    true,
  );

  const skipped = await callTool<{ scheduled_transaction_id: string; date: string }>(
    book,
    token,
    "skip_scheduled_instance",
    {
      scheduled_transaction_id: subscriptionSx.scheduled_transaction_id,
      date: subscriptionDue.date,
    },
  );
  expect(skipped.scheduled_transaction_id).toBe(
    subscriptionSx.scheduled_transaction_id,
  );
  const subscriptionNeverPosted = await callTool<{ transactions: unknown[] }>(
    book,
    token,
    "search_transactions",
    { query: "Subscription" },
  );
  expect(subscriptionNeverPosted.transactions).toEqual([]);

  // Everything due has now been resolved (approved, skipped, or auto-posted).
  const finalCheck = await callTool<DueCheckResult>(
    book,
    token,
    "check_due_scheduled_transactions",
    { as_of: today },
  );
  expect(finalCheck.auto_posted).toBe(0);
  expect(finalCheck.needs_review).toEqual([]);

  // MARK: update/enable/disable/delete a schedule (all verified via list)
  const maintenanceSx = await callTool<{ scheduled_transaction_id: string }>(
    book,
    token,
    "create_scheduled_transaction",
    {
      name: "Maintenance",
      description: "Future maintenance",
      start: "2030-01-01",
      period_type: "month",
      splits: [
        { account_id: checkingGuid, amount: "-10.00" },
        { account_id: utilitiesGuid, amount: "10.00" },
      ],
    },
  );
  interface ListedSchedule {
    readonly scheduled_transaction_id: string;
    readonly name: string;
    readonly enabled: boolean;
  }
  const schedules = async (): Promise<ListedSchedule[]> =>
    (
      await callTool<{ scheduled_transactions: ListedSchedule[] }>(
        book,
        token,
        "list_scheduled_transactions",
      )
    ).scheduled_transactions;
  const findSchedule = async (): Promise<ListedSchedule> => {
    const found = (await schedules()).find(
      (sx) => sx.scheduled_transaction_id === maintenanceSx.scheduled_transaction_id,
    );
    if (!found) throw new Error("maintenance schedule missing");
    return found;
  };

  const updateDry = await callTool<{
    dry_run: boolean;
    name: string;
    advance_create_days: number;
  }>(book, token, "update_scheduled_transaction", {
    scheduled_transaction_id: maintenanceSx.scheduled_transaction_id,
    name: "Ghost Maintenance",
    advance_create_days: 2,
    dry_run: true,
  });
  expect(updateDry).toMatchObject({
    dry_run: true,
    name: "Ghost Maintenance",
    advance_create_days: 2,
  });
  expect((await findSchedule()).name).toBe("Maintenance");

  const updatedSchedule = await callTool<{
    dry_run: boolean;
    name: string;
    auto_create: boolean;
    advance_create_days: number;
    advance_remind_days: number;
    currency: string;
    start: string;
    recurrence: {
      periodType: string;
      multiplier: number;
      start: string;
      weekendAdjust: string;
    };
    end: { date?: string } | null;
  }>(book, token, "update_scheduled_transaction", {
    scheduled_transaction_id: maintenanceSx.scheduled_transaction_id,
    name: "Maintenance updated",
    description: "Future maintenance updated",
    currency: "EUR",
    start: "2030-02-01",
    period_type: "week",
    multiplier: 2,
    weekend_adjust: "forward",
    end_date: "2030-12-31",
    auto_create: true,
    advance_create_days: 3,
    advance_remind_days: 1,
    splits: [
      { account_id: checkingGuid, amount: "-12.00" },
      { account_id: utilitiesGuid, amount: "12.00" },
    ],
  });
  expect(updatedSchedule).toMatchObject({
    dry_run: false,
    name: "Maintenance updated",
    description: "Future maintenance updated",
    currency: "EUR",
    start: "2030-02-01",
    recurrence: {
      periodType: "week",
      multiplier: 2,
      start: "2030-02-01",
      weekendAdjust: "forward",
    },
    end: { date: "2030-12-31" },
    auto_create: true,
    advance_create_days: 3,
    advance_remind_days: 1,
    template_splits: [
      { account_id: checkingGuid, amount: "-12.00" },
      { account_id: utilitiesGuid, amount: "12.00" },
    ],
  });
  expect((await findSchedule()).name).toBe("Maintenance updated");

  const disableDry = await callTool<{ dry_run: boolean; enabled: boolean }>(
    book,
    token,
    "disable_scheduled_transaction",
    {
      scheduled_transaction_id: maintenanceSx.scheduled_transaction_id,
      dry_run: true,
    },
  );
  expect(disableDry).toMatchObject({ dry_run: true, enabled: false });
  expect((await findSchedule()).enabled).toBe(true);
  const disabledSchedule = await callTool<{ dry_run: boolean; enabled: boolean }>(
    book,
    token,
    "disable_scheduled_transaction",
    { scheduled_transaction_id: maintenanceSx.scheduled_transaction_id },
  );
  expect(disabledSchedule).toMatchObject({ dry_run: false, enabled: false });
  expect((await findSchedule()).enabled).toBe(false);

  const enableDry = await callTool<{ dry_run: boolean; enabled: boolean }>(
    book,
    token,
    "enable_scheduled_transaction",
    {
      scheduled_transaction_id: maintenanceSx.scheduled_transaction_id,
      dry_run: true,
    },
  );
  expect(enableDry).toMatchObject({ dry_run: true, enabled: true });
  expect((await findSchedule()).enabled).toBe(false);
  const enabledSchedule = await callTool<{ dry_run: boolean; enabled: boolean }>(
    book,
    token,
    "enable_scheduled_transaction",
    { scheduled_transaction_id: maintenanceSx.scheduled_transaction_id },
  );
  expect(enabledSchedule).toMatchObject({ dry_run: false, enabled: true });
  expect((await findSchedule()).enabled).toBe(true);

  const deleteDry = await callTool<{ dry_run: boolean; deleted: boolean }>(
    book,
    token,
    "delete_scheduled_transaction",
    {
      scheduled_transaction_id: maintenanceSx.scheduled_transaction_id,
      dry_run: true,
    },
  );
  expect(deleteDry).toMatchObject({ dry_run: true, deleted: true });
  expect(
    (await schedules()).some(
      (sx) => sx.scheduled_transaction_id === maintenanceSx.scheduled_transaction_id,
    ),
  ).toBe(true);
  const deletedSchedule = await callTool<{ dry_run: boolean; deleted: boolean }>(
    book,
    token,
    "delete_scheduled_transaction",
    { scheduled_transaction_id: maintenanceSx.scheduled_transaction_id },
  );
  expect(deletedSchedule).toMatchObject({ dry_run: false, deleted: true });
  expect(
    (await schedules()).some(
      (sx) => sx.scheduled_transaction_id === maintenanceSx.scheduled_transaction_id,
    ),
  ).toBe(false);
});

interface BookView {
  readonly book_id: string;
  readonly name: string;
  readonly template_id: string;
  readonly template: string;
  readonly currency: string;
  readonly created_at: string;
  readonly active: boolean;
}

/**
 * list_books, create_book, switch_book (PR #131's MCP book management):
 * every call is real, over the network, against the live `/mcp` endpoint --
 * never the runtime-only `BookStub` the `mcp-books.runtime.test.ts` suite
 * drives in-process. A fresh access token starts on the tenant's one
 * default book; create_book adds a second one but does not switch to it
 * (checked both via its own dry-run echo and, independently, by re-reading
 * list_accounts/list_books -- never trusting only the write call's own
 * response); switch_book then changes which book *every other tool call on
 * this same token* operates on, confirmed through a different read tool
 * (list_accounts sees the new book's own chart of accounts), and rejects an
 * unknown book_id without changing anything.
 */
// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test("list_books, create_book, switch_book: create_book adds a book without switching, and switch_book changes which book other tool calls operate on", async ({}, testInfo) => {
  const book =
    `mcp-wr-books-${testInfo.project.name.replace("desktop-", "")}`.toLowerCase();
  const { accessToken: token } = await mintAccessToken(
    book,
    `owner-${book}@example.test`,
    clock,
    "personal",
  );

  const initial = await callTool<{ books: BookView[] }>(book, token, "list_books");
  expect(initial.books).toHaveLength(1);
  expect(initial.books[0]).toMatchObject({ name: "My book", active: true });

  const accountsBefore = await callTool<{ accounts: AccountView[] }>(
    book,
    token,
    "list_accounts",
  );
  expect(accountsBefore.accounts.map((a) => a.path)).toContain("Assets:Bank:Checking");

  // A dry run validates and previews without creating anything.
  const dryRun = await callTool<{ name: string; dry_run: boolean; book_id?: string }>(
    book,
    token,
    "create_book",
    { name: "Should not exist", dry_run: true },
  );
  expect(dryRun).toMatchObject({ name: "Should not exist", dry_run: true });
  expect(dryRun.book_id).toBeUndefined();
  expect(
    (await callTool<{ books: BookView[] }>(book, token, "list_books")).books,
  ).toHaveLength(1);

  // The real create -- re-verified through list_books, a different tool
  // than the one that made it.
  const created = await callTool<{
    book_id: string;
    name: string;
    template_id: string;
    template: string;
    currency: string;
    dry_run: boolean;
  }>(book, token, "create_book", {
    name: "Acme Ltd",
    template: "small-business",
    currency: "EUR",
  });
  expect(created).toMatchObject({
    name: "Acme Ltd",
    template_id: "small-business",
    template: "Small business",
    currency: "EUR",
    dry_run: false,
  });
  expect(created.book_id).toMatch(/^[0-9a-f]{32}$/);

  const afterCreate = await callTool<{ books: BookView[] }>(book, token, "list_books");
  expect(afterCreate.books).toHaveLength(2);
  expect(afterCreate.books.find((b) => b.active)?.name).toBe("My book");
  // create_book never switches: every tool call still sees the original book.
  const accountsAfterCreate = await callTool<{ accounts: AccountView[] }>(
    book,
    token,
    "list_accounts",
  );
  expect(accountsAfterCreate.accounts.map((a) => a.path)).toContain(
    "Assets:Bank:Checking",
  );

  // switch_book changes which book every subsequent tool call on *this*
  // token operates on.
  const switched = await callTool<{ book_id: string; name: string }>(
    book,
    token,
    "switch_book",
    { book_id: created.book_id },
  );
  expect(switched).toMatchObject({ book_id: created.book_id, name: "Acme Ltd" });

  const accountsAfterSwitch = await callTool<{ accounts: AccountView[] }>(
    book,
    token,
    "list_accounts",
  );
  const pathsAfterSwitch = accountsAfterSwitch.accounts.map((a) => a.path);
  expect(pathsAfterSwitch).toContain("Assets:Business Checking");
  expect(pathsAfterSwitch).not.toContain("Assets:Bank:Checking");

  const listAfterSwitch = await callTool<{ books: BookView[] }>(
    book,
    token,
    "list_books",
  );
  expect(listAfterSwitch.books.find((b) => b.active)?.name).toBe("Acme Ltd");

  // An unknown book_id is rejected and changes nothing.
  const badSwitch = await callToolExpectError(book, token, "switch_book", {
    book_id: "not-a-real-book",
  });
  expect(badSwitch).toContain("unknown book_id");
  const stillOnAcme = await callTool<{ accounts: AccountView[] }>(
    book,
    token,
    "list_accounts",
  );
  expect(stillOnAcme.accounts.map((a) => a.path)).not.toContain("Assets:Bank:Checking");
});
