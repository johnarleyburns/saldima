<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# CLAUDE.md — Saldima web (`johnarleyburns/saldima`)

Saldima is a hosted, GnuCash-compatible accounting app: TypeScript end to end on
Cloudflare, server-rendered with Hono + JSX + htmx, one Durable Object per
customer book, and real `.gnucash` files in and out. The product is **Saldima**.
Say "compatible with GnuCash"; never use GnuCash as our product name or logo.

**The hosted service is closed (2026-12-24).** `SITE_CLOSED` in `wrangler.jsonc` keeps every request
and nightly job away from the app; see `docs/ops/closing.md`. Nothing stored was deleted, and nothing
may be without the owner's explicit word. The product goes on as a standalone iPhone app in
`johnarleyburns/saldima-ios` (`docs/PLAN.md` there). This code stays as the reference that the app's
accounting is ported from and checked against.

This file is the contract for coding agents on the **web** track. The iPhone
track lives in `johnarleyburns/saldima-ios`: a companion app to a hosted book.
MCP is the only app interface; there is no separate app API. The app reads the
tool contract in `docs/companion/contract/tools.v1.json`.

## Source of truth

1. `docs/architecture/TECHNICAL-DESIGN.md` — the current architecture
   baseline. It supersedes the storage and encryption sections of
   `docs/spec/SPEC.md`/`DESIGN.md` below: GnuCash XML is canonical (no
   SQLite as an accounting store, in a Durable Object or otherwise), the
   cloud holds only encrypted R2 snapshots and coordination metadata, moving
   toward zero-knowledge client-side encryption. Migration to it is phased
   (see `docs/plans/P0.md` risks); until a given piece lands, the old
   behaviour it describes may still be what's running.
2. `docs/companion/SPEC.md` for the companion app, the MCP tools behind it, and
   app sign-in, billing and account deletion, with
   `docs/companion/MCP-CONTRACT.md` and the plan in
   `docs/companion/PLAN-WEB.md`. It wins over (3) on those subjects.
3. `docs/spec/SPEC.md` and `docs/spec/DESIGN.md` (the checked-in Spec and
   Design tabs) for product, pricing and phases — ask for a fresh export if
   a tab changes. Their storage/encryption passages are superseded by (1).
4. `docs/spec/GO-TO-MARKET.md` for positioning and launch constraints.
5. This file.
6. `docs/plans/P0.md` and the phase plans in `docs/plans/`.
7. The GitHub issue being worked. Its acceptance criteria are the definition of
   done.

If the spec and an issue disagree, stop and ask in the issue. Do not invent
behaviour. Record undecided items under **Risks and open questions** in the
relevant plan.

## Stack

