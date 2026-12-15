<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Competitive analysis

Two different lists came out of the marketing-page redesign research
(PR #215), and they answer different questions — this doc keeps them
separate rather than forcing one comparison table:

- **Direct competitors** (Wave, QuickBooks Online, Actual Budget): fight
  for the same customer, compared on price and features below.
- **Design/trust benchmarks** (Stripe, Linear, Mercury): not accounting
  software — fetched for *how they build trust and convert visitors*, not
  as rivals. Saldima has no customers, reviews, or case studies yet, so
  these shaped the honest version of that (a "trust strip" of real,
  verifiable facts) rather than anything to imitate on price or features.

All figures below were fetched live (WebFetch against each vendor's own
pricing/marketing page) on 2026-12-15, not recalled from training data —
check the vendor's page again before quoting a price externally, since
promos and tiers change.

## Direct competitors

| | **Saldima** | **Wave** | **QuickBooks Online** | **Actual Budget** |
| --- | --- | --- | --- | --- |
| Price | $5/mo or $50/yr, one plan, everything included | Free tier; Pro $19/mo ($190/yr) | Free tier; paid $19–$340/mo (promo), $38–$340 list | Free/donation; hosted sync via PikaPods a few $/mo |
| Accounting method | Real double-entry (GnuCash-compatible) | Single-entry-style bookkeeping under the hood | Full double-entry | Envelope budgeting — not double-entry |
| Data format / lock-in | Your file is GnuCash XML, exportable any time, even after cancelling | Proprietary; CSV/PDF export only | Proprietary; CSV/PDF/limited export | Open formats; self-hostable |
| Self-host option | Yes — AGPL-3.0, same code as the hosted service | No | No | Yes — this is the whole model |
| Invoicing / bills / A/R | Yes, included at $5/mo | Yes, included free | Yes, gated by tier | No — personal finance only |
| Bank sync | SimpleFIN (US/Canada), manual import (QIF/OFX/CSV/GnuCash) | Plaid, included | Plaid-based, included | GoCardless (EU/UK) or SimpleFIN (US/Canada) |
| AI assistant access | Native MCP connector (Claude, ChatGPT) — read/write your real book | No | Limited AI-assisted categorization on paid tiers | No |
| Payment processing fees | None (Saldima doesn't process payments) | 2.9–3.4% + $0.60/transaction | ACH $0.50/transaction beyond allotment; card processing separate | N/A |
| Target user | GnuCash users who want web/mobile without migrating; small businesses priced out of QuickBooks | Freelancers, very small businesses wanting free invoicing | Small-to-mid businesses, accountant-involved | Individuals/households budgeting, privacy-focused |

### Reading it honestly

- **Wave** is free and already does invoicing — Saldima doesn't out-feature
  it on breadth. The actual wedge is GnuCash compatibility itself: someone
  with years of GnuCash history gets a path to the web/mobile without a
  migration, which Wave can't offer. Outside that group, "why not just use
  free Wave" is a real, unanswered objection worth a dedicated FAQ/landing
  page (`docs/spec/GO-TO-MARKET.md` already lists "import from Wave" as a
  planned search page — this strengthens the case for shipping it).
- **QuickBooks Online** is the expensive incumbent GO-TO-MARKET.md already
  targets ("$24–59/month" pain point) — Saldima's $5/mo one-plan pricing
  is the whole pitch here, not features. QBO's AI-assisted categorization
  and anomaly detection (Plus/Advanced tiers) are real functionality gaps
  Saldima doesn't have; worth tracking if a customer asks, not worth
  matching feature-for-feature at this stage.
  Note QBO's teaser prices on its page are 3-month promotional rates —
  the list prices in the table are the real ongoing cost.
- **Actual Budget** isn't really competing for the same buyer — it's
  envelope budgeting for individuals, not double-entry accounting for a
  business. It matters here as the proof that "open-source, self-hostable,
  no customer logos, no big-name trust signals" is a viable positioning on
  its own, which is exactly the trust-strip approach PR #215 took instead
  of fabricating social proof Saldima doesn't have yet.
- **Not yet fetched live, worth doing before the next marketing pass**:
  Xero and Manager.io, both already named in `GO-TO-MARKET.md` but not
  re-verified in this round of research.

## Wave, in depth

Wave is the one competitor worth a dedicated page on the marketing site
(see "Fast follows" below), because the real differentiator against it
isn't price or features — it's structural. Facts below fetched live on
2026-12-15 from Wave's own About/Press pages and Trustpilot; the two
company pages disagree with each other, which is noted rather than
resolved in Wave's favor.

**Background**: Canadian, founded 2010, "backed by H&R Block" (Wave's own
About page states this relationship directly; the acquisition itself —
H&R Block buying Wave in 2019 for roughly $405M — is widely reported but
wasn't re-confirmed live against a primary source this round). Wave's
About page claims 5.9 million small business owners in the US/Canada have
used the product and $21B+ has moved through its payments/payroll since
2012; its own Press page instead says 350,000 small businesses use the
platform. That's too large a gap to be the same metric — treat the
smaller number as closer to real active scale.

**Business model**: the accounting and invoicing core is free because the
real revenue is payment processing (2.9–3.4% + $0.60/transaction) and
payroll ($25–40/mo add-on). Wave's free tier is a loss-leader for
take-rate revenue, not a product given away out of generosity — worth
saying plainly rather than implying anything sinister about it.

**What Trustpilot reviewers actually report** (3.0/5 TrustScore, 586
reviews, 49% 1-star / 34% 5-star, as of 2026-12-15 — link this page
directly wherever it's cited on the marketing site so a reader can check
it themselves rather than taking Saldima's word for it):

- Customer support is the single most frequent complaint — chatbots, no
  phone line, and Wave itself replies to only about 22% of negative
  reviews, typically more than a month later.
- Multiple reviewers report payouts or payments held for weeks with no
  explanation.
- Multiple reviewers report payment processing disabled or accounts
  restricted by a risk team with little notice and no clear appeal path.
- A smaller number report paid-upgrade or cancellation billing not taking
  effect as expected, 2FA/login failures, and at least one report of
  free-plan bank/card import being discontinued without notice.
- Positive reviews consistently praise the interface, invoicing, and
  receipt scanning — the product itself isn't the common complaint, the
  account/payment relationship is.

**The honest comparison to make from this**: Saldima never processes a
payment and never holds anyone's money, so there is no risk team, no
payout hold, and no account-freeze path to begin with — that's an
architectural fact, not a promise. It should be stated that way (what
Saldima structurally can't do) rather than as a claim about what happens
to any individual Wave customer. Any reference to the Trustpilot numbers
above should link straight to Trustpilot and attribute them to "reviewers
report," never flattened into an unqualified claim about Wave as a
company — this is a factual, sourced comparison, not an attack ad, and it
needs to stay defensible if anyone at Wave ever reads it.

## Design / conversion benchmarks (not competitors)

| | What it does well | Where it doesn't apply to Saldima |
| --- | --- | --- |
| **Stripe** | Trust logos placed immediately under the hero CTA, before any feature explanation; the same CTA repeated in header, hero, and closing section | Stripe has hundreds of thousands of real logos to show — Saldima has zero customers, so this pattern was adapted into the AGPL/verified-compatibility/no-tracking "trust strip" instead of a logo wall |
| **Linear** | One declarative H2 per feature, with a testimonial placed right next to the claim it supports | No real testimonials exist yet — this pattern is a fast-follow once there are any (see "Not yet done" below), not something to fake in the meantime |
| **Mercury** | A stats/security strip directly under the hero form; security/encryption gets its own dedicated page section | Directly reusable — Saldima's encryption section was already a dedicated block and stayed that way |

The FAQ-before-closing-CTA structure actually shipped was modeled on
**Wave** and **QuickBooks**, which both use it — that one's in the
competitor table above, not here, since it's a direct competitor's own
page pattern, not a cross-industry benchmark.

## Fast follows this analysis surfaces

- **In progress**: a dedicated, prominent `/compare/wave` page (owner asked
  for this to be prominent on the site, not just in this doc), built from
  the "Wave, in depth" section above — every Trustpilot figure linked to
  its source, every claim about Saldima something already shipped, no
  absolute claims about what happens to any individual Wave customer.
- A real "GnuCash vs QuickBooks" comparison/import guide — already planned
  in `GO-TO-MARKET.md`'s content calendar but not yet written; this doc
  gives it real, current competitor pricing to cite.
- Revisit the Linear-style testimonial-next-to-claim pattern once Saldima
  has its first real customer willing to be quoted — not before.
- Re-fetch Xero and Manager.io pricing/features to round out the
  competitor table above.
