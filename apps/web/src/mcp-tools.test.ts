// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from "node:fs";
import {
  GncXmlDocument,
  type Money,
  money,
  newGuid,
  parseDecimal,
  TEMPLATE_IDS,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  MCP_TOOL_DEFINITIONS,
  toolBalanceSheet,
  toolFindAccount,
  toolGetAccountBalance,
  toolGetBudget,
  toolGetStatement,
  toolIncomeStatement,
  toolListAccounts,
  toolListBooks,
  toolListBudgets,
  toolListPrices,
  toolListScheduledTransactions,
  toolListStatements,
  toolSearchTransactions,
  toolTrialBalance,
} from "./mcp-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };

interface Fixture {
  readonly document: GncXmlDocument;
  readonly bankGuid: string;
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
  return { document, bankGuid: bank.guid, salesGuid: sales.guid, rentGuid: rent.guid };
}

function visibleRows(document: GncXmlDocument) {
  return document
    .accounts()
    .filter((account) => account.type !== "ROOT")
    .map((account) => ({ guid: account.guid, account_type: account.type }));
}

function reportAccounts(document: GncXmlDocument) {
  return document
    .accounts()
    .filter((account) => account.type !== "ROOT")
    .map((account) => ({
      guid: account.guid,
      name: account.name,
      account_type: account.type,
    }));
}

/** Mirrors `Book`'s private `accountBalanceTotals` helper in `book.ts`. */
function accountBalanceTotals(
  document: GncXmlDocument,
  accounts: ReadonlyArray<{ guid: string }>,
  asOf?: string,
): Map<string, Money> {
  const totals = new Map<string, Money>();
  for (const account of accounts) {
    totals.set(account.guid, document.accountBalanceAsOf(account.guid, asOf));
  }
  return totals;
}

describe("toolListAccounts / toolFindAccount", () => {
  it("lists every visible account with its full path", () => {
    const { document } = buildFixture();
    const { accounts } = toolListAccounts(document, visibleRows(document), {});
    expect(accounts.map((a) => a.path).sort()).toEqual(["Checking", "Rent", "Sales"]);
  });

  it("filters by type", () => {
    const { document } = buildFixture();
    const { accounts } = toolListAccounts(document, visibleRows(document), {
      type: "EXPENSE",
    });
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.name).toBe("Rent");
  });

  it("returns an empty list for a book with no visible accounts", () => {
    const { accounts } = toolListAccounts(
      GncXmlDocument.parse(
        writeGnuCashXml({
          bookGuid: "a".repeat(32),
          currencyCode: "USD",
          fraction: 100,
          accounts: [],
          transactions: [],
        }),
      ),
      [],
      {},
    );
    expect(accounts).toEqual([]);
  });

  it("find_account matches a case-insensitive substring of name, path or code", () => {
    const { document } = buildFixture();
    expect(
      toolFindAccount(document, visibleRows(document), { query: "check" }).accounts,
    ).toHaveLength(1);
    expect(
      toolFindAccount(document, visibleRows(document), { query: "nonexistent" })
        .accounts,
    ).toEqual([]);
  });
});

