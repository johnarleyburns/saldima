# Stripe test mode and email

<!-- SPDX-License-Identifier: AGPL-3.0-only -->

Current status (2026-12-18): **Zoho Mail SMTP is confirmed as the production
email provider** on the existing `saldima-dev` Worker (`smtp.zoho.com:587`,
`SMTP_USER=arley@arleyxu.com`, `FROM_EMAIL=arley@arleyxu.com`, `SMTP_PASS`
Worker secret), and the Privacy Policy states that as fact. Production billing
is configured for **live Stripe**: live $5/mo + $50/yr prices, live webhook
endpoint at `https://saldima.com/stripe/webhook` (checkout completed,
subscription updated/deleted), live Customer Portal default config, and
`STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET` set as Worker secrets from an
owner-provided restricted live key. The unused `STRIPE_PUBLISHABLE_KEY` var may
be updated to `pk_live_...` later; no code reads it. One real-card live
checkout smoke test remains optional. See `docs/ops/launch.md` §1.

The original checklist below still applies for local Stripe testing and for
any future live-mode rotations.

## Stripe: step by step

### Are you in a Sandbox?

Stripe has two ways to get test data:

- **Test mode** on a normal account: the **Test mode** toggle at the top right of
  the Dashboard. Test and live data are separate.
- **Sandboxes** (the newer left-nav item): an isolated test account. If you are
  inside a sandbox, you are already in test mode; no extra toggle is needed.

Both issue keys beginning `sk_test_` / `pk_test_`. Never use `sk_live_`.

### 1. Create the product and prices (in test mode/sandbox)

Product catalog → **Add product**:

- Name: `Saldima`
- Two recurring prices: `$5.00 / month` and `$50.00 / year`

Copy each price ID (`price_...`). Test-mode prices only work with test keys.

### 2. Copy API keys

Developers → **API keys** (test mode):

- Secret key: `sk_test_...`
- Publishable key: `pk_test_...`

### 3. Redirect URLs — they are code parameters, not Dashboard settings

**There is no success/cancel URL field in Stripe account settings.** For a
Checkout Session created by our API, Stripe takes `success_url` and `cancel_url`
as parameters on `checkout.sessions.create`. The Dashboard will not show them.

If you are looking at:

- **Business information → Redirect link**: that is onboarding/OAuth metadata,
  not Checkout. Ignore it.
- **Payment Links → After payment → Confirmation page**: Payment Links do have a
  redirect field. We are not using Payment Links; we create Checkout Sessions
  from the Worker.
- **Settings → Billing → Customer portal → Return URL**: that is the Billing
  Portal, used later for managing an existing subscription, not signup.

Do **not** use `billing.stripe.com` as the redirect. That host is Stripe's
hosted page; Checkout sends the customer back to **our** URL after payment.
No Stripe custom domain is needed.

In the Checkout Session request set, for local development:

```text
success_url = http://localhost:8787/billing/success?session_id={CHECKOUT_SESSION_ID}
cancel_url  = http://localhost:8787/billing/cancel
```

or, in production, the same paths on `https://saldima.com`. `{CHECKOUT_SESSION_ID}`
is a literal Stripe placeholder (do not URL-encode the braces). The URLs must
be absolute; HTTPS is required outside localhost.

The Worker call looks like this (the exact Stripe SDK/HTTP shape is an
implementation detail; the URLs are the contract — the app builds them from
the request's own origin, so this is the same code path locally and in
production):

```ts
const session = await stripe.checkout.sessions.create({
  mode: "subscription",
  line_items: [{ price: env.STRIPE_PRICE_YEARLY, quantity: 1 }],
  success_url: `${origin}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
  cancel_url: `${origin}/billing/cancel`,
  customer_email: email,
});
// redirect the browser to session.url
```

### 4. Webhook

Developers → **Webhooks** → **Add endpoint**:

- Endpoint: `https://saldima.com/stripe/webhook` in production (use
  `stripe listen --forward-to localhost:8787/stripe/webhook` for local
  development instead — see §6).
- Events:
  - `checkout.session.completed` — provisions the book and links the Stripe
    customer to it (`stripe:customer:<id>` in KV, `gcw_billing` in the book).
  - `customer.subscription.updated` — every status change: `past_due` after a
    failed renewal, `unpaid`/`canceled` once retries run out, back to
    `active` once the card is fixed, a scheduled cancellation.
  - `customer.subscription.deleted` — the subscription has ended.
  - `invoice.paid`, `invoice.payment_failed` — optional; acknowledged and
    ignored (the subscription events above already carry the state).

`customer.subscription.updated` is required: without it a failed payment
never reaches the book. What each status means for access is in
`apps/web/src/billing.ts` (`subscriptionGrantsAccess`): `active`, `trialing`
and `past_due` (Stripe's retry window) keep the hosted app usable; anything
else pauses it, never deleting data, with sign-in, Settings → Billing and
every export still available.

Copy the endpoint signing secret (`whsec_...`).

### 4a. Customer portal (Settings → Manage billing)

Settings → **Billing → Customer portal** (in test mode/sandbox), then
**Save**. Stripe refuses `billing_portal.sessions.create` with "No
configuration provided and your test mode default configuration has not been
created" until this page has been saved once. Suggested settings:

- Customers can **cancel subscriptions** — "At end of billing period" (the
  book stays usable until then; the app shows the end date in Settings).
- Customers can **update payment methods** and see **invoice history**.
- Return URL: leave blank; the app passes `return_url` (the book's own
  `/app/settings`) on every session.

The portal is not a code parameter of Checkout, so this is the one
dashboard-only step. Check it with the portal contract against real test
mode (creates one throwaway test customer):

```sh
STRIPE_TEST_SECRET_KEY='sk_test_...' pnpm exec vitest run apps/web/src/billing.test.ts
```

### 4b. Resubscribing after a full cancellation

The Customer Portal above can't restart a subscription that's already fully
cancelled -- Stripe only lets it cancel, change plan or update the card on a
_live_ one. Once a book's status leaves the access-granting set (see 4
above), the 402 page and Settings → Billing both offer **Resubscribe**: a
brand-new subscription-mode Checkout Session for that exact book
(`metadata[resubscribeHost]` names its own hostname), reusing the existing
Stripe customer when one is on record. Its `checkout.session.completed`
delivery is handled by the exact same webhook code path as a fresh signup's
-- no second linking path, no new event type to add to the endpoint above.

