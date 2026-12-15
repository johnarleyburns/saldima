// SPDX-License-Identifier: AGPL-3.0-only

import { designCss } from "./design.ts";
import { legalFooter } from "./legal.ts";

/**
 * The public, sourced `/compare/wave` page -- a real comparison against
 * Wave (waveapps.com), built from `docs/spec/competitive-analysis.md`'s
 * "Wave, in depth" section (every figure there was fetched live from
 * Wave's own About/Press pages and Trustpilot on 2026-12-15; re-check that
 * doc, and the pages it cites, before changing a number here). Served on
 * every host, logged out, same convention as `/guide`/`/terms`/`/privacy`
 * in `app.ts`.
 *
 * Ground rules this file follows (see the competitive-analysis doc's own
 * "honest comparison" note, and CLAUDE.md's no-fabrication discipline):
 * - Every claim about Saldima is something already shipped elsewhere in
 *   this codebase (see guide.ts, legal.ts, app.ts's own FAQ) -- nothing
 *   aspirational, no invented SLA or team size.
 * - Every claim about Wave is attributed and links straight to its real
 *   source (Trustpilot or Wave's own pages) so a reader can check it
 *   without taking Saldima's word for it, and is phrased as "reviewers
 *   report"/"Trustpilot reviews describe", never flattened into an
 *   unqualified claim about Wave as a company.
 * - This is a factual, sourced comparison, not an attack ad -- it has to
 *   stay defensible if anyone at Wave ever reads it.
 */

const COMPARE_CSS = `
.compare table { width: 100%; border-collapse: collapse; font-size: .95rem; margin-top: 1.5rem; }
.compare th, .compare td { text-align: left; vertical-align: top; padding: .6rem .7rem; border-bottom: 1px solid var(--border); }
.compare th { color: var(--muted); font-weight: 650; }
.compare ul.sourced { margin: 1.25rem 0; padding-left: 1.3rem; max-width: 42rem; }
.compare ul.sourced li { margin: .5rem 0; }
.compare .source-note { margin-top: 1rem; }
`;

export function compareWavePage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Saldima vs. Wave: a sourced comparison — Saldima</title>
<meta name="description" content="A real, sourced comparison of Saldima and Wave: price and business model side by side, what Wave's own Trustpilot page shows, and the architectural difference in who holds your money. Every figure linked to its source.">
<style>${designCss}${COMPARE_CSS}</style></head>
<body>
<header class="appbar"><a class="brand" href="/">Saldima</a><nav><a href="/guide">Guide</a><a href="/signin">Sign in</a><a href="/signup">Start</a><a href="https://github.com/johnarleyburns/saldima">Source</a></nav></header>
<main class="compare">

<section class="hero">
<span class="eyebrow">Compare</span>
<h1>Saldima vs. Wave</h1>
<p class="lede">Wave is free, well-known, and genuinely good at invoicing -- this isn't a feature-for-feature attack on it. Saldima is hosted, double-entry accounting that's compatible with GnuCash, priced at $5 a month; this page is a real, sourced look at price, business model and what Wave's own pages and its own Trustpilot reviews say, with a link to every source below so you can check each one yourself rather than take Saldima's word for it.</p>
</section>

<section class="marketing" id="price">
<h2>Price and business model</h2>
<p class="section-lede">Wave's accounting and invoicing core is free. Saldima's is $5 a month. The real difference is how each one makes money.</p>
<table>
<thead><tr><th></th><th>Saldima</th><th>Wave</th></tr></thead>
<tbody>
<tr><td>Price</td><td>$5/mo or $50/yr, one plan, every feature included</td><td>Free tier; Pro plan $19/mo ($190/yr)</td></tr>
<tr><td>How it makes money</td><td>The flat subscription above -- nothing else</td><td>Payment processing (2.9–3.4% + $0.60/transaction) and a payroll add-on ($25–40/mo), per <a href="https://www.waveapps.com/about">Wave's own About page</a></td></tr>
<tr><td>Payment processing</td><td>None -- Saldima doesn't process payments for you</td><td>Built in, and the real source of Wave's revenue</td></tr>
<tr><td>Who can hold your money</td><td>No one -- that system doesn't exist in Saldima</td><td>Wave, for any payment it processes on your behalf</td></tr>
<tr><td>Your data, out again</td><td>A real, lossless .gnucash file, any time, even after cancelling</td><td>Proprietary; CSV/PDF export only</td></tr>
<tr><td>Self-host option</td><td>Yes -- AGPL-3.0-only, the same code as the hosted service</td><td>No</td></tr>
</tbody>
</table>
<p class="muted source-note">Wave's own prices and business-model statement are from <a href="https://www.waveapps.com/about">waveapps.com/about</a>, fetched live; check that page directly before quoting a price externally, since promos and tiers change.</p>
</section>

