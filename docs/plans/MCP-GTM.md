<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# MCP go-to-market plan and marketplace architecture

Date: 2026-12-22

## Recommendation in one page

**Build one universal, hosted Saldima connector at a stable
`https://mcp.saldima.com/mcp` and get it listed in the Claude Connectors
Directory, the ChatGPT/Codex Plugins Directory, and the official MCP Registry.**
Per-tenant MCP URLs (`https://<book>.saldima.com/mcp`) are retired as a public
surface: there is one connector URL and one per-customer login on the root
gateway, which resolves the customer's isolated book after authentication.
(User-owned custom domains are not part of the MCP launch.)

Why:

- Both major directories are built around a **single stable remote HTTPS MCP
  URL** plus OAuth. Claude _does_ support a URL-pattern listing for per-tenant
  URLs, but only with the slower **Verified** label, without Anthropic-held
  OAuth credentials, and with a worse connect UX (users must type their own
  URL); OpenAI's customer-specific URL support ("plugin templates") is limited
  to trusted developers with an established relationship, not the normal
  public plugin submission. A universal URL is the fastest, cleanest directory
  listing and works for every Saldima customer regardless of their book
  address or (later) web custom domain.
- Customers still have isolated per-tenant data (each tenant has its own `Book`
  Durable Object and R2 prefix; multiple books are scoped by `book_id`), but
  the MCP surface is a single root-domain connector with a per-customer login. Internally the gateway only routes
  tenant-prefixed tokens to the resolved tenant; the tenant `Book` DO remains
  the sole verifier/revoker of credentials, TOTP and tokens.
- The biggest acquisition win is being findable inside ChatGPT and Claude
  where existing bookkeeping/accounting questions are already happening. The
  GnuCash community remains the best zero-cost wedge; the marketplace listing
  is a second, complementary discovery channel.
- The main work is not marketing copy: it is (1) the generic OAuth/MCP gateway,
  (2) tool annotations/descriptions that pass directory review, (3) a reviewer
  demo tenant that logs in without MFA, and (4) finishing production launch
  prerequisites (canonical domain, live Stripe, legal/docs).

## Current Saldima MCP capabilities and gaps (code audit)

What already exists in this repo:

- Universal remote MCP endpoint `https://mcp.saldima.com/mcp` (root-domain
  per-customer login; per-tenant public MCP/OAuth URLs retired), OAuth 2.1
  authorization code + PKCE + DCR, refresh tokens, consent page, token
  revocation in Settings → MCP connections, `/oauth/userinfo`, and audit
  logging of MCP writes. Each tenant has one `Book` Durable Object holding isolated data for that
  tenant's books (`book_id`-scoped) and remains the credential/token
  authority; the gateway only routes tenant-scoped tokens.
- 183 tools (`apps/web/src/mcp-tools.ts`):
  - read/query (76): `get_overview`, `get_account_activity`, `get_receipt`,
    `list_bank_links`, `list_pending_bank_transactions`,
    `list_accounts`, `find_account`,
    `search_transactions`, `get_transaction`, `get_account_balance`,
    `trial_balance`, `balance_sheet`, `income_statement`,
    `cash_flow_statement`, `account_summary`, `transaction_report`,
    `general_ledger`, `average_balance`, `sales_tax_summary`,
    `business_summary`, `customer_summary`, `register_report`,
    `budget_income_statement`, `budget_balance_sheet`,
    `capital_gains`, `chart_report`, `reconciliation_report`,
    `equity_statement`, `future_scheduled_transactions_summary`,
    `tax_schedule`, `list_lots`, `list_statements`, `get_statement`,
    `list_budgets`, `get_budget`, `budget_report`, `list_prices`,
    `list_scheduled_transactions`, `list_books`, `list_customers`,
    `get_customer`, `list_vendors`, `get_vendor`, `list_invoices`,
    `get_invoice`, `list_bills`, `get_bill`, `convert_money`, `aging_report`,
    `owner_report`, `portfolio_report`, `financial_calculator`,
    `loan_repayment_schedule`, `txf_export`, `list_saved_reports`,
    `multicolumn_report`, `list_securities`, `list_billing_terms`,
    `list_tax_tables`, `list_employees`, `list_jobs`, `get_book_options`,
    `advanced_portfolio`, `investment_lots`, `ifrs_cost_basis`,
    `price_scatter`, `balance_forecast`, `transaction_breakdown`,
    `due_reminders`, `budget_flow`, `budget_chart`, `general_journal`,
    `income_gst_statement`, `dashboard_report`, `custom_multicolumn_report`,
    `list_billable_entries`;
  - write/action (107): `sync_bank_links`, `commit_pending_bank_transactions`,
    `create_book`, `switch_book`, `create_account`,
    `update_account`, `delete_account`, `close_book`, `create_transaction`,
    `update_transaction`, `duplicate_transaction`, `delete_transaction`,
    `void_transaction`,
    `unvoid_transaction`, `reverse_transaction`, `reconcile_split`,
    `create_statement`, `update_statement`, `delete_statement`,
    `import_transaction`, `complete_statement_reconciliation`,
    `create_budget`, `update_budget`, `delete_budget`, `set_budget_amount`,
    `copy_budget`, `estimate_budget`, `set_budget_amounts`,
    `auto_clear_account`, `set_budget_note`, `set_default_budget`, `create_price`, `update_price`,
    `delete_price`, `create_scheduled_transaction`,
    `update_scheduled_transaction`, `delete_scheduled_transaction`,
    `enable_scheduled_transaction`, `disable_scheduled_transaction`,
    `check_due_scheduled_transactions`, `approve_scheduled_instance`,
    `skip_scheduled_instance`, `postpone_scheduled_instance`, `stock_split`,
    `post_trading_exchange`, `create_customer`, `update_customer`,
    `delete_customer`, `create_vendor`, `update_vendor`, `delete_vendor`,
    `create_invoice`, `update_invoice`, `add_invoice_line`,
    `update_invoice_line`, `delete_invoice_line`, `post_invoice`,
    `unpost_invoice`, `delete_invoice`, `create_bill`, `update_bill`,
    `add_bill_line`, `update_bill_line`, `delete_bill_line`, `post_bill`,
    `unpost_bill`, `delete_bill`, `pay_invoice`, `record_prepayment`,
    `apply_credit`, `refund_prepayment`, `pay_bill`,
    `create_billing_term`, `update_billing_term`, `delete_billing_term`,
    `create_tax_table`, `update_tax_table`, `delete_tax_table`,
    `create_employee`, `update_employee`, `delete_employee`, `create_job`,
    `update_job`, `delete_job`, `create_security`, `update_security`,
    `delete_security`, `save_report`, `delete_saved_report`, `create_lot`,
    `delete_lot`, `assign_split_lot`,
    `create_opening_balance`, `update_book_options`, `fetch_quotes`,
    `check_and_repair`, `renumber_subaccounts`,
    `cascade_account_properties`, `update_lot`, `import_accounts`,
    `import_prices`, `import_customers_vendors`,
    `record_interest_payment`, `scrub_account`,
    `stock_transaction_assistant`, `pull_billable_entries`,
    `import_bills_invoices`.
  - applicable write tools support `dry_run` previews, and draft invoice/bill
    header/line updates are draft-only while posted documents are immutable
    until an explicit unpost action returns them to drafts.
