<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Launch tracker: what's left before saldima.com is fully market-ready

A checklist, not a how-to. Owner-only dashboard/legal/business steps are
called out explicitly; code and infrastructure work already shipped is marked
`[x]`. For exact commands and click paths, see `docs/ops/LAUNCH-RUNBOOK.md`
and `docs/plans/MCP-GTM.md`. Last reviewed 2026-12-19.

## 1. Infrastructure (Cloudflare / DNS / Stripe / GitHub)

- [x] Production reuses the existing live `saldima-dev` Worker's KV
      (`354373cf643b456c8a58a8e69460bb2b`), R2 (`saldima-dev-snapshots`),
      `Book` Durable Object and secrets rather than creating new empty
      resources. **Never create/point at a new empty `saldima-production`
      Worker/KV/R2 — it would not contain current books.**
- [x] Separate backup R2 buckets created and bound: `saldima-book-backups`
      (regular daily rotating/erasable, 30-day retention + lifecycle rule) and
      `saldima-book-archive` (monthly write-only archive, no app
      read/list/delete, no expiry). Existing live books were copied into both.
- [x] Production GitHub `production` Environment created with secrets
      `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` and variable
      `PRODUCTION_URL=https://www.saldima.com`; no required reviewer so merged
      PRs deploy automatically; Environment restricted to `main`.
- [x] Automatic deploy on `main`: `ci.yml` guards + `PR author guard (owner
      only)`, `deploy-production.yml` (`authorize` verifies merged PR author
      and merger are `johnarleyburns`/`johnarleyburns@gmail.com`, base `main`,
      merged `merge_commit_sha` matches CI commit, and commit author email is
      `johnarleyburns@gmail.com`; then build client, deploy, smoke, rollback on
      failure), `main` ruleset requiring PRs/owner checks/squash/no bypass, and
      only `johnarleyburns` as collaborator.
- [x] Cloudflare routes simplified: Worker serves apex `saldima.com/*` and
      wildcard `*.saldima.com/*`; apex DNS record added so `https://saldima.com`
      works. Legacy per-book custom domains (`alice-dev.saldima.com`,
      `bob-dev.saldima.com`, `dev.saldima.com`) removed from config/Cloudflare;
      existing book data and KV mappings were preserved and still resolve via
      the wildcard route.
- [x] Production naming cleaned up for go-to-market: `APP_ORIGIN=https://saldima.com`,
      `TENANT_SUFFIX` removed (new signups get `<name>.saldima.com`), while
      existing `*-dev.saldima.com` book hosts/data stay intact.
- [x] Universal MCP gateway live at `https://mcp.saldima.com/mcp`; public docs
      at `https://saldima.com/mcp`, `/llms.txt`, and redesigned marketing site
      at `https://saldima.com` with real screenshots, `/guide`, `/compare/wave`,
      backup policy and Terms/Privacy links.
- [x] Isolated demo tenants live: public one-click demo at
      `https://demo.saldima.com` (`/app/demo`, `DEMO_HOST`) and marketplace
      reviewer demo at `https://reviewer-demo.saldima.com` with password-only
      gateway login (`REVIEWER_DEMO_HOST`). Both contain only synthetic sample
      data; real customer tenants still require TOTP. The temporary
      `DEMO_ADMIN_TOKEN` provisioning secret was deleted after creation.
- [x] Production SMTP confirmed: Zoho Mail SMTP is the production provider
      (`smtp.zoho.com:587`, existing `saldima-dev` vars + `SMTP_PASS` secret).
- [x] Live Stripe configured: live product/prices exist for **$5/month**
      (`price_1Uo47XRijVz07xdGJX9e42Ck`) and **$50/year**
      (`price_1Uo47XRijVz07xdGzsHB9tYA`); live webhook endpoint
      (`we_1Uo4WERijVz07xdGyq72Pcam`) targets
      `https://saldima.com/stripe/webhook` for
      `checkout.session.completed`, `customer.subscription.updated` and
      `customer.subscription.deleted`; live Customer Portal default
      configuration (`bpc_1Uo49ERijVz07xdGZyFXvvCj`) has Saldima branding,
      privacy/terms links, invoice history, payment-method update, customer
      update, cancel-at-period-end with reason feedback, and subscription
      pause disabled.
- [x] Live Stripe secrets set as **Cloudflare Worker secrets** on the existing
      `saldima-dev` Worker: `STRIPE_SECRET_KEY` (owner-provided restricted
      live key) and `STRIPE_WEBHOOK_SECRET`, plus live price IDs in
      `wrangler.jsonc`. The unused `STRIPE_PUBLISHABLE_KEY` env var can be
      updated to `pk_live_...` later if desired; no code reads it.
- [ ] Optional final live-money smoke test: complete one real live checkout
      with an owner-controlled card/email after deploy; verify the webhook
      provisions the book and links billing, then cancel via Stripe API.
- [ ] Tag and push `v0.1.0` if a tagged GitHub Release is wanted
      (`release.yml` builds client, deploys, smoke-tests, auto-rolls-back on
      failure, publishes the GitHub Release).
- [ ] Optional later owner cleanup: orphaned `saldima-staging` Worker/KV/R2
      and its `stage.saldima.com`/`alice-stage`/`bob-stage` custom domains,
      plus unused `dev`/`staging` GitHub Environment variables. Never touch
      `saldima-dev` or its current book data. Back up first if any data exists.