describe("toolSearchTransactions", () => {
  it("returns matching transactions with formatted splits", () => {
    const { document } = buildFixture();
    const { transactions } = toolSearchTransactions(document, { query: "invoice" });
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toMatchObject({
      description: "Invoice payment",
      date: "2026-01-05",
      splits: [
        { accountPath: "Checking", amount: "100.00" },
        { accountPath: "Sales", amount: "-100.00" },
      ],
    });
  });

  it("returns an empty list when nothing matches", () => {
    const { document } = buildFixture();
    expect(
      toolSearchTransactions(document, { query: "nonexistent" }).transactions,
    ).toEqual([]);
  });

  it("respects limit", () => {
    const { document } = buildFixture();
    expect(toolSearchTransactions(document, { limit: 1 }).transactions).toHaveLength(1);
  });

  it("filters by amount range and reconcile state like GnuCash Find Transaction", () => {
    const { document, bankGuid } = buildFixture();
    const tx = document.transactions()[0];
    if (!tx) throw new Error("missing fixture transaction");
    const bankSplit = tx.splits.find((split) => split.accountGuid === bankGuid);
    if (!bankSplit) throw new Error("missing bank split");
    document.setSplitReconcileState(tx.guid, bankSplit.guid, "c");

    expect(
      toolSearchTransactions(document, { min_amount: "50.00" }).transactions,
    ).toHaveLength(1);
    expect(
      toolSearchTransactions(document, { max_amount: "50.00" }).transactions.map(
        (row) => row.description,
      ),
    ).toEqual(["February rent"]);
    expect(
      toolSearchTransactions(document, { max_amount: "10.00" }).transactions,
    ).toEqual([]);
    expect(
      toolSearchTransactions(document, {
        min_amount: "50.00",
        max_amount: "150.00",
        reconcile_state: "c",
      }).transactions,
    ).toHaveLength(1);
    expect(
      toolSearchTransactions(document, { reconcile_state: "y" }).transactions,
    ).toEqual([]);
    expect(() => toolSearchTransactions(document, { min_amount: "-5.00" })).toThrow(
      /min_amount/,
    );
    expect(() => toolSearchTransactions(document, { reconcile_state: "x" })).toThrow(
      /reconcile_state/,
    );
  });
});

describe("toolGetAccountBalance", () => {
  it("returns the account's cumulative balance and currency", () => {
    const { document, bankGuid } = buildFixture();
    const result = toolGetAccountBalance(document, { account_id: bankGuid });
    expect(result).toEqual({ account_id: bankGuid, currency: "USD", balance: "80.00" });
  });

  it("throws for an unknown account_id", () => {
    const { document } = buildFixture();
    expect(() =>
      toolGetAccountBalance(document, { account_id: "f".repeat(32) }),
    ).toThrow(/unknown account_id/);
  });
});

describe("report tools", () => {
  it("trial_balance ties out and includes account ids and placeholder flags", () => {
    const { document } = buildFixture();
    const accounts = reportAccounts(document);
    const result = toolTrialBalance(accounts, accountBalanceTotals(document, accounts));
    expect(result.balanced).toBe(true);
    expect(result.totalDebits).toBe("100.00");
    expect(result.rows.find((row) => row.name === "Checking")).toMatchObject({
      account_id: document.accounts().find((a) => a.name === "Checking")?.guid,
      placeholder: false,
    });
  });

  it("balance_sheet balances and returns account rows", () => {
    const { document } = buildFixture();
    const accounts = reportAccounts(document);
    const result = toolBalanceSheet(accounts, accountBalanceTotals(document, accounts));
    expect(result.assets).toBe("80.00");
    expect(result.balanced).toBe(true);
    expect(result.rows).toContainEqual({
      account_id: document.accounts().find((a) => a.name === "Checking")?.guid,
      name: "Checking",
      type: "BANK",
      section: "ASSET",
      depth: 0,
      placeholder: false,
      amount: "80.00",
    });
  });

  it("income_statement nets revenue and expenses", () => {
    const { document } = buildFixture();
    const accounts = reportAccounts(document);
    const result = toolIncomeStatement(
      accounts,
      accountBalanceTotals(document, accounts),
    );
    expect(result).toEqual({
      revenue: "100.00",
      expenses: "20.00",
      netIncome: "80.00",
      rows: [
        {
          account_id: document.accounts().find((a) => a.name === "Sales")?.guid,
          name: "Sales",
          type: "INCOME",
          section: "INCOME",
          depth: 0,
          placeholder: false,
          amount: "100.00",
        },
        {
          account_id: document.accounts().find((a) => a.name === "Rent")?.guid,
          name: "Rent",
          type: "EXPENSE",
          section: "EXPENSE",
          depth: 0,
          placeholder: false,
          amount: "20.00",
        },
      ],
    });
  });

  it("report tools return a balanced, all-zero shape for a book with no postings", () => {
    const empty = toolTrialBalance([], new Map());
    expect(empty).toEqual({
      rows: [],
      totalDebits: "0.00",
      totalCredits: "0.00",
      balanced: true,
    });
  });
});

