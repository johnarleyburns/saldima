// SPDX-License-Identifier: AGPL-3.0-only
import { type Context, Hono } from "hono";
import { jwsPayload } from "./app-store-api.ts";
import { appleOwnerKey } from "./apple-subscription.ts";
import {
  bearerSecretMatches,
  isSameOrigin,
  MIN_PASSWORD_LENGTH,
  totpCode,
} from "./auth.ts";
import {
  type BillingUpdate,
  checkoutBillingLink,
  isSubscriptionEventType,
  parseSubscriptionEvent,
} from "./billing.ts";
import { compareWavePage } from "./compare-wave.ts";
import { designCss } from "./design.ts";
import { tryConsumeRateLimit } from "./edge-rate-limit.ts";
import { smtpEmailPort } from "./email/port.ts";
import { bookAddressEmailText, hostsForEmail } from "./email-lookup.ts";
import { featureEnabled } from "./feature-flags.ts";
import { appleAppSiteAssociation, IOS_CALLBACK_PAGE } from "./first-party-client.ts";
import { guidePage } from "./guide.ts";
import { legalFooter, privacyPage, termsPage } from "./legal.ts";
import { llmsTxt, mcpLandingPage } from "./mcp-landing.ts";
import {
  PASSKEY_SIGNIN_ERROR,
  passkeyBook,
  passkeyChallenge,
  passkeySignInForm,
  readPasskeyAnswer,
} from "./passkey-signin.ts";
import type { KvNamespaceLike } from "./ports/cloudflare-kv.ts";
import type { R2BucketLike } from "./ports/cloudflare-r2.ts";
import { hostClaimer, type ProvisionEmail, provisionTenant } from "./provision.ts";
import { robotsTxt, SITE_ORIGIN, sitemapXml } from "./seo.ts";
import {
  createStripeCheckout,
  extractBookAddress,
  type SignupPlan,
  tenantHost,
  validateEmail,
  validateName,
  verifyStripeSignature,
} from "./signup.ts";
import { epochMs, isoFromEpochMs } from "./time/system-clock.ts";

export interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface AppBindings {
  KV: Pick<KvNamespaceLike, "get" | "put">;
  R2: R2BucketLike;
  BOOK: BookNamespaceLike;
  MCP_GATEWAY?: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
  /** Hostname serving the universal MCP gateway (default mcp.saldima.com). */
  MCP_HOST?: string;
  MCP_PUBLIC_URL?: string;
  OPENAI_APPS_CHALLENGE_TOKEN?: string;
  /** Apple Developer team that signs the iPhone app; unset until it exists. */
  APPLE_TEAM_ID?: string;
  APPLE_BILLING?: string;
  MASTER_KEY?: string;
  PASSKEY_RP_ID?: string;
  /** One-time owner-only secret enabling the isolated reviewer/demo setup route. */
  DEMO_ADMIN_TOKEN?: string;
  /** Exact hostname of the isolated reviewer/demo tenant (password-only gateway login). */
  REVIEWER_DEMO_HOST?: string;
  /** Exact hostname of the isolated public one-click demo tenant. */
  DEMO_HOST?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_PUBLISHABLE_KEY?: string;
  STRIPE_PRICE_MONTHLY?: string;
  STRIPE_PRICE_YEARLY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  TENANT_DOMAIN?: string;
  TENANT_SUFFIX?: string;
  APP_ORIGIN?: string;
  PROVISION_SECRET?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  FROM_EMAIL?: string;
  FETCH?: typeof fetch;
  /** Test-only override for the SMTP-backed sender `smtpEmailPort()` builds;
   * production never sets this. Lets tests use `packages/testkit`'s
   * `FakeEmail` instead of a real SMTP socket. */
  EMAIL?: ProvisionEmail;
}

interface AppVariables {
  tenantId: string | null;
  host: string;
  gatewayHost: boolean;
}

type AppEnv = { Bindings: AppBindings; Variables: AppVariables };

const APEX_HOSTS = new Set([
  "localhost",
  "saldima.com",
  "www.saldima.com",
  "stage.saldima.com",
  "dev.saldima.com",
  "saldima.test",
  "www.saldima.test",
]);
const LOCAL_SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// Matches the owner-setup token's own 24h lifetime (see book.ts's
// `internalProvision`, `isoAfterSeconds(24 * 60 * 60)`): once the setup
// link this `checkout:<sessionId>` KV entry points to has expired, the
// entry itself is pure dead weight -- it can never again resolve to a
// usable setup page, so it should expire at the same time, not sit in KV
// forever the way it did before this had any TTL at all.
const CHECKOUT_SETUP_URL_TTL_SECONDS = 24 * 60 * 60;

// `stripe:checkout-tenant:<sessionId>` records which tenant a completed
// Checkout Session already provisioned, so a redelivery of the same
// `checkout.session.completed` (Stripe retries a non-2xx for up to three
// days) finishes linking billing instead of trying to provision the same
// host again and failing forever on TenantExistsError. Kept a little
// longer than Stripe's own retry window.
const CHECKOUT_TENANT_TTL_SECONDS = 7 * 24 * 60 * 60;

// /signin/email's resource under attack is the *recipient's inbox*, not
// this Worker -- an attacker who knows (or guesses) a victim's email can
// otherwise trigger an unlimited stream of "your book address" emails to
// it. Keyed by the normalized target address, generously high (a real
// owner mistyping or retrying a few times should never see this) but
// low enough to make flooding a specific inbox meaningfully harder.
const APPLE_NOTICES_PER_HOUR = 20;
const SIGNIN_EMAIL_MAX_PER_WINDOW = 5;
const SIGNIN_EMAIL_WINDOW_SECONDS = 60 * 60;

// /api/signup/checkout's cost is a real Stripe Checkout Session created
// per request; the caller's email isn't verified at this point (that
// only happens once Stripe actually collects payment), so there is no
// better identity to key this on than the caller's own IP. Generous
// enough that a real owner retrying a failed card or trying a few plan
// combinations never sees this, low enough to cap automated flooding.
const SIGNUP_CHECKOUT_MAX_PER_WINDOW = 10;
const SIGNUP_CHECKOUT_WINDOW_SECONDS = 60 * 60;

function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function hostOf(request: Request): string {
  return new URL(request.url).hostname.toLowerCase();
}

// /app/*, /oauth/*, /mcp and the two .well-known discovery routes are never
// rendered by this Worker: `forwardToBook` hands the raw request straight
// to the per-tenant Book DO's own Hono app, and returns its Response
// unmodified. That DO already sets its own anti-framing
// `Content-Security-Policy`/`X-Frame-Options` (book.ts, #178) tuned for a
// signed-in, htmx-driven app; this file's own security-headers middleware
// (below) must never add a second, conflicting `Content-Security-Policy`
// on top of a response that already has one from there -- `c.header()`
// after the fact appends rather than replaces, which would leave two
// policy headers (`default-src 'none'` here would be too strict for the
// book app's own fetches). `isForwardedPath` is the one place that knows
// which paths this Worker never renders itself.
function isForwardedPath(pathname: string, gatewayHost = false): boolean {
  if (pathname === "/mcp") return gatewayHost;
  if (pathname === "/app" || pathname.startsWith("/app/")) return true;
  return (
    gatewayHost &&
    (pathname.startsWith("/oauth/") || pathname.startsWith("/.well-known/"))
  );
}

// A real policy for every page this Worker renders itself -- the public
// landing/signup/signin/billing pages. None of them load a script
// (e2e/landing-page.spec.ts's "loads nothing from a third party" case
// already checks this): each is server-rendered HTML with only an inline
// `<style>` block (and, on the marketing page, a couple of inline
// `style=""` attributes) and, on the marketing page, same-origin
// screenshots under `/screenshots/`. That lets the policy be as strict as
// `default-src 'none'` gets: no `script-src` exception needed at all,
// `style-src 'unsafe-inline'` only for this repo's own inline CSS, and
// `img-src 'self'` only for those self-hosted screenshots.
//
// Deliberately no `form-action`: Chrome enforces that directive against a
// form submission's *final*, post-redirect destination, not just the
// `action` URL itself, and `/signin/go`'s GET form is a real, intentional
// cross-subdomain redirect (e.g. the apex host to `acme.saldima.com`) --
// `form-action 'self'` broke exactly that flow in a real e2e run
// (landing-page.spec.ts), not just in theory, which is why this was caught
// before merging rather than after. `default-src 'none'` already blocks
// anything a form-action restriction would meaningfully add here (no
// script can run to forge a form in the first place).
//
// `frame-ancestors 'none'` + `X-Frame-Options: DENY` is the same
// anti-clickjacking stance book.ts already takes for the signed-in app,
// applied here too even though these particular pages have no one-click
// action to protect, since there's no cost to it and it keeps the posture
// consistent.
const APP_TS_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'";

// The one page here with a script: `/passkey.js`, from our own origin.
const SIGNIN_CSP = `${APP_TS_CSP}; script-src 'self'; connect-src 'self'`;

