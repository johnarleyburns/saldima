// SPDX-License-Identifier: AGPL-3.0-only

import {
  equalsMoney,
  GncXmlDocument,
  money,
  newGuid,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  toolAddBillLine,
  toolAddInvoiceLine,
  toolApproveScheduledInstance,
  toolCloseBook,
  toolCompleteStatementReconciliation,
  toolConvertMoney,
  toolCreateAccount,
  toolCreateBill,
  toolCreateBillTerm,
  toolCreateBudget,
  toolCreateCustomer,
  toolCreateEmployee,
  toolCreateInvoice,
  toolCreateJob,
  toolCreatePrice,
  toolCreateScheduledTransaction,
  toolCreateStatement,
  toolCreateTaxTable,
  toolCreateTransaction,
  toolCreateVendor,
  toolDeleteAccount,
  toolDeleteBill,
  toolDeleteBillLine,
  toolDeleteBudget,
  toolDeleteCustomer,
  toolDeleteInvoice,
  toolDeleteInvoiceLine,
  toolDeletePrice,
  toolDeleteScheduledTransaction,
  toolDeleteSecurity,
  toolDeleteStatement,
  toolDeleteTaxTable,
  toolDeleteVendor,
  toolDisableScheduledTransaction,
  toolEnableScheduledTransaction,
  toolImportTransaction,
  toolPostBill,
  toolPostInvoice,
  toolReconcileSplit,
  toolRecordInterestPayment,
  toolReverseTransaction,
  toolSetBudgetAmount,
  toolSetBudgetNote,
  toolSkipScheduledInstance,
  toolUnvoidTransaction,
  toolUpdateAccount,
  toolUpdateBillTerm,
  toolUpdateBudget,
  toolUpdateCustomer,
  toolUpdateEmployee,
  toolUpdateJob,
  toolUpdateLot,
  toolUpdatePrice,
  toolUpdateScheduledTransaction,
  toolUpdateSecurity,
  toolUpdateStatement,
  toolUpdateTransaction,
  toolUpdateVendor,
  toolVoidTransaction,
} from "./mcp-write-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };
const ACCOUNT_TYPES = [
  "ASSET",
  "BANK",
  "CASH",
  "RECEIVABLE",
  "LIABILITY",
  "CREDIT",
  "PAYABLE",
  "EQUITY",
  "INCOME",
  "EXPENSE",
];

interface Fixture {
  readonly document: GncXmlDocument;
  readonly bankGuid: string;
  readonly receivableGuid: string;
  readonly payableGuid: string;
  readonly salesGuid: string;
  readonly rentGuid: string;
}

function buildFixture(): Fixture {
  const document = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "a".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = document.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("bootstrap document has no root account");
  const bank = document.createAccount(
    { name: "Checking", type: "BANK", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  const receivable = document.createAccount(
    {
      name: "Accounts Receivable",
      type: "RECEIVABLE",
      parentGuid: root.guid,
      commodity: USD,
    },
    newGuid(),
  );
  const payable = document.createAccount(
    {
      name: "Accounts Payable",
      type: "PAYABLE",
      parentGuid: root.guid,
      commodity: USD,
    },
    newGuid(),
  );
  const sales = document.createAccount(
    { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  const rent = document.createAccount(
    { name: "Rent", type: "EXPENSE", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  document.postTransaction(
    {
      currency: USD,
      datePosted: "2026-01-05 00:00:00 +0000",
      dateEntered: "2026-01-05 00:00:00 +0000",
      description: "Invoice payment",
      splits: [
        { accountGuid: bank.guid, value: money(10_000n, 100n) },
        { accountGuid: sales.guid, value: money(-10_000n, 100n) },
      ],
    },
    { transaction: newGuid(), splits: [newGuid(), newGuid()] },
  );
  document.postTransaction(
    {
      currency: USD,
      datePosted: "2026-02-10 00:00:00 +0000",
      dateEntered: "2026-02-10 00:00:00 +0000",
      description: "February rent",
      splits: [
        { accountGuid: rent.guid, value: money(2_000n, 100n) },
        { accountGuid: bank.guid, value: money(-2_000n, 100n) },
      ],
    },
    { transaction: newGuid(), splits: [newGuid(), newGuid()] },
  );
  return {
    document,
    bankGuid: bank.guid,
    receivableGuid: receivable.guid,
    payableGuid: payable.guid,
    salesGuid: sales.guid,
    rentGuid: rent.guid,
  };
}

function visibleRows(document: GncXmlDocument) {
  return document
    .accounts()
    .filter((account) => account.type !== "ROOT")
    .map((account) => ({ guid: account.guid, account_type: account.type }));
}

/** The same disposable-clone trick `book.ts`'s `mcpWrite` uses for `dry_run`. */
function cloneOf(document: GncXmlDocument): GncXmlDocument {
  return GncXmlDocument.parse(document.serialize());
}

describe("toolCreateAccount", () => {
  it("derives a stock account's commodity-scu from the security's fraction", () => {
    const { document } = buildFixture();
    document.ensureCommodity({ space: "NASDAQ", id: "FRAC" }, 10_000);
    const created = toolCreateAccount(
      document,
      visibleRows(document),
      [...ACCOUNT_TYPES, "STOCK"],
      "USD",
      {
        name: "Fractional Brokerage",
        type: "STOCK",
        commodity_space: "NASDAQ",
        commodity_id: "FRAC",
      },
    );
    expect(document.account(created.account_id)?.commodityScu).toBe(10_000);
    const reparsed = GncXmlDocument.parse(document.serialize());
    expect(reparsed.account(created.account_id)?.commodityScu).toBe(10_000);
  });

  it("creates a top-level account and returns its id and path", () => {
    const { document } = buildFixture();
    const result = toolCreateAccount(
      document,
      visibleRows(document),
      ACCOUNT_TYPES,
      "USD",
      {
        name: "Utilities",
        type: "EXPENSE",
      },
    );
    expect(result.path).toBe("Utilities");
    expect(document.account(result.account_id)?.name).toBe("Utilities");
  });

  it("creates a nested account under a known parent", () => {
    const { document, bankGuid } = buildFixture();
    const result = toolCreateAccount(
      document,
      visibleRows(document),
      ACCOUNT_TYPES,
      "USD",
      {
        name: "Payroll",
        type: "BANK",
        parent_id: bankGuid,
      },
    );
    expect(result.path).toBe("Checking:Payroll");
  });

  it("is safe to run on a disposable clone (dry_run) -- the original is untouched", () => {
    const { document } = buildFixture();
    const before = document.accounts().length;
    toolCreateAccount(cloneOf(document), visibleRows(document), ACCOUNT_TYPES, "USD", {
      name: "Utilities",
      type: "EXPENSE",
    });
    expect(document.accounts()).toHaveLength(before);
  });

  it("rejects an invalid account type", () => {
    const { document } = buildFixture();
    expect(() =>
      toolCreateAccount(document, visibleRows(document), ACCOUNT_TYPES, "USD", {
        name: "Utilities",
        type: "NOT_A_TYPE",
      }),
    ).toThrow(/valid account type/);
  });

  it("rejects an unknown parent_id", () => {
    const { document } = buildFixture();
    expect(() =>
      toolCreateAccount(document, visibleRows(document), ACCOUNT_TYPES, "USD", {
        name: "Utilities",
        type: "EXPENSE",
        parent_id: "f".repeat(32),
      }),
    ).toThrow(/parent no longer exists/);
  });

  it("rejects a second top-level account with the exact same name (same full path) -- 'Checking' already exists at the top level from buildFixture", () => {
    const { document } = buildFixture();
    const before = document.accounts().length;
    expect(() =>
      toolCreateAccount(document, visibleRows(document), ACCOUNT_TYPES, "USD", {
        name: "Checking",
        type: "BANK",
      }),
    ).toThrow(/already exists/);
    expect(document.accounts()).toHaveLength(before);
  });

  it("allows a second 'Checking' account under a different parent -- two different accounts legitimately sharing a leaf name is not the same bug as a duplicate full path", () => {
    const { document, bankGuid } = buildFixture();
    const result = toolCreateAccount(
      document,
      visibleRows(document),
      ACCOUNT_TYPES,
      "USD",
      {
        name: "Checking",
        type: "BANK",
        parent_id: bankGuid,
      },
    );
    expect(result.path).toBe("Checking:Checking");
  });
});

describe("toolCreateTransaction", () => {
  it("posts a balanced transaction", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const before = document.transactions().length;
    const result = toolCreateTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        date: "2026-03-01",
        description: "Water bill",
        splits: [
          { account_id: rentGuid, amount: "40.00" },
          { account_id: bankGuid, amount: "-40.00" },
        ],
      },
      false,
    );
    expect("transaction_id" in result).toBe(true);
    expect(document.transactions()).toHaveLength(before + 1);
  });

  // Regression test for a real cross-program bug found by actually opening
  // a Saldima-exported .gnucash file in real desktop GnuCash 5.5 (via
  // Xephyr) on a UTC-5 machine: a transaction entered here for 2026-01-05
  // displayed as 01/04/2026 in GnuCash's own register and every
  // date-filtered report, because `datePosted`/`dateEntered` were built as
  // literal midnight UTC (`00:00:00 +0000`), which real GnuCash (like any
  // reader converting a UTC instant to local time to recover a calendar
  // date) rolls back to the previous day in any negative-UTC-offset
  // timezone. Real GnuCash's own file writer avoids exactly this by
  // anchoring at 10:59:00 UTC instead (confirmed against the committed
  // `fixtures/books/oracle-mini.gnucash`, built by real GnuCash 5.14).
  it("posts a transaction with a date-posted that survives being opened in a negative-UTC-offset timezone, not literal midnight", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const result = toolCreateTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        date: "2026-01-05",
        description: "Water bill",
        splits: [
          { account_id: rentGuid, amount: "40.00" },
          { account_id: bankGuid, amount: "-40.00" },
        ],
      },
      false,
    );
    if (!("transaction_id" in result)) throw new Error("expected a posted transaction");
    const tx = document.transactions().find((t) => t.guid === result.transaction_id);
    expect(tx?.datePosted).toBe("2026-01-05 10:59:00 +0000");
    expect(tx?.dateEntered).toBe("2026-01-05 10:59:00 +0000");
  });

  it("dry_run returns a preview and never mutates the document", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const before = document.transactions().length;
    const result = toolCreateTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        date: "2026-03-01",
        description: "Water bill",
        splits: [
          { account_id: rentGuid, amount: "40.00" },
          { account_id: bankGuid, amount: "-40.00" },
        ],
      },
      true,
    );
    expect(result).toEqual({
      preview: {
        currency: "USD",
        balanced: true,
        splits: [
          { accountPath: "Rent", amount: "40.00" },
          { accountPath: "Checking", amount: "-40.00" },
        ],
      },
    });
    expect(document.transactions()).toHaveLength(before);
  });

  it("stores a GnuCash Associate File/Location doc_link on create and clears/sets it on update", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const created = toolCreateTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        date: "2026-03-01",
        description: "Water bill",
        doc_link: "https://example.test/water-bill.pdf",
        splits: [
          { account_id: rentGuid, amount: "40.00" },
          { account_id: bankGuid, amount: "-40.00" },
        ],
      },
      false,
    );
    if (!("transaction_id" in created))
      throw new Error("expected a posted transaction");
    expect(document.transaction(created.transaction_id)?.docLink).toBe(
      "https://example.test/water-bill.pdf",
    );

    toolUpdateTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        transaction_id: created.transaction_id,
        doc_link: "receipts/new-receipt.jpg",
      },
      false,
    );
    expect(document.transaction(created.transaction_id)?.docLink).toBe(
      "receipts/new-receipt.jpg",
    );

    toolUpdateTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        transaction_id: created.transaction_id,
        doc_link: null,
      },
      false,
    );
    expect(document.transaction(created.transaction_id)?.docLink).toBeNull();

    expect(() =>
      toolCreateTransaction(
        document,
        visibleRows(document),
        "USD",
        {
          date: "2026-03-01",
          description: "Bad link",
          doc_link: "https://example.test/" + "x".repeat(3000),
          splits: [
            { account_id: rentGuid, amount: "40.00" },
            { account_id: bankGuid, amount: "-40.00" },
          ],
        },
        false,
      ),
    ).toThrow(/doc_link/i);
  });

  it("rejects unbalanced splits", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    expect(() =>
      toolCreateTransaction(
        document,
        visibleRows(document),
        "USD",
        {
          date: "2026-03-01",
          description: "Water bill",
          splits: [
            { account_id: rentGuid, amount: "40.00" },
            { account_id: bankGuid, amount: "-30.00" },
          ],
        },
        false,
      ),
    ).toThrow(/sum to zero/);
  });

  it("rejects an unknown account", () => {
    const { document, bankGuid } = buildFixture();
    expect(() =>
      toolCreateTransaction(
        document,
        visibleRows(document),
        "USD",
        {
          date: "2026-03-01",
          description: "Water bill",
          splits: [
            { account_id: "f".repeat(32), amount: "40.00" },
            { account_id: bankGuid, amount: "-40.00" },
          ],
        },
        false,
      ),
    ).toThrow(/unknown account_id/);
  });
});

