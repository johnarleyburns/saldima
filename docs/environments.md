# Environments

<!-- SPDX-License-Identifier: AGPL-3.0-only -->

Saldima has two environments: **local** for all development/testing and one
**production** hosted environment. The old `dev.saldima.com` and
`stage.saldima.com` tiers are retired as separate deployment targets; the live
production Worker is still named `saldima-dev` because it is the existing
Worker that holds current customer books. Do not rename it or replace its
bindings.

| Environment    | Purpose                                   | Deploy                                                                                                                                  |
| -------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **local**      | All development, demos and Playwright e2e | `pnpm dev`, `pnpm e2e`                                                                                                                  |
| **production** | Live customers                            | Automatic after a successful `ci` run on `main` via `.github/workflows/deploy-production.yml`; manual `pnpm deploy:production -- --yes` |

## Local

`pnpm dev` starts `wrangler dev` with the real Workers runtime (workerd),
local Durable Objects, KV and R2 saved under `.wrangler/state`, including local
stand-ins for the `BOOK_BACKUPS` and `BOOK_ARCHIVE` backup buckets. It creates
`.dev.vars` from `.dev.vars.example` when missing. The local setup token is
`local-setup-token`; it is development-only.

`pnpm e2e` uses a separate `.wrangler/e2e-state` and port 8789, so it never
disturbs local data. It also starts a local-only dummy SMTP sink
(`scripts/dummy-smtp.mjs`, SMTP port 2525, health port 2526) and passes
`--var SMTP_HOST:127.0.0.1 --var SMTP_PORT:2525 --var SMTP_USER:test
--var SMTP_PASS:test` to Wrangler, so test email sends never leave the machine
even when `.dev.vars` contains real Zoho credentials.

The public sign-in page at `saldima.com/signin` logs an owner in with email +
password (no book address needed): the edge resolves the tenant through the
email index, the tenant's `Book` DO verifies the password and returns a
single-use handoff token, and the owner finishes TOTP on the tenant host and
lands in the active book's Accounts page. Book-address and email-reminder
forms remain as secondary helpers.

Local `wrangler dev` plus the full local Playwright e2e suite (`pnpm e2e`) is
the real pre-production gate. `ci.yml` runs the automated guards (typecheck,
Biome/AST gates, SPDX, licence scan, actionlint, docs check, unit + coverage,
workerd runtime) plus the owner-only PR author guard on every PR and push.

## Production

The one hosted, live environment, bound to the existing `saldima-dev` Worker:

- URLs: `https://saldima.com` (apex Worker route + DNS fixed) and
  `https://www.saldima.com`, plus existing tenant hosts still reachable via
  the `*.saldima.com/*` wildcard route. There are no per-book custom-domain
  entries anymore; new signups have no `-dev` suffix (`TENANT_SUFFIX` removed,
  `APP_ORIGIN=https://saldima.com`). Existing books/KV mappings are preserved
  untouched. The public marketing redesign lives on the apex: home, `/guide` with
  real screenshots, `/mcp`, `/llms.txt`, `/compare/wave`, `/terms`, `/privacy`,
  `/signup`, `/signin`, and a prominent backup-policy section.
- Public demo Saldima: `https://demo.saldima.com` — one-click `/app/demo`
  login into an isolated sample tenant, no account or password needed.
  Marketplace reviewer demo: `https://reviewer-demo.saldima.com` — isolated
  sample tenant with password-only gateway login. Both are env-gated
  (`DEMO_HOST` / `REVIEWER_DEMO_HOST`); real tenants always require TOTP.
- Universal MCP connector: `https://mcp.saldima.com/mcp` (root Worker route
  handled by the `McpGateway` Durable Object; public landing/docs at
  `https://saldima.com/mcp` and `/llms.txt`). Per-tenant MCP/OAuth URLs on book
  hosts are retired publicly; the gateway logs customers in by email + password
  - TOTP on the root domain and routes tenant-prefixed tokens to each isolated
    `Book` DO, which remains the authority for credentials, TOTP, tokens and
    revocation. The login page also offers "Try the demo book" for the isolated
    `DEMO_HOST` tenant. Existing books (including legacy hosts such as
    `test3-dev.saldima.com`) stay in place and are findable by their existing
    email/book address; `email:<email>` indexes were backfilled additively.
- Durable Object `Book`: existing namespace (holds `gcw_*` tables); keep the
  existing `v1` SQLite migration history. Migration tag `v2` additively adds
  `McpGateway` (gateway OAuth/flow coordination only; no book data/passwords).
