<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Production deploy pipeline and book backups

Date: 2026-12-17

## Goal

Make every merged PR on `main` reproducibly deploy the live Saldima service to
production after CI passes, without moving or recreating any existing Worker,
Durable Object, KV, R2, or secret that holds current customer books. Add two
independent safety copies of every user's encrypted book versions:

1. a **regular rotating backup** in a separate erasable R2 bucket (daily,
   bounded retention), and
2. a **monthly archive backup** in a separate write-only R2 bucket (the
   application can only write; nothing in the app can read, list, or delete
   archive objects).

## Current production findings (audit before changes)

- There is no `saldima-production` Worker. The live service is the existing
  **`saldima-dev`** Worker (`*.saldima.com/*` zone route, custom domains
  `dev.saldima.com`, `alice-dev.saldima.com`, `bob-dev.saldima.com`).
  `www.saldima.com` and `dev.saldima.com` both answer `/health` with 200.
- Existing production data lives in the `saldima-dev` Worker resources:
  - Durable Object `Book` namespace `846516d7e2f04284ae38379a339f383f`
  - KV namespace `354373cf643b456c8a58a8e69460bb2b` (host/tenant mappings)
  - R2 bucket `saldima-dev-snapshots` (real encrypted book versions)
  - Existing Worker secrets: `MASTER_KEY`, `PROVISION_SECRET`, `SETUP_TOKEN`,
    `SMTP_PASS`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`
- `wrangler.jsonc`'s `env.production` currently names a new, empty
  `saldima-production` Worker with a placeholder KV id and a nonexistent R2
  bucket. Deploying it as-is would fail or create a disconnected service.
- GitHub currently has no `production` Environment, no repo variables/secrets,
  and only a tag-triggered `release.yml` (which also omits `pnpm build:client`).
- The bare apex `saldima.com` has no DNS record; `www.saldima.com` works via the
  existing wildcard DNS + Worker route.

## Hard safety constraints

- Never rename the Worker, change its Durable Object class/migration history,
  replace KV/R2 bindings, or rotate `MASTER_KEY`.
- Preserve all existing non-secret vars and routes when configuring
  `env.production`, so existing hostnames, logins, tenant routing, and Stripe
  links keep working.
- Never delete primary R2 book versions, DO rows, KV mappings, or existing
  Worker secrets as part of this work.
- New code paths are additive only. Backup writes must not remove or rewrite
  primary data.
- Take a pre-deploy backup copy of existing primary R2 book versions into the
  new backup buckets before the first automated production deploy.
- Configure the rotating backup bucket to expire old objects (both app rotation
  and an R2 lifecycle safety rule); the archive bucket has no expiry/delete
  rule and the app code only receives a `put`-only interface for it.

## Design

### Backup contents and key layout

Backups cover the encrypted GnuCash XML book versions under
`tenants/<tenantId>/books/<bookId>/<versionId>.gnucash.gz.enc` in the primary
R2 bucket. The bytes are copied unchanged (ciphertext), so backups remain
encrypted and can be restored with the existing `MASTER_KEY`.

- **Regular rotating bucket** (`BOOK_BACKUPS`, production bucket
  `saldima-book-backups`):
  - Key: `daily/<YYYY-MM-DD>/tenants/<tenantId>/books/<bookId>/book.gnucash.gz.enc`
  - Written on every book save (latest state wins for that day/book) and by the
    daily cron for every book's latest version so untouched books are still
    backed up.
  - Rotation keeps the most recent 30 daily folders; older keys are deleted.
    R2 lifecycle also expires `daily/` objects after 30 days as a failsafe.
  - Erasable by design to bound file count.
- **Monthly archive bucket** (`BOOK_ARCHIVE`, production bucket
  `saldima-book-archive`):
  - Key: `monthly/<YYYY-MM>/tenants/<tenantId>/books/<bookId>/book.gnucash.gz.enc`
  - Written by the monthly cron (`0 4 1 * *`) for each book's latest version.
  - The app receives a write-only adapter exposing only `put`; there is no
    get/list/delete code path and no lifecycle expiration. One object per book
    per month is retained indefinitely.

### Scheduled work

- `wrangler.jsonc` crons: `0 3 * * *` (daily rotating) and `0 4 1 * *`
  (monthly archive).
- Worker default export adds `scheduled(controller, env, ctx)` in
  `apps/web/src/index.ts` dispatching to pure functions in
  `apps/web/src/book-backups.ts` so the behavior is unit-testable with fakes.

### Production deployment

- `wrangler.jsonc` `env.production` targets the existing `saldima-dev` Worker
  with its real KV id, real R2 bucket, existing DO class/migration, existing
  routes/custom domains, existing non-secret vars, and the two new backup
  bucket bindings.
- `.github/workflows/deploy-production.yml` runs after the `ci` workflow
  completes successfully for a `push` to `main` in
  `johnarleyburns/saldima` (separate workflow so CI cancellation of an older
  run can never cancel an in-flight deploy):
  - an `authorize` job verifies the merged PR was authored and merged by
    `johnarleyburns` (public GitHub account email
    `johnarleyburns@gmail.com`), targets base `main`, is merged with
    `merge_commit_sha` equal to the CI commit SHA, and that the merged commit
    author email is `johnarleyburns@gmail.com`; any other author/merge path
    cannot reach the deploy job;
  - uses GitHub `environment: production` (secrets `CLOUDFLARE_API_TOKEN`,
    `CLOUDFLARE_ACCOUNT_ID`; variable `PRODUCTION_URL`);
  - checks out the exact successful CI commit, runs `pnpm build:client`,
    `wrangler deploy --env production`, then `scripts/smoke.sh`; rolls back
    the Worker version on failure.
- `ci.yml` adds a `PR author guard (owner only)` job on pull requests that
  fails any PR whose author login/account email is not
  `johnarleyburns` / `johnarleyburns@gmail.com`.
- Repository ruleset on `main` requires pull requests (no direct pushes or
  force pushes), restricts merge to squash, requires the owner-only PR guard
  and CI check, and disables bypass actors. Only the owner account
  `johnarleyburns` is a collaborator with write/admin access; the production
  GitHub Environment is restricted to the `main` branch.
- `release.yml` remains tag-triggered for versioned releases, but also builds
  the client before deploying.
- `scripts/deploy.sh` builds the client, checks, deploys, and smoke-tests the
  same production URL (default `https://www.saldima.com` unless
  `PRODUCTION_URL` is set).