describe("toolImportTransaction", () => {
  function createStatement(document: GncXmlDocument, accountGuid: string): string {
    return toolCreateStatement(document, "2026-03-01T00:00:00.000Z", {
      account_id: accountGuid,
      period_start: "2026-03-01",
      period_end: "2026-03-31",
      beginning_balance: "80.00",
      ending_balance: "40.00",
    }).statement_id;
  }

  it("posts a transaction and tags it with the statement", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const statementId = createStatement(document, bankGuid);
    const result = toolImportTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        statement_id: statementId,
        date: "2026-03-05",
        description: "Water bill",
        splits: [
          { account_id: rentGuid, amount: "40.00" },
          { account_id: bankGuid, amount: "-40.00" },
        ],
      },
      false,
    );
    expect(result).toMatchObject({ statement_id: statementId });
    expect("transaction_id" in result).toBe(true);
    const transactionId = (result as { transaction_id: string }).transaction_id;
    expect(document.transaction(transactionId)?.statementGuid).toBe(statementId);
  });

  it("dry_run never posts or tags anything", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const statementId = createStatement(document, bankGuid);
    const before = document.transactions().length;
    const result = toolImportTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        statement_id: statementId,
        date: "2026-03-05",
        description: "Water bill",
        splits: [
          { account_id: rentGuid, amount: "40.00" },
          { account_id: bankGuid, amount: "-40.00" },
        ],
      },
      true,
    );
    expect("preview" in result).toBe(true);
    expect(document.transactions()).toHaveLength(before);
  });

  it("rejects an unknown statement_id", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    expect(() =>
      toolImportTransaction(
        document,
        visibleRows(document),
        "USD",
        {
          statement_id: "f".repeat(32),
          date: "2026-03-05",
          description: "Water bill",
          splits: [
            { account_id: rentGuid, amount: "40.00" },
            { account_id: bankGuid, amount: "-40.00" },
          ],
        },
        false,
      ),
    ).toThrow(/unknown statement_id/);
  });
});

describe("toolReconcileSplit", () => {
  it("sets a split's reconcile state", () => {
    const { document, bankGuid } = buildFixture();
    const [transaction] = document.transactions();
    if (!transaction) throw new Error("fixture has no transactions");
    const result = toolReconcileSplit(document, {
      transaction_id: transaction.guid,
      account_id: bankGuid,
      state: "c",
    });
    expect(result).toEqual({
      transaction_id: transaction.guid,
      account_id: bankGuid,
      state: "c",
    });
    const split = document
      .transaction(transaction.guid)
      ?.splits.find((candidate) => candidate.accountGuid === bankGuid);
    expect(split?.reconcileState).toBe("c");
  });

  it("rejects an unknown transaction_id", () => {
    const { document, bankGuid } = buildFixture();
    expect(() =>
      toolReconcileSplit(document, {
        transaction_id: "f".repeat(32),
        account_id: bankGuid,
        state: "c",
      }),
    ).toThrow(/unknown transaction_id/);
  });

  it("rejects an account the transaction has no split on", () => {
    const { document } = buildFixture();
    const [transaction] = document.transactions();
    if (!transaction) throw new Error("fixture has no transactions");
    expect(() =>
      toolReconcileSplit(document, {
        transaction_id: transaction.guid,
        account_id: "f".repeat(32),
        state: "c",
      }),
    ).toThrow(/has no split on account/);
  });

  it('still enforces the engine\'s own reconcile-date requirement for state "y"', () => {
    const { document, bankGuid } = buildFixture();
    const [transaction] = document.transactions();
    if (!transaction) throw new Error("fixture has no transactions");
    expect(() =>
      toolReconcileSplit(document, {
        transaction_id: transaction.guid,
        account_id: bankGuid,
        state: "y",
      }),
    ).toThrow(/reconcile date is required/);
  });
});

describe("toolCreateStatement", () => {
  it("creates a statement with formatted balances", () => {
    const { document, bankGuid } = buildFixture();
    const result = toolCreateStatement(document, "2026-02-01T00:00:00.000Z", {
      account_id: bankGuid,
      period_start: "2026-01-01",
      period_end: "2026-01-31",
      beginning_balance: "0.00",
      ending_balance: "100.00",
    });
    expect(result).toMatchObject({
      account_id: bankGuid,
      beginning_balance: "0.00",
      ending_balance: "100.00",
      source: "mcp",
    });
  });

  it("rejects an unknown account_id", () => {
    const { document } = buildFixture();
    expect(() =>
      toolCreateStatement(document, "2026-02-01T00:00:00.000Z", {
        account_id: "f".repeat(32),
        period_start: "2026-01-01",
        period_end: "2026-01-31",
        beginning_balance: "0.00",
        ending_balance: "100.00",
      }),
    ).toThrow(/unknown account_id/);
  });

  it("rejects a period_end before period_start (the engine's own invariant)", () => {
    const { document, bankGuid } = buildFixture();
    expect(() =>
      toolCreateStatement(document, "2026-02-01T00:00:00.000Z", {
        account_id: bankGuid,
        period_start: "2026-01-31",
        period_end: "2026-01-01",
        beginning_balance: "0.00",
        ending_balance: "100.00",
      }),
    ).toThrow(/period end cannot be before/);
  });
});