- **Runtime:** Cloudflare Workers (workerd), Workers Paid plan, TypeScript.
- **Web:** Hono router, Hono JSX, htmx, mobile-first CSS; installable PWA.
  Server-rendered, with one deliberate exception: `apps/web/src/client/`
  holds the zero-knowledge vault's client-side JS (see `docs/architecture/
  TECHNICAL-DESIGN.md` §8), bundled by `pnpm build:client` into
  `apps/web/static/` and served by Workers Assets (`wrangler.jsonc`'s
  `assets` binding) — this exists so a passphrase-derived key and the
  decrypted book data it unlocks never have to leave the browser. htmx
  itself (`apps/web`'s own dependency, 0BSD) is self-hosted the same way —
  `pnpm build:client` copies `htmx.org/dist/htmx.min.js` into
  `apps/web/static/` too — never loaded from a CDN, consistent with
  loading no third-party scripts at all. `page()`'s `htmx` option opts a
  page into it; most pages don't need it and leave it off.
- **Data:** GnuCash XML is the sole canonical book (`GncXmlDocument`, via
  `BookXmlStore`). There is no Durable Object accounting store: the `Book`
  DO (`idFromName(tenantId)`) keeps only `gcw_` tables (users, sessions,
  TOTP credentials, staged bank-import batches) in its own SQLite; every
  account/transaction/split lives in R2 as an **encrypted, versioned**
  object per book (`tenants/<tenantId>/books/<bookId>/<timestamp>-<nonce>.gnucash.gz.enc`,
  AES-256-GCM, key derived from `MASTER_KEY` + tenant). Money details in the
  live database are sealed too: write them with `sql.seal()` and list the
  column in `sealed-sql.ts`; `storage-at-rest.runtime.test.ts` dumps the raw
  database to check. Opening a book
  downloads and decrypts its latest version into the DO's in-memory working
  copy (cached for the DO's lifetime); every save re-encrypts and writes a
  _new_ version rather than overwriting, pruned to the most recent 30 so
  earlier versions stay available as rollback backups. There is currently no
  separate "unsaved draft" state: every mutation (`createAccount`, `post`,
  etc.) saves immediately, which is the de facto always-on auto-save.
- **Storage:** R2 for encrypted book versions, snapshots and attachments; KV
  for hostname → tenant. EU data residency is Cloudflare R2's native
  "Jurisdictional Restrictions" (`eu` jurisdiction, fixed at bucket
  creation) — not a separate provider; see `docs/plans/P0.md` risks for why
  Proton isn't used (no third-party storage API, and its ToS bars this use
  case). A real S3-compatible EU/Swiss provider (Exoscale, Infomaniak) could
  be added later behind the same `R2BucketLike`-shaped interface if a tenant
  needs non-Cloudflare EU storage specifically.
- **Converter:** SQLite `.gnucash` import is real and runs entirely in the
  Worker: `packages/gnucash/src/sqlite-book.ts` reads the file with sql.js
  (WASM SQLite, MIT) and maps its schema into the same canonical
  `GncXmlDocument` every other import path produces — no container, no GPL
  code in the request path. Still aspirational, not built: a Cloudflare
  Container running `python3-gnucash` as the real-GnuCash round-trip oracle
  (and for any future XML → SQLite export). No container exists in this repo
  today; `python3-gnucash` is used only dev-time to generate fixtures
  (`fixtures/books/generate-sqlite-fidelity.py`), and the `Converter` port
  in `packages/testkit` has only a fake. If built, it stays a separate
  process, never linked into the app.
- **Memory:** a Durable Object has a hard 128 MB limit. `GncXmlDocument` is
  a compact, columnar, typed-array-backed structure (guid/string/money
  interning, dense per-row tables, a date index and a per-account balance
  index) — not a generic DOM parse tree — and every report/page/export/MCP
  call site reads it through a scoped index query or a non-materializing
  predicate scan, never a second whole-book
  materialization on top of what's already parsed. A parsed book now holds
  roughly 1.6-2.2x its XML text in heap (plus a comparable amount in V8
  "external" memory for a large real book — see
  `packages/gnucash/src/memory-budget.ts`'s header for the real measured
  numbers), down from ~6-8x before this work. The numeric import caps
  there were derived from the old, higher ratios and were deliberately
  left unchanged (more conservative than the real numbers now require);
  never raise one without re-measuring and updating
  `memory-budget.test.ts`'s baseline. What's still genuinely pending: a
  streaming _importer_ — the upload path still parses an entire file in
  one shot, which this work didn't change — not the resident document
  model, which this work replaced.
- **Tooling:** pnpm workspace, Vitest (Node + `@cloudflare/vitest-pool-workers`),
  Playwright, Biome, fast-check, Stryker weekly on money/sync packages.
- **Payments:** Stripe Checkout + webhook (test mode locally; production uses
  live-mode keys, owner-configured); the webhook also handles
  `customer.subscription.updated`/`.deleted`, which
  gate the hosted app (never delete data) via the Book DO's `gcw_billing`
  row, and Settings → Manage billing opens a Stripe Customer Portal session
  (`apps/web/src/billing.ts`).

### Repository layout

The Design tab is authoritative. Target layout:

```
apps/web/src/
  worker.ts          App Worker entry: static, signup API, Stripe webhook, routing
  ports.ts           builds the real Ports from env bindings (only env reader)
  edge/               tenant lookup, signup, webhook, refunds
  book/
    book.ts           class Book extends DurableObject
    app.tsx           Hono sub-app at /app
    routes/           accounts, register, reconcile, reports, sync, inbox, settings
    views/            JSX pages and components
    migrations/       gcw_ table migrations
  env.d.ts            bindings and secrets
packages/
  gnucash/            schema, Money, Guid, invariants, queries, reports
  gnucash-file/       .gnucash import/export over SQLite WASM
  gnucash-xml/        streaming XML reader (later)
  sync/               lease state machine, three-way merge by GUID
  api-contract/       zod schemas, OpenAPI, recorded fixtures for saldima-ios
  testkit/            Ports, fakes, manual clock, contract suites
  importers/          CSV, OFX/QFX, QIF, MT940 and matcher
  billing/            Stripe Checkout, Billing, refunds
  ui/                 shared JSX and CSS tokens
