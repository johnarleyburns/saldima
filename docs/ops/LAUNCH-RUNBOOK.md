# Launch runbook: staging, production and real releases

<!-- SPDX-License-Identifier: AGPL-3.0-only -->

This is the owner's own step-by-step for turning on the pipeline that already
exists in this repo. Every step below requires repo-admin or Cloudflare/Stripe
dashboard access the owner holds and an agent does not; per `CLAUDE.md`'s
**Hard limits for agents**, no agent may create or modify GitHub Environments,
rulesets, branch protection, deploy keys or Actions secrets, touch DNS, or
deploy/tag anything. This doc only describes what to click and run.

## What already exists (verified, not assumed)

- `.github/workflows/deploy-staging.yml` and `.github/workflows/release.yml`
  are real and correctly fail-closed: each requires
  `github.triggering_actor == 'johnarleyburns'`, a repo variable
  (`DEPLOY_STAGING` / `DEPLOY_PRODUCTION`) set to `true`, **and** a named
  GitHub `environment:` (`staging` / `production`) that doesn't exist yet.
- `release.yml` triggers on pushing a `v*` tag, smoke-tests the deploy, and
  runs `wrangler rollback --env production` automatically on any failure
  (deploy or smoke). It now also publishes a GitHub Release with
  auto-generated notes on success (added in this change — see below).
- `./scripts/smoke.sh` is real: it polls `$SMOKE_URL/health` up to 12 times
  (5 s apart) for a JSON body containing `"ok"`, not a stub.
- As of this audit (2026-12-14), checked directly against GitHub and
  Cloudflare, **none of the following exist yet**:
  - Only one GitHub Environment exists (`dev`); `staging` and `production` do
    not.
  - Zero repository Actions variables are set (`DEPLOY_STAGING`,
    `DEPLOY_PRODUCTION`, `STAGING_URL`, `PRODUCTION_URL` are all unset) —
    this is why the gates above currently can't pass for anyone, which is
    the intended fail-closed state.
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
    there is **no `routes` array at all** (unlike `dev`/`staging`, which both
    have one), and there are no `STRIPE_*` or `SMTP_*` vars (unlike `dev`,
    which has all of them, in test mode). This means today, even with a
    successful `wrangler deploy --env production`, the Worker would have
    nowhere to route traffic from and no Stripe/email config.
  - `package.json`'s `"version": "0.0.0"` is not read by any tooling and not
    bumped anywhere — tags are already the only version signal in this repo,
    which is fine for a solo-owner project; see **Versioning** at the end.

## Order of operations

Do these in order so you're never left with a half-wired step referencing a
resource that doesn't exist yet:

1. Create the real Cloudflare resources (KV, R2, custom domain routes).
2. Fix DNS for the bare apex.
3. Switch Stripe to live mode and get the new keys/price IDs.
4. Create the GitHub Environments and fill in their secrets/variables (these
   reference the resources from steps 1–3).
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
all. Add one, mirroring the shape already used by `dev`/`staging`:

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

Both `dev.saldima.com` and `stage.saldima.com` already resolve correctly
today precisely because their env blocks have this same `routes` +
`custom_domain: true` shape — Cloudflare auto-provisions and manages the
underlying DNS record for a Workers "Custom Domain" the first time
`wrangler deploy` runs with that route present, including at a bare apex.
This is the mechanism that will also fix the missing `saldima.com` DNS record
(see §2) — no separate manual DNS step should be needed for `www`, and
likely none for the apex either, once this deploy runs.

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