## 2. Legal pages (`/terms`, `/privacy`)

- [x] Operator details filled in: **John Arley Burns, a sole proprietor,
      5606 Hazen St, Houston, TX 77081, USA**; contact `contact@parso.guru`;
      Texas law; Harris County / Southern District of Texas, Houston Division
      venue; no refunds; 18+; 7-year retention.
- [x] Warranty disclaimer (Terms §11) and limitation of liability (Terms §12)
      filled with standard AS-IS/AS-AVAILABLE and 12-month-fees/US$50 cap
      wording, with non-excludable-liability carve-outs.
- [x] Consumer privacy rights (Privacy §6) now describe CCPA/CPRA and
      GDPR-style rights, how to exercise them, verification and response
      timing, and non-sale/non-sharing of personal information.
- [x] Cloudflare error-log retention stated: Cloudflare Workers Logs retention
      is up to seven days and not exported to another logging service.
- [x] Zoho Mail confirmed as the production SMTP/email provider in Privacy §4.
- [x] All visible `ownerInput` / `[...]` placeholders removed from both pages.
- [ ] **Have an attorney review the final `/terms` and `/privacy` wording.**
      The remaining wording is a careful draft based on the owner's facts and
      current code, not legal advice or an attorney opinion.

## 3. Documentation and go-to-market alignment

- [x] README, `docs/environments.md`, `docs/ops/LAUNCH-RUNBOOK.md`,
      `docs/plans/PRODUCTION-DEPLOY-AND-BACKUP.md`, `docs/plans/MCP-GTM.md`,
      `docs/plans/P0.md`, `docs/plans/STATUS.md`, `docs/spec/GO-TO-MARKET.md`,
      `docs/integrations/stripe-and-email.md`, `CLAUDE.md` and this tracker
      updated to the live production layout, universal MCP gateway, public and
      reviewer demo tenants, apex/`www` canonical hostname, backup policy,
      legal facts and current go-to-market positioning.
- [ ] `docs/spec/SPEC.md` and `docs/spec/DESIGN.md` are checked-in external
      Spec/Design tabs; both carry superseded banners, but a fresh export is
      still worth doing if the owner wants those tabs to replace the old
      7-day-deletion/refund-button text. Do not hand-edit generated exports.
- [x] Prominent backup policy on the website (`#backups` section, FAQ, trust
      badge, guide, `/mcp` docs, Terms/Privacy) and in README.
- [x] Website redesign documented: public marketing site at `https://saldima.com`
      with live demo CTA, real product screenshots, `/guide`, `/compare/wave`,
      `/mcp` docs, `/signup`, `/signin`, and footer legal/source links.

## 4. Marketplace submissions and manual verification

- [ ] Owner tests the live universal connector as a custom connector in real
      Claude and ChatGPT/Codex using the live URL and demo/reviewer flows.
- [x] Plugin package source prepared at `marketplace/openai/saldima/`
      (`plugin.json` with listing metadata + 5 positive/3 negative review
      cases + commerce/release notes, `mcp.json` for
      `https://mcp.saldima.com/mcp` with OAuth DCR, SVG icons), and built ZIP
      at `~/saldima-openai-plugin-1.0.0.zip`.
- [ ] OpenAI portal flow (the new UI only offers **Submit a plugin → Upload new
      or existing plugin**): complete individual/business verification, choose
      the verified Developer identity, upload the ZIP, open **MCPs → Connect**,
      copy the portal's domain-verification challenge token into
      `~/.saldima-openai-challenge`; agent sets `OPENAI_APPS_CHALLENGE_TOKEN`
      on production and verifies
      `https://mcp.saldima.com/.well-known/openai-apps-challenge` returns the
      exact token as plain text. Then complete OAuth connect/tool scan, add
      reviewer credentials in **Review details** (use
      `https://reviewer-demo.saldima.com` and `~/.saldima-reviewer-demo.txt`,
      TOTP blank), record/upload the 2–3 minute walkthrough URL, and submit.
      The **Create secret key** button in the dashboard is an API key control,
      not the domain challenge token.
- [ ] Submit Claude Connectors Directory listing at
      `https://claude.ai/directory/manage` using the universal URL; include
      reviewer demo access and the no-MFA flow.
- [ ] Publish Official MCP Registry `server.json` after DNS/GitHub namespace
      verification; then submit to secondary directories
      (Smithery/Glama/mcp.so/PulseMCP).
- [ ] Run the community launch/content campaign from `docs/plans/MCP-GTM.md`
      (Show HN, r/GnuCash, gnucash-user, r/selfhosted, Product Hunt, demo
      video, search pages), and start any paid ads only after a month of
      conversion data with a capped test.

## 5. Verification commands

```sh
curl -fsS https://saldima.com/health
curl -fsS https://www.saldima.com/health
curl -fsS https://mcp.saldima.com/.well-known/oauth-protected-resource
curl -fsS https://saldima.com/mcp | head
curl -fsS https://demo.saldima.com/health
curl -fsS https://reviewer-demo.saldima.com/health
```

Backups: see `docs/ops/LAUNCH-RUNBOOK.md#checking-backups` and
`#restoring-a-book-from-backup`.