describe("toolListStatements / toolGetStatement", () => {
  it("lists every statement, shaped and formatted", () => {
    const { document, bankGuid } = buildFixture();
    document.createStatement(
      {
        accountGuid: bankGuid,
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        beginningBalance: money(0n),
        endingBalance: money(10_000n, 100n),
        source: "mcp",
        createdAt: "2026-02-01T00:00:00.000Z",
      },
      newGuid(),
    );
    const { statements } = toolListStatements(document, {});
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatchObject({
      account_id: bankGuid,
      beginning_balance: "0.00",
      ending_balance: "100.00",
    });

    const got = toolGetStatement(document, {
      statement_id: statements[0]?.statement_id ?? "",
    });
    expect(got).toEqual(statements[0]);
  });

  it("returns an empty list when the book has no statements", () => {
    const { document } = buildFixture();
    expect(toolListStatements(document, {}).statements).toEqual([]);
  });

  it("get_statement throws for an unknown statement_id", () => {
    const { document } = buildFixture();
    expect(() => toolGetStatement(document, { statement_id: "f".repeat(32) })).toThrow(
      /unknown statement_id/,
    );
  });
});

describe("toolListBudgets / toolGetBudget", () => {
  it("lists budgets and get_budget reports budgeted vs. actual per period", () => {
    const { document, rentGuid } = buildFixture();
    const budget = document.createBudget(
      {
        name: "2026 household",
        periodCount: 2,
        recurrence: {
          periodType: "month",
          multiplier: 1,
          start: "2026-01-01",
          weekendAdjust: "none",
        },
      },
      newGuid(),
    );
    document.setBudgetAmount(budget.guid, rentGuid, 1, money(2_500n, 100n));

    const { budgets } = toolListBudgets(document);
    expect(budgets).toEqual([
      {
        budget_id: budget.guid,
        name: "2026 household",
        description: "",
        period_count: 2,
        recurrence: budget.recurrence,
        is_default: false,
        notes: [],
      },
    ]);

    const result = toolGetBudget(document, [{ guid: rentGuid }], {
      budget_id: budget.guid,
      account_id: rentGuid,
    });
    expect(result.periods).toHaveLength(2);
    expect(result.accounts).toEqual([
      {
        account_id: rentGuid,
        account_path: "Rent",
        amounts: [
          { period_index: 0, budgeted: null, actual: "0.00", note: null },
          { period_index: 1, budgeted: "25.00", actual: "20.00", note: null },
        ],
      },
    ]);
  });

  it("lists no budgets for a book with none", () => {
    const { document } = buildFixture();
    expect(toolListBudgets(document).budgets).toEqual([]);
  });

  it("get_budget throws for an unknown budget_id", () => {
    const { document } = buildFixture();
    expect(() => toolGetBudget(document, [], { budget_id: "f".repeat(32) })).toThrow(
      /unknown budget_id/,
    );
  });
});