async function tenantFor(host: string, kv: AppBindings["KV"]): Promise<string | null> {
  const stored = await kv.get(`host:${host}`);
  if (stored) return stored;

  if (host.endsWith(".localhost")) {
    const subdomain = host.slice(0, -".localhost".length);
    if (subdomain === "" || subdomain.includes(".")) return null;
    if (!LOCAL_SUBDOMAIN.test(subdomain)) return null;
    const tenantId = `tenant-${subdomain}`;
    await kv.put(`host:${host}`, tenantId);
    return tenantId;
  }
  return null;
}

function signupPage(error = "", exampleHost = "acme.saldima.com"): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Start Saldima</title>
<style>${designCss}</style></head>
<body><main class="narrow">
<a class="brand" href="/">Saldima</a>
<h1>Start your book</h1>
<p class="muted">$5 a month or $50 a year. Cancel any time from Settings (<a href="/terms#billing">billing terms</a>); your .gnucash file is always yours.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<div class="card">
<form method="post" action="/api/signup/checkout">
<label for="name">Book address</label>
<input id="name" name="name" required pattern="[a-z0-9][a-z0-9-]{1,28}[a-z0-9]" placeholder="acme"><p class="muted">Will be ${escapeHtml(exampleHost)}</p>
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="email" required>
<label for="plan">Plan</label>
<select id="plan" name="plan"><option value="yearly">$50/year — 2 months free</option><option value="monthly">$5/month</option></select>
<button type="submit">Continue to secure checkout</button>
</form>
</div>
<p class="muted">Already have a book? <a href="/signin">Sign in</a></p>
<p class="muted">Prefer no hosting? Saldima is AGPL-3.0-only &mdash; <a href="https://github.com/johnarleyburns/saldima">run your own copy from source</a>.</p>
<p class="muted">By continuing, you agree to the <a href="/terms">Terms of Service</a> and <a href="/privacy">Privacy Policy</a>.</p>
</main></body></html>`;
}

// One login for all owners: the primary form asks for the Saldima account
// email and password, resolves which book(s) that email owns (the KV
// `email:<email>` index written at signup), verifies the password inside
// that tenant's own Book DO, and redirects straight into the tenant to
// finish two-factor authentication -- no need to remember or type a book
// address first. The book-address and email-reminder fallbacks remain
// available for recovery/multiple books, but are deliberately secondary.
function signinPage(error = "", notice = "", email = "", book = ""): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in to Saldima</title>
<style>${designCss}</style></head>
<body><main class="narrow">
<a class="brand" href="/">Saldima</a>
<h1>Sign in to Saldima</h1>
<p class="muted">Use your account email and password -- you don't need to know your book's own address. We'll take you straight to your book. With a password, you'll enter your 6-digit authenticator code there.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p class="muted">${escapeHtml(notice)}</p>` : ""}
<div class="card">
${passkeySignInForm("/signin/passkey", "/signin/passkey-challenge")}
<form method="post" action="/signin">
<label for="signin-email">Email address</label>
<input id="signin-email" name="email" type="email" autocomplete="username" required value="${escapeHtml(email)}" placeholder="you@example.com">
<label for="signin-password">Password</label>
<input id="signin-password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button>
</form>
</div>
<details class="card">
<summary>Know your book address instead?</summary>
<form method="get" action="/signin/go">
<label for="name">Book address</label>
<input id="name" name="name" required minlength="3" maxlength="255" value="${escapeHtml(book)}" placeholder="acme or acme.saldima.com">
<p class="muted">Enter just your book's name (like <code>acme</code>) or its full address (like <code>acme.saldima.com</code>) -- whatever you type is looked up exactly as entered, nothing added.</p>
<button type="submit">Continue</button>
</form>
</details>
<details class="card">
<summary>Forgot your book address?</summary>
<form method="post" action="/signin/email">
<label for="email">Or email me my book's address</label>
<input id="email" name="email" type="email" autocomplete="email" required placeholder="you@example.com">
<button type="submit">Send</button>
</form>
</details>
<p class="muted"><a href="https://mcp.saldima.com/oauth/recover">Lost your passkey?</a></p>
<p class="muted">New here? <a href="/signup">Start a book</a></p>
</main></body></html>`;
}

function billingPage(title: string, body: string, refreshSeconds?: number): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${
    refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : ""
  }<title>${escapeHtml(title)}</title>
<style>${designCss}</style></head>
<body><main class="narrow">
<a class="brand" href="/">Saldima</a>
${body}
</main></body></html>`;
}

// Real screenshots of real Saldima pages (fixtures/books/gronewald-gl-2024-12.gnucash,
// a synthetic/anonymised book -- never customer data), captured by
// scripts/capture-marketing-screenshots.mjs at an actual desktop width and
// an actual phone-browser width and checked into
// apps/web/static/screenshots/ (served by the ASSETS binding, self-hosted,
// not hotlinked). Dimensions are each PNG's real pixel size, recorded here
// so the <img> tags can carry width/height and avoid layout shift.
const PRODUCT_SHOTS: ReadonlyArray<{
  file: string;
  caption: string;
  alt: string;
  desktop: readonly [number, number];
  mobile: readonly [number, number];
}> = [
  {
    file: "accounts",
    caption: "Accounts — the chart of accounts, with real balances rolled up.",
    alt: "The Accounts page listing a chart of accounts with balances",
    desktop: [1440, 900],
    mobile: [390, 844],
  },
  {
    file: "journal",
    caption: "The General Journal — every transaction, searchable, like GnuCash's own.",
    alt: "The General Journal page listing posted transactions",
    desktop: [1440, 900],
    mobile: [390, 844],
  },
  {
    file: "income-statement",
    caption: "Income Statement — one of Saldima's built-in reports, with real figures.",
    alt: "The Income Statement report page showing revenue and expense totals",
    desktop: [1440, 900],
    mobile: [390, 844],
  },
  {
    file: "receipts",
    caption: "Receipts — capture a photo, post the expense.",
    alt: "The Receipts page listing captured receipts with amounts",
    desktop: [1440, 900],
    mobile: [390, 844],
  },
];

function desktopShotFigures(): string {
  return PRODUCT_SHOTS.map(
    (shot) => `<figure class="shot">
<img src="/screenshots/${shot.file}-desktop.png" width="${shot.desktop[0]}" height="${shot.desktop[1]}" loading="lazy" alt="${escapeHtml(shot.alt)}, desktop view">
<figcaption>${escapeHtml(shot.caption)}</figcaption>
</figure>`,
  ).join("\n");
}

function mobileShotFigures(): string {
  return PRODUCT_SHOTS.map(
    (shot) => `<figure class="shot">
<img src="/screenshots/${shot.file}-mobile.png" width="${shot.mobile[0]}" height="${shot.mobile[1]}" loading="lazy" alt="${escapeHtml(shot.alt)}, mobile browser view">
<figcaption>${escapeHtml(shot.caption.split(" — ")[0] ?? shot.caption)}</figcaption>
</figure>`,
  ).join("\n");
}

// Page-scoped CSS for the two additions below (a scannable credibility
// strip right under the hero, and a native, JS-free FAQ accordion) --
// same convention as guide.ts's own GUIDE_CSS, appended after the shared
// designCss rather than touching it, since both are specific to this one
// page.
const LANDING_CSS = `
.trust-strip { display: flex; flex-wrap: wrap; gap: .6rem 1.4rem; margin-top: 1.4rem; }
.trust-badge { display: inline-flex; align-items: center; gap: .4rem; font-size: .88rem; color: var(--muted); }
.trust-badge::before { content: "✓"; color: var(--accent-strong); font-weight: 700; }
.trust-badge a { color: var(--accent-strong); font-weight: 600; }
.faq { margin-top: 1.5rem; max-width: 46rem; }
.faq details { border-bottom: 1px solid var(--border); padding: 1rem 0; }
.faq details:first-of-type { border-top: 1px solid var(--border); }
.faq summary { cursor: pointer; list-style: none; display: flex; justify-content: space-between; align-items: center; gap: 1rem; }
.faq summary::-webkit-details-marker { display: none; }
.faq summary h3 { margin: 0; font-size: 1rem; }
.faq summary::after { content: "+"; color: var(--accent-strong); font-size: 1.3rem; flex-shrink: 0; }
.faq details[open] summary::after { content: "\\2212"; }
.faq .answer { margin: .75rem 0 0; color: var(--muted); }
`;

// One real, already fact-checked sentence, reused verbatim for the
// <meta name="description">, og:description and twitter:description so
// the three can never drift apart into three different claims about the
// same product.
const LANDING_DESCRIPTION =
  "Saldima is a hosted, GnuCash-compatible accounting app. Upload your .gnucash file, work from any browser or phone, and export a 100% compatible .gnucash file any time. $5 a month.";
const LANDING_TITLE = "Saldima — GnuCash-compatible accounting, in any browser";

// The real screenshot used as the social-share image (Open Graph/Twitter
// Card) and in the SoftwareApplication structured data below -- the first,
// self-hosted product shot already captured and displayed further down
// this same page (PRODUCT_SHOTS), never a separate invented image.
function shareShot(): (typeof PRODUCT_SHOTS)[number] {
  const shot = PRODUCT_SHOTS[0];
  if (!shot) throw new Error("PRODUCT_SHOTS must not be empty");
  return shot;
}
const SHARE_SHOT = shareShot();