- Read/write tools are already separate tools (no catch-all API request tool),
  which matches directory review requirements.
- OAuth metadata currently exposes `issuer`, `authorization_endpoint`,
  `token_endpoint`, `registration_endpoint`, `S256` PKCE,
  `token_endpoint_auth_methods_supported: ["none"]`; protected resource
  metadata matches `${origin}/mcp`.
- MCP server info: `serverInfo: { name: "Saldima", version: "1.0.0" }`,
  capabilities `{ tools: {} }`; `initialize`, `ping`, `tools/list`,
  `tools/call` are implemented.

Gaps that blocked a directory listing and their closure (implemented in the
MCP universal gateway branch):

1. **[Closed] No generic tenant-independent URL.** Added the `McpGateway`
   Durable Object (additive migration `v2`) at `https://mcp.saldima.com/mcp`
   and root-domain per-customer login; `/.well-known/*` routes and `/oauth/*`
   route to the gateway on `mcp.saldima.com`. Per-tenant public MCP/OAuth
   URLs are blocked by the root Worker. Existing books stay in place and are
   resolved by email/book address (legacy `tenant:` scan + backfilled
   production `email:` indexes, including `test3-dev.saldima.com`).
2. **[Closed] No tool `title` or annotations.** `McpToolDefinition` now carries
   `title` and explicit `annotations` (`readOnlyHint`, `destructiveHint`,
   `openWorldHint`) for all 183 tools; `fetch_quotes` is the one external-network
   tool (`openWorldHint: true`), the rest are `openWorldHint: false`; tests
   assert every tool has them.
3. **[Closed] No reviewer-friendly login path.** Book DO internal gateway
   auth honors `REVIEWER_DEMO_HOST` for the isolated reviewer demo tenant so
   password-only login works there, and `DEMO_HOST` powers a public one-click
   demo on both web (`https://demo.saldima.com/app/demo`) and the gateway
   sign-in page; every real customer host still requires TOTP (tested). Both
   demo tenants were provisioned on production with synthetic sample data and
   the temporary `DEMO_ADMIN_TOKEN` was deleted afterward.
4. **[Closed] No OpenAI workspace-domain userinfo support.** Gateway serves
   `/oauth/userinfo`, proxies to tenant `/oauth/userinfo`, returns
   `sub`/`email`/`email_verified: true`/`name`, and advertises
   `mcp`/`openid`/`email`/`offline_access` scopes.
5. **[Closed in code/config; owner business steps remain] Production
   readiness/naming.** `MCP_HOST=mcp.saldima.com` and `MCP_PUBLIC_URL` are
   configured in `env.production`; existing book hostnames/data are preserved,
   `APP_ORIGIN=https://saldima.com`, `TENANT_SUFFIX` is removed for new
   signups, apex DNS/routes are fixed, and legacy per-book custom domains were
   removed from Cloudflare config without deleting book data. Legal pages have
   all visible placeholders filled for John Arley Burns (sole proprietor) and
   Zoho Mail is confirmed as production SMTP. Live Stripe setup is completed
   via the owner-provided restricted live key; owner still needs attorney
   review and marketplace submissions.
6. **[Closed] No public `/mcp` marketing/docs page.** Added public
   `https://saldima.com/mcp` landing/docs page, `/llms.txt`, sitemap/robots
   updates and OpenAI domain-challenge endpoint
   (`/.well-known/openai-apps-challenge`); `/app/help/connect-ai` and all nav
   popovers now show the universal `https://mcp.saldima.com/mcp` URL.

## Marketplace research (checked 2026-12-17)

### Claude Connectors Directory