containers/converter/ python3-gnucash, separate process only
e2e/                  Playwright pages and device projects
fixtures/books/       anonymised books by scenario and GnuCash version
fixtures/vectors/     golden JSON replayed by saldima-ios
tools/                seed, reset, introspect, oracle, vectors, license scan
docs/plans/           phase checklists; docs/vectors.md for the iOS contract
```

P0 keeps a minimal surface (`apps/web/src/index.ts`, `app.ts`, `book.ts`) and
defers the full `worker/edge/book` split to P1. Boundary rules still apply:

- `packages/*` never import `cloudflare:workers`; they run in plain Node.
- Only `packages/gnucash` and `packages/gnucash-file` touch GnuCash tables.
- Only `apps/web/src/book` touches Durable Object storage; only `edge/` touches
  KV and Stripe.
- Views never query: routes load through `packages/gnucash`, views render plain
  objects.
- `packages/gnucash` is pure: no Cloudflare, Hono, Stripe, network or `fetch`.

## Environments

- **local** — `wrangler dev` (`pnpm dev`/`pnpm deploy:local`) plus the full
  local Playwright e2e suite (`pnpm e2e`) is the real pre-production gate:
  develop, demo and verify entirely on your laptop before anything touches
  hosted infrastructure.
- **production** — the one hosted, live environment, bound to the existing
  `saldima-dev` Worker that holds current books (never rename it, replace its
  KV/R2/DO bindings, or point `wrangler.jsonc` `env.production` at a new empty
  Worker). A squash-merged PR authored by `johnarleyburns@gmail.com` triggers
  `deploy-production.yml` after `ci` passes (`authorize` verifies PR/commit
  author; build client, `wrangler deploy --env production`, smoke, rollback on
  failure). `release.yml` (`v*` tags) and an explicit owner-requested
  `pnpm deploy:production -- --yes` remain additional paths — see **Hard
  limits for agents**.
- **Backups** — the primary R2 bucket retains the 30 newest encrypted versions
  per book; every save mirrors encrypted bytes to the erasable rotating
  `BOOK_BACKUPS` bucket (`daily/YYYY-MM-DD/...`, 30-day rotation + lifecycle
  failsafe); cron `0 3 * * *` writes daily copies and `0 4 1 * *` writes
  monthly copies to the write-only, non-expiring `BOOK_ARCHIVE` bucket
  (`monthly/YYYY-MM/...`, app has only a `put` adapter). Never rotate
  `MASTER_KEY` or delete primary/backup user data. The one exception is an
  account its owner asked to delete, after seven days, through
  `account-purge.ts` and `apps/eraser` only (`docs/companion/SPEC.md` section 9);
  no other code, script or agent may remove customer data. See `README.md`,
  `docs/environments.md`, and `docs/ops/LAUNCH-RUNBOOK.md`. Keep the public
  website's `#backups` section/FAQ and README backup policy in sync with the
  real code.
- **Demo hosts** — `demo.saldima.com` (`DEMO_HOST`) is the public one-click
  sample demo (web `/app/demo` and MCP "Try the demo book"); `reviewer-demo.saldima.com`
  (`REVIEWER_DEMO_HOST`) is the isolated marketplace reviewer demo with
  password-only gateway login. Real customer hosts always require TOTP; never
  point either env var at a customer host.
- **Canonical production web surface** — `https://saldima.com` (and `www`);
  Worker routes are only apex `saldima.com/*` + wildcard `*.saldima.com/*`;
  new signups use `<name>.saldima.com` (`APP_ORIGIN=https://saldima.com`, no
  `TENANT_SUFFIX`). Existing `*-dev` book hosts/mappings stay intact.

## Product and launch constraints (Go-to-market)

- Positioning: "Your GnuCash books in any browser and on your phone. $5 a
  month. Download your file any time." Lead with the free AGPL self-host
  version; the hosted plan is the convenience option.
- The name is **Saldima**; never put "gnucash" in a product, repo or domain
  name. Say "compatible with GnuCash".
- No analytics, third-party scripts, fonts or ads in the app. The marketing
  site is static and self-hosted.
- The AGPL source offer is in the web footer. The redesigned marketing site is
  live at `https://saldima.com` with real screenshots, `/guide`, `/compare/wave`,
  `/mcp`, live one-click demo, and prominent backup policy.
- Go-to-market plan: universal MCP marketplace listings (Claude, ChatGPT/Codex,
  Official MCP Registry) plus the GnuCash community wedge; see
  `docs/plans/MCP-GTM.md` and `docs/spec/GO-TO-MARKET.md`. Paid ads only after a
  month of real conversion data, capped at $300/month.
- The public roadmap and docs are the AI-assistant channel; keep them accurate.
  Legal pages are served at `/terms` and `/privacy` for John Arley Burns, a
  sole proprietor, with Zoho Mail as production SMTP; owner still needs an
  attorney review before public launch (live Stripe setup is handled by the
  owner/agent as keys become available).

## Commands

| Command                  | Purpose                                                                                                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install`           | install the workspace (Node 22+, pnpm 11+)                                                                                                                  |
| `pnpm dev`               | `scripts/dev.sh`; `http://alice.localhost:8787`, `http://bob.localhost:8787`, `http://demo.localhost:8787`                                                  |
| `pnpm deploy:local`      | same as `pnpm dev`                                                                                                                                          |
| `pnpm deploy:production` | requires `-- --yes` or `CONFIRM_PRODUCTION=DEPLOY`; run it only when the owner explicitly asks for a deploy in that conversation                            |
| `pnpm reset`             | wipe `.wrangler/state`, seed two demo tenants from fixtures                                                                                                 |
| `pnpm typecheck`         | `tsc --noEmit` across the workspace                                                                                                                         |
| `pnpm lint`              | Biome + AST gates (money numbers, `Math.random`, raw clock)                                                                                                 |
| `pnpm test:unit`         | Vitest in Node with fakes; must stay under 30 s                                                                                                             |
| `pnpm test:runtime`      | Vitest in workerd with real DO/KV/R2 bindings                                                                                                               |
| `pnpm test:coverage`     | unit + runtime coverage; CI requires >= 90% lines on `packages/*`                                                                                           |
| `pnpm e2e`               | Playwright against the local stack (`--ui` for UI mode)                                                                                                     |
| `pnpm vectors`           | regenerate `fixtures/vectors/*.json` deterministically                                                                                                      |
| `pnpm check:licenses`    | dependency license scan (GPL/AGPL/unknown fail)                                                                                                             |
| `pnpm check:spdx`        | every tracked source file has an SPDX header                                                                                                                |
| `pnpm accounting-bridge` | NDJSON stdin/stdout bridge over `packages/gnucash`'s pure ledger functions, for the external `saldima-accounting-verifier` harness to drive as a subprocess |
| `pnpm build:client`      | bundles `apps/web/src/client/*.ts` into `apps/web/static/*.js` (Workers Assets); run automatically by `dev`/`e2e`/`deploy:*`                                |

A deploy command changes live production. Only run one — or touch the
GitHub Environment/secrets/DNS around it — when the owner has explicitly
asked for that in the current conversation; see **Hard limits for agents**.

## Test-first, always

- Write the failing acceptance test first, watch it fail for the right reason,
  then write the smallest code that passes, then refactor with the suite green.
  A PR without a test that failed before the change is not done.
- Every async or non-deterministic dependency enters through the single `Ports`
  object in `packages/testkit`: `Clock`, `Scheduler`, `IdGenerator`, `Random`,
  `R2`, `KV`, `BookStub`, `Converter`, `Stripe`, `Email`, `Fetch`, plus
  `Files`/`Hasher`.
- Unit tests use only in-memory fakes from `packages/testkit`. Fakes are
  deterministic, instant, and can fail on demand (timeout, partial write, 5xx,
  eviction mid-request).
- Every fake has a contract suite that also runs against the real binding:
  fakes in Node, KV/R2/DO in workerd, Stripe nightly in test mode. Mocks may not
  drift from reality.
- Tests never sleep, poll or read wall time. Use the manual clock and scheduler;
  script races step by step (two uploads, write during merge, alarm during
  import).
- **All integration and end-to-end testing must use separate, disposable
  accounting books and NEVER real books or production books.** Provision a
  fresh isolated tenant/book for each test run; never point tests, scripts,
  MCP clients or manual verification at a customer's real book or any
  production book.
- Mix target: unit with fakes and workerd runtime in hosted CI; Playwright
  journeys also run in hosted CI on every pull request, one job per browser
  (`e2e` in `ci.yml`), and locally with `pnpm e2e`. A PR merges only when all
  of them are green.
- For platform behaviour that cannot be automated, document the limitation in
  the PR and add the narrowest repeatable check plus a manual verification step.

## Money and data invariants

- Money is a `bigint` numerator/denominator pair, exactly as GnuCash stores it.
  Never use a JavaScript `number` for money, rates or quantities. The AST gate
  fails the build.
- Every transaction balances: split values sum to zero in the transaction
  currency; each split's quantity uses its account's commodity and fraction.
- GUIDs are 32 lowercase hex characters, generated through `IdGenerator`, never
  reused, even after delete.
- Keep what we do not model: never delete or rewrite unknown tables, columns or
  KVP slots. Write only through `packages/gnucash` or reviewed SQL. No raw
  `DELETE FROM` outside the data-access module.
- Refuse to write a book whose `versions` row is outside the tested matrix
  (GnuCash 4.14 and 5.x). Snapshot before any replace, restore or bulk import.
- One writer: writes run inside the tenant's Book DO, which handles one request
  at a time and requires the book to be Web active. A second editor gets
  read-only plus "take over editing".
- The `.gnucash` export is lossless and always one click away.

## Gates (all required before merge)

1. Typecheck, Biome, AST gates, SPDX and license scan.
2. Unit tests with fakes; runtime tests in workerd; Playwright smoke.
3. Coverage >= 90% lines on `packages/*`.
4. actionlint on workflows.
5. A completion audit against the issue with no gaps.
6. For data-path changes: round-trip oracle in the real GnuCash engine.

## License and dependencies

- Repo license: **AGPL-3.0-only**. Sole copyright is retained by
  `johnarleyburns` through `CLA.md`; outside PRs require the CLA check.
- An SPDX header on every file we author:
  `SPDX-License-Identifier: AGPL-3.0-only` (or the correct comment syntax for
  the file type). Legal texts (`LICENSE`, `NOTICE`, `CLA.md`) are exempt.
- Dependencies must be MIT, BSD, Apache-2.0, ISC, 0BSD or CC0. GPL, AGPL,
  SSPL and unknown licenses fail CI.
- Never copy code from gnucash-web, GnuCash, piecash or any GPL project. Read
  them for behaviour only. gnucash-web is credited in `NOTICE` as a reference.
- Never add analytics or third-party scripts to the app.

## Git and GitHub workflow

- **One task, one small branch, one PR, squash merge.** Never push to `main`.
- Use the `gh` CLI for every GitHub action (issues, PRs, checks, reviews,
  labels).
- Branch from `main`, push with `-u`, open a PR that links the issue, then
  `gh pr merge <n> --auto --squash --delete-branch` once checks are green.
- Keep commits scoped; do not reformat unrelated files.
- PR body: what changed, the failing test that now passes, gates run, and any
  issue requirement not covered (with reason).
- Before opening or updating a PR, run `git diff --check`, review
  `git diff --name-only`, run the required tests in the foreground, and audit
  the saved diff against the issue. A prose-only description is not a
  deliverable.

## Hard limits for agents

1. **Deployment authority is delegated.** An agent may deploy, tag, upload
   a release, and create or modify GitHub Environments, repository
   rulesets, branch protection, deploy keys, Actions secrets, and DNS/custom
   domain routing — but only on the owner's explicit, in-conversation
   instruction, not on its own initiative. Say what you're about to touch
   before touching it. The normal branch+PR flow still applies to everything
   that isn't the deploy/release/infra step itself. The owner can revoke
   this delegation at any time.
2. Never add a GPL/AGPL dependency or copy GPL code.
3. Never commit `.dev.vars`, keys, tokens or customer data. Use test fixtures
   only, anonymised.
4. Never guess a missing decision. Stop and ask, or add it to the plan's
   **Risks and open questions**.
5. Never invent iPhone behaviour: the iOS track consumes vectors and the MCP
   contract (`docs/companion/contract/`) from a pinned web commit. If the app
   seems to need an endpoint, add a tool.
6. Web golden vectors and the MCP contract merge before iOS code that needs
   them.
7. Never run `rm -rf *` or any other wildcard/recursive delete that isn't
   scoped to a specific, named path. Target exact files or directories
   instead, and never delete inside a shared or ambiguous working directory
   without first confirming via `pwd`/`git status` that it's the intended one.

## Definition of done (every PR)

- A test failed first and passes now; all suites and gates are green with no
  warnings.
- A completion audit against the issue finds no gaps.
- `CLAUDE.md`, the phase checklist and the spec/plan are updated if a decision
  changed.
- Secrets, environments, rulesets, tags and deploys are touched only when the
  owner explicitly asked for that in the current conversation.

## P0 status

See `docs/plans/P0.md`. P0 exit for this track requires the spike checks on a
real 20 MB book, CI green, and a hello-world production deploy, run by the
owner or by an agent on the owner's explicit instruction.