// JSON-LD structured data: a real Organization (parso.guru, already named
// and linked as Saldima's creator further down this page) and a real
// SoftwareApplication (Saldima itself), both built only from facts already
// fact-checked elsewhere on this page -- the real monthly/yearly prices
// shown in the pricing section below, the real screenshot above, and the
// real feature list this page already claims. Deliberately no
// `aggregateRating` or `review`: this is a real, solo, pre-launch product
// with no real customers yet, and schema.org's own guidance is that those
// properties "can't be invented or estimated."
const LANDING_STRUCTURED_DATA = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": "https://parso.guru/#organization",
      name: "parso.guru",
      url: "https://parso.guru",
      description:
        "Creator and operator of Saldima, bringing over 30 years of financial-software experience to it.",
    },
    {
      "@type": "SoftwareApplication",
      "@id": `${SITE_ORIGIN}/#software`,
      name: "Saldima",
      url: `${SITE_ORIGIN}/`,
      applicationCategory: "FinanceApplication",
      operatingSystem: "Web",
      description: LANDING_DESCRIPTION,
      screenshot: `${SITE_ORIGIN}/screenshots/${SHARE_SHOT.file}-desktop.png`,
      offers: [
        { "@type": "Offer", price: "5.00", priceCurrency: "USD", name: "Monthly" },
        {
          "@type": "Offer",
          price: "50.00",
          priceCurrency: "USD",
          name: "Yearly (2 months free)",
        },
      ],
      creator: { "@id": "https://parso.guru/#organization" },
      publisher: { "@id": "https://parso.guru/#organization" },
      featureList:
        "Chart of accounts, general journal, financial reports, invoicing, bank-statement import, receipt capture, lossless GnuCash XML import/export, free AI connector for Claude, ChatGPT and Gemini",
    },
  ],
} as const;

// `<` is escaped so a value can never accidentally close the surrounding
// <script> tag early (none of the literal strings above contain "</", but
// this keeps that true even if a future edit adds one, the standard safe
// way to inline JSON inside HTML).
function landingStructuredDataScript(): string {
  return JSON.stringify(LANDING_STRUCTURED_DATA).replaceAll("<", "\\u003c");
}

function trustStrip(): string {
  return `<div class="trust-strip">
<span class="trust-badge">AGPL-3.0-only — <a href="https://github.com/johnarleyburns/saldima">source on GitHub</a></span>
<span class="trust-badge">Real, verified GnuCash compatibility</span>
<span class="trust-badge">Automatic encrypted backups</span>
<span class="trust-badge">No analytics, no ads, no trackers</span>
<span class="trust-badge">Built by <a href="https://parso.guru">parso.guru</a></span>
</div>`;
}

// Six genuine objections a real prospect would actually ask, each answered
// with a fact already stated (and fact-checked) elsewhere on this page or
// in /terms and /privacy -- never a new, unverified claim invented just
// for this FAQ. Matches the researched pattern of a short FAQ accordion
// placed just before the closing call to action (seen on Wave's and
// QuickBooks' own marketing pages).
const FAQ_ITEMS: ReadonlyArray<{ question: string; answer: string }> = [
  {
    question: "Is this really compatible with GnuCash?",
    answer:
      "Yes. Saldima's canonical storage is real GnuCash XML, not a private format. Accounts → Import accepts a real .gnucash file in either of desktop GnuCash's formats — XML up to 120 MB decompressed (gzip uploads up to 16 MB; large plain ledgers live in this Book's Durable Object SQLite) or SQLite files up to 4 MB — and Accounts → Export always gives you back a real, 100% compatible gzip-XML .gnucash file — the same thing desktop GnuCash opens directly.",
  },
  {
    question: "What happens if I cancel?",
    answer:
      "Nothing is deleted. Cancel any time from Settings → Billing → Manage billing; you can still sign in and download a complete .gnucash file of each book (plus per-account QIF and CSV exports), subscribed or not. Everything else, including the AI connector, pauses until you resubscribe, then comes back exactly as you left it.",
  },
  {
    question: "Is my data really encrypted?",
    answer:
      "Every saved version of your book is encrypted at rest with AES-256-GCM. To show and let you edit it, the server decrypts your book in memory while you're using it — so today it's not zero-knowledge for everyday use, the same as most hosted accounting software. The optional Backup vault is different: it's encrypted in your own browser with your own passphrase and recovery code, and we genuinely can't read it.",
  },
  {
    question: "Are my books backed up?",
    answer:
      "Yes, automatically. Every save keeps the 30 most recent encrypted versions of each company under Settings → Backups for rollback. Every save and a daily cron also write an encrypted copy to a separate rotating backup bucket kept for 30 days, and a monthly cron writes one encrypted copy per book per month to a separate write-only archive bucket retained indefinitely. Backups are encrypted copies of the same book files, never plaintext, and restoring one creates a new version instead of overwriting existing data. You can also export a complete .gnucash file at any time.",
  },
  {
    question: "What does $5 a month actually include?",
    answer:
      "One plan, every feature included: accounts, the general journal, reports, invoicing, bank-statement import and the free AI connector. No hidden fees, no tiers to upgrade into, no contracts.",
  },
  {
    question: "Can I just self-host instead of paying?",
    answer:
      "Yes. Saldima is AGPL-3.0-only and the entire source is public on GitHub — you're always free to run it yourself for nothing. The hosted plan is just the convenience option for not running your own server.",
  },
  {
    question:
      "Can I export to QuickBooks, or to Excel, for my accountant, tax professional or auditor?",
    answer:
      "Yes, a few real ways depending on who's receiving it. Reports → Transaction Report exports your full general ledger to CSV or Excel — a plain, complete listing any auditor or tax professional can open directly. Reports → Export also gives you a real QuickBooks Desktop .IIF file (the classic chart-of-accounts-plus-transactions format desktop QuickBooks imports), plus a chart-of-accounts and journal-entries CSV/Excel pair for QuickBooks Online. One honest caveat: QuickBooks Online's own Import Data screen can bring in the chart of accounts (you match up its columns as you upload), but both Online-shaped downloads are laid out in the column format of the common third-party importer apps your accountant or bookkeeper may already use (SaasAnt Transactions, Rightworks Transaction Pro), which is the usual way to bring a whole journal in — not a one-click \"import into QuickBooks Online\" button. And Audit has its own CSV export of every change anyone has made to the book, for an auditor who wants the full trail, not just the numbers.",
  },
  {
    question: "Does Saldima help with my taxes, like Schedule C or Schedule E?",
    answer:
      "It helps you get your real numbers into the right shape — it doesn't file anything or give tax advice. Reports → Tax schedules reshapes your own posted transactions into Schedule C (profit or loss from a sole proprietorship or single-member LLC, with an optional Qualified Joint Venture split for a co-owning married couple) or Schedule E (rental income and expenses) line items, exportable as CSV or Excel. That's genuinely useful whether you file it yourself on software like FreeTaxUSA or hand the numbers to a tax professional, but it is not tax advice and Saldima is not a tax preparer — have your tax professional confirm every line before you file.",
  },
  {
    question: "Do you track me with analytics or ads?",
    answer:
      "No. Saldima loads no analytics, advertising, tracking pixels, third-party scripts or third-party fonts — in the app or on this website. Every page loads only from Saldima's own address.",
  },
  {
    question: "Is there real customer support?",
    answer:
      "Yes. Email support at contact@parso.guru — a real person reads it, not a chatbot or ticket queue.",
  },
];

const KEPT = "indefinitely";
const KEPT_UNTIL_DELETED = "until you delete your account";

function faqSection(selfDelete: boolean): string {
  const items = FAQ_ITEMS.map(
    (item) => `<details>
<summary><h3>${escapeHtml(item.question)}</h3></summary>
<p class="answer">${selfDelete ? item.answer.replace(`retained ${KEPT}`, `retained ${KEPT_UNTIL_DELETED}`) : item.answer}</p>
</details>`,
  ).join("\n");
  return `<section class="marketing" id="faq">
<h2>Frequently asked questions</h2>
<div class="faq">
${items}
</div>
</section>`;
}

function demoUrlFor(
  env: Pick<AppBindings, "DEMO_HOST">,
  requestUrl: string,
  appOrigin?: string,
): string | null {
  const host = env.DEMO_HOST?.trim().toLowerCase();
  if (!host) return null;
  const originSource = appOrigin ?? requestUrl;
  let protocol = "https:";
  let port = "";
  try {
    const origin = new URL(originSource);
    protocol = origin.protocol;
    if (
      origin.port &&
      !(
        (origin.protocol === "https:" && origin.port === "443") ||
        (origin.protocol === "http:" && origin.port === "80")
      )
    ) {
      port = `:${origin.port}`;
    }
  } catch {
    // fall back to default https origin
  }
  return `${protocol}//${host}${port}/`;
}

