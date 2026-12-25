# Saldima

<!-- SPDX-License-Identifier: AGPL-3.0-only -->

> **The hosted service is closed (2026-12-24).** Saldima goes on as an iPhone app that keeps the book
> on the phone: [`saldima-ios`](https://github.com/johnarleyburns/saldima-ios). This repository stays
> as the reference for its accounting. What follows describes the service as it ran.

Saldima is a hosted, GnuCash-compatible accounting app: TypeScript end to end on
Cloudflare, mobile-first, with lossless `.gnucash` upload and download.

**Compatible with GnuCash.** Saldima is an independent project, not affiliated
with or endorsed by the GnuCash project.

## Status

Saldima is a real, substantially complete hosted accounting product, not an
early-stage foundation. As of this writing, the app has:

- **Lossless GnuCash XML import/export**, round-trip verified by opening a
  real Saldima export in actual desktop GnuCash (not just a unit test) — that
  check is what caught and fixed a real date-off-by-one bug (`#193`).
- **Real double-entry accounting**: all 14 standard GnuCash account types
  (Assets, Bank, Cash, Credit, Liability, A/Receivable, A/Payable, Stock,
  Mutual Fund, Currency, Equity, Income, Expense and Trading) plus the four
  legacy alias types (Checking, Savings, Money Market, Credit Line) preserved
  on import, with account notes/color, GnuCash Income Tax Info KVP fields (tax-related flag, tax-US Schedule C/E
  code mapping, payer-name-source, copy-number), GnuCash 5 higher/lower
  balance limits with include-subaccounts warnings and Auto interest
  transfer, equity-type/Opening Balance helper, Book Options company
  details plus GnuCash Income Tax Identity (`tax_US/name`, `tax_US/type`),
  transactions and splits (including check/reference numbers,
  transaction currency, linked file/URL — GnuCash's Associate File/Location —
  notes, split memo/action, recent-description autocomplete, Journal
  text/account/date/amount/reconcile-state filters with split-account register
  jumps, Find Account search with Open Subaccounts, Auto-Clear to an ending
  balance, full transaction editing, duplication and deletion from web and MCP,
  and GnuCash account-tree CSV plus accounts-only `.gnucash` Export Accounts),
  Check & Repair into Imbalance-<CUR>,
  Renumber Subaccounts, Cascade Account Values, CSV imports for accounts,
  prices and customers/vendors, due reminders, the manual Lots editor (create/delete empty lots, link/unlink splits,
  title/notes edits), active/owner business-list filters, plus manual reconciliation (GnuCash's
  Reconcile window with Enter Interest Payment), void/unvoid, scheduled
  transactions, Close Book closing entries and a multi-currency price database
  with currency conversion and online quote fetching.
- **Invoicing, bills, customers and vendors** as real GnuCash business
  objects — full customer/vendor contact, address, shipping, terms,
  tax-included/tax-table override, discount and credit-limit fields; job
  invoices, vendor job bills, employee expense vouchers and credit notes;
  editable draft invoice/bill headers and line items; tax tables with
  taxable/tax-included pricing and percent/amount discounts (before or after
  tax); tax-aware posting splits; editable document currencies on web and MCP; Proximo terms with
  discount fields; overpayments/prepayments, credit application, refunds and
  explicit unposting back to drafts — plus receipts and printable invoice/bill
  pages.
- **Financial reports** — trial balance, balance sheet, income statement,
  cash flow statement, equity statement, General Ledger, Account Report
  (Register report), Average Balance, Sales Tax Summary (GST/VAT), account
  summary, transaction report, Transaction Breakdown, reconciliation report,
  Customer/Vendor/Employee/Job Owner Report, Customer Summary (profit by
  customer, including No Customer), Customer/Vendor/Employee/Job Document
  Summary reports, future scheduled transactions summary, Capital Gains,
  Portfolio Report, Advanced Portfolio, Investment Lots, IFRS weighted-average
  cost basis, Price Scatter, Balance Forecast, A/R and A/P aging,
  income/expense/assets/liabilities/net-worth/cash-flow charts (including
  GnuCash's Cash Flow Barchart with Money In / Money Out / Net Flow) and
  Income/Expenses vs. Day of Week charts plus pie charts, printable General Journal,
  Income and GST Statement, Dashboard and Custom Multicolumn reports, budget reports (including Budget Flow, Budget Chart,
  Budget Income Statement and Budget Balance Sheet) and Schedule C/E
  tax schedules — with GAAP-informed formatting, year-to-date defaults, and
  drill-down from a report line straight into the account register.
- A **built-in universal remote MCP connector** at
  `https://mcp.saldima.com/mcp` (one stable URL for every book; OAuth 2.1
  with dynamic client registration and per-customer root-domain login) that
  Claude, ChatGPT, Codex or Gemini can connect to directly. It exposes 183
  annotated tools covering accounts, transactions/splits (including full
  transaction detail, editing and deletion, check/reference numbers,
  transaction currency, linked file/URL `doc_link`, optional split quantities
  for securities/foreign currency, and search filters for account/date/split
  amount/reconcile state), reconciliation (n/c/y/f), void/unvoid/
  reverse, scheduled transactions (including arithmetic formulas and
  Postpone), budget editing, budget notes, default budget and budget reports,
  Close Book, prices/currency conversion, securities, statements,
  customers with GnuCash contact/terms/tax/shipping/discount/credit-limit
  fields, vendors with contact/terms/tax/currency fields, and employees and
  jobs with their GnuCash fields (including Employee payment terms and Job
  Rate),
  billing terms (including Proximo
  discounts), tax tables, draft/post/unpost invoices, bills, job invoices,
  vendor job bills, employee expense vouchers and credit notes with draft
  header/line editing, active flag, GnuCash Document Link, chargeback
  project/amount, line Action/Notes and bill Payment type, line
  tax/discount/tax-included pricing and invoice/bill currencies,
  invoice/bill payments (including overpayment
  prepayment lots) applied through GnuCash lots, prepayments, credit
  application and prepayment refunds, Lots editor (create/delete empty lots, link/unlink splits, update lot),
  stock splits and trading-account exchanges, Check & Repair, Renumber Subaccounts, Cascade
  Account Values, CSV imports (accounts, prices, customers/vendors), Due
  Reminders, Reconcile interest payment and business-list Find filters, book management
  (`list_books`/`create_book`/`switch_book`), asset-owner account properties including GnuCash 5 balance limits and Auto
  interest transfer and `create_opening_balance`, `get_book_options`/`update_book_options` (including GnuCash Income Tax Identity tax name/entity type), online
  quote fetching (`fetch_quotes`), the core reports plus General Ledger,
  Register Report (Account Report), Average Balance, Sales Tax Summary,
  Customer Summary (profit by customer), Customer/Vendor/Employee/Job Document Summary,
  Budget Flow/Budget Chart, Budget Income Statement/Balance Sheet, charts
  (Net Worth and Income &amp; Expense barchart/linechart variants, GnuCash
  Cash Flow Barchart and Income/Expenses vs. Day of Week barchart and pie charts),
  Capital Gains, Portfolio
  Report, Advanced Portfolio, Investment Lots, IFRS Cost Basis, Price Scatter,
  Balance Forecast, Transaction Breakdown, Equity Statement, Reconciliation
  Report, Customer/Vendor/Employee/Job Owner Report, Future Scheduled
  Transactions Summary, A/R and A/P Aging, multicolumn and saved reports,
  financial/loan calculators, Transaction Linked Documents and Schedule C/E
  tax schedules including TXF.
  Core reports accept an optional report currency. Writes support `dry_run`
  previews where applicable and are recorded in the audit log, with
  tenant-isolated token routing.
- **One sign-in for every book**: `https://saldima.com/signin` takes the
  account email and password, resolves the tenant from the email index,
  verifies the password inside that tenant's `Book` DO, and hands off to the
  tenant with a short-lived one-time token. After the normal 6-digit TOTP
  check the owner lands directly in the active book's Accounts page -- one
  email has one account, so nobody is asked for a book or an address. The
  Books menu switches between the books inside the account.
- **SimpleFIN bank-linking** with a chunked, month-by-month historical
  backfill.
- A **security pass** covering login/TOTP brute-force throttling, OAuth/DCR
  hardening, an SSRF closure in the SimpleFIN link flow, CSP and nosniff
  headers, and self-service password-change, forgot-password and
  MCP-connection management — plus a follow-up pass that closed a gap
  (missing headers on signed-in book pages) the first one missed.
- **Real Stripe billing** with a webhook-driven cancellation/resubscription
  lifecycle that never deletes a book's data: access pauses, but sign-in,
  export and billing stay available, and resubscribing restores the same
  book.
- **Public demo surfaces**: one-click demo Saldima at `https://demo.saldima.com`
  (`/app/demo` starts a TOTP-verified session on the isolated demo tenant only)
  and a "Try the demo book" button on the universal MCP sign-in screen
  (`https://mcp.saldima.com`). The separate marketplace reviewer demo at
  `https://reviewer-demo.saldima.com` remains password-only for reviewers; real
  customer tenants always require TOTP.
- **Terms of Service and Privacy Policy pages** (`/terms`, `/privacy`) for
  John Arley Burns, a sole proprietor, 5606 Hazen St, Houston, TX 77081, USA,
  with the owner's business facts, Zoho Mail as the production SMTP provider,
  and standard warranty, liability, retention and consumer-privacy-rights
  wording filled in. They are drafted from the real code and owner facts, not
  a substitute for an actual attorney review.

### Backup policy (prominent summary)

- **Every save is a new encrypted version.** Saldima keeps the **30 most recent
  versions** of each company for one-click rollback under Settings → Backups.
- **Daily rotating backups:** every save mirrors the encrypted bytes to a
  separate `BOOK_BACKUPS` R2 bucket, and a `03:00 UTC` cron copies each book's
  latest version daily. Rotation keeps **30 days** of daily folders, with an R2
  lifecycle rule (`daily-expire`) as a second failsafe. This bucket is
  intentionally erasable.
- **Monthly archive:** a `04:00 UTC` monthly cron copies each book's latest
  encrypted version to a separate `BOOK_ARCHIVE` R2 bucket. The app receives
  only a `put`-only adapter (no read/list/delete path), there is no expiry
  lifecycle rule, and copies are **retained indefinitely**, unless the owner
  deletes the account.
- **Deleting an account** (built, switched off by `ACCOUNT_DELETION` and
  `ACCOUNT_PURGE`): the account is locked at once and can be undone for seven
  days. Then `account-purge.ts` removes its files, daily backups and lookup
  entries, and empties its book. A separate Worker, `apps/eraser`, removes its
  monthly archive copies; it is the only code that can delete from the archive.
- **Never plaintext:** backups are byte-for-byte copies of the encrypted
  primary book snapshots (AES-256-GCM, per-tenant `MASTER_KEY`-derived key).
  Restoring writes a **new** primary version and never overwrites or deletes
  existing versions. You can also export a complete `.gnucash` file at any
  time.

### Known limitations and import caps

- **Scope and deliberate non-goals:** every in-scope feature in
  `docs/plans/gnucash-parity.md` is shipped (including automatic FIFO Scrub
  Account/capital-gain postings, per-payee Import Map rules with local
  token-frequency history suggestions, Book Options counters/trading/tax-table/
  Fancy Date Format, GnuCash Income Tax Identity, enforced read-only day
  threshold and split-action numbering, Reconcile Include Sub-accounts, custom
  `.chk` and 3-part check formats, Security Editor CUSIP/quote/display fields, session
  preference/accounting-period defaults, Stock Transaction Assistant,
  billable/chargeback entries, Bills & Invoices CSV import, printable General
  Journal, pie/line charts including GnuCash's Cash Flow Barchart, Dashboard,
  Custom Multicolumn and Income/GST Statement, Auto-Clear, Copy/Estimate/All
  Periods budgets, Find Account with Open Subaccounts, Export Accounts to a new
  `.gnucash` file, the Register Account Report, Customer Summary profit report
  and Receipt invoice print layout). Custom
  Scheme/Guile reports and online banking beyond SimpleFIN
  are out of scope and were not recreated. Arbitrary GnuCash-shaped tax codes
  are accepted and preserved, not validated against a full desktop US tax
  catalogue. Bank-statement import handles QIF, CSV, OFX/QFX and MT940
  transactions; CSV uploads support manual column mapping and a forced date
  order, and investment QIF/OFX/QFX statements post through mapped
  STOCK/MUTUAL accounts (commission, splits, dividends, transfers and cash
  entries included). MT942, DTAUS, CAMT and AqBanking/direct-connect bank feeds
  remain out of scope.
  Book rename, version history/restore, whole-book imports/exports, statement
  import flows, Import Map Editor UI, receipts and printing remain web-only.
  See `docs/plans/gnucash-parity.md` for the per-feature matrix.

- **Whole-book GnuCash import** accepts GnuCash XML up to 120 MB decompressed
  (gzip uploads up to 16 MB), which covers the 102,429-transaction Gronewald
  fixture (~119 MB XML in ~10 MB gzip). Plain-ledger XML books at or above
  16 MB decompressed are streamed into the `Book` Durable Object's built-in
  SQLite storage (`apps/web/src/sqlite-book-store.ts`) rather than parsed into
  an in-memory document. Rich books that use modelled/unmodelled KVP slots,
  business objects, lots, scheduled transactions, budgets or a price database
  fall back to the compact in-memory document and stay subject to the same
  120 MB XML cap. GnuCash SQLite book uploads still use the older sql.js
  conversion path and remain capped at 4 MB upload / 4 MB converted XML for
  now. Larger books are refused without changing the current book; export a
  shorter date range from desktop GnuCash to import in parts. Bank-statement
  (QIF/CSV/OFX/QFX/MT940) and QuickBooks IIF imports are capped at 1 MB / 2,000 rows.
  Importing replaces the active book's accounts and transactions, so create a
  fresh empty book first if you want to keep existing hand-entered data
  separate.
- **Export format:** `.gnucash` export is offered as both gzip GnuCash XML and
  a real GnuCash SQLite book (both open in desktop GnuCash), plus GnuCash's
  Export Account Tree to CSV (`/app/export/accounts.csv`), Export Accounts to a
  new accounts-only `.gnucash` XML file (`/app/export/accounts.gnucash`), per-account QIF/CSV,
  QuickBooks IIF, QuickBooks Online CSV/Excel, general-ledger CSV/Excel,
  Schedule C/E CSV/Excel/TXF and full-book encrypted backups. The SQLite
  download is not available for a book currently held in large-book DO-SQLite
  mode (the route returns a clear 409 pointing at the XML export, which desktop
  GnuCash opens directly).
- **Transactions:** the New and Edit transaction forms carry a check/reference
  number, transaction currency (ISO 4217), GnuCash Associate File/Location
  (`assoc_uri` linked file or URL) and description autocomplete from recent
  posted transactions; MCP `create_transaction`/`update_transaction`/
  `import_transaction` accept `doc_link`, and `get_transaction`/
  `search_transactions` return it (`search_transactions` also filters by
  `has_doc_link`). Tools → Linked documents (`/app/tools/linked-documents`)
  lists every transaction with a linked file or URL like desktop GnuCash's
  Transaction Linked Documents view, and Business Linked Documents
  (`/app/tools/business-linked-documents`) lists every invoice/bill with a
  GnuCash Document Link. The General Journal filters by text,
  account (with Include subaccounts / Open subaccounts and MCP
  `include_subaccounts`), date range, split amount range and reconcile state
  (`n`/`c`/`y`/`f`), and split account names jump to that account's register.
  Actions → Auto clear (web and MCP `auto_clear_account`) finds the unique
  subset of uncleared splits reaching an ending balance and marks them cleared;
  ambiguous or unreachable balances are refused without changing anything. Every posted
  transaction opens to a full detail page showing its splits, quantities,
  reconcile state/lot metadata, source and attachments, reverse form and audit
  history. It can be edited in place (date, description, check number,
  currency, linked location, notes and splits with memo/action, preserving its
  guid and split identities), duplicated with fresh guids, or deleted behind an
  explicit confirmation that states what is removed; earlier encrypted backups
  under Settings → Backups remain available for restore, and Void, Unvoid and
  Reverse remain available for audit-friendly removal. Both web and MCP expose
  these actions.
- **Reports:** Trial Balance, Balance Sheet, Income Statement, Cash Flow
  Statement, Equity Statement, General Ledger, Account Report (Register),
  Average Balance, Sales Tax
  Summary (GST/VAT), Account Summary, Transaction Report, Reconciliation
  Report, Customer/Vendor/Employee/Job Owner Report, Customer Summary (profit
  by customer), Customer/Vendor/Employee/Job Document Summary,
  Future Scheduled Transactions Summary, Capital Gains, Portfolio Report,
  Advanced Portfolio, Investment Lots, IFRS weighted-average cost basis,
  Price Scatter, Balance Forecast, Transaction Breakdown,
  A/R and A/P Aging with aging buckets, Income/Expense/Assets/Liabilities/Net Worth/Cash Flow charts
  (including Net Worth and Income &amp; Expense barchart/linechart variants,
  GnuCash's Cash Flow Barchart and day-of-week pie charts), monthly Multicolumn reports, Saved report configurations
  (all 34 report pages, including Dashboard, General Journal, Income and GST Statement and
  Custom Multicolumn; saving an existing name updates in place and configurations can be
  edited/renamed), per-budget Budget
  Reports plus Budget Income Statement and Budget Balance Sheet, and Schedule
  C/E tax schedules (CSV/Excel/TXF) are built. The five core reports (Balance
  Sheet, Income Statement, Trial Balance, Account Summary and Transaction
  Report) accept an optional Report currency to convert each account's
  commodity using nearest stored prices; Multicolumn reports accept a report
  currency over MCP. The saved default report range applies to report pages and
  exports when explicit from/to dates are omitted, and the default
  detailed/summary view applies to Balance Sheet, Income Statement and Account
  Summary. Custom Scheme/Guile reports and online banking beyond
  SimpleFIN are not supported (see
  `docs/research/scheme-custom-reports.md` for the Scheme feasibility/impact
  investigation).
  Closing entries from Tools → Close Book are excluded from the Income
  Statement and Transaction Report by default (with include options on the
  Transaction Report) and included in Trial Balance/Balance Sheet raw
  balances like GnuCash.
- **Business features:** customers, vendors, employees, jobs, billing terms
  and tax tables have CRUD pages and MCP tools. Customers and vendors store
  and edit GnuCash fields — currency, active flag, contact and address
  lines 1-4, phone/fax/email, terms, tax-included/tax-table overrides; customers
  add shipping address, discount percentage and credit limit, while employees
  add payment terms and jobs carry owner/reference and Job Rate; billing terms cover
  day-based and Proximo due dates with optional early-payment discount fields;
  tax tables validate accounting entries and cannot be deleted while used by
  a customer, vendor, book default or invoice/bill line. Settings → Preferences
  stores GnuCash Business defaults: invoice/bill tax-included pricing
  (default on), accumulate posting splits (default on) and due-reminder
  days-in-advance (default 7). New invoices, bills
  and lines inherit the owner's default currency, terms, tax table,
  tax-included mode and (for customers) discount; a job's Billing ID flows onto
  new documents; posting requires the matching RECEIVABLE/PAYABLE account in
  the document currency. Invoices, customer job invoices, bills, vendor job bills, employee
  expense vouchers and credit notes support draft creation, draft header and
  line editing, active flag, GnuCash Document Link, invoice chargeback
  project/amount, line Action/Notes and bill Payment type, line items with
  optional tax table, taxable/tax-included flags
  and percent/amount pre/post-tax discounts, document currency, posting to the
  ledger with exact tax-account splits and real GnuCash lots (posting defaults to
  GnuCash's Accumulate Splits and can be overridden per post or in Settings →
  Preferences, which also store the GnuCash Business tax-included and due-reminder
  defaults), full or partial
  payments applied to a specific invoice/bill, overpayments and prepayments,
  credit application through lots, prepayment refunds, explicit unposting back
  to editable drafts (blocked while payments/credits exist), and printable
  browser Print / Save as PDF pages. Posted documents are immutable ledger
  history until explicitly unposted. Settings → Company & invoice details stores
  GnuCash Book Options → Business company name/ID/address/phone/fax/website/
  email/contact, Tax Number and billing/terms details, and offers five built-in
  print layouts — Classic, Compact, Formal, Tax Invoice and Receipt — with a
  custom footer. Receipt is a customer sales-invoice layout; bills and credit
  notes use the other four. Each document prints through the browser's Print /
  Save as PDF; Fancy Date Format applies to printed invoices/bills and checks
  (registers and report pages use ISO dates).
- **Investments and tools:** the Security Editor manages commodities,
  accounts can post split quantities (shares/FX), the Portfolio Report values
  Stock/Mutual Fund accounts from stored prices, the lot-based Capital Gains
  report computes realized gains over Stock/Mutual Fund accounts, the Stock
  Split helper records GnuCash `stock-split` share adjustments, and the
  Currency / commodity exchange tool posts GnuCash-style Trading account
  splits automatically. The Financial Calculator and Loan Repayment
  Calculator are built, and recorded-statement and lots/prepayments pages are
  available on web as well as MCP. Scheduled transactions support recurrence,
  full in-place editing, split arithmetic formulas (decimal literals,
  plus, minus, times, divide, exponent and parentheses), split memo/action, postpone,
  enable/disable/delete and due approve/skip. Accounts carry GnuCash Income Tax Info fields (tax-related flag, tax-US
  Schedule C/E code mapping, payer-name-source, copy-number), GnuCash 5
  higher/lower balance limits and Auto interest transfer, and an
  equity-type/Opening Balance helper from web and MCP.
  Prices keep exact rational precision and convert using nearest stored prices
  in either direction; Price Database → Get Quotes (MCP `fetch_quotes`) fetches
  current security prices from a fixed symbol-validated Yahoo Finance endpoint
  with source `yahoo`, while manual prices remain `user:price-editor`.
  Security Editor Get Quotes / quote source / quote timezone / display symbol
  are stored and round-tripped as GnuCash metadata; batch quote fetching uses
  the fixed Yahoo provider and does not dispatch per-security quote-source
  plugins or timezones. Budgets
  support create/edit/delete/copy, per-period amounts, recurrence editing,
  Estimate Budget Values from past transactions (per-period or average),
  All Periods set/add/multiply/unset, notes, a default budget, a Budget
  Report, Budget Income Statement and Budget Balance Sheet. Online banking is
  SimpleFIN only.
- **MCP approvals:** write tools with a `dry_run` field can preview changes, and
  every applied mutation is audited, but Saldima does not force a second
  confirmation prompt for every tool call; whether an assistant asks before
  acting depends on the assistant/client's own approval settings.

The iPhone app, `johnarleyburns/saldima-ios`, is being rebuilt as a companion that
talks to this server over MCP only (`docs/companion/`). The web side is finished;
the app itself comes next, built against `fixtures/companion/`. Don't confuse it
with `johnarleyburns/saldima-mcp`, a separate, file-based MCP server over
local `.gnucash` files — the MCP connector described above is this repo's own
universal `mcp.saldima.com/mcp` gateway, not that project.

- Checked-in spec, design and go-to-market: [`docs/spec/`](docs/spec/)
- GnuCash feature parity matrix and remaining gaps: [`docs/plans/gnucash-parity.md`](docs/plans/gnucash-parity.md)
- Agent contract and stack: [`CLAUDE.md`](CLAUDE.md)
- Phase plans: [`docs/plans/`](docs/plans/) — `P0.md`'s checklist and exit
  criteria, `P1.md` (signup/accounts), `P2.md` (book formats, templates,
  localisation), and [`MCP-GTM.md`](docs/plans/MCP-GTM.md) for the MCP
  marketplace go-to-market research, generic-connector architecture and
  recommendation. `docs/plans/STATUS.md` is the current cross-repo snapshot
  (updated 2026-12-24).
- Contributions: [`CONTRIBUTING.md`](CONTRIBUTING.md), [`CLA.md`](CLA.md)

## Development

Requires Node 22+ and pnpm 11+.

```sh
pnpm install
cp .dev.vars.example .dev.vars   # local-only master key and setup token
pnpm typecheck
pnpm lint
pnpm test:unit
```

`pnpm dev` starts the local Workers runtime at `http://alice.localhost:8787`
and `http://bob.localhost:8787`.

Local development plus the full local e2e suite is the real pre-production
gate; production is the only hosted environment.

```sh
pnpm e2e                       # Playwright setup/login journey on isolated local state
pnpm deploy:production -- --yes # manual owner deploy (requires confirmation)
```

`pnpm e2e` starts a local dummy SMTP server (`scripts/dummy-smtp.mjs`, port
2525) and overrides the Worker's `SMTP_*` variables through Wrangler, so test
emails (password reset, provisioning) never reach a real Zoho mailbox or cause
bounce notices, even when `.dev.vars` has real local SMTP credentials.

## Production deployment and backups

### Layout

| Path / resource                              | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wrangler.jsonc`                             | Worker config. `env.production` targets the existing live Worker `saldima-dev` with its real KV, R2, DO namespace and routes. **Do not rename `saldima-dev` or replace its bindings** — the current customer books live in that Worker's DO and R2.                                                                                                                                                                           |
| `.github/workflows/ci.yml`                   | Runs typecheck, lint, gates, SPDX, licences, actionlint, docs, unit/coverage and workerd runtime tests. Its `PR author guard (owner only)` job rejects any PR not authored by `johnarleyburns` / `johnarleyburns@gmail.com`.                                                                                                                                                                                                  |
| `.github/workflows/deploy-production.yml`    | Runs after a successful `ci` run on `main`. Its `authorize` job verifies the merged PR author and merger are `johnarleyburns` (`johnarleyburns@gmail.com`), base is `main`, merged `merge_commit_sha` matches the CI commit, and commit author email is `johnarleyburns@gmail.com`; then checks out that exact commit, builds the client, deploys `wrangler deploy --env production`, smoke-tests, and rolls back on failure. |
| `.github/workflows/release.yml`              | Tag-triggered (`v*`) release path; also builds the client before deploying and publishes a GitHub Release.                                                                                                                                                                                                                                                                                                                    |
| `scripts/deploy.sh`                          | Manual deploy script (`production` builds client, runs local checks, deploys and smoke-tests `$PRODUCTION_URL`, default `https://www.saldima.com`).                                                                                                                                                                                                                                                                           |
| `scripts/smoke.sh`                           | Polls `$SMOKE_URL/health` until `{"ok":true}`.                                                                                                                                                                                                                                                                                                                                                                                |
| `apps/web/src/book-backups.ts`               | Pure backup logic: daily rotating copies + 30-day rotation, and monthly write-only archive copies.                                                                                                                                                                                                                                                                                                                            |
| `apps/web/src/index.ts`                      | Worker `fetch` + `scheduled` handlers; crons are `0 3 * * *` (daily rotating) and `0 4 1 * *` (monthly archive), both UTC.                                                                                                                                                                                                                                                                                                    |
| `apps/web/src/book-xml-store.ts`             | Primary encrypted versioned book storage; every save also mirrors the encrypted bytes to the regular rotating backup bucket.                                                                                                                                                                                                                                                                                                  |
| `apps/web/src/mcp-gateway.ts`                | Universal MCP gateway `McpGateway` Durable Object at `mcp.saldima.com`: OAuth 2.1/DCR, per-customer root-domain login/consent, tenant-prefixed tokens, MCP proxy to tenant `Book` DOs, `/oauth/userinfo`, OpenAI domain challenge. No imports of book/XML/domain code; only routes tokens.                                                                                                                                    |
| `apps/web/src/mcp-gateway-shared.ts`         | Pure gateway token encode/decode and redirect-URI validation shared with the tenant `Book` DO; tenant-id validation and prefix isolation.                                                                                                                                                                                                                                                                                     |
| `apps/web/src/mcp-landing.ts`                | Public `/mcp` docs/landing page and `/llms.txt` content.                                                                                                                                                                                                                                                                                                                                                                      |
| `apps/web/src/data-access/mcp-gateway.ts`    | Data-access helpers for gateway ephemeral OAuth rows (raw DELETE stays out of route code).                                                                                                                                                                                                                                                                                                                                    |
| `docs/plans/PRODUCTION-DEPLOY-AND-BACKUP.md` | Implementation plan, safety constraints and audit log.                                                                                                                                                                                                                                                                                                                                                                        |
| `docs/plans/MCP-GTM.md`                      | MCP marketplace go-to-market research, universal-gateway architecture decision, checklists and audit log.                                                                                                                                                                                                                                                                                                                     |
| `docs/environments.md`                       | Local/production environment reference.                                                                                                                                                                                                                                                                                                                                                                                       |
| `docs/ops/LAUNCH-RUNBOOK.md`                 | Step-by-step production deployment, GitHub/Cloudflare setup and backup/restore runbook.                                                                                                                                                                                                                                                                                                                                       |

### Cloudflare resources kept for production data

| Binding                      | Cloudflare resource                | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Worker                       | `saldima-dev`                      | Existing live Worker; `wrangler deploy --env production` updates this Worker in place. Worker routes are apex `saldima.com/*` and wildcard `*.saldima.com/*`; there are no per-book custom-domain entries. Existing book hosts (`*-dev.saldima.com`) remain intact in KV/data and work through the wildcard route, but new signups no longer get a `-dev` suffix (`TENANT_SUFFIX` removed, `APP_ORIGIN=https://saldima.com`).                                                                                |
| `BOOK` Durable Object        | Existing `Book` namespace          | Holds `gcw_*` tables (users, sessions, TOTP, billing, imports, MCP/OAuth, audit log). Keep the existing `v1` SQLite migration history; `v2` additively adds `McpGateway` without touching `Book`.                                                                                                                                                                                                                                                                                                            |
| `MCP_GATEWAY` Durable Object | New `McpGateway` class (`v2`)      | Shared OAuth/DCR/consent/login gateway and `/mcp` router for `mcp.saldima.com`; stores only short-lived OAuth state and encrypted transient code token pairs, never book data or passwords. Tenant `Book` DOs remain the authority for credentials, TOTP, tokens and revocation. Existing books are reachable on `mcp.saldima.com` by email (legacy `tenant:` records are scanned and lazily indexed; production `email:` indexes were backfilled for all current books, including `test3-dev.saldima.com`). |
| `KV`                         | `354373cf643b456c8a58a8e69460bb2b` | Host → tenant mappings, customer email lookup (`email:<email>` → book host list) and signup/billing counters.                                                                                                                                                                                                                                                                                                                                                                                                |
| `R2`                         | `saldima-dev-snapshots`            | Primary encrypted, versioned GnuCash XML book snapshots (`tenants/<tenantId>/books/<bookId>/<versionId>.gnucash.gz.enc`), pruned to the 30 newest primary versions per book.                                                                                                                                                                                                                                                                                                                                 |
| `BOOK_BACKUPS`               | `saldima-book-backups`             | Daily rotating encrypted backup copies; **erasable** to bound size. Key: `daily/<YYYY-MM-DD>/tenants/<tenantId>/books/<bookId>/book.gnucash.gz.enc`. Written on every save (same day overwrites) and by the daily cron for every book. Rotation keeps 30 daily folders; R2 lifecycle rule `daily-expire` (`daily/`, expire 30 days) is an extra failsafe.                                                                                                                                                    |
| `BOOK_ARCHIVE`               | `saldima-book-archive`             | Monthly write-only encrypted archive; app receives only a `put`-only adapter, and there is no delete/expiry code path or lifecycle expiry. Key: `monthly/<YYYY-MM>/tenants/<tenantId>/books/<bookId>/book.gnucash.gz.enc`; one object per book per month retained indefinitely.                                                                                                                                                                                                                              |

Backup objects are byte-for-byte copies of the encrypted primary snapshots
(same AES-256-GCM format and `MASTER_KEY`-derived per-tenant key), never
plaintext. The first production deploy was preceded by copying the two
existing live books from `saldima-dev-snapshots` into both new backup buckets
for the current day/month.

### Universal MCP connector and per-customer login

- Public connector URL: `https://mcp.saldima.com/mcp` (served by the root
  Worker's `McpGateway` DO; wildcard DNS/route already cover `mcp.saldima.com`).
  Per-tenant MCP/OAuth URLs on book hosts are retired and return 404 from the
  public Worker; the tenant `Book` DO's `/mcp`, `/oauth/token`,
  `/oauth/userinfo` and internal gateway endpoints are reachable only through
  the gateway's in-process binding.
- Login happens on the root gateway: a passkey, or email + password +
  6-digit TOTP, then an approval page naming the assistant and the account. Each tenant's own `Book` DO verifies credentials/TOTP
  and issues/revokes the underlying tenant token; the gateway never stores
  passwords, TOTP secrets or book data, and access tokens are tenant-prefixed
  wrappers that the tenant `Book` DO must independently verify. Cross-tenant
  prefix forgery is rejected by the target tenant (tested in workerd).
- Existing books stay in their existing `Book`/R2 data untouched. Production
  `email:<email>` → host lookup indexes were backfilled for all current
  customers (including `test3-dev.saldima.com`) and the gateway also scans
  legacy `tenant:<id>` records if an index is missing, so current customers
  sign in on `mcp.saldima.com` with their existing email.
- The web app uses the same email index for its primary sign-in at
  `https://saldima.com/signin`: email + password is verified inside the
  tenant's own `Book` DO via `/internal/web-signin/authenticate`, then the
  edge redirects to that tenant's `/app/login/handoff` (single-use token) and
  the owner finishes TOTP on their own host and lands in the active book's
  Accounts page. The sign-in page's book-address and email-reminder forms
  remain as secondary recovery helpers.
- Public docs/landing: `https://saldima.com/mcp` and `/llms.txt`; OpenAI
  domain verification token serves from
  `mcp.saldima.com/.well-known/openai-apps-challenge` when
  `OPENAI_APPS_CHALLENGE_TOKEN` is configured.
- Demo tenants: `DEMO_HOST=demo.saldima.com` enables the public one-click demo
  (web `/app/demo` and gateway "Try the demo book"); `REVIEWER_DEMO_HOST=reviewer-demo.saldima.com`
  enables password-only gateway login for the isolated marketplace reviewer
  demo. Both are live and isolated from every customer tenant, which always
  require TOTP. The one-time `/internal/admin/demo-tenant` provisioning route
  is fail-closed unless `DEMO_ADMIN_TOKEN` is set; that secret was deleted
  after provisioning.
- All 183 MCP tools include `title` and explicit `annotations`
  (`readOnlyHint`, `destructiveHint`, `openWorldHint`) for Claude/OpenAI
  directory review.

### Deployment steps

1. Make a branch and open a PR authored by `johnarleyburns@gmail.com`.
2. Wait for CI (`typecheck, lint, gates, unit`, `PR author guard (owner only)`,
   workerd runtime) to pass.
3. Squash-merge the PR into `main`. The `deploy-production` workflow starts
   automatically after `ci` completes successfully on `main`:
   - `authorize` confirms the merged PR author and merger are
     `johnarleyburns` (`johnarleyburns@gmail.com`), the PR was merged into
     `main`, the merge commit SHA equals the CI commit, and the commit author
     email is `johnarleyburns@gmail.com`; otherwise the deploy job is skipped.
   - `deploy` uses the GitHub `production` Environment, checks out the exact
     successful CI commit, runs `pnpm build:client`, then
     `wrangler deploy --env production`.
   - `scripts/smoke.sh` checks `$PRODUCTION_URL/health`
     (`https://www.saldima.com` by default), and `wrangler rollback --env
     production` runs if deploy or smoke fails.
4. Verify with `gh run list --repo johnarleyburns/saldima` and
   `curl -fsS https://www.saldima.com/health`.
5. Optional release tags: `git tag vX.Y.Z && git push origin vX.Y.Z` runs
   `release.yml` (build client, deploy, smoke, GitHub Release); it requires
   the triggering actor to be `johnarleyburns`, repository variable
   `DEPLOY_PRODUCTION=true`, and checks that the tagged commit is a PR
   authored and merged by `johnarleyburns` (`johnarleyburns@gmail.com`).

One-time GitHub/Cloudflare wiring (already configured for this repo): the
GitHub `production` Environment has secrets `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` and variable `PRODUCTION_URL`; the `main` ruleset
requires pull requests and the owner guard; only `johnarleyburns` is a
repository collaborator. Manual deploys are `pnpm deploy:production -- --yes`
(with `CLOUDFLARE_API_TOKEN` from the environment or `~/.salima-cf-token`).

### Backup scheduling and restore

- **Public demo data:** `demo.saldima.com` and `reviewer-demo.saldima.com` are
  isolated sample tenants created through the gated provisioning path; they
  contain only synthetic sample accounts/transactions and are never customer
  data. The public demo is shared by visitors who click through, while the
  reviewer demo is credentials-only for marketplace review.
- **Daily rotating backup:** Worker cron `0 3 * * *` copies each book's latest
  encrypted primary version to `saldima-book-backups` under today's
  `daily/YYYY-MM-DD/` folder, then deletes `daily/` folders older than 30
  days. Every save also writes the just-saved encrypted bytes to the current
  day's key (overwriting that day's copy), so recent saves are protected
  between cron runs. The bucket is intentionally erasable/rotating.
- **Monthly archive:** Worker cron `0 4 1 * *` copies each book's latest
  encrypted primary version to `saldima-book-archive` under
  `monthly/YYYY-MM/`. The app has only a write-only adapter for this bucket and
  no code path can list, read, or delete archive objects. There is no expiry.
- **Restore:** list/read the desired backup object (for the write-only archive,
  use the Cloudflare dashboard/API directly rather than application code),
  download it, and copy it back as a **new** primary version key
  `tenants/<tenantId>/books/<bookId>/<new-ISO-timestamp>_<new-uuid>.gnucash.gz.enc`
  in `saldima-dev-snapshots` — never overwrite or delete existing primary
  versions. The bytes are already encrypted for that tenant and decrypt with
  the same `MASTER_KEY`; keep `MASTER_KEY` unchanged. See
  `docs/ops/LAUNCH-RUNBOOK.md` for the concrete commands.

## Encryption

Books are encrypted at rest in R2: each saved version is gzip'd then
AES-256-GCM-encrypted (key derived from a Worker-held `MASTER_KEY` plus the
tenant). The server decrypts a book only while actively serving a request
for it, in the tenant's `Book` Durable Object. **This is explicitly not
zero-knowledge** — the key is server-held, not derived from anything the
user holds, so Saldima's own server code can read a book's contents. The
separate, already-shipped zero-knowledge vault (passphrase- and
recovery-code-derived keys, client-side encryption, opt-in) is the actual
zero-knowledge path today, and it is backup/verify only, not live editing —
see [`docs/plans/P0.md`](docs/plans/P0.md#risks-and-open-questions) for what
Milestone 1 shipped and what Milestone 2+ (live client-side editing) does
not yet cover. Don't conflate the two: most of the app still runs on
server-held-key storage, not the vault.

The decrypted book lives in the `Book` Durable Object's memory
(`BookXmlStore`) only while that DO instance is active, except that
large-book SQLite mode also keeps its normalized ledger rows in the DO's
built-in SQLite so they survive eviction. The in-memory document cache is
cleared explicitly on logout, and by an idle-eviction alarm that clears it
after 150 seconds (2.5 minutes) without a request — a concrete, owned
bound, rather than leaning only on Cloudflare's own incidental DO eviction
(observed in the 70-140s range of inactivity). Both bring the decrypted
in-memory document's lifetime back to roughly "while someone is actively
using it," not "until the platform happens to reclaim the instance"; the
DO-SQLite large-book rows are instead server-side working data until the
book is deleted/replaced, like the `gcw_*` tables.

Be honest about what that buys you: this JavaScript/V8 runtime has no
manual memory control and immutable, garbage-collected strings, so there
is no true secure erasure here — "cleared" means the reference is dropped
and the memory becomes eligible for garbage collection, not that it is
zeroed out on command. The real, deliverable property is minimizing how
long and how widely decrypted data stays _reachable_, not erasing it from
memory; we say that plainly rather than promise more than the runtime can
give.

Per-book encryption keys (envelope encryption, replacing today's single
`MASTER_KEY` root secret) have been researched but are **not implemented**.
`MASTER_KEY`-derived decryption, as described above, is what runs today.

## Book size and scaling

Most books are small enough to live as a compact `GncXmlDocument` in their
`Book` Durable Object's memory for the DO's lifetime (see `BookXmlStore`
above), bounded by Cloudflare's 128MB hard ceiling per DO. Plain GnuCash
ledgers whose decompressed XML is 16 MB or larger use **large-book SQLite
storage** instead: the streaming importer writes commodities, accounts,
transactions, splits and per-account/day balance totals into `gcw_lb_*`
tables in the DO's built-in SQLite under a staging generation id, then swaps
one metadata row to promote the new generation atomically. Reads go through
a `GncXmlDocument`-compatible SQLite facade; XML export streams joined rows
through `CompressionStream`; initial gzip uploads are saved to R2 as the
user's original encrypted-gzip version; version restore streams an older
large version back into SQLite. Every save still writes a new app-encrypted,
versioned XML snapshot to R2. The large-book tables live in the DO's
platform-managed SQLite storage, not app-encrypted R2 objects, and rich
book objects (slots, lots, business features, scheduled transactions,
budgets, prices) fall back to the in-memory path and are guarded from
silent loss in large-book mode.

`packages/gnucash/src/memory-budget.ts` holds the current real, measured
caps on how large an in-memory/streamed XML import may be — 120 MB
decompressed XML, 16 MB compressed upload, with the older 4 MB cap still on
SQLite imports — see that file and [`CLAUDE.md`](CLAUDE.md) for how they
were measured. Local `workerd` verification of the full
`gronewald-gl-full.gnucash` fixture imported it through DO SQLite in ~19-20s
(119 MB XML, 102,429 transactions, 256,232 splits), served account/report
pages in ~50–200 ms and the first journal page in ~1–3s, and streamed a
~119 MB XML export in ~11s; all 102,429 transactions round-tripped
field-for-field against the original. This is local disposable-book
verification, not a production deployment measurement.

`GncXmlDocument` itself is a compact, columnar, typed-array-backed
structure — guid/string/money interning, dense per-row tables for
accounts/commodities/transactions/splits, plus a date index and a
per-account balance index — not a generic DOM parse tree. Just as
importantly, every page that used to scan the whole book now reads only
the slice it actually needs, through that date index, a per-account
index, an O(log n) balance lookup, or a non-materializing predicate
scan: the register (Journal, date/account-scoped), the Transaction
Report and the general-ledger export (one date range, every account),
the Cash Flow Statement (same date range, plus each cash account's own
balance checkpoint for the opening figure), one account's own QIF/CSV
register export, its Reconcile window and its bank-import
duplicate-detection check (all three: that account's full history, no
date bound), the receipts list (every transaction with a receipt
attached) and the MCP connector's `complete_statement_reconciliation`
tool (one statement's tagged transactions, plus its account's balance as
of one date) — never the whole book a second time on top of what's
already resident. Real measured numbers (the same
`gronewald-gl-full.gnucash` fixture, 102,429 transactions) for what used
to be a whole-book `document.transactions()` scan on every one of those
page views: the Journal went from +138 MB to +0.3 MB per view; the
QIF/CSV register export, the Reconcile window and bank-import duplicate
detection each went from +138 MB to +0.1 MB or less for one account; the
receipts list and `complete_statement_reconciliation` each went from
+138 MB to under +0.3 MB; the Transaction Report/general-ledger export
and the Cash Flow Statement went from +88 MB/+65 MB to +56 MB/+33 MB for
one realistic fiscal year — smaller wins there because that one-year
window still covers roughly half of this particular fixture's two-year
span, not because the scoped query itself is less effective.

The compact in-memory representation is now paired with the streaming
importer/serializer (`parseChunks`/`readBookXmlChunks`/`serializeChunks`,
avoiding the ~125 MB XML string and ~2.66M-node DOM; full Gronewald retains
~56.7 MiB with an ~84 MiB import peak in Node measurements) and the
DO-SQLite large-book path above for plain ledgers beyond the in-memory
comfort zone. Rich books above 120 MB XML are still refused rather than
risking the DO memory limit, and a book can still grow past the cap later
through repeated statement/IIF edits; those limits are unchanged.

## Licence

`AGPL-3.0-only`. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). Copyright is
retained by John Arley Burns; outside contributions are accepted under the CLA.
