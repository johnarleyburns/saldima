# Production deployment and backup runbook

<!-- SPDX-License-Identifier: AGPL-3.0-only -->

Updated: 2026-12-17

This is the operational runbook for Saldima's single hosted production
environment. It supersedes earlier instructions to create a new
`saldima-production` Worker/KV/R2 set: **the live production service is the
existing `saldima-dev` Worker**, which holds all current customer books. Never
rename that Worker, replace its KV/R2 bindings, change its `Book` Durable Object
migration history in a non-additive way, or rotate `MASTER_KEY`.

## What exists (verified)

- Live Worker `saldima-dev` with Worker routes for apex `saldima.com/*` and
  wildcard `*.saldima.com/*` (apex/`www`/tenant/MCP/demo hosts resolve through
  these). The old per-book custom domains (`dev.saldima.com`,
  `alice-dev.saldima.com`, `bob-dev.saldima.com`) were removed from
  `wrangler.jsonc` and Cloudflare; existing book hosts/data remain untouched.
- Production canonical origin is `https://saldima.com` (`APP_ORIGIN`);
  new signups use `<name>.saldima.com` with no `-dev` suffix. Existing
  `*-dev.saldima.com` hosts still work through the wildcard route for their
  existing books.
- Durable Object `Book` namespace `846516d7e2f04284ae38379a339f383f`.
- KV namespace `354373cf643b456c8a58a8e69460bb2b` with host/tenant mappings.
- Primary R2 bucket `saldima-dev-snapshots` with encrypted book versions.
- Backup buckets:
  - `saldima-book-backups`: regular rotating/erasable, lifecycle rule
    `daily-expire` on prefix `daily/` expiring after 30 days.
  - `saldima-book-archive`: monthly write-only archive; the app has a `put`-only
    adapter and no read/list/delete code path; no expiry lifecycle rule.
- Existing Worker secrets: `MASTER_KEY`, `PROVISION_SECRET`, `SETUP_TOKEN`,
  `SMTP_PASS`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`. Deploys do not
  remove existing Worker secrets.
- Universal MCP gateway at `https://mcp.saldima.com/mcp` (root-domain
  per-customer login, no per-tenant MCP URLs; public docs at
  `https://saldima.com/mcp`). Existing books stay in place and are reachable
  via their email/book address; production `email:` KV indexes were backfilled
  for all current tenants (and gateway falls back to scanning `tenant:`
  records). Check after deploy:
  `curl -fsS https://mcp.saldima.com/.well-known/oauth-protected-resource`
  and `curl -fsS https://saldima.com/mcp`.
- Isolated demo surfaces: `https://demo.saldima.com` public one-click demo
  (sample small-business accounts + transactions; `/app/demo` starts a
  verified session only on `DEMO_HOST`), plus the MCP gateway login page's
  "Try the demo book" button. `https://reviewer-demo.saldima.com` is the
  marketplace reviewer tenant with password-only gateway login
  (`REVIEWER_DEMO_HOST`). Both are isolated from real customers, who always
  require TOTP. `/internal/admin/demo-tenant` is fail-closed without a
  temporary `DEMO_ADMIN_TOKEN` Worker secret; no admin secret is currently set.
- Legal pages state the operator (John Arley Burns, a sole proprietor,
  5606 Hazen St, Houston, TX 77081, USA), Zoho Mail production SMTP provider,
  Cloudflare Workers Logs maximum 7-day retention, standard
  warranty/liability/consumer-privacy-rights wording, and no visible
  placeholders. Attorney review is still recommended.
- GitHub:
  - Repository `johnarleyburns/saldima`; only collaborator is
    `johnarleyburns` (public account email `johnarleyburns@gmail.com`).
  - `ci.yml` includes `PR author guard (owner only)` (fails PRs not authored by
    `johnarleyburns` / `johnarleyburns@gmail.com`).
  - `deploy-production.yml` runs after `ci` succeeds on `main`; `authorize`
    verifies the merged PR author and merger are `johnarleyburns`
    (`johnarleyburns@gmail.com`), the PR base is `main`, the PR is merged with
    `merge_commit_sha` equal to the CI commit SHA, and the commit author email
    is `johnarleyburns@gmail.com`, then `deploy` runs on GitHub `production`
    Environment.
  - `production` Environment has secrets `CLOUDFLARE_API_TOKEN`,
    `CLOUDFLARE_ACCOUNT_ID` and variable `PRODUCTION_URL`
    (`https://www.saldima.com`); restricted to the `main` branch, no required
    reviewer so merged PRs deploy automatically.
  - `main` ruleset requires pull requests, blocks force pushes/deletions,
    requires the owner guard/CI checks, squash-only merges, no bypass actors.
  - `release.yml` remains for `v*` tags (build client → deploy → smoke → GitHub
    Release).