function landingPage(demoUrl: string | null = null, selfDelete = false): string {
  const demoCta = demoUrl
    ? `<a class="cta secondary" href="${escapeHtml(demoUrl)}">Try the live demo</a>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${LANDING_TITLE}</title>
<meta name="description" content="${LANDING_DESCRIPTION}">
<link rel="canonical" href="${SITE_ORIGIN}/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Saldima">
<meta property="og:locale" content="en_US">
<meta property="og:title" content="${LANDING_TITLE}">
<meta property="og:description" content="${LANDING_DESCRIPTION}">
<meta property="og:url" content="${SITE_ORIGIN}/">
<meta property="og:image" content="${SITE_ORIGIN}/screenshots/${SHARE_SHOT.file}-desktop.png">
<meta property="og:image:width" content="${SHARE_SHOT.desktop[0]}">
<meta property="og:image:height" content="${SHARE_SHOT.desktop[1]}">
<meta property="og:image:alt" content="${escapeHtml(SHARE_SHOT.alt)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${LANDING_TITLE}">
<meta name="twitter:description" content="${LANDING_DESCRIPTION}">
<meta name="twitter:image" content="${SITE_ORIGIN}/screenshots/${SHARE_SHOT.file}-desktop.png">
<meta name="twitter:image:alt" content="${escapeHtml(SHARE_SHOT.alt)}">
<style>${designCss}${LANDING_CSS}</style>
<script type="application/ld+json">${landingStructuredDataScript()}</script>
</head>
<body>
<header class="appbar"><a class="brand" href="/">Saldima</a><nav><a href="/guide">Guide</a><a href="/signin">Sign in</a><a href="/signup">Start</a><a href="https://github.com/johnarleyburns/saldima">Source</a></nav></header>
<main>

<section class="hero">
<span class="eyebrow">Compatible with GnuCash</span>
<h1>Your GnuCash books,<br>in any browser and on your phone.</h1>
<p class="lede">Saldima is a hosted, GnuCash-compatible accounting app: upload the .gnucash file you already have, keep working in any browser or on your phone, and export a real, 100% compatible .gnucash file back out any time you like. Nothing to migrate, nothing locking you in.</p>
<a class="cta" href="/signup">Start your book — $5/month</a>
<a class="cta secondary" href="/signin">Sign in</a>
${demoCta}
<p class="muted">$5 a month or $50 a year (2 months free). Cancel any time from Settings, no hidden fees.</p>
<p class="muted">New here? <a href="/guide">Read the real, step-by-step getting-started guide</a> — every screen is a real screenshot of the actual app.</p>
${trustStrip()}
</section>

<section class="marketing">
<h2>Built on Cloudflare, by a team that's done this before</h2>
<p class="section-lede">Saldima runs entirely on Cloudflare — Workers, Durable Objects and R2 — often called the backbone of the internet. Saldima is created and run by the team at <a href="https://parso.guru">parso.guru</a>, who bring over 30 years of financial-software experience to it.</p>
</section>

<section class="marketing">
<h2>Giving back to GnuCash</h2>
<p class="section-lede"><a href="https://www.gnucash.org">GnuCash</a> is free, community-built software, and Saldima exists only because of it. A portion of every subscription fee goes back into the GnuCash project.</p>
</section>

<section class="marketing">
<h2>The same book, on any screen</h2>
<p class="section-lede">Real Saldima pages from a real book — accounts, the general journal, an income statement and receipt capture. This is the actual web app, responsive from a wide monitor down to your phone's browser; there's no separate app to install.</p>
<div class="shotgrid">
${desktopShotFigures()}
</div>
<p class="section-lede" style="margin-top:2rem">...and just as usable on your phone, no app required:</p>
<div class="shotgrid-mobile">
${mobileShotFigures()}
</div>
<p class="muted" style="margin-top:1.5rem">The general ledger (Transaction Report) and the Schedule C/E reports export to CSV and Excel, and every report has a print view the browser can save as a PDF. The chart of accounts and general ledger export to QuickBooks too — a real .IIF file for QuickBooks Desktop, plus CSV/Excel shaped for QuickBooks Online's common import tools — and a Schedule C/Schedule E report reshapes your numbers into those tax schedules' line items (not tax advice). See the FAQ below for the honest details.</p>
</section>

<section class="marketing">
<h2>Leave any time. Zero lock-in.</h2>
<p class="section-lede">Saldima reads and writes real <a href="https://www.gnucash.org">GnuCash</a> files — not a private format you'd have to get out of later. Import the .gnucash book you already have from Accounts → Import, and every book keeps a one-click Export back to a real, 100% compatible gzip-XML .gnucash file, the same thing desktop GnuCash opens. If Saldima ever isn't for you, take your file and go.</p>
</section>

<section class="marketing">
<h2>Your file, encrypted</h2>
<p class="section-lede">Every version of your .gnucash file is encrypted at rest on our servers (AES-256-GCM) in Cloudflare R2, never sitting around as a plain file on a disk. We're working toward fully end-to-end, zero-knowledge encryption; today, opening and editing your book happens server-side, the same as most hosted accounting software.</p>
</section>

<section class="marketing" id="backups">
<h2>Automatic backups — and more than one copy</h2>
<p class="section-lede">Saldima backs up your books automatically, without you having to remember. Every save keeps the 30 most recent encrypted versions of each company under Settings → Backups for rollback. Every save and a daily cron also write an encrypted copy to a separate rotating backup bucket kept for 30 days, and a monthly cron writes one encrypted copy per book per month to a separate write-only archive bucket retained ${selfDelete ? KEPT_UNTIL_DELETED : KEPT} — the app has no read, list or delete path into that archive${selfDelete ? "; a separate program erases the copies of deleted accounts" : ""}. Backups are encrypted copies of the same book files, never plaintext, and restoring a backup writes a new version rather than overwriting existing data. Your .gnucash export is always one click away too.</p>
<p class="muted">See the <a href="/privacy#retention">Privacy Policy</a> for complete retention details. A backup is not a substitute for keeping your own copy of your books.</p>
</section>

<section class="marketing">
<h2>$5 a month. Cancel any time.</h2>
<p class="section-lede">One plan, every feature included — accounts, the general journal, reports, invoicing, bank-statement import and the AI connector below. No hidden fees, no contracts.</p>
<div class="priceboxes">
<div class="card pricebox"><div class="price">$5<small> /month</small></div><p class="muted">Billed monthly</p></div>
<div class="card pricebox"><div class="price">$50<small> /year</small></div><p class="save">2 months free</p></div>
</div>
<p style="margin-top:1.25rem"><a class="cta" href="/signup">Start your book</a></p>
</section>

<section class="marketing">
<h2>Thinking about Wave instead?</h2>
<p class="section-lede">Wave's accounting and invoicing are free -- a real strength, worth naming directly rather than pretending it isn't. See the honest, sourced comparison: price and business model side by side, what Trustpilot reviewers actually report, and the architectural difference in who holds your money.</p>
<a class="cta secondary" href="/compare/wave">See how Saldima compares to Wave</a>
</section>

<section class="marketing">
<h2>Connect Claude, ChatGPT or Gemini to your book — free</h2>
<p class="section-lede">Every Saldima book includes a built-in AI connector at no extra charge. Once you're signed in, open <strong>Connect AI</strong> in the menu, add Saldima as a custom connector in Claude, ChatGPT or Gemini (or any other MCP-compatible assistant), and ask questions about your real numbers over a secure, sign-in-protected connection you approve and control. Help has a step-by-step setup guide for each.</p>
</section>

${faqSection(selfDelete)}

<section class="marketing">
<h2>Ready when you are</h2>
<p class="section-lede">Already running GnuCash on the desktop? Bring the file you have. New to double-entry books? Start fresh with a chart of accounts for your situation.</p>
<a class="cta" href="/signup">Start your book — $5/month</a>
<a class="cta secondary" href="/signin">Sign in to your book</a>
${demoCta}
<p class="muted">Prefer to self-host instead? Saldima is AGPL-3.0-only — see the source link below.</p>
</section>

</main>
${legalFooter()}
</body></html>`;
}

function bookProvisioner(env: AppBindings) {
  return async (tenantId: string, email: string): Promise<{ setupToken: string }> => {
    if (!env.PROVISION_SECRET) throw new Error("provisioning is not configured");
    const stub = env.BOOK.get(env.BOOK.idFromName(tenantId));
    const response = await stub.fetch(
      new Request("https://book.internal/internal/provision", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.PROVISION_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email }),
      }),
    );
    if (!response.ok) throw new Error(`Book provisioning failed (${response.status})`);
    const body = (await response.json()) as { token?: string };
    if (!body.token) throw new Error("Book provisioning returned no setup token");
    return { setupToken: body.token };
  };
}

// Records a subscription state change in the tenant's own Book DO
// (book.ts's `internalBilling`, the `gcw_billing` row its access gate
// reads). Same bearer-secret convention as `bookProvisioner` above. The DO
// decides whether the update is newer than what it already holds; this
// only has to deliver it, and throws on failure so the webhook answers 5xx
// and Stripe redelivers.
function billingRecorder(env: AppBindings) {
  return async (tenantId: string, update: BillingUpdate): Promise<void> => {
    if (!env.PROVISION_SECRET) throw new Error("provisioning is not configured");
    const stub = env.BOOK.get(env.BOOK.idFromName(tenantId));
    const response = await stub.fetch(
      new Request("https://book.internal/internal/billing", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.PROVISION_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(update),
      }),
    );
    if (!response.ok) throw new Error(`Billing update failed (${response.status})`);
  };
}

