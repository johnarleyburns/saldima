# Launch runbook: production and real releases

<!-- SPDX-License-Identifier: AGPL-3.0-only -->

This is the owner's own step-by-step for turning on the pipeline that already
exists in this repo. Every step below requires repo-admin or Cloudflare/Stripe
dashboard access the owner holds and an agent does not; per `CLAUDE.md`'s
**Hard limits for agents**, no agent may create or modify GitHub Environments,
rulesets, branch protection, deploy keys or Actions secrets, touch DNS, or
deploy/tag anything. This doc only describes what to click and run.

As of 2026-12-14 the owner simplified the deployment model from three hosted
tiers (dev/staging/production) down to two: **local** (`wrangler dev` plus the
full local Playwright e2e suite — the real pre-production gate) and the one
**hosted production environment**. The `dev.saldima.com` and `stage.saldima.com`
tiers, their `deploy-dev.yml`/`deploy-staging.yml` workflows and their
`wrangler.jsonc` `env.dev`/`env.staging` blocks are removed from the repo.
Local `wrangler dev` + the full local e2e suite is now the only pre-production
gate; the first time code runs on real hosted infrastructure is production
itself, right after a release deploy. This runbook now only ever talks about
turning on **production**.

## What already exists (verified, not assumed)

- `.github/workflows/release.yml` is real and correctly fail-closed: it
  requires `github.triggering_actor == 'johnarleyburns'`, a repo variable
  (`DEPLOY_PRODUCTION`) set to `true`, **and** a named GitHub
  `environment: production` that doesn't exist yet.
- `release.yml` triggers on pushing a `v*` tag, smoke-tests the deploy, and
  runs `wrangler rollback --env production` automatically on any failure
  (deploy or smoke). It also publishes a GitHub Release with auto-generated
  notes on success.
- `./scripts/smoke.sh` is real: it polls `$SMOKE_URL/health` up to 12 times
  (5 s apart) for a JSON body containing `"ok"`, not a stub.