### 5. Store values

Never commit them. Locally, secrets go in `.dev.vars` (never committed); in
production, they are Worker secrets:

```sh
# local: add to .dev.vars
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...

# production (live-mode keys; see docs/ops/launch.md and LAUNCH-RUNBOOK.md)
printf '%s' 'sk_live_...' | pnpm exec wrangler secret put STRIPE_SECRET_KEY --env production
printf '%s' 'whsec_...'   | pnpm exec wrangler secret put STRIPE_WEBHOOK_SECRET --env production
```

Non-secret values go in `wrangler.jsonc`'s `env.production.vars` for
production (test-mode equivalents go in `.dev.vars` locally, not committed):

| Variable                 | Value         |
| ------------------------ | ------------- |
| `STRIPE_PUBLISHABLE_KEY` | `pk_test_...` |
| `STRIPE_PRICE_MONTHLY`   | `price_...`   |
| `STRIPE_PRICE_YEARLY`    | `price_...`   |

### 6. Local webhook forwarding

```sh
stripe login
stripe listen --forward-to localhost:8787/stripe/webhook
```

Copy the printed local `whsec_...` into `.dev.vars` as
`STRIPE_WEBHOOK_SECRET`.

`stripe trigger customer.subscription.deleted` creates a brand-new fixture
customer no book is linked to, so the app acknowledges it and changes
nothing (`{"received":true,"ignored":"unknown customer"}`). To see a real
state change, cancel a subscription that went through this app's own
Checkout, or run `e2e/billing-lifecycle.spec.ts`, which signs real events
for a provisioned book.

### 7. Test payments

- Success: `4242 4242 4242 4242`, any future expiry, any CVC.
- 3-D Secure: `4000 0025 0000 3155`.
- Decline: `4000 0000 0000 0002`.
- Use Stripe **test clocks** for renewal, dunning and refund timing.

## Local tests never send through Zoho

`pnpm e2e` starts `scripts/dummy-smtp.mjs` as a local SMTP sink and overrides
`SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/`SMTP_PASS`/`FROM_EMAIL` on the Wrangler
dev process via `--var` (which takes precedence over an untracked `.dev.vars`).
Test password-reset and provisioning emails therefore hit `127.0.0.1:2525`
and are refused by the dummy server, never delivered to a real recipient and
never producing Zoho bounce/notification spam. The dummy server also serves
`http://127.0.0.1:2526/health` for Playwright's readiness wait.

## Email: reuse the existing Zoho SMTP sender

Use the same outbound path as `fast-insurance-portal/website-form-worker`:
Zoho Mail SMTP over Cloudflare’s outbound TCP socket API
(`smtp.zoho.com:587`, STARTTLS + AUTH LOGIN). This keeps SPF/DKIM/DMARC valid
and avoids a new provider.

For now, authenticate as the existing mailbox `arley@arleyxu.com` and send from
that address. To send as `@saldima.com`, add the domain/mailbox in Zoho and
verify its SPF/DKIM first; do not spoof it.

### Values and secrets

Non-secret vars (production `env.production.vars`; same values work locally
via `.dev.vars`):

| Variable     | Value                                                            |
| ------------ | ---------------------------------------------------------------- |
| `SMTP_HOST`  | `smtp.zoho.com`                                                  |
| `SMTP_PORT`  | `587`                                                            |
| `SMTP_USER`  | `arley@arleyxu.com`                                              |
| `FROM_EMAIL` | `arley@arleyxu.com` (must match the authenticated mailbox/alias) |
| `TO_EMAIL`   | `arley@arleyxu.com`                                              |
| `CC_EMAIL`   | `audrey@arleyxu.com`                                             |

Secret (production; add `SMTP_PASS=...` to `.dev.vars` for local instead):

```sh
printf '%s' "$(tr -d ' \t\r\n' < ~/.zoho-app-password)" \
  | pnpm exec wrangler secret put SMTP_PASS --env production
```

The existing app password in `~/.zoho-app-password` is the Zoho app password
used by the website form worker. Do not commit it.

The Saldima `EmailPort` implementation calls `connect()` and SMTP like the form
worker behind the injected port. Unit tests use `FakeEmail`; production uses
the Zoho SMTP config + `SMTP_PASS` secret on the existing `saldima-dev`
Worker. The privacy policy and README now state Zoho Mail as the production
provider.

## What to hand over

- Stripe test secret/publishable keys, price IDs and webhook secret (or set the
  secrets above).
- Confirmation of the From address for Saldima email; the existing Zoho app
  password is already available locally.
- No keys in chat, issues or PRs.