describe("toolCompleteStatementReconciliation", () => {
  it("reconciles every tagged split when the live balance matches exactly", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    // Bank's live balance as of 2026-02-10 (fixture's last posting) is 80.00.
    const statementId = toolCreateStatement(document, "2026-02-11T00:00:00.000Z", {
      account_id: bankGuid,
      period_start: "2026-01-01",
      period_end: "2026-02-10",
      beginning_balance: "0.00",
      ending_balance: "80.00",
    }).statement_id;
    const posted = toolImportTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        statement_id: statementId,
        date: "2026-02-10",
        description: "Already-cleared rent",
        splits: [
          { account_id: rentGuid, amount: "0.01" },
          { account_id: bankGuid, amount: "-0.01" },
        ],
      },
      false,
    ) as { transaction_id: string };
    // Re-create the statement to match the new live balance (80.00 - 0.01) exactly.
    document.updateStatement(statementId, { endingBalance: money(7999n, 100n) });

    const result = toolCompleteStatementReconciliation(
      document,
      "2026-02-11",
      "2026-02-11T00:00:00.000Z",
      { statement_id: statementId },
    );
    expect(result).toEqual({
      reconciled: true,
      statement_id: statementId,
      transactions_reconciled: 1,
      splits_reconciled: 1,
    });
    const transaction = document.transaction(posted.transaction_id);
    const bankSplit = transaction?.splits.find(
      (split) => split.accountGuid === bankGuid,
    );
    const rentSplit = transaction?.splits.find(
      (split) => split.accountGuid === rentGuid,
    );
    expect(bankSplit?.reconcileState).toBe("y");
    expect(bankSplit?.reconcileDate).toBe("2026-02-11 10:59:00 +0000");
    // Counter-splits on other accounts must not be marked reconciled.
    expect(rentSplit?.reconcileState).toBe("n");
    expect(rentSplit?.reconcileDate).toBeNull();
    expect(document.statement(statementId)?.reconciledAt).toBe(
      "2026-02-11T00:00:00.000Z",
    );
  });

  it("reconciles nothing and leaves every split and the statement untouched when balances don't match", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const statementId = toolCreateStatement(document, "2026-02-11T00:00:00.000Z", {
      account_id: bankGuid,
      period_start: "2026-01-01",
      period_end: "2026-02-10",
      beginning_balance: "0.00",
      ending_balance: "999.00", // deliberately wrong -- live balance is 80.00
    }).statement_id;
    const posted = toolImportTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        statement_id: statementId,
        date: "2026-02-10",
        description: "Not yet cleared",
        splits: [
          { account_id: rentGuid, amount: "5.00" },
          { account_id: bankGuid, amount: "-5.00" },
        ],
      },
      false,
    ) as { transaction_id: string };
    const beforeStates = document
      .transaction(posted.transaction_id)
      ?.splits.map((split) => split.reconcileState);

    const result = toolCompleteStatementReconciliation(
      document,
      "2026-02-11",
      "2026-02-11T00:00:00.000Z",
      { statement_id: statementId },
    );
    expect(result).toMatchObject({ reconciled: false, statement_id: statementId });

    // Nothing was touched: every split's reconcile state is exactly what it
    // was before the call, and the statement is still unreconciled.
    expect(
      document
        .transaction(posted.transaction_id)
        ?.splits.map((split) => split.reconcileState),
    ).toEqual(beforeStates);
    expect(document.statement(statementId)?.reconciledAt).toBeNull();
  });

  it("reconciles descendant accounts only when include_subaccounts is true and preserves frozen splits", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const root = document.accounts().find((account) => account.type === "ROOT");
    if (!root) throw new Error("missing root");
    const child = document.createAccount(
      { name: "Savings", type: "BANK", parentGuid: bankGuid, commodity: USD },
      newGuid(),
    );
    const posted = document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-02-10 00:00:00 +0000",
        dateEntered: "2026-02-10 00:00:00 +0000",
        description: "Child deposit",
        splits: [
          { accountGuid: child.guid, value: money(5_000n, 100n) },
          { accountGuid: rentGuid, value: money(-5_000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    const childSplit = posted.splits.find((split) => split.accountGuid === child.guid);
    if (!childSplit) throw new Error("missing child split");
    document.setSplitReconcileState(
      posted.guid,
      childSplit.guid,
      "f",
      "2026-02-09T00:00:00.000Z",
    );
    const statementId = toolCreateStatement(document, "2026-02-11T00:00:00.000Z", {
      account_id: bankGuid,
      period_start: "2026-01-01",
      period_end: "2026-02-10",
      beginning_balance: "0.00",
      ending_balance: "130.00",
    }).statement_id;

    // Without Include Sub-accounts only the parent's 80.00 is checked.
    expect(
      toolCompleteStatementReconciliation(
        document,
        "2026-02-11",
        "2026-02-11T00:00:00.000Z",
        { statement_id: statementId },
      ),
    ).toMatchObject({ reconciled: false, live_balance: "80.00", difference: "-50.00" });

    const result = toolCompleteStatementReconciliation(
      document,
      "2026-02-11",
      "2026-02-11T00:00:00.000Z",
      { statement_id: statementId, include_subaccounts: true },
    );
    expect(result).toEqual({
      reconciled: true,
      statement_id: statementId,
      transactions_reconciled: 2,
      splits_reconciled: 2,
    });
    expect(
      document
        .transaction(posted.guid)
        ?.splits.find((split) => split.guid === childSplit.guid)?.reconcileState,
    ).toBe("f");
    expect(
      document
        .transaction(posted.guid)
        ?.splits.find((split) => split.accountGuid === rentGuid)?.reconcileState,
    ).toBe("n");
    // The parent's both splits were reconciled.
    expect(
      document
        .transactions()
        .flatMap((transaction) => transaction.splits)
        .filter((split) => split.accountGuid === bankGuid)
        .map((split) => split.reconcileState),
    ).toEqual(["y", "y"]);
  });

  it("rejects an unknown statement_id", () => {
    const { document } = buildFixture();
    expect(() =>
      toolCompleteStatementReconciliation(
        document,
        "2026-02-11",
        "2026-02-11T00:00:00.000Z",
        {
          statement_id: "f".repeat(32),
        },
      ),
    ).toThrow(/unknown statement_id/);
  });
});

describe("toolCreateBudget / toolSetBudgetAmount", () => {
  it("creates a budget and sets then clears a per-period amount", () => {
    const { document, rentGuid } = buildFixture();
    const created = toolCreateBudget(document, {
      name: "2026 household",
      start: "2026-01-01",
      period_type: "month",
      period_count: 12,
    });
    expect(document.budget(created.budget_id)?.name).toBe("2026 household");

    const set = toolSetBudgetAmount(document, {
      budget_id: created.budget_id,
      account_id: rentGuid,
      period_index: 0,
      amount: "25.00",
    });
    expect(set.amount).toBe("25.00");
    expect(document.budgetAmount(created.budget_id, rentGuid, 0)).toEqual(
      money(2_500n, 100n),
    );

    const cleared = toolSetBudgetAmount(document, {
      budget_id: created.budget_id,
      account_id: rentGuid,
      period_index: 0,
      amount: null,
    });
    expect(cleared.amount).toBeNull();
    expect(document.budgetAmount(created.budget_id, rentGuid, 0)).toBeNull();
  });

  it("rejects a budget with an invalid period_type", () => {
    const { document } = buildFixture();
    expect(() =>
      toolCreateBudget(document, {
        name: "Bad",
        start: "2026-01-01",
        period_type: "once",
        period_count: 1,
      }),
    ).toThrow(/how each period recurs/);
  });

  it("rejects set_budget_amount for an unknown budget or account", () => {
    const { document, rentGuid } = buildFixture();
    const created = toolCreateBudget(document, {
      name: "2026 household",
      start: "2026-01-01",
      period_type: "month",
      period_count: 12,
    });
    expect(() =>
      toolSetBudgetAmount(document, {
        budget_id: "f".repeat(32),
        account_id: rentGuid,
        period_index: 0,
        amount: "1.00",
      }),
    ).toThrow(/unknown budget_id/);
    expect(() =>
      toolSetBudgetAmount(document, {
        budget_id: created.budget_id,
        account_id: "f".repeat(32),
        period_index: 0,
        amount: "1.00",
      }),
    ).toThrow(/unknown account_id/);
  });
});

describe("toolCreatePrice / toolConvertMoney", () => {
  it("creates a price and converts money using it", () => {
    const { document } = buildFixture();
    const created = toolCreatePrice(document, {
      commodity_space: "CURRENCY",
      commodity_id: "EUR",
      currency_space: "CURRENCY",
      currency_id: "USD",
      time: "2026-01-01",
      value: "1.08",
    });
    expect(document.price(created.price_id)?.value).toEqual(money(108n, 100n));

    const converted = toolConvertMoney(document, {
      amount: "50.00",
      from_space: "CURRENCY",
      from_id: "EUR",
      to_space: "CURRENCY",
      to_id: "USD",
      as_of: "2026-01-01",
    });
    expect(converted).toEqual({ amount: "54.00", commodity: "CURRENCY:USD" });
  });

  it("rejects create_price with a missing commodity", () => {
    const { document } = buildFixture();
    expect(() =>
      toolCreatePrice(document, {
        commodity_space: "",
        commodity_id: "",
        currency_space: "CURRENCY",
        currency_id: "USD",
        time: "2026-01-01",
        value: "1.08",
      }),
    ).toThrow(/Enter the commodity/);
  });

  it("convert_money throws rather than guessing when no price exists", () => {
    const { document } = buildFixture();
    expect(() =>
      toolConvertMoney(document, {
        amount: "50.00",
        from_space: "CURRENCY",
        from_id: "GBP",
        to_space: "CURRENCY",
        to_id: "USD",
        as_of: "2026-01-01",
      }),
    ).toThrow(/no price found/);
  });
});

