<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Launch tracker: what's left before saldima.com is real

A checklist, not a how-to — every item below is owner-only (requires
Cloudflare/Stripe/GitHub dashboard access or a legal/business judgment an
agent can't make) and nothing here has been done yet unless marked `[x]`.
For the exact commands and click-paths behind each infrastructure item, see
`docs/ops/LAUNCH-RUNBOOK.md`. Last reviewed 2026-12-15.

## 1. Infrastructure (Cloudflare / DNS / Stripe / GitHub)

- [ ] Create the production KV namespace and put its real id in
      `wrangler.jsonc` (currently the literal placeholder
      `REPLACE_WITH_PRODUCTION_KV_ID`).
- [ ] Create the production R2 bucket (`saldima-production-snapshots`);
      decide now whether to add `--jurisdiction eu` — fixed at creation,
      can't change later.
- [ ] Add `env.production`'s `routes` array (`saldima.com`,
      `www.saldima.com` as `custom_domain: true`) — `wrangler.jsonc` has no
      `routes` key for production at all today.
- [ ] Fix the apex DNS gap: `saldima.com` (no `www`) has zero DNS records
      today. `www.saldima.com` already resolves. Should self-resolve once
      the production Custom Domain route above deploys; verify in
      Cloudflare dashboard → DNS → Records, and add the record by hand if
      it doesn't appear automatically (see runbook §2).
- [ ] Switch Stripe to live mode: create the live `$5/mo` and `$50/yr`
      prices, copy the live secret/publishable keys, add the live webhook
      endpoint (`checkout.session.completed`,
      `customer.subscription.updated`, `customer.subscription.deleted`),
      and save the live-mode Customer Portal configuration (Manage billing
      fails with "No configuration provided" until this is saved once).
- [ ] Set the Stripe secret key and webhook secret as **Cloudflare Worker
      secrets** (`wrangler secret put ... --env production`) — these are
      NOT GitHub Actions secrets; `release.yml` never reads a `STRIPE_*`
      var.