## Normal production deploy (merge a PR)

```sh
git checkout main && git pull          # work from latest main
git checkout -b my-branch
# ...edit, commit, push...
gh pr create --fill                    # PR must be authored as johnarleyburns@gmail.com
gh pr checks --watch
gh pr merge --squash --delete-branch   # squash merge only
```

On merge, GitHub emits a push to `main`:

1. `ci` runs on `main` and succeeds.
2. `deploy-production.yml` starts via `workflow_run`:
   - `authorize` checks the merge commit's associated merged PR author and
     merger are `johnarleyburns` with email `johnarleyburns@gmail.com`, the PR
     base is `main`, the PR is merged and its `merge_commit_sha` equals the CI
     commit SHA, and the commit author email is `johnarleyburns@gmail.com`.
     Otherwise `deploy` is skipped.
   - `deploy` (Environment `production`) checks out the exact CI commit, runs
     `pnpm install --frozen-lockfile`, `pnpm build:client`,
     `wrangler deploy --env production`, then `scripts/smoke.sh` against
     `$PRODUCTION_URL` (default `https://www.saldima.com`).
   - Any deploy/smoke failure runs `wrangler rollback --env production`.

Verify:

```sh
gh run list --repo johnarleyburns/saldima --workflow deploy-production --limit 5
gh run view <run-id> --repo johnarleyburns/saldima
curl -fsS https://www.saldima.com/health
```

The deploy updates the existing `saldima-dev` Worker in place with its existing
KV/R2/DO bindings, routes, plain vars and secrets; no data is moved or deleted.

Manual owner deploy (only when explicitly needed):

```sh
export CLOUDFLARE_API_TOKEN="$(cat ~/.salima-cf-token)"
export CLOUDFLARE_ACCOUNT_ID=c589b687de910faa1e453b0c1afb4f8c
pnpm deploy:production -- --yes
```

`scripts/deploy.sh` builds the client, runs typecheck/lint/unit checks, deploys
`--env production` to the existing Worker, and smoke-tests
`${PRODUCTION_URL:-https://www.saldima.com}/health`.

## GitHub settings (one-time / audit)

- `gh api repos/johnarleyburns/saldima/environments` → `production` exists.
- `gh secret list --repo johnarleyburns/saldima --env production` →
  `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- `gh variable list --repo johnarleyburns/saldima` → `PRODUCTION_URL` (and
  `DEPLOY_PRODUCTION=true` if using tag releases).
- `gh api repos/johnarleyburns/saldima/rulesets` → active `main` ruleset with
  `pull_request`, `deletion`, `non_fast_forward`, required checks, empty bypass
  actors.
- `gh api repos/johnarleyburns/saldima/collaborators` → only
  `johnarleyburns`.
- Environment deployment branch policy: only `main`.

## Book backups

Primary storage remains `saldima-dev-snapshots`:
`tenants/<tenantId>/books/<bookId>/<versionId>.gnucash.gz.enc`, newest 30
versions per book. Backups copy those encrypted bytes unchanged (never
plaintext; decryptable with the same `MASTER_KEY`).

### Regular rotating backup (erasable)

- Bucket: `saldima-book-backups` (binding `BOOK_BACKUPS`).
- Written:
  - on every book save to the current UTC day's fixed key, overwriting that
    day's copy for the same book so repeated saves don't grow files; and
  - daily cron `0 3 * * *` copies every book's latest encrypted version.
- Key: `daily/<YYYY-MM-DD>/tenants/<tenantId>/books/<bookId>/book.gnucash.gz.enc`.
- Rotation: daily cron `pruneRotatingBackups` deletes `daily/` folders older
  than 30 days; R2 lifecycle rule `daily-expire` also expires prefix `daily/`
  after 30 days as a failsafe. This bucket is intentionally erasable.

### Monthly archive backup (write-only)

- Bucket: `saldima-book-archive` (binding `BOOK_ARCHIVE`).
- Written by monthly cron `0 4 1 * *` for each book's latest encrypted
  version; one fixed key per book per month:
  `monthly/<YYYY-MM>/tenants/<tenantId>/books/<bookId>/book.gnucash.gz.enc`.
- Application code receives a `WriteOnlyR2BucketLike` exposing only `put`; it
  has no get/list/delete path for this bucket. No lifecycle expiry rule; keep
  objects indefinitely for safety.

### Checking backups

```sh
TOKEN="$(cat ~/.salima-cf-token)"
ACCT=c589b687de910faa1e453b0c1afb4f8c
for b in saldima-dev-snapshots saldima-book-backups saldima-book-archive; do
  echo "== $b"
  curl -fsS -H "Authorization: Bearer $TOKEN" \
    "https://api.cloudflare.com/client/v4/accounts/$ACCT/r2/buckets/$b/objects?per_page=100" \
    | python3 -c 'import sys,json; d=json.load(sys.stdin); print(len(d.get("result",[])), "objects"); [print(" ", x["key"], x["size"]) for x in d.get("result",[])[:10]]'