describe("toolListBooks", () => {
  it("shapes every book and marks only the active one", () => {
    const books = [
      {
        id: "b1",
        name: "My book",
        template_id: "personal",
        currency: "USD",
        created_at: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "b2",
        name: "Acme Ltd",
        template_id: "small-business",
        currency: "EUR",
        created_at: "2026-02-01T00:00:00.000Z",
      },
    ];
    expect(toolListBooks(books, "b2")).toEqual({
      books: [
        {
          book_id: "b1",
          name: "My book",
          template_id: "personal",
          template: "Personal",
          currency: "USD",
          created_at: "2026-01-01T00:00:00.000Z",
          active: false,
        },
        {
          book_id: "b2",
          name: "Acme Ltd",
          template_id: "small-business",
          template: "Small business",
          currency: "EUR",
          created_at: "2026-02-01T00:00:00.000Z",
          active: true,
        },
      ],
    });
  });

  it("marks nothing active when the active id matches no book", () => {
    const books = [
      {
        id: "b1",
        name: "My book",
        template_id: "personal",
        currency: "USD",
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ];
    expect(toolListBooks(books, "deleted-book").books[0]?.active).toBe(false);
  });
});

describe("toolListPrices", () => {
  it("lists manual prices, formatted", () => {
    const { document } = buildFixture();
    document.createPrice(
      {
        commodity: { space: "CURRENCY", id: "EUR" },
        currency: USD,
        time: "2026-01-01 00:00:00 +0000",
        type: "last",
        value: money(108n, 100n),
      },
      newGuid(),
    );
    const { prices } = toolListPrices(document);
    expect(prices).toEqual([
      {
        price_id: prices[0]?.price_id,
        commodity: "CURRENCY:EUR",
        currency: "CURRENCY:USD",
        time: "2026-01-01 00:00:00 +0000",
        source: "user:price-editor",
        type: "last",
        value: "1.08",
      },
    ]);
  });

  it("keeps full price precision instead of rounding to cents", () => {
    const { document } = buildFixture();
    document.createPrice(
      {
        commodity: { space: "CURRENCY", id: "EUR" },
        currency: USD,
        time: "2026-01-01 00:00:00 +0000",
        value: parseDecimal("0.000123456789"),
      },
      newGuid(),
    );
    expect(toolListPrices(document).prices[0]?.value).toBe("0.000123456789");
  });

  it("returns an empty list for a book with no prices", () => {
    const { document } = buildFixture();
    expect(toolListPrices(document).prices).toEqual([]);
  });
});

describe("toolListScheduledTransactions", () => {
  it("lists scheduled transactions with their template splits", () => {
    const { document, bankGuid, rentGuid } = buildFixture();
    document.createScheduledTransaction(
      {
        name: "Rent",
        description: "Monthly rent",
        currency: USD,
        enabled: true,
        start: "2026-03-01",
        recurrence: {
          periodType: "month",
          multiplier: 1,
          start: "2026-03-01",
          weekendAdjust: "none",
        },
        templateSplits: [
          { accountGuid: rentGuid, value: money(2_000n, 100n) },
          { accountGuid: bankGuid, value: money(-2_000n, 100n) },
        ],
      },
      {
        scheduledTransaction: newGuid(),
        templateAccount: newGuid(),
        templateTransaction: newGuid(),
        templateSplits: [newGuid(), newGuid()],
        templateRoot: newGuid(),
      },
    );
    const { scheduled_transactions } = toolListScheduledTransactions(document);
    expect(scheduled_transactions).toHaveLength(1);
    expect(scheduled_transactions[0]).toMatchObject({
      name: "Rent",
      enabled: true,
      template_splits: [
        { account_id: rentGuid, account_path: "Rent", amount: "20.00" },
        { account_id: bankGuid, account_path: "Checking", amount: "-20.00" },
      ],
    });
  });

  it("returns an empty list for a book with no scheduled transactions", () => {
    const { document } = buildFixture();
    expect(toolListScheduledTransactions(document).scheduled_transactions).toEqual([]);
  });
});

describe("create_book tool schema stays in sync with the template registry", () => {
  it("offers exactly the template registry's ids, in the registry's own order", () => {
    const createBook = MCP_TOOL_DEFINITIONS.find((tool) => tool.name === "create_book");
    expect(createBook).toBeDefined();
    const templateProperty = createBook?.inputSchema.properties.template as
      | { readonly enum?: readonly string[] }
      | undefined;
    // This is the regression this template audit surfaced: nothing previously
    // asserted that create_book's MCP schema enum and the web UI's template
    // dropdown (apps/web/src/book.ts, both `<select>`s) stay derived from the
    // same TEMPLATE_IDS array rather than a hand-copied list that can drift.
    expect(templateProperty?.enum).toEqual([...TEMPLATE_IDS]);
  });
});

describe("payment tools say what does not happen", () => {
  it.each([
    "pay_invoice",
    "pay_bill",
    "record_prepayment",
    "refund_prepayment",
    "apply_credit",
    "record_interest_payment",
  ])("%s records an entry and moves no money", (name) => {
    const tool = MCP_TOOL_DEFINITIONS.find((candidate) => candidate.name === name);
    expect(tool?.description).toMatch(/^Records /);
    expect(tool?.description).toContain("does not move money");
  });

  it("the OpenAI listing says the same", () => {
    const listing = readFileSync(
      new URL("../../../marketplace/openai/saldima/plugin.json", import.meta.url),
      "utf8",
    );
    expect(listing).toContain("only record entries in the book and do not move money");
  });
});

describe("contract tool names", () => {
  it("never give an app tool the name of a public one", () => {
    // An app calling "delete my account" must never reach a ledger tool.
    const contract = JSON.parse(
      readFileSync(
        new URL("../../../docs/companion/contract/tools.v1.json", import.meta.url),
        "utf8",
      ),
    ) as { tools: Array<{ name: string; visibility: string; status: string }> };
    const live = new Set(MCP_TOOL_DEFINITIONS.map((tool) => tool.name));
    for (const tool of contract.tools) {
      if (tool.visibility === "app") expect(live.has(tool.name), tool.name).toBe(false);
    }
    expect(new Set(MCP_TOOL_DEFINITIONS.map((tool) => tool.name)).size).toBe(
      MCP_TOOL_DEFINITIONS.length,
    );
  });
});

describe("MCP tool titles and annotations", () => {
  it("every tool has a non-empty title, description, and explicit boolean annotations", () => {
    // The one place that states the number outright, so adding or losing a
    // tool is always deliberate. `scripts/docs-parity.test.ts` holds every
    // document to the real count.
    expect(MCP_TOOL_DEFINITIONS).toHaveLength(183);
    const names = new Set<string>();
    for (const tool of MCP_TOOL_DEFINITIONS) {
      expect(names.has(tool.name)).toBe(false);
      names.add(tool.name);
      expect(tool.title.trim().length).toBeGreaterThan(0);
      expect(tool.description.trim().length).toBeGreaterThan(0);
      expect(typeof tool.annotations.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations.openWorldHint).toBe("boolean");
      expect(tool.annotations.openWorldHint, tool.name).toBe(
        tool.name === "fetch_quotes" || tool.name === "sync_bank_links",
      );
      if (tool.annotations.readOnlyHint) {
        expect(tool.annotations.destructiveHint).toBe(false);
      }
    }
    for (const readOnlyName of [
      "list_accounts",
      "find_account",
      "search_transactions",
      "get_transaction",
      "get_account_balance",
      "trial_balance",
      "balance_sheet",
      "income_statement",
      "cash_flow_statement",
      "account_summary",
      "transaction_report",
      "general_ledger",
      "average_balance",
      "sales_tax_summary",
      "business_summary",
      "customer_summary",
      "register_report",
      "budget_income_statement",
      "budget_balance_sheet",
      "chart_report",
      "tax_schedule",
      "list_customers",
      "get_invoice",
      "list_bills",
      "budget_report",
      "reconciliation_report",
      "equity_statement",
      "owner_report",
      "future_scheduled_transactions_summary",
      "convert_money",
    ]) {
      expect(names.has(readOnlyName)).toBe(true);
      expect(
        MCP_TOOL_DEFINITIONS.find((tool) => tool.name === readOnlyName)?.annotations
          .readOnlyHint,
      ).toBe(true);
    }
    for (const writeName of [
      "create_account",
      "update_account",
      "delete_account",
      "close_book",
      "create_transaction",
      "update_transaction",
      "duplicate_transaction",
      "delete_transaction",
      "switch_book",
      "void_transaction",
      "unvoid_transaction",
      "reverse_transaction",
      "update_scheduled_transaction",
      "delete_scheduled_transaction",
      "enable_scheduled_transaction",
      "disable_scheduled_transaction",
      "update_budget",
      "delete_budget",
      "update_price",
      "delete_price",
      "update_statement",
      "delete_statement",
      "create_customer",
      "update_customer",
      "delete_customer",
      "create_vendor",
      "update_vendor",
      "delete_vendor",
      "create_invoice",
      "update_invoice",
      "add_invoice_line",
      "update_invoice_line",
      "delete_invoice_line",
      "post_invoice",
      "unpost_invoice",
      "delete_invoice",
      "create_bill",
      "update_bill",
      "add_bill_line",
      "update_bill_line",
      "delete_bill_line",
      "post_bill",
      "unpost_bill",
      "delete_bill",
      "close_book",
    ]) {
      expect(
        MCP_TOOL_DEFINITIONS.find((tool) => tool.name === writeName)?.annotations
          .readOnlyHint,
      ).toBe(false);
    }
    for (const dryRunToolName of [
      "update_transaction",
      "duplicate_transaction",
      "delete_transaction",
      "void_transaction",
      "unvoid_transaction",
      "reverse_transaction",
      "update_scheduled_transaction",
      "delete_scheduled_transaction",
      "enable_scheduled_transaction",
      "disable_scheduled_transaction",
      "update_account",
      "delete_account",
      "update_budget",
      "delete_budget",
      "update_price",
      "delete_price",
      "update_statement",
      "delete_statement",
      "create_customer",
      "update_customer",
      "delete_customer",
      "create_vendor",
      "update_vendor",
      "delete_vendor",
      "create_invoice",
      "update_invoice",
      "add_invoice_line",
      "update_invoice_line",
      "delete_invoice_line",
      "post_invoice",
      "unpost_invoice",
      "delete_invoice",
      "create_bill",
      "update_bill",
      "add_bill_line",
      "update_bill_line",
      "delete_bill_line",
      "post_bill",
      "unpost_bill",
      "delete_bill",
    ]) {
      expect(
        MCP_TOOL_DEFINITIONS.find((tool) => tool.name === dryRunToolName)?.inputSchema
          .properties.dry_run,
      ).toBeDefined();
    }
  });
});

describe("scheduled transaction write tool metadata", () => {
  it("marks state-changing schedule tools destructive and accurately describes update fields", () => {
    const update = MCP_TOOL_DEFINITIONS.find(
      (tool) => tool.name === "update_scheduled_transaction",
    );
    expect(update?.annotations.destructiveHint).toBe(true);
    expect(update?.inputSchema.properties.description).toBeDefined();
    for (const field of [
      "start",
      "period_type",
      "multiplier",
      "weekend_adjust",
      "end_occurrences",
      "end_date",
      "clear_end",
      "currency",
      "splits",
    ]) {
      expect(update?.inputSchema.properties[field], field).toBeDefined();
    }
    expect(update?.description).toContain("description");
    expect(update?.description).not.toMatch(/not editable|cannot be changed here/i);
    expect(update?.description).toContain("dry_run");
    expect(update?.description).toMatch(/clear_end/i);
    expect(update?.description).toMatch(/splits/i);
    expect(update?.description).toMatch(/already-posted transactions are not changed/i);
    for (const name of [
      "enable_scheduled_transaction",
      "disable_scheduled_transaction",
    ]) {
      expect(
        MCP_TOOL_DEFINITIONS.find((tool) => tool.name === name)?.annotations
          .destructiveHint,
      ).toBe(true);
    }
  });
});

describe("list_prices tool description", () => {
  it("names desktop GnuCash's Tools menu item 'Price Database', not 'Price Editor'", () => {
    // Verified against a real, locally installed GnuCash 5.5: the Tools
    // menu's price tool is literally labelled "Price Database" (the string
    // is present verbatim in /usr/bin/gnucash and in gnucash/ui/
    // gnc-plugin-basic-commands.ui upstream) -- "Price Editor" is a
    // near-miss paraphrase, not GnuCash's real name for this feature.
    const listPrices = MCP_TOOL_DEFINITIONS.find((tool) => tool.name === "list_prices");
    expect(listPrices?.description).toContain("Price Database");
    expect(listPrices?.description).not.toContain("Price Editor");
  });
});
