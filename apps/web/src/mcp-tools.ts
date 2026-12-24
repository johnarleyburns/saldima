// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure, DO-free data-shaping for every MCP read-only tool (see `Book.mcp`'s
 * `tools/call` dispatch in `book.ts`). Each `toolXxx` function takes plain
 * data `Book` already has (the live `GncXmlDocument`, plus whichever of its
 * own private helper outputs -- `visibleAccountRows`, `splitRows`,
 * `budgetableAccountRows` -- the operation needs) and returns the plain
 * object to serialize as the tool's JSON result. No Cloudflare, Hono or
 * Durable Object dependency, so every function here is unit-testable with a
 * `GncXmlDocument` built directly in Node.
 *
 * Field names and tool names deliberately mirror `saldima-mcp`'s own tool
 * surface (see the Phase 2 plan) wherever the underlying operation is the
 * same, minus `book_id` on every tool but `switch_book` -- an MCP OAuth
 * token is scoped to one tenant and, independently of any `book` cookie a
 * human session might hold, to one book of that tenant's own choosing at a
 * time (`list_books`/`switch_book`; see `Book.mcp`'s token lookup in
 * `book.ts`), so there is nothing for a per-call `book_id` argument to add.
 * Money is formatted at this app's fixed 100 (cents) display fraction, the
 * same convention `book.ts` already uses everywhere (`formatMoney(_,
 * 100n)`), rather than resolving each commodity's own fraction.
 */

import {
  ACCOUNT_TYPES,
  addDays,
  addMoney,
  businessDueDate,
  financialCalculator,
  formatDecimal,
  formatMoney,
  formatRational,
  type GncXmlDocument,
  GncXmlError,
  isAssetAccountType,
  isLiabilityAccountType,
  loanRepaymentSchedule,
  type Money,
  money,
  multiplyMoney,
  negateMoney,
  parseDecimal,
  serializeTaxTxf,
  TEMPLATE_IDS,
  templateLabel,
  type XmlBill,
  type XmlBillEntry,
  type XmlCustomer,
  type XmlInvoice,
  type XmlInvoiceEntry,
  type XmlVendor,
} from "@saldima/gnucash";
import { type AccountView, accountPathOrGuid, toAccountView } from "./account-view.ts";
import { budgetChartReport, budgetFlowReport } from "./budget-reports-extra.ts";
import { documentAgingReport, ownerReport } from "./business-reports.ts";
import {
  balanceForecastReport,
  transactionBreakdownReport,
} from "./forecast-reports.ts";
import {
  advancedPortfolioReport,
  ifrsCostBasisReport,
  investmentLotsReport,
  priceScatterReport,
} from "./investment-reports.ts";
import { companionToolDefinitions, frozenOutputSchema } from "./mcp-companion-tools.ts";
import { ToolError } from "./mcp-errors.ts";
import {
  averageBalanceReport,
  type BusinessSummaryKind,
  budgetBalanceSheet,
  budgetIncomeStatement,
  businessSummaryReport,
  type ChartKind,
  type CustomerSummarySort,
  capitalGainsReport,
  cashFlowBarchartReport,
  chartReport,
  customerSummaryReport,
  generalLedgerReport,
  registerReport,
  salesTaxSummaryReport,
} from "./parity-reports.ts";
import {
  type AgingReport,
  budgetReport,
  type EquityStatementReport,
  type EquityStatementRow,
  futureScheduledTransactionsSummary,
  portfolioReport,
  reconciliationReport,
} from "./report-extras.ts";
import {
  customMulticolumnReport,
  dashboardReport,
  generalJournalReport,
  incomeGstStatementReport,
  type PieChartKind,
  pieChartReport,
} from "./report-suite.ts";
import {
  accountSummaryFromTotals,
  balanceSheetFromTotals,
  cashFlowStatement,
  incomeStatementFromTotals,
  type ReportAccount,
  type ReportPeriod,
  type ReportSplit,
  scheduleCReport,
  scheduleEReport,
  transactionReport,
  trialBalanceFromTotals,
} from "./reports.ts";
import { type StatementView, toStatementView } from "./statement-view.ts";
import { searchTransactions } from "./transaction-search.ts";

/** This app's fixed display fraction for every amount an MCP tool returns. */
const FRACTION = 100n;

/** The subset of `Book`'s own `AccountRow` every tool here actually needs. */
export interface AccountRowLike {
  readonly guid: string;
  readonly account_type: string;
  /** GnuCash placeholder accounts only group children and cannot receive postings. */
  readonly placeholder?: boolean;
}

/** The subset of `Book`'s own `BookRow` (one row of `gcw_books`) `toolListBooks` needs. */
export interface BookRowLike {
  readonly id: string;
  readonly name: string;
  readonly template_id: string;
  readonly currency: string;
  readonly created_at: string;
}

export interface McpToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly openWorldHint: boolean;
}

export interface RawMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: {
    readonly type: "object";
    readonly properties: Record<string, Record<string, unknown>>;
    readonly required?: readonly string[];
  };
}

export interface McpToolDefinition extends RawMcpToolDefinition {
  readonly title: string;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly annotations: McpToolAnnotations;
}

function schema(
  properties: Record<string, Record<string, unknown>>,
  required: readonly string[] = [],
): McpToolDefinition["inputSchema"] {
  return required.length > 0
    ? { type: "object", properties, required }
    : { type: "object", properties };
}