done
pnpm exec wrangler r2 bucket lifecycle list saldima-book-backups
pnpm exec wrangler r2 bucket lifecycle list saldima-book-archive
```

Cron runs are visible in Cloudflare Workers → `saldima-dev` → Logs/Triggers
and any binding/cron failure is logged by the Worker.

### Demo tenant operations

`POST https://saldima.com/internal/admin/demo-tenant` is the one-time,
owner-only provisioning path for isolated demo tenants. It returns 404 unless
both `DEMO_ADMIN_TOKEN` (temporary Cloudflare Worker secret) and the relevant
host variable are configured, and refuses to overwrite an existing
`host:<host>` mapping. After provisioning a demo tenant, delete the temporary
secret (`wrangler secret delete DEMO_ADMIN_TOKEN --env production`). Never
point `DEMO_HOST` or `REVIEWER_DEMO_HOST` at a customer host. To keep the
public demo clean, use demo-only content; never import real customer data.

### Restoring a book from backup

Never delete or overwrite existing primary versions. Write the restored
ciphertext as a **new** primary version with a fresh timestamp/nonce filename,
then open the book normally (the newest version key wins):

```sh
# 1. Download the encrypted backup object (use dashboard/API for the
#    write-only archive bucket; wrangler r2 object get works with credentials).
pnpm exec wrangler r2 object get \
  "saldima-book-archive/monthly/2026-12/tenants/<tenantId>/books/<bookId>/book.gnucash.gz.enc" \
  --file /tmp/opencode/restore.enc --remote

# 2. Upload as a new primary version (never overwrite/delete old versions).
STAMP="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
UUID="$(python3 -c 'import uuid; print(uuid.uuid4())')"
pnpm exec wrangler r2 object put \
  "saldima-dev-snapshots/tenants/<tenantId>/books/<bookId>/${STAMP}_${UUID}.gnucash.gz.enc" \
  --file /tmp/opencode/restore.enc --content-type application/octet-stream --remote -y
```

The existing `MASTER_KEY` must be the same one used when the backup was made;
do not rotate it as part of a restore. Validate the book opens before any
cleanup.

## Safety rules

- Never rename `saldima-dev`, replace its DO/KV/R2 bindings, or point
  `wrangler.jsonc` `env.production` at a new empty Worker/resource.
- Never rotate `MASTER_KEY` without an explicit re-encryption plan covering
  primary and all backup copies.
- Keep Durable Object SQL migrations additive; never drop/rewrite user tables
  or rows.
- Never delete primary R2 versions, KV mappings, DO rows, or secrets during a
  deploy, migration, or cleanup.
- Don't put secrets or customer data in git or docs.

## Legacy resources

The old `saldima-staging` Worker/KV/R2 and legacy `dev`/`staging` GitHub
Environment variables are not deployment targets anymore, but leave them alone
until an owner-approved cleanup that backs up any data first. The README's
`docs/environments.md` and `docs/plans/PRODUCTION-DEPLOY-AND-BACKUP.md` are the
reference for the current two-environment setup.