- GitHub `production` Environment/secrets/variable are created; no required
  reviewer so merge-to-`main` deploys automatically.
- Pre-deploy copy: copy current latest encrypted book versions from
  `saldima-dev-snapshots` into both new backup buckets before deploying.

## Implementation checklist

- [x] Add failing unit tests for rotating/archive backup module and save mirror.
- [x] Implement `apps/web/src/book-backups.ts` with write-only archive type,
      rotating daily writes + rotation, monthly archive writes.
- [x] Wire `BookXmlStore.save` optional rotating mirror; wire Worker `scheduled`
      handler and cron triggers in `wrangler.jsonc`.
- [x] Update `wrangler.jsonc` `env.production` to existing `saldima-dev`
      resources/vars/routes + backup bindings; add local backup bindings.
- [x] Add merge-to-`main` production deploy workflow with owner-email
      authorization; fix `release.yml` and `scripts/deploy.sh` build/smoke
      behavior.
- [x] Add PR author guard to `ci.yml`, create `main` ruleset and owner-only
      merge protection, restrict `production` Environment to `main`.
- [x] Document production deployment/backup layout and steps in README (plus
      environment/runbook/launch docs).
- [x] Create Cloudflare backup buckets + lifecycle rule; copy existing books
      into them; verify objects/lifecycle.
- [x] Create GitHub `production` Environment + secrets/variable; verify values
      are configured (without printing secrets).