<section class="marketing" id="architecture">
<h2>The architectural difference</h2>
<p class="section-lede">Saldima's own design never processes a payment and never holds a customer's money. There is no risk team, no payout hold, and no account-freeze mechanism anywhere in Saldima's architecture, because that whole system simply doesn't exist here to begin with -- that's a fact about what Saldima's code does and doesn't do, not a promise about what might happen to any individual Wave customer.</p>
<p>Contrast that with Wave's own stated business model: <a href="https://www.waveapps.com/about">Wave's About page</a> says plainly that the accounting and invoicing core is free because the real revenue comes from payment processing and payroll. That's a loss-leader model, not a secret one -- Wave states it itself. It also means Wave is, structurally, in the business of holding and moving its customers' money in a way Saldima's architecture isn't.</p>
<p>Wave's own pages don't agree with each other on scale, either: its <a href="https://www.waveapps.com/about">About page</a> says 5.9 million small business owners in the US and Canada have used Wave since 2012, with more than $21B moved through its payments and payroll products; its own <a href="https://www.waveapps.com/press">Press page</a> instead puts current usage at 350,000 small businesses. That's too large a gap to be the same metric -- a discrepancy on Wave's own site, noted here rather than resolved in Wave's favor.</p>
</section>

<section class="marketing" id="support">
<h2>What Trustpilot reviewers report about Wave</h2>
<p class="section-lede">As of 2026-12-15, <a href="https://www.trustpilot.com/review/waveapps.com">Wave's own Trustpilot page</a> shows a 3.0 out of 5 TrustScore across 586 reviews, with 49% 1-star and 34% 5-star. Reading the reviews there, a few themes repeat -- every one of them is something reviewers describe on that page, not a claim Saldima is making about Wave as a company:</p>
<ul class="sourced">
<li>Customer support is the single most frequent complaint reviewers raise -- chatbots, no phone line, and, per the same Trustpilot page, Wave itself replying to only about 22% of negative reviews, typically more than a month later.</li>
<li>Multiple reviewers report a payout or payment held for weeks with no explanation.</li>
<li>Multiple reviewers report payment processing disabled, or an account restricted by a risk team, with little notice and no clear appeal path.</li>
<li>A smaller number of reviewers report a paid-upgrade or cancellation charge not taking effect as expected, login or two-factor failures, and at least one report of free-plan bank/card import being discontinued without notice.</li>
<li>The same reviews consistently praise the interface, invoicing and receipt scanning -- the product itself doesn't read as the common complaint there; the account and payment relationship does.</li>
</ul>
<p class="muted source-note">Source for every figure and theme above: <a href="https://www.trustpilot.com/review/waveapps.com">trustpilot.com/review/waveapps.com</a>. Check it yourself -- Trustpilot scores and review mixes change over time.</p>
</section>

<section class="marketing" id="ai-connector">
<h2>An AI connector you can actually use</h2>
<p class="section-lede">Wave has no AI connector of its own -- not even an unofficial first-party one. The real Wave GitHub organization, <a href="https://github.com/waveapps">github.com/waveapps</a>, has zero public repositories as of 2026-12-15; the only "Wave MCP" projects that exist are unofficial, third-party servers individual developers built on their own, not anything Wave builds, supports or hosts.</p>
<p>Saldima's AI connector is real and already shipped: open <strong>Connect AI</strong> in the menu once you're signed in, and add Saldima to Claude, ChatGPT or another MCP-compatible assistant by pasting one URL -- a hosted, OAuth-gated remote connector you approve and can revoke, with no local server to run, free on every plan.</p>
<p class="muted">For context: even QuickBooks/Intuit's own MCP server, <a href="https://github.com/intuit/quickbooks-online-mcp-server">github.com/intuit/quickbooks-online-mcp-server</a>, isn't a hosted connector either -- it's source code you'd clone and run yourself as a local subprocess, after registering your own app in the Intuit Developer Portal and standing up a public HTTPS callback. There's no URL an end user just pastes into Claude or ChatGPT's settings. This page is about Wave, not QuickBooks, but it's a useful data point for "who actually has an AI connector you can just use."</p>
</section>

<section class="marketing" id="already-true">
<h2>What's already true about Saldima today</h2>
<p class="section-lede">Not promises -- things already shipped, today, that you can go verify in the app or the source itself:</p>
<ul class="sourced">
<li>Real email support at contact@parso.guru -- a real person reads it, not a chatbot or ticket queue.</li>
<li>A real, lossless .gnucash export, available any time -- even mid-dispute, even after cancelling.</li>
<li>AGPL-3.0-only self-host option: the entire source is public, and you can run the exact same code yourself for free.</li>
<li>No payment processing, period -- there's nothing here to hold, freeze, or take a cut of.</li>
</ul>
</section>

<section class="marketing">
<h2>Bring your own judgment -- and your own file</h2>
<p class="section-lede">Saldima doesn't out-feature free Wave on breadth, and isn't trying to here. If you already have years of GnuCash history, or you'd rather know upfront exactly how a tool makes its money, this is the honest comparison. Start a book, or read the sources above and decide for yourself.</p>
<a class="cta" href="/signup">Start your book — $5/month</a>
<a class="cta secondary" href="/guide">Read the getting-started guide</a>
</section>

</main>
${legalFooter()}
</body></html>`;
}