Confirmed in use today: `wrangler.jsonc`'s `dev` env has test-mode keys
(`pk_test_...`) and test price IDs, matching `docs/integrations/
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

The secret key and webhook secret are **not** GitHub Actions secrets. Neither
`release.yml` nor `deploy-staging.yml` ever reads a `STRIPE_*` env var — the
only secrets those workflows pass through are `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`, used to authenticate the `wrangler` CLI itself. A
`STRIPE_SECRET_KEY` GitHub Actions secret would simply never be read by
anything. The repo's own established pattern
(`docs/integrations/stripe-and-email.md`) is instead a **Cloudflare Worker
secret**, set once from your own machine:

```sh
printf '%s' 'sk_live_...'   | pnpm exec wrangler secret put STRIPE_SECRET_KEY --env production
printf '%s' 'whsec_...'     | pnpm exec wrangler secret put STRIPE_WEBHOOK_SECRET --env production
```

The non-secret values (`STRIPE_PUBLISHABLE_KEY`, `STRIPE_PRICE_MONTHLY`,
`STRIPE_PRICE_YEARLY`) go directly into `wrangler.jsonc`'s `env.production.vars`,
the same way `dev`'s already do — this is plain config, not a secret, and is
fine to commit.

### Also found, same gap: email (SMTP)

`wrangler.jsonc`'s `production` block has no `SMTP_*` vars either, unlike
`dev`. The welcome/sign-in email won't send in production until these are
added the same way as Stripe above: `SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/
`FROM_EMAIL` as plain `vars` in `wrangler.jsonc`'s production block (same
values as `dev` if reusing the Zoho sender, or a `@saldima.com` mailbox once
verified), and `SMTP_PASS` as a Worker secret:

```sh
printf '%s' "$(tr -d ' \t\r\n' < ~/.zoho-app-password)" | pnpm exec wrangler secret put SMTP_PASS --env production
```

---

## 4. GitHub Environments

Today only the `dev` Environment exists; `staging` and `production` don't,
which is why both deploy workflows currently fail closed. **Settings →
Environments → New environment**, twice:

### `staging`

- **Required reviewers**: add `johnarleyburns`. This is the real
  manual-approval gate `deploy-staging.yml`'s `environment: staging` is
  waiting on.
- **Environment secrets**: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
  (exact names `deploy-staging.yml` reads via `secrets.CLOUDFLARE_API_TOKEN`
  / `secrets.CLOUDFLARE_ACCOUNT_ID`). The account ID is not itself sensitive
  — it's already committed in `scripts/deploy.sh`'s default
  (`c589b687de910faa1e453b0c1afb4f8c`) — but the workflow reads it as a
  secret here, so set it as one to match.
- **Environment variables**: `STAGING_URL` = `https://stage.saldima.com`
  (used both as the workflow's `environment.url` display and as
  `scripts/smoke.sh`'s `SMOKE_URL`).
- **Repository variable** (not environment-scoped — this gate is checked
  before the environment is even selected): `DEPLOY_STAGING` = `true`, under
  **Settings → Secrets and variables → Actions → Variables** at the repo
  level.

### `production`

- **Required reviewers**: add `johnarleyburns`, same as staging — this is
  the real gate on `release.yml`'s `environment: production`.
- **Environment secrets**: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
  (same two names, `release.yml` reads them identically). Do **not** put
  Stripe keys here — see §3's correction above; they're Worker secrets, set
  via `wrangler secret put --env production` instead, independent of this
  Environment.
- **Environment variables**: `PRODUCTION_URL` = `https://saldima.com`.
- **Repository variable**: `DEPLOY_PRODUCTION` = `true`.

A minor existing inconsistency worth knowing about rather than "fixing": in
`deploy-dev.yml` only, `CLOUDFLARE_ACCOUNT_ID` is read as `vars.CLOUDFLARE_ACCOUNT_ID`
(a variable, not a secret) — `dev`'s Environment already works today, so this
is just a naming quirk, not a gap to close; staging/production genuinely need
it as a **secret**, per the names above.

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

Staging works the same way but on every push to `main` instead of a tag (also
gated behind its own required-reviewer approval and `DEPLOY_STAGING`), so a
release candidate is just approving that run before cutting the tag.

### Versioning

Tags are already the only version signal in this repo (`package.json`'s
`"version": "0.0.0"` is inert — nothing reads it, and leaving it as-is is
fine; no tooling change is needed). The lightweight convention going forward:
plain `vMAJOR.MINOR.PATCH` tags (start at `v0.1.0` for the first real
release), bump `MINOR` for user-visible features, `PATCH` for fixes-only,
`MAJOR` only for a breaking API/export-format change relevant to
`saldima-ios` or self-hosters. No automation needed for a solo-owner project
— just pick the next number by hand when tagging.
