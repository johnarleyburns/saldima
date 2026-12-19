<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Go-to-market

Win customers through free and nearly-free channels first: GnuCash's own
community, search, and AI-assistant answers. At $5/month (or $50/year) a
customer is worth about $100 over two years, so paid ads at typical click
prices don't pay back; keep them to small, capped tests after organic
conversion data exists.

## Positioning (current redesign)

**"Your GnuCash books, in any browser and on your phone — and answerable in
ChatGPT and Claude. $5 a month. Download your file any time."**

The live marketing site at `https://saldima.com` leads with:

- a live one-click demo at `https://demo.saldima.com` (plus a "Try the demo
  book" button on the universal MCP sign-in page at `https://mcp.saldima.com`);
- real screenshots of the actual app, a real-screenshot `/guide`, and an
  honest `/compare/wave` page;
- the universal MCP connector at `https://mcp.saldima.com/mcp`, with public
  docs at `https://saldima.com/mcp` and `/llms.txt`;
- automatic encrypted backups: 30 recent versions per company for rollback,
  daily rotating copies kept 30 days, and a separate write-only monthly
  archive kept indefinitely;
- lossless `.gnucash` import/export, no lock-in, AGPL-3.0-only self-hosting,
  no analytics/ads/trackers, and $5/month or $50/year (all payments final;
  cancel any time without data deletion).

| Segment | Pain | Why Saldima | Where they are |
| --- | --- | --- | --- |
| Existing GnuCash users | No official web or mobile version; GnuCash isn't available in any form on Apple phones or tablets | Same file, both ways; nothing to migrate; AI questions over the same books | r/GnuCash, the gnucash-user mailing list, searches like "gnucash online", "gnucash MCP" |
| Small businesses and sole traders | Hosted double-entry accounting with invoicing costs $24–59/month | Real double-entry accounting with customer invoices and A/R accounts for $5 (invoice-payment application and aging reports are not built yet), plus a universal Claude/ChatGPT connector | Searches for cheap QuickBooks/Xero alternatives; r/smallbusiness; self-hosted communities |
| Small insurance agencies | Premium trust accounting and commission tracking in generic tools | Insurance-agency starter chart of accounts, at $5 (no dedicated trust-balance or commission report yet) | State agent associations, agency-owner groups, your own network |

Audience size: GnuCash shows about 8,400 downloads a week on SourceForge alone,
roughly 400,000 a year. If just 0.1% of a year's downloaders subscribed, that's
about 400 customers from one source.

Sources: [GnuCash FAQ (iOS)](https://lists.gnucash.org/wiki/FAQ) · [SourceForge finance listing](https://sourceforge.net/projects/gmoney) · [Akaunting pricing](https://toolradar.com/tools/akaunting/pricing) · [Manager.io Cloud](https://manager.io/cloud-edition).

## Channels, ranked

What a customer is worth sets the ceiling: about $49 net a year, call it $100
over two years, so spend no more than about $30 to win one.

| Channel | Cost | Likely cost per customer | Verdict |
| --- | --- | --- | --- |
| AI directories: Claude Connectors Directory, ChatGPT/Codex Plugins Directory, Official MCP Registry | Your time | \~$0 | Primary wedge: be discoverable where bookkeeping questions already happen. Submit via the checklist in `docs/plans/MCP-GTM.md`. |
| Community launch: r/GnuCash, gnucash-user list, Show HN, r/selfhosted, Product Hunt | Your time | \~$0 | Run alongside directory review. Lead with the free, open-source self-host version; hosted is the convenience option. Use the live demo and a short video. |
| Search content: "GnuCash online", "GnuCash on iPhone", "GnuCash web", "GnuCash MCP", "ask Claude/ChatGPT about my GnuCash books", how-to and migration guides, an insurance-agency guide | Your time | \~$0, but takes 3–9 months | Main long-term channel. |
| AI assistant answers (ChatGPT, Claude, Perplexity recommending you) | Your time | \~$0 | Clear docs, comparison pages, `/llms.txt`, public repo, universal MCP docs. The only way to show up in Claude, which carries no ads. |
| ChatGPT ads | $3–5 per click, or $25–60 per 1,000 views; self-serve, no minimum | \~$150–500 at 1–2% of clicks paying | Small capped test only, on high-intent prompts, after organic conversion data. |
| Google Search ads, long-tail GnuCash terms only | Average click across industries $5.42 | \~$270+ at 2% paying | Small capped test only. |
| Google ads on broad "accounting software" terms | Accounting searches often $8–21 a click | Far above what a customer is worth | Don't. |

**Claude:** Anthropic keeps Claude ad-free, so being the best-documented answer
is the strategy. **ChatGPT:** ads are self-serve with cost-per-click bidding,
so a $100–200 test is cheap once organic conversion is known.

Sources: [Claude is a space to think](https://www.anthropic.com/news/claude-is-a-space-to-think) · [New ways to buy ChatGPT ads](https://openai.com/index/new-ways-to-buy-chatgpt-ads) · [ChatGPT ads cost guide](https://stacker.com/stories/business-economy/how-much-do-chatgpt-ads-cost-2026-pricing-guide) · [Google Ads benchmarks 2026](https://wordstream.com/blog/2026-google-ads-benchmarks) · [Accounting keyword costs](https://my-cpe.com/blogs/accounting-keyword-costs).

## Funnel: what to expect

Expect roughly 1–3% of website visitors to become paying customers, more for
people who arrive searching for GnuCash. Saldima is paid up front with no
refunds (all payments final), with a live demo before buying, so conversion
depends on the website/demo making the product's value obvious before checkout.
The two numbers to watch from launch: visitors who open the demo or start
checkout, and subscription retention.

Industry benchmarks: with a credit card required, about 2% of visitors start a
trial and about 50% of those pay; visitors arriving from a search for the
product convert much better (5–15% start a trial vs 2–5% from paid-ad landing
pages).

| Scenario | Monthly visitors | Visitors who pay | New customers a month | Months to 100 | Months to 1,000 |
| --- | --- | --- | --- | --- | --- |
| Slow: community launch only | 1,000 | 1% | 10 | \~10 | Not reached without new channels |
| Base: community + search content from month 6 | 3,000 | 2% | 60 | \~2 | \~17 |
| Strong: search content + word of mouth | 8,000 | 3% | 240 | Under 1 | \~4–5 |

These are estimates before churn, to be replaced by real numbers in the first
60 days.

Sources: [B2B SaaS funnel benchmarks](https://www.poweredbysearch.com/learn/b2b-saas-funnel-conversion-benchmarks/) · [SaaS website analytics benchmarks 2026](https://www.getsleek.io/blog/saas-website-analytics-benchmarks-2026/) · [ChartMogul conversion report](https://chartmogul.com/reports/saas-conversion-report/).

## Budget and launch plan

Spend nothing on ads until the site has converted real visitors for a month;
then cap paid tests at $300/month and keep only channels that win customers for
under about $30–60 each.

1. **Pre-submission:** finish live Stripe, OpenAI challenge token, attorney
   review of `/terms`/`/privacy`, and a real owner test of the universal MCP
   connector in Claude and ChatGPT/Codex. Keep the live demo and reviewer demo
   tenants populated with synthetic sample data.
2. **Submit in parallel:** Claude Connectors Directory, OpenAI
   ChatGPT/Codex Plugins Directory, Official MCP Registry; then secondary
   directories (Smithery/Glama/mcp.so/PulseMCP). Use the universal
   `https://mcp.saldima.com/mcp` URL everywhere.
3. **Launch week:** Show HN, r/GnuCash, gnucash-user, r/selfhosted and Product
   Hunt on consecutive days, each leading with the free self-host version and
   linking to the live demo. Publish "How I put my GnuCash books on my phone —
   and in ChatGPT/Claude".
4. **Days 1–30:** publish 10 search pages (GnuCash online, on iPhone, on iPad,
   on Chromebook, web vs desktop, MCP connectors, import from QuickBooks, from
   Wave, for small business, for insurance agencies, self-host guide). Answer
   every comment and email personally.
5. **Days 31–60:** run two capped tests, $150 each: ChatGPT ads on
   cost-per-click (GnuCash on mobile, cheap QuickBooks alternatives) and Google
   ads on long-tail GnuCash terms. Stop any test whose cost per paying customer
   passes $60.
6. **Days 61–90:** publish your agency's case study and the agency starter
   template; contact two or three state agent associations; add a referral
   offer of one free month for each paying referral.

## Domain and production surface

The product is **Saldima** at `saldima.com`, registered at Cloudflare Registrar.

| Rule | Why |
| --- | --- |
| Exact-match .com, registered at Cloudflare Registrar | Trust, email deliverability, at-cost renewals |
| Nothing with "gnucash" in it | It's GnuCash's name; the GnuCash FAQ already warns about an app that misappropriated its name and logo |
| No "-flare" or "cash-" names in accounting | Flare Accounting already sells accounting software; finance classes are full of "Cashflow" marks |
| Avoid `.cash` | Renewals run about $35–80 a year against about $10 for a .com |

Layout now live: marketing site at the apex `saldima.com` (and `www`);
customer books at `<name>.saldima.com` (no `-dev` suffix for new signups);
existing book hosts preserved via the wildcard route; universal MCP at
`mcp.saldima.com/mcp`; isolated public demo at `demo.saldima.com` and reviewer
demo at `reviewer-demo.saldima.com`. User-owned custom domains are deferred
until demand proves them necessary.

Sources: [Cloudflare Registrar](https://developers.cloudflare.com/registrar/llms-full.txt) · [.cash pricing (OVH)](https://www.ovhcloud.com/en/domains/tld/cash/) · [.cash pricing (IONOS)](https://www.ionos.com/domains/tld/cash-domain).