describe("toolCreateScheduledTransaction / approve / skip", () => {
  it("creates a schedule, approves a due instance and then skips the next one", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const created = toolCreateScheduledTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        name: "Rent",
        description: "Monthly rent",
        start: "2026-03-01",
        period_type: "month",
        splits: [
          { account_id: rentGuid, amount: "20.00" },
          { account_id: bankGuid, amount: "-20.00" },
        ],
      },
    );
    expect(document.scheduledTransaction(created.scheduled_transaction_id)?.name).toBe(
      "Rent",
    );

    const before = document.transactions().length;
    const approved = toolApproveScheduledInstance(document, {
      scheduled_transaction_id: created.scheduled_transaction_id,
      date: "2026-03-01",
    });
    expect(document.transactions()).toHaveLength(before + 1);
    expect(document.transaction(approved.transaction_id)?.description).toBe(
      "Monthly rent",
    );

    const skipped = toolSkipScheduledInstance(document, {
      scheduled_transaction_id: created.scheduled_transaction_id,
      date: "2026-04-01",
    });
    expect(skipped).toEqual({
      scheduled_transaction_id: created.scheduled_transaction_id,
      date: "2026-04-01",
    });
    expect(
      document.scheduledTransaction(created.scheduled_transaction_id)?.lastOccurred,
    ).toBe("2026-04-01");
    // Skipping never posts a transaction.
    expect(document.transactions()).toHaveLength(before + 1);
  });

  it("rejects unbalanced template splits", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    expect(() =>
      toolCreateScheduledTransaction(document, visibleRows(document), "USD", {
        name: "Rent",
        description: "Monthly rent",
        start: "2026-03-01",
        period_type: "month",
        splits: [
          { account_id: rentGuid, amount: "20.00" },
          { account_id: bankGuid, amount: "-10.00" },
        ],
      }),
    ).toThrow(/sum to zero/);
  });

  it("rejects end_occurrences and end_date both set", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    expect(() =>
      toolCreateScheduledTransaction(document, visibleRows(document), "USD", {
        name: "Rent",
        description: "Monthly rent",
        start: "2026-03-01",
        period_type: "month",
        end_occurrences: 3,
        end_date: "2027-01-01",
        splits: [
          { account_id: rentGuid, amount: "20.00" },
          { account_id: bankGuid, amount: "-20.00" },
        ],
      }),
    ).toThrow(/mutually exclusive/);
  });

  it("approve_scheduled_instance rejects an unknown schedule", () => {
    const { document } = buildFixture();
    expect(() =>
      toolApproveScheduledInstance(document, {
        scheduled_transaction_id: "f".repeat(32),
        date: "2026-03-01",
      }),
    ).toThrow(/unknown scheduled transaction/);
  });

  it("skip_scheduled_instance rejects an unknown schedule (the engine's own check)", () => {
    const { document } = buildFixture();
    expect(() =>
      toolSkipScheduledInstance(document, {
        scheduled_transaction_id: "f".repeat(32),
        date: "2026-03-01",
      }),
    ).toThrow(/unknown scheduled transaction/);
  });
});

function createTestSchedule(
  document: GncXmlDocument,
  bankGuid: string,
  rentGuid: string,
): string {
  return toolCreateScheduledTransaction(document, visibleRows(document), "USD", {
    name: "Rent",
    description: "Monthly rent",
    start: "2026-03-01",
    period_type: "month",
    splits: [
      { account_id: rentGuid, amount: "20.00" },
      { account_id: bankGuid, amount: "-20.00" },
    ],
  }).scheduled_transaction_id;
}

describe("toolUpdateScheduledTransaction / enable / disable / delete", () => {
  it("partially updates editable settings and toggles enabled from dedicated tools", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const id = createTestSchedule(document, bankGuid, rentGuid);

    const updated = toolUpdateScheduledTransaction(document, {
      scheduled_transaction_id: id,
      name: "  Rent Updated  ",
      description: "Updated description",
      enabled: false,
      auto_create: true,
      auto_create_notify: true,
      advance_create_days: 2,
      advance_remind_days: 3,
    });
    expect(updated).toEqual({
      scheduled_transaction_id: id,
      name: "Rent Updated",
      description: "Updated description",
      currency: "USD",
      enabled: false,
      auto_create: true,
      auto_create_notify: true,
      advance_create_days: 2,
      advance_remind_days: 3,
      start: "2026-03-01",
      last_occurred: null,
      recurrence: {
        periodType: "month",
        multiplier: 1,
        start: "2026-03-01",
        weekendAdjust: "none",
      },
      end: null,
      template_splits: [
        {
          account_id: rentGuid,
          account_path: "Rent",
          amount: "20.00",
          formula: null,
          memo: "",
          action: "",
        },
        {
          account_id: bankGuid,
          account_path: "Checking",
          amount: "-20.00",
          formula: null,
          memo: "",
          action: "",
        },
      ],
    });
    expect(document.scheduledTransaction(id)).toMatchObject({
      name: "Rent Updated",
      description: "Updated description",
      enabled: false,
      autoCreate: true,
      autoCreateNotify: true,
      advanceCreateDays: 2,
      advanceRemindDays: 3,
    });

    // A partial update leaves every other field alone.
    const renamed = toolUpdateScheduledTransaction(document, {
      scheduled_transaction_id: id,
      name: "Rent Second",
    });
    expect(renamed).toMatchObject({
      name: "Rent Second",
      enabled: false,
      auto_create: true,
      advance_create_days: 2,
    });

    expect(
      toolEnableScheduledTransaction(document, { scheduled_transaction_id: id })
        .enabled,
    ).toBe(true);
    expect(document.scheduledTransaction(id)?.enabled).toBe(true);
    expect(
      toolDisableScheduledTransaction(document, { scheduled_transaction_id: id })
        .enabled,
    ).toBe(false);
    expect(document.scheduledTransaction(id)?.enabled).toBe(false);
  });

  it("deletes the schedule and its template, and rejects unknown or empty updates", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const id = createTestSchedule(document, bankGuid, rentGuid);
    expect(
      toolDeleteScheduledTransaction(document, { scheduled_transaction_id: id }),
    ).toEqual({ scheduled_transaction_id: id, name: "Rent", deleted: true });
    expect(document.scheduledTransaction(id)).toBeUndefined();
    expect(document.scheduledTransactions()).toEqual([]);

    // Already-deleted schedule is unknown.
    expect(() =>
      toolDeleteScheduledTransaction(document, { scheduled_transaction_id: id }),
    ).toThrow(/unknown scheduled transaction/);
    expect(() =>
      toolUpdateScheduledTransaction(document, {
        scheduled_transaction_id: id,
        enabled: true,
      }),
    ).toThrow(/unknown scheduled transaction/);
    expect(() =>
      toolEnableScheduledTransaction(document, { scheduled_transaction_id: id }),
    ).toThrow(/unknown scheduled transaction/);
    expect(() =>
      toolDisableScheduledTransaction(document, { scheduled_transaction_id: id }),
    ).toThrow(/unknown scheduled transaction/);

    const liveId = createTestSchedule(document, bankGuid, rentGuid);
    expect(() =>
      toolUpdateScheduledTransaction(document, {
        scheduled_transaction_id: liveId,
      }),
    ).toThrow(/at least one field/);
    expect(() =>
      toolUpdateScheduledTransaction(document, {
        scheduled_transaction_id: liveId,
        name: "   ",
      }),
    ).toThrow(/Enter a name/);
    expect(() =>
      toolUpdateScheduledTransaction(document, {
        scheduled_transaction_id: liveId,
        advance_create_days: -1,
      }),
    ).toThrow(/whole number/);
    expect(() =>
      toolUpdateScheduledTransaction(document, {
        scheduled_transaction_id: liveId,
        advance_remind_days: 1.5,
      }),
    ).toThrow(/whole number/);
    expect(() =>
      toolUpdateScheduledTransaction(document, {
        scheduled_transaction_id: liveId,
        description: "   ",
      }),
    ).toThrow(/Enter a description/);
  });

  it("updates recurrence, dates, currency and template splits and preserves posted history", () => {
    const { document, bankGuid, rentGuid, salesGuid } = buildFixture();
    const id = createTestSchedule(document, bankGuid, rentGuid);
    const posted = toolApproveScheduledInstance(document, {
      scheduled_transaction_id: id,
      date: "2026-03-01",
    });
    const postedBefore = document.transaction(posted.transaction_id);

    const updated = toolUpdateScheduledTransaction(
      document,
      {
        scheduled_transaction_id: id,
        start: "2026-04-01",
        period_type: "week",
        multiplier: 2,
        weekend_adjust: "forward",
        end_occurrences: 6,
        currency: "EUR",
        advance_create_days: 1,
        advance_remind_days: 2,
        splits: [
          { account_id: rentGuid, amount: "30.00" },
          { account_id: salesGuid, amount: "10.00" },
          { account_id: bankGuid, amount: "-40.00" },
        ],
      },
      visibleRows(document),
    );

    expect(updated).toEqual({
      scheduled_transaction_id: id,
      name: "Rent",
      description: "Monthly rent",
      currency: "EUR",
      enabled: true,
      auto_create: false,
      auto_create_notify: false,
      advance_create_days: 1,
      advance_remind_days: 2,
      start: "2026-04-01",
      last_occurred: "2026-03-01",
      recurrence: {
        periodType: "week",
        multiplier: 2,
        start: "2026-04-01",
        weekendAdjust: "forward",
      },
      end: { occurrences: 6 },
      template_splits: [
        {
          account_id: rentGuid,
          account_path: "Rent",
          amount: "30.00",
          formula: null,
          memo: "",
          action: "",
        },
        {
          account_id: salesGuid,
          account_path: "Sales",
          amount: "10.00",
          formula: null,
          memo: "",
          action: "",
        },
        {
          account_id: bankGuid,
          account_path: "Checking",
          amount: "-40.00",
          formula: null,
          memo: "",
          action: "",
        },
      ],
    });
    expect(document.transaction(posted.transaction_id)).toEqual(postedBefore);
    expect(document.scheduledTransaction(id)).toMatchObject({
      start: "2026-04-01",
      lastOccurred: "2026-03-01",
      instanceCount: 1,
      description: "Monthly rent",
      currency: { space: "CURRENCY", id: "EUR" },
      recurrence: {
        periodType: "week",
        multiplier: 2,
        start: "2026-04-01",
        weekendAdjust: "forward",
      },
      end: { occurrences: 6 },
      templateSplits: [
        { accountGuid: rentGuid, value: money(3000n, 100n) },
        { accountGuid: salesGuid, value: money(1000n, 100n) },
        { accountGuid: bankGuid, value: money(-4000n, 100n) },
      ],
    });

    const cleared = toolUpdateScheduledTransaction(document, {
      scheduled_transaction_id: id,
      clear_end: true,
    });
    expect(cleared.end).toBeNull();
    const dated = toolUpdateScheduledTransaction(document, {
      scheduled_transaction_id: id,
      end_date: "2026-12-31",
    });
    expect(dated.end).toEqual({ date: "2026-12-31" });

    expect(() =>
      toolUpdateScheduledTransaction(document, {
        scheduled_transaction_id: id,
        end_occurrences: 2,
        end_date: "2026-12-31",
      }),
    ).toThrow(/mutually exclusive/);
    expect(() =>
      toolUpdateScheduledTransaction(document, {
        scheduled_transaction_id: id,
        clear_end: true,
        end_occurrences: 2,
      }),
    ).toThrow(/mutually exclusive/);
    expect(() =>
      toolUpdateScheduledTransaction(
        document,
        {
          scheduled_transaction_id: id,
          splits: [
            { account_id: rentGuid, amount: "30.00" },
            { account_id: bankGuid, amount: "-20.00" },
          ],
        },
        visibleRows(document),
      ),
    ).toThrow(/sum to zero/);
    expect(() =>
      toolUpdateScheduledTransaction(
        document,
        {
          scheduled_transaction_id: id,
          splits: [
            { account_id: rentGuid, amount: "30.00" },
            { account_id: "f".repeat(32), amount: "-30.00" },
          ],
        },
        visibleRows(document),
      ),
    ).toThrow(/unknown account_id/);
    expect(() =>
      toolUpdateScheduledTransaction(document, {
        scheduled_transaction_id: id,
        period_type: "bogus",
      }),
    ).toThrow(/Choose how it recurs/);
    expect(() =>
      toolUpdateScheduledTransaction(document, {
        scheduled_transaction_id: id,
        start: "not-a-date",
      }),
    ).toThrow(/start/);
    expect(() =>
      toolUpdateScheduledTransaction(document, {
        scheduled_transaction_id: id,
        multiplier: 0,
      }),
    ).toThrow(/whole number/);
  });

  it("runs safely on a disposable clone for dry_run", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const id = createTestSchedule(document, bankGuid, rentGuid);
    const clone = cloneOf(document);
    toolDisableScheduledTransaction(clone, { scheduled_transaction_id: id });
    toolUpdateScheduledTransaction(
      clone,
      {
        scheduled_transaction_id: id,
        start: "2026-04-01",
        period_type: "week",
        end_occurrences: 4,
        currency: "EUR",
        splits: [
          { account_id: rentGuid, amount: "40.00" },
          { account_id: bankGuid, amount: "-40.00" },
        ],
      },
      visibleRows(clone),
    );
    toolDeleteScheduledTransaction(clone, { scheduled_transaction_id: id });
    expect(document.scheduledTransaction(id)?.enabled).toBe(true);
    expect(document.scheduledTransaction(id)?.start).toBe("2026-03-01");
    expect(document.scheduledTransaction(id)?.currency).toEqual(USD);
    expect(document.scheduledTransaction(id)).toBeDefined();
  });
});