- KV `KV`: `354373cf643b456c8a58a8e69460bb2b` (host/email indexes and
  counters).
- Primary R2 `R2`: `saldima-dev-snapshots` (encrypted, versioned book
  snapshots, newest 30 versions per book).
- Regular rotating backup R2 `BOOK_BACKUPS`: `saldima-book-backups` (daily
  `0 3 * * *` cron + save mirror, 30-day rotation plus R2 lifecycle
  `daily-expire` for `daily/` after 30 days; erasable).
- Monthly write-only archive R2 `BOOK_ARCHIVE`: `saldima-book-archive` (monthly
  cron `0 4 1 * *`, one object per book per month, app has a `put`-only
  adapter, no app delete/list/read path, no expiry).
- Worker secrets stay on the existing `saldima-dev` Worker: `MASTER_KEY`,
  `PROVISION_SECRET`, `SETUP_TOKEN`, `SMTP_PASS`, `STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET`. Never rotate `MASTER_KEY` without re-encrypting the
  primary and backup copies.
- MCP gateway config: `MCP_HOST=mcp.saldima.com`,
  `MCP_PUBLIC_URL=https://mcp.saldima.com/mcp`,
  `REVIEWER_DEMO_HOST=reviewer-demo.saldima.com` and
  `DEMO_HOST=demo.saldima.com`; optional `OPENAI_APPS_CHALLENGE_TOKEN`.
  All 183 MCP tools carry `title` and explicit annotations. The surface
  includes invoice/bill Document Links, Active flags, invoice chargeback
  project/amount, line Action/Notes and bill Payment type, Job Rate and saved
  report configurations for all 34 report pages.
- Legal/email: Terms and Privacy are served at `/terms` and `/privacy` for
  John Arley Burns, a sole proprietor, 5606 Hazen St, Houston, TX 77081, USA,
  with Zoho Mail confirmed as the production SMTP provider; generated legal
  text still merits owner/attorney review before relying on it.
- Cloudflare Worker routes are only `saldima.com/*` and `*.saldima.com/*`; the
  old per-book custom domains (`alice-dev.saldima.com`,
  `bob-dev.saldima.com`, `dev.saldima.com`) are removed from config and
  Cloudflare. Book data and KV mappings for existing books were **not**
  deleted.
- Backup policy: every save writes encrypted versioned snapshots (30 newest
  primary versions per book); every save + `0 3 * * *` cron mirror encrypted
  bytes to `saldima-book-backups` with 30-day rotation/lifecycle; `0 4 1 * *`
  writes to write-only `saldima-book-archive` retained indefinitely. Backups
  are never plaintext; restore writes a new primary version. The marketing
  site, `/mcp` docs, `/guide`, `/terms`, `/privacy` and README all state this
  policy.

### Deploy flow

1. A PR authored by `johnarleyburns@gmail.com` passes `ci` (including `PR
   author guard (owner only)`).
2. Squash-merge to `main`.
3. `deploy-production.yml` runs after `ci` completes successfully on `main`.
   Its `authorize` job verifies the merged PR author and merger are
   `johnarleyburns` (`johnarleyburns@gmail.com`), the PR base is `main`, the PR
   is merged with `merge_commit_sha` equal to the CI commit SHA, and the commit
   author email is `johnarleyburns@gmail.com`; it cannot be satisfied by any
   other author or merge path.
4. `deploy` uses GitHub Environment `production` (required secrets
   `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`; variable `PRODUCTION_URL`,
   set to `https://www.saldima.com`), runs `pnpm build:client`, then
   `wrangler deploy --env production`, then `scripts/smoke.sh`. Failed deploy
   or smoke rolls back with `wrangler rollback --env production`.
5. Tag pushes `v*` use `release.yml` for the same deploy plus a GitHub
   Release; it also requires the triggering actor to be `johnarleyburns`,
   repository variable `DEPLOY_PRODUCTION=true`, and checks that the tagged
   commit is the merged PR authored and merged by `johnarleyburns`
   (`johnarleyburns@gmail.com`).

The `main` branch ruleset requires PRs, blocks force pushes/deletions, disallows
bypass, and only `johnarleyburns` is a repository collaborator; the
`production` GitHub Environment is restricted to the `main` branch.

Backups are encrypted copies of the primary book versions (never plaintext);
`MASTER_KEY` is required to decrypt them. See `README.md` and
`docs/ops/LAUNCH-RUNBOOK.md` for key layout and restore commands.