- [x] Update `docs/environments.md`, `docs/ops/LAUNCH-RUNBOOK.md`,
      `docs/ops/launch.md`, and legal/README storage copy if needed.
- [x] Run tests, typecheck, lint, SPDX, licenses, workflow checks, docs check,
      client build, and audit against this plan.
- [x] Commit, open PR, merge; verify the automatic production deploy runs and
      production remains healthy with existing books intact (PR #272, deploy
      run `50171501792`, production `saldima-dev` version
      `48f05474-3dbc-477c-90a4-6014ad72a5f8`).
- [x] Follow-up go-to-market config cleanup: production Worker routes are now
      only apex `saldima.com/*` + wildcard `*.saldima.com/*` (legacy per-book
      custom domains removed); `APP_ORIGIN=https://saldima.com`,
      `TENANT_SUFFIX` removed, and apex DNS fixed. Existing Book data/KV
      mappings were preserved; no primary or backup object was deleted.

## Audit log

- 2026-12-17: plan written before implementation; local dirty work preserved in
  `stash@{0}`; pulled `main` to `7abbac0`.
- Cloudflare buckets created: `saldima-book-backups` and
  `saldima-book-archive`. Lifecycle rule `daily-expire` added to
  `saldima-book-backups` (prefix `daily/`, expire 30 days); archive bucket has
  no expiry rule (only default multipart abort).
- Initial backup copy before any deploy: latest encrypted version of both live
  books copied from `saldima-dev-snapshots` into
  `saldima-book-backups/daily/2026-12-17/...` and
  `saldima-book-archive/monthly/2026-12/...`; object sizes and etags verified
  identical to source.
- GitHub: `production` Environment created (branch policy only `main`, no
  required reviewers), secrets `CLOUDFLARE_API_TOKEN` and
  `CLOUDFLARE_ACCOUNT_ID` set, `PRODUCTION_URL=https://www.saldima.com` and
  repo variable `DEPLOY_PRODUCTION=true`; ruleset `main: owner PRs only, CI
  required` active (PR required, squash-only, required checks `typecheck, lint,
  gates, unit` and `PR author guard (owner only)`, deletion/non-fast-forward
  blocked, no bypass actors); squash-only repo merge settings; only
  `johnarleyburns` collaborator verified.
- `wrangler deploy --env production --dry-run` verified bindings point to the
  existing `saldima-dev` Worker resources plus both backup buckets (no new
  empty Worker/KV/R2).
- Test-first evidence: `apps/web/src/book-backups.test.ts` failed first with
  missing module; 9 tests now pass covering save mirror, write-only archive,
  latest-version selection, 30-day rotation boundary, and scheduled dispatch.
- Pre-PR verification: `pnpm typecheck`, `pnpm lint` (Biome + AST gates, 291
  TypeScript files clean), `pnpm check:spdx`, `pnpm check:licenses`,
  `pnpm check:workflows` (actionlint), `pnpm check:docs`, `pnpm build:client`,
  and `wrangler deploy --env production --dry-run` all pass. Targeted unit
  suites (`book-backups`, `book-xml-store`, `app`, plus the one heavy XLSX test
  that flaked on a 5s timeout under parallel load) pass; full unit suite ran
  1,221 passing with only that timeout test, which passed alone. Full runtime
  suite: 29 files / 200 tests pass (local `.dev.vars` was temporarily moved
  aside during the run because its real secrets override the test config's
  `PROVISION_SECRET`; restored byte-for-byte afterward — CI has no `.dev.vars`).
- PR/merge and automatic production deploy verification appended in the final
  handoff after merge.
- 2026-12-17: PR #272 merged and deployed; backup buckets contain the initial
  encrypted copies plus ongoing daily/monthly writes. Backup policy now
  prominently stated on the public website (`#backups`, FAQ, trust badge),
  `/guide`, `/mcp`, `/terms`, `/privacy`, README and the runbook.