describe("toolVoidTransaction / toolUnvoidTransaction", () => {
  it("voids and unvoids a transaction, preserving values and rejecting invalid state", () => {
    const { document, bankGuid } = buildFixture();
    const [transaction] = document.transactions();
    if (!transaction) throw new Error("fixture has no transactions");
    const originalValues = transaction.splits.map((split) => split.value);
    const originalBankSplit = transaction.splits.find(
      (split) => split.accountGuid === bankGuid,
    );
    if (!originalBankSplit) throw new Error("fixture transaction has no bank split");
    document.setSplitReconcileState(transaction.guid, originalBankSplit.guid, "c");

    const result = toolVoidTransaction(document, "2026-02-10 00:00:00 +0000", {
      transaction_id: transaction.guid,
      reason: "  Entered in error  ",
    });
    expect(result).toEqual({
      transaction_id: transaction.guid,
      voided: true,
      reason: "Entered in error",
    });
    const voided = document.transaction(transaction.guid);
    expect(voided).toMatchObject({ voided: true, voidReason: "Entered in error" });
    expect(voided?.splits.every((split) => split.reconcileState === "v")).toBe(true);
    expect(voided?.splits.every((split) => split.value.num === 0n)).toBe(true);

    expect(() =>
      toolVoidTransaction(document, "2026-02-10 00:00:00 +0000", {
        transaction_id: transaction.guid,
        reason: "Again",
      }),
    ).toThrow(/already voided/);
    expect(() =>
      toolVoidTransaction(document, "2026-02-10 00:00:00 +0000", {
        transaction_id: "f".repeat(32),
        reason: "Unknown",
      }),
    ).toThrow(/unknown transaction_id/);

    const unvoided = toolUnvoidTransaction(document, {
      transaction_id: transaction.guid,
    });
    expect(unvoided).toEqual({ transaction_id: transaction.guid, voided: false });
    const restored = document.transaction(transaction.guid);
    expect(restored).toMatchObject({ voided: false, voidReason: null, voidTime: null });
    expect(restored?.splits.map((split) => split.value)).toEqual(originalValues);
    expect(restored?.splits.every((split) => split.reconcileState === "n")).toBe(true);

    expect(() =>
      toolUnvoidTransaction(document, { transaction_id: transaction.guid }),
    ).toThrow(/not voided/);
    expect(() =>
      toolUnvoidTransaction(document, { transaction_id: "f".repeat(32) }),
    ).toThrow(/unknown transaction_id/);
  });

  it("rejects a blank void reason without mutating the transaction", () => {
    const { document } = buildFixture();
    const [transaction] = document.transactions();
    if (!transaction) throw new Error("fixture has no transactions");
    expect(() =>
      toolVoidTransaction(document, "2026-02-10 00:00:00 +0000", {
        transaction_id: transaction.guid,
        reason: "   ",
      }),
    ).toThrow(/reason is required/);
    expect(document.transaction(transaction.guid)?.voided).toBe(false);
  });
});

describe("toolReverseTransaction", () => {
  it("posts a negated reversal, resets reconcile state, links reversed-by, and nets to zero", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const balanceBefore = document.accountBalanceAsOf(bankGuid, "2026-05-01");
    const created = toolCreateTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        date: "2026-04-01",
        description: "Mistake",
        num: "77",
        splits: [
          { account_id: rentGuid, amount: "40.00" },
          { account_id: bankGuid, amount: "-40.00" },
        ],
      },
      false,
    );
    if (!("transaction_id" in created))
      throw new Error("expected a posted transaction");
    const tx = document.transaction(created.transaction_id);
    if (!tx) throw new Error("posted transaction missing");
    const bankSplit = tx.splits.find((split) => split.accountGuid === bankGuid);
    if (!bankSplit) throw new Error("posted transaction has no bank split");
    document.setSplitReconcileState(tx.guid, bankSplit.guid, "c");

    const result = toolReverseTransaction(document, {
      transaction_id: tx.guid,
    });
    expect(result).toEqual({
      transaction_id: result.transaction_id,
      reverses_transaction_id: tx.guid,
      date: "2026-04-01",
      description: "Mistake",
    });
    expect(result.transaction_id).toMatch(/^[0-9a-f]{32}$/);
    expect(result.transaction_id).not.toBe(tx.guid);
    const reversal = document.transaction(result.transaction_id);
    expect(reversal).toMatchObject({
      description: "Mistake",
      num: "77",
      datePosted: "2026-04-01 10:59:00 +0000",
      dateEntered: "2026-04-01 10:59:00 +0000",
      voided: false,
      reversedBy: null,
    });
    expect(reversal?.splits.map((split) => [split.accountGuid, split.value])).toEqual([
      [rentGuid, money(-4_000n, 100n)],
      [bankGuid, money(4_000n, 100n)],
    ]);
    expect(reversal?.splits.every((split) => split.reconcileState === "n")).toBe(true);
    expect(document.transaction(tx.guid)?.reversedBy).toBe(result.transaction_id);
    expect(document.accountBalanceAsOf(bankGuid, "2026-05-01")).toEqual(balanceBefore);
  });

  it("supports date/description overrides and rejects unknown or voided transactions", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const [transaction] = document.transactions();
    if (!transaction) throw new Error("fixture has no transactions");
    const result = toolReverseTransaction(document, {
      transaction_id: transaction.guid,
      date: "2026-05-15",
      description: "Correcting entry",
    });
    expect(result).toMatchObject({
      reverses_transaction_id: transaction.guid,
      date: "2026-05-15",
      description: "Correcting entry",
    });
    expect(document.transaction(result.transaction_id)).toMatchObject({
      datePosted: "2026-05-15 10:59:00 +0000",
      description: "Correcting entry",
    });

    expect(() =>
      toolReverseTransaction(document, { transaction_id: "f".repeat(32) }),
    ).toThrow(/unknown transaction_id/);
    expect(() =>
      toolReverseTransaction(document, {
        transaction_id: transaction.guid,
        date: "not-a-date",
      }),
    ).toThrow(/YYYY-MM-DD/);

    const created = toolCreateTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        date: "2026-04-02",
        description: "Will be voided",
        splits: [
          { account_id: rentGuid, amount: "5.00" },
          { account_id: bankGuid, amount: "-5.00" },
        ],
      },
      false,
    );
    if (!("transaction_id" in created))
      throw new Error("expected a posted transaction");
    toolVoidTransaction(document, "2026-04-03 00:00:00 +0000", {
      transaction_id: created.transaction_id,
      reason: "Entered in error",
    });
    expect(() =>
      toolReverseTransaction(document, { transaction_id: created.transaction_id }),
    ).toThrow(/voided and cannot be reversed/);
  });

  it("runs safely on a disposable clone for dry_run", () => {
    const { document } = buildFixture();
    const [transaction] = document.transactions();
    if (!transaction) throw new Error("fixture has no transactions");
    const clone = cloneOf(document);
    toolReverseTransaction(clone, { transaction_id: transaction.guid });
    expect(document.transaction(transaction.guid)?.reversedBy).toBeNull();
    expect(document.transactions()).toHaveLength(clone.transactions().length - 1);
  });
});