- As of this audit (2026-12-14), checked directly against GitHub and
  Cloudflare, **none of the following exist yet**:
  - No GitHub Environment named `production` exists yet (the `dev` and
    `staging` Environments that previously existed are no longer referenced
    by any workflow and are candidates for manual cleanup — see the note at
    the end of this doc).
  - Zero repository Actions variables are set (`DEPLOY_PRODUCTION`,
    `PRODUCTION_URL` are unset) — this is why the gate above currently can't
    pass for anyone, which is the intended fail-closed state.
  - Zero GitHub Releases or git tags exist in the repo yet — this will be
    the first one.
  - DNS: `www.saldima.com` resolves (to Cloudflare's proxy network), but the
    bare apex `saldima.com` has **no DNS record at all** (`dig saldima.com A`
    / `AAAA` / `CNAME` all return empty). The zone's nameservers are already
    Cloudflare's (`nancy.ns.cloudflare.com`, `ricardo.ns.cloudflare.com`), so
    this is a Cloudflare-managed zone already — the fix is inside the
    Cloudflare dashboard, not a registrar change.
  - `wrangler.jsonc`'s `env.production` block is a real stub: `kv_namespaces`
    still has the literal placeholder id `REPLACE_WITH_PRODUCTION_KV_ID`,
    there is **no `routes` array at all**, and there are no `STRIPE_*` or
    `SMTP_*` vars. This means today, even with a successful
    `wrangler deploy --env production`, the Worker would have nowhere to
    route traffic from and no Stripe/email config.
  - `package.json`'s `"version": "0.0.0"` is not read by any tooling and not
    bumped anywhere — tags are already the only version signal in this repo,
    which is fine for a solo-owner project; see **Versioning** at the end.

## Order of operations

Do these in order so you're never left with a half-wired step referencing a
resource that doesn't exist yet:

1. Create the real Cloudflare resources (KV, R2, custom domain routes).
2. Fix DNS for the bare apex.
3. Switch Stripe to live mode and get the new keys/price IDs.
4. Create the GitHub `production` Environment and fill in its
   secrets/variables (these reference the resources from steps 1–3).
5. Tag and release.

---

## 1. Cloudflare production resources

### 1a. Create the production KV namespace

```sh
pnpm exec wrangler kv namespace create saldima-production-hosts
```

This prints a namespace `id`. Put it in `wrangler.jsonc`, replacing the
placeholder:

```jsonc
"production": {
  ...
  "kv_namespaces": [{ "binding": "KV", "id": "<the real id just printed>" }],
```

### 1b. Create the production R2 bucket

The bucket name is already correct in config (`saldima-production-snapshots`)
— it just needs to exist:

```sh
pnpm exec wrangler r2 bucket create saldima-production-snapshots
```

If EU data residency is wanted for production (per `CLAUDE.md`'s R2
jurisdiction note), add `--jurisdiction eu` to that command — jurisdiction is
fixed at bucket creation and cannot be changed later, so decide before running
it.

### 1c. Add the production custom domain routes

`wrangler.jsonc`'s `env.production` block currently has no `routes` key at
all. Add one:

```jsonc
"production": {
  "name": "saldima-production",
  "vars": { "ENVIRONMENT": "production", ... },
  "routes": [
    { "pattern": "saldima.com", "custom_domain": true },
    { "pattern": "www.saldima.com", "custom_domain": true }
  ],
  ...
```

A `routes` + `custom_domain: true` block in a `wrangler.jsonc` `env` is what
makes Cloudflare auto-provision and manage the underlying DNS record for a
Workers "Custom Domain" the first time `wrangler deploy` runs with that route
present, including at a bare apex (this is how the now-removed `dev`/`staging`
tiers' custom domains used to resolve). This is the mechanism that will also
fix the missing `saldima.com` DNS record (see §2) — no separate manual DNS
step should be needed for `www`, and likely none for the apex either, once
this deploy runs.

Commit this `wrangler.jsonc` change (plus the real KV id from 1a) in a small
PR through the normal flow — editing config is within an agent's authority;
only the `wrangler deploy` and the GitHub Environment/DNS setup around it are
owner-only.

---

## 2. DNS: the missing apex record

Confirmed directly: `saldima.com` (no `www`) has zero DNS records today;
`www.saldima.com` already resolves through Cloudflare's proxy network, and
the zone's nameservers are already Cloudflare's own. So this is entirely a
Cloudflare dashboard fix, not a registrar change.

1. After step 1c lands and a production deploy has run at least once (see §4
   for why the deploy can't happen until Environments exist — this step may
   need to be revisited after that), check **Cloudflare dashboard → your
   account → saldima.com → DNS → Records**. A Workers "Custom Domain" route
   for `saldima.com` should appear there automatically as a managed,
   proxied record (orange cloud) once the production Worker is deployed with
   the route from §1c.
2. If it does **not** appear automatically (apex "Custom Domains" have had
   edge cases historically), add it by hand in the same screen:
   **Add record** → Type `A`, Name `@` (the bare domain), Content
   `192.0.2.1` (a reserved, non-routable placeholder — Cloudflare's proxy
   intercepts the request before it would ever reach that address), Proxy
   status **Proxied** (orange cloud, not grey/DNS-only). Then separately
   attach the Workers Custom Domain for `saldima.com` under **Workers &
   Pages → saldima-production → Settings → Domains & Routes → Add →
   Custom Domain**, which is what actually routes the now-resolving apex
   traffic into the Worker.
3. Confirm `www.saldima.com`'s existing record is also a Custom Domain route
   into `saldima-production` (Workers & Pages → saldima-production →
   Settings → Domains & Routes) rather than pointing at something stale —
   it resolves today, but that doesn't yet confirm what it's proxying to
   until the production route from §1c is actually deployed.
4. Verify from outside Cloudflare once deployed: `dig +short saldima.com`
   and `dig +short www.saldima.com` should both return Cloudflare proxy IPs,
   and `curl -fsS https://saldima.com/health` should return the same
   `{"ok":true}` smoke-check body `scripts/smoke.sh` looks for.

---

## 3. Stripe: live-mode keys

Local development uses test-mode keys (`pk_test_...`) and test price IDs, via
`.dev.vars` (never committed), matching `docs/integrations/
stripe-and-email.md`'s documented test-mode setup. Production needs the live
equivalents.

1. In the Stripe Dashboard, turn **off** the Test mode toggle (or use your
   live-mode account/workspace if Stripe Sandboxes are in use).
2. **Product catalog → Add product** → name `Saldima` → add two **live**
   recurring prices: `$5.00 / month` and `$50.00 / year`, matching the
   pricing already coded into the signup flow and documented in
   `docs/integrations/stripe-and-email.md`. Copy both live price IDs
   (`price_...`, no `_test_` in them).
3. **Developers → API keys** (live mode) → copy the live secret key
   (`sk_live_...`) and live publishable key (`pk_live_...`).
4. **Developers → Webhooks → Add endpoint** → `https://saldima.com/stripe/webhook`
   → events `checkout.session.completed`, `customer.subscription.updated`,
   `customer.subscription.deleted` (required: these three drive provisioning
   and the cancellation/failed-payment access gate; `invoice.paid` and
   `invoice.payment_failed` are optional and ignored) → copy the live
   webhook signing secret (`whsec_...`).
5. **Settings → Billing → Customer portal** (live mode) → allow cancelling
   (at end of billing period), payment-method updates and invoice history →
   **Save**. Settings → Manage billing fails with Stripe's "No configuration
   provided" error until this live-mode configuration has been saved once;
   see `docs/integrations/stripe-and-email.md` §4a.

### Where these actually go — important correction

The secret key and webhook secret are **not** GitHub Actions secrets.
`release.yml` never reads a `STRIPE_*` env var — the only secrets it passes
through are `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, used to
authenticate the `wrangler` CLI itself. A
`STRIPE_SECRET_KEY` GitHub Actions secret would simply never be read by
anything. The repo's own established pattern
(`docs/integrations/stripe-and-email.md`) is instead a **Cloudflare Worker
secret**, set once from your own machine:

```sh
printf '%s' 'sk_live_...'   | pnpm exec wrangler secret put STRIPE_SECRET_KEY --env production
printf '%s' 'whsec_...'     | pnpm exec wrangler secret put STRIPE_WEBHOOK_SECRET --env production
```

The non-secret values (`STRIPE_PUBLISHABLE_KEY`, `STRIPE_PRICE_MONTHLY`,
`STRIPE_PRICE_YEARLY`) go directly into `wrangler.jsonc`'s `env.production.vars`
— this is plain config, not a secret, and is fine to commit.

### Also found, same gap: email (SMTP)

`wrangler.jsonc`'s `production` block has no `SMTP_*` vars either. The
welcome/sign-in email won't send in production until these are added the
same way as Stripe above: `SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/`FROM_EMAIL` as
plain `vars` in `wrangler.jsonc`'s production block (reusing the Zoho sender,
or a `@saldima.com` mailbox once verified), and `SMTP_PASS` as a Worker
secret:

```sh
printf '%s' "$(tr -d ' \t\r\n' < ~/.zoho-app-password)" | pnpm exec wrangler secret put SMTP_PASS --env production
```

---

## 4. GitHub Environments

No `production` Environment exists yet, which is why `release.yml` currently
fails closed. **Settings → Environments → New environment**:

### `production`

- **Required reviewers**: add `johnarleyburns` — this is the real gate on
  `release.yml`'s `environment: production`.
- **Environment secrets**: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
  (exact names `release.yml` reads via `secrets.CLOUDFLARE_API_TOKEN` /
  `secrets.CLOUDFLARE_ACCOUNT_ID`). Do **not** put Stripe keys here — see
  §3's correction above; they're Worker secrets, set via
  `wrangler secret put --env production` instead, independent of this
  Environment.
- **Environment variables**: `PRODUCTION_URL` = `https://saldima.com`.
- **Repository variable**: `DEPLOY_PRODUCTION` = `true`.

If a `dev` or `staging` GitHub Environment still exists from before this
simplification, it is no longer referenced by any workflow — see the
Cloudflare/GitHub cleanup note at the end of this doc.

---

## 5. The real release process (day-to-day, going forward)

Once §§1–4 are done once, a production release is just:

```sh
git checkout main && git pull
git tag v0.1.0          # see Versioning below for the number
git push origin v0.1.0
```

Pushing the tag triggers `release.yml`, which:

1. Waits for your approval on the `production` Environment's required
   reviewer gate (you'll get a GitHub notification / see it in the Actions
   run).
2. Runs `wrangler deploy --env production`.
3. Runs `scripts/smoke.sh` against `$PRODUCTION_URL` (12 retries, 5 s apart,
   looking for a healthy `/health` response).
4. On success, publishes a GitHub Release at that tag with
   `gh release create --generate-notes` (added in this change — auto-written
   notes from merged PRs since the last tag; no `CHANGELOG.md` is needed for
   this).
5. On any failure in steps 2–3, automatically runs
   `wrangler rollback --env production` before the job ends.

There is no separate release-candidate tier anymore: local `wrangler dev`
plus the full local e2e suite (`pnpm e2e`) is the pre-production gate, and
`ci.yml` (typecheck, lint, gates, unit/coverage, workerd runtime) runs on
every push and PR. Tagging is the first time code reaches real hosted
infrastructure.

### Versioning

Tags are already the only version signal in this repo (`package.json`'s
`"version": "0.0.0"` is inert — nothing reads it, and leaving it as-is is
fine; no tooling change is needed). The lightweight convention going forward:
plain `vMAJOR.MINOR.PATCH` tags (start at `v0.1.0` for the first real
release), bump `MINOR` for user-visible features, `PATCH` for fixes-only,
`MAJOR` only for a breaking API/export-format change relevant to
`saldima-ios` or self-hosters. No automation needed for a solo-owner project
— just pick the next number by hand when tagging.

## Cleanup after the dev/staging simplification (owner, manual)

Removing the `dev`/`staging` tiers from this repo (`wrangler.jsonc`'s
`env.dev`/`env.staging` blocks and the `deploy-dev.yml`/`deploy-staging.yml`
workflows) does not touch anything already provisioned on Cloudflare or
GitHub — an agent never runs a deploy or destructive command against live
infrastructure. If the real `dev.saldima.com`/`stage.saldima.com` Workers,
KV namespaces, R2 buckets, and custom-domain routes still exist, they are now
orphaned (nothing will ever deploy to them again from this repo). Only the
owner should decide whether and when to decommission them, from the
Cloudflare dashboard directly:

- **Workers**: `saldima-dev` and `saldima-staging` (Workers & Pages).
- **KV namespaces**: the `dev` env's `354373cf643b456c8a58a8e69460bb2b` and
  the `staging` env's `673d280b3ced423f90282134a619e6f5` (both former literal
  ids in `wrangler.jsonc`, now gone from the repo but not deleted on
  Cloudflare).
- **R2 buckets**: `saldima-dev-snapshots`, `saldima-staging-snapshots` — back
  these up first if any real data was ever written to them.
- **Custom domain routes / DNS**: `dev.saldima.com`, `alice-dev.saldima.com`,
  `bob-dev.saldima.com`, `stage.saldima.com`, `alice-stage.saldima.com`,
  `bob-stage.saldima.com`.
- **GitHub**: the `dev` and `staging` Environments (if created) and the
  `DEPLOY_STAGING`/`STAGING_URL` repository variables are no longer read by
  any workflow and can be deleted under Settings → Environments / Settings →
  Secrets and variables → Actions.

None of this was changed by this PR; it is listed here only so the owner
knows what is safe to tear down and what to check for real data first.
