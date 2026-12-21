<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Project status — 2026-12-21

Snapshot for resuming. This supersedes the 2026-11-28 snapshot, which predated
the universal MCP gateway, production auto-deploy/backups, public demo
surfaces, the marketing-site redesign and the finalized legal pages.

## Where the product stands

| Area             | Current state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hosted app       | Live on the existing `saldima-dev` Worker at `https://saldima.com` / `https://www.saldima.com`; new signups use `<name>.saldima.com` (no `-dev` suffix). Existing `*-dev` book hosts/data remain untouched and reachable via the wildcard route.                                                                                                                                                                                                                                                                                                                                                                     |
| Accounting core  | All 18 creatable GnuCash account types, accounts/transactions/splits with optional quantities, transaction detail/edit/delete, reconciliation, void/unvoid/reverse, scheduled transactions (formulas/postpone), Close Book closing entries, budget recurrence editing/notes/default, multi-currency prices/conversion, securities and portfolio report, business objects (customers/vendors/employees/jobs, billing terms, tax tables, draft invoices/bills with editable headers/lines, lots and payments), receipts, GnuCash XML/SQLite and QuickBooks IIF import, lossless XML and real SQLite `.gnucash` export. |
| Reports/exports  | Trial balance, balance sheet, income statement, cash flow, equity statement, account summary, transaction report (closing/voided include options), reconciliation report, customer/vendor owner report, future scheduled transactions summary, budget reports, A/R and A/P aging, portfolio report, monthly multicolumn reports, saved report configurations, optional report-currency conversion; CSV/Excel/TXF, QuickBooks IIF/QBO, Schedule C/E, audit CSV, SQLite and gzip-XML .gnucash export, print/PDF views.                                                                                                 |
| Multi-company    | Several books per tenant with book switcher and strict `book_id` scoping; books/versions in encrypted R2, `gcw_*` metadata in the `Book` DO.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Billing          | Stripe Checkout, signed webhooks, Customer Portal, resubscribe, cancellation pauses access without deleting data. Production is configured for live Stripe ($5/mo + $50/yr prices, webhook endpoint, Customer Portal config, restricted live key secret); one real-card checkout smoke test remains optional.                                                                                                                                                                                                                                                                                                        |
| Encryption/vault | Server-held-key AES-256-GCM encrypted versioned books and receipts (not zero-knowledge for live use); optional browser-encrypted zero-knowledge Backup vault (backup/verify only).                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Backups          | 30 newest primary versions per book; encrypted save mirror + daily `0 3 * * *` cron to `saldima-book-backups` (30-day rotation + lifecycle); monthly `0 4 1 * *` cron to write-only `saldima-book-archive` retained indefinitely. Prominently documented on website + README + runbook.                                                                                                                                                                                                                                                                                                                              |
| Universal MCP    | `https://mcp.saldima.com/mcp` — single OAuth 2.1/DCR gateway with per-customer root-domain login, `/oauth/userinfo`, 120 annotated tools, tenant-prefixed token isolation, revocation, audit logging. Per-tenant public MCP URLs return 404.                                                                                                                                                                                                                                                                                                                                                                         |
| Demo surfaces    | Public one-click demo at `https://demo.saldima.com` (`/app/demo`) and "Try the demo book" on MCP sign-in; isolated reviewer demo at `https://reviewer-demo.saldima.com` with password-only gateway login. Real tenants always require TOTP.                                                                                                                                                                                                                                                                                                                                                                          |
| Legal/email      | `/terms` and `/privacy` finalized for John Arley Burns, a sole proprietor (5606 Hazen St, Houston, TX 77081, USA), with Zoho Mail as production SMTP and no visible placeholders; attorney review still recommended.                                                                                                                                                                                                                                                                                                                                                                                                 |
| Website/GTM      | Redesigned self-hosted marketing site at `https://saldima.com`: live demo CTA, real product screenshots, `/guide`, `/compare/wave`, `/mcp`, `/llms.txt`, backup policy, FAQ, terms/privacy.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Deploy/security  | Merge-to-main production deploy after CI, owner-only PR/commit guards, required checks/ruleset, production GitHub Environment, login/TOTP throttling, OAuth/DCR hardening, CSP/nosniff, secret scanning/CI gates.                                                                                                                                                                                                                                                                                                                                                                                                    |
| Verification     | Unit tests with coverage, workerd runtime tests (including universal gateway/demo isolation), local Playwright e2e gate, actionlint/SPDX/license/docs checks.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

The old iOS/Android phase notes in this repo are historical; README records
that the iPhone track was deprecated on 2026-12-05 and development is web +
MCP only. MCP now exposes 120 tools including business-object read/write
(customers/vendors/employees/jobs, billing terms, tax tables, draft/post
invoices and bills with draft header/line editing, invoice/bill payments via
GnuCash lots), transaction detail/edit/delete, account/budget/price/statement/
security CRUD, budget recurrence editing, budget notes and default budget,
scheduled transactions with formulas and postpone, aging, portfolio and
customer/vendor owner reports, Equity Statement, saved and multicolumn
reports, financial/loan calculators, Reconciliation Report, Future Scheduled
Transactions Summary, Close Book, core reports with optional report-currency
conversion and Schedule C/E tax schedules including TXF, plus web transaction
editing/deletion/reversal, web currency conversion, printable invoice/bill
pages, SQLite export, TXF export and all 18 creatable GnuCash account types.
Known
limitations, remaining gaps and import size caps are listed in `README.md` and
`docs/plans/gnucash-parity.md`.
For the current architecture see `docs/architecture/TECHNICAL-DESIGN.md`
and `README.md`; for launch/marketplace tasks see `docs/ops/launch.md` and
`docs/plans/MCP-GTM.md`.

## Remaining work, in order

1. **Owner: optional live-card checkout smoke test** — live Stripe products,
   prices, webhook endpoint, Customer Portal config and Worker secrets are
   configured; one real card checkout can verify provisioning/portal end to
   end.
2. **Owner/legal: attorney review** of finalized `/terms` and `/privacy` for
   John Arley Burns, sole proprietor.
3. **Owner: marketplace submissions** — upload the prepared OpenAI plugin ZIP,
   connect the MCP server + save the domain challenge token, test real
   Claude/ChatGPT connectors, submit Claude/OpenAI/MCP Registry listings using
   the live demo/reviewer flows, then run the GTM launch plan.
4. **Optional cleanup** — decommission orphaned `saldima-staging` resources
   and old `stage` custom domains only after confirming no data needs backing
   up; never touch `saldima-dev` or its current books.
5. **Optional docs re-export** — refresh the checked-in
   `docs/spec/SPEC.md`/`DESIGN.md` tabs from their source tool so they match
   the current product (both already carry superseded banners).