Official docs:
[submission](https://claude.com/docs/connectors/building/submission),
[authentication](https://claude.com/docs/connectors/building/authentication),
[review criteria](https://claude.com/docs/connectors/building/review-criteria),
[directory vs custom](https://claude.com/docs/connectors/building/directory-vs-custom).

- Submit a remote MCP connector through `https://claude.ai/directory/manage`
  (paid Claude plan). A remote server must be HTTPS; Streamable HTTP is the
  supported transport. Local stdio/MCPB listings are deprecated; plugins bundle
  skills/commands around a remote server if needed.
- Authentication: OAuth 2.0/2.1 for user-account tools; Claude supports DCR
  (`oauth_dcr`), Client ID Metadata Document (`oauth_cimd`), Anthropic-held
  client credentials for a universal URL, or static headers/none for
  non-user-scoped tools. Claude requires S256 PKCE, a `401` with
  `WWW-Authenticate: Bearer resource_metadata=...`, exact `resource` in
  protected resource metadata, authorization server metadata with PKCE/S256,
  form-urlencoded token endpoint, and refresh-token handling.
- Callback URIs: hosted Claude apps use
  `https://claude.ai/api/mcp/auth_callback`; Claude Code uses loopback
  redirects on any port (`localhost` and `127.0.0.1` need port-agnostic
  matching). Discovery/registration/token endpoints have ~10s latency limits.
- Universal URL vs per-customer URL:
  - **Universal URL** (recommended): one URL every user connects to; can be
    Community listing straight after automated scan; can later use
    Anthropic-held OAuth client credentials to avoid DCR traffic.
  - **URL pattern** (e.g. `^https://[a-z0-9-]+\.saldima\.com/mcp$`): allowed
    for per-tenant URLs, but can only publish once **Verified**, takes longer,
    cannot use Anthropic-held client credentials, users must enter their own
    URL, and Claude doesn't transfer files for URL-pattern listings.
- Requirements: every tool needs a `title` and applicable `readOnlyHint` /
  `destructiveHint` annotation; tool names ≤64 chars; separate read/write
  tools; no prompt-injection instructions in descriptions (e.g. descriptions
  must not tell Claude how to behave or prefer products); public privacy
  policy, support contact, icon, documentation, and test-account access for
  Verified review. Community listings are auto-scanned; highly useful ones may
  be escalated to Verified review.
- Commerce: keep any plans/pricing on the website; do not make the connector a
  checkout/upsell surface. Anthropic's directory has separate account plan
  requirements for users connecting; the connector should work for existing
  paid accounts.

### OpenAI ChatGPT / Codex Plugins Directory

Official docs:
[remote MCP review](https://learn.chatgpt.com/plugins/deploy/app-review),
[submission flow](https://learn.chatgpt.com/plugins/deploy/submission),
[packaging](https://developers.openai.com/plugins/build/plugins),
[plugin guidelines](https://learn.chatgpt.com/apps-sdk/app-submission-guidelines).

- Public discovery is the universal Plugins/Apps directory shared by ChatGPT
  and Codex. Submit a plugin ZIP from `https://platform.openai.com/plugins`
  with a **verified individual or business identity** and `api.apps.write`
  permission. For a remote MCP server, the ZIP includes `plugin.json`/
  `.codex-plugin/plugin.json` and `mcp.json` with the stable public HTTPS URL
  and OAuth settings (`authorizationUrl`, `tokenUrl`, `registrationUrl` for
  DCR; or provided/CIMD client mode). Only one MCP server can be connected per
  plugin.
- Domain verification: serve the exact portal token as plain text at
  `https://<mcp-host-or-allowed-parent>/.well-known/openai-apps-challenge`
  (HTTP response body only, not JSON/list). The MCP host must be public,
  production HTTPS.
- Authentication limits: public remote MCP submissions don't support API keys,
  fixed bearer tokens, or nonempty custom headers; use OAuth. For workspace
  domain restrictions (Enterprise), expose UserInfo returning `email` and
  `email_verified: true` and advertise `openid`/`email` scopes.
- Review materials required: **5 positive test cases** (scenario, prompt,
  expected tools/result), **3 negative test cases** (prompt where it should
  refuse/not act), **video walkthrough**, **reviewer credentials** for a
  dedicated sample-data account that works immediately with **no MFA approval,
  email/SMS code, magic link, or private network access**. OpenAI rejects
  reviewers who cannot sign in.
- Tool annotations: every tool must expose explicit `readOnlyHint`,
  `destructiveHint`, and `openWorldHint` booleans and matching justifications
  in the submission metadata; tool names/descriptions must be accurate and
  side-effect-honest. OpenAI rescans hosted tools continuously and can hold
  updates/changed tools until checks pass.
- Commerce/policy: plugins may not sell digital subscriptions, initiate new
  subscriptions, promote upgrades, or link directly to checkout/transactional
  pages. Users may sign in to an existing paid Saldima account and use features
  in their plan; the plugin may explain that a feature needs a plan and link
  only to an informational page. Don't claim ChatGPT-specific pricing/fees.
- Per-customer server URLs: "plugin templates" with `urlTemplates` exist for
  customers with different MCP URLs, but explicitly only for trusted developers
  with an established relationship; not the normal public listing path and
  requires each customer/workspace admin to supply a URL. **Do not rely on
  this for launch.**
- Marketplace distribution: approval + publication puts the plugin in the
  directory; search by exact name always works, main-page placement is
  selective ("enhanced distribution") and not something to count on in the
  plan.

### Official MCP Registry and secondary directories

Official registry: `https://registry.modelcontextprotocol.io` (preview).
Publish a `server.json` manifest with `remotes: [{ type: "streamable-http",
url: "https://mcp.saldima.com/mcp" }]`; prove namespace ownership via DNS TXT
or GitHub (`com.saldima/...` or `io.github.johnarleyburns/...`). It is free,
no review, metadata-only, versions immutable; it feeds clients/aggregators
rather than being a consumer storefront. It does allow URL template variables
for multi-tenant servers, but consumer directories still need a concrete URL.
Secondary directories (Smithery, Glama, mcp.so, PulseMCP, awesome-mcp-servers)
can be submitted after the core listings; they are discovery/SEO supplements,
not launch gates.

### Competitive context

- Intuit QuickBooks has an official hosted connector in Claude and a ChatGPT
  plugin (US), read/write for invoices/estimates/customers with confirmation
  before destructive actions; QuickBooks also publishes an open-source local
  MCP server (~140 tools).
- Xero has a read-only hosted connector in Claude and a ChatGPT plugin via JAX,
  plus an open-source local MCP server.
- FreshBooks, BILL, NetSuite/Rillet etc. appear in ChatGPT accounting plugins.
- Saldima's credible differentiators: GnuCash-compatible `.gnucash` files with
  real exports, full double-entry accounting/invoicing for $5/month,
  write-with-preview/dry-run tools and full audit logging, and the optional
  zero-knowledge vault. Don't compete on enterprise breadth; compete on
  "your GnuCash books + AI, cheap and portable."

## Generic connector architecture (recommended build)

Goal: `https://mcp.saldima.com/mcp` is a universal MCP endpoint independent
of book hostname. It must preserve existing per-book tenant isolation and
migrate existing books to be reachable through the root-domain per-customer
login without moving or losing their data.

### 1. Front door + OAuth gateway (implemented design)

- Root Worker (`saldima-dev`, in place) routes host `mcp.saldima.com` to the
  `McpGateway` Durable Object (new SQLite DO class via additive migration
  `v2`; `v1` `Book` history untouched). Public routes:
  - `GET /.well-known/oauth-protected-resource` and
    `/.well-known/oauth-authorization-server`
  - `POST /oauth/register` (DCR with per-IP SQLite rate limit),
    `POST /oauth/token`, `GET/POST /oauth/authorize`,
    `POST /oauth/authorize/decision`
  - `GET/POST /oauth/userinfo` (proxied to tenant `/oauth/userinfo`)
  - `POST /mcp` (JSON-RPC tenant proxy)
  - `GET /.well-known/openai-apps-challenge` (exact `OPENAI_APPS_CHALLENGE_TOKEN`
    plain text when configured)
  - Public landing/docs remain on the apex `https://saldima.com/mcp`; tenant
    hosts return 404 for `/mcp`, `/oauth/*`, and `/.well-known/*`.
- Root-domain per-customer login:
  1. Assistant opens `https://mcp.saldima.com/oauth/authorize?...`; gateway
     renders a login form on the root domain (no per-tenant redirect).
  2. User enters email (and optional book address if multiple books), password
     and 6-digit code. Gateway resolves existing tenants via `email:<email>`
     (`hostsForEmail`), scans legacy `tenant:<id>` records if the index is
     missing (covers existing production books), lazily backfills the index,
     and resolves book address/name through `host:<host>`/tenant records.
  3. Gateway calls the chosen tenant's own `Book` DO internal
     `/internal/mcp-gateway/authenticate` over the in-process binding with the
     provision secret; the tenant verifies PBKDF2 password + TOTP
     lockout/replay entirely inside its own DO. Gateway holds no passwords or
     TOTP secrets. The reviewer demo host (`REVIEWER_DEMO_HOST`) skips only TOTP
     for that isolated demo tenant.
  4. On approval, gateway calls tenant `/internal/mcp-gateway/issue-token` to
     mint the tenant's own OAuth token row with a deterministic tenant client
     id (`saldima-mcp-gateway:<gateway client id>`), so Settings → MCP
     connections lists/revokes each assistant separately.
- Isolation and tokens:
  - Gateway stores no long-lived tokens. It stores only DCR clients, pending
    authorization rows, and short-lived (60s) OAuth code rows whose transient
    tenant token pair is encrypted with `MASTER_KEY` + `gateway:<tenantId>`.
  - Access/refresh tokens returned to MCP clients are tenant-prefixed wrappers
    (`smp1.<base64url tenantId>.<tenantToken>`). Gateway `/mcp` parses the
    tenant id, resolves `tenant:<id>` KV, and forwards only that tenant's
    opaque token to that tenant's `Book` DO `/mcp`; the target tenant DO hashes
    and verifies its own token, so prefix forgery fails (cross-tenant test).
  - Refresh parses the tenant prefix and calls that tenant DO `/oauth/token`
    with the deterministic tenant client id; tenant rotates tokens and returns
    `invalid_grant` after revocation. Revoking in Settings invalidates the next
    `/mcp` call (401) and refresh (400).
  - `mcp-gateway.ts` imports no `book.ts`, XML/domain packages, R2 or primary
    book store code (test-enforced) and stores no book data/passwords/TOTP
    secrets. Tenant `Book` DOs remain the sole credential/token authority.
- Support both **DCR** and optionally **CIMD**; register
  `https://claude.ai/api/mcp/auth_callback` and OpenAI's dynamic redirect via
  DCR. For a high-traffic universal listing, add an Anthropic-held OAuth client
  (confidential client, secret stored in portal) later if DCR volume grows.
  OAuth metadata must advertise `code_challenge_methods_supported: ["S256"]`,
  `scopes_supported` including `openid`/`email` (and `offline_access` so
  Claude receives refresh tokens), `token_endpoint_auth_methods_supported`
  including `none`, and exact resource matching. Keep endpoints well under
  10s latency (gateway Durable Object calls should be fast; avoid extra
  network loops on discovery/registration).
- `serverInfo.name` stays `Saldima`; concise MCP `instructions` are returned
  in `initialize` and modern `server/discover`, describing safe tool use
  (read-only tools are safe to call; write tools support dry-run where
  available; destructive or irreversible changes should be confirmed with the
  user first) without promotional/prompt-injection language.

### 2. Tool metadata for directory review

- Extend `McpToolDefinition` with optional `title` and
  `annotations: { readOnlyHint, destructiveHint, openWorldHint }`, and populate
  every one of the 183 tools:
  - Read-only tools (`list_*`, `find_account`, `search_transactions`,
    `get_*`, reports, `convert_money`): `readOnlyHint: true`,
    `destructiveHint: false`, `openWorldHint: false`; add human-readable
    `title`s.
  - Additive/create tools (`create_account`, `create_transaction`,
    `create_budget`, `set_budget_amount`, `create_price`,
    `create_scheduled_transaction`, `create_book`, `create_statement`,
    `import_transaction`): `readOnlyHint: false`, `openWorldHint: false`;
    choose `destructiveHint` carefully (OpenAI: false only for additive writes
    without irreversible effects; Claude: destructiveHint for modification
    tools; if a write can overwrite/change existing state or auto-post, mark
    destructive true and explain safeguards/preview/dry-run in the submission).
  - State-changing/irreversible-feeling actions (`check_due_scheduled_transactions`
    because it can auto-post, `approve_scheduled_instance`,
    `skip_scheduled_instance`, `complete_statement_reconciliation`,
    `reconcile_split`, `switch_book` if treated as state change): annotate
    accurately and audit with a test that every tool has title + all three
    booleans.
  - Audit descriptions for prompt-injection-review wording (e.g. phrases that
    tell the model how to behave or prefer a tool). Keep descriptions factual:
    what it does, inputs, limits, side effects.
- Add tests asserting every tool has `title`, `description`, annotations, and
  that read/write classification matches the actual dispatch side effects.

### 3. Reviewer/demo tenant

- Create a dedicated isolated reviewer/demo book (sample chart of accounts,
  transactions and reports; no real customer data), exposed as a normal book
  URL for reviewer sign-in. Provide login URL, credentials, and sample data
  only in the marketplace review portal / secure email.
- Because OpenAI's guidelines reject reviewer accounts requiring MFA approval
  or other inaccessible steps, add a narrowly scoped, environment-gated
  **reviewer demo login** for that one allowlisted demo tenant (TOTP
  requirement bypassed only for this env-configured demo tenant, no billing
  gate, strict rate limits, never enabled for real tenants; audit every use).
  Document this as a deliberate security tradeoff and test that real tenants
  still require TOTP. If the owner rejects any MFA bypass, the fallback is a
  pre-enrolled TOTP seed/QR shared with reviewers — but assume OpenAI review
  will reject that path and plan for the allowlisted demo tenant.
- Prepare 5 positive test cases and 3 negative cases, a 2–3 minute video
  walkthrough, and ensure every one runs against the demo tenant.

### 4. Public web surface and production prerequisites

- Public `https://saldima.com/mcp` (or `https://saldima.com/connect-ai`) landing
  page with: what it does, example prompts, Claude/ChatGPT connection steps,
  privacy/security (encrypted at rest, export anytime, dry-run previews where
  supported, audit logging, and client-side approval guidance), docs, FAQ, link
  to sign up on the website (not a checkout link inside the plugin), and
  `llms.txt`/robots/sitemap updates.
- Finish launch prerequisites that directory review will exercise: canonical
  `saldima.com`/`www` and `mcp.saldima.com` DNS/TLS; clean production
  Stripe/SMTP config and legal pages (attorney review remains owner/legal
  work); remove `-dev` suffix/`APP_ORIGIN` from customer-facing new signups
  while preserving existing tenant host aliases; privacy policy explicitly
  describes AI connector data flows and reviewer demo data.
- Public docs page should include exact `https://mcp.saldima.com/mcp` URL,
  compatible clients (Claude web/Desktop/mobile/Code, ChatGPT/Codex), and
  troubleshooting equivalents to the in-app guide.
- OpenAI plugin package: prepare a minimal portable plugin (`plugin.json` +
  `mcp.json`, optional onboarding skill for "connect your Saldima book"; no
  lifecycle hooks, no bundled app references for public submission) and
  submit; add skills (e.g., month-end close checklist) only after the base
  connector is approved if review friction is high.

## Four GTM plans (pick one primary, run the others as channels)

### Plan A — Recommended: "MCP marketplace launch + GnuCash community wedge"

**Audience:** existing ChatGPT/Claude business users who want AI over their
books (including GnuCash users), plus GnuCash's community as the credibility
and early-adopter wedge.

1. **Pre-launch (now → readiness):** build generic gateway + tool annotations
   - reviewer demo tenant + public `/mcp` landing/docs; complete production
     launch checklist; publish the official MCP Registry `server.json` once
     universal URL is live.
2. **Submit in parallel:** Claude Connectors Directory submission (universal
   URL, DCR/CIMD, Community listing; prepare Verified test access), OpenAI
   Plugins Directory submission (verified identity, domain challenge, ZIP,
   test cases/video/reviewer credentials, 5–8 week review buffer), MCP
   Registry publish; then secondary directories.
3. **Launch content:** Show HN / r/GnuCash / gnucash-user / r/selfhosted post
   with the honest hook: "Your GnuCash books, now answerable in ChatGPT and
   Claude — export your .gnucash file any time; $5/month hosted, AGPL
   self-host free." Add a public demo video using the public demo book (synthetic
   sample data only).
   Publish search pages: "GnuCash MCP", "Ask Claude about your GnuCash
   books", "ChatGPT accounting connector for GnuCash", "GnuCash vs
   QuickBooks AI connector"; comparison page against QuickBooks/Xero hosted
   connectors (cite their real limits honestly).
4. **Activation funnel:** directory listing → public `/mcp` docs page →
   existing-customer OAuth connect or website signup → connect → sample
   prompts. Keep ChatGPT/Claude listing copy informational and compliant (no
   subscription sales/checkout). Keep the same $5/$50 pricing across channels
   (OpenAI prohibits ChatGPT-specific surcharges); all payments are final with
   no refunds, and the live demo lets people try before buying.
5. **Metrics without app analytics:** use OpenAI plugin analytics and Claude
   portal usage/health stats, Stripe subscription counts, and a lightweight
   signup question "How did you hear about Saldima?"; respect the no-analytics
   product rule.

**Why primary:** zero ad spend, high-intent discovery, aligns with the
product's existing MCP capability, and produces a referenceable customer story
for the vertical plan.

### Plan B — GnuCash community-led (run as launch channel alongside A)

- Directly lead with the free AGPL self-host/free local product and the
  compatibility promise; MCP is the "wow" demo.
- Own GnuCash search terms and the "GnuCash online / on iPhone / with AI"
  content cluster; publish a local `saldima-mcp` guide for developers who
  keep `.gnucash` files locally and want to try MCP without a cloud account
  (the separate `saldima-mcp` repo is already a local file-based MCP server —
  use it as an open-source/free wedge and registry/directory listing for
  local users, with hosted Saldima as the always-connected/backup/convenience
  upgrade).
- Recruit 10–20 beta testers from r/GnuCash/gnucash-user with 6 months free
  for feedback and testimonials; answer every question personally.

### Plan C — Vertical/agency wedge (30–90 days after Plan A)

- Target insurance agencies (existing Saldima insurance-agency starter chart
  of accounts; no dedicated trust-balance or commission report yet) and small
  bookkeeping firms managing several books.
- Offer a guided onboarding + agency template + case study; later evaluate a
  private/enterprise MCP path (Claude Enterprise Managed Auth or a dedicated
  URL/client) and custom web domains if customers demand them. Do not build
  custom domains/white-label before evidence; keep canonical MCP URL under
  Saldima's domain even for agency customers.
- Messaging: purpose-built starter books + AI-readable books at a fraction
  of QuickBooks/Xero pricing; no listing claims about compliance certifications
  unless true.

### Plan D — Custom-domain / enterprise connector (defer; not launch)

- If a customer insists their MCP URL be on their own domain, support it as a
  paid/enterprise deployment rather than the default: CNAME/custom hostname to
  Saldima's edge (Cloudflare for SaaS custom hostnames + certificate
  management + KV host mapping), per-host OAuth discovery, wildcard cookie and
  redirect-URI review, and domain verification by that customer. Marketplace
  listings cannot verify arbitrary customer domains, and Claude/OpenAI
  per-customer URL paths are Verified/template-only; keep the standard Saldima
  universal URL as the product default in all cases.
- This plan is intentionally deferred; revisit only if two or more paying
  prospects make a custom domain a purchase requirement.

## Submission checklists (owner-only / owner-authorized actions)

### Claude Connectors Directory

- [ ] Register/confirm paid Claude plan can submit at
      `https://claude.ai/directory/manage`.
- [ ] Harden/test OAuth: `401` + `WWW-Authenticate resource_metadata` on
      unauthenticated `/mcp`; protected resource metadata `resource` equals
      exact URL; authorization server metadata with S256 and registration;
      callback `https://claude.ai/api/mcp/auth_callback`; loopback ports for
      Claude Code.
- [x] Add `title` + `readOnlyHint`/`destructiveHint` annotations to every tool
      and test them (done for all 183 tools).
- [ ] Public docs/privacy/support URLs, icon, listing copy (no pricing
      promotion), use cases, company/contact, seven compliance attestations.
- [x] Isolated public demo (`https://demo.saldima.com`) and reviewer demo
      (`https://reviewer-demo.saldima.com`) tenants created with synthetic
      sample data; one-click web/MCP demo login and reviewer password-only
      login implemented and tested against production.
- [ ] Test every tool as a custom connector in Claude; owner prepares Verified
      test account (isolated demo tenant) using the implemented demo-login
      support.
- [ ] Submit; monitor portal/health; optionally add Anthropic-held OAuth
      client for universal URL.

### OpenAI ChatGPT/Codex Plugins Directory

- [ ] Complete individual/business verification in OpenAI Platform Dashboard;
      confirm `api.apps.write` permission.
- [x] Prepare plugin package source at `marketplace/openai/saldima/` and built
      ZIP `~/saldima-openai-plugin-1.0.0.zip`: portable `plugin.json` with
      listing metadata, default prompts, 5 positive + 3 negative review cases,
      commerce/release notes; `mcp.json` with HTTPS universal URL + OAuth DCR;
      square SVG icons. The submission UI uses **Submit a plugin → Upload new
      or existing plugin**; domain challenge token is shown after upload in
      **MCPs → Connect**.
- [x] Gateway serves exact domain challenge token at
      `https://mcp.saldima.com/.well-known/openai-apps-challenge` when
      `OPENAI_APPS_CHALLENGE_TOKEN` is configured; owner enters portal token and
      verifies domain in portal.
- [x] Test custom MCP in ChatGPT/Codex; scan tools; add explicit annotations
      and justifications; fix any description/schema findings.
- [x] Code support for isolated reviewer demo host password-only login
      (`REVIEWER_DEMO_HOST`, tested; real tenants still require TOTP).
- [x] Owner creates reviewer demo tenant with sample data, sets
      `REVIEWER_DEMO_HOST`, and provides login URL/credentials; production
      `reviewer-demo.saldima.com` is live and tested (password-only MCP login).
- [x] Write 5 positive + 3 negative test cases and release notes (in
      `marketplace/openai/saldima/plugin.json`). [ ] Record video and set
      country availability in the portal Review details.
- [x] Add UserInfo endpoint with `email`/`email_verified` + `openid`/`email`
      scopes for workspace restrictions (recommended for Enterprise).
- [ ] Submit; expect continuous tool scans and maintain published schema
      compatibility.

### Official MCP Registry / secondary

- [ ] Verify `saldima.com` DNS namespace (or GitHub namespace) for
      `mcp-publisher`.
- [ ] Create `server.json`: name, title, ≤100-char description, version,
      `remotes: [{ type: "streamable-http", url: "https://mcp.saldima.com/mcp" }]`,
      optional `server.websiteURL`/icons.
- [ ] Run `mcp-publisher validate`, login, publish; verify with registry query.
- [ ] After core listings: submit to Smithery/Glama/mcp.so/PulseMCP/etc. and
      submit open-source/local `saldima-mcp` entry separately if eligible.

## Sequencing and rough effort

1. **Now → 2 weeks:** product/infra prep — generic gateway (existing Worker,
   additive DO migration), tool annotations + tests, public `/mcp` landing and
   docs, reviewer demo tenant, production naming/Stripe/legal readiness,
   domain/TLS verification endpoint.
2. **Week 2–3:** submit Claude connector (Community scan), OpenAI plugin
   (allow review queue time; 5–8 weeks is plausible and not guaranteed), MCP
   Registry publish; publish `llms.txt` and public docs.
3. **Weeks 3–8:** iterate on review feedback, run community launch on approval
   or with custom-connector URL in the meantime (users can add
   `https://mcp.saldima.com/mcp` as a custom connector even before directory
   approval — this is a good pre-launch audience test!). Do not use custom
   per-tenant URLs as the main CTA; universal URL works today once gateway is
   live.
4. **Month 3+:** vertical agency case study; optional Claude plugin/skills
   pairing (`month-end close`, `reconcile statement`, `categorize
   transactions`) and OpenAI onboarding skill; evaluate custom domains only if
   demand proves it.

## Implementation audit log (2026-12-17)

- Universal gateway implemented in `apps/web/src/mcp-gateway.ts` +
  `mcp-gateway-shared.ts` + `data-access/mcp-gateway.ts`; wired in `index.ts`
  (`McpGateway` export) and `wrangler.jsonc`/`wrangler.test.jsonc` (bindings +
  additive `v2` migration; production `MCP_HOST=mcp.saldima.com`,
  `MCP_PUBLIC_URL=https://mcp.saldima.com/mcp`).
- Root Worker routes `mcp.saldima.com` gateway paths and blocks tenant-host
  `/mcp`, `/oauth/*`, `/.well-known/*`; public apex `/mcp` serves landing/docs.
- Tenant Book DO adds internal gateway authenticate/issue-token, `/oauth/userinfo`,
  and `REVIEWER_DEMO_HOST` allowlisted password-only login; no changes to book
  tables/data.
- Existing production KV email indexes backfilled for 7 tenants / 3 distinct
  customer emails; gateway fallback scans `tenant:<id>` records; test3-dev
  existing book covered by workerd test and manual KV migration.
- Tool annotations/titles added for all MCP tools at the time (37, now 183);
  descriptions adjusted to remove model-instruction wording.
- Tests added: `apps/web/src/mcp-gateway.test.ts`,
  `packages/testkit/src/runtime/mcp-gateway.runtime.test.ts`, MCP tool
  annotation assertions; existing guide/SEO/runtime expectations updated.
- Follow-up (2026-12-17): public one-click demo at
  `https://demo.saldima.com` (`DEMO_HOST`, `/app/demo` + gateway "Try the demo
  book") and reviewer demo at `https://reviewer-demo.saldima.com`
  (`REVIEWER_DEMO_HOST`) provisioned with synthetic sample data; one-click
  web/MCP flows and real-tenant TOTP enforcement covered by unit + workerd
  tests. Production Cloudflare routes reduced to apex `saldima.com/*` +
  wildcard `*.saldima.com/*` with apex DNS fixed; `APP_ORIGIN` switched to
  `https://saldima.com` and `TENANT_SUFFIX` removed without deleting any
  existing book data or KV mappings. Legal pages have no visible placeholders
  left (John Arley Burns, sole proprietor, Zoho Mail production SMTP, 7-day
  Cloudflare log retention, standard warranty/liability and
  consumer-privacy-rights wording). Website marketing redesign, backup
  policy and `/guide`/`/mcp` docs updated to match.
- Follow-up (2026-12-19): MCP parity/documentation pass added 36 tools (73
  total at the time) for business-object read/write (customers/vendors, draft/post
  invoices and bills), account/budget/price/statement update/delete, six core
  report parity (`cash_flow_statement`, `account_summary`,
  `transaction_report`, `tax_schedule`), and web transaction reversal; updated
  stale MCP/demo/approval claims and documented remaining desktop-GnuCash
  modules as known limitations in README.
- Second parity pass (2026-12-19): added 4 tools (77 total then) for
  `budget_report`, `reconciliation_report`,
  `future_scheduled_transactions_summary` and `close_book`; added budget
  recurrence editing (web + MCP), all 14 standard GnuCash account types plus four legacy aliases, web
  currency conversion, printable invoice/bill pages, Transaction Report
  closing/voided include options, and an explicit parity/limitations matrix in
  `docs/plans/gnucash-parity.md`.
- Third parity audit/pass (2026-12-20): expanded to 111 tools with business
  payments via GnuCash lots, billing terms/tax tables/employees/jobs CRUD,
  invoice+bill payments, aging and portfolio reports, saved/multicolumn
  reports, securities CRUD, financial/loan calculators, budget notes/default
  budget, scheduled transaction postpone, TXF export and report-currency
  conversion; shipped SQLite export/import round-trip, Scheme custom-report
  feasibility/impact research, and aligned README/docs/marketplace metadata.
  OpenAI plugin metadata and ZIP updated for 111 tools.
- Fourth parity audit/pass (2026-12-21): expanded to 120 tools with
  `get_transaction`, `update_transaction`, `delete_transaction`,
  `equity_statement`, `owner_report`, `update_invoice`,
  `update_invoice_line`, `update_bill` and `update_bill_line`; added web/MCP
  transaction detail editing/deletion (preserving guid and split metadata,
  confirmed deletion with backup guidance), Equity Statement and Customer/
  Vendor/Employee/Job Owner Report pages/MCP tools, editable draft invoice/bill headers and
  lines, malformed-rational `BookFormatError` handling and clear SQLite
  export validation for entries missing their required date; aligned README,
  parity matrix, status, architecture/spec/environment docs, guide/help copy
  and marketplace metadata (rebuild the upload ZIP from the updated
  `plugin.json`/`mcp.json`/`assets/`).
- Fifth parity audit/pass (2026-12-21): expanded to 137 tools with
  `duplicate_transaction`, `list_lots`, `general_ledger`, `average_balance`, `sales_tax_summary`,
  `business_summary`, `budget_income_statement`, `budget_balance_sheet`,
  `capital_gains`, `stock_split`, `post_trading_exchange`, `chart_report`,
  `record_prepayment`, `apply_credit`, `refund_prepayment`, `unpost_invoice`
  and `unpost_bill`; added frozen (`f`) reconcile state, web recorded
  statements, full customer/vendor fields with account notes/color and
  transaction notes plus split memo/action, duplicate transaction, job
  invoices/vendor job bills/employee expense vouchers/credit notes,
  overpayments/prepayments/credit application/refunds, web lots and
  stock-split/exchange tools, expanded built-in chart types and
  customer/vendor/employee/job owner reports, and aligned README, parity
  matrix, status, architecture/spec/environment docs, guide/help copy and
  marketplace metadata (rebuild the upload ZIP from the updated
  `plugin.json`/`mcp.json`/`assets/`).
- Sixth release parity audit/pass (2026-12-21): expanded to 147 tools with
  `create_opening_balance`, `get_book_options`, `update_book_options`,
  `fetch_quotes`, `advanced_portfolio`, `investment_lots`, `ifrs_cost_basis`,
  `price_scatter`, `balance_forecast` and `transaction_breakdown`; added full
  GnuCash Income Tax Info fields, equity-type/Opening Balance helper, Book
  Options company details and built-in invoice/bill print layouts (Classic,
  Compact, Formal, Tax Invoice), online quote fetching via a fixed Yahoo
  Finance endpoint, Advanced Portfolio/Investment Lots/IFRS/Price Scatter /
  Balance Forecast / Transaction Breakdown reports on web and MCP, and
  aligned all docs, guide/help copy and marketplace metadata. Only Scheme
  custom reports and non-SimpleFIN online banking remain out of scope.
- Seventh release parity audit/pass (2026-12-22): kept the 147-tool surface
  and closed the remaining transaction-entry/find/export gaps: New/Edit
  transaction forms now carry check/reference numbers, transaction currency,
  GnuCash Associate File/Location (`assoc_uri`) linked file/URL and
  recent-description autocomplete; split account names jump to their register;
  General Journal and MCP `search_transactions` filter by split amount range
  and reconcile state in addition to text/account/date; MCP
  `create_transaction`/`update_transaction`/`import_transaction` accept
  `doc_link` and search/get return it; GnuCash Export Account Tree to CSV is
  available at `/app/export/accounts.csv`. README, parity matrix, spec parity
  rows, P2 SQLite status, STATUS, guide/help copy, marketplace release notes
  and tests updated.
- Eighth release parity audit/pass (2026-12-22): kept all prior 147 tools
  and added 11 more (158 total): `check_and_repair`, `renumber_subaccounts`,
  `cascade_account_properties`, `update_lot`, `import_accounts`,
  `import_prices`, `import_customers_vendors`, `due_reminders`,
  `budget_flow`, `budget_chart` and `record_interest_payment`; added web
  pages/forms/routes for GnuCash's Check & Repair, Renumber Subaccounts,
  Cascade Account Values, CSV account/price/customer-vendor imports,
  Invoices/Bills Due Reminders, Lots editor, Reconcile interest payment,
  Budget Flow/Budget Chart, Income/Expenses vs. Day of Week charts, and
  Find-style filters on the business lists. README, parity matrix, spec,
  status, guide/help and marketplace metadata updated.
- Ninth release parity audit/pass (2026-12-22): added `create_lot`,
  `delete_lot`, `assign_split_lot` (174 total), GnuCash 5 higher/lower balance
  limit warnings with include-subaccounts and Auto interest transfer on web/MCP,
  fixed `chart_report` and `owner_report` dispatch for all advertised kinds,
  completed `save_report` for all report types at the time with the 2000-character
  params cap, preserved exact rational price/convert precision over MCP,
  guarded web account deletion, fixed second/subsequent reconciliation windows
  and frozen splits, tagged web statement imports for statement completion,
  fixed Budget Balance Sheet actual/print links, added editable invoice/bill
  document currency, full employee address lines 3-4/fax, active flags on
  customer/vendor creation, job in-use guards, transaction detail metadata,
  as-of aging, receipt/document-link filtering, check printing on checking/
  savings accounts, multi-split QIF/CSV export, budget notes on list_budgets,
  inclusive budget period labels, parent-account budget charts, web business
  active/owner filters, and full documentation/marketplace alignment.
- Tenth release parity audit/pass (2026-12-22): kept the 174-tool MCP surface
  unchanged and closed remaining web import/accounting gaps: added MT940
  statement parsing and upload support alongside QIF/CSV/OFX/QFX, added the
  Import Map Editor (`/app/import/maps`) to list, rename/edit, reload and
  delete saved statement maps, fixed CSV multi-split Category round-trip
  parsing, rejected investment QIF and investment OFX/QFX statements with a
  clear message instead of misreading them, and made the account Auto interest
  transfer flag show the Reconcile Interest Payment form on non-bank accounts.
  Fixed statement completion to reconcile only the statement account's splits
  with a real GnuCash reconcile timestamp, document-currency payments through
  MCP and credit notes/prepayments/refunds, job/employee owner edits on
  MCP `update_invoice`/`update_bill`, atomic budget-grid validation (no
  partial in-memory mutation), CSV Memo round-trip parsing, account deletion
  referential guards (statements, lots, schedules, documents, budgets, tax
  tables, employees, bank links), stock/mutual-fund account SCU from the
  commodity fraction, interest-payment account-type validation, locked
  statement-account editing with reconciled-at clearing, and Report currency
  controls/links on the web Transaction Report, Multicolumn and Portfolio
  reports. The Import Map Editor now updates same-name maps in place, prevents
  duplicate names, adds/removes category mappings and confirms deletes, and
  remaining tool validation bounds were hardened. Documentation now
  distinguishes the 14 standard GnuCash account types from the four legacy
  aliases, records the remaining partial/not-built desktop workflows (Stock
  Transaction Assistant, billable/chargeback entries, bill/invoice CSV import,
  missing Book Options fields, reconcile Include Sub-accounts, narrow Security
  Editor fields, missing report-menu variants and investment statement
  import), and corrects the spec's Balance Sheet/Income Statement CSV/Excel
  overclaim.
- Eleventh release parity audit/pass (2026-12-22): kept the 174-tool MCP surface
  (`auto_clear_account`, `copy_budget`, `estimate_budget`, `set_budget_amounts`
  added) and closed the last desktop GnuCash menu workflows found by a fresh
  walk of the installed GnuCash 5.14 menus/manual: Actions -> Auto clear (unique
  exact subset-sum of uncleared splits to an ending balance, with ambiguity,
  unreachable-balance and bounded-search refusals); Budget window Copy Budget,
  Estimate Budget Values (per-period or averaged history, closing entries
  excluded, half-up rounding) and All Periods (set/add/multiply/unset);
  Edit -> Find Account search on web; Open Subaccount / include-subaccounts in
  Journal and `search_transactions`; and File -> Export -> Export Accounts to a
  new accounts-only `.gnucash` XML file. Matrix, README, status, spec tabs,
  guide/help copy and marketplace plugin metadata updated.
- Twelfth release parity audit/pass (2026-12-22): completed the standard
  report/print surface against GnuCash 5.14: added the real Customer Summary
  profit-by-customer report (`customer_summary`, web
  `/app/reports/customer-summary`; `No Customer` row, job/chargeback owner
  attribution, income/expense account filters, inactive/zero/sort/expense
  options; the existing per-owner document summary remains as
  `business_summary`), the Register/Account Report (`register_report`, web
  `/app/reports/register` with opening/running/ending balance, transfer
  account, memo, check number and reconcile state), and the Receipt invoice
  print layout. Added `customer-summary` and `register` to saved report
  configurations and updated tests/docs/marketplace metadata to 176 tools.
- Thirteenth release parity audit/pass (2026-12-22): kept the 176-tool MCP
  surface unchanged and closed the remaining business-document field and
  saved-report gaps found against desktop GnuCash 5.14 forms: added
  Invoice/Bill Document Link (`assoc_uri` slot), editable Active flag and
  invoice default chargeback project/amount; added invoice/bill line Action
  and Notes, bill line Payment type (CASH/CARD), and Job Rate (`job-rate`
  KVP); added the Business Linked Documents view
  (`/app/tools/business-linked-documents`) mirroring desktop Business Linked
  Documents; and made saved report configurations accept every report page
  (now 34 report types, adding Dashboard, General Journal, Income and GST
  Statement and Custom Multicolumn). Updated web forms/routes, MCP tool
  inputs/outputs, tests (unit/workerd), README, parity matrix, status, help
  copy and marketplace metadata.
- Fourteenth release parity audit/pass (2026-12-22): kept the 176-tool MCP
  surface unchanged and closed the last in-scope web/MCP accounting gaps:
  GnuCash Income Tax Identity (`tax_US/name`, `tax_US/type`) in Book Options,
  Settings and `get_book_options`/`update_book_options`/`tax_schedule`;
  GnuCash's Cash Flow Barchart (`cash-flow-barchart`) with Money In / Money
  Out / Net Flow across bank/cash/asset/stock/mutual accounts on web and
  `chart_report`; manual CSV column mapping plus forced date order
  (`mdy`/`dmy`/`ymd`) in statement upload; investment QIF and OFX/QFX import
  (commission-aware buy/sell, dividends, interest, capital gains, return of
  capital, reinvestments, share transfers, stock splits and cash/fee rows)
  into mapped STOCK/MUTUAL accounts via `/app/import/investments/:id`; and
  MCP `complete_statement_reconciliation` `include_subaccounts` parity with
  the web Reconcile window. Unit, workerd runtime, docs and marketplace
  metadata updated; custom Scheme/Guile reports and online banking beyond
  SimpleFIN remain the deliberate non-goals.
- Remaining owner-only marketplace actions (not code gaps): complete live
  Stripe/attorney review, configure `OPENAI_APPS_CHALLENGE_TOKEN` from OpenAI
  portal, submit to Claude/OpenAI/MCP Registry directories.

## Risks and open questions

- **Reviewer demo login vs TOTP security (resolved):** OpenAI's no-MFA
  reviewer rule conflicted with "TOTP on every book"; the owner approved
  isolated, env-gated demo tenants (`DEMO_HOST` one-click demo and
  `REVIEWER_DEMO_HOST` password-only reviewer demo). Real customer hosts still
  enforce TOTP; never point either variable at a customer host.
- **Generic gateway security:** per-tenant token isolation, revocation
  propagation, refresh-token rotation, audit logging, DCR abuse/rate limits,
  and API latency must be tested in workerd before listing; no cross-tenant
  data path may exist.
- **Marketplace commerce restrictions:** OpenAI plugins cannot sell
  subscriptions/promote upgrades/link checkout. Keep pricing/signup on the
  website; the plugin is for existing paid accounts and informational links
  only. Claude has its own directory terms/policies to verify before launch.
- **Production naming/keys:** canonical production web origin is now
  `https://saldima.com` (`www` also resolves) and new signups use
  `<name>.saldima.com`; existing tenant host aliases/books remain untouched.
  Live Stripe product/prices, webhook endpoint, Customer Portal config and live
  Worker secrets are configured; one real-card checkout smoke test and the
  (unused) `pk_live_` publishable-key var update remain optional.
- **Review timelines and enhanced placement:** neither directory guarantees
  top placement or review time; build community/content channels so launch
  does not depend on approval timing.
- **MCP spec evolution:** keep Streamable HTTP and current OAuth discovery
  metadata; avoid legacy SSE-only paths; monitor directory tool-scan changes.
- **Tool count/quality:** 183 tools covers the shipped web book operations;
  every tool must keep narrow descriptions and accurate side-effect
  annotations. Consider grouping or hiding rarely used write tools only if
  review feedback shows confusion, and keep the README limitations list
  aligned with MCP coverage.
- **Custom domains:** not worth blocking launch; future Cloudflare for SaaS
  custom-hostname work is a separate paid feature and never changes the
  canonical `mcp.saldima.com` URL.
- **Attribution/privacy:** no third-party analytics in the app; rely on
  directory analytics, Stripe subscription counts, and a voluntary signup
  source question; keep privacy policy accurate about AI connector data
  processing and demo-account data.