describe("business objects and CRUD update/delete tools", () => {
  it("creates, updates, posts and guards customer invoices and vendor bills", () => {
    const { document, receivableGuid, payableGuid, salesGuid, rentGuid } =
      buildFixture();
    const customer = toolCreateCustomer(document, "USD", {
      name: "Acme",
      email: "billing@acme.test",
    });
    expect(customer).toMatchObject({
      name: "Acme",
      email: "billing@acme.test",
      active: true,
    });
    expect(
      toolUpdateCustomer(document, {
        customer_id: customer.customer_id,
        name: "Acme LLC",
        active: false,
      }),
    ).toMatchObject({ name: "Acme LLC", active: false });

    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "INV-1",
      date_opened: "2026-03-01",
      notes: "March work",
    });
    expect(invoice).toMatchObject({
      invoice_number: "INV-1",
      customer_id: customer.customer_id,
      total: "0.00",
      lines: [],
    });
    const extraLine = toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-03-01",
      description: "Extra",
      quantity: "1",
      unit_price: "5.00",
      income_account_id: salesGuid,
    });
    toolDeleteInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      line_id: extraLine.line_id,
    });
    const line = toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-03-01",
      description: "Consulting",
      quantity: "2",
      unit_price: "50.00",
      income_account_id: salesGuid,
    });
    expect(line).toMatchObject({
      quantity: "2",
      unit_price: "50.00",
      amount: "100.00",
    });
    const posted = toolPostInvoice(
      document,
      {
        invoice_id: invoice.invoice_id,
        receivable_account_id: receivableGuid,
        posted_date: "2026-03-05",
      },
      "USD",
    );
    expect(posted).toMatchObject({
      total: "100.00",
      posted_date: "2026-03-05",
    });
    expect(document.invoice(invoice.invoice_id)?.datePosted).toBe("2026-03-05");
    expect(() =>
      toolAddInvoiceLine(document, {
        invoice_id: invoice.invoice_id,
        date: "2026-03-01",
        description: "Late",
        quantity: "1",
        unit_price: "1.00",
        income_account_id: salesGuid,
      }),
    ).toThrow(/posted invoice/);
    expect(() =>
      toolDeleteInvoice(document, { invoice_id: invoice.invoice_id }),
    ).toThrow(/posted invoice/);
    expect(() =>
      toolDeleteCustomer(document, { customer_id: customer.customer_id }),
    ).toThrow(/has invoices/);

    const vendor = toolCreateVendor(document, "USD", {
      name: "Landlord",
      vendor_number: "V-1",
    });
    expect(
      toolUpdateVendor(document, { vendor_id: vendor.vendor_id, notes: "Net 30" }),
    ).toMatchObject({ notes: "Net 30" });
    const bill = toolCreateBill(document, "USD", {
      vendor_id: vendor.vendor_id,
      bill_number: "BILL-1",
      date_opened: "2026-03-02",
    });
    const extraBillLine = toolAddBillLine(document, {
      bill_id: bill.bill_id,
      date: "2026-03-02",
      description: "Extra fee",
      quantity: "1",
      unit_price: "2.00",
      expense_account_id: rentGuid,
    });
    toolDeleteBillLine(document, {
      bill_id: bill.bill_id,
      line_id: extraBillLine.line_id,
    });
    const billLine = toolAddBillLine(document, {
      bill_id: bill.bill_id,
      date: "2026-03-02",
      description: "March rent",
      quantity: "1",
      unit_price: "20.00",
      expense_account_id: rentGuid,
    });
    expect(billLine).toMatchObject({ amount: "20.00" });
    const postedBill = toolPostBill(
      document,
      {
        bill_id: bill.bill_id,
        payable_account_id: payableGuid,
        posted_date: "2026-03-03",
      },
      "USD",
    );
    expect(postedBill).toMatchObject({ total: "20.00" });
    expect(() => toolDeleteBill(document, { bill_id: bill.bill_id })).toThrow(
      /posted bill/,
    );
    expect(() => toolDeleteVendor(document, { vendor_id: vendor.vendor_id })).toThrow(
      /has bills/,
    );

    const draftCustomer = toolCreateCustomer(document, "USD", { name: "Draft Co" });
    const draftInvoice = toolCreateInvoice(document, "USD", {
      customer_id: draftCustomer.customer_id,
      invoice_number: "INV-2",
      date_opened: "2026-03-01",
    });
    expect(
      toolDeleteInvoice(document, { invoice_id: draftInvoice.invoice_id }),
    ).toMatchObject({ deleted: true });
    expect(
      toolDeleteCustomer(document, { customer_id: draftCustomer.customer_id }),
    ).toMatchObject({ deleted: true });
    expect(() => toolDeleteVendor(document, { vendor_id: "f".repeat(32) })).toThrow(
      /unknown vendor_id/,
    );
  });

  it("enforces lot, security, budget, schedule and business-field validation bounds", () => {
    const { document, bankGuid, salesGuid, rentGuid } = buildFixture();
    const lot = document.createLot(bankGuid, newGuid(), { title: "Bounds lot" });
    expect(() =>
      toolUpdateLot(document, { lot_id: lot.guid, title: "x".repeat(201) }),
    ).toThrow(/Lot title/);
    expect(() =>
      toolUpdateSecurity(document, { space: "CURRENCY", id: "USD" }),
    ).toThrow(/at least one field/);
    expect(() => toolDeleteSecurity(document, { space: "NASDAQ", id: "NOPE" })).toThrow(
      /unknown security/,
    );
    expect(() =>
      toolCreateBudget(document, {
        name: "Bad weekend",
        start: "2026-01-01",
        period_type: "month",
        weekend_adjust: "bogus" as never,
        period_count: 2,
      }),
    ).toThrow(/weekend_adjust/);
    const budget = toolCreateBudget(document, {
      name: "Bounds budget",
      start: "2026-01-01",
      period_type: "month",
      period_count: 2,
    });
    expect(() =>
      toolSetBudgetAmount(document, {
        budget_id: budget.budget_id,
        account_id: rentGuid,
        period_index: 2,
        amount: "10.00",
      }),
    ).toThrow(/period_index/);
    expect(() =>
      toolSetBudgetNote(document, {
        budget_id: budget.budget_id,
        account_id: "f".repeat(32),
        period_index: 0,
        note: "x",
      }),
    ).toThrow(/unknown account_id/);
    expect(() =>
      toolSetBudgetNote(document, {
        budget_id: budget.budget_id,
        account_id: rentGuid,
        period_index: 5,
        note: "x",
      }),
    ).toThrow(/period_index/);
    expect(() =>
      toolCreateInvoice(document, "USD", {
        customer_id: toolCreateCustomer(document, "USD", { name: "C" }).customer_id,
        invoice_number: "BAD-CUR",
        date_opened: "2026-01-01",
        currency: "US",
      }),
    ).toThrow(/3-letter/);
    const employee = toolCreateEmployee(document, "USD", { username: "validator" });
    expect(() =>
      toolUpdateEmployee(document, {
        employee_id: employee.employee_id,
        username: " ",
      }),
    ).toThrow(/username/);
    const job = toolCreateJob(document, { job_number: "J-V", name: "Job" });
    expect(() => toolUpdateJob(document, { job_id: job.job_id, name: " " })).toThrow(
      /job name/,
    );
    void salesGuid;
  });

  it("validates bank/credit and income/expense account types for interest payments", () => {
    const { document, bankGuid, salesGuid } = buildFixture();
    expect(() =>
      toolRecordInterestPayment(document, "USD", {
        account_id: salesGuid,
        other_account_id: bankGuid,
        amount: "1.00",
        date: "2026-01-31",
      }),
    ).toThrow(/bank\/credit/i);
    expect(() =>
      toolRecordInterestPayment(document, "USD", {
        account_id: bankGuid,
        other_account_id: bankGuid,
        amount: "1.00",
        date: "2026-01-31",
      }),
    ).toThrow(/income\/expense/i);
  });

  it("refuses to delete an account still referenced by statements, lots, schedules, documents, budgets or tax tables", () => {
    const { document } = buildFixture();
    const make = (name: string, type: string) =>
      toolCreateAccount(document, visibleRows(document), ACCOUNT_TYPES, "USD", {
        name,
        type,
      }).account_id;

    // Recorded statement
    const statementAccount = make("Statement Account", "BANK");
    toolCreateStatement(document, "2026-02-11T00:00:00.000Z", {
      account_id: statementAccount,
      period_start: "2026-01-01",
      period_end: "2026-01-31",
      beginning_balance: "0.00",
      ending_balance: "0.00",
    });
    expect(() =>
      toolDeleteAccount(document, visibleRows(document), {
        account_id: statementAccount,
      }),
    ).toThrow(/statement/i);

    // Lot
    const lotAccount = make("Lot Account", "RECEIVABLE");
    document.createLot(lotAccount, newGuid(), { title: "Open lot" });
    expect(() =>
      toolDeleteAccount(document, visibleRows(document), {
        account_id: lotAccount,
      }),
    ).toThrow(/lot/i);

    // Scheduled transaction template split
    const sxAccount = make("Schedule Account", "BANK");
    const sxOther = make("Schedule Other", "EXPENSE");
    toolCreateScheduledTransaction(document, visibleRows(document), "USD", {
      name: "Monthly",
      description: "Scheduled",
      start: "2026-01-01",
      period_type: "month",
      splits: [
        { account_id: sxAccount, amount: "10.00" },
        { account_id: sxOther, amount: "-10.00" },
      ],
    });
    expect(() =>
      toolDeleteAccount(document, visibleRows(document), { account_id: sxAccount }),
    ).toThrow(/scheduled/i);

    // Draft invoice line income account
    const incomeAccount = make("Invoice Income", "INCOME");
    const customer = toolCreateCustomer(document, "USD", { name: "Delete Client" });
    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "INV-DEL",
      date_opened: "2026-02-01",
    });
    toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-02-01",
      description: "Work",
      quantity: "1",
      unit_price: "10.00",
      income_account_id: incomeAccount,
    });
    expect(() =>
      toolDeleteAccount(document, visibleRows(document), {
        account_id: incomeAccount,
      }),
    ).toThrow(/invoice/i);

    // Draft bill line expense account
    const expenseAccount = make("Bill Expense", "EXPENSE");
    const vendor = toolCreateVendor(document, "USD", { name: "Delete Vendor" });
    const bill = toolCreateBill(document, "USD", {
      vendor_id: vendor.vendor_id,
      bill_number: "BILL-DEL",
      date_opened: "2026-02-01",
    });
    toolAddBillLine(document, {
      bill_id: bill.bill_id,
      date: "2026-02-01",
      description: "Rent",
      quantity: "1",
      unit_price: "10.00",
      expense_account_id: expenseAccount,
    });
    expect(() =>
      toolDeleteAccount(document, visibleRows(document), {
        account_id: expenseAccount,
      }),
    ).toThrow(/bill/i);

    // Tax table entry
    const taxAccount = make("Tax Account", "LIABILITY");
    toolCreateTaxTable(document, {
      name: "Tax",
      entries: [{ account_id: taxAccount, type: "PERCENT", amount: "5" }],
    });
    expect(() =>
      toolDeleteAccount(document, visibleRows(document), {
        account_id: taxAccount,
      }),
    ).toThrow(/tax table/i);

    // Employee credit-card account
    const cardAccount = make("Company Card", "CREDIT");
    toolCreateEmployee(document, "USD", {
      username: "cardholder",
      ccard_account_id: cardAccount,
    });
    expect(() =>
      toolDeleteAccount(document, visibleRows(document), {
        account_id: cardAccount,
      }),
    ).toThrow(/employee/i);

    // Budget amount/note
    const budgetAccount = make("Budget Account", "EXPENSE");
    const budget = toolCreateBudget(document, {
      name: "Budget refs",
      start: "2026-01-01",
      period_type: "month",
      period_count: 2,
    });
    toolSetBudgetAmount(document, {
      budget_id: budget.budget_id,
      account_id: budgetAccount,
      period_index: 0,
      amount: "50.00",
    });
    expect(() =>
      toolDeleteAccount(document, visibleRows(document), {
        account_id: budgetAccount,
      }),
    ).toThrow(/budget/i);
  });

  it("updates and deletes accounts, budgets, prices and statements with validation", () => {
    const { document, bankGuid } = buildFixture();
    const created = toolCreateAccount(
      document,
      visibleRows(document),
      ACCOUNT_TYPES,
      "USD",
      { name: "Temp", type: "EXPENSE" },
    );
    expect(
      toolUpdateAccount(document, visibleRows(document), ACCOUNT_TYPES, {
        account_id: created.account_id,
        name: "Temp Renamed",
        type: "EXPENSE",
        tax_us_code: "N293",
      }),
    ).toMatchObject({ account_id: created.account_id, path: "Temp Renamed" });
    expect(document.account(created.account_id)?.taxUsCode).toBe("N293");
    expect(() =>
      toolUpdateAccount(document, visibleRows(document), ACCOUNT_TYPES, {
        account_id: created.account_id,
        parent_id: created.account_id,
      }),
    ).toThrow(/not this account/);
    expect(
      toolDeleteAccount(document, visibleRows(document), {
        account_id: created.account_id,
      }),
    ).toMatchObject({ deleted: true });
    expect(() =>
      toolDeleteAccount(document, visibleRows(document), { account_id: bankGuid }),
    ).toThrow(/has transactions/);

    const budget = toolCreateBudget(document, {
      name: "Budget",
      start: "2026-01-01",
      period_type: "month",
      period_count: 3,
    });
    expect(
      toolUpdateBudget(document, {
        budget_id: budget.budget_id,
        name: "Budget 2",
        period_count: 4,
      }),
    ).toMatchObject({ name: "Budget 2", period_count: 4 });
    expect(toolDeleteBudget(document, { budget_id: budget.budget_id })).toMatchObject({
      deleted: true,
    });

    const price = toolCreatePrice(document, {
      commodity_space: "CURRENCY",
      commodity_id: "EUR",
      currency_space: "CURRENCY",
      currency_id: "USD",
      time: "2026-01-01",
      value: "1.10",
    });
    expect(
      toolUpdatePrice(document, { price_id: price.price_id, value: "1.15" }),
    ).toMatchObject({ value: "1.15", commodity: "CURRENCY:EUR" });
    expect(toolDeletePrice(document, { price_id: price.price_id })).toMatchObject({
      deleted: true,
    });

    const statement = toolCreateStatement(document, "2026-01-01T00:00:00.000Z", {
      account_id: bankGuid,
      period_start: "2026-01-01",
      period_end: "2026-01-31",
      beginning_balance: "0.00",
      ending_balance: "100.00",
    });
    expect(
      toolUpdateStatement(document, {
        statement_id: statement.statement_id,
        ending_balance: "100.00",
        reconciled_at: "2026-02-01T00:00:00.000Z",
      }),
    ).toMatchObject({
      ending_balance: "100.00",
      reconciled_at: "2026-02-01T00:00:00.000Z",
    });
    expect(
      toolDeleteStatement(document, { statement_id: statement.statement_id }),
    ).toMatchObject({ deleted: true });
    expect(() =>
      toolDeleteStatement(document, { statement_id: statement.statement_id }),
    ).toThrow(/unknown statement_id/);
  });
});