// Starts `send()` without making the caller's response wait on it, so a
// slow real SMTP round-trip never shows up as a timing difference between
// "this email matched a book" and "it didn't" (see /signin/email). Kept on
// the request's own ExecutionContext via waitUntil() when one exists (the
// real Workers runtime) so the Worker isn't torn down before it finishes;
// falls back to just letting it run when there isn't one (Node unit tests
// have no ExecutionContext, and packages/testkit's FakeEmail resolves
// synchronously anyway).
function detachedSend(c: Context<AppEnv>, send: () => Promise<void>): void {
  const task = send().catch((error) => {
    console.error("email_send_failed", error);
  });
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // No ExecutionContext in this environment -- `send()` already started
    // above; nothing more to do.
  }
}

interface ReviewerDemoInput {
  readonly email: string;
  readonly password: string;
  readonly displayName: string;
  readonly kind?: "reviewer" | "public";
}

async function provisionReviewerDemoTenant(
  env: AppBindings,
  input: ReviewerDemoInput,
): Promise<{
  tenantId: string;
  host: string;
  email: string;
  bookName: string;
  transactions: number;
}> {
  const kind = input.kind === "public" ? "public" : "reviewer";
  const hostVar = kind === "public" ? env.DEMO_HOST : env.REVIEWER_DEMO_HOST;
  const host = hostVar?.trim().toLowerCase();
  if (!host) {
    throw new Error(
      `${kind === "public" ? "DEMO_HOST" : "REVIEWER_DEMO_HOST"} is not configured`,
    );
  }
  const labels = host.split(".");
  const subdomain = labels[0] ?? "";
  const domain = labels.slice(1).join(".");
  if (
    !subdomain ||
    !domain ||
    !/^[a-z0-9-]+$/.test(subdomain) ||
    tenantHost(subdomain, domain, "") !== host
  ) {
    throw new Error(
      `${kind === "public" ? "DEMO_HOST" : "REVIEWER_DEMO_HOST"} must be a single-label host like demo.saldima.com`,
    );
  }
  if (await env.KV.get(`host:${host}`)) {
    throw new Error("demo host already exists");
  }
  const provisioned = await provisionTenant(
    {
      kv: env.KV,
      provisionBook: bookProvisioner(env),
      claimHost: hostClaimer(env),
      domain,
      suffix: "",
      scheme: "https",
    },
    { name: subdomain, email: input.email, plan: "monthly" },
  );
  const tenantId = provisioned.tenantId;
  const rawTenant = await env.KV.get(`tenant:${tenantId}`);
  if (rawTenant) {
    try {
      const parsed = JSON.parse(rawTenant) as Record<string, unknown>;
      await env.KV.put(
        `tenant:${tenantId}`,
        JSON.stringify({ ...parsed, name: input.displayName }),
      );
    } catch {
      // keep the provisioned record unchanged if it isn't JSON
    }
  }
  const token = new URL(provisioned.setupUrl).searchParams.get("token") ?? "";
  if (!token) throw new Error("provisioning returned no setup token");
  const stub = env.BOOK.get(env.BOOK.idFromName(tenantId));
  const origin = `https://${host}`;
  const demoFetch = async (
    path: string,
    init: {
      method?: string;
      cookie?: string;
      form?: Record<string, string>;
    } = {},
  ): Promise<Response> => {
    const headers: Record<string, string> = { Origin: origin };
    if (init.cookie) headers.cookie = init.cookie;
    let body: string | undefined;
    if (init.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(init.form).toString();
    }
    const requestInit: RequestInit = {
      method: init.method ?? "GET",
      redirect: "manual",
      headers,
    };
    if (body !== undefined) requestInit.body = body;
    return stub.fetch(new Request(`${origin}${path}`, requestInit));
  };
  const cookieFrom = (response: Response): string => {
    const header = response.headers.get("set-cookie");
    if (!header) throw new Error("reviewer demo setup returned no session cookie");
    return header.split(";")[0] ?? "";
  };
  const setup = await demoFetch("/app/setup", {
    method: "POST",
    form: {
      token,
      name: input.displayName,
      email: input.email,
      password: input.password,
      template: "small-business",
    },
  });
  if (setup.status !== 302) {
    const message = await setup.text();
    throw new Error(
      `reviewer demo setup failed (${setup.status}): ${message.slice(0, 200)}`,
    );
  }
  const cookie = cookieFrom(setup);
  const totpPage = await demoFetch("/app/security/totp", { cookie });
  if (totpPage.status !== 200) {
    throw new Error(`reviewer demo TOTP page failed (${totpPage.status})`);
  }
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await totpPage.text())?.[1];
  if (!secret) throw new Error("reviewer demo TOTP page had no secret");
  const verified = await demoFetch("/app/security/totp", {
    method: "POST",
    cookie,
    form: { code: await totpCode(secret, epochMs()) },
  });
  if (verified.status !== 302) {
    throw new Error(`reviewer demo TOTP verification failed (${verified.status})`);
  }
  const journalPage = await demoFetch("/app/journal/new", { cookie });
  if (journalPage.status !== 200) {
    throw new Error(`reviewer demo journal page failed (${journalPage.status})`);
  }
  const html = await journalPage.text();
  const options = [
    ...html.matchAll(/<option value="([0-9a-f]{32})">([^<]+)<\/option>/g),
  ].map((match) => ({
    guid: match[1] ?? "",
    label: (match[2] ?? "")
      .replaceAll("&amp;", "&")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&#39;", "'")
      .replaceAll("&quot;", '"'),
  }));
  const accountGuid = (needle: string): string => {
    const match = options.find((option) =>
      option.label.toLowerCase().includes(needle.toLowerCase()),
    );
    if (!match)
      throw new Error(`reviewer demo template is missing account "${needle}"`);
    return match.guid;
  };
  const checking = accountGuid("Business Checking");
  const sales = accountGuid("Income:Sales");
  const services = accountGuid("Income:Services");
  const rent = accountGuid("Expenses:Rent");
  const software = accountGuid("Expenses:Software");
  const supplies = accountGuid("Expenses:Supplies");
  const payroll = accountGuid("Expenses:Payroll");
  const equity = accountGuid("Owner's Equity");
  const day = (offset: number): string =>
    isoFromEpochMs(epochMs() - offset * 24 * 60 * 60 * 1000).slice(0, 10);
  const samples: ReadonlyArray<{
    date: string;
    description: string;
    first: string;
    firstAmount: string;
    second: string;
    secondAmount: string;
  }> = [
    {
      date: day(30),
      description: "Owner investment — opening capital",
      first: checking,
      firstAmount: "5000.00",
      second: equity,
      secondAmount: "-5000.00",
    },
    {
      date: day(12),
      description: "Office supplies — Paper Trail Co.",
      first: supplies,
      firstAmount: "240.00",
      second: checking,
      secondAmount: "-240.00",
    },
    {
      date: day(8),
      description: "Staff payroll",
      first: payroll,
      firstAmount: "900.00",
      second: checking,
      secondAmount: "-900.00",
    },
    {
      date: day(5),
      description: "Customer invoice payment — Harbor Coffee",
      first: checking,
      firstAmount: "1500.00",
      second: sales,
      secondAmount: "-1500.00",
    },
    {
      date: day(3),
      description: "Consulting services — Maple Street Studio",
      first: checking,
      firstAmount: "850.00",
      second: services,
      secondAmount: "-850.00",
    },
    {
      date: day(2),
      description: "Monthly office rent",
      first: rent,
      firstAmount: "1200.00",
      second: checking,
      secondAmount: "-1200.00",
    },
    {
      date: day(1),
      description: "Accounting software subscription",
      first: software,
      firstAmount: "89.00",
      second: checking,
      secondAmount: "-89.00",
    },
  ];
  for (const sample of samples) {
    const posted = await demoFetch("/app/journal", {
      method: "POST",
      cookie,
      form: {
        date: sample.date,
        description: sample.description,
        "split-account-0": sample.first,
        "split-amount-0": sample.firstAmount,
        "split-account-1": sample.second,
        "split-amount-1": sample.secondAmount,
      },
    });
    if (posted.status !== 302) {
      throw new Error(`reviewer demo sample transaction failed (${posted.status})`);
    }
  }
  return {
    tenantId,
    host,
    email: input.email,
    bookName: input.displayName,
    transactions: samples.length,
  };
}

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // Registered first so it wraps every other middleware/route below: by
  // the time its own `await next()` resumes, `c.res` is whatever the rest
  // of the app produced -- a page this Worker rendered itself, or (for
  // `isForwardedPath`) the Book DO's own Response, untouched.
  app.use("*", async (c, next) => {
    await next();
    if (!isForwardedPath(new URL(c.req.url).pathname, c.get("gatewayHost"))) {
      c.header("X-Content-Type-Options", "nosniff");
      c.header("X-Frame-Options", "DENY");
      const { pathname } = new URL(c.req.url);
      const signin = pathname === "/signin" || pathname.startsWith("/signin/");
      c.header("Content-Security-Policy", signin ? SIGNIN_CSP : APP_TS_CSP);
    }
  });

  app.use("*", async (c, next) => {
    const host = hostOf(c.req.raw);
    c.set("host", host);
    c.set("gatewayHost", false);
    const mcpHost = (c.env.MCP_HOST ?? "mcp.saldima.com").toLowerCase();
    if (host === mcpHost) {
      c.set("tenantId", null);
      c.set("gatewayHost", true);
      await next();
      return;
    }
    if (APEX_HOSTS.has(host)) {
      c.set("tenantId", null);
      await next();
      return;
    }
    const tenantId = await tenantFor(host, c.env.KV);
    if (!tenantId) {
      return c.text("No book at this address", 404);
    }
    c.set("tenantId", tenantId);
    await next();
  });

  app.get("/health", (c) =>
    c.json({
      ok: true,
      tenant: c.get("tenantId"),
      host: c.get("host"),
    }),
  );

  // Served on every host (the apex and each book's own address), so the
  // signed-in app's footer can link to them without leaving the book.
  app.get("/terms", (c) =>
    c.html(termsPage(featureEnabled(c.env, "ACCOUNT_DELETION")), 200),
  );
  app.get("/privacy", (c) =>
    c.html(privacyPage(featureEnabled(c.env, "ACCOUNT_DELETION")), 200),
  );
  // Same every-host convention: a logged-out visitor reaches it from the
  // marketing page below, and a signed-in owner reaches the identical page
  // from Help (`book.ts`'s `helpPage`) without leaving their own book's host.
  app.get("/guide", (c) =>
    c.html(guidePage(demoUrlFor(c.env, c.req.url, c.env.APP_ORIGIN)), 200),
  );
  // Same every-host convention: a real, sourced comparison page linked
  // prominently from the marketing homepage (see landingPage()'s "Thinking
  // about Wave instead?" section) as well as reachable directly.
  app.get("/compare/wave", (c) => c.html(compareWavePage(), 200));

  // Static, self-hosted SEO files -- same every-host convention as /terms,
  // /privacy and /guide above (harmless on a tenant host: no real crawler
  // ever reaches one, since every real page there requires sign-in).
  app.get("/robots.txt", (c) => c.text(robotsTxt(), 200));
  app.get("/sitemap.xml", (c) =>
    c.body(sitemapXml(), 200, { "content-type": "application/xml; charset=utf-8" }),
  );
  app.get("/llms.txt", (c) => c.text(llmsTxt(), 200));

  app.get("/signup", (c) => {
    if (c.get("tenantId")) return c.text("Not found", 404);
    const exampleHost = tenantHost(
      "acme",
      c.env.TENANT_DOMAIN ?? "saldima.com",
      c.env.TENANT_SUFFIX ?? "",
    );
    return c.html(signupPage("", exampleHost), 200);
  });

  app.get("/signin", (c) => {
    if (c.get("tenantId")) return c.text("Not found", 404);
    return c.html(signinPage(), 200);
  });

  // Primary unified sign-in: resolve the tenant(s) recorded for this email
  // and verify the password in each candidate tenant DO (which also applies
  // that tenant's brute-force lockout). Only after a successful check does
  // the edge redirect to that tenant with a short-lived single-use handoff
  // token; the tenant DO sets its host-only session cookie at
  // /app/login/handoff and sends the owner to its normal 6-digit TOTP step.
  app.post("/signin", async (c) => {
    if (c.get("tenantId")) return c.text("Not found", 404);
    const body = (await c.req.parseBody()) as Record<string, unknown>;
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!validateEmail(email) || !password) {
      return c.html(signinPage("Enter your email and password.", "", email), 400);
    }
    const secret = c.env.PROVISION_SECRET;
    if (!secret) {
      return c.html(
        signinPage("Sign in is temporarily unavailable. Please try again.", "", email),
        503,
      );
    }
    const requestInit = {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        "CF-Connecting-IP": clientIp(c.req.raw),
      },
      body: JSON.stringify({ email, password }),
    };
    const tryTenant = async (
      tenantId: string,
    ): Promise<{ readonly token: string } | "locked" | null> => {
      try {
        const stub = c.env.BOOK.get(c.env.BOOK.idFromName(tenantId));
        const response = await stub.fetch(
          new Request(
            "https://book.internal/internal/web-signin/authenticate",
            requestInit,
          ),
        );
        if (response.status === 429) return "locked";
        if (!response.ok) return null;
        const parsed = (await response.json()) as { token?: unknown };
        return typeof parsed.token === "string" ? { token: parsed.token } : null;
      } catch (error) {
        console.error("signin_tenant_lookup_failed", error);
        return null;
      }
    };
    const hosts = await hostsForEmail(c.env.KV, email);
    let locked = false;
    for (const host of hosts) {
      const tenantId = await c.env.KV.get(`host:${host}`);
      if (!tenantId) continue;
      const result = await tryTenant(tenantId);
      if (result === "locked") {
        locked = true;
        continue;
      }
      if (!result) continue;
      const origin = new URL(c.env.APP_ORIGIN ?? new URL(c.req.url).origin);
      const port = origin.port ? `:${origin.port}` : "";
      const hostname = host.includes(":") ? host : `${host}${port}`;
      return c.redirect(
        `${origin.protocol}//${hostname}/app/login/handoff?token=${encodeURIComponent(result.token)}`,
        302,
      );
    }
    if (hosts.length === 0) {
      // Keep an unknown email on the same defensive PBKDF2 path as a real
      // tenant with a wrong password: a fixed, empty Book DO runs the
      // engine's own dummy password check before returning 401.
      try {
        await c.env.BOOK.get(c.env.BOOK.idFromName("signin-dummy")).fetch(
          new Request(
            "https://book.internal/internal/web-signin/authenticate",
            requestInit,
          ),
        );
      } catch (error) {
        console.error("signin_dummy_lookup_failed", error);
      }
    }
    return c.html(
      signinPage(
        locked
          ? "Too many attempts. Try again later."
          : "Email or password is incorrect.",
        "",
        email,
      ),
      200,
    );
  });

  app.post("/signin/passkey-challenge", (c) => {
    if (c.get("tenantId")) return c.text("Not found", 404);
    return passkeyChallenge(c.env, new URL(c.req.url), epochMs());
  });

  // Like the password form above, but the passkey itself names the book, and
  // the session that follows needs no 6-digit code.
  app.post("/signin/passkey", async (c) => {
    if (c.get("tenantId")) return c.text("Not found", 404);
    if (!isSameOrigin(c.req.raw)) return c.text("Forbidden", 403);
    const answer = readPasskeyAnswer(await c.req.parseBody());
    const found = answer ? await passkeyBook(c.env.KV, answer) : null;
    const refused = () => c.html(signinPage(PASSKEY_SIGNIN_ERROR), 200);
    if (!answer || !found || !c.env.PROVISION_SECRET) return refused();
    const { tenantId, host } = found;
    const response = await c.env.BOOK.get(c.env.BOOK.idFromName(tenantId)).fetch(
      new Request("https://book.internal/internal/passkey/authenticate", {
        method: "POST",
        headers: {
          authorization: `Bearer ${c.env.PROVISION_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...answer,
          origin: new URL(c.req.url).origin,
          handoff: true,
        }),
      }),
    );
    if (!response.ok) return refused();
    const { token } = (await response.json()) as { token: string };
    const origin = new URL(c.env.APP_ORIGIN ?? new URL(c.req.url).origin);
    const port = origin.port && !host.includes(":") ? `:${origin.port}` : "";
    return c.redirect(
      `${origin.protocol}//${host}${port}/app/login/handoff?token=${encodeURIComponent(token)}`,
      302,
    );
  });

  // Convenience redirect only, not an authentication step: it looks up the
  // tenant host and sends the browser there. The destination book's own
  // login page (and its tenantFor() lookup in the middleware above) is
  // what actually decides whether that address is real; a wrong guess here
  // just surfaces that page's own "No book at this address" 404, same as
  // typing the URL directly.
  //
  // Unlike /api/signup/check-name and /api/signup/checkout -- which build a
  // *new* tenant's host by appending TENANT_SUFFIX to a freshly chosen
  // short name (keeping dev/staging tenants visually distinguishable and
  // collision-free at signup time) -- sign-in never appends anything. The
  // owner typing or pasting in this field already has their real, complete
  // address (e.g. "acme-dev", because that -dev *is* their literal
  // subdomain, assigned once at signup); appending TENANT_SUFFIX again
  // here would double it ("acme-dev-dev"), a real incident this fixes.
  // extractBookAddress() also accepts a full hostname or URL pasted into
  // the same field ("acme-dev.saldima.com", "https://acme-dev.saldima.com/
  // app"), extracting just the subdomain label before doing the one real
  // validateName() shape check.
  //
  // Scheme, hostname fallback and port all come from one real origin --
  // APP_ORIGIN in staging/production, or this very request's own origin
  // locally -- the same fallback /api/signup/checkout's Stripe success/
  // cancel URLs already use. A hardcoded "https://" with no port here would
  // be wrong for local dev and e2e (http://*.localhost:8789), which never
  // set APP_ORIGIN.
  app.get("/signin/go", (c) => {
    if (c.get("tenantId")) return c.text("Not found", 404);
    const name = extractBookAddress(c.req.query("name") ?? "");
    const nameError = validateName(name);
    if (nameError) return c.html(signinPage(nameError), 400);
    const origin = new URL(c.env.APP_ORIGIN ?? new URL(c.req.url).origin);
    const host = tenantHost(name, c.env.TENANT_DOMAIN ?? origin.hostname);
    const port = origin.port ? `:${origin.port}` : "";
    return c.redirect(`${origin.protocol}//${host}${port}/app`, 302);
  });

  // The owner's second, separate recovery path: email instead of the
  // address itself. Simplest and safest version of "enter your email and
  // the book login will be sent to you" -- an address reminder, not a
  // passwordless login link (see email-lookup.ts for why). The response
  // (content, status, and -- since the possible send is detached, not
  // awaited, below -- timing) is identical whether or not `email` is
  // known, so an unauthenticated caller can't learn which from this route.
  app.post("/signin/email", async (c) => {
    if (c.get("tenantId")) return c.text("Not found", 404);
    const body = (await c.req.parseBody()) as Record<string, unknown>;
    const email = typeof body.email === "string" ? body.email.trim() : "";
    if (!validateEmail(email)) return c.html(signinPage("Enter a valid email."), 400);
    // Keyed by the target address (lowercased, matching how it's indexed
    // elsewhere) so this caps how many emails a given inbox can be sent,
    // regardless of which caller is asking -- the resource under attack
    // here is the recipient's inbox, not this Worker. Checked before the
    // lookup so an attacker gains nothing by racing it, but the response
    // below stays identical either way: a rate-limited request and an
    // unknown-email request both silently skip the send and return the
    // same generic confirmation, so this never becomes a new way to
    // learn whether an address is linked to a book.
    const underLimit = await tryConsumeRateLimit(
      c.env.KV,
      `ratelimit:signin-email:${email.toLowerCase()}`,
      SIGNIN_EMAIL_MAX_PER_WINDOW,
      SIGNIN_EMAIL_WINDOW_SECONDS,
      epochMs(),
    );
    const hosts = underLimit ? await hostsForEmail(c.env.KV, email) : [];
    const emailPort = smtpEmailPort(c.env);
    if (hosts.length > 0 && emailPort) {
      detachedSend(c, () =>
        emailPort.send({
          to: email,
          subject: "Your Saldima book address",
          text: bookAddressEmailText(hosts),
        }),
      );
    }
    return c.html(
      signinPage(
        "",
        "If that email is linked to a Saldima book, we've emailed its address to it.",
      ),
      200,
    );
  });

  app.post("/internal/admin/demo-tenant", async (c) => {
    if (
      c.get("tenantId") !== null ||
      c.get("gatewayHost") ||
      !c.env.DEMO_ADMIN_TOKEN ||
      !bearerSecretMatches(c.req.header("authorization"), c.env.DEMO_ADMIN_TOKEN)
    ) {
      return c.text("Not found", 404);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    const kind = body.kind === "public" ? "public" : "reviewer";
    if (!(kind === "public" ? c.env.DEMO_HOST : c.env.REVIEWER_DEMO_HOST)) {
      return c.json(
        {
          error: `${kind === "public" ? "DEMO_HOST" : "REVIEWER_DEMO_HOST"} is not configured`,
        },
        503,
      );
    }
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const displayName =
      typeof body.displayName === "string" && body.displayName.trim()
        ? body.displayName.trim().slice(0, 100)
        : kind === "public"
          ? "Saldima Demo Book"
          : "Saldima Reviewer Demo";
    if (!validateEmail(email)) return c.json({ error: "valid email required" }, 400);
    if (password.length < MIN_PASSWORD_LENGTH) {
      return c.json(
        { error: `password must be at least ${MIN_PASSWORD_LENGTH} characters` },
        400,
      );
    }
    try {
      const result = await provisionReviewerDemoTenant(c.env, {
        email,
        password,
        displayName,
        kind,
      });
      return c.json({ ok: true, ...result }, 201);
    } catch (error) {
      console.error(
        "demo_tenant_provision_failed",
        error instanceof Error ? error.message : String(error),
      );
      return c.json(
        {
          error:
            error instanceof Error ? error.message : "demo tenant provisioning failed",
        },
        500,
      );
    }
  });

  app.post("/api/signup/check-name", async (c) => {
    const body = (await c.req.parseBody()) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name : "";
    const error = validateName(name);
    if (error) return c.json({ available: false, error });
    const host = tenantHost(
      name,
      c.env.TENANT_DOMAIN ?? "localhost",
      c.env.TENANT_SUFFIX ?? "",
    );
    return c.json({ available: !(await c.env.KV.get(`host:${host}`)), host });
  });

  app.post("/api/signup/checkout", async (c) => {
    if (c.get("tenantId")) return c.text("Not found", 404);
    if (
      !c.env.STRIPE_SECRET_KEY ||
      !c.env.STRIPE_PRICE_MONTHLY ||
      !c.env.STRIPE_PRICE_YEARLY
    ) {
      return c.html(signupPage("Billing is not configured yet."), 503);
    }
    // Keyed by caller IP, not by email: the email given here isn't
    // verified until Stripe actually collects payment, so it's not a
    // trustworthy identity to rate-limit on, and the real cost this caps
    // -- a Stripe Checkout Session created per request -- is incurred
    // per caller regardless of what email they typed.
    const underLimit = await tryConsumeRateLimit(
      c.env.KV,
      `ratelimit:signup-checkout:${clientIp(c.req.raw)}`,
      SIGNUP_CHECKOUT_MAX_PER_WINDOW,
      SIGNUP_CHECKOUT_WINDOW_SECONDS,
      epochMs(),
    );
    if (!underLimit) {
      return c.html(signupPage("Too many attempts. Please try again later."), 429);
    }
    const body = (await c.req.parseBody()) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name : "";
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const plan: SignupPlan = body.plan === "monthly" ? "monthly" : "yearly";
    const nameError = validateName(name);
    if (nameError) return c.html(signupPage(nameError), 400);
    if (!validateEmail(email)) return c.html(signupPage("Enter a valid email."), 400);
    const host = tenantHost(
      name,
      c.env.TENANT_DOMAIN ?? "localhost",
      c.env.TENANT_SUFFIX ?? "",
    );
    if (await c.env.KV.get(`host:${host}`)) {
      return c.html(signupPage("That book address is already taken."), 409);
    }
    try {
      const session = await createStripeCheckout(
        c.env.FETCH ?? fetch,
        c.env.STRIPE_SECRET_KEY,
        { name, email, plan },
        c.env.APP_ORIGIN ?? new URL(c.req.url).origin,
        {
          monthly: c.env.STRIPE_PRICE_MONTHLY,
          yearly: c.env.STRIPE_PRICE_YEARLY,
        },
      );
      return c.redirect(session.url, 303);
    } catch (error) {
      console.error("stripe_checkout_failed", error);
      return c.html(signupPage("Could not start checkout. Please try again."), 502);
    }
  });

  app.get("/billing/cancel", (c) =>
    c.html(
      billingPage(
        "Checkout cancelled",
        `<h1>Checkout cancelled</h1>
<p class="muted">No charge was made.</p>
<div class="card">
<a class="button" href="/signup">Try again</a>
</div>`,
      ),
      200,
    ),
  );

  app.get("/billing/success", async (c) => {
    const sessionId = c.req.query("session_id") ?? "";
    const setupUrl = sessionId ? await c.env.KV.get(`checkout:${sessionId}`) : null;
    return c.html(
      billingPage(
        "Payment received",
        setupUrl
          ? `<h1>Payment received</h1>
<p class="muted">Your book is ready.</p>
<div class="card">
<p>Set up your owner account to continue.</p>
<p class="muted">The same link was emailed to you.</p>
<a class="button" href="${escapeHtml(setupUrl)}">Set up your owner account</a>
</div>`
          : `<h1>Payment received</h1>
<p class="muted">We are setting up your book. This page refreshes automatically.</p>`,
        setupUrl ? undefined : 3,
      ),
      200,
    );
  });

  // Apple's notices are only a hint about which subscription to ask about: the
  // body is not trusted, and the book stores what Apple answers. A forged notice
  // can cause one extra question and nothing else.
  app.post("/apple/notifications", async (c) => {
    if (c.get("tenantId") || !featureEnabled(c.env, "APPLE_BILLING")) {
      return c.text("Not found", 404);
    }
    const body = (await c.req.text()).slice(0, 128 * 1024);
    let notice: Record<string, unknown> | null = null;
    try {
      notice = jwsPayload(
        (JSON.parse(body) as { signedPayload?: unknown }).signedPayload,
      );
    } catch {
      // Answered below like any other notice we cannot use.
    }
    const data = notice?.data as { signedTransactionInfo?: unknown } | undefined;
    const id = jwsPayload(data?.signedTransactionInfo)?.originalTransactionId;
    if (typeof id !== "string" || !/^\d{1,32}$/.test(id)) return c.body(null, 200);
    const tenantId = await c.env.KV.get(appleOwnerKey(id));
    if (!tenantId) return c.body(null, 200);
    const allowed = await tryConsumeRateLimit(
      c.env.KV,
      `ratelimit:apple-notice:${id}`,
      APPLE_NOTICES_PER_HOUR,
      60 * 60,
      epochMs(),
    );
    // Apple sends a refused notice again later, so a real one is only delayed.
    if (!allowed) return c.body(null, 429);
    const response = await c.env.BOOK.get(c.env.BOOK.idFromName(tenantId)).fetch(
      new Request("https://book.internal/internal/apple/refresh", {
        method: "POST",
        headers: {
          authorization: `Bearer ${c.env.PROVISION_SECRET ?? ""}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ originalTransactionId: id, tenantId }),
      }),
    );
    return c.body(null, response.ok ? 200 : 503);
  });

  app.post("/stripe/webhook", async (c) => {
    if (!c.env.STRIPE_WEBHOOK_SECRET) return c.text("Webhook not configured", 503);
    const payload = await c.req.text();
    const signature = c.req.header("stripe-signature") ?? "";
    if (
      !(await verifyStripeSignature(
        payload,
        signature,
        c.env.STRIPE_WEBHOOK_SECRET,
        epochMs(),
      ))
    ) {
      return c.text("Invalid signature", 400);
    }
    let event: {
      id?: string;
      type?: string;
      created?: number;
      data?: { object?: Record<string, unknown> };
    };
    try {
      event = JSON.parse(payload) as typeof event;
    } catch {
      return c.text("Invalid JSON", 400);
    }

    // Subscription lifecycle: cancellation (`.deleted`) and every status
    // change (`.updated` -- e.g. `past_due` after a failed renewal, then
    // `unpaid`/`canceled` once Stripe's retries run out, or back to
    // `active` once the owner fixes their card in the billing portal).
    // The customer was linked to its tenant at checkout below; a customer
    // no book was ever linked to is acknowledged and ignored, never
    // guessed at (e.g. from metadata naming a host someone else won).
    if (isSubscriptionEventType(event.type)) {
      const subscription = parseSubscriptionEvent(event);
      if (!subscription) return c.text("Invalid event", 400);
      const eventKey = `stripe:event:${subscription.eventId}`;
      if (await c.env.KV.get(eventKey)) return c.json({ received: true });
      const tenantId = await c.env.KV.get(`stripe:customer:${subscription.customerId}`);
      if (!tenantId) {
        console.warn("stripe_subscription_unknown_customer", subscription.eventId);
        return c.json({ received: true, ignored: "unknown customer" });
      }
      try {
        await billingRecorder(c.env)(tenantId, subscription.update);
      } catch (error) {
        console.error("stripe_billing_update_failed", error);
        return c.text("Billing update failed", 500);
      }
      await c.env.KV.put(eventKey, "1");
      return c.json({ received: true });
    }

    if (event.type !== "checkout.session.completed") return c.json({ received: true });
    if (!event.id || !event.data?.object) return c.text("Invalid event", 400);
    const eventKey = `stripe:event:${event.id}`;
    if (await c.env.KV.get(eventKey)) return c.json({ received: true });

    const session = event.data.object;
    const sessionId = String(session.id ?? "");
    const metadata = (session.metadata ?? {}) as Record<string, unknown>;

    // A resubscribe Checkout Session (book.ts's `resubscribeCheckout`,
    // reached from the 402 page or Settings -> Billing) names the existing
    // book's own hostname directly, instead of a brand-new signup's
    // tenantName/email -- it's the book's own Book DO creating the session
    // for its own tenant host, so this metadata is exactly as trustworthy
    // as the signup path's (both only ever reach this webhook inside a
    // Stripe-signed event). Resolved through the exact same `host:<host>`
    // -> tenant id mapping that already routes every normal request to
    // this book (`tenantFor`, above), never the Book DO's own internal
    // self id (which `idFromName` can't reverse). This skips provisioning
    // entirely and falls straight into the same customer-linking code
    // every Checkout Session completes through below, so a resubscribe
    // never creates a second book, billing record, or Stripe customer.
    const resubscribeHost =
      typeof metadata.resubscribeHost === "string" && metadata.resubscribeHost !== ""
        ? metadata.resubscribeHost
        : null;

    let tenantId: string;
    if (resubscribeHost) {
      const resolvedTenantId = await c.env.KV.get(`host:${resubscribeHost}`);
      if (!resolvedTenantId) return c.text("Invalid checkout metadata", 400);
      tenantId = resolvedTenantId;
    } else {
      const name = typeof metadata.tenantName === "string" ? metadata.tenantName : "";
      const email =
        typeof session.customer_email === "string"
          ? session.customer_email
          : typeof metadata.email === "string"
            ? metadata.email
            : "";
      const plan: SignupPlan = metadata.plan === "monthly" ? "monthly" : "yearly";
      if (validateName(name) || !validateEmail(email)) {
        return c.text("Invalid checkout metadata", 400);
      }
      const checkoutTenantKey = `stripe:checkout-tenant:${sessionId}`;
      const existingTenantId = await c.env.KV.get(checkoutTenantKey);
      if (existingTenantId) {
        tenantId = existingTenantId;
      } else {
        try {
          const result = await provisionTenant(
            {
              kv: c.env.KV,
              provisionBook: bookProvisioner(c.env),
              claimHost: hostClaimer(c.env),
              email: smtpEmailPort(c.env),
              domain: c.env.TENANT_DOMAIN ?? "localhost",
              suffix: c.env.TENANT_SUFFIX ?? "",
              scheme: (c.env.APP_ORIGIN ?? "https://").startsWith("http://")
                ? "http"
                : "https",
            },
            { name, email, plan },
          );
          tenantId = result.tenantId;
          await c.env.KV.put(checkoutTenantKey, tenantId, {
            expirationTtl: CHECKOUT_TENANT_TTL_SECONDS,
          });
          await c.env.KV.put(`checkout:${sessionId}`, result.setupUrl, {
            expirationTtl: CHECKOUT_SETUP_URL_TTL_SECONDS,
          });
        } catch (error) {
          console.error("stripe_provision_failed", error);
          return c.text("Provisioning failed", 500);
        }
      }
    }
    // Links the Stripe customer Checkout created to this tenant, so later
    // `customer.subscription.*` events find their book and the owner's
    // Settings -> Manage billing can open that customer's portal. The same
    // code a resubscribe's own Checkout Session completes through, above.
    const link = checkoutBillingLink(session);
    if (link) {
      try {
        await c.env.KV.put(`stripe:customer:${link.customerId}`, tenantId);
        await billingRecorder(c.env)(tenantId, {
          customerId: link.customerId,
          subscriptionId: link.subscriptionId,
          status: "active",
          cancelAtPeriodEnd: false,
          cancelAt: null,
          eventCreated:
            typeof event.created === "number" && Number.isInteger(event.created)
              ? event.created
              : 0,
        });
      } catch (error) {
        console.error("stripe_billing_link_failed", error);
        return c.text("Billing link failed", 500);
      }
    }
    await c.env.KV.put(eventKey, "1");
    return c.json({ received: true });
  });

  app.get("/", (c) => {
    const tenantId = c.get("tenantId");
    if (tenantId) {
      const demoHost = c.env.DEMO_HOST?.trim().toLowerCase();
      if (demoHost && c.get("host") === demoHost) return c.redirect("/app/demo");
      return c.redirect("/app");
    }
    return c.html(
      landingPage(
        demoUrlFor(c.env, c.req.url, c.env.APP_ORIGIN),
        featureEnabled(c.env, "ACCOUNT_DELETION"),
      ),
    );
  });

  const forwardToBook = async (c: Context<AppEnv>) => {
    const tenantId = c.get("tenantId");
    if (!tenantId) return c.text("No book at this address", 404);
    const stub = c.env.BOOK.get(c.env.BOOK.idFromName(tenantId));
    return stub.fetch(c.req.raw);
  };
  app.all("/app", forwardToBook);
  app.all("/app/*", forwardToBook);

  const forwardToGateway = async (c: Context<AppEnv>) => {
    if (!c.env.MCP_GATEWAY) return c.text("MCP gateway is not configured", 503);
    const stub = c.env.MCP_GATEWAY.get(c.env.MCP_GATEWAY.idFromName("global"));
    return stub.fetch(c.req.raw);
  };
  const gatewayOnly = async (c: Context<AppEnv>) => {
    if (!c.get("gatewayHost")) {
      return c.text("MCP connectors are served at https://mcp.saldima.com/mcp", 404);
    }
    return forwardToGateway(c);
  };
  app.get("/mcp", (c) => {
    if (c.get("gatewayHost")) return forwardToGateway(c);
    if (c.get("tenantId")) {
      return c.text("MCP connectors are served at https://mcp.saldima.com/mcp", 404);
    }
    return c.html(
      mcpLandingPage(
        c.env.MCP_PUBLIC_URL ?? "https://mcp.saldima.com/mcp",
        demoUrlFor(c.env, c.req.url, c.env.APP_ORIGIN),
      ),
      200,
    );
  });
  app.all("/mcp", gatewayOnly);
  // Apple reads this from the site itself and follows no redirect. It must be
  // registered before the gateway-only `/.well-known/*` below.
  app.get("/.well-known/apple-app-site-association", (c) => {
    const file =
      c.get("tenantId") || c.get("gatewayHost")
        ? null
        : appleAppSiteAssociation(c.env.APPLE_TEAM_ID);
    if (!file) return c.text("Not found", 404);
    return c.body(file, 200, { "content-type": "application/json" });
  });
  app.get("/ios/callback", (c) => {
    if (c.get("tenantId")) return c.text("Not found", 404);
    return c.html(IOS_CALLBACK_PAGE, 200, {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
  });
  app.all("/oauth/*", gatewayOnly);
  app.all("/.well-known/*", gatewayOnly);

  return app;
}
