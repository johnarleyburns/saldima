# Saldima

<!-- SPDX-License-Identifier: AGPL-3.0-only -->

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
- **Real double-entry accounting**: every creatable GnuCash account type
  (Assets, Bank, Cash, Checking, Savings, Money Market, Credit, Credit Line,
  Liability, A/Receivable, A/Payable, Stock, Mutual Fund, Currency, Equity,
  Income, Expense and Trading), transactions and splits, plus manual
  reconciliation (GnuCash's Reconcile window), void/unvoid, scheduled
  transactions, Close Book closing entries and a multi-currency price database
  with currency conversion.
- **Invoicing, bills, customers and vendors** as real GnuCash business
  objects, plus receipts and printable invoice/bill pages.
- **Financial reports** — trial balance, balance sheet, income statement,
  cash flow statement, account summary, transaction report, reconciliation
  report, future scheduled transactions summary and budget reports — with
  GAAP-informed formatting, year-to-date defaults, and drill-down from a
  report line straight into the account register.
- A **built-in universal remote MCP connector** at
  `https://mcp.saldima.com/mcp` (one stable URL for every book; OAuth 2.1
  with dynamic client registration and per-customer root-domain login) that
  Claude, ChatGPT, Codex or Gemini can connect to directly. It exposes 111
  annotated tools covering accounts, transactions/splits (including optional
  split quantities for securities/foreign currency), reconciliation,
  void/unvoid/reverse, scheduled transactions (including arithmetic formulas
  and Postpone), budget editing, budget notes, default budget and budget
  reports, Close Book, prices/currency conversion, securities, statements,
  customers/vendors/employees/jobs, billing terms, tax tables, draft/post
  invoices and bills plus invoice/bill payments applied through GnuCash lots,
  book management (`list_books`/`create_book`/`switch_book`), the core
  reports, Reconciliation Report, Future Scheduled Transactions Summary,
  A/R and A/P Aging, Portfolio Report, multicolumn and saved reports,
  financial/loan calculators and Schedule C/E tax schedules including TXF.
  Core reports accept an optional report currency. Writes support `dry_run`
  previews where applicable and are recorded in the audit log, with
  tenant-isolated token routing.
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
  lifecycle rule, and copies are **retained indefinitely**.
- **Never plaintext:** backups are byte-for-byte copies of the encrypted
  primary book snapshots (AES-256-GCM, per-tenant `MASTER_KEY`-derived key).
  Restoring writes a **new** primary version and never overwrites or deletes
  existing versions. You can also export a complete `.gnucash` file at any
  time.

### Known limitations and import caps

- **Whole-book GnuCash import** is capped at 4 MB of decompressed GnuCash XML
  (about 3,000 transactions) for XML (plain or gzip) and SQLite uploads. Larger
  books are refused without changing the current book; export a shorter date
  range from desktop GnuCash to import in parts. Bank-statement (QIF/CSV/OFX)
  and QuickBooks IIF imports are capped at 1 MB / 2,000 rows. Importing
  replaces the active book's accounts and transactions, so create a fresh empty
  book first if you want to keep existing hand-entered data separate.
- **Export format:** `.gnucash` export is offered as both gzip GnuCash XML and
  a real GnuCash SQLite book (both open in desktop GnuCash), plus per-account
  QIF/CSV, QuickBooks IIF, QuickBooks Online CSV/Excel, general-ledger
  CSV/Excel, Schedule C/E CSV/Excel/TXF and full-book encrypted backups.
- **Reports:** Trial Balance, Balance Sheet, Income Statement, Cash Flow
  Statement, Account Summary, Transaction Report, Reconciliation Report,
  Future Scheduled Transactions Summary, Portfolio Report, A/R and A/P Aging
  with aging buckets, monthly Multicolumn reports, Saved report
  configurations, per-budget Budget Reports and Schedule C/E tax schedules
  (CSV/Excel/TXF) are built. Core reports accept an optional Report currency
  to convert each account's commodity using nearest stored prices. Custom
  Scheme/Guile reports are not supported (see `docs/research/
  scheme-custom-reports.md` for the feasibility/impact investigation).
  Closing entries from Tools → Close Book are excluded from the Income
  Statement and Transaction Report by default (with include options on the
  Transaction Report) and included in Trial Balance/Balance Sheet raw
  balances like GnuCash.
- **Business features:** customers, vendors, employees, jobs, billing terms
  and tax tables have CRUD pages and MCP tools; invoices and bills support
  draft creation, line items, posting to the ledger with real GnuCash lots,
  full or partial payments applied to a specific invoice/bill, and printable
  browser Print / Save as PDF pages. Credit notes are entered as negative
  invoice/bill lines, matching GnuCash's model. Custom PDF invoice layout
  templates are not offered beyond the built-in printable pages.
- **Investments and tools:** the Security Editor manages commodities,
  accounts can post split quantities (shares/FX), and the Portfolio Report
  values Stock/Mutual Fund accounts from stored prices; the Financial
  Calculator and Loan Repayment Calculator are built. Exact capital-gains
  lot reports, stock-split helper workflows and automated trading-account
  workflows beyond the creatable Trading account type are not built.
  Scheduled transactions support recurrence, full in-place editing, arithmetic
  formulas, postpone, enable/disable/delete and due approve/skip. Budgets
  support create/edit/delete, per-period amounts, recurrence editing, notes,
  a default budget and a Budget Report. Online banking is SimpleFIN only.
- **MCP approvals:** write tools with a `dry_run` field can preview changes, and
  every applied mutation is audited, but Saldima does not force a second
  confirmation prompt for every tool call; whether an assistant asks before
  acting depends on the assistant/client's own approval settings.

The iPhone track, `johnarleyburns/saldima-ios`, existed and reached its own
early milestones, but it was deprecated on 2026-12-05; development is web and
MCP only now (see that repo's own README for the exact wording). Don't confuse
it with `johnarleyburns/saldima-mcp`, a separate, file-based MCP server over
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
  (updated 2026-12-19).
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
- Login happens on the root gateway: email + password + 6-digit TOTP (or a
  book address to disambiguate multiple books), then an approval page naming
  the assistant and book. Each tenant's own `Book` DO verifies credentials/TOTP
  and issues/revokes the underlying tenant token; the gateway never stores
  passwords, TOTP secrets or book data, and access tokens are tenant-prefixed
  wrappers that the tenant `Book` DO must independently verify. Cross-tenant
  prefix forgery is rejected by the target tenant (tested in workerd).
- Existing books stay in their existing `Book`/R2 data untouched. Production
  `email:<email>` → host lookup indexes were backfilled for all current
  customers (including `test3-dev.saldima.com`) and the gateway also scans
  legacy `tenant:<id>` records if an index is missing, so current customers
  sign in on `mcp.saldima.com` with their existing email/book address.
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
- All 111 MCP tools include `title` and explicit `annotations`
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
   `release.yml` (also build client, deploy, smoke, GitHub Release).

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
(`BookXmlStore`) only while that DO instance is active. It is cleared
explicitly on logout, and by an idle-eviction alarm that clears it after
150 seconds (2.5 minutes) without a request — a concrete, owned bound,
rather than leaning only on Cloudflare's own incidental DO eviction
(observed in the 70-140s range of inactivity). Both bring the decrypted
book's in-memory lifetime back to roughly "while someone is actively using
it," not "until the platform happens to reclaim the instance."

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

Every open book's parsed representation lives in its `Book` Durable Object's
memory for the DO's lifetime (see `BookXmlStore` above), bounded by a
128MB hard ceiling per DO. `packages/gnucash/src/memory-budget.ts` holds
the current real, measured cap on how large a book can be imported and
served — see that file and [`CLAUDE.md`](CLAUDE.md) for the current number
and how it was measured.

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

That still leaves the underlying parsed representation itself: a
sufficiently large, long-lived book's compact form can still exceed the
128MB ceiling on its own, however much smaller it now is than the DOM
tree it replaced (`memory-budget.ts`'s header has the real before/after
numbers — roughly 2.4-3.6x less retained memory per byte of XML,
depending on whether V8's separately-tracked "external" memory is
counted alongside the regular heap).
The only path to a genuinely unlimited book size regardless of how
compact that representation gets is a streaming _importer_ — never
holding a whole uploaded file in memory at once during import/save, which
is unrelated to and unchanged by the compact-representation work above.
That is a substantial, separate piece of work (the import/save path, not
the already-converted read paths), not yet built, and is tracked here as
a known future enhancement rather than something planned for the near
term.

## Licence

`AGPL-3.0-only`. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). Copyright is
retained by John Arley Burns; outside contributions are accepted under the CLA.