describe("toolCloseBook and budget recurrence updates", () => {
  it("closes income and expense accounts into equity, marks transactions, and validates targets", () => {
    const { document, salesGuid, rentGuid } = buildFixture();
    const incomeEquity = toolCreateAccount(
      document,
      visibleRows(document),
      ACCOUNT_TYPES,
      "USD",
      { name: "Income Summary", type: "EQUITY" },
    );
    const expenseEquity = toolCreateAccount(
      document,
      visibleRows(document),
      ACCOUNT_TYPES,
      "USD",
      { name: "Expense Summary", type: "EQUITY" },
    );
    const result = toolCloseBook(document, {
      date: "2026-12-31",
      income_equity_account_id: incomeEquity.account_id,
      expense_equity_account_id: expenseEquity.account_id,
    });
    expect(result.accounts_closed).toBe(2);
    expect(result.closing_transactions).toHaveLength(2);
    expect(result.closing_transactions.map((tx) => tx.type)).toEqual([
      "income",
      "expense",
    ]);
    expect(result.closing_transactions[0]?.equity_split).toBe("-100.00");
    expect(result.closing_transactions[1]?.equity_split).toBe("20.00");
    for (const closing of result.closing_transactions) {
      expect(document.transactionIsClosing(closing.transaction_id)).toBe(true);
    }
    expect(document.accountBalanceAsOf(salesGuid, "2026-12-31")).toEqual(money(0n));
    expect(document.accountBalanceAsOf(rentGuid, "2026-12-31")).toEqual(money(0n));
    expect(
      equalsMoney(
        document.accountBalanceAsOf(incomeEquity.account_id, "2026-12-31"),
        money(-10_000n, 100n),
      ),
    ).toBe(true);
    expect(
      equalsMoney(
        document.accountBalanceAsOf(expenseEquity.account_id, "2026-12-31"),
        money(2_000n, 100n),
      ),
    ).toBe(true);
    const before = document.serialize();
    expect(() =>
      toolCloseBook(document, {
        date: "2026-12-31",
        income_equity_account_id: salesGuid,
        expense_equity_account_id: expenseEquity.account_id,
      }),
    ).toThrow(/must be an EQUITY account/);
    expect(() =>
      toolCloseBook(document, {
        date: "not-a-date",
        income_equity_account_id: incomeEquity.account_id,
        expense_equity_account_id: expenseEquity.account_id,
      }),
    ).toThrow(/YYYY-MM-DD/);
    expect(document.serialize()).toBe(before);
  });

  it("updates budget recurrence fields through toolUpdateBudget with validation", () => {
    const { document } = buildFixture();
    const budget = toolCreateBudget(document, {
      name: "Plan",
      start: "2026-01-01",
      period_type: "month",
      period_count: 12,
    });
    expect(
      toolUpdateBudget(document, {
        budget_id: budget.budget_id,
        period_type: "week",
        multiplier: 2,
        start: "2026-02-01",
        weekend_adjust: "back",
      }),
    ).toMatchObject({
      recurrence: {
        periodType: "week",
        multiplier: 2,
        start: "2026-02-01",
        weekendAdjust: "back",
      },
    });
    expect(() =>
      toolUpdateBudget(document, {
        budget_id: budget.budget_id,
        period_type: "once",
      }),
    ).toThrow(/recurs/);
    expect(() =>
      toolUpdateBudget(document, {
        budget_id: budget.budget_id,
        multiplier: 0,
      }),
    ).toThrow(/whole number/);
  });
});