const RAW_TOOL_DEFINITIONS = [
  {
    name: "list_accounts",
    description:
      'List every account in the book with its full path (e.g. "Assets:Bank:Checking"), type, code, description, notes, color and currency.',
    inputSchema: schema({
      type: {
        type: "string",
        description:
          "Filter to one GnuCash account type, e.g. BANK, CASH, CHECKING, SAVINGS, STOCK, RECEIVABLE, PAYABLE, LIABILITY, EQUITY, INCOME, EXPENSE, TRADING.",
      },
    }),
  },
  {
    name: "find_account",
    description:
      "Find accounts whose name, path, code, description or notes contains a substring, returning every match (for example checking or groceries).",
    inputSchema: schema(
      {
        query: {
          type: "string",
          description:
            'A substring to match against account name, path or code, e.g. "checking".',
        },
      },
      ["query"],
    ),
  },
  {
    name: "search_transactions",
    description:
      "Search the book's posted transactions by description, check number, notes, split memo, account name, date range, split amount range, reconcile state and/or linked document (like desktop GnuCash's Find Transaction and Transaction Linked Documents view). Returns each transaction's splits with account paths and signed amounts.",
    inputSchema: schema({
      query: {
        type: "string",
        description:
          "Substring to match against description, check number, notes, split memo or account name.",
      },
      account_id: {
        type: "string",
        description:
          "Only transactions touching this account guid; amount and reconcile filters then apply to this account's split (or descendant splits when include_subaccounts is true).",
      },
      include_subaccounts: {
        type: "boolean",
        description:
          "With account_id, include transactions touching descendant accounts too (desktop GnuCash Open Subaccount). Default false.",
      },
      from: { type: "string", description: "Inclusive lower bound, YYYY-MM-DD." },
      to: { type: "string", description: "Inclusive upper bound, YYYY-MM-DD." },
      min_amount: {
        type: "string",
        description:
          "Match a split whose absolute value is at least this decimal amount, e.g. 50.00.",
      },
      max_amount: {
        type: "string",
        description:
          "Match a split whose absolute value is at most this decimal amount, e.g. 500.00.",
      },
      reconcile_state: {
        type: "string",
        enum: ["n", "c", "y", "f"],
        description: 'Match split reconcile state: "n"/"c"/"y"/"f".',
      },
      has_doc_link: {
        type: "boolean",
        description:
          "Only transactions with (true) or without (false) a GnuCash Associate File/Location (doc_link).",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 500,
        description: "Default 50, newest first.",
      },
    }),
  },
  {
    name: "get_transaction",
    description:
      "Read one posted transaction by guid in full: payee/description, date, check number, currency, every split with account, memo, quantity, amount, reconcile state/date and lot, plus doc-link/statement/SimpleFIN/void/reversal metadata.",
    inputSchema: schema(
      {
        transaction_id: {
          type: "string",
          description: "The transaction's guid (see search_transactions).",
        },
      },
      ["transaction_id"],
    ),
  },
  {
    name: "get_account_balance",
    description:
      "Cumulative balance of one account since the book's inception, optionally as of a given date.",
    inputSchema: schema(
      {
        account_id: {
          type: "string",
          description: "The account's guid (see list_accounts or find_account).",
        },
        as_of: {
          type: "string",
          description:
            "Cumulative balance as of this date (YYYY-MM-DD); defaults to all time.",
        },
      },
      ["account_id"],
    ),
  },
  {
    name: "trial_balance",
    description:
      "Desktop GnuCash's Trial Balance report: every nonzero account, debit and credit columns, as of a date.",
    inputSchema: schema({
      as_of: { type: "string", description: "YYYY-MM-DD; defaults to all time." },
      currency: {
        type: "string",
        description:
          "Optional report currency (e.g. USD): convert each account's commodity balance using nearest stored prices.",
      },
    }),
  },
  {
    name: "balance_sheet",
    description:
      "Assets, liabilities, equity and retained earnings as of a single date.",
    inputSchema: schema({
      as_of: {
        type: "string",
        description:
          "YYYY-MM-DD; defaults to now. A balance sheet is always a snapshot, never a range.",
      },
      currency: {
        type: "string",
        description:
          "Optional report currency (e.g. USD): convert each account's commodity balance using nearest stored prices.",
      },
    }),
  },
  {
    name: "income_statement",
    description:
      "Revenue and expenses over a date range (a profit & loss report; always a range, never a snapshot).",
    inputSchema: schema({
      from: {
        type: "string",
        description: "Inclusive lower bound, YYYY-MM-DD; omit for no bound.",
      },
      to: {
        type: "string",
        description: "Inclusive upper bound, YYYY-MM-DD; omit for no bound.",
      },
      currency: {
        type: "string",
        description:
          "Optional report currency (e.g. USD): convert each account's commodity activity using nearest stored prices.",
      },
    }),
  },
  {
    name: "list_lots",
    description:
      "List GnuCash lots (Lots in Account editor): invoice/bill posting lots, credit-note lots and prepayment/overpayment lots with account, title, notes, invoice link and signed current balance. Use open_only to show lots with a remaining balance.",
    inputSchema: schema({
      account_id: { type: "string", description: "Only this account's lots." },
      open_only: {
        type: "boolean",
        description: "Only lots with a non-zero balance. Default false.",
      },
    }),
  },
  {
    name: "update_lot",
    description:
      "Desktop GnuCash's Lots editor: edits a lot's title and/or notes in place, preserving every other slot.",
    inputSchema: schema(
      {
        lot_id: { type: "string", description: "From list_lots." },
        title: { type: "string" },
        notes: { type: "string" },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["lot_id"],
    ),
  },
  {
    name: "create_lot",
    description:
      "Desktop GnuCash's Lots editor: creates a lot on a STOCK/MUTUAL or RECEIVABLE/PAYABLE (or other non-placeholder) account, then link splits with assign_split_lot. Use dry_run to preview.",
    inputSchema: schema(
      {
        account_id: { type: "string", description: "Lot's account guid." },
        title: { type: "string", description: "Optional lot title." },
        notes: { type: "string", description: "Optional lot notes." },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["account_id"],
    ),
  },
  {
    name: "delete_lot",
    description:
      "Desktop GnuCash's Lots editor: deletes an empty lot (refused while any split still references it). Use dry_run to preview.",
    inputSchema: schema(
      {
        lot_id: { type: "string", description: "From list_lots." },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["lot_id"],
    ),
  },
  {
    name: "assign_split_lot",
    description:
      "Desktop GnuCash's Lots editor: links a transaction split to a lot on the same account, or clears the assignment with lot_id null. The lot's account must match the split's account. Use dry_run to preview.",
    inputSchema: schema(
      {
        transaction_id: { type: "string", description: "From search_transactions." },
        split_id: { type: "string", description: "Split guid from get_transaction." },
        lot_id: {
          type: ["string", "null"],
          description: "Lot guid to assign, or null to unlink.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["transaction_id", "split_id", "lot_id"],
    ),
  },
  {
    name: "list_statements",
    description:
      "List recorded statements (Saldima-specific; see the saldima-mcp create_statement tool), optionally filtered to one account.",
    inputSchema: schema({
      account_id: {
        type: "string",
        description:
          "Only this account's statements; omit for every statement in the book.",
      },
    }),
  },
  {
    name: "get_statement",
    description: "One recorded statement by id (Saldima-specific).",
    inputSchema: schema(
      {
        statement_id: {
          type: "string",
          description: "The statement's guid (see list_statements).",
        },
      },
      ["statement_id"],
    ),
  },
  {
    name: "list_budgets",
    description:
      "List budgets (desktop GnuCash's Budgets) in the book. Use get_budget for a budget's amounts.",
    inputSchema: schema({}),
  },
  {
    name: "get_budget",
    description:
      "A budget's periods and, per account, the budgeted amount and the live-computed actual for each period (never stored -- summed from posted transactions each time).",
    inputSchema: schema(
      {
        budget_id: { type: "string", description: "From list_budgets." },
        account_id: {
          type: "string",
          description:
            "Only this account's periods. If omitted, every budgetable account with at least one budgeted period.",
        },
      },
      ["budget_id"],
    ),
  },
  {
    name: "budget_report",
    description:
      "Desktop GnuCash's Budget Report: per-account budgeted amount, live actual and difference for each budget period, plus period and grand totals. Accounts with no budgeted amount and no actual activity are omitted.",
    inputSchema: schema(
      {
        budget_id: { type: "string", description: "From list_budgets." },
      },
      ["budget_id"],
    ),
  },
  {
    name: "budget_flow",
    description:
      "Desktop GnuCash's Budget Flow report: one selected budget period's budgeted and actual amounts for each leaf account, plus totals.",
    inputSchema: schema(
      {
        budget_id: { type: "string", description: "From list_budgets." },
        period_index: {
          type: "integer",
          minimum: 0,
          description: "0-based period index.",
        },
      },
      ["budget_id", "period_index"],
    ),
  },
  {
    name: "budget_chart",
    description:
      "Desktop GnuCash's Budget Chart report data: per-account budgeted vs actual series across budget periods (with cumulative running sums) for charting.",
    inputSchema: schema(
      {
        budget_id: { type: "string", description: "From list_budgets." },
        account_id: { type: "string", description: "Restrict to one account." },
        running_sum: {
          type: "boolean",
          description: "Calculate cumulative series. Default true.",
        },
      },
      ["budget_id"],
    ),
  },
  {
    name: "list_prices",
    description:
      "List the price database (desktop GnuCash's Price Database, Tools menu): manual exchange rates and security prices with full exact rational precision.",
    inputSchema: schema({}),
  },
  {
    name: "list_scheduled_transactions",
    description:
      "List recurring/scheduled transactions (desktop GnuCash's Scheduled Transactions) and their template splits, including formula, memo and action fields.",
    inputSchema: schema({}),
  },
  {
    name: "list_books",
    description:
      'List every book (company) in this workspace -- name, chart-of-accounts template, currency, created date -- and which one is "active": the book this MCP session\'s other tool calls currently operate on. See switch_book to change it.',
    inputSchema: schema({}),
  },
  {
    name: "get_book_options",
    description:
      "Read GnuCash Book Options: Business company details, Saldima invoice print style/footer, trading accounts, read-only day threshold, split-action numbering, default customer/vendor tax tables, Fancy Date Format, tax number, GnuCash Income Tax Identity (tax name/entity type) and per-kind document counters.",
    inputSchema: schema({}),
  },
  {
    name: "create_book",
    description:
      'Create a new book (company) in this workspace -- a separate chart of accounts, ledger and reports from every other book here, the same as GnuCash\'s "New File". Does not switch to it: call switch_book with the returned book_id to start operating on it.',
    inputSchema: schema(
      {
        name: {
          type: "string",
          description: 'The book\'s own name, e.g. "Acme Ltd".',
        },
        template: {
          type: "string",
          enum: [...TEMPLATE_IDS],
          description: 'Starting chart of accounts; defaults to "personal".',
        },
        currency: {
          type: "string",
          description: 'ISO 4217 code, e.g. "USD"; defaults to "USD".',
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate and preview without creating. Default false.",
        },
      },
      ["name"],
    ),
  },
  {
    name: "switch_book",
    description:
      "Switches which book (company) this MCP session's other tool calls operate on, from now until switch_book is called again or the access token expires. Scoped to this access token only -- it never affects a human's book cookie, or any other MCP session's token, even for the same workspace. See list_books for the available book_id values.",
    inputSchema: schema(
      {
        book_id: { type: "string", description: "From list_books." },
      },
      ["book_id"],
    ),
  },
  {
    name: "create_account",
    description: "Create a new account in the book's chart of accounts.",
    inputSchema: schema(
      {
        name: {
          type: "string",
          description: "The account's own name, not its full path.",
        },
        type: {
          type: "string",
          enum: [...ACCOUNT_TYPES],
          description: "GnuCash account type.",
        },
        parent_id: {
          type: "string",
          description: "Parent account's guid; omit to create a top-level account.",
        },
        currency: {
          type: "string",
          description:
            'ISO 4217 code, e.g. "USD"; defaults to the book\'s own currency.',
        },
        commodity_space: {
          type: "string",
          description:
            "Existing commodity namespace (e.g. CURRENCY, NASDAQ) for stocks/funds/foreign currency accounts.",
        },
        commodity_id: {
          type: "string",
          description: "Existing commodity symbol (e.g. USD, ACME).",
        },
        code: { type: "string", description: "Account code / number." },
        description: { type: "string" },
        notes: { type: "string", description: "GnuCash account notes." },
        color: { type: "string", description: "GnuCash account color (optional)." },
        hidden: { type: "boolean", description: "Hide this account from pickers." },
        placeholder: {
          type: "boolean",
          description: "A placeholder account holds no transactions, only children.",
        },
        equity_type: {
          type: ["string", "null"],
          description:
            'GnuCash equity-type slot (e.g. "opening-balance"), or null for none.',
        },
        higher_balance_limit: {
          type: ["string", "null"],
          description:
            "GnuCash 5 higher balance warning limit in the account's commodity, decimal text; null clears.",
        },
        lower_balance_limit: {
          type: ["string", "null"],
          description:
            "GnuCash 5 lower balance warning limit in the account's commodity, decimal text; null clears.",
        },
        balance_limit_includes_subaccounts: {
          type: "boolean",
          description:
            "Whether the balance limits include descendant accounts' balances.",
        },
        auto_interest_transfer: {
          type: "boolean",
          description:
            "GnuCash account Auto interest transfer flag (prompt for interest when reconciling).",
        },
        tax_related: {
          type: "boolean",
          description: "GnuCash income-tax related flag (independent of the tax code).",
        },
        tax_us_code: {
          type: ["string", "null"],
          description: "GnuCash income-tax line code (Schedule C/E), or null for none.",
        },
        tax_us_payer_name_source: {
          type: ["string", "null"],
          description:
            'GnuCash Income Tax Info payer-name-source (often "current" or "parent").',
        },
        tax_us_copy_number: {
          type: ["string", "null"],
          description: "GnuCash Income Tax Info integer copy-number, as text.",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate and preview without saving. Default false.",
        },
      },
      ["name", "type"],
    ),
  },
  {
    name: "create_opening_balance",
    description:
      "Desktop GnuCash's opening-balance helper: posts a balanced \"Opening Balance\" transaction against an account and the per-currency Equity Opening Balances account (creating that equity account with GnuCash's opening-balance equity-type slot if needed). Use dry_run to preview.",
    inputSchema: schema(
      {
        account_id: {
          type: "string",
          description: "The currency account receiving the opening balance.",
        },
        date: { type: "string", description: "Posting date, YYYY-MM-DD." },
        amount: {
          type: "string",
          description:
            'Signed opening balance in the account currency, e.g. "1250.00".',
        },
        description: {
          type: "string",
          description:
            'Optional transaction description; defaults to "Opening Balance".',
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate and preview without saving. Default false.",
        },
      },
      ["account_id", "date", "amount"],
    ),
  },
  {
    name: "check_and_repair",
    description:
      "Desktop GnuCash's Actions -> Check & Repair: finds unbalanced non-void transactions and splits whose account is missing, and (unless dry_run) repairs them by adding a balancing split to Imbalance-<CUR> (creating that top-level bank account if needed) or moving missing-account splits there. Nothing is deleted; existing split GUIDs and metadata are preserved. Scope to one account or its subaccounts with account_id/include_subaccounts.",
    inputSchema: schema({
      account_id: {
        type: "string",
        description: "Restrict check to this account; omit for all accounts.",
      },
      include_subaccounts: {
        type: "boolean",
        description: "With account_id, also check descendants. Default false.",
      },
      dry_run: {
        type: "boolean",
        description: "Preview findings without repairing. Default false.",
      },
    }),
  },
  {
    name: "renumber_subaccounts",
    description:
      "Desktop GnuCash's Edit -> Renumber Subaccounts: rewrites the code of each immediate sub-account as <prefix>-<zero-padded n> in order (default prefix is the parent's code, interval 10, digits 3).",
    inputSchema: schema(
      {
        account_id: { type: "string", description: "Parent account guid." },
        prefix: {
          type: "string",
          description: "Defaults to the parent account's code (or name).",
        },
        interval: {
          type: "integer",
          minimum: 1,
          maximum: 10000,
          description: "Number increment. Default 10.",
        },
        digits: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Zero-pad width. Default 3.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["account_id"],
    ),
  },
  {
    name: "cascade_account_properties",
    description:
      "Desktop GnuCash's Edit -> Cascade Account Values: copies the source account's color, placeholder and hidden settings to all descendants; existing descendant colors are kept unless replace_existing_color is true.",
    inputSchema: schema(
      {
        account_id: { type: "string" },
        properties: {
          type: "array",
          items: { type: "string", enum: ["color", "placeholder", "hidden"] },
          description: "Sections to cascade. Default all three.",
        },
        replace_existing_color: { type: "boolean", description: "Default false." },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["account_id"],
    ),
  },
  {
    name: "import_accounts",
    description:
      "Desktop GnuCash's File -> Import -> Import Accounts from CSV: accepts GnuCash's account-tree CSV columns (Type, Full Account Name, Account Name, Code, Description, Color, Notes, Symbol, Namespace, Hidden, Tax Info, Placeholder). Additive: existing paths are skipped, missing commodities/accounts are created.",
    inputSchema: schema(
      {
        csv: { type: "string", description: "CSV text, including header row." },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["csv"],
    ),
  },
  {
    name: "import_prices",
    description:
      "Desktop GnuCash's File -> Import -> Import Prices from CSV: reads Date, Namespace, Symbol, Currency, Price (optional Type and Source), creating missing commodities and skipping exact duplicates.",
    inputSchema: schema(
      {
        csv: { type: "string", description: "CSV text with header row." },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["csv"],
    ),
  },
  {
    name: "import_customers_vendors",
    description:
      "Desktop GnuCash's File -> Import -> Import Customers and Vendors from CSV: creates customers or vendors additively from contact/address/shipping/terms/tax/discount/credit-limit columns; existing ids/names are skipped.",
    inputSchema: schema(
      {
        kind: { type: "string", enum: ["customer", "vendor"] },
        csv: { type: "string", description: "CSV text with header row." },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["kind", "csv"],
    ),
  },
  {
    name: "update_book_options",
    description:
      "Update GnuCash Book Options: Business company details and Saldima invoice print style/footer, Accounts trading accounts, enforced read-only day threshold and split-action numbering, default customer/vendor tax tables, Fancy Date Format, tax number, GnuCash Income Tax Identity (tax name/entity type) and per-kind document counters. Omitted fields stay unchanged; null clears an entry. Use dry_run to preview.",
    inputSchema: schema({
      company_name: { type: ["string", "null"] },
      company_address: { type: ["string", "null"] },
      company_id: { type: ["string", "null"] },
      company_phone: { type: ["string", "null"] },
      company_fax: { type: ["string", "null"] },
      company_website_url: { type: ["string", "null"] },
      company_email: { type: ["string", "null"] },
      company_contact_person: { type: ["string", "null"] },
      invoice_style: {
        type: ["string", "null"],
        enum: ["classic", "compact", "formal", "tax", "receipt", null],
      },
      invoice_footer: { type: ["string", "null"] },
      use_trading_accounts: { type: "boolean" },
      auto_read_only_days: { type: "integer", minimum: 0, maximum: 3650 },
      use_split_action_for_number: { type: "boolean" },
      default_customer_tax_table_id: { type: ["string", "null"] },
      default_vendor_tax_table_id: { type: ["string", "null"] },
      fancy_date_format: {
        type: "string",
        enum: ["us", "uk", "ce", "iso", "locale", "utc", "custom"],
      },
      fancy_date_months: { type: "string", enum: ["number", "abbrev", "name"] },
      fancy_date_years: { type: "boolean" },
      fancy_date_custom: { type: "string" },
      tax_number: { type: ["string", "null"] },
      tax_name: {
        type: ["string", "null"],
        description:
          "GnuCash Income Tax Identity name (tax_US/name); null/empty clears.",
      },
      tax_type: {
        type: ["string", "null"],
        enum: ["F1040", "F1065", "F1120", "F1120S", "Other", null],
        description:
          "GnuCash Income Tax Identity entity type (tax_US/type); null/empty clears.",
      },
      counters: {
        type: "object",
        description:
          "Per-document counter value and printf-style format by kind (customer, vendor, employee, invoice, bill, expenseVoucher, job, order).",
        additionalProperties: {
          type: "object",
          properties: {
            value: { type: "integer", minimum: 0, maximum: 999999999 },
            format: { type: "string" },
          },
        },
      },
      dry_run: {
        type: "boolean",
        description: "If true, validate and preview without saving. Default false.",
      },
    }),
  },
  {
    name: "record_interest_payment",
    description:
      "Records an interest payment (desktop GnuCash's Reconcile -> Enter Interest Payment) as a balanced transaction between a bank/credit account and an income/expense account. It does not move money. Positive amount increases the bank account; negative decreases it.",
    inputSchema: schema(
      {
        account_id: {
          type: "string",
          description: "Bank/credit account being reconciled.",
        },
        other_account_id: { type: "string", description: "Income or expense account." },
        amount: {
          type: "string",
          description: "Signed decimal amount, e.g. 12.34 or -12.34.",
        },
        date: { type: "string", description: "YYYY-MM-DD." },
        num: { type: "string" },
        description: { type: "string", description: 'Defaults to "Interest Payment".' },
        memo: { type: "string" },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["account_id", "other_account_id", "amount", "date"],
    ),
  },
  {
    name: "create_transaction",
    description:
      "Post a new transaction (e.g. a bank statement or credit card line item) to the book, including optional check number, currency, notes and GnuCash Associate File/Location (doc_link). Splits must balance to zero; if you aren't sure of an account, call find_account first rather than guessing.",
    inputSchema: schema(
      {
        date: { type: "string", description: "Posting date, YYYY-MM-DD." },
        description: {
          type: "string",
          description:
            "The transaction's payee/description line, e.g. \"Trader Joe's\".",
        },
        currency: {
          type: "string",
          description: "ISO 4217 code; defaults to the book's own currency.",
        },
        num: { type: "string", description: "Check or reference number." },
        notes: { type: "string", description: "Transaction notes." },
        doc_link: {
          type: ["string", "null"],
          description:
            'GnuCash Associate File/Location (`assoc_uri`, e.g. "https://example.com/receipt.pdf" or a relative path), or null for none.',
        },
        splits: {
          type: "array",
          minItems: 2,
          description:
            "At least two splits whose amounts sum to zero in the transaction's currency.",
          items: {
            type: "object",
            properties: {
              account_id: {
                type: "string",
                description: "The account's guid (see list_accounts or find_account).",
              },
              amount: {
                type: "string",
                description:
                  'Signed decimal amount in the transaction\'s currency, e.g. "-42.50" or "42.50".',
              },
              memo: { type: "string" },
              action: {
                type: "string",
                description:
                  "Optional GnuCash split action/type, e.g. Buy, Sell, Fee or Withdrawal.",
              },
              quantity: {
                type: "string",
                description:
                  "Optional quantity in the account's own commodity (e.g. 6 shares or 1000 EUR); defaults to the signed amount.",
              },
            },
            required: ["account_id", "amount"],
          },
        },
        dry_run: {
          type: "boolean",
          description:
            "If true, validate the splits balance and return a preview without saving. Default false. Use this first when unsure, then call again with dry_run omitted once confirmed.",
        },
      },
      ["date", "description", "splits"],
    ),
  },
  {
    name: "update_transaction",
    description:
      "Edit an existing transaction's date, description, currency, check number, notes, GnuCash Associate File/Location (doc_link, null clears) and/or splits. Omitted fields keep their current values; splits must balance to zero and preserve the transaction's guid. Voided transactions must be unvoided first. Use dry_run to preview.",
    inputSchema: schema(
      {
        transaction_id: {
          type: "string",
          description: "The transaction's guid (see search_transactions).",
        },
        date: { type: "string", description: "New posting date, YYYY-MM-DD." },
        description: { type: "string", description: "New payee/description." },
        currency: { type: "string", description: "ISO 4217 code, e.g. USD." },
        num: { type: "string", description: "New check or reference number." },
        notes: { type: "string", description: "New transaction notes." },
        doc_link: {
          type: ["string", "null"],
          description:
            "New GnuCash Associate File/Location (`assoc_uri`), or null/empty to clear it.",
        },
        splits: {
          type: "array",
          minItems: 2,
          description:
            "Replacement split set whose signed amounts sum to zero. Existing splits are matched by position so their guids and reconcile/lot metadata are preserved; new positions get fresh guids.",
          items: {
            type: "object",
            properties: {
              account_id: { type: "string", description: "The account's guid." },
              amount: {
                type: "string",
                description: 'Signed decimal amount, e.g. "-42.50".',
              },
              memo: { type: "string" },
              action: {
                type: "string",
                description:
                  "Optional GnuCash split action/type, e.g. Buy, Sell, Fee or Withdrawal.",
              },
              quantity: {
                type: "string",
                description: "Optional quantity in the account's own commodity.",
              },
            },
            required: ["account_id", "amount"],
          },
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate and preview without saving. Default false.",
        },
      },
      ["transaction_id"],
    ),
  },
  {
    name: "duplicate_transaction",
    description:
      "Duplicates an existing posted transaction (desktop GnuCash's Duplicate Transaction) with fresh split guids and the same accounts, amounts, quantities, memos, actions and transaction notes. Optionally overrides date, check number or description; reconcile/lot metadata is cleared so the copy is unreconciled and does not double-apply to a lot. Use dry_run to preview.",
    inputSchema: schema(
      {
        transaction_id: {
          type: "string",
          description: "The transaction to copy (see search_transactions).",
        },
        date: {
          type: "string",
          description: "New posting date, YYYY-MM-DD; defaults to the original date.",
        },
        num: {
          type: "string",
          description: "New check or reference number; defaults to the original num.",
        },
        description: {
          type: "string",
          description: "New description; defaults to the original description.",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate and preview without saving. Default false.",
        },
      },
      ["transaction_id"],
    ),
  },
  {
    name: "delete_transaction",
    description:
      "Deletes one transaction (and its splits) from the ledger. Desktop GnuCash's destructive delete; for audit-friendly removal of posted history prefer void_transaction or reverse_transaction. Use dry_run to preview.",
    inputSchema: schema(
      {
        transaction_id: {
          type: "string",
          description: "The transaction's guid (see search_transactions).",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["transaction_id"],
    ),
  },
  {
    name: "reconcile_split",
    description:
      'Set one split\'s reconcile state ("n"/"c"/"y"/"f"), the same action as checking a row off in GnuCash\'s Reconcile window. "f" freezes a reconciled split so bulk reconcile changes do not alter it.',
    inputSchema: schema(
      {
        transaction_id: {
          type: "string",
          description: "The transaction's guid (see search_transactions).",
        },
        account_id: {
          type: "string",
          description:
            "Which of the transaction's splits to update, by its account guid.",
        },
        state: {
          type: "string",
          enum: ["n", "c", "y", "f"],
          description: '"n" not reconciled, "c" cleared, "y" reconciled, "f" frozen.',
        },
        reconcile_date: {
          type: "string",
          description: 'Required when state is "y" or "f": YYYY-MM-DD.',
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      ["transaction_id", "account_id", "state"],
    ),
  },
  {
    name: "create_statement",
    description:
      "Records a bank/credit-card statement's period and beginning/ending balance against an account (Saldima-specific -- not a real GnuCash concept), so transactions can later be imported under it with import_transaction and reconciled against it with complete_statement_reconciliation.",
    inputSchema: schema(
      {
        account_id: {
          type: "string",
          description:
            "The account this statement belongs to (see list_accounts or find_account).",
        },
        period_start: { type: "string", description: "YYYY-MM-DD." },
        period_end: {
          type: "string",
          description: "YYYY-MM-DD; cannot be before period_start.",
        },
        beginning_balance: {
          type: "string",
          description:
            'The statement\'s beginning balance, a decimal string, e.g. "1234.56".',
        },
        ending_balance: {
          type: "string",
          description:
            'The statement\'s ending balance, a decimal string, e.g. "1200.00".',
        },
        source: {
          type: "string",
          description: 'Free text, e.g. a filename; defaults to "mcp".',
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      [
        "account_id",
        "period_start",
        "period_end",
        "beginning_balance",
        "ending_balance",
      ],
    ),
  },
  {
    name: "import_transaction",
    description:
      "Posts a transaction from an already-parsed statement line (the MCP client itself extracts the date/description/amounts, e.g. via OCR on a PDF -- this tool does none of that), including optional check number, currency, notes and GnuCash Associate File/Location (doc_link), and tags it as belonging to one statement (see create_statement), the same way create_transaction posts one, so complete_statement_reconciliation can later find every transaction imported under that statement.",
    inputSchema: schema(
      {
        statement_id: {
          type: "string",
          description:
            "Tags the posted transaction as imported under this statement (see create_statement), so complete_statement_reconciliation can later find it.",
        },
        date: { type: "string", description: "Posting date, YYYY-MM-DD." },
        description: {
          type: "string",
          description:
            "The transaction's payee/description line, e.g. \"Trader Joe's\".",
        },
        currency: {
          type: "string",
          description: "ISO 4217 code; defaults to the book's own currency.",
        },
        num: { type: "string", description: "Check or reference number." },
        notes: { type: "string", description: "Transaction notes." },
        doc_link: {
          type: ["string", "null"],
          description:
            "GnuCash Associate File/Location (`assoc_uri`), or null for none.",
        },
        splits: {
          type: "array",
          minItems: 2,
          description:
            "At least two splits whose amounts sum to zero in the transaction's currency.",
          items: {
            type: "object",
            properties: {
              account_id: {
                type: "string",
                description: "The account's guid (see list_accounts or find_account).",
              },
              amount: {
                type: "string",
                description:
                  'Signed decimal amount in the transaction\'s currency, e.g. "-42.50" or "42.50".',
              },
              memo: { type: "string" },
              quantity: {
                type: "string",
                description:
                  "Optional quantity in the account's own commodity (e.g. 6 shares or 1000 EUR); defaults to the signed amount.",
              },
            },
            required: ["account_id", "amount"],
          },
        },
        dry_run: {
          type: "boolean",
          description:
            "If true, validate the splits balance and return a preview without saving or tagging anything. Default false.",
        },
      },
      ["statement_id", "date", "description", "splits"],
    ),
  },
  {
    name: "void_transaction",
    description:
      "Voids a posted transaction the way desktop GnuCash's Void Transaction does: preserves the original splits and values for audit, zeroes their effect on balances and marks the transaction void. Reversible with unvoid_transaction.",
    inputSchema: schema(
      {
        transaction_id: {
          type: "string",
          description: "The transaction's guid (see search_transactions).",
        },
        reason: {
          type: "string",
          description: 'Why this transaction is being voided, e.g. "Entered in error".',
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without voiding. Default false.",
        },
      },
      ["transaction_id", "reason"],
    ),
  },
  {
    name: "unvoid_transaction",
    description:
      "Restores a voided transaction (desktop GnuCash's Unvoid), bringing back its original split values and clearing the void reason/time. Refuses transactions that are not voided.",
    inputSchema: schema(
      {
        transaction_id: {
          type: "string",
          description: "The voided transaction's guid (see search_transactions).",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without changing anything. Default false.",
        },
      },
      ["transaction_id"],
    ),
  },
  {
    name: "reverse_transaction",
    description:
      'Posts a reversing journal entry for a posted transaction, the way desktop GnuCash\'s Reverse Transaction does: clones the transaction with every split amount negated, reconciliation reset to "n", and links the original to the reversal with a reversed-by slot. Both transactions remain posted and net to zero; the original is neither deleted nor voided. Rejects voided transactions.',
    inputSchema: schema(
      {
        transaction_id: {
          type: "string",
          description: "The transaction to reverse (see search_transactions).",
        },
        date: {
          type: "string",
          description:
            "Optional reversal posting date, YYYY-MM-DD; defaults to the original transaction's posted date.",
        },
        description: {
          type: "string",
          description:
            "Optional description for the reversal transaction; defaults to the original description.",
        },
        dry_run: {
          type: "boolean",
          description:
            "If true, build the reversal on a disposable copy and report it without posting. Default false.",
        },
      },
      ["transaction_id"],
    ),
  },
  {
    name: "complete_statement_reconciliation",
    description:
      "Reconciles a recorded statement (see create_statement): if the account's live balance as of the statement's period_end matches the statement's ending_balance exactly, marks the statement account's uncleared splits (frozen f splits are left untouched) reconciled with today's reconcile date and marks the statement reconciled. With include_subaccounts true (desktop GnuCash's Reconcile Include Sub-accounts option), the balance and splits cover the statement account and every descendant account. Falls back to the account family's transactions through period_end when no transaction is tagged to the statement. If the balances don't match, returns the difference and reconciles nothing -- never a partial reconciliation.",
    inputSchema: schema(
      {
        statement_id: {
          type: "string",
          description: "The statement's guid (see list_statements).",
        },
        include_subaccounts: {
          type: "boolean",
          description:
            "Include the statement account's descendant accounts in the balance check and reconciliation. Default false.",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      ["statement_id"],
    ),
  },
  {
    name: "create_budget",
    description:
      "Create a budget (desktop GnuCash's Budgets): a recurrence plus a number of periods. Use set_budget_amount afterward to budget specific accounts.",
    inputSchema: schema(
      {
        name: { type: "string", description: 'A short name, e.g. "2026 household".' },
        description: { type: "string" },
        start: {
          type: "string",
          description: "First period's start date, YYYY-MM-DD.",
        },
        period_type: {
          type: "string",
          enum: [
            "day",
            "week",
            "month",
            "end_of_month",
            "nth_weekday",
            "last_weekday",
            "year",
          ],
          description:
            'How often a period recurs (e.g. "month" for a monthly budget). "once" is not valid for a budget.',
        },
        multiplier: {
          type: "integer",
          minimum: 1,
          description: "Every N periods, e.g. 2 for every 2 weeks. Default 1.",
        },
        weekend_adjust: {
          type: "string",
          enum: ["none", "back", "forward"],
          description: "Default none.",
        },
        period_count: {
          type: "integer",
          minimum: 1,
          description: "Number of periods, e.g. 12 for a year of months.",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      ["name", "start", "period_type", "period_count"],
    ),
  },
  {
    name: "set_budget_amount",
    description:
      "Sets (or, with amount: null, clears) one account's budgeted amount for one period of a budget. An unset period is simply absent -- never a zero -- matching desktop GnuCash.",
    inputSchema: schema(
      {
        budget_id: { type: "string", description: "From list_budgets." },
        account_id: {
          type: "string",
          description: "The account's guid (see list_accounts or find_account).",
        },
        period_index: {
          type: "integer",
          minimum: 0,
          description: "0-based period index (see get_budget).",
        },
        amount: {
          type: ["string", "null"],
          description:
            'A decimal amount, e.g. "500.00", or null to clear this period\'s budgeted amount.',
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      ["budget_id", "account_id", "period_index", "amount"],
    ),
  },
  {
    name: "copy_budget",
    description:
      'Desktop GnuCash Actions -> Budget -> Copy Budget: clones a budget\'s recurrence, description, period count and every account-period amount (not notes) under "Copy of <name>". Use dry_run to preview.',
    inputSchema: schema(
      {
        budget_id: { type: "string", description: "From list_budgets." },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      ["budget_id"],
    ),
  },
  {
    name: "estimate_budget",
    description:
      "Desktop GnuCash Budget window Edit -> Estimate Budget Values: estimates budgeted amounts for selected accounts from past posted transactions (excluding closing entries) for each budget period starting at start_date, or the average across all periods when use_average is true. Defaults to 2 decimal places.",
    inputSchema: schema(
      {
        budget_id: { type: "string", description: "From list_budgets." },
        account_ids: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description: "Accounts to estimate (from list_accounts).",
        },
        start_date: {
          type: "string",
          description:
            "Historical first period's start date, YYYY-MM-DD. Defaults to the budget recurrence start.",
        },
        use_average: {
          type: "boolean",
          description:
            "Average the whole run over all periods instead of per-period history. Default false.",
        },
        round_digits: {
          type: "integer",
          minimum: 0,
          maximum: 8,
          description:
            "Decimal places to round to (GnuCash Digits to round). Default 2.",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      ["budget_id", "account_ids"],
    ),
  },
  {
    name: "set_budget_amounts",
    description:
      "Desktop GnuCash Budget window Edit -> All Periods...: applies set, add, multiply or unset to selected accounts across every period of the budget. For multiply, value is a plain factor (e.g. 2).",
    inputSchema: schema(
      {
        budget_id: { type: "string", description: "From list_budgets." },
        account_ids: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description: "Accounts to edit (from list_accounts).",
        },
        mode: {
          type: "string",
          enum: ["set", "add", "multiply", "unset"],
        },
        value: {
          type: "string",
          description:
            "Amount or factor; required for set/add/multiply, omitted for unset.",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      ["budget_id", "account_ids", "mode"],
    ),
  },
  {
    name: "auto_clear_account",
    description:
      "Desktop GnuCash Actions -> Auto clear: finds the unique subset of an account's uncleared splits whose sum, plus already cleared/reconciled/frozen splits, reaches ending_balance, and marks exactly those splits cleared (c). Refuses ambiguous or unreachable balances without changing anything. Use dry_run to preview.",
    inputSchema: schema(
      {
        account_id: {
          type: "string",
          description: "The account guid (see list_accounts or find_account).",
        },
        ending_balance: {
          type: "string",
          description: 'Target ending balance in the account currency, e.g. "1250.00".',
        },
        dry_run: {
          type: "boolean",
          description: "If true, preview without saving. Default false.",
        },
      },
      ["account_id", "ending_balance"],
    ),
  },
  {
    name: "set_budget_note",
    description:
      "Sets (or with note: null clears) desktop GnuCash's Budget Note for one account and period, stored at the real budget KVP path notes/<account-guid>/<period>.",
    inputSchema: schema(
      {
        budget_id: { type: "string", description: "From list_budgets." },
        account_id: { type: "string" },
        period_index: { type: "integer", minimum: 0 },
        note: { type: ["string", "null"] },
        dry_run: { type: "boolean", description: "Preview without saving." },
      },
      ["budget_id", "account_id", "period_index", "note"],
    ),
  },
  {
    name: "set_default_budget",
    description:
      "Sets (or with budget_id: null clears) the book's default budget, stored in GnuCash's real book-level default-budget KVP slot.",
    inputSchema: schema(
      {
        budget_id: { type: ["string", "null"] },
        dry_run: { type: "boolean", description: "Preview without saving." },
      },
      ["budget_id"],
    ),
  },
  {
    name: "fetch_quotes",
    description:
      'Online quote fetching (desktop GnuCash Price Database -> Get Quotes): fetches current security prices for the given ticker symbols from Yahoo Finance\'s public chart endpoint and records them in the Price Database with source "yahoo". Fixed provider URL; symbol-validated; no arbitrary URLs. Use dry_run to fetch and preview without saving.',
    inputSchema: schema(
      {
        symbols: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: { type: "string" },
          description:
            'Ticker symbols such as ["AAPL", "BRK-B"]; stored as commodities in the NASDAQ namespace unless an existing commodity has another space.',
        },
        currency: {
          type: "string",
          description:
            "ISO 4217 currency for the new prices; defaults to the book currency.",
        },
        commodity_space: {
          type: "string",
          description: "Commodity namespace for the symbols; defaults to NASDAQ.",
        },
        dry_run: {
          type: "boolean",
          description:
            "If true, fetch and preview quotes without saving. Default false.",
        },
      },
      ["symbols"],
    ),
  },
  {
    name: "create_price",
    description:
      'Adds a manual price (exchange rate or security price) to the price database; manual prices default to source "user:price-editor". Use fetch_quotes to download current security quotes.',
    inputSchema: schema(
      {
        commodity_space: {
          type: "string",
          description:
            'e.g. "ISO4217" or "CURRENCY" for a currency, "NASDAQ" for a stock.',
        },
        commodity_id: { type: "string", description: 'e.g. "EUR" or "AAPL".' },
        currency_space: {
          type: "string",
          description: "The currency the value is denominated in.",
        },
        currency_id: { type: "string", description: 'e.g. "USD".' },
        time: {
          type: "string",
          description:
            'When this price applies, "YYYY-MM-DD" or a full "YYYY-MM-DD HH:MM:SS +ZZZZ" timestamp.',
        },
        type: { type: "string", description: 'Free text, e.g. "last".' },
        value: {
          type: "string",
          description: 'How much currency per unit of commodity, e.g. "1.08".',
        },
        source: {
          type: "string",
          description:
            'Optional GnuCash price source; defaults to "user:price-editor" (quote fetching records "yahoo").',
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      [
        "commodity_space",
        "commodity_id",
        "currency_space",
        "currency_id",
        "time",
        "value",
      ],
    ),
  },
  {
    name: "convert_money",
    description:
      "Converts an amount between two commodities using the price database's nearest-in-time price (desktop GnuCash's own lookup algorithm, including the reciprocal pair when only one direction is stored). Returns an error -- never a silent 1:1 guess -- when no price exists for that pair; use create_price first.",
    inputSchema: schema(
      {
        amount: {
          type: "string",
          description: 'A decimal amount in the "from" commodity, e.g. "50.00".',
        },
        from_space: { type: "string", description: 'e.g. "ISO4217" or "CURRENCY".' },
        from_id: { type: "string", description: 'e.g. "EUR".' },
        to_space: { type: "string", description: 'e.g. "ISO4217" or "CURRENCY".' },
        to_id: { type: "string", description: 'e.g. "USD".' },
        as_of: {
          type: "string",
          description:
            "Use the price nearest this date, YYYY-MM-DD; defaults to today.",
        },
      },
      ["amount", "from_space", "from_id", "to_space", "to_id"],
    ),
  },
  {
    name: "create_scheduled_transaction",
    description:
      "Create a recurring/scheduled transaction (desktop GnuCash's Scheduled Transactions) that posts automatically or on approval when due.",
    inputSchema: schema(
      {
        name: {
          type: "string",
          description: 'A short name for the schedule, e.g. "Rent".',
        },
        description: {
          type: "string",
          description: "Description each posted transaction will carry.",
        },
        currency: {
          type: "string",
          description: "ISO 4217 code; defaults to the book's own currency.",
        },
        start: { type: "string", description: "First due date, YYYY-MM-DD." },
        period_type: {
          type: "string",
          enum: [
            "once",
            "day",
            "week",
            "month",
            "end_of_month",
            "nth_weekday",
            "last_weekday",
            "year",
          ],
          description:
            '"once" fires only on start. Others repeat every multiplier periods: day/week/month/year, "end_of_month" (always the last day), "nth_weekday"/"last_weekday" (same weekday-of-month as start).',
        },
        multiplier: {
          type: "integer",
          minimum: 1,
          description: "Every N periods, e.g. 2 for every 2 weeks. Default 1.",
        },
        weekend_adjust: {
          type: "string",
          enum: ["none", "back", "forward"],
          description:
            "Move a weekend due date to Friday (back) or Monday (forward). Default none.",
        },
        end_occurrences: {
          type: "integer",
          minimum: 1,
          description: "Stop after this many occurrences.",
        },
        end_date: {
          type: "string",
          description:
            "Stop after this date, YYYY-MM-DD. At most one of end_occurrences/end_date.",
        },
        auto_create: {
          type: "boolean",
          description:
            "Post each due instance automatically with no review. Default false.",
        },
        auto_create_notify: {
          type: "boolean",
          description:
            "Only with auto_create: still flag the posted instance for review.",
        },
        advance_create_days: {
          type: "integer",
          minimum: 0,
          description: "Create this many days before due. Default 0.",
        },
        advance_remind_days: {
          type: "integer",
          minimum: 0,
          description: "Show as a reminder this many days before that. Default 0.",
        },
        splits: {
          type: "array",
          minItems: 2,
          description:
            "The template's splits; must sum to zero in the schedule's currency.",
          items: {
            type: "object",
            properties: {
              account_id: {
                type: "string",
                description: "The account's guid (see list_accounts or find_account).",
              },
              amount: {
                type: "string",
                description:
                  'Signed decimal amount in the schedule\'s currency, e.g. "-42.50" or "42.50".',
              },
              formula: {
                type: "string",
                description:
                  "Optional arithmetic formula evaluated when posting (numbers, + - * / ^, parentheses); its positive magnitude overrides amount while the sign still comes from amount.",
              },
              memo: { type: "string", description: "Optional split memo." },
              action: { type: "string", description: "Optional split action." },
            },
            required: ["account_id", "amount"],
          },
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      ["name", "description", "start", "period_type", "splits"],
    ),
  },
  {
    name: "update_scheduled_transaction",
    description:
      "Updates an existing scheduled transaction in place: name, description, currency, enabled flag, auto-create/notify flags, advance create/remind days, start date, recurrence (period_type, multiplier, weekend_adjust), end condition (end_occurrences, end_date, or clear_end), and template splits (splits replaces the complete split set). Changes are saved immediately and can affect future due instances and automatic postings; use dry_run: true to preview without saving. Already-posted transactions are not changed; previous occurrence history/count is preserved, so recurrence/start changes apply after the last posted or skipped occurrence. end_occurrences is the total occurrence count and is mutually exclusive with end_date and clear_end. Provide at least one field to update.",
    inputSchema: schema(
      {
        scheduled_transaction_id: {
          type: "string",
          description:
            "The scheduled transaction's guid (see list_scheduled_transactions).",
        },
        name: {
          type: "string",
          description: 'A short name for the schedule, e.g. "Rent".',
        },
        description: {
          type: "string",
          description: "Description each future posted transaction will carry.",
        },
        currency: {
          type: "string",
          description: "ISO 4217 code for the schedule's template currency.",
        },
        enabled: {
          type: "boolean",
          description: "Whether this schedule is active.",
        },
        auto_create: {
          type: "boolean",
          description: "Post each due instance automatically with no review.",
        },
        auto_create_notify: {
          type: "boolean",
          description:
            "Only with auto_create: still flag the posted instance for review.",
        },
        advance_create_days: {
          type: "integer",
          minimum: 0,
          description: "Create this many days before due.",
        },
        advance_remind_days: {
          type: "integer",
          minimum: 0,
          description: "Show as a reminder this many days before that.",
        },
        start: {
          type: "string",
          description:
            "New first due/reference date, YYYY-MM-DD; future recurrence instances are calculated from it after the last posted/skipped occurrence.",
        },
        period_type: {
          type: "string",
          enum: [
            "once",
            "day",
            "week",
            "month",
            "end_of_month",
            "nth_weekday",
            "last_weekday",
            "year",
          ],
          description:
            '"once" fires only on start. Others repeat every multiplier periods: day/week/month/year, "end_of_month" (always the last day), "nth_weekday"/"last_weekday" (same weekday-of-month as start).',
        },
        multiplier: {
          type: "integer",
          minimum: 1,
          description: "Every N periods, e.g. 2 for every 2 weeks. Default 1.",
        },
        weekend_adjust: {
          type: "string",
          enum: ["none", "back", "forward"],
          description:
            "Move a weekend due date to Friday (back) or Monday (forward). Default none.",
        },
        end_occurrences: {
          type: "integer",
          minimum: 1,
          description:
            "Total occurrence count across the schedule's lifetime; stops once reached.",
        },
        end_date: {
          type: "string",
          description:
            "Stop after this date, YYYY-MM-DD. At most one of end_occurrences, end_date and clear_end.",
        },
        clear_end: {
          type: "boolean",
          description:
            "Remove any existing occurrence-count or end-date limit so the schedule never ends. Cannot be combined with end_occurrences or end_date.",
        },
        splits: {
          type: "array",
          minItems: 2,
          description:
            "Complete replacement set of template splits; must sum to zero in the schedule's currency.",
          items: {
            type: "object",
            properties: {
              account_id: {
                type: "string",
                description: "The account's guid (see list_accounts or find_account).",
              },
              amount: {
                type: "string",
                description:
                  'Signed decimal amount in the schedule\'s currency, e.g. "-42.50" or "42.50".',
              },
              formula: {
                type: "string",
                description:
                  "Optional arithmetic formula evaluated when posting (numbers, + - * / ^, parentheses); its positive magnitude overrides amount while the sign still comes from amount.",
              },
              memo: { type: "string", description: "Optional split memo." },
              action: { type: "string", description: "Optional split action." },
            },
            required: ["account_id", "amount"],
          },
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      ["scheduled_transaction_id"],
    ),
  },
  {
    name: "delete_scheduled_transaction",
    description:
      "Permanently deletes a scheduled transaction and its template. Transactions it already posted remain untouched; use update_scheduled_transaction to change its settings, recurrence, dates, currency or template splits.",
    inputSchema: schema(
      {
        scheduled_transaction_id: {
          type: "string",
          description:
            "The scheduled transaction's guid (see list_scheduled_transactions).",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without deleting. Default false.",
        },
      },
      ["scheduled_transaction_id"],
    ),
  },
  {
    name: "enable_scheduled_transaction",
    description:
      "Enables a scheduled transaction so due instances are surfaced and (if auto_create is on) posted again.",
    inputSchema: schema(
      {
        scheduled_transaction_id: {
          type: "string",
          description:
            "The scheduled transaction's guid (see list_scheduled_transactions).",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      ["scheduled_transaction_id"],
    ),
  },
  {
    name: "disable_scheduled_transaction",
    description:
      "Disables a scheduled transaction so no further instances are surfaced or posted, preserving its definition and history.",
    inputSchema: schema(
      {
        scheduled_transaction_id: {
          type: "string",
          description:
            "The scheduled transaction's guid (see list_scheduled_transactions).",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without saving. Default false.",
        },
      },
      ["scheduled_transaction_id"],
    ),
  },
  {
    name: "check_due_scheduled_transactions",
    description:
      'Desktop GnuCash\'s "check on open": finds due scheduled transactions, posting the ones set to auto-create (optionally flagged for review) and returning the rest for manual approve or skip.',
    inputSchema: schema({
      as_of: {
        type: "string",
        description:
          "Check for due instances as of this date, YYYY-MM-DD; defaults to today.",
      },
      dry_run: {
        type: "boolean",
        description:
          "If true, report what would happen without posting anything. Default false.",
      },
    }),
  },
  {
    name: "approve_scheduled_instance",
    description:
      "Posts a due scheduled-transaction instance that needed manual approval (one returned by check_due_scheduled_transactions with needsApproval), the same way desktop GnuCash's review dialog does.",
    inputSchema: schema(
      {
        scheduled_transaction_id: {
          type: "string",
          description: "From check_due_scheduled_transactions.",
        },
        date: {
          type: "string",
          description:
            "The due instance's date, YYYY-MM-DD (from check_due_scheduled_transactions).",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without posting. Default false.",
        },
      },
      ["scheduled_transaction_id", "date"],
    ),
  },
  {
    name: "skip_scheduled_instance",
    description:
      "Skips a due scheduled-transaction instance without posting it. This permanently advances past that instance -- it is never resurfaced later. Use postpone_scheduled_instance to hold it pending instead.",
    inputSchema: schema(
      {
        scheduled_transaction_id: {
          type: "string",
          description: "From check_due_scheduled_transactions.",
        },
        date: {
          type: "string",
          description:
            "The due instance's date, YYYY-MM-DD (from check_due_scheduled_transactions).",
        },
        dry_run: {
          type: "boolean",
          description: "If true, validate without advancing. Default false.",
        },
      },
      ["scheduled_transaction_id", "date"],
    ),
  },
  {
    name: "postpone_scheduled_instance",
    description:
      'Holds a due scheduled-transaction instance in desktop GnuCash\'s "Postponed" Since Last Run state: it is neither posted nor permanently skipped, stays pending and will not auto-post until approved, skipped or postponed again.',
    inputSchema: schema(
      {
        scheduled_transaction_id: { type: "string" },
        date: { type: "string", description: "Due instance date YYYY-MM-DD." },
        dry_run: { type: "boolean", description: "Validate without saving." },
      },
      ["scheduled_transaction_id", "date"],
    ),
  },
  {
    name: "list_customers",
    description:
      "List customers (desktop GnuCash's Customers) in the book, with optional GnuCash Find Customer-style text/active filters.",
    inputSchema: schema({
      query: {
        type: "string",
        description:
          "Case-insensitive match on name, number, email, phone, address name or notes.",
      },
      active: { type: "boolean", description: "Only active/inactive customers." },
    }),
  },
  {
    name: "get_customer",
    description:
      "One customer by customer_id, including contact details and active flag.",
    inputSchema: schema(
      { customer_id: { type: "string", description: "From list_customers." } },
      ["customer_id"],
    ),
  },
  {
    name: "list_vendors",
    description:
      "List vendors (desktop GnuCash's Vendors) in the book, with optional GnuCash Find Vendor-style text/active filters.",
    inputSchema: schema({
      query: {
        type: "string",
        description:
          "Case-insensitive match on name, number, email, phone, address name or notes.",
      },
      active: { type: "boolean", description: "Only active/inactive vendors." },
    }),
  },
  {
    name: "get_vendor",
    description: "One vendor by vendor_id, including contact details and active flag.",
    inputSchema: schema(
      { vendor_id: { type: "string", description: "From list_vendors." } },
      ["vendor_id"],
    ),
  },
  {
    name: "list_invoices",
    description:
      "List customer invoices (desktop GnuCash's Invoices) with customer, dates, posted status and total. Supports GnuCash Find Invoice-style filters by text, customer/job owner, status, and opened-date range. Use get_invoice for line items.",
    inputSchema: schema({
      query: {
        type: "string",
        description: "Case-insensitive match on number, reference, notes or owner.",
      },
      customer_id: {
        type: "string",
        description: "Restrict to one customer/job owner guid.",
      },
      owner_type: { type: "string", enum: ["gncCustomer", "gncJob"] },
      status: { type: "string", enum: ["draft", "posted", "paid", "unpaid"] },
      from: {
        type: "string",
        description: "Inclusive opened-date lower bound, YYYY-MM-DD.",
      },
      to: {
        type: "string",
        description: "Inclusive opened-date upper bound, YYYY-MM-DD.",
      },
    }),
  },
  {
    name: "get_invoice",
    description:
      "One customer invoice by invoice_id, including every line item and posted transaction/account ids.",
    inputSchema: schema(
      { invoice_id: { type: "string", description: "From list_invoices." } },
      ["invoice_id"],
    ),
  },
  {
    name: "list_bills",
    description:
      "List vendor bills (desktop GnuCash's Bills) with vendor, dates, posted status and total. Supports GnuCash Find Bill-style filters by text, vendor/employee/job owner, status, and opened-date range. Use get_bill for line items.",
    inputSchema: schema({
      query: {
        type: "string",
        description: "Case-insensitive match on number, reference, notes or owner.",
      },
      vendor_id: { type: "string", description: "Restrict to one vendor/owner guid." },
      owner_type: { type: "string", enum: ["gncVendor", "gncEmployee", "gncJob"] },
      status: { type: "string", enum: ["draft", "posted", "paid", "unpaid"] },
      from: {
        type: "string",
        description: "Inclusive opened-date lower bound, YYYY-MM-DD.",
      },
      to: {
        type: "string",
        description: "Inclusive opened-date upper bound, YYYY-MM-DD.",
      },
    }),
  },
  {
    name: "get_bill",
    description:
      "One vendor bill by bill_id, including every line item and posted transaction/account ids.",
    inputSchema: schema(
      { bill_id: { type: "string", description: "From list_bills." } },
      ["bill_id"],
    ),
  },
  {
    name: "due_reminders",
    description:
      "Desktop GnuCash's Business -> Customer/Vendor -> Invoices/Bills Due Reminder: posted open invoices and bills whose terms due date is on or before as_of + days_ahead.",
    inputSchema: schema({
      kind: {
        type: "string",
        enum: ["invoice", "bill"],
        description: "Omit for both.",
      },
      as_of: { type: "string", description: "YYYY-MM-DD; defaults to today." },
      days_ahead: {
        type: "integer",
        minimum: 0,
        maximum: 3650,
        description:
          "Look-ahead days. Defaults to the saved Business preference (GnuCash default 7).",
      },
    }),
  },
  {
    name: "cash_flow_statement",
    description:
      "Simplified direct-method cash flow statement over a date range: cash in/out of bank and cash accounts grouped by counter-account, with beginning/ending cash. Transfers between cash accounts are excluded.",
    inputSchema: schema({
      from: { type: "string", description: "Inclusive lower bound, YYYY-MM-DD." },
      to: { type: "string", description: "Inclusive upper bound, YYYY-MM-DD." },
    }),
  },
  {
    name: "account_summary",
    description:
      "The account tree as of a date: each account's own balance and rolled-up total including descendants, plus totals by account type.",
    inputSchema: schema({
      as_of: { type: "string", description: "YYYY-MM-DD; defaults to all time." },
      currency: {
        type: "string",
        description:
          "Optional report currency (e.g. USD): convert each account's commodity balance using nearest stored prices.",
      },
    }),
  },
  {
    name: "transaction_report",
    description:
      "Every split in a date range, oldest first: general-ledger shape with all accounts, or register shape with a running balance when account_id is given. Closing entries and voided transactions are excluded by default, matching desktop GnuCash.",
    inputSchema: schema({
      from: { type: "string", description: "Inclusive lower bound, YYYY-MM-DD." },
      to: { type: "string", description: "Inclusive upper bound, YYYY-MM-DD." },
      account_id: {
        type: "string",
        description: "Restrict to one account's splits and include a running balance.",
      },
      include_closing: {
        type: "boolean",
        description: "Include closing-entry transactions. Default false.",
      },
      include_voided: {
        type: "boolean",
        description: "Include voided transactions. Default false.",
      },
      currency: {
        type: "string",
        description:
          "Optional report currency (e.g. USD): convert each split from its transaction currency using nearest stored prices.",
      },
    }),
  },
  {
    name: "general_ledger",
    description:
      "Desktop GnuCash's General Ledger report: every account grouped with opening balance, in-period postings (debit/credit/running balance/transfer account) and ending balance; optional account and date range, excluding closing/voided entries by default.",
    inputSchema: schema({
      from: { type: "string", description: "Inclusive lower bound, YYYY-MM-DD." },
      to: { type: "string", description: "Inclusive upper bound, YYYY-MM-DD." },
      account_id: { type: "string", description: "Restrict to one account guid." },
      include_closing: { type: "boolean", description: "Include closing entries." },
      include_voided: { type: "boolean", description: "Include voided entries." },
    }),
  },
  {
    name: "average_balance",
    description:
      "Desktop GnuCash's Average Balance report: time-weighted average daily balance per account over the inclusive from..to range, with opening and ending balances.",
    inputSchema: schema(
      {
        from: { type: "string", description: "Inclusive start date, YYYY-MM-DD." },
        to: { type: "string", description: "Inclusive end date, YYYY-MM-DD." },
        account_id: { type: "string", description: "Restrict to one account guid." },
      },
      ["from", "to"],
    ),
  },
  {
    name: "sales_tax_summary",
    description:
      "GST/VAT/sales-tax summary of posted invoices, credit notes, bills and vouchers: taxable sales/purchases and collected/paid tax per tax table and tax account, with net tax payable.",
    inputSchema: schema({
      from: { type: "string", description: "Inclusive lower bound, YYYY-MM-DD." },
      to: { type: "string", description: "Inclusive upper bound, YYYY-MM-DD." },
    }),
  },
  {
    name: "business_summary",
    description:
      "Saldima's per-owner document summary report: posted documents, totals, paid and outstanding amounts per customer, vendor, employee or job (from real GnuCash lots) over an optional date range.",
    inputSchema: schema(
      {
        kind: {
          type: "string",
          enum: ["customer", "vendor", "employee", "job"],
        },
        from: { type: "string", description: "Inclusive lower bound, YYYY-MM-DD." },
        to: { type: "string", description: "Inclusive upper bound, YYYY-MM-DD." },
      },
      ["kind"],
    ),
  },
  {
    name: "customer_summary",
    description:
      "Desktop GnuCash's Customer Summary report: profit, markup percentage, sales and expense per customer (and No Customer) over selected income/expense accounts, attributed through posted invoices and their jobs/chargeback owners. Closing entries excluded.",
    inputSchema: schema({
      from: { type: "string", description: "Inclusive lower bound, YYYY-MM-DD." },
      to: { type: "string", description: "Inclusive upper bound, YYYY-MM-DD." },
      income_account_ids: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional INCOME account guids to include; defaults every INCOME account.",
      },
      expense_account_ids: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional EXPENSE account guids to include; defaults every EXPENSE account.",
      },
      include_inactive: {
        type: "boolean",
        description: "Include customers marked inactive. Default false.",
      },
      include_zero_lines: {
        type: "boolean",
        description: "Include customers with zero activity. Default false.",
      },
      sort_by: {
        type: "string",
        enum: ["customer", "profit", "markup", "sales", "expense"],
        description: "Sort column; default customer name.",
      },
      sort_descending: {
        type: "boolean",
        description: "Sort descending. Default false.",
      },
      show_expense: {
        type: "boolean",
        description: "Return the expense column. Default true.",
      },
    }),
  },
  {
    name: "register_report",
    description:
      "Desktop GnuCash's Register (Account Report) report: one account's postings for a date range with check number, description, memo, transfer account, reconcile state, signed amount and cumulative running balance including prior activity as opening balance.",
    inputSchema: schema(
      {
        account_id: {
          type: "string",
          description: "Account guid (see list_accounts or find_account).",
        },
        from: { type: "string", description: "Inclusive start date, YYYY-MM-DD." },
        to: { type: "string", description: "Inclusive end date, YYYY-MM-DD." },
        include_closing: {
          type: "boolean",
          description: "Include Close Book closing entries. Default true.",
        },
        include_voided: {
          type: "boolean",
          description: "Include voided transactions. Default false.",
        },
      },
      ["account_id"],
    ),
  },
  {
    name: "budget_income_statement",
    description:
      "Desktop GnuCash's Budget Income Statement: budgeted vs actual revenue, expenses and net income across the budget's periods, with variance rows per income/expense account.",
    inputSchema: schema(
      { budget_id: { type: "string", description: "From list_budgets." } },
      ["budget_id"],
    ),
  },
  {
    name: "budget_balance_sheet",
    description:
      "Desktop GnuCash's Budget Balance Sheet: budgeted vs actual assets, liabilities and equity across the budget's periods with variance rows and balance checks.",
    inputSchema: schema(
      { budget_id: { type: "string", description: "From list_budgets." } },
      ["budget_id"],
    ),
  },
  {
    name: "capital_gains",
    description:
      "Lot-based Capital Gains report over Stock/Mutual Fund accounts: per lot, acquired/sold/remaining share quantities, average-cost basis of units sold, sale proceeds and realized gain/loss over an optional date range.",
    inputSchema: schema({
      from: { type: "string", description: "Inclusive start date, YYYY-MM-DD." },
      to: { type: "string", description: "Inclusive end date, YYYY-MM-DD." },
    }),
  },
  {
    name: "stock_split",
    description:
      "Records a GnuCash-style stock split (or reverse split when ratio < 1) on a Stock/Mutual Fund account: zero-value stock-split share-quantity splits for each open lot, leaving cost basis and value unchanged.",
    inputSchema: schema(
      {
        account_id: { type: "string", description: "STOCK or MUTUAL account guid." },
        date: { type: "string", description: "YYYY-MM-DD." },
        ratio: {
          type: "string",
          description:
            'Share ratio as a decimal, e.g. "2" for 2-for-1 or "0.5" for 1-for-2.',
        },
        description: { type: "string" },
        currency: { type: "string", description: "Defaults to book currency." },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["account_id", "date", "ratio"],
    ),
  },
  {
    name: "post_trading_exchange",
    description:
      "Posts a multi-commodity exchange through GnuCash-style Trading accounts: four balanced, commodity-cancelling splits (From, To, and one Trading account per commodity, auto-created under Trading/<namespace>/<symbol> if needed).",
    inputSchema: schema(
      {
        from_account_id: {
          type: "string",
          description: "Account sending value/shares.",
        },
        to_account_id: {
          type: "string",
          description: "Account receiving value/shares.",
        },
        from_amount: {
          type: "string",
          description: "Decimal quantity in the From account's commodity.",
        },
        to_amount: {
          type: "string",
          description: "Decimal quantity in the To account's commodity.",
        },
        value: {
          type: "string",
          description:
            "Optional total exchange value in book currency; inferred when one side is the book currency or a stored price converts it.",
        },
        date: { type: "string", description: "YYYY-MM-DD." },
        description: { type: "string" },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["from_account_id", "to_account_id", "from_amount", "to_amount", "date"],
    ),
  },
  {
    name: "chart_report",
    description:
      "Desktop GnuCash's built-in charts: monthly series (income, expense, assets, liabilities, net-worth, income-expense, cash-flow, plus net-worth/income-expense barchart and linechart variants), GnuCash's Cash Flow Barchart (Money In / Money Out / Net Flow per month), income/expenses by day of week (series or pie), and pie charts (assets, liabilities, security, income, expense).",
    inputSchema: schema(
      {
        kind: {
          type: "string",
          enum: [
            "income",
            "expense",
            "assets",
            "liabilities",
            "net-worth",
            "income-expense",
            "cash-flow",
            "income-by-weekday",
            "expense-by-weekday",
            "net-worth-barchart",
            "net-worth-linechart",
            "income-expense-barchart",
            "income-expense-linechart",
            "cash-flow-barchart",
            "assets-pie",
            "liabilities-pie",
            "security-pie",
            "income-pie",
            "expense-pie",
            "income-by-weekday-pie",
            "expense-by-weekday-pie",
          ],
        },
        from: { type: "string", description: "Inclusive start date, YYYY-MM-DD." },
        to: { type: "string", description: "Inclusive end date, YYYY-MM-DD." },
        as_of: {
          type: "string",
          description: "As-of date for point-in-time pie charts.",
        },
      },
      ["kind", "from", "to"],
    ),
  },
  {
    name: "reconciliation_report",
    description:
      "Desktop GnuCash's Reconciliation Report: with account_id, that account's splits with running/cleared/reconciled balances; without it, a per-account cleared/reconciled/uncleared summary through as_of.",
    inputSchema: schema({
      account_id: {
        type: "string",
        description: "Restrict the detailed report to one account guid.",
      },
      as_of: {
        type: "string",
        description: "YYYY-MM-DD inclusive upper bound; omit for all time.",
      },
    }),
  },
  {
    name: "equity_statement",
    description:
      "Desktop GnuCash's Equity Statement: each equity account's opening balance, contributions, withdrawals, closing/other transfers and ending balance, plus retained earnings reconciling period net income with cumulative income/expense balances. Defaults to year-to-date.",
    inputSchema: schema(
      {
        from: { type: "string", description: "Inclusive start date YYYY-MM-DD." },
        to: { type: "string", description: "Inclusive end date YYYY-MM-DD." },
      },
      [],
    ),
  },
  {
    name: "future_scheduled_transactions_summary",
    description:
      "Desktop GnuCash's Future Scheduled Transactions Summary: every enabled scheduled transaction occurrence between from and to (defaults today through one year from today), expanded from recurrence, with template splits and totals by account.",
    inputSchema: schema({
      from: {
        type: "string",
        description: "Inclusive lower bound YYYY-MM-DD; defaults to today.",
      },
      to: {
        type: "string",
        description:
          "Inclusive upper bound YYYY-MM-DD; defaults to one year from today.",
      },
    }),
  },
  {
    name: "tax_schedule",
    description:
      "IRS Schedule C (profit or loss from business) or Schedule E (supplemental income and loss) reshaped from tax-line-mapped income/expense accounts, optionally with a Qualified Joint Venture split on Schedule C. Not tax advice.",
    inputSchema: schema(
      {
        schedule: {
          type: "string",
          enum: ["C", "E"],
          description: "Which IRS schedule to produce.",
        },
        from: { type: "string", description: "Inclusive lower bound, YYYY-MM-DD." },
        to: { type: "string", description: "Inclusive upper bound, YYYY-MM-DD." },
        qjv: {
          type: "boolean",
          description: "Schedule C only: split every line between two filers.",
        },
        filer_a_percent: {
          type: "string",
          description: "Percentage for Filer A when qjv is true; defaults to 50.",
        },
        filer_a: {
          type: "string",
          description: "Label for Filer A; defaults to Filer A.",
        },
        filer_b: {
          type: "string",
          description: "Label for Filer B; defaults to Filer B.",
        },
      },
      ["schedule"],
    ),
  },
  {
    name: "update_account",
    description:
      "Updates an existing account in place: name, type, parent, code, description, notes, color, hidden/placeholder flags, equity-type, GnuCash 5 balance limits (with include-subaccounts), auto-interest flag, and GnuCash Income Tax Info fields (tax-related flag, tax-US code, payer-name-source and copy-number). Use dry_run to preview without saving.",
    inputSchema: schema(
      {
        account_id: { type: "string", description: "From list_accounts/find_account." },
        name: { type: "string", description: "New account name (not full path)." },
        type: {
          type: "string",
          enum: [...ACCOUNT_TYPES],
          description: "GnuCash account type.",
        },
        parent_id: {
          type: ["string", "null"],
          description: "New parent account guid, or null for top-level.",
        },
        code: { type: "string", description: "Account code/number." },
        description: { type: "string", description: "Account description." },
        notes: {
          type: ["string", "null"],
          description: "GnuCash account notes; null or empty clears.",
        },
        color: {
          type: ["string", "null"],
          description: "GnuCash account color; null or empty clears.",
        },
        hidden: { type: "boolean", description: "Hide this account in pickers." },
        placeholder: {
          type: "boolean",
          description: "Placeholder accounts group children and hold no postings.",
        },
        equity_type: {
          type: ["string", "null"],
          description:
            'GnuCash equity-type slot (e.g. "opening-balance"), or null to clear.',
        },
        higher_balance_limit: {
          type: ["string", "null"],
          description:
            "GnuCash 5 higher balance warning limit, decimal text; null clears.",
        },
        lower_balance_limit: {
          type: ["string", "null"],
          description:
            "GnuCash 5 lower balance warning limit, decimal text; null clears.",
        },
        balance_limit_includes_subaccounts: {
          type: "boolean",
          description: "Whether balance limits include descendant accounts' balances.",
        },
        auto_interest_transfer: {
          type: "boolean",
          description: "GnuCash account Auto interest transfer flag.",
        },
        tax_related: {
          type: "boolean",
          description: "GnuCash income-tax related flag.",
        },
        tax_us_code: {
          type: ["string", "null"],
          description:
            "GnuCash tax-US code (e.g. N293 or any N#### catalogue code) for Schedule C/E, or null to clear.",
        },
        tax_us_payer_name_source: {
          type: ["string", "null"],
          description:
            'GnuCash Income Tax Info payer-name-source (often "current" or "parent"), or null to clear.',
        },
        tax_us_copy_number: {
          type: ["string", "null"],
          description: "GnuCash Income Tax Info integer copy-number, or null to clear.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["account_id"],
    ),
  },
  {
    name: "delete_account",
    description:
      "Deletes an empty account (no children and no transaction splits). Refuses accounts still referenced by children or postings.",
    inputSchema: schema(
      {
        account_id: { type: "string", description: "From list_accounts/find_account." },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["account_id"],
    ),
  },
  {
    name: "close_book",
    description:
      "Desktop GnuCash's Close Book tool: posts closing transactions dated `date` that zero every income account into the chosen income equity account and every expense account into the chosen expense equity account (one transaction per type/currency), marked with GnuCash's book_closing slot. Does not delete accounts or transactions; use dry_run to preview without saving.",
    inputSchema: schema(
      {
        date: { type: "string", description: "Closing date YYYY-MM-DD." },
        income_equity_account_id: {
          type: "string",
          description: "Equity account to receive income-account closing balances.",
        },
        expense_equity_account_id: {
          type: "string",
          description: "Equity account to receive expense-account closing balances.",
        },
        description: {
          type: "string",
          description:
            'Closing transaction description; defaults to "Closing Entries".',
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["date", "income_equity_account_id", "expense_equity_account_id"],
    ),
  },
  {
    name: "update_budget",
    description:
      "Updates a budget's name, description, period count or recurrence (start, period type, multiplier, weekend adjustment) in place. Use dry_run to preview without saving.",
    inputSchema: schema(
      {
        budget_id: { type: "string", description: "From list_budgets." },
        name: { type: "string" },
        description: { type: "string" },
        period_count: { type: "integer", minimum: 1 },
        start: { type: "string", description: "First period start date, YYYY-MM-DD." },
        period_type: {
          type: "string",
          enum: [
            "day",
            "week",
            "month",
            "end_of_month",
            "nth_weekday",
            "last_weekday",
            "year",
          ],
          description: "How often each budget period recurs.",
        },
        multiplier: {
          type: "integer",
          minimum: 1,
          description: "Every N periods. Default 1.",
        },
        weekend_adjust: {
          type: "string",
          enum: ["none", "back", "forward"],
          description: "Weekend boundary adjustment. Default none.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["budget_id"],
    ),
  },
  {
    name: "delete_budget",
    description: "Deletes a budget and its budgeted amounts.",
    inputSchema: schema(
      {
        budget_id: { type: "string", description: "From list_budgets." },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["budget_id"],
    ),
  },
  {
    name: "update_price",
    description:
      "Updates a price entry's time, type or value. Commodity and currency pairs are fixed; create a new price for a different pair.",
    inputSchema: schema(
      {
        price_id: { type: "string", description: "From list_prices." },
        time: { type: "string", description: "YYYY-MM-DD or full GnuCash timestamp." },
        type: {
          type: "string",
          description: "Price type (last/bid/ask/nav/...); empty clears it.",
        },
        value: { type: "string", description: "Decimal price value." },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["price_id"],
    ),
  },
  {
    name: "delete_price",
    description: "Deletes one price entry from the price database.",
    inputSchema: schema(
      {
        price_id: { type: "string", description: "From list_prices." },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["price_id"],
    ),
  },
  {
    name: "update_statement",
    description:
      "Updates a recorded statement's period, balances, source or reconciled timestamp (null clears reconciled status).",
    inputSchema: schema(
      {
        statement_id: { type: "string", description: "From list_statements." },
        period_start: { type: "string", description: "YYYY-MM-DD." },
        period_end: { type: "string", description: "YYYY-MM-DD." },
        beginning_balance: { type: "string", description: "Decimal amount." },
        ending_balance: { type: "string", description: "Decimal amount." },
        source: { type: "string" },
        reconciled_at: {
          type: ["string", "null"],
          description: "ISO timestamp, or null to mark not reconciled.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["statement_id"],
    ),
  },
  {
    name: "delete_statement",
    description:
      "Deletes one recorded statement; transactions and their reconciled states stay untouched.",
    inputSchema: schema(
      {
        statement_id: { type: "string", description: "From list_statements." },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["statement_id"],
    ),
  },
  {
    name: "create_customer",
    description:
      "Creates a customer (GnuCash Customer) for invoices, including address/shipping fields, billing terms, tax-included override/tax table, discount percentage and credit limit.",
    inputSchema: schema(
      {
        name: { type: "string" },
        customer_number: { type: "string" },
        address_name: { type: "string" },
        address_line1: { type: "string" },
        address_line2: { type: "string" },
        address_line3: { type: "string" },
        address_line4: { type: "string" },
        phone: { type: "string" },
        fax: { type: "string" },
        email: { type: "string" },
        shipping_address_name: { type: "string" },
        shipping_address_line1: { type: "string" },
        shipping_address_line2: { type: "string" },
        shipping_address_line3: { type: "string" },
        shipping_address_line4: { type: "string" },
        shipping_phone: { type: "string" },
        shipping_fax: { type: "string" },
        shipping_email: { type: "string" },
        notes: { type: "string" },
        active: { type: "boolean", description: "Active customer flag. Default true." },
        currency: {
          type: "string",
          description: "ISO 4217 code; defaults to book currency.",
        },
        terms_id: {
          type: ["string", "null"],
          description: "Billing-terms guid, or null for none.",
        },
        tax_included: {
          type: "string",
          enum: ["YES", "NO", "USEGLOBAL"],
          description: "Tax-included override. Default USEGLOBAL.",
        },
        tax_override: { type: "boolean" },
        tax_table_id: {
          type: ["string", "null"],
          description: "Tax-table guid for this customer, or null for none.",
        },
        discount: {
          type: "string",
          description: 'Discount percentage, e.g. "5" for 5%.',
        },
        credit_limit: {
          type: "string",
          description: 'Credit limit amount, e.g. "1000.00".',
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["name"],
    ),
  },
  {
    name: "update_customer",
    description:
      "Updates a customer's contact/address/shipping details, number, currency, terms, tax-included override/tax table, discount, credit limit, notes or active flag.",
    inputSchema: schema(
      {
        customer_id: { type: "string", description: "From list_customers." },
        name: { type: "string" },
        customer_number: { type: "string" },
        address_name: { type: "string" },
        address_line1: { type: "string" },
        address_line2: { type: "string" },
        address_line3: { type: "string" },
        address_line4: { type: "string" },
        phone: { type: "string" },
        fax: { type: "string" },
        email: { type: "string" },
        shipping_address_name: { type: "string" },
        shipping_address_line1: { type: "string" },
        shipping_address_line2: { type: "string" },
        shipping_address_line3: { type: "string" },
        shipping_address_line4: { type: "string" },
        shipping_phone: { type: "string" },
        shipping_fax: { type: "string" },
        shipping_email: { type: "string" },
        notes: { type: "string" },
        currency: {
          type: "string",
          description: "ISO 4217 code for this customer's invoices.",
        },
        active: { type: "boolean" },
        terms_id: {
          type: ["string", "null"],
          description: "Billing-terms guid, or null to clear.",
        },
        tax_included: {
          type: "string",
          enum: ["YES", "NO", "USEGLOBAL"],
        },
        tax_override: { type: "boolean" },
        tax_table_id: {
          type: ["string", "null"],
          description: "Tax-table guid, or null to clear.",
        },
        discount: { type: "string", description: "Discount percentage." },
        credit_limit: { type: "string", description: "Credit limit amount." },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["customer_id"],
    ),
  },
  {
    name: "delete_customer",
    description: "Deletes a customer with no invoices.",
    inputSchema: schema(
      {
        customer_id: { type: "string", description: "From list_customers." },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["customer_id"],
    ),
  },
  {
    name: "create_vendor",
    description:
      "Creates a vendor (GnuCash Vendor) for bills, including address fields, billing terms, tax-included override and tax table.",
    inputSchema: schema(
      {
        name: { type: "string" },
        vendor_number: { type: "string" },
        address_name: { type: "string" },
        address_line1: { type: "string" },
        address_line2: { type: "string" },
        address_line3: { type: "string" },
        address_line4: { type: "string" },
        phone: { type: "string" },
        fax: { type: "string" },
        email: { type: "string" },
        notes: { type: "string" },
        active: { type: "boolean", description: "Active vendor flag. Default true." },
        currency: {
          type: "string",
          description: "ISO 4217 code; defaults to book currency.",
        },
        terms_id: {
          type: ["string", "null"],
          description: "Billing-terms guid, or null for none.",
        },
        tax_included: {
          type: "string",
          enum: ["YES", "NO", "USEGLOBAL"],
        },
        tax_override: { type: "boolean" },
        tax_table_id: { type: ["string", "null"] },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["name"],
    ),
  },
  {
    name: "update_vendor",
    description:
      "Updates a vendor's contact/address details, number, currency, terms, tax-included override/tax table, notes or active flag.",
    inputSchema: schema(
      {
        vendor_id: { type: "string", description: "From list_vendors." },
        name: { type: "string" },
        vendor_number: { type: "string" },
        address_name: { type: "string" },
        address_line1: { type: "string" },
        address_line2: { type: "string" },
        address_line3: { type: "string" },
        address_line4: { type: "string" },
        phone: { type: "string" },
        fax: { type: "string" },
        email: { type: "string" },
        notes: { type: "string" },
        currency: {
          type: "string",
          description: "ISO 4217 code for this vendor's bills.",
        },
        active: { type: "boolean" },
        terms_id: { type: ["string", "null"] },
        tax_included: {
          type: "string",
          enum: ["YES", "NO", "USEGLOBAL"],
        },
        tax_override: { type: "boolean" },
        tax_table_id: { type: ["string", "null"] },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["vendor_id"],
    ),
  },
  {
    name: "delete_vendor",
    description: "Deletes a vendor with no bills.",
    inputSchema: schema(
      {
        vendor_id: { type: "string", description: "From list_vendors." },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["vendor_id"],
    ),
  },
  {
    name: "create_invoice",
    description:
      "Creates a draft customer invoice or customer credit note (GnuCash Invoice) for a customer or customer job, with optional active flag, GnuCash Document Link (`assoc_uri`) and default chargeback project/amount.",
    inputSchema: schema(
      {
        customer_id: {
          type: "string",
          description: "Customer guid, or job guid when owner_type is gncJob.",
        },
        owner_type: {
          type: "string",
          enum: ["gncCustomer", "gncJob"],
          description: "Document owner type. Default gncCustomer.",
        },
        credit_note: {
          type: "boolean",
          description: "Create as a credit note (reverses posting signs).",
        },
        invoice_number: { type: "string" },
        date_opened: { type: "string", description: "YYYY-MM-DD." },
        notes: { type: "string" },
        terms_id: {
          type: ["string", "null"],
          description: "Billing-terms guid, or null for none.",
        },
        billing_id: { type: "string", description: "Customer reference / PO." },
        currency: {
          type: "string",
          description: "ISO 4217 code; defaults to book currency.",
        },
        active: {
          type: "boolean",
          description: "Active invoice flag (GnuCash invoice header). Default true.",
        },
        doc_link: {
          type: ["string", "null"],
          description:
            "GnuCash Associate File/Location (`assoc_uri`) linked document for this invoice, or null for none.",
        },
        chargeback_owner_type: {
          type: "string",
          enum: ["gncCustomer", "gncJob"],
          description: "Default chargeback project owner type.",
        },
        chargeback_owner_id: {
          type: ["string", "null"],
          description: "Customer or job guid for the default chargeback project.",
        },
        charge_amount: {
          type: ["string", "null"],
          description: "Additional amount to charge (GnuCash charge-amt), e.g. 12.50.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["customer_id", "date_opened"],
    ),
  },
  {
    name: "update_invoice",
    description:
      "Updates a draft invoice's header fields (number, owner, opened date, notes, billing terms, reference/PO, credit-note flag, active flag, document link, default chargeback project/amount). Omitted fields keep their current values; posted invoices are immutable. Use dry_run to preview.",
    inputSchema: schema(
      {
        invoice_id: { type: "string", description: "From list_invoices." },
        invoice_number: { type: "string" },
        customer_id: {
          type: "string",
          description: "Customer or job guid matching owner_type.",
        },
        owner_type: {
          type: "string",
          enum: ["gncCustomer", "gncJob"],
        },
        credit_note: { type: "boolean" },
        date_opened: { type: "string", description: "YYYY-MM-DD." },
        notes: { type: "string" },
        terms_id: {
          type: ["string", "null"],
          description: "Billing-terms guid, or null to clear.",
        },
        billing_id: { type: "string", description: "Customer reference / PO." },
        currency: {
          type: "string",
          description: "ISO 4217 document currency, e.g. USD or EUR.",
        },
        active: { type: "boolean", description: "Active invoice flag." },
        doc_link: {
          type: ["string", "null"],
          description:
            "GnuCash Associate File/Location (`assoc_uri`) linked document, or null to clear.",
        },
        chargeback_owner_type: {
          type: ["string", "null"],
          enum: ["gncCustomer", "gncJob", null],
        },
        chargeback_owner_id: { type: ["string", "null"] },
        charge_amount: { type: ["string", "null"] },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["invoice_id"],
    ),
  },
  {
    name: "add_invoice_line",
    description:
      "Adds a line item to a draft invoice (quantity × unit_price credited to an income account), with optional GnuCash line action/notes, tax table/taxable/tax-included pricing and percent/amount discount. Posted invoices cannot be edited.",
    inputSchema: schema(
      {
        invoice_id: { type: "string", description: "From list_invoices." },
        date: { type: "string", description: "YYYY-MM-DD." },
        description: { type: "string" },
        action: {
          type: "string",
          description: "GnuCash invoice line Action (optional).",
        },
        notes: {
          type: "string",
          description: "GnuCash invoice line Notes (optional).",
        },
        quantity: { type: "string", description: "Decimal quantity, e.g. 1 or 1.5." },
        unit_price: { type: "string", description: "Decimal unit price, e.g. 250.00." },
        income_account_id: { type: "string", description: "Income account guid." },
        tax_table_id: {
          type: ["string", "null"],
          description:
            "Tax-table guid to apply (see list_tax_tables), or null for none.",
        },
        taxable: {
          type: "boolean",
          description: "Whether this line is subject to its tax table.",
        },
        tax_included: {
          type: "boolean",
          description: "True when the unit price already includes tax.",
        },
        discount: {
          type: "string",
          description:
            'Discount percent (e.g. "10") or amount (e.g. "5.00"), default 0.',
        },
        discount_type: {
          type: "string",
          enum: ["PERCENT", "AMOUNT"],
          description:
            "Whether discount is a percentage or fixed amount. Default PERCENT.",
        },
        discount_how: {
          type: "string",
          enum: ["PRETAX", "POSTTAX"],
          description:
            "Apply discount before (PRETAX) or after (POSTTAX) tax. Default PRETAX.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      [
        "invoice_id",
        "date",
        "description",
        "quantity",
        "unit_price",
        "income_account_id",
      ],
    ),
  },
  {
    name: "update_invoice_line",
    description:
      "Updates a draft invoice line's description, action, notes, date, quantity, unit price, income account, tax table/taxable/tax-included pricing or discount. Omitted fields keep their current values; posted invoices are immutable. Use dry_run to preview.",
    inputSchema: schema(
      {
        invoice_id: { type: "string", description: "From list_invoices." },
        line_id: { type: "string", description: "From get_invoice." },
        date: { type: "string", description: "YYYY-MM-DD." },
        description: { type: "string" },
        action: { type: "string", description: "GnuCash invoice line Action." },
        notes: { type: "string", description: "GnuCash invoice line Notes." },
        quantity: { type: "string", description: "Decimal quantity, e.g. 1 or 1.5." },
        unit_price: { type: "string", description: "Decimal unit price, e.g. 250.00." },
        income_account_id: { type: "string", description: "Income account guid." },
        tax_table_id: {
          type: ["string", "null"],
          description:
            "Tax-table guid to apply (see list_tax_tables), or null for none.",
        },
        taxable: {
          type: "boolean",
          description: "Whether this line is subject to its tax table.",
        },
        tax_included: {
          type: "boolean",
          description: "True when the unit price already includes tax.",
        },
        discount: {
          type: "string",
          description:
            'Discount percent (e.g. "10") or amount (e.g. "5.00"), default 0.',
        },
        discount_type: {
          type: "string",
          enum: ["PERCENT", "AMOUNT"],
          description:
            "Whether discount is a percentage or fixed amount. Default PERCENT.",
        },
        discount_how: {
          type: "string",
          enum: ["PRETAX", "POSTTAX"],
          description:
            "Apply discount before (PRETAX) or after (POSTTAX) tax. Default PRETAX.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["invoice_id", "line_id"],
    ),
  },
  {
    name: "delete_invoice_line",
    description: "Removes one line item from a draft invoice.",
    inputSchema: schema(
      {
        invoice_id: { type: "string" },
        line_id: { type: "string", description: "From get_invoice." },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["invoice_id", "line_id"],
    ),
  },
  {
    name: "post_invoice",
    description:
      "Posts a draft invoice to the ledger: debits the receivable account for the total, credits each line's income account, and marks the invoice posted. One-way. Same-account lines accumulate into one split by default (GnuCash Post Invoice option; override with accumulate_splits).",
    inputSchema: schema(
      {
        invoice_id: { type: "string" },
        receivable_account_id: {
          type: "string",
          description: "RECEIVABLE account in the invoice currency to debit.",
        },
        posted_date: { type: "string", description: "YYYY-MM-DD; defaults to today." },
        accumulate_splits: {
          type: "boolean",
          description:
            "Accumulate multiple lines posting to the same account into one split (GnuCash Post Invoice option). Defaults to the saved Business preference (true).",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without posting. Default false.",
        },
      },
      ["invoice_id", "receivable_account_id"],
    ),
  },
  {
    name: "unpost_invoice",
    description:
      "Reverses a posted invoice's posting transaction and lot and returns it to an editable draft. Refused when payments or credits have been applied to its lot. Lines and invoice identity are preserved.",
    inputSchema: schema(
      {
        invoice_id: { type: "string" },
        dry_run: {
          type: "boolean",
          description: "Preview without unposting. Default false.",
        },
      },
      ["invoice_id"],
    ),
  },
  {
    name: "delete_invoice",
    description:
      "Deletes a draft invoice and its lines; posted invoices cannot be deleted.",
    inputSchema: schema(
      {
        invoice_id: { type: "string" },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["invoice_id"],
    ),
  },
  {
    name: "create_bill",
    description:
      "Creates a draft vendor bill, employee expense voucher or vendor job bill, or a vendor credit note, with optional active flag, GnuCash Document Link and chargeback project/amount.",
    inputSchema: schema(
      {
        vendor_id: {
          type: "string",
          description:
            "Vendor guid, employee guid or vendor-owned job guid matching owner_type.",
        },
        owner_type: {
          type: "string",
          enum: ["gncVendor", "gncEmployee", "gncJob"],
          description: "Document owner type. Default gncVendor.",
        },
        credit_note: {
          type: "boolean",
          description: "Create as a vendor credit note (reverses posting signs).",
        },
        bill_number: { type: "string" },
        date_opened: { type: "string", description: "YYYY-MM-DD." },
        notes: { type: "string" },
        terms_id: {
          type: ["string", "null"],
          description: "Billing-terms guid, or null for none.",
        },
        billing_id: { type: "string", description: "Vendor reference / PO." },
        currency: {
          type: "string",
          description: "ISO 4217 code; defaults to book currency.",
        },
        chargeback_owner_type: { type: "string", enum: ["gncCustomer", "gncJob"] },
        chargeback_owner_id: {
          type: ["string", "null"],
          description: "Customer or job guid this bill is a chargeback project for.",
        },
        charge_amount: { type: ["string", "null"] },
        active: {
          type: "boolean",
          description: "Active bill flag (GnuCash invoice header). Default true.",
        },
        doc_link: {
          type: ["string", "null"],
          description:
            "GnuCash Associate File/Location (`assoc_uri`) linked document for this bill, or null for none.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["vendor_id", "date_opened"],
    ),
  },
  {
    name: "update_bill",
    description:
      "Updates a draft bill's header fields (number, owner, opened date, notes, billing terms, reference/PO, credit-note flag, active flag, document link). Omitted fields keep their current values; posted bills are immutable. Use dry_run to preview.",
    inputSchema: schema(
      {
        bill_id: { type: "string", description: "From list_bills." },
        bill_number: { type: "string" },
        vendor_id: { type: "string", description: "Vendor/employee/job guid." },
        owner_type: {
          type: "string",
          enum: ["gncVendor", "gncEmployee", "gncJob"],
        },
        credit_note: { type: "boolean" },
        date_opened: { type: "string", description: "YYYY-MM-DD." },
        notes: { type: "string" },
        terms_id: {
          type: ["string", "null"],
          description: "Billing-terms guid, or null to clear.",
        },
        billing_id: { type: "string", description: "Vendor reference / PO." },
        currency: {
          type: "string",
          description: "ISO 4217 document currency, e.g. USD or EUR.",
        },
        chargeback_owner_type: {
          type: ["string", "null"],
          enum: ["gncCustomer", "gncJob", null],
        },
        chargeback_owner_id: { type: ["string", "null"] },
        charge_amount: { type: ["string", "null"] },
        active: { type: "boolean", description: "Active bill flag." },
        doc_link: {
          type: ["string", "null"],
          description:
            "GnuCash Associate File/Location (`assoc_uri`) linked document, or null to clear.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["bill_id"],
    ),
  },
  {
    name: "add_bill_line",
    description:
      "Adds a line item to a draft bill (quantity × unit_price debited to an expense account), with optional GnuCash line action/notes/payment type, tax table/taxable/tax-included pricing and percent/amount discount. Posted bills cannot be edited.",
    inputSchema: schema(
      {
        bill_id: { type: "string", description: "From list_bills." },
        date: { type: "string", description: "YYYY-MM-DD." },
        description: { type: "string" },
        action: {
          type: "string",
          description: "GnuCash bill line Action (optional).",
        },
        notes: {
          type: "string",
          description: "GnuCash bill line Notes (optional).",
        },
        payment_type: {
          type: ["string", "null"],
          enum: ["CASH", "CARD", null],
          description: "GnuCash bill line Payment type (CASH or CARD), or null.",
        },
        quantity: { type: "string", description: "Decimal quantity, e.g. 1 or 1.5." },
        unit_price: { type: "string", description: "Decimal unit price, e.g. 250.00." },
        expense_account_id: { type: "string", description: "Expense account guid." },
        billable: {
          type: "boolean",
          description: "Mark this line billable to a customer/job.",
        },
        bill_to_owner_type: { type: "string", enum: ["gncCustomer", "gncJob"] },
        bill_to_owner_id: { type: ["string", "null"] },
        tax_table_id: {
          type: ["string", "null"],
          description:
            "Tax-table guid to apply (see list_tax_tables), or null for none.",
        },
        taxable: {
          type: "boolean",
          description: "Whether this line is subject to its tax table.",
        },
        tax_included: {
          type: "boolean",
          description: "True when the unit price already includes tax.",
        },
        discount: {
          type: "string",
          description:
            'Discount percent (e.g. "10") or amount (e.g. "5.00"), default 0.',
        },
        discount_type: {
          type: "string",
          enum: ["PERCENT", "AMOUNT"],
          description:
            "Whether discount is a percentage or fixed amount. Default PERCENT.",
        },
        discount_how: {
          type: "string",
          enum: ["PRETAX", "POSTTAX"],
          description:
            "Apply discount before (PRETAX) or after (POSTTAX) tax. Default PRETAX.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      [
        "bill_id",
        "date",
        "description",
        "quantity",
        "unit_price",
        "expense_account_id",
      ],
    ),
  },
  {
    name: "update_bill_line",
    description:
      "Updates a draft bill line's description, action, notes, payment type, date, quantity, unit price, expense account, tax table/taxable/tax-included pricing or discount. Omitted fields keep their current values; posted bills are immutable. Use dry_run to preview.",
    inputSchema: schema(
      {
        bill_id: { type: "string", description: "From list_bills." },
        line_id: { type: "string", description: "From get_bill." },
        date: { type: "string", description: "YYYY-MM-DD." },
        description: { type: "string" },
        action: { type: "string", description: "GnuCash bill line Action." },
        notes: { type: "string", description: "GnuCash bill line Notes." },
        payment_type: {
          type: ["string", "null"],
          enum: ["CASH", "CARD", null],
          description:
            "GnuCash bill line Payment type (CASH or CARD), or null to clear.",
        },
        quantity: { type: "string", description: "Decimal quantity, e.g. 1 or 1.5." },
        unit_price: { type: "string", description: "Decimal unit price, e.g. 250.00." },
        expense_account_id: { type: "string", description: "Expense account guid." },
        billable: { type: "boolean" },
        bill_to_owner_type: {
          type: ["string", "null"],
          enum: ["gncCustomer", "gncJob", null],
        },
        bill_to_owner_id: { type: ["string", "null"] },
        tax_table_id: {
          type: ["string", "null"],
          description:
            "Tax-table guid to apply (see list_tax_tables), or null for none.",
        },
        taxable: {
          type: "boolean",
          description: "Whether this line is subject to its tax table.",
        },
        tax_included: {
          type: "boolean",
          description: "True when the unit price already includes tax.",
        },
        discount: {
          type: "string",
          description:
            'Discount percent (e.g. "10") or amount (e.g. "5.00"), default 0.',
        },
        discount_type: {
          type: "string",
          enum: ["PERCENT", "AMOUNT"],
          description:
            "Whether discount is a percentage or fixed amount. Default PERCENT.",
        },
        discount_how: {
          type: "string",
          enum: ["PRETAX", "POSTTAX"],
          description:
            "Apply discount before (PRETAX) or after (POSTTAX) tax. Default PRETAX.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["bill_id", "line_id"],
    ),
  },
  {
    name: "delete_bill_line",
    description: "Removes one line item from a draft bill.",
    inputSchema: schema(
      {
        bill_id: { type: "string" },
        line_id: { type: "string", description: "From get_bill." },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["bill_id", "line_id"],
    ),
  },
  {
    name: "post_bill",
    description:
      "Posts a draft bill to the ledger: debits each line's expense account, credits the payable account for the total, and marks the bill posted. One-way. Same-account lines accumulate into one split by default (GnuCash Post Bill option; override with accumulate_splits).",
    inputSchema: schema(
      {
        bill_id: { type: "string" },
        payable_account_id: {
          type: "string",
          description: "PAYABLE account in the bill currency to credit.",
        },
        posted_date: { type: "string", description: "YYYY-MM-DD; defaults to today." },
        accumulate_splits: {
          type: "boolean",
          description:
            "Accumulate multiple lines posting to the same account into one split (GnuCash Post Bill option). Defaults to the saved Business preference (true).",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without posting. Default false.",
        },
      },
      ["bill_id", "payable_account_id"],
    ),
  },
  {
    name: "unpost_bill",
    description:
      "Reverses a posted bill/voucher's posting transaction and lot and returns it to an editable draft. Refused when payments or credits have been applied to its lot. Lines and identity are preserved.",
    inputSchema: schema(
      {
        bill_id: { type: "string" },
        dry_run: {
          type: "boolean",
          description: "Preview without unposting. Default false.",
        },
      },
      ["bill_id"],
    ),
  },
  {
    name: "delete_bill",
    description: "Deletes a draft bill and its lines; posted bills cannot be deleted.",
    inputSchema: schema(
      {
        bill_id: { type: "string" },
        dry_run: {
          type: "boolean",
          description: "Preview without deleting. Default false.",
        },
      },
      ["bill_id"],
    ),
  },
  {
    name: "pay_invoice",
    description:
      "Records a payment already received (full or partial) against a posted invoice; it does not move money. Debits the payment account and credits Accounts Receivable with the invoice's GnuCash lot assignment, so aging and the invoice's outstanding balance update. With allow_overpayment true, any excess is held as a new customer prepayment lot shown by list_lots and applicable with apply_credit. Use dry_run to preview without posting.",
    inputSchema: schema(
      {
        invoice_id: { type: "string", description: "From list_invoices." },
        account_id: {
          type: "string",
          description: "Bank/cash/credit account to receive the payment.",
        },
        amount: {
          type: "string",
          description: "Payment amount; defaults to the whole outstanding balance.",
        },
        date: {
          type: "string",
          description: "Payment date YYYY-MM-DD; defaults today.",
        },
        description: { type: "string", description: "Optional description." },
        allow_overpayment: {
          type: "boolean",
          description:
            "Allow paying more than the outstanding balance; excess becomes a customer prepayment lot. Default false.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without posting. Default false.",
        },
      },
      ["invoice_id", "account_id"],
    ),
  },
  {
    name: "record_prepayment",
    description:
      "Records a customer or vendor prepayment; it does not move money. Posts the cash/bank side and a real control-account lot (RECEIVABLE for customer, PAYABLE for vendor) that list_lots shows and apply_credit can apply later.",
    inputSchema: schema(
      {
        kind: { type: "string", enum: ["customer", "vendor"] },
        party_id: { type: "string", description: "Customer or vendor guid." },
        account_id: { type: "string", description: "Cash/bank account guid." },
        control_account_id: {
          type: "string",
          description:
            "RECEIVABLE (customer) or PAYABLE (vendor) control account guid.",
        },
        amount: { type: "string", description: 'Decimal amount, e.g. "100.00".' },
        date: { type: "string", description: "YYYY-MM-DD." },
        description: { type: "string" },
        currency: { type: "string", description: "Defaults to book currency." },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["kind", "party_id", "account_id", "control_account_id", "amount", "date"],
    ),
  },
  {
    name: "apply_credit",
    description:
      "Records applying a posted customer/vendor credit note or a prepayment/overpayment lot to an invoice or bill on the same control account using a zero-net lot transfer transaction, updating both the document outstanding and the credit remaining. It does not move money.",
    inputSchema: schema(
      {
        target_kind: { type: "string", enum: ["invoice", "bill"] },
        target_id: { type: "string", description: "Invoice or bill guid." },
        credit_note_id: {
          type: "string",
          description: "Posted credit note guid (invoice or bill).",
        },
        credit_lot_id: {
          type: "string",
          description: "Prepayment/overpayment lot guid from list_lots.",
        },
        amount: {
          type: "string",
          description: "Decimal amount; defaults to the maximum applicable.",
        },
        date: { type: "string", description: "YYYY-MM-DD." },
        description: { type: "string" },
        currency: { type: "string", description: "Defaults to book currency." },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["target_kind", "target_id", "date"],
    ),
  },
  {
    name: "refund_prepayment",
    description:
      "Records a refund already made of the remaining balance of a customer prepayment/credit lot or vendor prepayment lot through a cash/bank account, zeroing that lot's balance. It does not move money.",
    inputSchema: schema(
      {
        lot_id: { type: "string", description: "Lot guid from list_lots." },
        account_id: { type: "string", description: "Cash/bank account guid." },
        amount: {
          type: "string",
          description: "Decimal amount; defaults to the full remaining balance.",
        },
        date: { type: "string", description: "YYYY-MM-DD." },
        description: { type: "string" },
        currency: { type: "string", description: "Defaults to book currency." },
        dry_run: {
          type: "boolean",
          description: "Preview without saving. Default false.",
        },
      },
      ["lot_id", "account_id", "date"],
    ),
  },
  {
    name: "pay_bill",
    description:
      "Records a payment already made (full or partial) against a posted vendor bill; it does not move money. Debits Accounts Payable with the bill's GnuCash lot assignment and credits the payment account. With allow_overpayment true, any excess becomes a new vendor prepayment lot. Use dry_run to preview without posting.",
    inputSchema: schema(
      {
        bill_id: { type: "string", description: "From list_bills." },
        account_id: {
          type: "string",
          description: "Bank/cash/credit account the payment is made from.",
        },
        amount: {
          type: "string",
          description: "Payment amount; defaults to the whole outstanding balance.",
        },
        date: {
          type: "string",
          description: "Payment date YYYY-MM-DD; defaults today.",
        },
        description: { type: "string", description: "Optional description." },
        allow_overpayment: {
          type: "boolean",
          description:
            "Allow paying more than the outstanding balance; excess becomes a vendor prepayment lot. Default false.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview without posting. Default false.",
        },
      },
      ["bill_id", "account_id"],
    ),
  },
  {
    name: "owner_report",
    description:
      "Desktop GnuCash's Customer/Vendor/Employee/Job Report: one owner's posted invoices or bills and linked payments in date order with a running balance, totals and the same aging summary as aging_report, as of a date.",
    inputSchema: schema(
      {
        kind: {
          type: "string",
          enum: ["customer", "vendor", "employee", "job"],
          description:
            "Report on one customer (invoices/payments), vendor or employee (bills/payments) or job (invoices or bills depending on its owner).",
        },
        owner_id: {
          type: "string",
          description:
            "Customer, vendor, employee or job guid (see the matching list_* tool).",
        },
        as_of: {
          type: "string",
          description: "YYYY-MM-DD; excludes later documents and payments.",
        },
      },
      ["kind", "owner_id", "as_of"],
    ),
  },
  {
    name: "aging_report",
    description:
      "Desktop GnuCash's Receivable/Payable Aging report: every open invoice or bill bucketed as current, 1-30, 31-60, 61-90 and over 90 days past due, with per-document and summary totals.",
    inputSchema: schema(
      {
        kind: {
          type: "string",
          enum: ["receivable", "payable"],
          description: "A/R invoice aging or A/P bill aging.",
        },
        as_of: { type: "string", description: "YYYY-MM-DD; defaults today." },
      },
      ["kind"],
    ),
  },
  {
    name: "portfolio_report",
    description:
      "Portfolio report for Stock and Mutual Fund accounts: units held, book value, nearest stored price, market value and unrealized gain as of a date, using the Price Database (use fetch_quotes to refresh online prices).",
    inputSchema: schema({
      as_of: { type: "string", description: "YYYY-MM-DD; defaults today." },
      currency: {
        type: "string",
        description: "Report currency; defaults book currency.",
      },
    }),
  },
  {
    name: "advanced_portfolio",
    description:
      "Desktop GnuCash's Advanced Portfolio report: per-security units, nearest price, market value, cost basis (average, FIFO or FILO), money in/out, realized/unrealized/total gain, income, brokerage fees, total return and rate of return.",
    inputSchema: schema(
      {
        as_of: { type: "string", description: "As-of date, YYYY-MM-DD." },
        currency: { type: "string", description: "ISO 4217 report currency." },
        basis_method: {
          type: "string",
          enum: ["average", "fifo", "filo"],
          description: "Cost basis method; defaults to average.",
        },
        include_zero_shares: { type: "boolean" },
        include_brokerage: { type: "boolean" },
      },
      ["as_of", "currency"],
    ),
  },
  {
    name: "balance_forecast",
    description:
      "Desktop GnuCash's Balance Forecast report: projects selected BANK/CASH account balances across day/week/month points from posted entries plus enabled scheduled-transaction occurrences, with minimum and ending balance.",
    inputSchema: schema(
      {
        from: { type: "string", description: "Start date, YYYY-MM-DD." },
        to: {
          type: "string",
          description: "End date, YYYY-MM-DD; must be on/after from.",
        },
        interval: {
          type: "string",
          enum: ["day", "week", "month"],
          description: "Interval between points; defaults to month.",
        },
        currency: { type: "string", description: "ISO 4217 report currency." },
        account_id: {
          type: "string",
          description:
            "Optional one BANK/CASH account guid; defaults all BANK/CASH accounts.",
        },
      },
      ["from", "to", "currency"],
    ),
  },
  {
    name: "transaction_breakdown",
    description:
      "Desktop GnuCash's Transaction Breakdown Report: for one account, one row per posted non-void transaction in a period with columns for each other linked account and totals.",
    inputSchema: schema(
      {
        account_id: { type: "string", description: "Account guid to break down." },
        from: { type: "string", description: "Start date, YYYY-MM-DD." },
        to: { type: "string", description: "End date, YYYY-MM-DD." },
        description_filter: {
          type: "string",
          description: "Optional case-insensitive description substring filter.",
        },
      },
      ["account_id", "from", "to"],
    ),
  },
  {
    name: "investment_lots",
    description:
      "Desktop GnuCash's Investment Lots report: for each GnuCash lot, bought/sold units and values, sold cost basis, remaining basis/value, realized/unrealized gains and ROI.",
    inputSchema: schema(
      {
        as_of: {
          type: "string",
          description: "As-of date, YYYY-MM-DD; defaults to all time.",
        },
        currency: { type: "string", description: "ISO 4217 report currency." },
        include_closed: { type: "boolean" },
      },
      ["currency"],
    ),
  },
  {
    name: "ifrs_cost_basis",
    description:
      "Desktop GnuCash's IFRS weighted-average cost basis report: per-transaction average cost basis, basis of sale, proceeds, realized gain and cumulative gross/net profit and total return, for one or all Stock/Mutual Fund accounts.",
    inputSchema: schema(
      {
        from: { type: "string", description: "Optional start date, YYYY-MM-DD." },
        to: { type: "string", description: "Optional end date, YYYY-MM-DD." },
        account_id: {
          type: "string",
          description: "Optional Stock/Mutual Fund account guid.",
        },
        currency: { type: "string", description: "ISO 4217 report currency." },
      },
      ["currency"],
    ),
  },
  {
    name: "price_scatter",
    description:
      "Desktop GnuCash's Price scatter plot report data: dates/prices for a commodity in a currency from the Price Database, actual transactions, or same-day weighted-average trades, optionally inverted.",
    inputSchema: schema(
      {
        commodity_space: {
          type: "string",
          description: "Commodity namespace, e.g. NASDAQ.",
        },
        commodity_id: { type: "string", description: "Commodity symbol, e.g. ACME." },
        currency: { type: "string", description: "ISO 4217 quote currency." },
        from: { type: "string", description: "Start date, YYYY-MM-DD." },
        to: { type: "string", description: "End date, YYYY-MM-DD." },
        source: {
          type: "string",
          enum: ["pricedb", "actual-transactions", "weighted-average"],
          description: "Price source; defaults to pricedb.",
        },
        invert: { type: "boolean" },
      },
      ["commodity_space", "commodity_id", "currency", "from", "to"],
    ),
  },
  {
    name: "financial_calculator",
    description:
      "Desktop GnuCash's Financial Calculator: solve the time-value-of-money equation for future value, present value, payment, periods or periodic rate with exact rational arithmetic.",
    inputSchema: schema(
      {
        solve_for: {
          type: "string",
          enum: [
            "future_value",
            "present_value",
            "payment",
            "periods",
            "periodic_rate",
          ],
        },
        present_value: { type: "string" },
        future_value: { type: "string" },
        payment: { type: "string" },
        periodic_rate: {
          type: "string",
          description: "Decimal per period, e.g. 0.005.",
        },
        periods: { type: "integer", minimum: 0 },
        due_at_beginning: { type: "boolean" },
      },
      ["solve_for"],
    ),
  },
  {
    name: "loan_repayment_schedule",
    description:
      "Desktop GnuCash's Loan Repayment Calculator: monthly payment and full amortisation schedule for a fixed-rate loan with exact rational interest/principal splits.",
    inputSchema: schema(
      {
        principal: { type: "string", description: "Loan amount, e.g. 250000.00." },
        annual_rate_percent: {
          type: "string",
          description: "Nominal annual rate in percent.",
        },
        term_months: { type: "integer", minimum: 1, maximum: 600 },
        first_payment_date: { type: "string", description: "YYYY-MM-DD." },
        extra_monthly: {
          type: "string",
          description: "Optional extra monthly payment.",
        },
      },
      ["principal", "annual_rate_percent", "term_months", "first_payment_date"],
    ),
  },
  {
    name: "txf_export",
    description:
      "Desktop GnuCash's TXF Export for Schedule C/E tax-line accounts (V042 format for TurboTax-family import). Not tax advice.",
    inputSchema: schema(
      {
        schedule: { type: "string", enum: ["C", "E"] },
        from: { type: "string", description: "YYYY-MM-DD." },
        to: { type: "string", description: "YYYY-MM-DD." },
      },
      ["schedule"],
    ),
  },
  {
    name: "list_saved_reports",
    description:
      "List saved report configurations (name, report type, query parameters).",
    inputSchema: schema({}),
  },
  {
    name: "save_report",
    description:
      "Save a report type and query parameters under a name for reopening later (the saved configuration link works on the web /app/reports/saved page). Saving an existing name updates that configuration in place; pass report_id to edit or rename an existing saved configuration.",
    inputSchema: schema(
      {
        name: { type: "string" },
        report_id: {
          type: "string",
          description:
            "Optional saved report id from list_saved_reports to update or rename in place.",
        },
        report_type: {
          type: "string",
          enum: [
            "balance-sheet",
            "income-statement",
            "trial-balance",
            "cash-flow",
            "account-summary",
            "transaction",
            "reconciliation",
            "future-scheduled",
            "schedule-c",
            "schedule-e",
            "ar-aging",
            "ap-aging",
            "portfolio",
            "advanced-portfolio",
            "investment-lots",
            "ifrs-cost-basis",
            "price-scatter",
            "balance-forecast",
            "transaction-breakdown",
            "owner",
            "equity-statement",
            "multicolumn",
            "general-ledger",
            "average-balance",
            "sales-tax",
            "business-summary",
            "customer-summary",
            "register",
            "charts",
            "capital-gains",
            "general-journal",
            "income-gst",
            "dashboard",
            "custom-multicolumn",
          ],
        },
        params: {
          type: "string",
          description: "Query string without leading ?, e.g. as_of=2025-12-31.",
        },
        dry_run: { type: "boolean" },
      },
      ["name", "report_type"],
    ),
  },
  {
    name: "delete_saved_report",
    description: "Delete a saved report configuration by id.",
    inputSchema: schema(
      { report_id: { type: "string" }, dry_run: { type: "boolean" } },
      ["report_id"],
    ),
  },
  {
    name: "multicolumn_report",
    description:
      "Desktop GnuCash's multicolumn report shape: one column per month of a year for an Income Statement or Balance Sheet.",
    inputSchema: schema(
      {
        report: { type: "string", enum: ["income", "balance"] },
        year: {
          type: "string",
          description: "Four-digit year; defaults current year.",
        },
        currency: { type: "string", description: "Optional report currency." },
      },
      ["report"],
    ),
  },
  {
    name: "list_securities",
    description: "List securities and currencies (GnuCash Security Editor).",
    inputSchema: schema({}),
  },
  {
    name: "create_security",
    description:
      "Create a security or currency commodity (namespace, symbol, name, fraction).",
    inputSchema: schema(
      {
        space: { type: "string", description: "Namespace, e.g. NASDAQ or CURRENCY." },
        id: { type: "string", description: "Symbol, e.g. ACME or EUR." },
        name: { type: "string" },
        fraction: { type: "integer", minimum: 1 },
        cusip: { type: ["string", "null"], description: "CUSIP/ISIN identifier." },
        get_quotes: { type: "boolean", description: "Whether quotes may be fetched." },
        quote_source: {
          type: ["string", "null"],
          description: "GnuCash quote source name.",
        },
        quote_timezone: {
          type: ["string", "null"],
          description: "GnuCash quote timezone.",
        },
        display_symbol: {
          type: ["string", "null"],
          description: "Online display symbol.",
        },
        dry_run: { type: "boolean" },
      },
      ["space", "id"],
    ),
  },
  {
    name: "update_security",
    description: "Update a security or currency's name and/or smallest-unit fraction.",
    inputSchema: schema(
      {
        space: { type: "string" },
        id: { type: "string" },
        name: { type: "string" },
        fraction: { type: "integer", minimum: 1 },
        cusip: { type: ["string", "null"], description: "CUSIP/ISIN identifier." },
        get_quotes: { type: "boolean", description: "Whether quotes may be fetched." },
        quote_source: {
          type: ["string", "null"],
          description: "GnuCash quote source name.",
        },
        quote_timezone: {
          type: ["string", "null"],
          description: "GnuCash quote timezone.",
        },
        display_symbol: {
          type: ["string", "null"],
          description: "Online display symbol.",
        },
        dry_run: { type: "boolean" },
      },
      ["space", "id"],
    ),
  },
  {
    name: "delete_security",
    description: "Delete an unused security/currency commodity.",
    inputSchema: schema(
      {
        space: { type: "string" },
        id: { type: "string" },
        dry_run: { type: "boolean" },
      },
      ["space", "id"],
    ),
  },
  {
    name: "list_billing_terms",
    description: "List billing terms (Net 30, Proximo, etc.) in the book.",
    inputSchema: schema({}),
  },
  {
    name: "create_billing_term",
    description: "Create a billing term (days or Proximo) in the book.",
    inputSchema: schema(
      {
        name: { type: "string" },
        description: { type: "string" },
        due_days: { type: "integer", minimum: 0 },
        discount_days: { type: "integer", minimum: 0 },
        discount: { type: "string", description: "Discount percent, e.g. 2." },
        cutoff_day: { type: "integer", minimum: 1, maximum: 31 },
        due_day: { type: "integer", minimum: 1, maximum: 31 },
        dry_run: { type: "boolean" },
      },
      ["name"],
    ),
  },
  {
    name: "update_billing_term",
    description: "Update a billing term in place.",
    inputSchema: schema(
      {
        billing_term_id: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        due_days: { type: "integer", minimum: 0 },
        discount_days: { type: "integer", minimum: 0 },
        discount: { type: "string" },
        cutoff_day: { type: "integer", minimum: 1, maximum: 31 },
        due_day: { type: "integer", minimum: 1, maximum: 31 },
        dry_run: { type: "boolean" },
      },
      ["billing_term_id"],
    ),
  },
  {
    name: "delete_billing_term",
    description: "Delete an unused billing term.",
    inputSchema: schema(
      { billing_term_id: { type: "string" }, dry_run: { type: "boolean" } },
      ["billing_term_id"],
    ),
  },
  {
    name: "list_tax_tables",
    description: "List tax tables and their account entries.",
    inputSchema: schema({}),
  },
  {
    name: "create_tax_table",
    description:
      "Create a tax table from per-account entries (type PERCENT or VALUE and rational/decimal amount; percent stored as a percent value).",
    inputSchema: schema(
      {
        name: { type: "string" },
        entries: {
          type: "array",
          items: {
            type: "object",
            properties: {
              account_id: { type: "string" },
              type: { type: "string", enum: ["PERCENT", "VALUE"] },
              amount: { type: "string" },
            },
            required: ["account_id", "amount"],
          },
        },
        dry_run: { type: "boolean" },
      },
      ["name", "entries"],
    ),
  },
  {
    name: "update_tax_table",
    description: "Update a tax table's name and/or entries.",
    inputSchema: schema(
      {
        tax_table_id: { type: "string" },
        name: { type: "string" },
        entries: {
          type: "array",
          items: {
            type: "object",
            properties: {
              account_id: { type: "string" },
              type: { type: "string", enum: ["PERCENT", "VALUE"] },
              amount: { type: "string" },
            },
            required: ["account_id", "amount"],
          },
        },
        dry_run: { type: "boolean" },
      },
      ["tax_table_id"],
    ),
  },
  {
    name: "delete_tax_table",
    description:
      "Delete an unused tax table; refused while a customer, vendor, book-options default, invoice line or bill line references it.",
    inputSchema: schema(
      { tax_table_id: { type: "string" }, dry_run: { type: "boolean" } },
      ["tax_table_id"],
    ),
  },
  {
    name: "list_employees",
    description: "List employees in the book, with optional text/active filters.",
    inputSchema: schema({
      query: {
        type: "string",
        description: "Case-insensitive match on username, number, email or phone.",
      },
      active: { type: "boolean" },
    }),
  },
  {
    name: "create_employee",
    description: "Create an employee with contact details, rate and currency.",
    inputSchema: schema(
      {
        username: { type: "string" },
        employee_number: {
          type: "string",
          description: "Human-facing employee number/ID (not the GUID).",
        },
        employee_id: {
          type: "string",
          description:
            "Alias for employee_number accepted for compatibility with older clients; prefer employee_number.",
        },
        address_name: { type: "string" },
        address_line1: { type: "string" },
        address_line2: { type: "string" },
        address_line3: { type: "string" },
        address_line4: { type: "string" },
        phone: { type: "string" },
        fax: { type: "string" },
        email: { type: "string" },
        language: { type: "string" },
        acl: { type: "string" },
        active: { type: "boolean" },
        workday: { type: "string" },
        rate: { type: "string" },
        currency: { type: "string" },
        terms_id: {
          type: ["string", "null"],
          description: "Default billing-terms guid for this employee's vouchers.",
        },
        ccard_account_id: { type: "string" },
        dry_run: { type: "boolean" },
      },
      ["username"],
    ),
  },
  {
    name: "update_employee",
    description: "Update an employee in place.",
    inputSchema: schema(
      {
        employee_id: { type: "string" },
        username: { type: "string" },
        employee_number: {
          type: "string",
          description: "Replacement human-facing employee number/ID.",
        },
        new_employee_id: {
          type: "string",
          description:
            "Alias for employee_number accepted for compatibility with older clients; prefer employee_number.",
        },
        address_name: { type: "string" },
        address_line1: { type: "string" },
        address_line2: { type: "string" },
        address_line3: { type: "string" },
        address_line4: { type: "string" },
        phone: { type: "string" },
        fax: { type: "string" },
        email: { type: "string" },
        language: { type: "string" },
        acl: { type: "string" },
        active: { type: "boolean" },
        workday: { type: "string" },
        rate: { type: "string" },
        currency: { type: "string" },
        terms_id: {
          type: ["string", "null"],
          description: "Default billing-terms guid, or null to clear.",
        },
        ccard_account_id: { type: ["string", "null"] },
        dry_run: { type: "boolean" },
      },
      ["employee_id"],
    ),
  },
  {
    name: "delete_employee",
    description: "Delete an unused employee.",
    inputSchema: schema(
      { employee_id: { type: "string" }, dry_run: { type: "boolean" } },
      ["employee_id"],
    ),
  },
  {
    name: "list_jobs",
    description:
      "List jobs in the book, with optional text/active/owner filters and each job's GnuCash rate.",
    inputSchema: schema({
      query: {
        type: "string",
        description: "Case-insensitive match on number, name or reference.",
      },
      active: { type: "boolean" },
      owner_id: {
        type: "string",
        description: "Only jobs owned by this customer/vendor guid.",
      },
    }),
  },
  {
    name: "create_job",
    description:
      "Create a job owned by a customer or vendor, including GnuCash's job rate.",
    inputSchema: schema(
      {
        job_number: { type: "string" },
        name: { type: "string" },
        reference: { type: "string" },
        owner_id: { type: "string" },
        owner_type: { type: "string", enum: ["gncCustomer", "gncVendor"] },
        active: { type: "boolean" },
        rate: {
          type: "string",
          description: "GnuCash job Rate (decimal, e.g. 125.50), optional.",
        },
        dry_run: { type: "boolean" },
      },
      ["job_number", "name"],
    ),
  },
  {
    name: "update_job",
    description:
      "Update a job in place, including owner, reference, active flag and GnuCash job rate.",
    inputSchema: schema(
      {
        job_id: { type: "string" },
        job_number: { type: "string" },
        name: { type: "string" },
        reference: { type: "string" },
        owner_id: { type: "string" },
        owner_type: { type: "string", enum: ["gncCustomer", "gncVendor"] },
        active: { type: "boolean" },
        rate: {
          type: "string",
          description: "GnuCash job Rate (decimal), or empty/0 to clear.",
        },
        dry_run: { type: "boolean" },
      },
      ["job_id"],
    ),
  },
  {
    name: "delete_job",
    description: "Delete a job.",
    inputSchema: schema({ job_id: { type: "string" }, dry_run: { type: "boolean" } }, [
      "job_id",
    ]),
  },
  {
    name: "scrub_account",
    description:
      "GnuCash Scrub Account for a STOCK/MUTUAL account: creates lots per unlinked buy, links sales FIFO (splitting across lots when needed) and posts capital gain/loss transactions without deleting data. Idempotent; dry_run previews.",
    inputSchema: schema(
      {
        account_id: { type: "string" },
        gain_account_id: { type: ["string", "null"] },
        dry_run: { type: "boolean" },
      },
      ["account_id"],
    ),
  },
  {
    name: "stock_transaction_assistant",
    description:
      "GnuCash Stock Transaction Assistant: buy/sell stock or mutual fund shares, dividend, return of capital, notional distribution, stock split or reverse split, with optional fee capitalization/expense and separate sale capital gain transaction.",
    inputSchema: schema(
      {
        account_id: { type: "string" },
        type: {
          type: "string",
          enum: [
            "buy",
            "sell",
            "dividend",
            "return-of-capital",
            "notional-distribution",
            "stock-split",
            "reverse-split",
          ],
        },
        date: { type: "string" },
        description: { type: "string" },
        shares: { type: "string" },
        price: { type: "string" },
        amount: { type: "string" },
        cash_account_id: { type: "string" },
        fee_account_id: { type: "string" },
        fee_amount: { type: "string" },
        capitalize_fees: { type: "boolean" },
        income_account_id: { type: "string" },
        capital_gain_account_id: { type: "string" },
        capital_gain: { type: "string" },
        memo: { type: "string" },
        ratio: { type: "string" },
        dry_run: { type: "boolean" },
      },
      ["account_id", "type", "date"],
    ),
  },
  {
    name: "list_billable_entries",
    description:
      "List billable bill lines available to pull onto draft customer invoices, optionally filtered by chargeback customer/job or including already-pulled lines.",
    inputSchema: schema({
      owner_type: { type: "string" },
      owner_id: { type: "string" },
      include_pulled: { type: "boolean" },
    }),
  },
  {
    name: "pull_billable_entries",
    description:
      "Pull selected billable bill/expense lines onto a draft invoice, copying account, quantity, price and tax/discount fields and marking them pulled so they cannot duplicate.",
    inputSchema: schema(
      {
        invoice_id: { type: "string" },
        entry_ids: { type: "array", items: { type: "string" } },
        income_account_id: { type: ["string", "null"] },
        dry_run: { type: "boolean" },
      },
      ["invoice_id", "entry_ids"],
    ),
  },
  {
    name: "import_bills_invoices",
    description:
      "Import GnuCash Bills & Invoices from CSV into draft documents grouped by Type/Number. Additive only: duplicate existing numbers are skipped and per-row errors reported; dry_run previews.",
    inputSchema: schema(
      {
        csv: { type: "string" },
        dry_run: { type: "boolean" },
      },
      ["csv"],
    ),
  },
  {
    name: "general_journal",
    description:
      "Printable General Journal report: every posted split in date order with transaction number, description, account, memo, debit and credit, plus balanced totals.",
    inputSchema: schema({
      from: { type: "string" },
      to: { type: "string" },
    }),
  },
  {
    name: "income_gst_statement",
    description:
      "GnuCash Income and GST Statement per transaction: total/net sales, tax on sales, total/net purchases and tax on purchases with totals.",
    inputSchema: schema({
      from: { type: "string" },
      to: { type: "string" },
      tax_account_ids: { type: "array", items: { type: "string" } },
    }),
  },
  {
    name: "dashboard_report",
    description:
      "GnuCash-style financial dashboard: net worth, assets, liabilities, income, expenses, net income, cash, top expenses and recent transactions as of a date and range.",
    inputSchema: schema(
      {
        as_of: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
      },
      ["as_of", "from", "to"],
    ),
  },
  {
    name: "custom_multicolumn_report",
    description:
      "Compose multiple reports side by side (balance sheet, income statement, trial balance, cash flow, account summary, net-worth or income/expense chart series) for a period.",
    inputSchema: schema(
      {
        reports: { type: "array", items: { type: "string" } },
        from: { type: "string" },
        to: { type: "string" },
      },
      ["reports", "from", "to"],
    ),
  },
] as const satisfies readonly RawMcpToolDefinition[];

const TOOL_METADATA = {
  list_accounts: { title: "List accounts", readOnly: true, destructive: false },
  find_account: { title: "Find account", readOnly: true, destructive: false },
  search_transactions: {
    title: "Search transactions",
    readOnly: true,
    destructive: false,
  },
  get_transaction: {
    title: "Get transaction",
    readOnly: true,
    destructive: false,
  },
  get_account_balance: {
    title: "Get account balance",
    readOnly: true,
    destructive: false,
  },
  trial_balance: { title: "Trial balance report", readOnly: true, destructive: false },
  balance_sheet: { title: "Balance sheet report", readOnly: true, destructive: false },
  income_statement: {
    title: "Income statement report",
    readOnly: true,
    destructive: false,
  },
  list_lots: { title: "List lots", readOnly: true, destructive: false },
  list_statements: { title: "List statements", readOnly: true, destructive: false },
  get_statement: { title: "Get statement", readOnly: true, destructive: false },
  list_budgets: { title: "List budgets", readOnly: true, destructive: false },
  get_budget: { title: "Get budget", readOnly: true, destructive: false },
  budget_report: { title: "Budget report", readOnly: true, destructive: false },
  list_prices: { title: "List prices", readOnly: true, destructive: false },
  list_scheduled_transactions: {
    title: "List scheduled transactions",
    readOnly: true,
    destructive: false,
  },
  list_books: { title: "List books", readOnly: true, destructive: false },
  convert_money: { title: "Convert money", readOnly: true, destructive: false },
  create_book: { title: "Create book", readOnly: false, destructive: false },
  switch_book: { title: "Switch active book", readOnly: false, destructive: false },
  create_account: { title: "Create account", readOnly: false, destructive: false },
  create_opening_balance: {
    title: "Create opening balance transaction",
    readOnly: false,
    destructive: false,
  },
  get_book_options: { title: "Get book options", readOnly: true, destructive: false },
  update_book_options: {
    title: "Update book options",
    readOnly: false,
    destructive: true,
  },
  fetch_quotes: { title: "Fetch online quotes", readOnly: false, destructive: false },
  advanced_portfolio: {
    title: "Advanced Portfolio report",
    readOnly: true,
    destructive: false,
  },
  balance_forecast: {
    title: "Balance Forecast report",
    readOnly: true,
    destructive: false,
  },
  transaction_breakdown: {
    title: "Transaction Breakdown report",
    readOnly: true,
    destructive: false,
  },
  investment_lots: {
    title: "Investment Lots report",
    readOnly: true,
    destructive: false,
  },
  ifrs_cost_basis: {
    title: "IFRS cost basis report",
    readOnly: true,
    destructive: false,
  },
  price_scatter: { title: "Price scatter report", readOnly: true, destructive: false },
  create_transaction: { title: "Post transaction", readOnly: false, destructive: true },
  update_transaction: {
    title: "Update transaction",
    readOnly: false,
    destructive: true,
  },
  duplicate_transaction: {
    title: "Duplicate transaction",
    readOnly: false,
    destructive: true,
  },
  delete_transaction: {
    title: "Delete transaction",
    readOnly: false,
    destructive: true,
  },
  void_transaction: { title: "Void transaction", readOnly: false, destructive: true },
  unvoid_transaction: {
    title: "Unvoid transaction",
    readOnly: false,
    destructive: true,
  },
  reverse_transaction: {
    title: "Reverse transaction",
    readOnly: false,
    destructive: true,
  },
  reconcile_split: { title: "Reconcile split", readOnly: false, destructive: true },
  create_statement: { title: "Create statement", readOnly: false, destructive: false },
  import_transaction: {
    title: "Import transaction",
    readOnly: false,
    destructive: true,
  },
  complete_statement_reconciliation: {
    title: "Complete statement reconciliation",
    readOnly: false,
    destructive: true,
  },
  create_budget: { title: "Create budget", readOnly: false, destructive: false },
  set_budget_amount: { title: "Set budget amount", readOnly: false, destructive: true },
  copy_budget: { title: "Copy budget", readOnly: false, destructive: false },
  estimate_budget: {
    title: "Estimate budget values",
    readOnly: false,
    destructive: true,
  },
  set_budget_amounts: {
    title: "Set budget values for all periods",
    readOnly: false,
    destructive: true,
  },
  auto_clear_account: {
    title: "Auto-clear account",
    readOnly: false,
    destructive: true,
  },
  set_budget_note: { title: "Set budget note", readOnly: false, destructive: true },
  set_default_budget: {
    title: "Set default budget",
    readOnly: false,
    destructive: true,
  },
  create_price: { title: "Create price", readOnly: false, destructive: false },
  create_scheduled_transaction: {
    title: "Create scheduled transaction",
    readOnly: false,
    destructive: false,
  },
  update_scheduled_transaction: {
    title: "Update scheduled transaction",
    readOnly: false,
    destructive: true,
  },
  delete_scheduled_transaction: {
    title: "Delete scheduled transaction",
    readOnly: false,
    destructive: true,
  },
  enable_scheduled_transaction: {
    title: "Enable scheduled transaction",
    readOnly: false,
    destructive: true,
  },
  disable_scheduled_transaction: {
    title: "Disable scheduled transaction",
    readOnly: false,
    destructive: true,
  },
  check_due_scheduled_transactions: {
    title: "Check due scheduled transactions",
    readOnly: false,
    destructive: true,
  },
  approve_scheduled_instance: {
    title: "Approve scheduled instance",
    readOnly: false,
    destructive: true,
  },
  skip_scheduled_instance: {
    title: "Skip scheduled instance",
    readOnly: false,
    destructive: true,
  },
  postpone_scheduled_instance: {
    title: "Postpone scheduled instance",
    readOnly: false,
    destructive: true,
  },
  list_customers: { title: "List customers", readOnly: true, destructive: false },
  get_customer: { title: "Get customer", readOnly: true, destructive: false },
  list_vendors: { title: "List vendors", readOnly: true, destructive: false },
  get_vendor: { title: "Get vendor", readOnly: true, destructive: false },
  list_invoices: { title: "List invoices", readOnly: true, destructive: false },
  get_invoice: { title: "Get invoice", readOnly: true, destructive: false },
  list_bills: { title: "List bills", readOnly: true, destructive: false },
  get_bill: { title: "Get bill", readOnly: true, destructive: false },
  cash_flow_statement: {
    title: "Cash flow statement",
    readOnly: true,
    destructive: false,
  },
  account_summary: { title: "Account summary", readOnly: true, destructive: false },
  transaction_report: {
    title: "Transaction report",
    readOnly: true,
    destructive: false,
  },
  general_ledger: {
    title: "General Ledger report",
    readOnly: true,
    destructive: false,
  },
  average_balance: {
    title: "Average Balance report",
    readOnly: true,
    destructive: false,
  },
  sales_tax_summary: {
    title: "Sales tax summary report",
    readOnly: true,
    destructive: false,
  },
  business_summary: {
    title: "Business summary report",
    readOnly: true,
    destructive: false,
  },
  customer_summary: {
    title: "Customer Summary report",
    readOnly: true,
    destructive: false,
  },
  register_report: {
    title: "Register account report",
    readOnly: true,
    destructive: false,
  },
  budget_income_statement: {
    title: "Budget income statement",
    readOnly: true,
    destructive: false,
  },
  budget_balance_sheet: {
    title: "Budget balance sheet",
    readOnly: true,
    destructive: false,
  },
  capital_gains: {
    title: "Capital Gains report",
    readOnly: true,
    destructive: false,
  },
  stock_split: {
    title: "Record stock split",
    readOnly: false,
    destructive: true,
  },
  post_trading_exchange: {
    title: "Post trading-account exchange",
    readOnly: false,
    destructive: true,
  },
  chart_report: {
    title: "Chart report",
    readOnly: true,
    destructive: false,
  },
  reconciliation_report: {
    title: "Reconciliation report",
    readOnly: true,
    destructive: false,
  },
  equity_statement: {
    title: "Equity statement report",
    readOnly: true,
    destructive: false,
  },
  future_scheduled_transactions_summary: {
    title: "Future scheduled transactions summary",
    readOnly: true,
    destructive: false,
  },
  tax_schedule: { title: "Tax schedule", readOnly: true, destructive: false },
  update_account: { title: "Update account", readOnly: false, destructive: true },
  delete_account: { title: "Delete account", readOnly: false, destructive: true },
  close_book: { title: "Close book", readOnly: false, destructive: true },
  update_budget: { title: "Update budget", readOnly: false, destructive: true },
  delete_budget: { title: "Delete budget", readOnly: false, destructive: true },
  update_price: { title: "Update price", readOnly: false, destructive: true },
  delete_price: { title: "Delete price", readOnly: false, destructive: true },
  update_statement: {
    title: "Update statement",
    readOnly: false,
    destructive: true,
  },
  delete_statement: {
    title: "Delete statement",
    readOnly: false,
    destructive: true,
  },
  create_customer: { title: "Create customer", readOnly: false, destructive: false },
  update_customer: { title: "Update customer", readOnly: false, destructive: true },
  delete_customer: { title: "Delete customer", readOnly: false, destructive: true },
  create_vendor: { title: "Create vendor", readOnly: false, destructive: false },
  update_vendor: { title: "Update vendor", readOnly: false, destructive: true },
  delete_vendor: { title: "Delete vendor", readOnly: false, destructive: true },
  create_invoice: { title: "Create invoice", readOnly: false, destructive: false },
  update_invoice: { title: "Update invoice", readOnly: false, destructive: true },
  add_invoice_line: { title: "Add invoice line", readOnly: false, destructive: true },
  update_invoice_line: {
    title: "Update invoice line",
    readOnly: false,
    destructive: true,
  },
  delete_invoice_line: {
    title: "Delete invoice line",
    readOnly: false,
    destructive: true,
  },
  post_invoice: { title: "Post invoice", readOnly: false, destructive: true },
  unpost_invoice: { title: "Unpost invoice", readOnly: false, destructive: true },
  delete_invoice: { title: "Delete invoice", readOnly: false, destructive: true },
  create_bill: { title: "Create bill", readOnly: false, destructive: false },
  update_bill: { title: "Update bill", readOnly: false, destructive: true },
  add_bill_line: { title: "Add bill line", readOnly: false, destructive: true },
  update_bill_line: {
    title: "Update bill line",
    readOnly: false,
    destructive: true,
  },
  delete_bill_line: { title: "Delete bill line", readOnly: false, destructive: true },
  post_bill: { title: "Post bill", readOnly: false, destructive: true },
  unpost_bill: { title: "Unpost bill", readOnly: false, destructive: true },
  delete_bill: { title: "Delete bill", readOnly: false, destructive: true },
  pay_invoice: { title: "Pay invoice", readOnly: false, destructive: true },
  record_prepayment: {
    title: "Record prepayment",
    readOnly: false,
    destructive: false,
  },
  apply_credit: {
    title: "Apply credit",
    readOnly: false,
    destructive: true,
  },
  refund_prepayment: {
    title: "Refund prepayment",
    readOnly: false,
    destructive: true,
  },
  pay_bill: { title: "Pay bill", readOnly: false, destructive: true },
  aging_report: { title: "Aging report", readOnly: true, destructive: false },
  owner_report: {
    title: "Customer/vendor owner report",
    readOnly: true,
    destructive: false,
  },
  portfolio_report: { title: "Portfolio report", readOnly: true, destructive: false },
  financial_calculator: {
    title: "Financial calculator",
    readOnly: true,
    destructive: false,
  },
  loan_repayment_schedule: {
    title: "Loan repayment schedule",
    readOnly: true,
    destructive: false,
  },
  txf_export: { title: "Export TXF tax data", readOnly: true, destructive: false },
  list_saved_reports: {
    title: "List saved reports",
    readOnly: true,
    destructive: false,
  },
  save_report: {
    title: "Save report configuration",
    readOnly: false,
    destructive: false,
  },
  delete_saved_report: {
    title: "Delete saved report configuration",
    readOnly: false,
    destructive: true,
  },
  multicolumn_report: {
    title: "Multicolumn report",
    readOnly: true,
    destructive: false,
  },
  list_securities: { title: "List securities", readOnly: true, destructive: false },
  create_security: { title: "Create security", readOnly: false, destructive: false },
  update_security: { title: "Update security", readOnly: false, destructive: true },
  delete_security: { title: "Delete security", readOnly: false, destructive: true },
  list_billing_terms: {
    title: "List billing terms",
    readOnly: true,
    destructive: false,
  },
  create_billing_term: {
    title: "Create billing term",
    readOnly: false,
    destructive: false,
  },
  update_billing_term: {
    title: "Update billing term",
    readOnly: false,
    destructive: true,
  },
  delete_billing_term: {
    title: "Delete billing term",
    readOnly: false,
    destructive: true,
  },
  list_tax_tables: { title: "List tax tables", readOnly: true, destructive: false },
  create_tax_table: { title: "Create tax table", readOnly: false, destructive: false },
  update_tax_table: { title: "Update tax table", readOnly: false, destructive: true },
  delete_tax_table: { title: "Delete tax table", readOnly: false, destructive: true },
  list_employees: { title: "List employees", readOnly: true, destructive: false },
  create_employee: { title: "Create employee", readOnly: false, destructive: false },
  update_employee: { title: "Update employee", readOnly: false, destructive: true },
  delete_employee: { title: "Delete employee", readOnly: false, destructive: true },
  list_jobs: { title: "List jobs", readOnly: true, destructive: false },
  create_job: { title: "Create job", readOnly: false, destructive: false },
  update_job: { title: "Update job", readOnly: false, destructive: true },
  delete_job: { title: "Delete job", readOnly: false, destructive: true },
  due_reminders: {
    title: "Invoices and bills due reminders",
    readOnly: true,
    destructive: false,
  },
  budget_flow: { title: "Budget Flow report", readOnly: true, destructive: false },
  budget_chart: { title: "Budget Chart report", readOnly: true, destructive: false },
  check_and_repair: {
    title: "Check & Repair accounts",
    readOnly: false,
    destructive: true,
  },
  renumber_subaccounts: {
    title: "Renumber subaccounts",
    readOnly: false,
    destructive: true,
  },
  cascade_account_properties: {
    title: "Cascade account values",
    readOnly: false,
    destructive: true,
  },
  import_accounts: {
    title: "Import accounts from CSV",
    readOnly: false,
    destructive: false,
  },
  import_prices: {
    title: "Import prices from CSV",
    readOnly: false,
    destructive: false,
  },
  import_customers_vendors: {
    title: "Import customers and vendors from CSV",
    readOnly: false,
    destructive: false,
  },
  update_lot: { title: "Update lot", readOnly: false, destructive: true },
  create_lot: { title: "Create lot", readOnly: false, destructive: false },
  delete_lot: { title: "Delete lot", readOnly: false, destructive: true },
  assign_split_lot: {
    title: "Assign split to lot",
    readOnly: false,
    destructive: true,
  },
  record_interest_payment: {
    title: "Record interest payment",
    readOnly: false,
    destructive: false,
  },
  scrub_account: { title: "Scrub account lots", readOnly: false, destructive: true },
  stock_transaction_assistant: {
    title: "Stock transaction assistant",
    readOnly: false,
    destructive: false,
  },
  list_billable_entries: {
    title: "List billable entries",
    readOnly: true,
    destructive: false,
  },
  pull_billable_entries: {
    title: "Pull billable entries",
    readOnly: false,
    destructive: false,
  },
  import_bills_invoices: {
    title: "Import bills and invoices from CSV",
    readOnly: false,
    destructive: false,
  },
  general_journal: {
    title: "General Journal report",
    readOnly: true,
    destructive: false,
  },
  income_gst_statement: {
    title: "Income and GST Statement report",
    readOnly: true,
    destructive: false,
  },
  dashboard_report: { title: "Dashboard", readOnly: true, destructive: false },
  custom_multicolumn_report: {
    title: "Custom multicolumn report",
    readOnly: true,
    destructive: false,
  },
} as const satisfies Record<
  (typeof RAW_TOOL_DEFINITIONS)[number]["name"],
  { title: string; readOnly: boolean; destructive: boolean }
>;

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  ...RAW_TOOL_DEFINITIONS.map((tool) => {
    const metadata = TOOL_METADATA[tool.name];
    return {
      ...tool,
      ...frozenOutputSchema(tool.name),
      title: metadata.title,
      annotations: {
        readOnlyHint: metadata.readOnly,
        destructiveHint: metadata.destructive,
        openWorldHint: tool.name === "fetch_quotes",
      },
    };
  }),
  ...companionToolDefinitions("public"),
];

export function toolListAccounts(
  document: GncXmlDocument,
  visibleRows: readonly AccountRowLike[],
  args: { readonly type?: string },
): { accounts: AccountView[] } {
  const accounts = visibleRows
    .filter((row) => !args.type || row.account_type === args.type)
    .map((row) => document.account(row.guid))
    .filter((account): account is NonNullable<typeof account> => account !== undefined)
    .map((account) => toAccountView(document, account));
  return { accounts };
}

export function toolFindAccount(
  document: GncXmlDocument,
  visibleRows: readonly AccountRowLike[],
  args: { readonly query: string },
): { accounts: AccountView[] } {
  const needle = args.query.trim().toLowerCase();
  if (!needle) return { accounts: [] };
  const { accounts } = toolListAccounts(document, visibleRows, {});
  return {
    accounts: accounts.filter(
      (account) =>
        account.name.toLowerCase().includes(needle) ||
        account.path.toLowerCase().includes(needle) ||
        account.code.toLowerCase().includes(needle) ||
        account.description.toLowerCase().includes(needle) ||
        account.notes.toLowerCase().includes(needle),
    ),
  };
}

export interface TransactionSplitView {
  readonly accountGuid: string;
  readonly accountPath: string;
  readonly memo: string;
  readonly amount: string;
  readonly reconcileState: string;
}

export interface TransactionView {
  readonly guid: string;
  readonly date: string;
  readonly description: string;
  readonly num: string;
  readonly notes: string;
  readonly currency: string | null;
  readonly docLink: string | null;
  readonly voided: boolean;
  readonly reversedBy: string | null;
  readonly splits: readonly TransactionSplitView[];
}

function parseSearchAmount(label: string, text: string): Money {
  let value: Money;
  try {
    value = parseDecimal(text);
  } catch {
    throw new GncXmlError(`"${text}" is not a valid decimal amount for ${label}`);
  }
  if (value.num < 0n) throw new GncXmlError(`${label} must be zero or greater.`);
  return value;
}

function parseSearchReconcileState(value: string): string {
  if (value !== "n" && value !== "c" && value !== "y" && value !== "f") {
    throw new GncXmlError('reconcile_state must be one of "n", "c", "y" or "f".');
  }
  return value;
}

export function toolSearchTransactions(
  document: GncXmlDocument,
  args: {
    readonly query?: string;
    readonly account_id?: string;
    readonly include_subaccounts?: boolean;
    readonly from?: string;
    readonly to?: string;
    readonly min_amount?: string;
    readonly max_amount?: string;
    readonly reconcile_state?: string;
    readonly has_doc_link?: boolean;
    readonly limit?: number;
  },
): { transactions: TransactionView[] } {
  const minAmount =
    args.min_amount !== undefined
      ? parseSearchAmount("min_amount", args.min_amount)
      : undefined;
  const maxAmount =
    args.max_amount !== undefined
      ? parseSearchAmount("max_amount", args.max_amount)
      : undefined;
  const reconcileState =
    args.reconcile_state !== undefined
      ? parseSearchReconcileState(args.reconcile_state)
      : undefined;
  const { transactions: matched } = searchTransactions(document, {
    ...(args.query !== undefined ? { query: args.query } : {}),
    ...(args.account_id !== undefined ? { accountGuid: args.account_id } : {}),
    ...(args.include_subaccounts !== undefined
      ? { includeSubaccounts: args.include_subaccounts }
      : {}),
    ...(args.from !== undefined ? { from: args.from } : {}),
    ...(args.to !== undefined ? { to: args.to } : {}),
    ...(minAmount !== undefined ? { minAmount } : {}),
    ...(maxAmount !== undefined ? { maxAmount } : {}),
    ...(reconcileState !== undefined ? { reconcileState } : {}),
    ...(args.has_doc_link !== undefined ? { hasDocLink: args.has_doc_link } : {}),
    limit: args.limit ?? 50,
  });
  const transactions = matched.map((tx) => ({
    guid: tx.guid,
    date: tx.datePosted.slice(0, 10),
    description: tx.description,
    num: document.transactionDisplayNumber(tx.guid, args.account_id),
    notes: tx.notes,
    currency: tx.currency?.id ?? null,
    docLink: tx.docLink,
    voided: tx.voided,
    reversedBy: tx.reversedBy,
    splits: tx.splits.map((split) => ({
      accountGuid: split.accountGuid,
      accountPath: accountPathOrGuid(document, split.accountGuid),
      memo: split.memo,
      amount: formatMoney(split.value, FRACTION),
      reconcileState: split.reconcileState,
    })),
  }));
  return { transactions };
}

export function toolGetTransaction(
  document: GncXmlDocument,
  args: { readonly transaction_id: string },
): {
  transaction: TransactionView & {
    readonly dateEntered: string;
    readonly transaction_num?: string;
    readonly docLink: string | null;
    readonly statementId: string | null;
    readonly simplefinId: string | null;
    readonly voidReason: string | null;
    readonly voidTime: string | null;
    readonly splits: ReadonlyArray<
      TransactionSplitView & {
        readonly splitId: string;
        readonly action: string;
        readonly reconcileDate: string | null;
        readonly lotGuid: string | null;
        readonly quantity: string;
      }
    >;
  };
} {
  const tx = document.transaction(args.transaction_id);
  if (!tx) {
    throw new ToolError("not_found", `unknown transaction_id "${args.transaction_id}"`);
  }
  const displayNum = document.transactionDisplayNumber(tx.guid);
  return {
    transaction: {
      guid: tx.guid,
      date: tx.datePosted.slice(0, 10),
      dateEntered: tx.dateEntered,
      description: tx.description,
      num: displayNum,
      ...(displayNum !== tx.num ? { transaction_num: tx.num } : {}),
      notes: tx.notes,
      currency: tx.currency?.id ?? null,
      docLink: tx.docLink,
      statementId: tx.statementGuid,
      simplefinId: tx.simplefinId,
      voided: tx.voided,
      voidReason: tx.voidReason,
      voidTime: tx.voidTime,
      reversedBy: tx.reversedBy,
      splits: tx.splits.map((split) => ({
        splitId: split.guid,
        accountGuid: split.accountGuid,
        accountPath: accountPathOrGuid(document, split.accountGuid),
        memo: split.memo,
        action: split.action,
        amount: formatMoney(split.value, FRACTION),
        quantity: formatDecimal(split.quantity, 6),
        reconcileState: split.reconcileState,
        reconcileDate: split.reconcileDate,
        lotGuid: split.lotGuid,
      })),
    },
  };
}

/**
 * `accountBalanceAsOf` on `document` itself answers from its per-account
 * checkpoint index (O(log n)) -- unlike every other `toolXxx` here, this
 * one needs no `splitRows`/`reportAccountRows` precomputation at all.
 */
export function toolGetAccountBalance(
  document: GncXmlDocument,
  args: { readonly account_id: string; readonly as_of?: string },
): { account_id: string; currency: string | null; balance: string } {
  const account = document.account(args.account_id);
  if (!account) throw new GncXmlError(`unknown account_id "${args.account_id}"`);
  const balance = document.accountBalanceAsOf(args.account_id, args.as_of);
  return {
    account_id: args.account_id,
    currency: account.commodity?.id ?? null,
    balance: formatMoney(balance, FRACTION),
  };
}

/**
 * `totals` is a pre-computed per-account totals map -- see `Book`'s
 * `accountBalanceTotals`/`periodActivityTotals` helpers, which build it via
 * `GncXmlDocument.accountBalanceAsOf` instead of summing every split in the
 * whole book.
 */
export function toolTrialBalance(
  accounts: readonly ReportAccount[],
  totals: ReadonlyMap<string, Money>,
): {
  rows: Array<{
    account_id: string;
    name: string;
    type: string;
    placeholder: boolean;
    debit: string;
    credit: string;
  }>;
  totalDebits: string;
  totalCredits: string;
  balanced: boolean;
} {
  const trial = trialBalanceFromTotals(accounts, totals);
  return {
    rows: trial.rows.map((row) => ({
      account_id: row.guid,
      name: row.name,
      type: row.type,
      placeholder: row.placeholder,
      debit: formatMoney(row.debit, FRACTION),
      credit: formatMoney(row.credit, FRACTION),
    })),
    totalDebits: formatMoney(trial.totalDebits, FRACTION),
    totalCredits: formatMoney(trial.totalCredits, FRACTION),
    balanced: trial.balanced,
  };
}

/** See {@linkcode toolTrialBalance}'s doc on `totals`. */
export interface StatementReportRow {
  readonly account_id: string;
  readonly name: string;
  readonly type: string;
  readonly section: "ASSET" | "LIABILITY" | "EQUITY" | "INCOME" | "EXPENSE";
  readonly depth: number;
  readonly placeholder: boolean;
  readonly amount: string;
}

function statementReportRows(
  accounts: readonly ReportAccount[],
  totals: ReadonlyMap<string, Money>,
  include: (accountType: string) => StatementReportRow["section"] | null,
): StatementReportRow[] {
  const summary = accountSummaryFromTotals(accounts, totals);
  const sectionOrder: Record<StatementReportRow["section"], number> = {
    ASSET: 0,
    LIABILITY: 1,
    EQUITY: 2,
    INCOME: 0,
    EXPENSE: 1,
  };
  const rows: StatementReportRow[] = [];
  for (const row of summary.rows) {
    if (row.total.num === 0n) continue;
    const section = include(row.accountType);
    if (!section) continue;
    const negate =
      section === "LIABILITY" || section === "EQUITY" || section === "INCOME";
    rows.push({
      account_id: row.guid,
      name: row.name,
      type: row.accountType,
      section,
      depth: row.depth,
      placeholder: row.placeholder,
      amount: formatMoney(negate ? negateMoney(row.total) : row.total, FRACTION),
    });
  }
  // Stable sort by report section keeps asset/liability/equity (or
  // revenue/expense) grouped in statement order while preserving the
  // account-summary pre-order within each section.
  rows.sort((left, right) => sectionOrder[left.section] - sectionOrder[right.section]);
  return rows;
}

export function toolBalanceSheet(
  accounts: readonly ReportAccount[],
  totals: ReadonlyMap<string, Money>,
): {
  assets: string;
  liabilities: string;
  equity: string;
  retainedEarnings: string;
  total: string;
  balanced: boolean;
  rows: StatementReportRow[];
} {
  const sheet = balanceSheetFromTotals(accounts, totals);
  const rows = statementReportRows(accounts, totals, (type) =>
    isAssetAccountType(type)
      ? "ASSET"
      : isLiabilityAccountType(type)
        ? "LIABILITY"
        : type === "EQUITY"
          ? "EQUITY"
          : null,
  );
  return {
    assets: formatMoney(sheet.assets, FRACTION),
    liabilities: formatMoney(sheet.liabilities, FRACTION),
    equity: formatMoney(sheet.equity, FRACTION),
    retainedEarnings: formatMoney(sheet.retainedEarnings, FRACTION),
    total: formatMoney(sheet.total, FRACTION),
    balanced: sheet.balanced,
    rows,
  };
}

/**
 * See {@linkcode toolTrialBalance}'s doc on `totals` -- here it must already
 * cover exactly the caller's `from`/`to` window (see `Book`'s
 * `periodActivityTotals`), since this function itself takes no period.
 */
export function toolIncomeStatement(
  accounts: readonly ReportAccount[],
  totals: ReadonlyMap<string, Money>,
): {
  revenue: string;
  expenses: string;
  netIncome: string;
  rows: StatementReportRow[];
} {
  const pnl = incomeStatementFromTotals(accounts, totals);
  const rows = statementReportRows(accounts, totals, (type) =>
    type === "INCOME" ? "INCOME" : type === "EXPENSE" ? "EXPENSE" : null,
  );
  return {
    revenue: formatMoney(pnl.revenue, FRACTION),
    expenses: formatMoney(pnl.expenses, FRACTION),
    netIncome: formatMoney(pnl.netIncome, FRACTION),
    rows,
  };
}

export function toolListLots(
  document: GncXmlDocument,
  args: { readonly account_id?: string; readonly open_only?: boolean } = {},
): {
  lots: Array<{
    lot_id: string;
    account_id: string;
    account_path: string;
    title: string;
    notes: string;
    invoice_id: string | null;
    balance: string;
  }>;
} {
  const lots = document
    .lots()
    .filter(
      (lot) => args.account_id === undefined || lot.accountGuid === args.account_id,
    )
    .map((lot) => ({
      lot_id: lot.guid,
      account_id: lot.accountGuid,
      account_path: accountPathOrGuid(document, lot.accountGuid),
      title: lot.title,
      notes: lot.notes,
      invoice_id: lot.invoiceGuid,
      balance: formatMoney(document.lotBalance(lot.accountGuid, lot.guid), FRACTION),
    }))
    .filter((lot) => !args.open_only || lot.balance !== "0.00");
  return { lots };
}

export function toolListStatements(
  document: GncXmlDocument,
  args: { readonly account_id?: string },
): { statements: StatementView[] } {
  return { statements: document.statements(args.account_id).map(toStatementView) };
}

export function toolGetStatement(
  document: GncXmlDocument,
  args: { readonly statement_id: string },
): StatementView {
  const statement = document.statement(args.statement_id);
  if (!statement) {
    throw new GncXmlError(`unknown statement_id "${args.statement_id}"`);
  }
  return toStatementView(statement);
}

export function toolListBudgets(document: GncXmlDocument): {
  budgets: Array<{
    budget_id: string;
    name: string;
    description: string;
    period_count: number;
    recurrence: unknown;
    is_default: boolean;
    notes: Array<{
      account_id: string;
      period_index: number;
      note: string;
    }>;
  }>;
} {
  const defaultBudgetId = document.defaultBudgetGuid();
  const accountGuids = document.accounts().map((account) => account.guid);
  return {
    budgets: document.budgets().map((budget) => {
      const notes: Array<{
        account_id: string;
        period_index: number;
        note: string;
      }> = [];
      for (const accountGuid of accountGuids) {
        for (let periodIndex = 0; periodIndex < budget.periodCount; periodIndex += 1) {
          const note = document.budgetNote(budget.guid, accountGuid, periodIndex);
          if (note !== null) {
            notes.push({ account_id: accountGuid, period_index: periodIndex, note });
          }
        }
      }
      return {
        budget_id: budget.guid,
        name: budget.name,
        description: budget.description,
        period_count: budget.periodCount,
        recurrence: budget.recurrence,
        is_default: budget.guid === defaultBudgetId,
        notes,
      };
    }),
  };
}

export function toolGetBudget(
  document: GncXmlDocument,
  budgetableRows: readonly { readonly guid: string }[],
  args: { readonly budget_id: string; readonly account_id?: string },
): {
  budget: {
    budget_id: string;
    name: string;
    description: string;
    period_count: number;
    recurrence: unknown;
    is_default: boolean;
  };
  periods: Array<{ period_index: number; start: string; end: string }>;
  accounts: Array<{
    account_id: string;
    account_path: string;
    amounts: Array<{
      period_index: number;
      budgeted: string | null;
      actual: string;
      note: string | null;
    }>;
  }>;
} {
  const budget = document.budget(args.budget_id);
  if (!budget) throw new GncXmlError(`unknown budget_id "${args.budget_id}"`);
  const periods = Array.from({ length: budget.periodCount }, (_, index) => {
    const range = document.periodRange(budget, index);
    return { period_index: index, start: range.start, end: range.end };
  });
  const candidateAccountIds = args.account_id
    ? [args.account_id]
    : budgetableRows.map((row) => row.guid);
  const accounts = candidateAccountIds
    .map((accountGuid) => {
      const amounts = periods.map((period) => {
        const budgeted = document.budgetAmount(
          budget.guid,
          accountGuid,
          period.period_index,
        );
        const actual = document.budgetActual(
          budget.guid,
          accountGuid,
          period.period_index,
        );
        return {
          period_index: period.period_index,
          budgeted: budgeted ? formatMoney(budgeted, FRACTION) : null,
          actual: formatMoney(actual, FRACTION),
          note: document.budgetNote(budget.guid, accountGuid, period.period_index),
        };
      });
      return {
        account_id: accountGuid,
        account_path: accountPathOrGuid(document, accountGuid),
        amounts,
      };
    })
    .filter(
      (account) =>
        args.account_id || account.amounts.some((amount) => amount.budgeted !== null),
    );
  return {
    budget: {
      budget_id: budget.guid,
      name: budget.name,
      description: budget.description,
      period_count: budget.periodCount,
      recurrence: budget.recurrence,
      is_default: budget.guid === document.defaultBudgetGuid(),
    },
    periods,
    accounts,
  };
}

export function toolBudgetReport(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  args: { readonly budget_id: string },
): {
  budget_id: string;
  name: string;
  description: string;
  recurrence: unknown;
  periods: Array<{ period_index: number; start: string; end: string }>;
  rows: Array<{
    account_id: string;
    account_path: string;
    account_name: string;
    account_type: string;
    placeholder: boolean;
    periods: Array<{
      period_index: number;
      budgeted: string;
      actual: string;
      difference: string;
    }>;
    total_budgeted: string;
    total_actual: string;
    total_difference: string;
  }>;
  totals_by_period: Array<{
    period_index: number;
    budgeted: string;
    actual: string;
    difference: string;
  }>;
  total_budgeted: string;
  total_actual: string;
  total_difference: string;
} {
  const budget = document.budget(args.budget_id);
  if (!budget) throw new GncXmlError(`unknown budget_id "${args.budget_id}"`);
  const periods = Array.from({ length: budget.periodCount }, (_, index) => {
    const range = document.periodRange(budget, index);
    return { index, start: range.start, end: range.end };
  });
  const cellsByAccount = new Map(
    accounts.map((account) => [
      account.guid,
      periods.map((period) => ({
        budgeted: document.budgetAmount(budget.guid, account.guid, period.index),
        actual: document.budgetActual(budget.guid, account.guid, period.index),
      })),
    ]),
  );
  const report = budgetReport(accounts, periods, cellsByAccount);
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  return {
    budget_id: budget.guid,
    name: budget.name,
    description: budget.description,
    recurrence: budget.recurrence,
    periods: periods.map((period) => ({
      period_index: period.index,
      start: period.start,
      end: period.end,
    })),
    rows: report.rows.map((row) => ({
      account_id: row.guid,
      account_path: accountPathOrGuid(document, row.guid),
      account_name: row.name,
      account_type: row.accountType,
      placeholder: row.placeholder,
      periods: row.cells.map((cell, index) => ({
        period_index: index,
        budgeted: moneyText(cell.budgeted),
        actual: moneyText(cell.actual),
        difference: moneyText(cell.difference),
      })),
      total_budgeted: moneyText(row.totalBudgeted),
      total_actual: moneyText(row.totalActual),
      total_difference: moneyText(row.totalDifference),
    })),
    totals_by_period: report.totalsByPeriod.map((cell, index) => ({
      period_index: index,
      budgeted: moneyText(cell.budgeted),
      actual: moneyText(cell.actual),
      difference: moneyText(cell.difference),
    })),
    total_budgeted: moneyText(report.totalBudgeted),
    total_actual: moneyText(report.totalActual),
    total_difference: moneyText(report.totalDifference),
  };
}

function requiredDateArg(label: string, value: string | undefined): string {
  if (value === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new GncXmlError(`${label} must be YYYY-MM-DD`);
  }
  return value;
}

export function toolGeneralLedger(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly from?: string;
    readonly to?: string;
    readonly account_id?: string;
    readonly include_closing?: boolean;
    readonly include_voided?: boolean;
  },
  openingBalances?: ReadonlyMap<string, Money>,
): {
  from: string | null;
  to: string | null;
  accounts: Array<{
    account_id: string;
    account_path: string;
    account_type: string;
    placeholder: boolean;
    opening_balance: string;
    ending_balance: string;
    total_debits: string;
    total_credits: string;
    rows: Array<{
      transaction_id: string | null;
      date: string;
      num: string;
      description: string;
      account_id: string;
      account_path: string;
      transfer_account: string;
      debit: string;
      credit: string;
      running_balance: string;
    }>;
  }>;
  total_debits: string;
  total_credits: string;
} {
  if (args.from !== undefined) requiredDateArg("from", args.from);
  if (args.to !== undefined) requiredDateArg("to", args.to);
  const report = generalLedgerReport(accounts, splits, {
    period: {
      ...(args.from !== undefined ? { from: args.from } : {}),
      ...(args.to !== undefined ? { to: args.to } : {}),
    },
    ...(args.account_id !== undefined ? { accountGuid: args.account_id } : {}),
    ...(args.include_closing ? { includeClosing: true } : {}),
    ...(args.include_voided ? { includeVoided: true } : {}),
    ...(openingBalances ? { openingBalances } : {}),
  });
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    from: report.from ?? null,
    to: report.to ?? null,
    accounts: report.accounts.map((section) => ({
      account_id: section.guid,
      account_path: accountPathOrGuid(document, section.guid),
      account_type: section.accountType,
      placeholder: section.placeholder,
      opening_balance: format(section.openingBalance),
      ending_balance: format(section.endingBalance),
      total_debits: format(section.totalDebits),
      total_credits: format(section.totalCredits),
      rows: section.rows.map((row) => ({
        transaction_id: row.transactionGuid ?? null,
        date: row.date,
        num: row.num,
        description: row.description,
        account_id: row.accountGuid,
        account_path: accountPathOrGuid(document, row.accountGuid),
        transfer_account: row.transferAccount,
        debit: format(row.debit),
        credit: format(row.credit),
        running_balance: format(row.runningBalance),
      })),
    })),
    total_debits: format(report.totalDebits),
    total_credits: format(report.totalCredits),
  };
}

export function toolAverageBalance(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly from: string;
    readonly to: string;
    readonly account_id?: string;
  },
  openingBalances?: ReadonlyMap<string, Money>,
): {
  from: string;
  to: string;
  days: number;
  rows: Array<{
    account_id: string;
    account_path: string;
    account_type: string;
    placeholder: boolean;
    opening_balance: string;
    average_balance: string;
    ending_balance: string;
  }>;
} {
  const report = averageBalanceReport(accounts, splits, {
    from: requiredDateArg("from", args.from),
    to: requiredDateArg("to", args.to),
    ...(args.account_id !== undefined ? { accountGuid: args.account_id } : {}),
    ...(openingBalances ? { openingBalances } : {}),
  });
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    from: report.from,
    to: report.to,
    days: report.days,
    rows: report.rows.map((row) => ({
      account_id: row.guid,
      account_path: accountPathOrGuid(document, row.guid),
      account_type: row.accountType,
      placeholder: row.placeholder,
      opening_balance: format(row.openingBalance),
      average_balance: format(row.averageBalance),
      ending_balance: format(row.endingBalance),
    })),
  };
}

export function toolSalesTaxSummary(
  document: GncXmlDocument,
  args: { readonly from?: string; readonly to?: string },
): {
  from: string | null;
  to: string | null;
  rows: Array<{
    tax_table_id: string;
    tax_table_name: string;
    account_id: string;
    account_path: string;
    taxable_sales: string;
    sales_tax: string;
    taxable_purchases: string;
    purchase_tax: string;
    net_tax_payable: string;
  }>;
  totals: {
    taxable_sales: string;
    sales_tax: string;
    taxable_purchases: string;
    purchase_tax: string;
    net_tax_payable: string;
  };
  documents_without_tax_table: number;
} {
  if (args.from !== undefined) requiredDateArg("from", args.from);
  if (args.to !== undefined) requiredDateArg("to", args.to);
  const report = salesTaxSummaryReport(document, {
    period: {
      ...(args.from !== undefined ? { from: args.from } : {}),
      ...(args.to !== undefined ? { to: args.to } : {}),
    },
  });
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    from: report.from ?? null,
    to: report.to ?? null,
    rows: report.rows.map((row) => ({
      tax_table_id: row.taxTableGuid,
      tax_table_name: row.taxTableName,
      account_id: row.accountGuid,
      account_path: accountPathOrGuid(document, row.accountGuid),
      taxable_sales: format(row.taxableSales),
      sales_tax: format(row.salesTax),
      taxable_purchases: format(row.taxablePurchases),
      purchase_tax: format(row.purchaseTax),
      net_tax_payable: format(row.netTaxPayable),
    })),
    totals: {
      taxable_sales: format(report.totals.taxableSales),
      sales_tax: format(report.totals.salesTax),
      taxable_purchases: format(report.totals.taxablePurchases),
      purchase_tax: format(report.totals.purchaseTax),
      net_tax_payable: format(report.totals.netTaxPayable),
    },
    documents_without_tax_table: report.documentsWithoutTaxTable,
  };
}

export function toolBusinessSummary(
  document: GncXmlDocument,
  args: {
    readonly kind: BusinessSummaryKind;
    readonly from?: string;
    readonly to?: string;
  },
): {
  kind: BusinessSummaryKind;
  from: string | null;
  to: string | null;
  rows: Array<{
    owner_id: string;
    name: string;
    number: string;
    email: string;
    active: boolean;
    document_count: number;
    total: string;
    paid: string;
    outstanding: string;
    documents: Array<{
      document_id: string;
      number: string;
      date: string;
      type: string;
      total: string;
      outstanding: string;
    }>;
  }>;
  totals: {
    document_count: number;
    total: string;
    paid: string;
    outstanding: string;
  };
} {
  if (
    args.kind !== "customer" &&
    args.kind !== "vendor" &&
    args.kind !== "employee" &&
    args.kind !== "job"
  ) {
    throw new GncXmlError('kind must be "customer", "vendor", "employee" or "job"');
  }
  if (args.from !== undefined) requiredDateArg("from", args.from);
  if (args.to !== undefined) requiredDateArg("to", args.to);
  const report = businessSummaryReport(document, args.kind, {
    period: {
      ...(args.from !== undefined ? { from: args.from } : {}),
      ...(args.to !== undefined ? { to: args.to } : {}),
    },
  });
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    kind: report.kind,
    from: report.from ?? null,
    to: report.to ?? null,
    rows: report.rows.map((row) => ({
      owner_id: row.ownerGuid,
      name: row.name,
      number: row.number,
      email: row.email,
      active: row.active,
      document_count: row.documentCount,
      total: format(row.total),
      paid: format(row.paid),
      outstanding: format(row.outstanding),
      documents: row.documents.map((doc) => ({
        document_id: doc.guid,
        number: doc.number,
        date: doc.date,
        type: doc.type,
        total: format(doc.total),
        outstanding: format(doc.outstanding),
      })),
    })),
    totals: {
      document_count: report.totals.documentCount,
      total: format(report.totals.total),
      paid: format(report.totals.paid),
      outstanding: format(report.totals.outstanding),
    },
  };
}

export function toolCustomerSummary(
  document: GncXmlDocument,
  args: {
    readonly from?: string;
    readonly to?: string;
    readonly income_account_ids?: readonly string[];
    readonly expense_account_ids?: readonly string[];
    readonly include_inactive?: boolean;
    readonly include_zero_lines?: boolean;
    readonly sort_by?: CustomerSummarySort;
    readonly sort_descending?: boolean;
    readonly show_expense?: boolean;
  },
): {
  from: string | null;
  to: string | null;
  rows: Array<{
    owner_id: string | null;
    name: string;
    currency: string;
    sales: string;
    expense?: string;
    profit: string;
    markup_percent: string;
  }>;
  totals: Array<{
    currency: string;
    sales: string;
    expense?: string;
    profit: string;
    markup_percent: string;
  }>;
} {
  if (args.from !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(args.from)) {
      throw new GncXmlError("from must be YYYY-MM-DD");
    }
  }
  if (args.to !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(args.to)) {
      throw new GncXmlError("to must be YYYY-MM-DD");
    }
  }
  if (args.from && args.to && args.to < args.from) {
    throw new GncXmlError("to cannot be before from");
  }
  const sortBy = args.sort_by ?? "customer";
  if (
    sortBy !== "customer" &&
    sortBy !== "profit" &&
    sortBy !== "markup" &&
    sortBy !== "sales" &&
    sortBy !== "expense"
  ) {
    throw new GncXmlError(
      'sort_by must be "customer", "profit", "markup", "sales" or "expense"',
    );
  }
  const report = customerSummaryReport(document, {
    period: {
      ...(args.from !== undefined ? { from: args.from } : {}),
      ...(args.to !== undefined ? { to: args.to } : {}),
    },
    ...(args.income_account_ids !== undefined
      ? { incomeAccountGuids: args.income_account_ids }
      : {}),
    ...(args.expense_account_ids !== undefined
      ? { expenseAccountGuids: args.expense_account_ids }
      : {}),
    ...(args.include_inactive !== undefined
      ? { includeInactive: args.include_inactive }
      : {}),
    ...(args.include_zero_lines !== undefined
      ? { includeZeroLines: args.include_zero_lines }
      : {}),
    sortBy,
    ...(args.sort_descending !== undefined
      ? { sortDescending: args.sort_descending }
      : {}),
  });
  const showExpense = args.show_expense ?? true;
  const currencyText = (currency: { space: string; id: string }): string =>
    currency.space === "CURRENCY" ? currency.id : `${currency.space}:${currency.id}`;
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    from: report.from ?? null,
    to: report.to ?? null,
    rows: report.rows.map((row) => ({
      owner_id: row.ownerGuid,
      name: row.name,
      currency: currencyText(row.currency),
      sales: format(row.sales),
      ...(showExpense ? { expense: format(row.expense) } : {}),
      profit: format(row.profit),
      markup_percent: formatRational(row.markup, 2),
    })),
    totals: report.totals.map((total) => ({
      currency: currencyText(total.currency),
      sales: format(total.sales),
      ...(showExpense ? { expense: format(total.expense) } : {}),
      profit: format(total.profit),
      markup_percent: formatRational(total.markup, 2),
    })),
  };
}

export function toolRegisterReport(
  document: GncXmlDocument,
  args: {
    readonly account_id: string;
    readonly from?: string;
    readonly to?: string;
    readonly include_closing?: boolean;
    readonly include_voided?: boolean;
  },
): {
  account: { account_id: string; name: string; account_type: string };
  from: string | null;
  to: string | null;
  opening_balance: string;
  ending_balance: string;
  total_debits: string;
  total_credits: string;
  rows: Array<{
    transaction_id: string | null;
    date: string;
    num: string;
    description: string;
    memo: string;
    transfer_account: string;
    reconcile_state: string | null;
    amount: string;
    debit: string;
    credit: string;
    balance: string;
  }>;
} {
  if (!args.account_id) throw new GncXmlError("account_id is required");
  if (args.from !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(args.from)) {
    throw new GncXmlError("from must be YYYY-MM-DD");
  }
  if (args.to !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(args.to)) {
    throw new GncXmlError("to must be YYYY-MM-DD");
  }
  if (args.from && args.to && args.to < args.from) {
    throw new GncXmlError("to cannot be before from");
  }
  const accounts = document
    .accounts()
    .filter((account) => account.type !== "ROOT")
    .map((account) => ({
      guid: account.guid,
      name: account.name,
      account_type: account.type,
      placeholder: account.placeholder,
    }));
  if (!accounts.some((account) => account.guid === args.account_id)) {
    throw new GncXmlError(`unknown account_id "${args.account_id}"`);
  }
  const { transactions } = document.transactionsMatching({
    accountGuid: args.account_id,
  });
  const splits: ReportSplit[] = transactions.flatMap((transaction) => {
    const closing = document.transactionIsClosing(transaction.guid);
    return transaction.splits.map((split) => ({
      accountGuid: split.accountGuid,
      value: split.value,
      date: transaction.datePosted,
      transactionGuid: transaction.guid,
      description: transaction.description,
      transactionNum: document.transactionDisplayNumber(
        transaction.guid,
        args.account_id,
      ),
      ...(split.memo ? { memo: split.memo } : {}),
      closing,
      voided: transaction.voided,
      reconcileState: split.reconcileState,
      reconcileDate: split.reconcileDate,
      currency: transaction.currency,
    }));
  });
  const report = registerReport(accounts, splits, {
    accountGuid: args.account_id,
    period: {
      ...(args.from !== undefined ? { from: args.from } : {}),
      ...(args.to !== undefined ? { to: args.to } : {}),
    },
    ...(args.include_closing !== undefined
      ? { includeClosing: args.include_closing }
      : {}),
    ...(args.include_voided !== undefined
      ? { includeVoided: args.include_voided }
      : {}),
  });
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    account: {
      account_id: report.account.guid,
      name: report.account.name,
      account_type: report.account.accountType,
    },
    from: report.from ?? null,
    to: report.to ?? null,
    opening_balance: format(report.openingBalance),
    ending_balance: format(report.endingBalance),
    total_debits: format(report.totalDebits),
    total_credits: format(report.totalCredits),
    rows: report.rows.map((row) => ({
      transaction_id: row.transactionGuid ?? null,
      date: row.date,
      num: row.num,
      description: row.description,
      memo: row.memo,
      transfer_account: row.transferAccount,
      reconcile_state: row.reconcileState ?? null,
      amount: format(row.amount),
      debit: format(row.debit),
      credit: format(row.credit),
      balance: format(row.balance),
    })),
  };
}

function budgetCellsForMCP(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  budgetId: string,
) {
  const budget = document.budget(budgetId);
  if (!budget) throw new GncXmlError(`unknown budget_id "${budgetId}"`);
  const periods = Array.from({ length: budget.periodCount }, (_, index) => ({
    index,
    ...document.periodRange(budget, index),
  }));
  const cellsByAccount = new Map(
    accounts.map((account) => [
      account.guid,
      periods.map((period) => ({
        budgeted: document.budgetAmount(budget.guid, account.guid, period.index),
        actual: document.budgetActual(budget.guid, account.guid, period.index),
      })),
    ]),
  );
  return {
    budget,
    periods,
    cellsByAccount,
    report: budgetReport(accounts, periods, cellsByAccount),
  };
}

export function toolBudgetFlow(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  args: { readonly budget_id: string; readonly period_index: number },
): {
  budget_id: string;
  name: string;
  period_index: number;
  period_start: string;
  period_end: string;
  rows: Array<{
    account_id: string;
    account_path: string;
    account_name: string;
    account_type: string;
    budgeted: string;
    actual: string;
    difference: string;
  }>;
  totals: { budgeted: string; actual: string; difference: string };
} {
  const budget = document.budget(args.budget_id);
  if (!budget) throw new GncXmlError(`unknown budget_id "${args.budget_id}"`);
  if (
    !Number.isInteger(args.period_index) ||
    args.period_index < 0 ||
    args.period_index >= budget.periodCount
  ) {
    throw new GncXmlError(
      `period_index must be from 0 to ${Math.max(0, budget.periodCount - 1)}`,
    );
  }
  const periods = Array.from({ length: budget.periodCount }, (_, index) => index);
  const cellsByAccount = new Map(
    accounts.map((account) => [
      account.guid,
      periods.map((index) => ({
        budgeted: document.budgetAmount(budget.guid, account.guid, index) ?? money(0n),
        actual: document.budgetActual(budget.guid, account.guid, index),
      })),
    ]),
  );
  const report = budgetFlowReport(accounts, cellsByAccount, args.period_index);
  const range = document.periodRange(budget, args.period_index);
  const amount = (value: Money): string => formatMoney(value, FRACTION);
  return {
    budget_id: budget.guid,
    name: budget.name,
    period_index: args.period_index,
    period_start: range.start,
    period_end: range.end,
    rows: report.rows.map((row) => ({
      account_id: row.account_id,
      account_path: accountPathOrGuid(document, row.account_id),
      account_name: row.name,
      account_type: row.account_type,
      budgeted: amount(row.budgeted),
      actual: amount(row.actual),
      difference: amount(row.difference),
    })),
    totals: {
      budgeted: amount(report.totals.budgeted),
      actual: amount(report.totals.actual),
      difference: amount(report.totals.difference),
    },
  };
}

export function toolBudgetChart(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  args: {
    readonly budget_id: string;
    readonly account_id?: string;
    readonly running_sum?: boolean;
  },
): {
  budget_id: string;
  name: string;
  running_sum: boolean;
  periods: Array<{ period_index: number; start: string; end: string }>;
  accounts: Array<{
    account_id: string;
    account_path: string;
    account_name: string;
    account_type: string;
    points: Array<{
      period_index: number;
      budgeted: string;
      actual: string;
      cumulative_budgeted: string;
      cumulative_actual: string;
    }>;
    budgeted_total: string;
    actual_total: string;
  }>;
} {
  const budget = document.budget(args.budget_id);
  if (!budget) throw new GncXmlError(`unknown budget_id "${args.budget_id}"`);
  if (args.account_id !== undefined && !document.account(args.account_id)) {
    throw new GncXmlError(`unknown account_id "${args.account_id}"`);
  }
  const periods = Array.from({ length: budget.periodCount }, (_, index) => index);
  const cellsByAccount = new Map(
    accounts.map((account) => [
      account.guid,
      periods.map((index) => ({
        budgeted: document.budgetAmount(budget.guid, account.guid, index) ?? money(0n),
        actual: document.budgetActual(budget.guid, account.guid, index),
      })),
    ]),
  );
  const runningSum = args.running_sum ?? true;
  const report = budgetChartReport(accounts, cellsByAccount, {
    runningSum,
    ...(args.account_id !== undefined ? { accountGuid: args.account_id } : {}),
  });
  const amount = (value: Money): string => formatMoney(value, FRACTION);
  return {
    budget_id: budget.guid,
    name: budget.name,
    running_sum: runningSum,
    periods: periods.map((index) => {
      const range = document.periodRange(budget, index);
      return { period_index: index, start: range.start, end: range.end };
    }),
    accounts: report.accounts.map((account) => ({
      account_id: account.account_id,
      account_path: accountPathOrGuid(document, account.account_id),
      account_name: account.name,
      account_type: account.account_type,
      points: account.points.map((point) => ({
        period_index: point.period_index,
        budgeted: amount(point.budgeted),
        actual: amount(point.actual),
        cumulative_budgeted: amount(point.cumulative_budgeted),
        cumulative_actual: amount(point.cumulative_actual),
      })),
      budgeted_total: amount(account.budgeted_total),
      actual_total: amount(account.actual_total),
    })),
  };
}

export function toolBudgetIncomeStatement(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  args: { readonly budget_id: string },
) {
  const { report } = budgetCellsForMCP(document, accounts, args.budget_id);
  const statement = budgetIncomeStatement(report, accounts);
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    budget_id: args.budget_id,
    rows: statement.rows.map((row) => ({
      account_id: row.guid,
      account_path: accountPathOrGuid(document, row.guid),
      account_type: row.accountType,
      actual: format(row.actual),
      budgeted: format(row.budgeted),
      variance: format(row.variance),
    })),
    actual: {
      revenue: format(statement.actual.revenue),
      expenses: format(statement.actual.expenses),
      net_income: format(statement.actual.netIncome),
    },
    budgeted: {
      revenue: format(statement.budgeted.revenue),
      expenses: format(statement.budgeted.expenses),
      net_income: format(statement.budgeted.netIncome),
    },
    variance: {
      revenue: format(statement.variance.revenue),
      expenses: format(statement.variance.expenses),
      net_income: format(statement.variance.netIncome),
    },
  };
}

export function toolBudgetBalanceSheet(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  args: { readonly budget_id: string },
) {
  const { report, periods } = budgetCellsForMCP(document, accounts, args.budget_id);
  const lastPeriod = periods.at(-1);
  const asOf = lastPeriod ? addDays(lastPeriod.end, -1) : undefined;
  const actualBalances = new Map(
    accounts.map((account) => [
      account.guid,
      document.accountBalanceAsOf(account.guid, asOf),
    ]),
  );
  const statement = budgetBalanceSheet(report, accounts, { actualBalances });
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    budget_id: args.budget_id,
    rows: statement.rows.map((row) => ({
      account_id: row.guid,
      account_path: accountPathOrGuid(document, row.guid),
      account_type: row.accountType,
      actual: format(row.actual),
      budgeted: format(row.budgeted),
      variance: format(row.variance),
    })),
    actual: {
      assets: format(statement.actual.assets),
      liabilities: format(statement.actual.liabilities),
      equity: format(statement.actual.equity),
      balanced: statement.actualBalanced,
    },
    budgeted: {
      assets: format(statement.budgeted.assets),
      liabilities: format(statement.budgeted.liabilities),
      equity: format(statement.budgeted.equity),
      balanced: statement.budgetedBalanced,
    },
    variance: {
      assets: format(statement.variance.assets),
      liabilities: format(statement.variance.liabilities),
      equity: format(statement.variance.equity),
    },
  };
}

export function toolCapitalGains(
  document: GncXmlDocument,
  args: { readonly from?: string; readonly to?: string },
): {
  from: string | null;
  to: string | null;
  rows: Array<{
    account_id: string;
    account_path: string;
    symbol: string;
    lot_id: string;
    title: string;
    acquired_quantity: string;
    sold_quantity: string;
    remaining_quantity: string;
    cost_basis: string;
    proceeds: string;
    realized_gain: string;
  }>;
  totals: {
    cost_basis: string;
    proceeds: string;
    realized_gain: string;
  };
} {
  if (args.from !== undefined) requiredDateArg("from", args.from);
  if (args.to !== undefined) requiredDateArg("to", args.to);
  const report = capitalGainsReport(document, {
    period: {
      ...(args.from !== undefined ? { from: args.from } : {}),
      ...(args.to !== undefined ? { to: args.to } : {}),
    },
  });
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  const quantityText = (value: Money): string =>
    formatDecimal(value, 6).replace(/0+$/, "").replace(/\.$/, "");
  return {
    from: report.from ?? null,
    to: report.to ?? null,
    rows: report.rows.map((row) => ({
      account_id: row.accountGuid,
      account_path: accountPathOrGuid(document, row.accountGuid),
      symbol: row.symbol,
      lot_id: row.lotGuid,
      title: row.title,
      acquired_quantity: quantityText(row.acquiredQuantity),
      sold_quantity: quantityText(row.soldQuantity),
      remaining_quantity: quantityText(row.remainingQuantity),
      cost_basis: moneyText(row.costBasis),
      proceeds: moneyText(row.proceeds),
      realized_gain: moneyText(row.realizedGain),
    })),
    totals: {
      cost_basis: moneyText(report.totals.costBasis),
      proceeds: moneyText(report.totals.proceeds),
      realized_gain: moneyText(report.totals.realizedGain),
    },
  };
}

export interface ChartSeriesToolResult {
  readonly kind: ChartKind;
  readonly from: string;
  readonly to: string;
  readonly points: Array<{
    period: string;
    start: string;
    end: string;
    value: string;
  }>;
  readonly total: string;
}

export interface PieChartToolResult {
  readonly kind: PieChartKind;
  readonly from: string;
  readonly to: string;
  readonly slices: Array<{
    label: string;
    account_id: string;
    value: string;
  }>;
  readonly total: string;
}

export interface CashFlowBarchartToolResult {
  readonly kind: "cash-flow-barchart";
  readonly from: string;
  readonly to: string;
  readonly points: Array<{
    period: string;
    start: string;
    end: string;
    money_in: string;
    money_out: string;
    net: string;
  }>;
  readonly total_in: string;
  readonly total_out: string;
  readonly total_net: string;
}

export function toolChartReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly kind: PieChartKind;
    readonly from: string;
    readonly to: string;
    readonly as_of?: string;
  },
): PieChartToolResult;
export function toolChartReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly kind: "cash-flow-barchart";
    readonly from: string;
    readonly to: string;
    readonly as_of?: string;
  },
): CashFlowBarchartToolResult;
export function toolChartReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly kind: ChartKind;
    readonly from: string;
    readonly to: string;
    readonly as_of?: string;
  },
): ChartSeriesToolResult;
export function toolChartReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly kind: ChartKind | PieChartKind | "cash-flow-barchart";
    readonly from: string;
    readonly to: string;
    readonly as_of?: string;
  },
): ChartSeriesToolResult | PieChartToolResult | CashFlowBarchartToolResult;
export function toolChartReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly kind: ChartKind | PieChartKind | "cash-flow-barchart";
    readonly from: string;
    readonly to: string;
    readonly as_of?: string;
  },
): ChartSeriesToolResult | PieChartToolResult | CashFlowBarchartToolResult {
  const format = (value: Money): string => formatMoney(value, FRACTION);
  const pieKinds: readonly PieChartKind[] = [
    "assets-pie",
    "liabilities-pie",
    "security-pie",
    "income-pie",
    "expense-pie",
    "income-by-weekday-pie",
    "expense-by-weekday-pie",
  ];
  if (args.kind === "cash-flow-barchart") {
    const report = cashFlowBarchartReport(accounts, splits, {
      from: requiredDateArg("from", args.from),
      to: requiredDateArg("to", args.to),
    });
    return {
      kind: report.kind,
      from: report.from,
      to: report.to,
      points: report.points.map((point) => ({
        period: point.period,
        start: point.start,
        end: point.end,
        money_in: format(point.moneyIn),
        money_out: format(point.moneyOut),
        net: format(point.net),
      })),
      total_in: format(report.totalIn),
      total_out: format(report.totalOut),
      total_net: format(report.totalNet),
    };
  }
  if ((pieKinds as readonly string[]).includes(args.kind)) {
    const kind = args.kind as PieChartKind;
    const asOf =
      args.as_of ??
      (kind === "income-pie" || kind === "expense-pie" ? args.to : args.to);
    const isPeriodPie =
      kind === "income-pie" ||
      kind === "expense-pie" ||
      kind === "income-by-weekday-pie" ||
      kind === "expense-by-weekday-pie";
    const report = pieChartReport(accounts, splits, {
      kind,
      ...(isPeriodPie
        ? {
            from: requiredDateArg("from", args.from),
            to: requiredDateArg("to", args.to),
          }
        : { asOf: requiredDateArg("to", asOf) }),
    });
    return {
      kind: report.kind,
      from: args.from,
      to: args.to,
      slices: report.slices.map((slice) => ({
        label: slice.label,
        account_id: slice.accountGuid,
        value: format(slice.value),
      })),
      total: format(report.total),
    };
  }
  const kinds: readonly ChartKind[] = [
    "income",
    "expense",
    "assets",
    "liabilities",
    "net-worth",
    "income-expense",
    "cash-flow",
    "income-by-weekday",
    "expense-by-weekday",
    "net-worth-barchart",
    "net-worth-linechart",
    "income-expense-barchart",
    "income-expense-linechart",
  ];
  if (!kinds.includes(args.kind as ChartKind)) {
    throw new GncXmlError(
      'kind must be one of "income", "expense", "assets", "liabilities", "net-worth", "income-expense", "cash-flow", "cash-flow-barchart", "income-by-weekday", "expense-by-weekday", "net-worth-barchart", "net-worth-linechart", "income-expense-barchart", "income-expense-linechart", "assets-pie", "liabilities-pie", "security-pie", "income-pie", "expense-pie", "income-by-weekday-pie" or "expense-by-weekday-pie"',
    );
  }
  const report = chartReport(accounts, splits, {
    kind: args.kind as ChartKind,
    from: requiredDateArg("from", args.from),
    to: requiredDateArg("to", args.to),
  });
  return {
    kind: report.kind,
    from: report.from,
    to: report.to,
    points: report.points.map((point) => ({
      period: point.period,
      start: point.start,
      end: point.end,
      value: format(point.value),
    })),
    total: format(report.total),
  };
}

export function toolReconciliationReport(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: { readonly account_id?: string; readonly as_of?: string },
): {
  as_of: string | null;
  selected_account: { account_id: string; name: string } | null;
  summary: Array<{
    account_id: string;
    account_path: string;
    account_type: string;
    placeholder: boolean;
    balance: string;
    cleared: string;
    reconciled: string;
    uncleared: string;
  }>;
  rows: Array<{
    transaction_id: string | null;
    date: string;
    description: string;
    num: string;
    account_id: string;
    account_path: string;
    reconcile_state: string;
    reconcile_date: string | null;
    debit: string;
    credit: string;
    running_balance: string;
    cleared_balance: string;
    reconciled_balance: string;
  }>;
  ending_balance: string;
  cleared_balance: string;
  reconciled_balance: string;
  unreconciled_balance: string;
} {
  const report = reconciliationReport(accounts, splits, {
    ...(args.account_id !== undefined ? { accountGuid: args.account_id } : {}),
    ...(args.as_of !== undefined ? { asOf: args.as_of } : {}),
  });
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  return {
    as_of: report.asOf ?? null,
    selected_account: report.selectedAccount
      ? { account_id: report.selectedAccount.guid, name: report.selectedAccount.name }
      : null,
    summary: report.summary.map((row) => ({
      account_id: row.guid,
      account_path: accountPathOrGuid(document, row.guid),
      account_type: row.accountType,
      placeholder: row.placeholder,
      balance: moneyText(row.balance),
      cleared: moneyText(row.cleared),
      reconciled: moneyText(row.reconciled),
      uncleared: moneyText(row.uncleared),
    })),
    rows: report.rows.map((row) => ({
      transaction_id: row.transactionGuid ?? null,
      date: row.date,
      description: row.description,
      num: row.num,
      account_id: row.accountGuid,
      account_path: accountPathOrGuid(document, row.accountGuid),
      reconcile_state: row.reconcileState,
      reconcile_date: row.reconcileDate,
      debit: moneyText(row.debit),
      credit: moneyText(row.credit),
      running_balance: moneyText(row.runningBalance),
      cleared_balance: moneyText(row.clearedBalance),
      reconciled_balance: moneyText(row.reconciledBalance),
    })),
    ending_balance: moneyText(report.endingBalance),
    cleared_balance: moneyText(report.clearedBalance),
    reconciled_balance: moneyText(report.reconciledBalance),
    unreconciled_balance: moneyText(report.unreconciledBalance),
  };
}

function equityRowView(
  document: GncXmlDocument,
  row: EquityStatementRow,
): {
  account_id: string;
  account_path: string;
  account_type: string;
  beginning: string;
  contributions: string;
  withdrawals: string;
  net_income: string;
  other: string;
  ending: string;
} {
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    account_id: row.guid,
    account_path: row.guid === "" ? row.name : accountPathOrGuid(document, row.guid),
    account_type: row.accountType,
    beginning: format(row.beginning),
    contributions: format(row.contributions),
    withdrawals: format(row.withdrawals),
    net_income: format(row.netIncome),
    other: format(row.other),
    ending: format(row.ending),
  };
}

export function toolEquityStatement(
  document: GncXmlDocument,
  report: EquityStatementReport,
): {
  from?: string;
  to?: string;
  rows: ReturnType<typeof equityRowView>[];
  retained_earnings: ReturnType<typeof equityRowView>;
  totals: {
    beginning: string;
    contributions: string;
    withdrawals: string;
    net_income: string;
    other: string;
    ending: string;
  };
  balanced: boolean;
} {
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    ...(report.from !== undefined ? { from: report.from } : {}),
    ...(report.to !== undefined ? { to: report.to } : {}),
    rows: report.rows.map((row) => equityRowView(document, row)),
    retained_earnings: equityRowView(document, report.retainedEarnings),
    totals: {
      beginning: format(report.totals.beginning),
      contributions: format(report.totals.contributions),
      withdrawals: format(report.totals.withdrawals),
      net_income: format(report.totals.netIncome),
      other: format(report.totals.other),
      ending: format(report.totals.ending),
    },
    balanced: report.balanced,
  };
}

export function toolFutureScheduledTransactionsSummary(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  args: { readonly from: string; readonly to: string },
): {
  from: string;
  to: string;
  occurrences: Array<{
    scheduled_transaction_id: string;
    name: string;
    description: string;
    date: string;
    splits: Array<{
      account_id: string;
      account_path: string;
      amount: string;
    }>;
  }>;
  totals_by_account: Array<{
    account_id: string;
    account_path: string;
    total: string;
  }>;
} {
  const summary = futureScheduledTransactionsSummary(
    accounts,
    document.scheduledTransactions(),
    args,
  );
  return {
    from: summary.from,
    to: summary.to,
    occurrences: summary.occurrences.map((occurrence) => ({
      scheduled_transaction_id: occurrence.scheduledTransactionGuid,
      name: occurrence.name,
      description: occurrence.description,
      date: occurrence.date,
      splits: occurrence.splits.map((split) => ({
        account_id: split.accountGuid,
        account_path: accountPathOrGuid(document, split.accountGuid),
        amount: formatMoney(split.amount, FRACTION),
      })),
    })),
    totals_by_account: summary.totalsByAccount.map((row) => ({
      account_id: row.accountGuid,
      account_path: accountPathOrGuid(document, row.accountGuid),
      total: formatMoney(row.total, FRACTION),
    })),
  };
}

export function toolListPrices(document: GncXmlDocument): {
  prices: Array<{
    price_id: string;
    commodity: string;
    currency: string;
    time: string;
    source: string;
    type: string;
    value: string;
  }>;
} {
  return {
    prices: document.prices().map((price) => ({
      price_id: price.guid,
      commodity: `${price.commodity.space}:${price.commodity.id}`,
      currency: `${price.currency.space}:${price.currency.id}`,
      time: price.time,
      source: price.source,
      type: price.type,
      value: formatRational(price.value),
    })),
  };
}

/**
 * `list_books`'s data-shaping, mirroring the same "is this the active one"
 * logic the human `/app/books` page (`booksPage`) already renders -- the
 * only difference is which book counts as active: here, the calling MCP
 * access token's own `current_book_id` (see `Book.mcp`/`resolveMcpBookId`
 * in `book.ts`), never the human session's `book` cookie.
 */
export function toolListBooks(
  books: readonly BookRowLike[],
  activeBookId: string,
): {
  books: Array<{
    book_id: string;
    name: string;
    template_id: string;
    template: string;
    currency: string;
    created_at: string;
    active: boolean;
  }>;
} {
  return {
    books: books.map((book) => ({
      book_id: book.id,
      name: book.name,
      template_id: book.template_id,
      template: templateLabel(book.template_id),
      currency: book.currency,
      created_at: book.created_at,
      active: book.id === activeBookId,
    })),
  };
}

export function toolListScheduledTransactions(document: GncXmlDocument): {
  scheduled_transactions: Array<{
    scheduled_transaction_id: string;
    name: string;
    description: string;
    currency: string;
    enabled: boolean;
    auto_create: boolean;
    auto_create_notify: boolean;
    advance_create_days: number;
    advance_remind_days: number;
    start: string;
    last_occurred: string | null;
    recurrence: unknown;
    end: unknown;
    template_splits: Array<{
      account_id: string;
      account_path: string;
      amount: string;
      formula: string | null;
      memo: string;
      action: string;
    }>;
  }>;
} {
  return {
    scheduled_transactions: document.scheduledTransactions().map((sx) => ({
      scheduled_transaction_id: sx.guid,
      name: sx.name,
      description: sx.description,
      currency: sx.currency.id,
      enabled: sx.enabled,
      auto_create: sx.autoCreate,
      auto_create_notify: sx.autoCreateNotify,
      advance_create_days: sx.advanceCreateDays,
      advance_remind_days: sx.advanceRemindDays,
      start: sx.start,
      last_occurred: sx.lastOccurred,
      recurrence: sx.recurrence,
      end: sx.end,
      template_splits: sx.templateSplits.map((split) => ({
        account_id: split.accountGuid,
        account_path: accountPathOrGuid(document, split.accountGuid),
        amount: formatMoney(split.value, FRACTION),
        formula: split.formula ?? null,
        memo: split.memo ?? "",
        action: split.action ?? "",
      })),
    })),
  };
}

function formatQuantityValue(value: Money): string {
  const raw = formatMoney(value, 10_000n);
  if (!raw.includes(".")) return raw;
  const trimmed = raw.replace(/0+$/, "").replace(/\.$/, "");
  return trimmed === "-0" ? "0" : trimmed;
}

export interface CustomerView {
  readonly customer_id: string;
  readonly name: string;
  readonly customer_number: string;
  readonly address_name: string;
  readonly address_line1: string;
  readonly address_line2: string;
  readonly address_line3: string;
  readonly address_line4: string;
  readonly phone: string;
  readonly fax: string;
  readonly email: string;
  readonly shipping_address_name: string;
  readonly shipping_address_line1: string;
  readonly shipping_address_line2: string;
  readonly shipping_address_line3: string;
  readonly shipping_address_line4: string;
  readonly shipping_phone: string;
  readonly shipping_fax: string;
  readonly shipping_email: string;
  readonly notes: string;
  readonly active: boolean;
  readonly currency: string | null;
  readonly terms_id: string | null;
  readonly tax_included: string;
  readonly tax_override: boolean;
  readonly tax_table_id: string | null;
  readonly discount: string;
  readonly credit_limit: string;
}

export function toCustomerView(customer: XmlCustomer): CustomerView {
  return {
    customer_id: customer.guid,
    name: customer.name,
    customer_number: customer.customerNumber,
    address_name: customer.addressName,
    address_line1: customer.addressLine1,
    address_line2: customer.addressLine2,
    address_line3: customer.addressLine3,
    address_line4: customer.addressLine4,
    phone: customer.phone,
    fax: customer.fax,
    email: customer.email,
    shipping_address_name: customer.shippingAddressName,
    shipping_address_line1: customer.shippingAddressLine1,
    shipping_address_line2: customer.shippingAddressLine2,
    shipping_address_line3: customer.shippingAddressLine3,
    shipping_address_line4: customer.shippingAddressLine4,
    shipping_phone: customer.shippingPhone,
    shipping_fax: customer.shippingFax,
    shipping_email: customer.shippingEmail,
    notes: customer.notes,
    active: customer.active,
    currency: customer.currency?.id ?? null,
    terms_id: customer.termsGuid,
    tax_included: customer.taxIncluded,
    tax_override: customer.taxOverride,
    tax_table_id: customer.taxTableGuid,
    discount: formatMoney(customer.discount, FRACTION),
    credit_limit: formatMoney(customer.creditLimit, FRACTION),
  };
}

export interface VendorView {
  readonly vendor_id: string;
  readonly name: string;
  readonly vendor_number: string;
  readonly address_name: string;
  readonly address_line1: string;
  readonly address_line2: string;
  readonly address_line3: string;
  readonly address_line4: string;
  readonly phone: string;
  readonly fax: string;
  readonly email: string;
  readonly notes: string;
  readonly active: boolean;
  readonly currency: string | null;
  readonly terms_id: string | null;
  readonly tax_included: string;
  readonly tax_override: boolean;
  readonly tax_table_id: string | null;
}

export function toVendorView(vendor: XmlVendor): VendorView {
  return {
    vendor_id: vendor.guid,
    name: vendor.name,
    vendor_number: vendor.vendorNumber,
    address_name: vendor.addressName,
    address_line1: vendor.addressLine1,
    address_line2: vendor.addressLine2,
    address_line3: vendor.addressLine3,
    address_line4: vendor.addressLine4,
    phone: vendor.phone,
    fax: vendor.fax,
    email: vendor.email,
    notes: vendor.notes,
    active: vendor.active,
    currency: vendor.currency?.id ?? null,
    terms_id: vendor.termsGuid,
    tax_included: vendor.taxIncluded,
    tax_override: vendor.taxOverride,
    tax_table_id: vendor.taxTableGuid,
  };
}

export interface InvoiceLineView {
  readonly line_id: string;
  readonly invoice_id: string;
  readonly date: string;
  readonly description: string;
  readonly action: string;
  readonly notes: string;
  readonly quantity: string;
  readonly unit_price: string;
  readonly amount: string;
  readonly discount: string;
  readonly discount_type: string;
  readonly discount_how: string;
  readonly discount_amount: string;
  readonly net_amount: string;
  readonly tax: string;
  readonly taxable: boolean;
  readonly tax_included: boolean;
  readonly tax_table_id: string | null;
  readonly income_account_id: string;
  readonly income_account_path: string;
}

export interface InvoiceSummaryView {
  readonly invoice_id: string;
  readonly invoice_number: string;
  readonly customer_id: string;
  readonly customer_name: string | null;
  readonly owner_type: string;
  readonly owner_id: string;
  readonly is_credit_note: boolean;
  readonly currency: string | null;
  readonly date_opened: string;
  readonly date_posted: string | null;
  readonly notes: string;
  readonly active: boolean;
  readonly posted_transaction_id: string | null;
  readonly receivable_account_id: string | null;
  readonly terms_id: string | null;
  readonly billing_id: string;
  readonly post_lot_id: string | null;
  readonly chargeback_owner_type: string | null;
  readonly chargeback_owner_id: string | null;
  readonly charge_amount: string;
  readonly doc_link: string | null;
  readonly total: string;
  readonly outstanding: string;
}

export interface InvoiceDetailView extends InvoiceSummaryView {
  readonly lines: readonly InvoiceLineView[];
}

function invoiceTotal(document: GncXmlDocument, invoice: XmlInvoice): Money {
  return document
    .invoiceEntries(invoice.guid)
    .reduce(
      (total, entry) => addMoney(total, document.calculateEntryTotals(entry).total),
      money(0n),
    );
}

export function invoiceOutstandingBalance(
  document: GncXmlDocument,
  invoice: XmlInvoice,
): Money {
  if (!invoice.datePosted) return money(0n);
  if (invoice.postLotGuid && invoice.receivableAccountGuid) {
    return document.lotBalance(invoice.receivableAccountGuid, invoice.postLotGuid);
  }
  const total = invoiceTotal(document, invoice);
  return invoice.isCreditNote ? negateMoney(total) : total;
}

export function billOutstandingBalance(document: GncXmlDocument, bill: XmlBill): Money {
  if (!bill.datePosted) return money(0n);
  if (bill.postLotGuid && bill.payableAccountGuid) {
    const balance = document.lotBalance(bill.payableAccountGuid, bill.postLotGuid);
    return { num: -balance.num, denom: balance.denom };
  }
  const total = billTotal(document, bill);
  return bill.isCreditNote ? negateMoney(total) : total;
}

function invoiceSummaryView(
  document: GncXmlDocument,
  invoice: XmlInvoice,
): InvoiceSummaryView {
  return {
    invoice_id: invoice.guid,
    invoice_number: invoice.invoiceNumber,
    customer_id: invoice.customerGuid,
    customer_name: document.customer(invoice.customerGuid)?.name ?? null,
    owner_type: invoice.ownerType,
    owner_id: invoice.ownerGuid,
    is_credit_note: invoice.isCreditNote,
    currency: invoice.currency?.id ?? null,
    date_opened: invoice.dateOpened,
    date_posted: invoice.datePosted,
    notes: invoice.notes,
    active: invoice.active,
    posted_transaction_id: invoice.postedTransactionGuid,
    receivable_account_id: invoice.receivableAccountGuid,
    terms_id: invoice.termsGuid,
    billing_id: invoice.billingId,
    post_lot_id: invoice.postLotGuid,
    chargeback_owner_type: invoice.chargebackOwnerType,
    chargeback_owner_id: invoice.chargebackOwnerGuid,
    charge_amount: formatMoney(invoice.chargeAmount ?? money(0n), FRACTION),
    doc_link: invoice.docLink,
    total: formatMoney(invoiceTotal(document, invoice), FRACTION),
    outstanding: formatMoney(invoiceOutstandingBalance(document, invoice), FRACTION),
  };
}

export function invoiceLineView(
  document: GncXmlDocument,
  entry: XmlInvoiceEntry,
): InvoiceLineView {
  const totals = document.calculateEntryTotals(entry);
  return {
    line_id: entry.guid,
    invoice_id: entry.invoiceGuid,
    date: entry.date,
    description: entry.description,
    action: entry.action,
    notes: entry.notes,
    quantity: formatQuantityValue(entry.quantity),
    unit_price: formatMoney(entry.unitPrice, FRACTION),
    amount: formatMoney(totals.total, FRACTION),
    discount: formatQuantityValue(entry.discount),
    discount_type: entry.discountType,
    discount_how: entry.discountHow,
    discount_amount: formatMoney(totals.discount, FRACTION),
    net_amount: formatMoney(totals.net, FRACTION),
    tax: formatMoney(totals.tax, FRACTION),
    taxable: entry.taxable,
    tax_included: entry.taxIncluded,
    tax_table_id: entry.taxTableGuid,
    income_account_id: entry.incomeAccountGuid,
    income_account_path: accountPathOrGuid(document, entry.incomeAccountGuid),
  };
}

export function invoiceDetailView(
  document: GncXmlDocument,
  invoice: XmlInvoice,
): InvoiceDetailView {
  return {
    ...invoiceSummaryView(document, invoice),
    lines: document
      .invoiceEntries(invoice.guid)
      .map((entry) => invoiceLineView(document, entry)),
  };
}

export interface BillLineView {
  readonly line_id: string;
  readonly bill_id: string;
  readonly date: string;
  readonly description: string;
  readonly action: string;
  readonly notes: string;
  readonly payment_type: string | null;
  readonly quantity: string;
  readonly unit_price: string;
  readonly amount: string;
  readonly discount: string;
  readonly discount_type: string;
  readonly discount_how: string;
  readonly discount_amount: string;
  readonly net_amount: string;
  readonly tax: string;
  readonly taxable: boolean;
  readonly tax_included: boolean;
  readonly tax_table_id: string | null;
  readonly expense_account_id: string;
  readonly expense_account_path: string;
  readonly billable: boolean;
  readonly bill_to_owner_type: string | null;
  readonly bill_to_owner_id: string | null;
  readonly pulled_invoice_id: string | null;
}

export interface BillSummaryView {
  readonly bill_id: string;
  readonly bill_number: string;
  readonly vendor_id: string;
  readonly vendor_name: string | null;
  readonly owner_type: string;
  readonly owner_id: string;
  readonly is_credit_note: boolean;
  readonly currency: string | null;
  readonly date_opened: string;
  readonly date_posted: string | null;
  readonly notes: string;
  readonly active: boolean;
  readonly posted_transaction_id: string | null;
  readonly payable_account_id: string | null;
  readonly terms_id: string | null;
  readonly billing_id: string;
  readonly post_lot_id: string | null;
  readonly chargeback_owner_type: string | null;
  readonly chargeback_owner_id: string | null;
  readonly charge_amount: string;
  readonly doc_link: string | null;
  readonly total: string;
  readonly outstanding: string;
}

export interface BillDetailView extends BillSummaryView {
  readonly lines: readonly BillLineView[];
}

function billTotal(document: GncXmlDocument, bill: XmlBill): Money {
  return document
    .billEntries(bill.guid)
    .reduce(
      (total, entry) => addMoney(total, document.calculateEntryTotals(entry).total),
      money(0n),
    );
}

function billSummaryView(document: GncXmlDocument, bill: XmlBill): BillSummaryView {
  return {
    bill_id: bill.guid,
    bill_number: bill.billNumber,
    vendor_id: bill.vendorGuid,
    vendor_name: document.vendor(bill.vendorGuid)?.name ?? null,
    owner_type: bill.ownerType,
    owner_id: bill.ownerGuid,
    is_credit_note: bill.isCreditNote,
    currency: bill.currency?.id ?? null,
    date_opened: bill.dateOpened,
    date_posted: bill.datePosted,
    notes: bill.notes,
    active: bill.active,
    posted_transaction_id: bill.postedTransactionGuid,
    payable_account_id: bill.payableAccountGuid,
    terms_id: bill.termsGuid,
    billing_id: bill.billingId,
    post_lot_id: bill.postLotGuid,
    chargeback_owner_type: bill.chargebackOwnerType,
    chargeback_owner_id: bill.chargebackOwnerGuid,
    charge_amount: formatMoney(bill.chargeAmount ?? money(0n), FRACTION),
    doc_link: bill.docLink,
    total: formatMoney(billTotal(document, bill), FRACTION),
    outstanding: formatMoney(billOutstandingBalance(document, bill), FRACTION),
  };
}

export function billLineView(
  document: GncXmlDocument,
  entry: XmlBillEntry,
): BillLineView {
  const totals = document.calculateEntryTotals(entry);
  return {
    line_id: entry.guid,
    bill_id: entry.billGuid,
    date: entry.date,
    description: entry.description,
    action: entry.action,
    notes: entry.notes,
    payment_type: entry.paymentType,
    quantity: formatQuantityValue(entry.quantity),
    unit_price: formatMoney(entry.unitPrice, FRACTION),
    amount: formatMoney(totals.total, FRACTION),
    discount: formatQuantityValue(entry.discount),
    discount_type: entry.discountType,
    discount_how: entry.discountHow,
    discount_amount: formatMoney(totals.discount, FRACTION),
    net_amount: formatMoney(totals.net, FRACTION),
    tax: formatMoney(totals.tax, FRACTION),
    taxable: entry.taxable,
    tax_included: entry.taxIncluded,
    tax_table_id: entry.taxTableGuid,
    expense_account_id: entry.expenseAccountGuid,
    expense_account_path: accountPathOrGuid(document, entry.expenseAccountGuid),
    billable: entry.billable,
    bill_to_owner_type: entry.billToOwnerType,
    bill_to_owner_id: entry.billToOwnerGuid,
    pulled_invoice_id: entry.pulledInvoiceGuid,
  };
}

export function billDetailView(
  document: GncXmlDocument,
  bill: XmlBill,
): BillDetailView {
  return {
    ...billSummaryView(document, bill),
    lines: document
      .billEntries(bill.guid)
      .map((entry) => billLineView(document, entry)),
  };
}

export interface BusinessListFilter {
  /** Case-insensitive text matched against name, number, email, phone and notes. */
  readonly query?: string;
  /** Restrict to active or inactive business objects. */
  readonly active?: boolean;
}

function matchesText(query: string | undefined, values: readonly string[]): boolean {
  const needle = query?.trim().toLowerCase();
  if (!needle) return true;
  return values.some((value) => value.toLowerCase().includes(needle));
}

export function toolListCustomers(
  document: GncXmlDocument,
  args: BusinessListFilter = {},
): {
  customers: CustomerView[];
} {
  return {
    customers: document
      .customers()
      .map(toCustomerView)
      .filter(
        (customer) =>
          (args.active === undefined || customer.active === args.active) &&
          matchesText(args.query, [
            customer.name,
            customer.customer_number,
            customer.email,
            customer.phone,
            customer.notes,
            customer.address_name,
          ]),
      )
      .sort((left, right) => left.name.localeCompare(right.name)),
  };
}

export function toolGetCustomer(
  document: GncXmlDocument,
  args: { readonly customer_id: string },
): CustomerView {
  const customer = document.customer(args.customer_id);
  if (!customer) throw new GncXmlError(`unknown customer_id "${args.customer_id}"`);
  return toCustomerView(customer);
}

export function toolListVendors(
  document: GncXmlDocument,
  args: BusinessListFilter = {},
): {
  vendors: VendorView[];
} {
  return {
    vendors: document
      .vendors()
      .map(toVendorView)
      .filter(
        (vendor) =>
          (args.active === undefined || vendor.active === args.active) &&
          matchesText(args.query, [
            vendor.name,
            vendor.vendor_number,
            vendor.email,
            vendor.phone,
            vendor.notes,
            vendor.address_name,
          ]),
      )
      .sort((left, right) => left.name.localeCompare(right.name)),
  };
}

export function toolGetVendor(
  document: GncXmlDocument,
  args: { readonly vendor_id: string },
): VendorView {
  const vendor = document.vendor(args.vendor_id);
  if (!vendor) throw new GncXmlError(`unknown vendor_id "${args.vendor_id}"`);
  return toVendorView(vendor);
}

export interface InvoiceListFilter {
  readonly query?: string;
  readonly customer_id?: string;
  readonly owner_type?: string;
  readonly status?: "draft" | "posted" | "paid" | "unpaid";
  readonly from?: string;
  readonly to?: string;
}

function documentStatusMatches(
  doc: { readonly datePosted: string | null },
  outstanding: Money,
  status: InvoiceListFilter["status"],
): boolean {
  if (status === undefined) return true;
  if (status === "draft") return doc.datePosted === null;
  if (status === "posted") return doc.datePosted !== null;
  const open = doc.datePosted !== null && outstanding.num !== 0n;
  if (status === "unpaid") return open;
  // paid: posted and fully settled (credit notes settle to zero as well)
  return doc.datePosted !== null && outstanding.num === 0n;
}

export function toolListInvoices(
  document: GncXmlDocument,
  args: InvoiceListFilter = {},
): {
  invoices: InvoiceSummaryView[];
} {
  return {
    invoices: document
      .invoices()
      .map((invoice) => ({
        invoice,
        view: invoiceSummaryView(document, invoice),
      }))
      .filter(({ invoice, view }) => {
        const outstanding = invoiceOutstandingBalance(document, invoice);
        const day = invoice.dateOpened.slice(0, 10);
        return (
          (args.customer_id === undefined ||
            invoice.customerGuid === args.customer_id ||
            invoice.ownerGuid === args.customer_id) &&
          (args.owner_type === undefined || invoice.ownerType === args.owner_type) &&
          documentStatusMatches(invoice, outstanding, args.status) &&
          (args.from === undefined || day >= args.from) &&
          (args.to === undefined || day <= args.to) &&
          matchesText(args.query, [
            view.invoice_number,
            view.billing_id,
            view.notes,
            view.customer_name ?? "",
            view.owner_id,
          ])
        );
      })
      .map(({ view }) => view)
      .sort((left, right) => right.date_opened.localeCompare(left.date_opened)),
  };
}

export function toolGetInvoice(
  document: GncXmlDocument,
  args: { readonly invoice_id: string },
): InvoiceDetailView {
  const invoice = document.invoice(args.invoice_id);
  if (!invoice) throw new GncXmlError(`unknown invoice_id "${args.invoice_id}"`);
  return invoiceDetailView(document, invoice);
}

export interface BillListFilter {
  readonly query?: string;
  readonly vendor_id?: string;
  readonly owner_type?: string;
  readonly status?: "draft" | "posted" | "paid" | "unpaid";
  readonly from?: string;
  readonly to?: string;
}

export function toolListBills(
  document: GncXmlDocument,
  args: BillListFilter = {},
): {
  bills: BillSummaryView[];
} {
  return {
    bills: document
      .bills()
      .map((bill) => ({ bill, view: billSummaryView(document, bill) }))
      .filter(({ bill, view }) => {
        const outstanding = billOutstandingBalance(document, bill);
        const day = bill.dateOpened.slice(0, 10);
        return (
          (args.vendor_id === undefined ||
            bill.vendorGuid === args.vendor_id ||
            bill.ownerGuid === args.vendor_id) &&
          (args.owner_type === undefined || bill.ownerType === args.owner_type) &&
          documentStatusMatches(bill, outstanding, args.status) &&
          (args.from === undefined || day >= args.from) &&
          (args.to === undefined || day <= args.to) &&
          matchesText(args.query, [
            view.bill_number,
            view.billing_id,
            view.notes,
            view.vendor_name ?? "",
            view.owner_id,
          ])
        );
      })
      .map(({ view }) => view)
      .sort((left, right) => right.date_opened.localeCompare(left.date_opened)),
  };
}

export interface DueReminderArgs {
  readonly kind?: "invoice" | "bill";
  readonly as_of: string;
  readonly days_ahead?: number;
}

export interface DueReminderView {
  readonly kind: "invoice" | "bill";
  readonly document_id: string;
  readonly document_number: string;
  readonly owner_type: string;
  readonly owner_id: string;
  readonly owner_name: string | null;
  readonly date_opened: string;
  readonly date_posted: string | null;
  readonly due_date: string;
  /** Positive when past due as of `as_of`; negative when not yet due. */
  readonly days_overdue: number;
  readonly total: string;
  readonly outstanding: string;
  readonly currency: string | null;
}

function isoDayDiff(from: string, to: string): number {
  const toMs = Date.parse(`${to}T00:00:00Z`);
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  return Math.round((toMs - fromMs) / 86_400_000);
}

/**
 * Desktop GnuCash's Business -> Customer/Vendor -> Invoices/Bills Due
 * Reminder: posted, still-open customer invoices and vendor bills whose
 * due date (terms due date, falling back to the document date when no
 * terms are attached) is on or before `as_of + days_ahead`. Credit notes
 * are excluded because they are credits, not amounts due from/to the
 * party.
 */
export function toolDueReminders(
  document: GncXmlDocument,
  args: DueReminderArgs,
): {
  as_of: string;
  days_ahead: number;
  due: DueReminderView[];
} {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (!iso.test(args.as_of)) throw new GncXmlError("as_of must be YYYY-MM-DD");
  const daysAhead = args.days_ahead ?? 0;
  if (!Number.isInteger(daysAhead) || daysAhead < 0 || daysAhead > 3650) {
    throw new GncXmlError("days_ahead must be a whole number from 0 to 3650");
  }
  const cutoff = addDays(args.as_of, daysAhead);
  const due: DueReminderView[] = [];
  if (args.kind !== "bill") {
    for (const invoice of document.invoices()) {
      if (
        invoice.datePosted === null ||
        invoice.isCreditNote ||
        invoice.active === false
      ) {
        continue;
      }
      const outstanding = invoiceOutstandingBalance(document, invoice);
      if (outstanding.num <= 0n) continue;
      const customer = document.customer(invoice.ownerGuid);
      const terms =
        invoice.termsGuid !== null
          ? document.billTerm(invoice.termsGuid)
          : invoice.ownerType === "gncCustomer" && customer?.termsGuid
            ? document.billTerm(customer.termsGuid)
            : null;
      const dueDate = businessDueDate(terms, invoice.dateOpened.slice(0, 10));
      if (dueDate > cutoff) continue;
      due.push({
        kind: "invoice",
        document_id: invoice.guid,
        document_number: invoice.invoiceNumber,
        owner_type: invoice.ownerType,
        owner_id: invoice.ownerGuid,
        owner_name:
          document.customer(invoice.ownerGuid)?.name ??
          document.job(invoice.ownerGuid)?.name ??
          document.employee(invoice.ownerGuid)?.username ??
          null,
        date_opened: invoice.dateOpened.slice(0, 10),
        date_posted: invoice.datePosted?.slice(0, 10) ?? null,
        due_date: dueDate,
        days_overdue: isoDayDiff(dueDate, args.as_of),
        total: formatMoney(invoiceTotal(document, invoice), FRACTION),
        outstanding: formatMoney(outstanding, FRACTION),
        currency: invoice.currency?.id ?? null,
      });
    }
  }
  if (args.kind !== "invoice") {
    for (const bill of document.bills()) {
      if (bill.datePosted === null || bill.isCreditNote || bill.active === false) {
        continue;
      }
      const outstanding = billOutstandingBalance(document, bill);
      if (outstanding.num <= 0n) continue;
      const vendor = document.vendor(bill.ownerGuid);
      const terms =
        bill.termsGuid !== null
          ? document.billTerm(bill.termsGuid)
          : bill.ownerType === "gncVendor" && vendor?.termsGuid
            ? document.billTerm(vendor.termsGuid)
            : null;
      const dueDate = businessDueDate(terms, bill.dateOpened.slice(0, 10));
      if (dueDate > cutoff) continue;
      due.push({
        kind: "bill",
        document_id: bill.guid,
        document_number: bill.billNumber,
        owner_type: bill.ownerType,
        owner_id: bill.ownerGuid,
        owner_name:
          document.vendor(bill.ownerGuid)?.name ??
          document.job(bill.ownerGuid)?.name ??
          document.employee(bill.ownerGuid)?.username ??
          null,
        date_opened: bill.dateOpened.slice(0, 10),
        date_posted: bill.datePosted?.slice(0, 10) ?? null,
        due_date: dueDate,
        days_overdue: isoDayDiff(dueDate, args.as_of),
        total: formatMoney(billTotal(document, bill), FRACTION),
        outstanding: formatMoney(outstanding, FRACTION),
        currency: bill.currency?.id ?? null,
      });
    }
  }
  due.sort((left, right) => {
    if (left.due_date !== right.due_date)
      return left.due_date.localeCompare(right.due_date);
    return left.document_number.localeCompare(right.document_number);
  });
  return { as_of: args.as_of, days_ahead: daysAhead, due };
}

export function toolGetBill(
  document: GncXmlDocument,
  args: { readonly bill_id: string },
): BillDetailView {
  const bill = document.bill(args.bill_id);
  if (!bill) throw new GncXmlError(`unknown bill_id "${args.bill_id}"`);
  return billDetailView(document, bill);
}

export function toolCashFlowStatement(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: { readonly from?: string; readonly to?: string },
  beginningCash: Money,
): {
  rows: Array<{
    account: string;
    account_id: string | null;
    amount: string;
    placeholder: boolean;
  }>;
  cash_in: string;
  cash_out: string;
  net_change: string;
  beginning_cash: string;
  ending_cash: string;
} {
  const period: ReportPeriod = {
    ...(args.from !== undefined ? { from: args.from } : {}),
    ...(args.to !== undefined ? { to: args.to } : {}),
  };
  const flow = cashFlowStatement(accounts, splits, period, beginningCash);
  return {
    rows: flow.rows.map((row) => ({
      account: row.account,
      account_id: row.guid ?? null,
      amount: formatMoney(row.amount, FRACTION),
      placeholder: Boolean(row.placeholder),
    })),
    cash_in: formatMoney(flow.cashIn, FRACTION),
    cash_out: formatMoney(flow.cashOut, FRACTION),
    net_change: formatMoney(flow.netChange, FRACTION),
    beginning_cash: formatMoney(flow.beginningCash, FRACTION),
    ending_cash: formatMoney(flow.endingCash, FRACTION),
  };
}

export function toolAccountSummary(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  totals: ReadonlyMap<string, Money>,
): {
  rows: Array<{
    account_id: string;
    account_path: string;
    account_type: string;
    depth: number;
    balance: string;
    total: string;
    placeholder: boolean;
  }>;
  totals_by_type: Array<{ type: string; total: string }>;
} {
  const summary = accountSummaryFromTotals(accounts, totals);
  return {
    rows: summary.rows.map((row) => ({
      account_id: row.guid,
      account_path: accountPathOrGuid(document, row.guid),
      account_type: row.accountType,
      depth: row.depth,
      balance: formatMoney(row.balance, FRACTION),
      total: formatMoney(row.total, FRACTION),
      placeholder: row.placeholder,
    })),
    totals_by_type: [...summary.totalsByType.entries()]
      .filter(([, total]) => total.num !== 0n)
      .map(([type, total]) => ({
        type,
        total: formatMoney(total, FRACTION),
      })),
  };
}

export function toolTransactionReport(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly from?: string;
    readonly to?: string;
    readonly account_id?: string;
    readonly include_closing?: boolean;
    readonly include_voided?: boolean;
  },
): {
  rows: Array<{
    transaction_id: string | null;
    date: string;
    description: string;
    account_id: string;
    account_path: string;
    debit: string;
    credit: string;
    memo?: string;
    running_balance?: string;
  }>;
  total_debits: string;
  total_credits: string;
} {
  const period: ReportPeriod = {
    ...(args.from !== undefined ? { from: args.from } : {}),
    ...(args.to !== undefined ? { to: args.to } : {}),
  };
  const report = transactionReport(accounts, splits, {
    period,
    ...(args.account_id !== undefined ? { accountGuid: args.account_id } : {}),
    ...(args.include_closing ? { includeClosing: true } : {}),
    ...(args.include_voided ? { includeVoided: true } : {}),
  });
  return {
    rows: report.rows.map((row) => ({
      transaction_id: row.transactionGuid ?? null,
      date: row.date,
      description: row.description,
      account_id: row.accountGuid,
      account_path: accountPathOrGuid(document, row.accountGuid),
      debit: formatMoney(row.debit, FRACTION),
      credit: formatMoney(row.credit, FRACTION),
      ...(row.memo !== undefined ? { memo: row.memo } : {}),
      ...(row.runningBalance !== undefined
        ? { running_balance: formatMoney(row.runningBalance, FRACTION) }
        : {}),
    })),
    total_debits: formatMoney(report.totalDebits, FRACTION),
    total_credits: formatMoney(report.totalCredits, FRACTION),
  };
}

export const MCP_TAX_SCHEDULE_DISCLAIMER =
  "This report reshapes your own real numbers into this IRS schedule's line items. It is not tax advice, and Saldima is not a tax preparer. Have your tax professional confirm every line before you file.";

export function toolTaxSchedule(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  templateId: string | null,
  args: {
    readonly schedule: string;
    readonly from?: string;
    readonly to?: string;
    readonly qjv?: boolean;
    readonly filer_a_percent?: string;
    readonly filer_a?: string;
    readonly filer_b?: string;
  },
): {
  schedule: string;
  rows: Array<{
    code: string;
    label: string;
    kind: string;
    amount: string;
    accounts: Array<{
      account_id: string;
      account_path: string;
      amount: string;
      suggested: boolean;
    }>;
    filer_a?: string;
    filer_b?: string;
  }>;
  unmapped: Array<{
    account_id: string;
    account_path: string;
    account_type: string;
    amount: string;
  }>;
  total_income: string;
  total_expenses: string;
  net_amount: string;
  tax_name: string;
  tax_type: string;
  filer_totals?: {
    income: { filer_a: string; filer_b: string };
    expenses: { filer_a: string; filer_b: string };
    net: { filer_a: string; filer_b: string };
  };
  disclaimer: string;
} {
  if (args.schedule !== "C" && args.schedule !== "E") {
    throw new GncXmlError('schedule must be "C" or "E"');
  }
  if (args.schedule === "E" && args.qjv) {
    throw new GncXmlError("qjv is only supported for Schedule C");
  }
  const period: ReportPeriod = {
    ...(args.from !== undefined ? { from: args.from } : {}),
    ...(args.to !== undefined ? { to: args.to } : {}),
  };
  let qjvPercent: Money | undefined;
  if (args.schedule === "C" && args.qjv) {
    const raw = (args.filer_a_percent ?? "50").trim() || "50";
    let parsed: Money;
    try {
      parsed = parseDecimal(raw);
    } catch {
      throw new GncXmlError("filer_a_percent must be a number from 0 to 100");
    }
    if (parsed.num < 0n || parsed.num > parsed.denom * 100n) {
      throw new GncXmlError("filer_a_percent must be a number from 0 to 100");
    }
    qjvPercent = parsed;
  }
  const argsOptions = {
    period,
    templateId,
    ...(qjvPercent ? { qjvFilerAPercent: qjvPercent } : {}),
  };
  const report =
    args.schedule === "C"
      ? scheduleCReport(accounts, splits, argsOptions)
      : scheduleEReport(accounts, splits, argsOptions);
  return {
    schedule: report.schedule,
    rows: report.rows.map((row) => ({
      code: row.code,
      label: row.label,
      kind: row.kind,
      amount: formatMoney(row.amount, FRACTION),
      accounts: row.accounts.map((account) => ({
        account_id: account.guid,
        account_path: accountPathOrGuid(document, account.guid),
        amount: formatMoney(account.amount, FRACTION),
        suggested: account.suggested,
      })),
      ...(row.filerA !== undefined
        ? { filer_a: formatMoney(row.filerA, FRACTION) }
        : {}),
      ...(row.filerB !== undefined
        ? { filer_b: formatMoney(row.filerB, FRACTION) }
        : {}),
    })),
    unmapped: report.unmapped.map((row) => ({
      account_id: row.guid,
      account_path: accountPathOrGuid(document, row.guid),
      account_type: row.accountType,
      amount: formatMoney(row.amount, FRACTION),
    })),
    total_income: formatMoney(report.totalIncome, FRACTION),
    total_expenses: formatMoney(report.totalExpenses, FRACTION),
    net_amount: formatMoney(report.netAmount, FRACTION),
    tax_name: document.bookOptions().taxName,
    tax_type: document.bookOptions().taxType,
    ...(report.filerTotals
      ? {
          filer_totals: {
            income: {
              filer_a: formatMoney(report.filerTotals.income.filerA, FRACTION),
              filer_b: formatMoney(report.filerTotals.income.filerB, FRACTION),
            },
            expenses: {
              filer_a: formatMoney(report.filerTotals.expenses.filerA, FRACTION),
              filer_b: formatMoney(report.filerTotals.expenses.filerB, FRACTION),
            },
            net: {
              filer_a: formatMoney(report.filerTotals.net.filerA, FRACTION),
              filer_b: formatMoney(report.filerTotals.net.filerB, FRACTION),
            },
          },
        }
      : {}),
    disclaimer: MCP_TAX_SCHEDULE_DISCLAIMER,
  };
}

// MARK: - New parity read tools: aging, portfolio, calculator, loan, TXF, business objects

function agingReportJson(report: AgingReport): {
  kind: "receivable" | "payable";
  as_of: string;
  rows: Array<{
    document_id: string;
    kind: "invoice" | "bill";
    number: string;
    party: string;
    date: string;
    due_date: string;
    total: string;
    paid: string;
    outstanding: string;
    current: string;
    days_1_30: string;
    days_31_60: string;
    days_61_90: string;
    over_90: string;
  }>;
  totals: {
    total: string;
    paid: string;
    outstanding: string;
    current: string;
    days_1_30: string;
    days_31_60: string;
    days_61_90: string;
    over_90: string;
  };
} {
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    kind: report.kind,
    as_of: report.asOf,
    rows: report.rows.map((row) => ({
      document_id: row.guid,
      kind: row.kind,
      number: row.number,
      party: row.party,
      date: row.date,
      due_date: row.dueDate,
      total: format(row.total),
      paid: format(row.paid),
      outstanding: format(row.outstanding),
      current: format(row.current),
      days_1_30: format(row.days1To30),
      days_31_60: format(row.days31To60),
      days_61_90: format(row.days61To90),
      over_90: format(row.over90),
    })),
    totals: {
      total: format(report.totals.total),
      paid: format(report.totals.paid),
      outstanding: format(report.totals.outstanding),
      current: format(report.totals.current),
      days_1_30: format(report.totals.days1To30),
      days_31_60: format(report.totals.days31To60),
      days_61_90: format(report.totals.days61To90),
      over_90: format(report.totals.over90),
    },
  };
}

export function toolAgingReport(
  document: GncXmlDocument,
  args: { readonly kind: "receivable" | "payable"; readonly as_of: string },
): ReturnType<typeof agingReportJson> {
  const asOf = args.as_of;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    throw new GncXmlError("as_of must be YYYY-MM-DD");
  }
  return agingReportJson(documentAgingReport(document, args.kind, asOf));
}

export function toolOwnerReport(
  document: GncXmlDocument,
  args: {
    readonly kind: "customer" | "vendor" | "employee" | "job";
    readonly owner_id: string;
    readonly as_of: string;
  },
): {
  kind: "customer" | "vendor" | "employee" | "job";
  as_of: string;
  owner: {
    owner_id: string;
    name: string;
    number: string;
    email: string;
    phone: string;
    address: string;
  };
  events: Array<{
    date: string;
    type: string;
    document_id: string | null;
    transaction_id: string | null;
    number: string;
    description: string;
    amount: string;
    running_balance: string;
  }>;
  totals: {
    charged: string;
    paid: string;
    outstanding: string;
  };
  aging: ReturnType<typeof agingReportJson>;
} {
  if (
    args.kind !== "customer" &&
    args.kind !== "vendor" &&
    args.kind !== "employee" &&
    args.kind !== "job"
  ) {
    throw new GncXmlError('kind must be "customer", "vendor", "employee" or "job"');
  }
  const report = ownerReport(document, args.kind, args.owner_id, args.as_of);
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    kind: report.kind,
    as_of: report.asOf,
    owner: {
      owner_id: report.owner.guid,
      name: report.owner.name,
      number: report.owner.number,
      email: report.owner.email,
      phone: report.owner.phone,
      address: report.owner.address,
    },
    events: report.events.map((event) => ({
      date: event.date,
      type: event.type,
      document_id: event.documentGuid,
      transaction_id: event.transactionGuid,
      number: event.number,
      description: event.description,
      amount: format(event.amount),
      running_balance: format(event.runningBalance),
    })),
    totals: {
      charged: format(report.totals.charged),
      paid: format(report.totals.paid),
      outstanding: format(report.totals.outstanding),
    },
    aging: agingReportJson(report.aging),
  };
}

export function toolPortfolioReport(
  document: GncXmlDocument,
  args: { readonly as_of: string; readonly currency: string },
): {
  as_of: string;
  currency: string;
  holdings: Array<{
    account_id: string;
    account_path: string;
    symbol: string;
    units: string;
    book_value: string;
    price: string | null;
    price_date: string | null;
    market_value: string | null;
    unrealized_gain: string | null;
  }>;
  total_book_value: string;
  total_market_value: string;
  total_unrealized_gain: string;
  unpriced_accounts: number;
} {
  const asOf = args.as_of;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    throw new GncXmlError("as_of must be YYYY-MM-DD");
  }
  const holdingsAccounts = document
    .accounts()
    .filter((account) => account.type === "STOCK" || account.type === "MUTUAL");
  const transactions = holdingsAccounts.length > 0 ? document.transactions() : [];
  const holdings = holdingsAccounts.map((account) => {
    let units = money(0n);
    let bookValue = money(0n);
    for (const transaction of transactions) {
      if (transaction.datePosted.slice(0, 10) > asOf) continue;
      for (const split of transaction.splits) {
        if (split.accountGuid !== account.guid) continue;
        units = addMoney(units, split.quantity);
        bookValue = addMoney(bookValue, split.value);
      }
    }
    const priceEntry = account.commodity
      ? document.nearestPrice(
          account.commodity,
          { space: "CURRENCY", id: args.currency },
          asOf,
        )
      : null;
    return {
      accountGuid: account.guid,
      account: accountPathOrGuid(document, account.guid),
      symbol: account.commodity?.id ?? account.name,
      units,
      bookValue,
      price: priceEntry?.value ?? null,
      priceDate: priceEntry?.time.slice(0, 10) ?? null,
      priceCurrency: priceEntry?.currency.id ?? null,
      marketValue: priceEntry ? multiplyMoney(units, priceEntry.value) : null,
    };
  });
  const report = portfolioReport(holdings, { asOf, currency: args.currency });
  const format = (value: Money): string => formatMoney(value, FRACTION);
  return {
    as_of: report.asOf,
    currency: report.currency,
    holdings: report.holdings.map((row) => ({
      account_id: row.accountGuid,
      account_path: row.account,
      symbol: row.symbol,
      units: formatDecimal(row.units, 6),
      book_value: format(row.bookValue),
      price: row.price ? formatDecimal(row.price, 6) : null,
      price_date: row.priceDate,
      market_value: row.marketValue ? format(row.marketValue) : null,
      unrealized_gain: row.unrealizedGain ? format(row.unrealizedGain) : null,
    })),
    total_book_value: format(report.totalBookValue),
    total_market_value: format(report.totalMarketValue),
    total_unrealized_gain: format(report.totalUnrealizedGain),
    unpriced_accounts: report.unpricedAccounts,
  };
}

export function toolBalanceForecastReport(
  document: GncXmlDocument,
  accounts: readonly ReportAccount[],
  args: {
    readonly from: string;
    readonly to: string;
    readonly interval?: "day" | "week" | "month";
    readonly currency: string;
    readonly account_id?: string;
  },
): {
  from: string;
  to: string;
  interval: string;
  currency: string;
  account_ids: string[];
  points: Array<{
    date: string;
    balance: string;
    scheduled_change: string;
  }>;
  scheduled_occurrences: Array<{
    date: string;
    scheduled_transaction_id: string;
    name: string;
    amount: string;
  }>;
  minimum_balance: string;
  ending_balance: string;
} {
  const report = balanceForecastReport(document, accounts, {
    from: args.from,
    to: args.to,
    interval: args.interval ?? "month",
    currency: args.currency,
    ...(args.account_id !== undefined ? { accountGuids: [args.account_id] } : {}),
  });
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  return {
    from: report.from,
    to: report.to,
    interval: report.interval,
    currency: report.currency,
    account_ids: [...report.accountGuids],
    points: report.points.map((point) => ({
      date: point.date,
      balance: moneyText(point.balance),
      scheduled_change: moneyText(point.scheduledChange),
    })),
    scheduled_occurrences: report.scheduledOccurrences.map((occurrence) => ({
      date: occurrence.date,
      scheduled_transaction_id: occurrence.scheduledTransactionGuid,
      name: occurrence.name,
      amount: moneyText(occurrence.amount),
    })),
    minimum_balance: moneyText(report.minimumBalance),
    ending_balance: moneyText(report.endingBalance),
  };
}

export function toolTransactionBreakdownReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly account_id: string;
    readonly from: string;
    readonly to: string;
    readonly description_filter?: string;
  },
): {
  account_id: string;
  from: string;
  to: string;
  columns: Array<{ account_id: string; account: string }>;
  rows: Array<{
    transaction_id: string;
    date: string;
    num: string;
    description: string;
    total: string;
    amounts: Record<string, string>;
  }>;
  totals: { total: string; by_account: Record<string, string> };
} {
  const report = transactionBreakdownReport(accounts, splits, {
    accountGuid: args.account_id,
    from: args.from,
    to: args.to,
    ...(args.description_filter !== undefined
      ? { descriptionFilter: args.description_filter }
      : {}),
  });
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  const amounts: Record<string, string> = {};
  for (const column of report.columns) {
    amounts[column.accountGuid] = moneyText(
      report.rows.reduce(
        (sum, row) => addMoney(sum, row.amounts.get(column.accountGuid) ?? money(0n)),
        money(0n),
      ),
    );
  }
  const totalsByAccount: Record<string, string> = {};
  for (const [guid, value] of report.totals.byAccount) {
    totalsByAccount[guid] = moneyText(value);
  }
  return {
    account_id: report.accountGuid,
    from: report.from,
    to: report.to,
    columns: report.columns.map((column) => ({
      account_id: column.accountGuid,
      account: column.account,
    })),
    rows: report.rows.map((row) => {
      const rowAmounts: Record<string, string> = {};
      for (const column of report.columns) {
        rowAmounts[column.accountGuid] = moneyText(
          row.amounts.get(column.accountGuid) ?? money(0n),
        );
      }
      return {
        transaction_id: row.transactionGuid,
        date: row.date,
        num: row.num,
        description: row.description,
        total: moneyText(row.total),
        amounts: rowAmounts,
      };
    }),
    totals: {
      total: moneyText(report.totals.total),
      by_account: totalsByAccount,
    },
  };
}

export function toolGetBookOptions(document: GncXmlDocument): {
  company_name: string;
  company_address: string;
  company_id: string;
  company_phone: string;
  company_fax: string;
  company_website_url: string;
  company_email: string;
  company_contact_person: string;
  invoice_style: string;
  invoice_footer: string;
  use_trading_accounts: boolean;
  auto_read_only_days: number;
  use_split_action_for_number: boolean;
  default_customer_tax_table_id: string | null;
  default_vendor_tax_table_id: string | null;
  fancy_date_format: string;
  fancy_date_months: string;
  fancy_date_years: boolean;
  fancy_date_custom: string;
  tax_number: string;
  tax_name: string;
  tax_type: string;
  counters: Record<string, { value: number; format: string }>;
} {
  const info = document.bookBusinessInfo();
  const options = document.bookOptions();
  return {
    company_name: info.companyName,
    company_address: info.companyAddress,
    company_id: info.companyId,
    company_phone: info.companyPhone,
    company_fax: info.companyFax,
    company_website_url: info.companyWebsiteUrl,
    company_email: info.companyEmail,
    company_contact_person: info.companyContactPerson,
    invoice_style: info.invoiceStyle,
    invoice_footer: info.invoiceFooter,
    use_trading_accounts: options.useTradingAccounts,
    auto_read_only_days: options.autoReadOnlyDays,
    use_split_action_for_number: options.useSplitActionForNumber,
    default_customer_tax_table_id: options.defaultCustomerTaxTableGuid,
    default_vendor_tax_table_id: options.defaultVendorTaxTableGuid,
    fancy_date_format: options.fancyDateFormat.format,
    fancy_date_months: options.fancyDateFormat.months,
    fancy_date_years: options.fancyDateFormat.years,
    fancy_date_custom: options.fancyDateFormat.custom,
    tax_number: options.taxNumber,
    tax_name: options.taxName,
    tax_type: options.taxType,
    counters: Object.fromEntries(
      Object.entries(options.counters).map(([kind, state]) => [
        kind,
        { value: state.value, format: state.format },
      ]),
    ),
  };
}

function ratePercent(rate: Money | null): string | null {
  if (rate === null) return null;
  const percent = multiplyMoney(rate, money(100n));
  return `${formatRational(percent, 4)}%`;
}

export function toolAdvancedPortfolioReport(
  document: GncXmlDocument,
  args: {
    readonly as_of: string;
    readonly currency: string;
    readonly basis_method?: "average" | "fifo" | "filo";
    readonly include_zero_shares?: boolean;
    readonly include_brokerage?: boolean;
  },
): {
  as_of: string;
  currency: string;
  basis_method: string;
  holdings: Array<{
    account_id: string;
    account_path: string;
    symbol: string;
    units: string;
    price: string | null;
    price_date: string | null;
    market_value: string | null;
    basis: string;
    money_in: string;
    money_out: string;
    realized_gain: string;
    unrealized_gain: string | null;
    total_gain: string;
    rate_of_gain: string | null;
    income: string;
    brokerage: string;
    total_return: string;
    rate_of_return: string | null;
    income_account_ids: string[];
  }>;
  totals: {
    basis: string;
    market_value: string;
    money_in: string;
    money_out: string;
    realized_gain: string;
    unrealized_gain: string;
    total_gain: string;
    income: string;
    brokerage: string;
    total_return: string;
    rate_of_gain: string | null;
    rate_of_return: string | null;
  };
  unpriced_accounts: number;
} {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.as_of)) {
    throw new GncXmlError("as_of must be YYYY-MM-DD");
  }
  const report = advancedPortfolioReport(document, {
    asOf: args.as_of,
    currency: args.currency,
    ...(args.basis_method !== undefined ? { basisMethod: args.basis_method } : {}),
    ...(args.include_zero_shares !== undefined
      ? { includeZeroShares: args.include_zero_shares }
      : {}),
    ...(args.include_brokerage !== undefined
      ? { includeBrokerage: args.include_brokerage }
      : {}),
  });
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  const quantityText = (value: Money): string =>
    formatDecimal(value, 6).replace(/0+$/, "").replace(/\.$/, "");
  return {
    as_of: report.asOf,
    currency: report.currency,
    basis_method: report.basisMethod,
    holdings: report.holdings.map((row) => ({
      account_id: row.accountGuid,
      account_path: row.account,
      symbol: row.symbol,
      units: quantityText(row.units),
      price: row.price ? formatRational(row.price, 8) : null,
      price_date: row.priceDate,
      market_value: row.marketValue ? moneyText(row.marketValue) : null,
      basis: moneyText(row.basis),
      money_in: moneyText(row.moneyIn),
      money_out: moneyText(row.moneyOut),
      realized_gain: moneyText(row.realizedGain),
      unrealized_gain: row.unrealizedGain ? moneyText(row.unrealizedGain) : null,
      total_gain: moneyText(row.totalGain),
      rate_of_gain: ratePercent(row.rateOfGain),
      income: moneyText(row.income),
      brokerage: moneyText(row.brokerage),
      total_return: moneyText(row.totalReturn),
      rate_of_return: ratePercent(row.rateOfReturn),
      income_account_ids: [...row.incomeAccountGuids],
    })),
    totals: {
      basis: moneyText(report.totals.basis),
      market_value: moneyText(report.totals.marketValue),
      money_in: moneyText(report.totals.moneyIn),
      money_out: moneyText(report.totals.moneyOut),
      realized_gain: moneyText(report.totals.realizedGain),
      unrealized_gain: moneyText(report.totals.unrealizedGain),
      total_gain: moneyText(report.totals.totalGain),
      income: moneyText(report.totals.income),
      brokerage: moneyText(report.totals.brokerage),
      total_return: moneyText(report.totals.totalReturn),
      rate_of_gain: ratePercent(report.totals.rateOfGain),
      rate_of_return: ratePercent(report.totals.rateOfReturn),
    },
    unpriced_accounts: report.unpricedAccounts,
  };
}

export function toolInvestmentLotsReport(
  document: GncXmlDocument,
  args: {
    readonly as_of?: string;
    readonly currency: string;
    readonly include_closed?: boolean;
  },
): {
  as_of: string;
  currency: string;
  rows: Array<{
    lot_id: string;
    account_id: string;
    account_path: string;
    symbol: string;
    title: string;
    opened: string;
    closed: string | null;
    bought_units: string;
    bought_value: string;
    sold_splits: number;
    sold_units: string;
    sold_basis: string;
    sold_value: string;
    end_units: string;
    end_basis: string;
    end_price: string | null;
    end_value: string | null;
    realized_gain: string;
    realized_roi: string | null;
    unrealized_gain: string | null;
    unrealized_roi: string | null;
  }>;
  totals: {
    bought_value: string;
    sold_value: string;
    sold_basis: string;
    realized_gain: string;
    end_basis: string;
    end_value: string;
    unrealized_gain: string;
  };
} {
  const asOf = args.as_of ?? "9999-12-31";
  if (asOf !== "9999-12-31" && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    throw new GncXmlError("as_of must be YYYY-MM-DD");
  }
  const report = investmentLotsReport(document, {
    asOf,
    currency: args.currency,
    ...(args.include_closed !== undefined
      ? { includeClosed: args.include_closed }
      : {}),
  });
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  const quantityText = (value: Money): string =>
    formatDecimal(value, 6).replace(/0+$/, "").replace(/\.$/, "");
  const rateText = (value: Money | null): string | null =>
    value === null ? null : ratePercent(value);
  return {
    as_of: report.asOf,
    currency: report.currency,
    rows: report.rows.map((row) => ({
      lot_id: row.lotGuid,
      account_id: row.accountGuid,
      account_path: row.account,
      symbol: row.symbol,
      title: row.title,
      opened: row.opened,
      closed: row.closed,
      bought_units: quantityText(row.boughtUnits),
      bought_value: moneyText(row.boughtValue),
      sold_splits: row.soldSplits,
      sold_units: quantityText(row.soldUnits),
      sold_basis: moneyText(row.soldBasis),
      sold_value: moneyText(row.soldValue),
      end_units: quantityText(row.endUnits),
      end_basis: moneyText(row.endBasis),
      end_price: row.endPrice ? formatRational(row.endPrice, 8) : null,
      end_value: row.endValue ? moneyText(row.endValue) : null,
      realized_gain: moneyText(row.realizedGain),
      realized_roi: rateText(row.realizedRoi),
      unrealized_gain: row.unrealizedGain ? moneyText(row.unrealizedGain) : null,
      unrealized_roi: rateText(row.unrealizedRoi),
    })),
    totals: {
      bought_value: moneyText(report.totals.boughtValue),
      sold_value: moneyText(report.totals.soldValue),
      sold_basis: moneyText(report.totals.soldBasis),
      realized_gain: moneyText(report.totals.realizedGain),
      end_basis: moneyText(report.totals.endBasis),
      end_value: moneyText(report.totals.endValue),
      unrealized_gain: moneyText(report.totals.unrealizedGain),
    },
  };
}

export function toolIfrsCostBasisReport(
  document: GncXmlDocument,
  args: {
    readonly from?: string;
    readonly to?: string;
    readonly account_id?: string;
    readonly currency: string;
  },
): {
  from: string | null;
  to: string | null;
  account_id: string | null;
  currency: string;
  rows: Array<{
    date: string;
    transaction_id: string;
    description: string;
    type: string;
    trans_units: string;
    cumulative_units: string;
    purchase_value: string;
    purchase_cost: string;
    dividends: string;
    proceeds_value: string;
    proceeds_cost: string;
    cumulative_average_cost_basis: string;
    average_cost_per_unit: string | null;
    average_cost_basis_of_sale: string;
    net_proceeds: string;
    gain_post_commission: string;
    gain_pre_commission: string;
    cumulative_gross_profit: string;
    cumulative_net_profit: string;
    cumulative_total_return: string;
  }>;
  accounts: Array<{
    account_id: string;
    account_path: string;
    symbol: string;
    ending_units: string;
    ending_average_cost_basis: string;
    realized_gain: string;
    total_return: string;
  }>;
} {
  if (args.from !== undefined) requiredDateArg("from", args.from);
  if (args.to !== undefined) requiredDateArg("to", args.to);
  const report = ifrsCostBasisReport(document, {
    ...(args.from !== undefined ? { from: args.from } : {}),
    ...(args.to !== undefined ? { to: args.to } : {}),
    ...(args.account_id !== undefined ? { accountGuid: args.account_id } : {}),
    currency: args.currency,
  });
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  const quantityText = (value: Money): string =>
    formatDecimal(value, 6).replace(/0+$/, "").replace(/\.$/, "");
  return {
    from: report.from ?? null,
    to: report.to ?? null,
    account_id: report.accountGuid,
    currency: report.currency,
    rows: report.rows.map((row) => ({
      date: row.date,
      transaction_id: row.transactionGuid,
      description: row.description,
      type: row.type,
      trans_units: quantityText(row.transUnits),
      cumulative_units: quantityText(row.cumulativeUnits),
      purchase_value: moneyText(row.purchaseValue),
      purchase_cost: moneyText(row.purchaseCost),
      dividends: moneyText(row.dividends),
      proceeds_value: moneyText(row.proceedsValue),
      proceeds_cost: moneyText(row.proceedsCost),
      cumulative_average_cost_basis: moneyText(row.cumulativeAverageCostBasis),
      average_cost_per_unit: row.averageCostPerUnit
        ? formatRational(row.averageCostPerUnit, 8)
        : null,
      average_cost_basis_of_sale: moneyText(row.averageCostBasisOfSale),
      net_proceeds: moneyText(row.netProceeds),
      gain_post_commission: moneyText(row.gainPostCommission),
      gain_pre_commission: moneyText(row.gainPreCommission),
      cumulative_gross_profit: moneyText(row.cumulativeGrossProfit),
      cumulative_net_profit: moneyText(row.cumulativeNetProfit),
      cumulative_total_return: moneyText(row.cumulativeTotalReturn),
    })),
    accounts: report.accounts.map((account) => ({
      account_id: account.accountGuid,
      account_path: account.account,
      symbol: account.symbol,
      ending_units: quantityText(account.endingUnits),
      ending_average_cost_basis: moneyText(account.endingAverageCostBasis),
      realized_gain: moneyText(account.realizedGain),
      total_return: moneyText(account.totalReturn),
    })),
  };
}

export function toolPriceScatterReport(
  document: GncXmlDocument,
  args: {
    readonly commodity_space: string;
    readonly commodity_id: string;
    readonly currency: string;
    readonly from: string;
    readonly to: string;
    readonly source?: "pricedb" | "actual-transactions" | "weighted-average";
    readonly invert?: boolean;
  },
): {
  commodity: string;
  currency: string;
  from: string;
  to: string;
  source: string;
  invert: boolean;
  points: Array<{
    date: string;
    time: string;
    value: string;
    transaction_id: string | null;
  }>;
} {
  requiredDateArg("from", args.from);
  requiredDateArg("to", args.to);
  const report = priceScatterReport(document, {
    commodity: { space: args.commodity_space, id: args.commodity_id },
    currency: { space: "CURRENCY", id: args.currency },
    from: args.from,
    to: args.to,
    ...(args.source !== undefined ? { source: args.source } : {}),
    ...(args.invert !== undefined ? { invert: args.invert } : {}),
  });
  return {
    commodity: `${report.commodity.space}:${report.commodity.id}`,
    currency: report.currency.id,
    from: report.from,
    to: report.to,
    source: report.source,
    invert: report.invert,
    points: report.points.map((point) => ({
      date: point.date,
      time: point.time,
      value: formatRational(point.value, 8),
      transaction_id: point.transactionGuid,
    })),
  };
}

export function toolFinancialCalculator(args: {
  readonly solve_for:
    | "future_value"
    | "present_value"
    | "payment"
    | "periods"
    | "periodic_rate";
  readonly present_value?: string | undefined;
  readonly future_value?: string | undefined;
  readonly payment?: string | undefined;
  readonly periodic_rate?: string | undefined;
  readonly periods?: number | undefined;
  readonly due_at_beginning?: boolean | undefined;
}): {
  solve_for: string;
  present_value: string;
  future_value: string;
  payment: string;
  periodic_rate: string;
  periods: string;
  due_at_beginning: boolean;
  formula: string;
} {
  const parseOptional = (value: string | undefined): Money | undefined =>
    value === undefined ? undefined : parseDecimal(value);
  try {
    const presentValue = parseOptional(args.present_value);
    const futureValue = parseOptional(args.future_value);
    const payment = parseOptional(args.payment);
    const periodicRate = parseOptional(args.periodic_rate);
    const result = financialCalculator({
      solveFor: args.solve_for,
      ...(presentValue !== undefined ? { presentValue } : {}),
      ...(futureValue !== undefined ? { futureValue } : {}),
      ...(payment !== undefined ? { payment } : {}),
      ...(periodicRate !== undefined ? { periodicRate } : {}),
      ...(args.periods !== undefined ? { periods: args.periods } : {}),
      dueAtBeginning: args.due_at_beginning ?? false,
    });
    return {
      solve_for: result.solveFor,
      present_value: result.presentValue,
      future_value: result.futureValue,
      payment: result.payment,
      periodic_rate: result.periodicRate,
      periods: result.periods,
      due_at_beginning: result.dueAtBeginning,
      formula: result.formula,
    };
  } catch (error) {
    throw new GncXmlError(error instanceof Error ? error.message : String(error));
  }
}

export function toolLoanRepaymentSchedule(args: {
  readonly principal: string;
  readonly annual_rate_percent: string;
  readonly term_months: number;
  readonly first_payment_date: string;
  readonly extra_monthly?: string | undefined;
}): {
  principal: string;
  annual_rate_percent: string;
  monthly_rate: string;
  term_months: number;
  scheduled_payment: string;
  total_interest: string;
  total_paid: string;
  rows: Array<{
    payment_number: number;
    date: string;
    payment: string;
    interest: string;
    principal: string;
    balance: string;
  }>;
} {
  try {
    const schedule = loanRepaymentSchedule({
      principal: parseDecimal(args.principal),
      annualRatePercent: args.annual_rate_percent,
      termMonths: args.term_months,
      firstPaymentDate: args.first_payment_date,
      ...(args.extra_monthly !== undefined
        ? { extraMonthly: parseDecimal(args.extra_monthly) }
        : {}),
    });
    const format = (value: Money): string => formatMoney(value, FRACTION);
    return {
      principal: format(schedule.principal),
      annual_rate_percent: schedule.annualRatePercent,
      monthly_rate: schedule.monthlyRate,
      term_months: schedule.termMonths,
      scheduled_payment: format(schedule.scheduledPayment),
      total_interest: format(schedule.totalInterest),
      total_paid: format(schedule.totalPaid),
      rows: schedule.rows.map((row) => ({
        payment_number: row.paymentNumber,
        date: row.date,
        payment: format(row.payment),
        interest: format(row.interest),
        principal: format(row.principal),
        balance: format(row.balance),
      })),
    };
  } catch (error) {
    throw new GncXmlError(error instanceof Error ? error.message : String(error));
  }
}

export function toolTxfExport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly schedule: "C" | "E";
    readonly from?: string;
    readonly to?: string;
    readonly templateId: string | null;
    readonly preparedDate: string;
  },
): { schedule: "C" | "E"; filename: string; content: string } {
  const period: ReportPeriod = {
    ...(args.from !== undefined ? { from: args.from } : {}),
    ...(args.to !== undefined ? { to: args.to } : {}),
  };
  const report =
    args.schedule === "C"
      ? scheduleCReport(accounts, splits, { period, templateId: args.templateId })
      : scheduleEReport(accounts, splits, { period, templateId: args.templateId });
  const entries = report.rows.flatMap((row) =>
    row.accounts.map((account) => ({
      code: row.code,
      kind: row.kind,
      accountName: account.name,
      amount: account.amount,
    })),
  );
  const content = serializeTaxTxf(entries, { preparedDate: args.preparedDate });
  return {
    schedule: args.schedule,
    filename: args.schedule === "C" ? "schedule-c.txf" : "schedule-e.txf",
    content,
  };
}

export function toolListBillingTerms(document: GncXmlDocument): {
  billing_terms: Array<{
    billing_term_id: string;
    name: string;
    description: string;
    due_days: number | null;
    discount_days: number | null;
    discount: string | null;
    cutoff_day: number | null;
    due_day: number | null;
  }>;
} {
  return {
    billing_terms: document.billTerms().map((term) => ({
      billing_term_id: term.guid,
      name: term.name,
      description: term.description,
      due_days: term.dueDays,
      discount_days: term.discountDays,
      discount: term.discount ? formatDecimal(term.discount, 4) : null,
      cutoff_day: term.cutoffDay,
      due_day: term.dueDay,
    })),
  };
}

export function toolListTaxTables(document: GncXmlDocument): {
  tax_tables: Array<{
    tax_table_id: string;
    name: string;
    entries: Array<{
      account_id: string;
      account_path: string;
      type: "PERCENT" | "VALUE";
      amount: string;
    }>;
  }>;
} {
  return {
    tax_tables: document.taxTables().map((table) => ({
      tax_table_id: table.guid,
      name: table.name,
      entries: table.entries.map((entry) => ({
        account_id: entry.accountGuid,
        account_path: accountPathOrGuid(document, entry.accountGuid),
        type: entry.type,
        amount: formatDecimal(entry.amount, 6),
      })),
    })),
  };
}

export function toolListEmployees(
  document: GncXmlDocument,
  args: BusinessListFilter = {},
): {
  employees: Array<{
    employee_id: string;
    username: string;
    employee_number: string;
    address_name: string;
    address_line1: string;
    address_line2: string;
    phone: string;
    email: string;
    language: string;
    acl: string;
    active: boolean;
    workday: string;
    rate: string;
    currency: string | null;
    terms_id: string | null;
    ccard_account_id: string | null;
  }>;
} {
  return {
    employees: document
      .employees()
      .filter(
        (employee) =>
          (args.active === undefined || employee.active === args.active) &&
          matchesText(args.query, [
            employee.username,
            employee.employeeId,
            employee.email,
            employee.phone,
            employee.addressName,
          ]),
      )
      .map((employee) => ({
        employee_id: employee.guid,
        username: employee.username,
        employee_number: employee.employeeId,
        address_name: employee.addressName,
        address_line1: employee.addressLine1,
        address_line2: employee.addressLine2,
        phone: employee.phone,
        email: employee.email,
        language: employee.language,
        acl: employee.acl,
        active: employee.active,
        workday: formatDecimal(employee.workday, 4),
        rate: formatDecimal(employee.rate, 4),
        currency: employee.currency?.id ?? null,
        terms_id: employee.termsGuid,
        ccard_account_id: employee.ccardGuid,
      })),
  };
}

export function toolListJobs(
  document: GncXmlDocument,
  args: BusinessListFilter & { readonly owner_id?: string } = {},
): {
  jobs: Array<{
    job_id: string;
    job_number: string;
    name: string;
    reference: string;
    owner_type: string;
    owner_id: string;
    active: boolean;
    rate: string;
  }>;
} {
  return {
    jobs: document
      .jobs()
      .filter(
        (job) =>
          (args.active === undefined || job.active === args.active) &&
          (args.owner_id === undefined || job.ownerGuid === args.owner_id) &&
          matchesText(args.query, [
            job.jobNumber,
            job.name,
            job.reference,
            job.ownerGuid,
          ]),
      )
      .map((job) => ({
        job_id: job.guid,
        job_number: job.jobNumber,
        name: job.name,
        reference: job.reference,
        owner_type: job.ownerType,
        owner_id: job.ownerGuid,
        active: job.active,
        rate: formatMoney(job.rate, FRACTION),
      })),
  };
}

export function toolListSecurities(document: GncXmlDocument): {
  securities: Array<{
    space: string;
    id: string;
    name: string | null;
    fraction: number | null;
    cusip: string | null;
    get_quotes: boolean;
    quote_source: string | null;
    quote_timezone: string | null;
    display_symbol: string | null;
    in_use: boolean;
  }>;
} {
  return {
    securities: document
      .commodities()
      .filter((commodity) => commodity.space !== "template")
      .map((commodity) => ({
        space: commodity.space,
        id: commodity.id,
        name: commodity.name,
        fraction: commodity.fraction,
        cusip: commodity.cusip,
        get_quotes: commodity.getQuotes,
        quote_source: commodity.quoteSource,
        quote_timezone: commodity.quoteTimezone,
        display_symbol: commodity.displaySymbol,
        in_use: document.commodityInUse(commodity.space, commodity.id),
      })),
  };
}

// MARK: - General Journal, Income & GST, Dashboard, Custom Multicolumn, Billable entries

export function toolListBillableEntries(
  document: GncXmlDocument,
  args: {
    readonly owner_type?: string;
    readonly owner_id?: string;
    readonly include_pulled?: boolean;
  } = {},
): {
  entries: Array<{
    entry_id: string;
    bill_id: string;
    bill_number: string;
    vendor_id: string;
    vendor_name: string | null;
    date: string;
    description: string;
    action: string;
    notes: string;
    payment_type: string | null;
    quantity: string;
    unit_price: string;
    expense_account_id: string;
    expense_account_path: string;
    billable: boolean;
    bill_to_owner_type: string | null;
    bill_to_owner_id: string | null;
    pulled_invoice_id: string | null;
  }>;
} {
  return {
    entries: document
      .billableBillEntries({
        ...(args.owner_type !== undefined ? { ownerType: args.owner_type } : {}),
        ...(args.owner_id !== undefined ? { ownerGuid: args.owner_id } : {}),
        ...(args.include_pulled !== undefined
          ? { includePulled: args.include_pulled }
          : {}),
      })
      .map((entry) => {
        const bill = document.bill(entry.billGuid);
        return {
          entry_id: entry.guid,
          bill_id: entry.billGuid,
          bill_number: bill?.billNumber ?? "",
          vendor_id: bill?.vendorGuid ?? "",
          vendor_name: bill ? (document.vendor(bill.vendorGuid)?.name ?? null) : null,
          date: entry.date,
          description: entry.description,
          action: entry.action,
          notes: entry.notes,
          payment_type: entry.paymentType,
          quantity: formatQuantityValue(entry.quantity),
          unit_price: formatMoney(entry.unitPrice, FRACTION),
          expense_account_id: entry.expenseAccountGuid,
          expense_account_path: accountPathOrGuid(document, entry.expenseAccountGuid),
          billable: entry.billable,
          bill_to_owner_type: entry.billToOwnerType,
          bill_to_owner_id: entry.billToOwnerGuid,
          pulled_invoice_id: entry.pulledInvoiceGuid,
        };
      }),
  };
}

export function toolGeneralJournal(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: { readonly from?: string; readonly to?: string } = {},
) {
  const from = args.from === undefined ? undefined : requiredDateArg("from", args.from);
  const to = args.to === undefined ? undefined : requiredDateArg("to", args.to);
  const report = generalJournalReport(accounts, splits, {
    period: {
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    },
  });
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  return {
    from: from ?? null,
    to: to ?? null,
    rows: report.rows.map((row) => ({
      transaction_id: row.transactionGuid ?? null,
      date: row.date,
      num: row.num,
      description: row.description,
      account_id: row.accountGuid,
      account: row.accountName,
      memo: row.memo,
      debit: moneyText(row.debit),
      credit: moneyText(row.credit),
    })),
    totals: {
      debit: moneyText(report.totals.debit),
      credit: moneyText(report.totals.credit),
      balanced: report.totals.balanced,
    },
  };
}

export function toolIncomeGstStatement(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly from?: string;
    readonly to?: string;
    readonly tax_account_ids?: readonly string[];
  } = {},
) {
  const from = args.from === undefined ? undefined : requiredDateArg("from", args.from);
  const to = args.to === undefined ? undefined : requiredDateArg("to", args.to);
  const report = incomeGstStatementReport(accounts, splits, {
    period: {
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    },
    ...(args.tax_account_ids !== undefined
      ? { taxAccountGuids: args.tax_account_ids }
      : {}),
  });
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  return {
    from: from ?? null,
    to: to ?? null,
    rows: report.rows.map((row) => ({
      transaction_id: row.transactionGuid ?? null,
      date: row.date,
      description: row.description,
      total_sales: moneyText(row.totalSales),
      net_sales: moneyText(row.netSales),
      tax_on_sales: moneyText(row.taxOnSales),
      total_purchases: moneyText(row.totalPurchases),
      net_purchases: moneyText(row.netPurchases),
      tax_on_purchases: moneyText(row.taxOnPurchases),
    })),
    totals: {
      total_sales: moneyText(report.totals.totalSales),
      net_sales: moneyText(report.totals.netSales),
      tax_on_sales: moneyText(report.totals.taxOnSales),
      total_purchases: moneyText(report.totals.totalPurchases),
      net_purchases: moneyText(report.totals.netPurchases),
      tax_on_purchases: moneyText(report.totals.taxOnPurchases),
    },
  };
}

export function toolDashboard(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: { readonly as_of: string; readonly from: string; readonly to: string },
) {
  const report = dashboardReport(accounts, splits, {
    asOf: requiredDateArg("as_of", args.as_of),
    from: requiredDateArg("from", args.from),
    to: requiredDateArg("to", args.to),
  });
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  return {
    as_of: report.asOf,
    from: report.from,
    to: report.to,
    metrics: report.metrics.map((metric) => ({
      key: metric.key,
      label: metric.label,
      value: moneyText(metric.value),
    })),
    top_expenses: report.topExpenses.map((row) => ({
      account_id: row.accountGuid,
      label: row.label,
      value: moneyText(row.value),
    })),
    recent_transactions: report.recentTransactions.map((tx) => ({
      transaction_id: tx.transactionGuid ?? null,
      date: tx.date,
      description: tx.description,
      num: tx.num,
      amount: moneyText(tx.amount),
    })),
  };
}

export function toolCustomMulticolumnReport(
  accounts: readonly ReportAccount[],
  splits: readonly ReportSplit[],
  args: {
    readonly reports: readonly string[];
    readonly from: string;
    readonly to: string;
  },
) {
  const report = customMulticolumnReport(accounts, splits, {
    reports: args.reports,
    from: requiredDateArg("from", args.from),
    to: requiredDateArg("to", args.to),
  });
  const moneyText = (value: Money): string => formatMoney(value, FRACTION);
  return {
    from: report.from,
    to: report.to,
    reports: [...report.reports],
    sections: report.sections.map((section) => ({
      key: section.key,
      title: section.title,
      ...(section.rows
        ? {
            rows: section.rows.map((row) => ({
              label: row.label,
              value: moneyText(row.value),
            })),
          }
        : {}),
      ...(section.series
        ? {
            series: section.series.map((point) => ({
              period: point.period,
              start: point.start,
              end: point.end,
              value: moneyText(point.value),
            })),
          }
        : {}),
    })),
  };
}