- [ ] Set production `SMTP_*` vars/secret (same gap as Stripe — the
      production block in `wrangler.jsonc` has no email config at all
      yet; welcome/reset emails won't send without this).
- [ ] Create the GitHub `production` Environment: required reviewer
      `johnarleyburns`, environment secrets `CLOUDFLARE_API_TOKEN` /
      `CLOUDFLARE_ACCOUNT_ID`, environment variable `PRODUCTION_URL`, repo
      variable `DEPLOY_PRODUCTION=true`. `release.yml` is already real and
      fails closed without this — it's the deliberate reason no agent can
      deploy today.
- [ ] Tag and push `v0.1.0` to run the first real release once the above
      is done (`release.yml` deploys, smoke-tests, auto-rolls-back on
      failure, publishes the GitHub Release).
- [ ] **Decommission the orphaned dev/staging Cloudflare resources** (safe
      to defer, not blocking launch): Workers `saldima-dev`/
      `saldima-staging`; KV namespaces `354373cf643b456c8a58a8e69460bb2b`
      (dev) / `673d280b3ced423f90282134a619e6f5` (staging); R2 buckets
      `saldima-dev-snapshots`/`saldima-staging-snapshots` (**back up first
      if any real data was ever written**); DNS/custom-domain routes for
      `dev.saldima.com`, `alice-dev.saldima.com`, `bob-dev.saldima.com`,
      `stage.saldima.com`, `alice-stage.saldima.com`,
      `bob-stage.saldima.com`; the GitHub `dev`/`staging` Environments and
      `DEPLOY_STAGING`/`STAGING_URL` repo variables, if they still exist.

## 2. Legal pages (`/terms`, `/privacy`)

The draft banner is removed and most sections carry real, owner-supplied
facts (entity, contact, no-refunds, 18+, Texas venue, 7-year retention).
Five placeholders are a genuine business/legal decision, not something to
invent, and are still visibly marked `[...]` on the live pages:

- [ ] **Warranty disclaimer** (Terms §11) and **limitation of liability**
      (Terms §12) — needs an actual lawyer's wording, not a drafted
      default; this is the one category I was explicitly told to leave
      alone rather than write a plausible version of.
- [ ] **GDPR/CCPA rights** (Privacy §6) — depends on real legal analysis
      of where Saldima operates and where its customers actually are.
- [ ] **Cloudflare error-log retention period** (Privacy §1) — a plan-tier
      fact to confirm in the Cloudflare dashboard, not a legal question.
- [ ] **Confirm Zoho Mail is the real production SMTP provider** (Privacy
      §4) — the page states it as fact because it's true in dev
      (`wrangler.jsonc`'s dev `SMTP_HOST`), but production has no SMTP
      config at all yet (see §1 above) — confirm it's still Zoho once
      that's wired up, or correct the page if not.
- [ ] **An actual attorney review of the whole of `/terms` and
      `/privacy`.** Everything done so far was either a real fact I
      verified against the code, a business decision the owner gave me
      directly, or (for breach/suspension language) my own best drafting
      from research — explicitly **not** equivalent to legal review, and
      the pages should get one before they're the only legal terms a
      paying customer has agreed to.

## 3. Known doc/spec gaps (not blocking, but real)

- [ ] `docs/plans/STATUS.md` (cross-repo snapshot, dated 2026-11-28) is
      confirmed stale — predates the MCP connector, the two-pass security
      audit, billing/cancellation, and the legal pages. Needs a fresh
      pass, not a read as current.
- [ ] `docs/spec/SPEC.md` says deleted-account data is purged within
      **7 days** of cancellation. The real, now-published Privacy Policy
      says **7 years**, with no auto-deletion mechanism built at all. One
      of these is wrong; right now the live policy (7 years, access lost
      but data kept) matches the real billing-gate code, so `SPEC.md` is
      almost certainly the stale one — but that's a product decision to
      confirm, not something to silently resolve by editing the spec.
      `SPEC.md`/`DESIGN.md` are checked-in exports from an external tool
      per `CLAUDE.md` — re-export them, don't hand-edit.

## 4. Manual verification (can't be automated, needs the real owner + the real app)

- [ ] **Remote MCP connector**: fully built and merged (OAuth 2.1 server,
      all 23+ tools, book switching, audit logging, a real e2e suite, and
      ChatGPT-compatibility fixes already shipped — see the status note
      below). What's left is purely manual: add the connector URL in the
      real Claude app and the real ChatGPT app (Settings → Connectors in
      each) and confirm a real tool call round-trips against your real
      book from your phone. Nothing left to build; this just needs you to
      actually try it.

---

### Status note: the remote MCP connector plan is done

The plan to let Claude/ChatGPT mobile read and edit a real hosted book
(`/home/jburns/.claude/plans/memoized-churning-wirth.md`) is fully
implemented and merged, not pending:

| Phase                                                  | PR         | Status            |
| ------------------------------------------------------ | ---------- | ----------------- |
| OAuth 2.1 scaffolding + empty-tool `/mcp` endpoint     | #121       | merged 2026-12-03 |
| Read-only tools                                        | #122       | merged 2026-12-03 |
| Write tools                                            | #123       | merged 2026-12-03 |
| Give MCP clients their own book (list/create/switch)   | #131       | merged 2026-12-07 |
| Real end-to-end test suite for the connector           | #139       | merged 2026-12-06 |
| Audit-log every MCP write tool                         | #143       | merged 2026-12-06 |
| ChatGPT compatibility (`ping`, protocol version)       | #128, #129 | merged 2026-12-04 |
| Password change + revoke MCP connections from Settings | #181       | merged 2026-12-11 |
| Stop leaking raw internal errors from `tools/call`     | #187       | merged 2026-12-12 |
| Bind a freshly issued token to the browser's open book | #207       | merged 2026-12-14 |
| Step-by-step "Connect AI" guide (Claude + ChatGPT)     | #191       | merged 2026-12-14 |

All 5 of the plan's implementation-order steps are done, including register-
and-test against both Claude and ChatGPT. The only item the plan itself
called out as impossible to automate — the owner performing a real tool
call from the real mobile apps — is listed above in §4 and is the one true
remaining step.