describe("deep GnuCash parity write tools", () => {
  it("create_account supports commodities, hidden/placeholder and tax codes", () => {
    const { document } = buildFixture();
    const created = toolCreateAccount(
      document,
      visibleRows(document),
      ACCOUNT_TYPES,
      "USD",
      {
        name: "Scoped income",
        type: "INCOME",
        commodity_space: "CURRENCY",
        commodity_id: "USD",
        code: "4000",
        description: "Scoped income account",
        hidden: true,
        placeholder: false,
        tax_us_code: "N293",
      },
    );
    expect(document.account(created.account_id)).toMatchObject({
      name: "Scoped income",
      code: "4000",
      description: "Scoped income account",
      hidden: true,
      placeholder: false,
      taxUsCode: "N293",
      commodity: { space: "CURRENCY", id: "USD" },
    });
    expect(() =>
      toolCreateAccount(document, visibleRows(document), ACCOUNT_TYPES, "USD", {
        name: "Bad commodity",
        type: "BANK",
        commodity_space: "NASDAQ",
        commodity_id: "NOPE",
      }),
    ).toThrow(/unknown commodity/);
    expect(() =>
      toolCreateAccount(document, visibleRows(document), ACCOUNT_TYPES, "USD", {
        name: "Bad tax code",
        type: "INCOME",
        tax_us_code: "NOT_A_CODE",
      }),
    ).toThrow(/valid tax line/);
  });

  it("updates customer and vendor currency and address fields", () => {
    const { document } = buildFixture();
    const customer = toolCreateCustomer(document, "USD", { name: "Euro Client" });
    expect(customer.currency).toBe("USD");
    expect(
      toolUpdateCustomer(document, {
        customer_id: customer.customer_id,
        currency: "EUR",
        address_name: "Billing",
        address_line2: "Second floor",
        active: false,
      }),
    ).toMatchObject({
      currency: "EUR",
      address_name: "Billing",
      address_line2: "Second floor",
      active: false,
    });

    const vendor = toolCreateVendor(document, "USD", {
      name: "Pound Vendor",
      address_name: "Supplier",
      address_line2: "Unit 4",
    });
    expect(vendor).toMatchObject({
      currency: "USD",
      address_name: "Supplier",
      address_line2: "Unit 4",
    });
    expect(
      toolUpdateVendor(document, {
        vendor_id: vendor.vendor_id,
        currency: "GBP",
        active: false,
      }),
    ).toMatchObject({ currency: "GBP", active: false });
  });

  it("validates tax table entries and blocks deleting an in-use tax table", () => {
    const { document, salesGuid } = buildFixture();
    const taxAccount = toolCreateAccount(
      document,
      visibleRows(document),
      ACCOUNT_TYPES,
      "USD",
      { name: "Tax Payable", type: "LIABILITY" },
    );
    expect(() =>
      toolCreateTaxTable(document, {
        name: "Negative",
        entries: [{ account_id: taxAccount.account_id, type: "PERCENT", amount: "-1" }],
      }),
    ).toThrow(/cannot be negative/);
    expect(() =>
      toolCreateTaxTable(document, {
        name: "Missing account",
        entries: [{ account_id: "f".repeat(32), type: "PERCENT", amount: "5" }],
      }),
    ).toThrow(/unknown tax-table account/);

    const table = toolCreateTaxTable(document, {
      name: "Sales 5%",
      entries: [{ account_id: taxAccount.account_id, type: "PERCENT", amount: "5" }],
    });
    const customer = toolCreateCustomer(document, "USD", {
      name: "Taxed",
      tax_included: "NO",
    });
    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "INV-TAX",
      date_opened: "2026-03-01",
    });
    const line = toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-03-01",
      description: "Taxed line",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: salesGuid,
      taxable: true,
      tax_table_id: table.tax_table_id,
    });
    expect(line.tax).toBe("5.00");
    expect(() =>
      toolDeleteTaxTable(document, { tax_table_id: table.tax_table_id }),
    ).toThrow(/cannot be deleted/);
    toolDeleteInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      line_id: line.line_id,
    });
    expect(toolDeleteTaxTable(document, { tax_table_id: table.tax_table_id })).toEqual({
      tax_table_id: table.tax_table_id,
      deleted: true,
    });
  });

  it("supports Proximo discounts on billing terms", () => {
    const { document } = buildFixture();
    const term = toolCreateBillTerm(document, {
      name: "Proximo 2%",
      cutoff_day: 25,
      due_day: 15,
      discount_days: 5,
      discount: "2",
    });
    expect(document.billTerm(term.billing_term_id)).toMatchObject({
      cutoffDay: 25,
      dueDay: 15,
      discountDays: 5,
      discount: money(2n),
      dueDays: null,
    });
    toolUpdateBillTerm(document, {
      billing_term_id: term.billing_term_id,
      discount: "3",
    });
    expect(document.billTerm(term.billing_term_id)).toMatchObject({
      cutoffDay: 25,
      dueDay: 15,
      discountDays: 5,
      discount: money(3n),
      dueDays: null,
    });
  });

  it("validates employee credit-card account types and currency updates", () => {
    const { document, bankGuid } = buildFixture();
    const card = toolCreateAccount(
      document,
      visibleRows(document),
      ACCOUNT_TYPES,
      "USD",
      { name: "Company Card", type: "CREDIT" },
    );
    expect(() =>
      toolCreateEmployee(document, "USD", {
        username: "badcard",
        ccard_account_id: bankGuid,
      }),
    ).toThrow(/credit card or liability/);
    const employee = toolCreateEmployee(document, "USD", {
      username: "goodcard",
      employee_number: "E-100",
      ccard_account_id: card.account_id,
    });
    expect(document.employee(employee.employee_id)).toMatchObject({
      employeeId: "E-100",
      ccardGuid: card.account_id,
      currency: { space: "CURRENCY", id: "USD" },
    });
    toolUpdateEmployee(document, {
      employee_id: employee.employee_id,
      currency: "EUR",
      ccard_account_id: null,
    });
    expect(document.employee(employee.employee_id)).toMatchObject({
      ccardGuid: null,
      currency: { space: "CURRENCY", id: "EUR" },
    });
  });

  it("creates, updates and posts scheduled formulas with memo and action", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    const created = toolCreateScheduledTransaction(
      document,
      visibleRows(document),
      "USD",
      {
        name: "Formula rent",
        description: "Formula rent",
        start: "2026-03-01",
        period_type: "month",
        splits: [
          {
            account_id: rentGuid,
            amount: "1",
            formula: "100/3",
            memo: "Rent memo",
            action: "Rent",
          },
          {
            account_id: bankGuid,
            amount: "-1",
            formula: "100/3",
            memo: "Bank memo",
            action: "Withdraw",
          },
        ],
      },
    );
    expect(
      document.scheduledTransaction(created.scheduled_transaction_id)
        ?.templateSplits[0],
    ).toMatchObject({
      formula: "100/3",
      memo: "Rent memo",
      action: "Rent",
    });
    const updated = toolUpdateScheduledTransaction(
      document,
      {
        scheduled_transaction_id: created.scheduled_transaction_id,
        splits: [
          {
            account_id: rentGuid,
            amount: "1",
            formula: "100/4",
            memo: "Updated memo",
            action: "Rent",
          },
          {
            account_id: bankGuid,
            amount: "-1",
            formula: "100/4",
            memo: "Bank memo",
            action: "Withdraw",
          },
        ],
      },
      visibleRows(document),
    );
    expect(updated.template_splits[0]).toMatchObject({
      formula: "100/4",
      amount: "25.00",
      memo: "Updated memo",
      action: "Rent",
    });
    const posted = toolApproveScheduledInstance(document, {
      scheduled_transaction_id: created.scheduled_transaction_id,
      date: "2026-03-01",
    });
    const transaction = document.transaction(posted.transaction_id);
    expect(transaction?.splits[0]).toMatchObject({
      memo: "Updated memo",
      action: "Rent",
      value: money(25n),
    });
    expect(transaction?.splits[1]).toMatchObject({
      memo: "Bank memo",
      action: "Withdraw",
      value: money(-25n),
    });
  });
});
