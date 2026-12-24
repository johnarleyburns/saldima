// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { FakeEmail } from "../../../packages/testkit/src/email/fake-email.ts";
import { InMemoryKeyValueStore } from "../../../packages/testkit/src/storage/memory-kv.ts";
import { signStripeWebhook } from "../../../packages/testkit/src/stripe/fake-stripe.ts";
import { createApp } from "./app.ts";
import { indexEmailForHost } from "./email-lookup.ts";

function env(kv = new InMemoryKeyValueStore()) {
  return { KV: kv, R2: {} as never, BOOK: {} as never };
}

/** The one QuickBooks Online fact every export surface must state accurately. */
const QBO_COA_FACT =
  "QuickBooks Online's own Import Data screen can bring in the chart of accounts";

describe("tenant resolution before routing", () => {
  it("gives alice and bob separate tenants", async () => {
    const app = createApp();
    const kv = new InMemoryKeyValueStore();
    const alice = await app.request("http://alice.localhost/health", {}, env(kv));
    const bob = await app.request("http://bob.localhost/health", {}, env(kv));
    expect(alice.status).toBe(200);
    expect(bob.status).toBe(200);
    const aliceBody = (await alice.json()) as { tenant: string };
    const bobBody = (await bob.json()) as { tenant: string };
    expect(aliceBody.tenant).toBe("tenant-alice");
    expect(bobBody.tenant).toBe("tenant-bob");
    expect(aliceBody.tenant).not.toBe(bobBody.tenant);
  });

  it("remembers the hostname mapping after the first request", async () => {
    const app = createApp();
    const kv = new InMemoryKeyValueStore();
    await app.request("http://alice.localhost/health", {}, env(kv));
    expect(kv.values.get("host:alice.localhost")).toBe("tenant-alice");
    await app.request("http://alice.localhost/app", {}, env(kv));
    expect(kv.values.size).toBe(1);
  });

  it("serves the apex as marketing, not as a tenant", async () => {
    const app = createApp();
    const response = await app.request("http://localhost/", {}, env());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Saldima");
    const health = await app.request("http://localhost/health", {}, env());
    expect(await health.json()).toEqual({
      ok: true,
      tenant: null,
      host: "localhost",
    });
  });

  it("serves the production and staging apexes as marketing", async () => {
    const app = createApp();
    for (const host of [
      "saldima.com",
      "www.saldima.com",
      "stage.saldima.com",
      "dev.saldima.com",
    ]) {
      const response = await app.request(`http://${host}/health`, {}, env());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, tenant: null, host });
    }
  });

  it("routes a custom hostname through KV", async () => {
    const app = createApp();
    const kv = new InMemoryKeyValueStore();
    await kv.put("host:books.acme.test", "tenant-acme");
    const response = await app.request("http://books.acme.test/health", {}, env(kv));
    expect(await response.json()).toMatchObject({ tenant: "tenant-acme" });
  });

  it("404s an unknown hostname before any tenant route runs", async () => {
    const app = createApp();
    const response = await app.request("http://nobody.test/health", {}, env());
    expect(response.status).toBe(404);
    expect(await response.text()).toContain("No book");
  });

  it("404s unsafe local subdomains", async () => {
    const app = createApp();
    const response = await app.request("http://bad_host.localhost/health", {}, env());
    expect(response.status).toBe(404);
  });

  it("forwards /app requests to the tenant Book object", async () => {
    const app = createApp();
    let tenant = "";
    const response = await app.request(
      "http://alice.localhost/app/login",
      {},
      {
        KV: new InMemoryKeyValueStore(),
        R2: {} as never,
        BOOK: {
          idFromName(name: string) {
            tenant = name;
            return name;
          },
          get() {
            return {
              async fetch(request: Request) {
                return new Response(new URL(request.url).pathname);
              },
            };
          },
        },
      },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("/app/login");
    expect(tenant).toBe("tenant-alice");
  });

  it("sends a tenant root straight to its book, never the marketing page", async () => {
    const app = createApp();
    const response = await app.request("http://alice.localhost/", {}, env());
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/app");
  });
});

// book.ts (#178) already gives /app, /oauth and /mcp their own anti-framing
// CSP; this app.ts has had none of its own until now -- the public
// landing/signup/signin/billing pages this Worker renders itself.
describe("security headers on this Worker's own pages", () => {
  it.each([
    ["http://localhost/", 200],
    ["http://localhost/health", 200],
    ["http://localhost/signup", 200],
    ["http://localhost/signin", 200],
    ["http://localhost/nope-not-a-route", 404],
  ])("sets a real CSP and nosniff on %s", async (url, status) => {
    const app = createApp();
    const response = await app.request(url, {}, env());
    expect(response.status).toBe(status);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    const csp = response.headers.get("content-security-policy");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain("img-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("never stacks a second Content-Security-Policy on top of a forwarded /app response", async () => {
    const app = createApp();
    const response = await app.request(
      "http://alice.localhost/app/login",
      {},
      {
        KV: new InMemoryKeyValueStore(),
        R2: {} as never,
        BOOK: {
          idFromName: (name: string) => name,
          get: () => ({
            async fetch() {
              // Mirrors book.ts's own, narrower anti-framing header, not
              // app.ts's public-page CSP -- proves app.ts left it alone.
              return new Response("book", {
                headers: { "Content-Security-Policy": "frame-ancestors 'none'" },
              });
            },
          }),
        },
      },
    );
    expect(response.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'none'",
    );
    expect(response.headers.get("x-content-type-options")).toBeNull();
  });
});

describe("Terms of Service and Privacy Policy", () => {
  it.each([
    ["http://localhost/terms", "Terms of Service"],
    ["http://localhost/privacy", "Privacy Policy"],
    // Also served on every book's own host, for the signed-in app's footer.
    ["http://alice.localhost/terms", "Terms of Service"],
    ["http://alice.localhost/privacy", "Privacy Policy"],
  ])("serves %s as a real, finalized page with no draft banner", async (url, title) => {
    const response = await createApp().request(url, {}, env());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    const html = await response.text();
    expect(html).toContain(`<h1>${title}</h1>`);
    // The owner removed the draft banner directly, on the basis of the
    // real facts they supplied (not an actual attorney review).
    expect(html).not.toContain("Draft &mdash; pending legal review.");
    expect(html).not.toContain("draft-banner");
    expect(html).not.toContain("<script");
    expect(html).toContain('href="https://github.com/johnarleyburns/saldima"');
  });

  it("states the real operating entity, governing law/venue, refund policy, minimum age and finalized warranty/liability terms with no visible placeholders", async () => {
    const terms = await (
      await createApp().request("http://localhost/terms", {}, env())
    ).text();
    expect(terms).toContain("John Arley Burns");
    expect(terms).toContain("a sole proprietor");
    expect(terms).toContain("5606 Hazen St, Houston, TX 77081, USA");
    expect(terms).not.toContain("ArleyXu Financial Services");
    expect(terms).toContain("laws of the State of Texas");
    expect(terms).toContain("Harris County, Texas");
    expect(terms).toContain("Southern District of Texas, Houston Division");
    expect(terms).toContain("All payments are final");
    expect(terms).toContain("at least 18 years old");
    expect(terms).toContain(
      "provided &ldquo;as is&rdquo; and &ldquo;as available,&rdquo;",
    );
    expect(terms).toContain("disclaim all implied warranties");
    expect(terms).toContain("twelve (12) months immediately before");
    expect(terms).toContain("fifty US dollars (US$50)");
    expect(terms).toContain("Settings &rarr; Billing &rarr; Manage billing");
    expect(terms).toContain("Nothing is deleted when a subscription ends");
    expect(terms).not.toContain("owner-input");
    expect(terms).not.toContain("[owner and lawyer");
  });

  it("states the real data practices: encryption, the zero-knowledge distinction, third parties, retention and no visible placeholders", async () => {
    const privacy = await (
      await createApp().request("http://localhost/privacy", {}, env())
    ).text();
    for (const fact of [
      "No analytics, no ads, no trackers.",
      "AES-256-GCM",
      "HKDF-SHA256",
      "Not zero-knowledge for everyday use",
      "Backup vault: genuinely zero-knowledge.",
      "600,000 iterations",
      "Cloudflare",
      "Stripe",
      "SimpleFIN Bridge",
      "Our email provider",
      "the 30 most recent versions of each company are kept",
      "The audit log is append-only and kept indefinitely",
      "There's no self-service way to delete a whole account yet.",
      "an EU-only storage option is planned but not available yet",
      "AGPL-3.0-only",
      "we'll complete a deletion request within 30 days",
      "We keep your data for seven years after your account becomes inactive",
      "Our production email provider is Zoho Mail (Zoho Corporation)",
      "Cloudflare Workers Logs for up to seven days",
      "the CCPA/CPRA gives you the right",
      "the GDPR as adopted locally gives you the right",
      "contact@parso.guru",
    ]) {
      expect(privacy, fact).toContain(fact);
    }
    expect(privacy).not.toContain("owner-input");
    expect(privacy).not.toContain("[owner to");
  });
});

describe("the logged-out marketing page", () => {
  it("states positioning, pricing, zero lock-in, encryption and the real GnuCash/parso.guru links", async () => {
    const app = createApp();
    const response = await app.request("http://localhost/", {}, env());
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Compatible with GnuCash");
    expect(html).toContain("$5");
    expect(html).toContain("$50");
    expect(html).toContain("Zero lock-in");
    expect(html).toContain("encrypted at rest");
    expect(html).toContain("https://www.gnucash.org");
    expect(html).toContain("https://parso.guru");
    expect(html).toContain("Connect Claude, ChatGPT or Gemini");
    expect(html).toContain("Automatic backups — and more than one copy");
    expect(html).toContain("a separate rotating backup bucket kept for 30 days");
    expect(html).toContain(
      "a separate write-only archive bucket retained indefinitely",
    );
    expect(html).toContain("Are my books backed up?");
    expect(html).toContain("/signup");
    expect(html).toContain("/signin");
  });

  it("points to Connect AI where the app really puts it: its own menu, not under Settings", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    expect(html).not.toContain("Settings → Connect AI");
    expect(html).toContain("open <strong>Connect AI</strong> in the menu");
  });

  it("names parso.guru as Saldima's creator, not just the team that runs it", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    expect(html).toMatch(
      /Saldima is created and run by.*<a href="https:\/\/parso\.guru">parso\.guru<\/a>/,
    );
    expect(html).toMatch(/Created by <a href="https:\/\/parso\.guru">parso\.guru<\/a>/);
  });

  it("serves every product screenshot self-hosted under /screenshots/, never hotlinked", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    const srcs = [...html.matchAll(/<img[^>]+src="([^"]+)"/g)].map((match) => match[1]);
    expect(srcs.length).toBeGreaterThanOrEqual(8); // 4 pages x desktop + mobile
    for (const src of srcs) expect(src).toMatch(/^\/screenshots\/[\w-]+\.png$/);
  });

  it("loads no executable script, third-party font or analytics/ad tag -- its one <script> is inline JSON-LD data, not code", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    // Exactly one <script> tag on the whole page, and it must be the
    // inline structured-data block (data, never fetched or executed), not
    // an executable script: no `src` attribute, and its type is the JSON-LD
    // MIME type, not "text/javascript" or no type at all (the default for
    // a real executable script).
    const scriptTags = [...html.matchAll(/<script\b[^>]*>/gi)];
    expect(scriptTags).toHaveLength(1);
    expect(scriptTags[0]?.[0]).toContain('type="application/ld+json"');
    expect(scriptTags[0]?.[0]).not.toMatch(/\bsrc=/);
    expect(html).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com/i);
    expect(html).not.toMatch(
      /googletagmanager|google-analytics|gtag\(|plausible\.io|cdn\.segment|doubleclick/i,
    );
    // Every external link is one of the few real, owner-approved destinations
    // ("https://saldima.com/" is this Worker's own canonical self-link, not
    // a third party).
    const hrefs = [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map(
      (match) => match[1],
    );
    const allowed = [
      "https://github.com/johnarleyburns/saldima",
      "https://www.gnucash.org",
      "https://parso.guru",
      "https://saldima.com/",
    ];
    for (const href of hrefs) expect(allowed).toContain(href);
  });

  it("keeps the AGPL source offer in the footer", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    expect(html).toContain("AGPL-3.0-only");
    expect(html).toContain("github.com/johnarleyburns/saldima");
  });

  it("has real technical SEO: a canonical link, Open Graph and Twitter Card tags, all pointing at the real self-hosted screenshot (not an invented share image)", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    expect(html).toContain('<link rel="canonical" href="https://saldima.com/">');
    expect(html).toContain('<meta property="og:type" content="website">');
    expect(html).toContain('<meta property="og:site_name" content="Saldima">');
    expect(html).toContain('<meta property="og:url" content="https://saldima.com/">');
    expect(html).toContain(
      '<meta property="og:image" content="https://saldima.com/screenshots/accounts-desktop.png">',
    );
    expect(html).toMatch(/<meta property="og:title" content="[^"]*Saldima[^"]*">/);
    expect(html).toMatch(/<meta property="og:description" content="[^"]+">/);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(html).toContain(
      '<meta name="twitter:image" content="https://saldima.com/screenshots/accounts-desktop.png">',
    );
    // The share image's alt text is the real, already fact-checked caption
    // for that screenshot (PRODUCT_SHOTS), not an invented description.
    expect(html).toContain(
      '<meta property="og:image:alt" content="The Accounts page listing a chart of accounts with balances">',
    );
  });

  it("carries real JSON-LD structured data (SoftwareApplication + Organization) with only verified values -- no fabricated ratings or review counts", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    const match = html.match(
      /<script type="application\/ld\+json">([\s\S]+?)<\/script>/,
    );
    expect(match).not.toBeNull();
    const data = JSON.parse(match?.[1] ?? "null") as {
      "@graph": Array<Record<string, unknown>>;
    };
    const nodes = data["@graph"];
    const org = nodes.find((n) => n["@type"] === "Organization");
    const app_ = nodes.find((n) => n["@type"] === "SoftwareApplication");
    expect(org).toMatchObject({ name: "parso.guru", url: "https://parso.guru" });
    expect(app_).toMatchObject({
      name: "Saldima",
      url: "https://saldima.com/",
      applicationCategory: "FinanceApplication",
    });
    // Real, already-displayed prices ($5/mo, $50/yr) -- nothing invented.
    const offers = app_?.offers as Array<{ price: string; priceCurrency: string }>;
    const prices = offers.map((o) => o.price).sort();
    expect(prices).toEqual(["5.00", "50.00"]);
    for (const offer of offers) expect(offer.priceCurrency).toBe("USD");
    // No fabricated social proof anywhere in the structured data: this is a
    // real, solo, pre-launch product with no real customers yet.
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("aggregateRating");
    expect(serialized).not.toContain("review");
    expect(serialized).not.toContain("ratingValue");
  });

  it("states a real, honest FAQ grounded in already-verified facts (compatibility, cancellation, encryption, pricing, self-hosting, tracking)", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    expect(html).toContain("Frequently asked questions");
    expect(html).toContain("Is this really compatible with GnuCash?");
    expect(html).toContain("What happens if I cancel?");
    expect(html).toContain("Is my data really encrypted?");
    // Same real facts the already-shipped Terms/Privacy pages state --
    // never a new, unverified claim invented just for this FAQ.
    expect(html).toContain("AES-256-GCM");
    expect(html).toContain("not zero-knowledge for everyday use");
    expect(html).toContain("Settings → Billing → Manage billing");
    expect(html).toContain("AGPL-3.0-only");
    expect(html).toContain("No analytics, no ads, no trackers");
    // The honest, direct counter-positioning to support complaints about
    // competitors (Wave specifically is named only on the dedicated
    // /compare/wave page, not here): a real support channel exists, and
    // the FAQ says so plainly, without naming Wave in the general FAQ.
    expect(html).toContain("Is there real customer support?");
    expect(html).toContain("contact@parso.guru");
    expect(html).toMatch(/[Ee]mail support/);
    const supportAnswerIndex = html.indexOf("Is there real customer support?");
    const supportAnswer = html.slice(supportAnswerIndex, supportAnswerIndex + 300);
    expect(supportAnswer).not.toContain("Wave");
  });

  it("links prominently to the sourced Wave comparison page, without burying it", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    expect(html).toContain('<a class="cta secondary" href="/compare/wave">');
    expect(html).toContain("Thinking about Wave instead?");
  });

  it("states the real QuickBooks/Excel export and Schedule C/E facts, with the honest QuickBooks Online caveat and the tax-advice disclaimer", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    expect(html).toContain(
      "Can I export to QuickBooks, or to Excel, for my accountant, tax professional or auditor?",
    );
    // QuickBooks Online's own Import Data screen does import a chart of
    // accounts, so the copy must say so; the journal-entries download is
    // shaped for third-party importer tools, never a one-click QBO feature.
    expect(html).toContain(QBO_COA_FACT);
    expect(html).not.toContain("no built-in bulk import of its own for either");
    // Only the Transaction Report (general ledger) and Schedule C/E export to
    // CSV/Excel -- never claim every report does.
    expect(html).not.toContain("Every report also exports to CSV and Excel");
    expect(html).toContain(
      "The general ledger (Transaction Report) and the Schedule C/E reports export to CSV and Excel",
    );
    expect(html).toMatch(/SaasAnt Transactions/);
    expect(html).toMatch(/Rightworks Transaction Pro/);
    expect(html).toContain('not a one-click "import into QuickBooks Online" button');
    expect(html).toContain(
      "Does Saldima help with my taxes, like Schedule C or Schedule E?",
    );
    expect(html).toContain("Qualified Joint Venture");
    expect(html).toContain("it is not tax advice and Saldima is not a tax preparer");
    expect(html).toContain("FreeTaxUSA");
  });

  it("nests FAQ questions as real <h3> headings under the FAQ's own <h2>, and keeps exactly one <h1> on the page", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    expect([...html.matchAll(/<h1[ >]/g)]).toHaveLength(1);
    const faqHeadingIndex = html.indexOf("<h2>Frequently asked questions</h2>");
    expect(faqHeadingIndex).toBeGreaterThan(-1);
    const nextH2Index = html.indexOf("<h2>", faqHeadingIndex + 1);
    const faqSection =
      nextH2Index > -1
        ? html.slice(faqHeadingIndex, nextH2Index)
        : html.slice(faqHeadingIndex);
    const h3Count = [...faqSection.matchAll(/<h3>/g)].length;
    expect(h3Count).toBeGreaterThanOrEqual(6);
  });

  it("gives every image on the page real, non-empty alt text", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    const imgTags = [...html.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]);
    expect(imgTags.length).toBeGreaterThan(0);
    for (const tag of imgTags) {
      const alt = tag.match(/alt="([^"]*)"/);
      expect(alt?.[1]).toBeTruthy();
    }
  });

  it("surfaces real, already-verified credibility signals (open source, verified compatibility, no tracking, real team) right after the hero -- no invented customer counts or testimonials", async () => {
    const app = createApp();
    const html = await (await app.request("http://localhost/", {}, env())).text();
    const heroStart = html.indexOf('<section class="hero">');
    const heroEnd = html.indexOf("</section>", heroStart);
    const heroAndNextSection = html.slice(heroStart, heroEnd + 1500);
    expect(heroAndNextSection).toContain("AGPL");
    expect(heroAndNextSection).toContain("No analytics, no ads, no trackers");
    expect(heroAndNextSection).toMatch(/parso\.guru/);
    // Never a fabricated customer count or star rating this close to launch.
    expect(html).not.toMatch(/\d[\d,]*\+?\s*(customers|users|businesses)/i);
    expect(html).not.toMatch(/\d(\.\d)?\s*(star|★|⭐)/i);
  });
});

describe("real email support is prominent sitewide, in the shared footer", () => {
  it.each([
    "http://localhost/",
    "http://localhost/guide",
    "http://localhost/compare/wave",
    "http://localhost/terms",
    "http://localhost/privacy",
  ])(
    "states contact@parso.guru and real email-support wording in the footer of %s",
    async (url) => {
      const html = await (await createApp().request(url, {}, env())).text();
      const footer = html.slice(html.indexOf('<footer class="appfoot">'));
      expect(footer).toContain("contact@parso.guru");
      expect(footer).toContain('href="mailto:contact@parso.guru"');
      expect(footer).toMatch(/[Ee]mail support/);
      // Not just a bare mailto link -- the footer actually says Saldima does
      // email support, matching the owner's explicit ask.
      expect(footer).toContain("Real email support");
    },
  );
});

describe("the sourced Wave comparison page (/compare/wave)", () => {
  const FORBIDDEN_ABSOLUTE_CLAIMS = [
    "Wave is unreliable",
    "Wave is a scam",
    "Wave steals",
    "Wave scams",
    "Wave holds your money hostage",
    "Wave will freeze your account",
    "Wave never responds",
    "Wave doesn't care about its customers",
    "Wave is bad",
    "avoid Wave",
  ];

  it("is reachable logged out, on every host, with its own title and description", async () => {
    for (const url of [
      "http://localhost/compare/wave",
      "http://alice.localhost/compare/wave",
    ]) {
      const response = await createApp().request(url, {}, env());
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("<h1>Saldima vs. Wave</h1>");
      expect(html).toContain("Saldima vs. Wave: a sourced comparison — Saldima");
      expect(html).toContain('<meta name="description"');
    }
  });

  it("cites the real, exact Trustpilot and Wave source URLs so a reader can verify every figure", async () => {
    const html = await (
      await createApp().request("http://localhost/compare/wave", {}, env())
    ).text();
    expect(html).toContain('href="https://www.trustpilot.com/review/waveapps.com"');
    expect(html).toContain('href="https://www.waveapps.com/about"');
    expect(html).toContain('href="https://www.waveapps.com/press"');
    expect(html).toContain('href="https://github.com/waveapps"');
    expect(html).toContain(
      'href="https://github.com/intuit/quickbooks-online-mcp-server"',
    );
  });

  it("states the real Trustpilot figures and hedges every complaint theme as reviewer-reported, never a flat claim about Wave", async () => {
    const html = await (
      await createApp().request("http://localhost/compare/wave", {}, env())
    ).text();
    expect(html).toContain("3.0 out of 5 TrustScore");
    expect(html).toContain("586 reviews");
    expect(html).toContain("49% 1-star");
    expect(html).toContain("34% 5-star");
    expect(html).toMatch(/reviewers (report|describe)/);
    expect(html).toContain("Multiple reviewers report");
    expect(html).toContain("5.9 million");
    expect(html).toContain("350,000");
  });

  it("states the architectural fact about Saldima's own design, not a prediction about any individual Wave customer", async () => {
    const html = await (
      await createApp().request("http://localhost/compare/wave", {}, env())
    ).text();
    expect(html).toContain(
      "never processes a payment and never holds a customer's money",
    );
    expect(html).toContain(
      "no risk team, no payout hold, and no account-freeze mechanism",
    );
    expect(html).toContain(
      "not a promise about what might happen to any individual Wave customer",
    );
  });

  it("states Wave has no AI connector of its own and that Saldima's is real, hosted and already shipped", async () => {
    const html = await (
      await createApp().request("http://localhost/compare/wave", {}, env())
    ).text();
    expect(html).toContain("Wave has no AI connector of its own");
    expect(html).toContain("zero public repositories");
    expect(html).toContain("Connect AI");
  });

  it("never states an unqualified absolute negative claim about Wave as a company", async () => {
    const html = await (
      await createApp().request("http://localhost/compare/wave", {}, env())
    ).text();
    for (const forbidden of FORBIDDEN_ABSOLUTE_CLAIMS) {
      expect(html).not.toContain(forbidden);
    }
  });

  it("never calls GnuCash Saldima's own product, and closes with a CTA to /signup", async () => {
    const html = await (
      await createApp().request("http://localhost/compare/wave", {}, env())
    ).text();
    expect(html).toContain("compatible with GnuCash");
    expect(html).not.toMatch(/Saldima is GnuCash\b/);
    expect(html).toContain('<a class="cta" href="/signup">');
  });

  it("states only already-true, already-shipped facts about Saldima -- email support, export, self-host, no payment processing -- with no invented SLA or team size", async () => {
    const html = await (
      await createApp().request("http://localhost/compare/wave", {}, env())
    ).text();
    expect(html).toContain("contact@parso.guru");
    expect(html).toContain("AGPL-3.0-only self-host option");
    expect(html).toContain("No payment processing, period");
    expect(html).not.toMatch(/within \d+ (hours?|minutes?)/i);
    expect(html).not.toMatch(/\d+[+]?\s*(person|people|engineers?)\s*(support|team)/i);
  });

  it("is listed in sitemap.xml", async () => {
    const body = await (
      await createApp().request("http://localhost/sitemap.xml", {}, env())
    ).text();
    expect(body).toContain("<loc>https://saldima.com/compare/wave</loc>");
  });
});

describe("robots.txt and sitemap.xml", () => {
  it("serves /robots.txt on every host, disallowing login-gated/dead-end paths and pointing at the real sitemap", async () => {
    for (const host of ["localhost", "alice.localhost"]) {
      const response = await createApp().request(
        `http://${host}/robots.txt`,
        {},
        env(),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type") ?? "").toContain("text/plain");
      const body = await response.text();
      expect(body).toContain("User-agent: *");
      expect(body).toContain("Sitemap: https://saldima.com/sitemap.xml");
    }
  });

  it("serves /sitemap.xml on every host, listing the real public routes as absolute saldima.com URLs", async () => {
    const response = await createApp().request(
      "http://localhost/sitemap.xml",
      {},
      env(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type") ?? "").toContain("xml");
    const body = await response.text();
    for (const path of [
      "/",
      "/guide",
      "/compare/wave",
      "/terms",
      "/privacy",
      "/signup",
      "/signin",
    ]) {
      expect(body).toContain(`<loc>https://saldima.com${path}</loc>`);
    }
  });
});

describe("links to the Terms and Privacy pages", () => {
  it("puts Terms and Privacy in the landing footer, next to the AGPL source offer", async () => {
    const html = await (
      await createApp().request("http://localhost/", {}, env())
    ).text();
    const footer = html.slice(html.indexOf('<footer class="appfoot">'));
    expect(footer).toContain(
      'href="https://github.com/johnarleyburns/saldima">Source code</a>',
    );
    expect(footer).toContain('<a href="/terms">Terms</a>');
    expect(footer).toContain('<a href="/privacy">Privacy</a>');
  });

  it("links the signup page's cancel-any-time promise to the billing terms", async () => {
    const html = await (
      await createApp().request("http://localhost/signup", {}, env())
    ).text();
    expect(html).toContain('href="/terms#billing"');
    expect(html).toContain('href="/privacy"');
  });
});

describe("what the public pages say about deleting an account", () => {
  const read = async (path: string, flag?: string) => {
    const bindings = { ...env(), ...(flag && { ACCOUNT_DELETION: flag }) };
    const url = `http://localhost${path}`;
    return (await createApp().request(url, {}, bindings)).text();
  };

  it("promises nothing while owners cannot do it", async () => {
    for (const flag of [undefined, "off"]) {
      const privacy = await read("/privacy", flag);
      expect(privacy).toContain("no self-service way to delete a whole account yet");
      expect(privacy).toContain("a monthly archive bucket kept indefinitely");
      expect(await read("/terms", flag)).not.toContain("Delete account");
      const home = await read("/", flag);
      expect(home.split("archive bucket retained indefinitely")).toHaveLength(3);
    }
  });

  it("describes it once they can", async () => {
    const privacy = await read("/privacy", "on");
    expect(privacy).not.toContain("no self-service");
    expect(privacy).not.toContain("kept indefinitely");
    for (const fact of ["seven days", "30 days", "with Apple", "until you delete"]) {
      expect(privacy).toContain(fact);
    }
    expect(await read("/terms", "on")).toContain("Delete account");
    const home = await read("/", "on");
    expect(home).not.toContain("retained indefinitely");
    expect(home.split("retained until you delete your account")).toHaveLength(3);
    for (const page of [privacy, home]) expect(page).not.toContain("${");
  });
});

describe("the public getting-started guide", () => {
  it("serves /guide on every host (the apex and a book's own) with real, current instructions grounded in the real routes", async () => {
    for (const url of ["http://localhost/guide", "http://alice.localhost/guide"]) {
      const response = await createApp().request(url, {}, env());
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("<h1>Using Saldima: a real walkthrough</h1>");
      expect(html).toContain("Create your first book");
      expect(html).toContain("The Accounts page, and adding your own account");
      expect(html).toContain("Post a transaction in the Journal");
      expect(html).toContain("Run a report");
      expect(html).toContain(
        "Export for your accountant: QuickBooks, Excel, and tax schedules",
      );
      expect(html).toContain("Already use GnuCash? Import your file");
      expect(html).toContain("Link a bank account (optional)");
      // Real facts about the actual pages, not generic SaaS copy.
      expect(html).toContain("No parent (top level)");
      expect(html).toContain("splits used must sum to zero");
      expect(html).toContain("SimpleFIN");
      expect(html).toContain("https://bridge.simplefin.org");
      // The new QuickBooks/tax-schedule step: real routes and the honest
      // QuickBooks Online caveat, not an invented one-click feature.
      expect(html).toContain(QBO_COA_FACT);
      expect(html).not.toContain("no built-in bulk import of its own for either");
      expect(html).toContain("not tax advice");
      // The plan's guide step names Audit -> export too, the auditor's
      // change trail, at its real location in the nav (Settings -> Audit).
      expect(html).toContain("Settings &rarr; Audit");
      expect(html).toContain("Export CSV");
    }
  });

  it("serves every guide screenshot self-hosted under /screenshots/, never hotlinked", async () => {
    const html = await (
      await createApp().request("http://localhost/guide", {}, env())
    ).text();
    const srcs = [...html.matchAll(/<img[^>]+src="([^"]+)"/g)].map((match) => match[1]);
    expect(srcs.length).toBeGreaterThanOrEqual(13); // 7 real screens, 3 with a mobile pair too
    for (const src of srcs) expect(src).toMatch(/^\/screenshots\/guide-[\w-]+\.png$/);
  });

  it("loads no third-party script, font or analytics/ad tag, and only owner-approved external links", async () => {
    const html = await (
      await createApp().request("http://localhost/guide", {}, env())
    ).text();
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com/i);
    expect(html).not.toMatch(
      /googletagmanager|google-analytics|gtag\(|plausible\.io|cdn\.segment|doubleclick/i,
    );
    const hrefs = [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map(
      (match) => match[1],
    );
    const allowed = [
      "https://github.com/johnarleyburns/saldima",
      "https://www.gnucash.org",
      "https://parso.guru",
      "https://bridge.simplefin.org",
    ];
    for (const href of hrefs) expect(allowed).toContain(href);
  });

  it("does not duplicate the Connect AI setup guide's content, only mentions it in prose (that page needs sign-in, so a bare link from here would 404 for a logged-out visitor)", async () => {
    const html = await (
      await createApp().request("http://localhost/guide", {}, env())
    ).text();
    expect(html).not.toContain("/app/help/connect-ai");
    expect(html).toContain("Connect AI");
  });

  it("is linked prominently from the marketing page's header nav and hero", async () => {
    const html = await (
      await createApp().request("http://localhost/", {}, env())
    ).text();
    expect(html).toContain('<a href="/guide">Guide</a>');
    expect(html).toContain(
      'New here? <a href="/guide">Read the real, step-by-step getting-started guide</a>',
    );
  });
});

describe("sign in to your own book's address", () => {
  it("explains book addresses and redirects a valid name to its tenant host", async () => {
    const app = createApp();
    const page = await app.request("http://localhost/signin", {}, env());
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("own address");

    const redirect = await app.request(
      "http://localhost/signin/go?name=acme",
      { redirect: "manual" },
      env(),
    );
    expect(redirect.status).toBe(302);
    // No APP_ORIGIN configured, so it falls back to this request's own
    // origin -- http://localhost, no port, matching the request made above.
    expect(redirect.headers.get("location")).toBe("http://acme.localhost/app");
    // Regression guard: a `form-action 'self'` CSP directive on this
    // response would make Chrome block the real browser from following
    // this redirect at all, since `form-action` is enforced against a
    // form submission's post-redirect destination, and that destination
    // (a different subdomain) is never 'self' -- caught in a real e2e run
    // (landing-page.spec.ts), not just here. See app.ts's APP_TS_CSP.
    expect(redirect.headers.get("content-security-policy")).not.toContain(
      "form-action",
    );
  });

  it("rejects an invalid book name with the same validation signup uses", async () => {
    const app = createApp();
    const response = await app.request(
      "http://localhost/signin/go?name=not_valid!",
      {},
      env(),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("lowercase letters");
  });

  it("404s on a tenant host, same as /signup", async () => {
    const app = createApp();
    const kv = new InMemoryKeyValueStore();
    const response = await app.request("http://alice.localhost/signin", {}, env(kv));
    expect(response.status).toBe(404);
  });

  it("looks up a real, already-suffixed tenant name without doubling the suffix (#169)", async () => {
    // Real incident: TENANT_SUFFIX="-dev" means a tenant signed up as
    // "test3" really lives at "test3-dev.saldima.com" (tenantHost() applies
    // the suffix once, at signup). Typing that same real, complete label
    // back in at sign-in must resolve to that same host, not
    // "test3-dev-dev.saldima.com".
    const app = createApp();
    const redirect = await app.request(
      "http://dev.saldima.com/signin/go?name=test3-dev",
      { redirect: "manual" },
      {
        ...env(),
        TENANT_DOMAIN: "saldima.com",
        TENANT_SUFFIX: "-dev",
        APP_ORIGIN: "https://dev.saldima.com",
      },
    );
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("https://test3-dev.saldima.com/app");
  });

  it("accepts a full hostname pasted into the same field", async () => {
    const app = createApp();
    const redirect = await app.request(
      "http://dev.saldima.com/signin/go?name=test3-dev.saldima.com",
      { redirect: "manual" },
      {
        ...env(),
        TENANT_DOMAIN: "saldima.com",
        TENANT_SUFFIX: "-dev",
        APP_ORIGIN: "https://dev.saldima.com",
      },
    );
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("https://test3-dev.saldima.com/app");
  });

  it("accepts a full URL pasted into the same field", async () => {
    const app = createApp();
    const redirect = await app.request(
      `http://dev.saldima.com/signin/go?name=${encodeURIComponent(
        "https://test3-dev.saldima.com/app",
      )}`,
      { redirect: "manual" },
      {
        ...env(),
        TENANT_DOMAIN: "saldima.com",
        TENANT_SUFFIX: "-dev",
        APP_ORIGIN: "https://dev.saldima.com",
      },
    );
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("https://test3-dev.saldima.com/app");
  });
});

describe("unified email/password sign-in", () => {
  function bookNamespace(
    handler: (request: Request, tenantId: string) => Response | Promise<Response>,
  ) {
    const calls: Array<{
      readonly tenantId: string;
      readonly authorization: string | null;
      readonly path: string;
      readonly body: unknown;
    }> = [];
    const namespace = {
      idFromName: (name: string) => name,
      get: (id: unknown) => ({
        async fetch(request: Request): Promise<Response> {
          const tenantId = String(id);
          const raw = await request.text();
          calls.push({
            tenantId,
            authorization: request.headers.get("authorization"),
            path: new URL(request.url).pathname,
            body: raw ? JSON.parse(raw) : null,
          });
          return handler(request, tenantId);
        },
      }),
    };
    return { namespace, calls };
  }

  it("verifies the email and password at the tenant and redirects straight to its handoff", async () => {
    const app = createApp();
    const kv = new InMemoryKeyValueStore();
    await kv.put("host:acme-dev.saldima.com", "tenant-acme");
    await indexEmailForHost(kv, "owner@example.test", "acme-dev.saldima.com");
    const { namespace, calls } = bookNamespace((request, tenantId) => {
      if (
        tenantId === "tenant-acme" &&
        new URL(request.url).pathname === "/internal/web-signin/authenticate"
      ) {
        return Response.json({ ok: true, token: "handoff-token" });
      }
      return Response.json({ error: "invalid_credentials" }, { status: 401 });
    });

    const response = await app.request(
      "https://saldima.com/signin",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          email: "Owner@Example.test",
          password: "correct horse battery staple",
        }),
      },
      {
        KV: kv,
        R2: {} as never,
        BOOK: namespace,
        PROVISION_SECRET: "test-provision-secret",
        APP_ORIGIN: "https://saldima.com",
      },
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://acme-dev.saldima.com/app/login/handoff?token=handoff-token",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      tenantId: "tenant-acme",
      authorization: "Bearer test-provision-secret",
      path: "/internal/web-signin/authenticate",
      body: {
        email: "owner@example.test",
        password: "correct horse battery staple",
      },
    });
  });

  it("tries every book indexed for the email and stops at the one whose password matches", async () => {
    const app = createApp();
    const kv = new InMemoryKeyValueStore();
    await kv.put("host:first.saldima.com", "tenant-first");
    await kv.put("host:second.saldima.com", "tenant-second");
    await indexEmailForHost(kv, "multi@example.test", "first.saldima.com");
    await indexEmailForHost(kv, "multi@example.test", "second.saldima.com");
    const { namespace, calls } = bookNamespace((_request, tenantId) =>
      tenantId === "tenant-second"
        ? Response.json({ ok: true, token: "second-token" })
        : Response.json({ error: "invalid_credentials" }, { status: 401 }),
    );

    const response = await app.request(
      "https://saldima.com/signin",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          email: "multi@example.test",
          password: "right password",
        }),
      },
      {
        KV: kv,
        R2: {} as never,
        BOOK: namespace,
        PROVISION_SECRET: "test-provision-secret",
        APP_ORIGIN: "https://saldima.com",
      },
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://second.saldima.com/app/login/handoff?token=second-token",
    );
    expect(calls.map((call) => call.tenantId)).toEqual([
      "tenant-first",
      "tenant-second",
    ]);
  });

  it("returns the generic error and never redirects for a wrong password or unknown email", async () => {
    const app = createApp();
    const kv = new InMemoryKeyValueStore();
    await kv.put("host:acme.saldima.com", "tenant-acme");
    await indexEmailForHost(kv, "owner@example.test", "acme.saldima.com");
    const { namespace, calls } = bookNamespace(() =>
      Response.json({ error: "invalid_credentials" }, { status: 401 }),
    );
    const config = {
      KV: kv,
      R2: {} as never,
      BOOK: namespace,
      PROVISION_SECRET: "test-provision-secret",
      APP_ORIGIN: "https://saldima.com",
    };

    const wrongPassword = await app.request(
      "https://saldima.com/signin",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          email: "owner@example.test",
          password: "wrong password",
        }),
      },
      config,
    );
    expect(wrongPassword.status).toBe(200);
    expect(await wrongPassword.text()).toContain("Email or password is incorrect.");

    const unknown = await app.request(
      "https://saldima.com/signin",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          email: "nobody@example.test",
          password: "whatever",
        }),
      },
      config,
    );
    expect(unknown.status).toBe(200);
    expect(await unknown.text()).toContain("Email or password is incorrect.");
    // Known email hits its tenant; unknown email still hits the constant
    // empty dummy tenant so both take a real dummy PBKDF2 check.
    expect(calls.map((call) => call.tenantId)).toEqual(["tenant-acme", "signin-dummy"]);
  });

  it("shows the email/password form as the primary sign-in action and keeps book-address fallback", async () => {
    const app = createApp();
    const response = await app.request("https://saldima.com/signin", {}, env());
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('action="/signin"');
    expect(html).toContain('name="password"');
    expect(html).toContain('action="/signin/go"');
    expect(html).toContain('action="/signin/email"');
    expect(html.indexOf('action="/signin"')).toBeLessThan(
      html.indexOf('action="/signin/go"'),
    );
  });
});

describe("email me my book's address", () => {
  it("emails the real book address for a known email, via the fake email port", async () => {
    const app = createApp();
    const kv = new InMemoryKeyValueStore();
    await indexEmailForHost(kv, "owner@example.test", "acme-dev.saldima.com");
    const fakeEmail = new FakeEmail();

    const response = await app.request(
      "http://dev.saldima.com/signin/email",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email: "owner@example.test" }),
      },
      { ...env(kv), EMAIL: fakeEmail },
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain(
      "If that email is linked to a Saldima book, we've emailed its address",
    );
    expect(fakeEmail.messages).toHaveLength(1);
    expect(fakeEmail.messages[0]?.to).toBe("owner@example.test");
    expect(fakeEmail.messages[0]?.text).toContain("https://acme-dev.saldima.com");
  });

  it("sends nothing and reveals nothing for an unknown email, with the identical response", async () => {
    const app = createApp();
    const kv = new InMemoryKeyValueStore();
    await indexEmailForHost(kv, "owner@example.test", "acme-dev.saldima.com");
    const fakeEmail = new FakeEmail();

    const known = await app.request(
      "http://dev.saldima.com/signin/email",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email: "owner@example.test" }),
      },
      { ...env(kv), EMAIL: fakeEmail },
    );
    const unknown = await app.request(
      "http://dev.saldima.com/signin/email",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email: "nobody@example.test" }),
      },
      { ...env(kv), EMAIL: fakeEmail },
    );

    expect(unknown.status).toBe(known.status);
    expect(await unknown.text()).toBe(await known.text());
    // Only the one real send from the first (known-email) request above.
    expect(fakeEmail.messages).toHaveLength(1);
  });

  it("rejects a syntactically invalid email without touching the lookup or the email port", async () => {
    const app = createApp();
    const fakeEmail = new FakeEmail();
    const response = await app.request(
      "http://dev.saldima.com/signin/email",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email: "not-an-email" }),
      },
      { ...env(), EMAIL: fakeEmail },
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Enter a valid email.");
    expect(fakeEmail.messages).toHaveLength(0);
  });

  it("404s on a tenant host, same as /signin", async () => {
    const app = createApp();
    const response = await app.request(
      "http://alice.localhost/signin/email",
      { method: "POST" },
      env(),
    );
    expect(response.status).toBe(404);
  });

  it("caps how many emails a single inbox can be sent per hour, without changing the response", async () => {
    const app = createApp();
    const kv = new InMemoryKeyValueStore();
    await indexEmailForHost(kv, "owner@example.test", "acme-dev.saldima.com");
    const fakeEmail = new FakeEmail();

    const requestOnce = () =>
      app.request(
        "http://dev.saldima.com/signin/email",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ email: "owner@example.test" }),
        },
        { ...env(kv), EMAIL: fakeEmail },
      );

    // SIGNIN_EMAIL_MAX_PER_WINDOW is 5 -- the first 5 requests each send.
    for (let i = 0; i < 5; i += 1) {
      const response = await requestOnce();
      expect(response.status).toBe(200);
    }
    expect(fakeEmail.messages).toHaveLength(5);

    // The 6th request within the same hour is rate-limited: no new send,
    // but the exact same response as every other request to this route --
    // a rate-limited request must look identical to a successful one.
    const sixth = await requestOnce();
    expect(sixth.status).toBe(200);
    expect(await sixth.text()).toContain(
      "If that email is linked to a Saldima book, we've emailed its address",
    );
    expect(fakeEmail.messages).toHaveLength(5);
  });
});

// What the edge sent each tenant's Book DO during a webhook test.
interface BookCalls {
  provisions: number;
  failBilling: number;
  billing: Array<{ tenant: string; body: unknown }>;
}
function newBookCalls(): BookCalls {
  return { provisions: 0, failBilling: 0, billing: [] };
}

describe("Stripe signup", () => {
  function signing(payload: string, secret: string, timestamp: number) {
    return (async () => {
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const digest = new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          key,
          new TextEncoder().encode(`${timestamp}.${payload}`),
        ),
      );
      const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
      return `t=${timestamp},v1=${hex}`;
    })();
  }

  // Shared across every BOOK.get() call this fixture's fetch makes
  // (keyed by host, same as the real `internalClaimHost` -- one row per
  // host, first writer wins), so a test that fires two signup webhooks
  // for the same host can see them race against the same claim state,
  // the same way two real `idFromName("claim:"+host)` DO instances would
  // actually be the *same* DO instance.
  const stripeEnv = (
    kv: InMemoryKeyValueStore,
    fetchImpl: typeof fetch,
    claims = new Map<string, string>(),
    books: BookCalls = newBookCalls(),
  ) => ({
    KV: kv,
    R2: {} as never,
    BOOK: {
      idFromName: (name: string) => name,
      get: (id: unknown) => ({
        async fetch(request: Request) {
          const url = new URL(request.url);
          if (url.pathname === "/internal/provision") {
            books.provisions += 1;
            return Response.json({ token: "setup-token" });
          }
          if (url.pathname === "/internal/billing") {
            if (request.headers.get("authorization") !== "Bearer provision-secret") {
              return new Response("Forbidden", { status: 403 });
            }
            if (books.failBilling > 0) {
              books.failBilling -= 1;
              return new Response("boom", { status: 500 });
            }
            books.billing.push({ tenant: String(id), body: await request.json() });
            return Response.json({ applied: true });
          }
          if (url.pathname === "/internal/claim-host") {
            const body = (await request.json()) as { host: string; tenantId: string };
            const existing = claims.get(body.host);
            if (existing === undefined) {
              claims.set(body.host, body.tenantId);
              return Response.json({ claimed: true, tenantId: body.tenantId });
            }
            const claimed = existing === body.tenantId;
            return Response.json(
              { claimed, tenantId: existing },
              { status: claimed ? 200 : 409 },
            );
          }
          return new Response("book");
        },
      }),
    },
    STRIPE_SECRET_KEY: "sk_test_fake",
    STRIPE_PRICE_MONTHLY: "price_month",
    STRIPE_PRICE_YEARLY: "price_year",
    STRIPE_WEBHOOK_SECRET: "whsec_test",
    PROVISION_SECRET: "provision-secret",
    TENANT_DOMAIN: "saldima.com",
    TENANT_SUFFIX: "-dev",
    APP_ORIGIN: "https://dev.saldima.com",
    FETCH: fetchImpl,
  });

  it("starts a Checkout Session and redirects to Stripe", async () => {
    const kv = new InMemoryKeyValueStore();
    let body = "";
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      body = String(init.body);
      return Response.json({ id: "cs_1", url: "https://checkout.stripe.test/1" });
    }) as typeof fetch;
    const response = await createApp().request(
      "http://dev.saldima.com/api/signup/checkout",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "acme",
          email: "owner@example.test",
          plan: "yearly",
        }),
      },
      stripeEnv(kv, fakeFetch),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://checkout.stripe.test/1");
    expect(body).toContain("price_year");
    expect(body).toContain("dev.saldima.com%2Fbilling%2Fsuccess");
  });

  it("caps Checkout Session creation per caller IP per hour, independently per IP", async () => {
    const kv = new InMemoryKeyValueStore();
    const fakeFetch = (async () =>
      Response.json({
        id: "cs_1",
        url: "https://checkout.stripe.test/1",
      })) as typeof fetch;
    const app = createApp();
    const requestFrom = (ip: string) =>
      app.request(
        "http://dev.saldima.com/api/signup/checkout",
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "CF-Connecting-IP": ip,
          },
          body: new URLSearchParams({
            name: "acme",
            email: "owner@example.test",
            plan: "yearly",
          }),
        },
        stripeEnv(kv, fakeFetch),
      );

    // SIGNUP_CHECKOUT_MAX_PER_WINDOW is 10 -- the first 10 from one IP
    // each start a real Checkout Session.
    for (let i = 0; i < 10; i += 1) {
      expect((await requestFrom("203.0.113.1")).status).toBe(303);
    }
    // The 11th from that same IP within the hour is rejected, with a
    // clear (not silently-identical) error -- unlike /signin/email, this
    // route has no enumeration secret to protect, so an honest 429 is
    // the more useful response for a real caller to see.
    const eleventh = await requestFrom("203.0.113.1");
    expect(eleventh.status).toBe(429);
    expect(await eleventh.text()).toContain("Too many attempts");

    // A different caller IP has its own, untouched budget.
    expect((await requestFrom("203.0.113.2")).status).toBe(303);
  });

  it("provisions a tenant from a signed webhook and exposes the setup link", async () => {
    const kv = new InMemoryKeyValueStore();
    const env = stripeEnv(kv, fetch);
    const event = JSON.stringify({
      id: "evt_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          customer_email: "owner@example.test",
          metadata: { tenantName: "acme", plan: "yearly", email: "owner@example.test" },
        },
      },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await signing(event, "whsec_test", timestamp);
    const response = await createApp().request(
      "http://dev.saldima.com/stripe/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": signature },
        body: event,
      },
      env,
    );
    expect(response.status).toBe(200);
    expect(await kv.get("host:acme-dev.saldima.com")).toMatch(/^tenant-/);
    expect(await kv.get("checkout:cs_1")).toContain(
      "https://acme-dev.saldima.com/app/setup?token=setup-token",
    );

    const success = await createApp().request(
      "http://dev.saldima.com/billing/success?session_id=cs_1",
      {},
      env,
    );
    expect(await success.text()).toContain(
      "https://acme-dev.saldima.com/app/setup?token=setup-token",
    );
  });

  it("gives the checkout:<sessionId> KV entry a 24h TTL, matching the setup token's own lifetime", async () => {
    // InMemoryKeyValueStore.put() takes no third `options` argument and
    // so can't itself record one -- this thin spy wraps it only to
    // capture what app.ts actually passes, the same way a real
    // Cloudflare KVNamespace.put(key, value, { expirationTtl }) would
    // receive it.
    const puts: Array<{
      key: string;
      options: { expirationTtl?: number } | undefined;
    }> = [];
    const kv = new InMemoryKeyValueStore();
    const spyKv = {
      get: (key: string) => kv.get(key),
      put: (key: string, value: string, options?: { expirationTtl?: number }) => {
        puts.push({ key, options });
        return kv.put(key, value);
      },
    };
    const event = JSON.stringify({
      id: "evt_ttl",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_ttl",
          customer_email: "owner@example.test",
          metadata: {
            tenantName: "ttl-test",
            plan: "yearly",
            email: "owner@example.test",
          },
        },
      },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await signing(event, "whsec_test", timestamp);
    const response = await createApp().request(
      "http://dev.saldima.com/stripe/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": signature },
        body: event,
      },
      { ...stripeEnv(kv, fetch), KV: spyKv },
    );
    expect(response.status).toBe(200);
    const checkoutPut = puts.find((put) => put.key === "checkout:cs_ttl");
    expect(checkoutPut?.options?.expirationTtl).toBe(24 * 60 * 60);
  });

  // --- Subscription lifecycle: the cancellation path. Every event below is
  // signed with Stripe's real scheme (testkit's signStripeWebhook) and goes
  // through app.ts's real verifyStripeSignature, not around it.
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  async function deliver(
    env: ReturnType<typeof stripeEnv>,
    event: Record<string, unknown>,
    secret = "whsec_test",
  ): Promise<Response> {
    const payload = JSON.stringify(event);
    return createApp().request(
      "http://dev.saldima.com/stripe/webhook",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": await signStripeWebhook(payload, secret, nowSeconds()),
        },
        body: payload,
      },
      env,
    );
  }

  const checkoutCompleted = (created = 1_765_000_000) => ({
    id: "evt_checkout",
    type: "checkout.session.completed",
    created,
    data: {
      object: {
        id: "cs_live",
        customer: "cus_acme",
        subscription: "sub_acme",
        customer_email: "owner@example.test",
        metadata: { tenantName: "acme", plan: "monthly", email: "owner@example.test" },
      },
    },
  });

  const subscriptionEvent = (
    id: string,
    type: string,
    status: string,
    created: number,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    type,
    created,
    data: {
      object: {
        id: "sub_acme",
        object: "subscription",
        customer: "cus_acme",
        status,
        cancel_at_period_end: false,
        cancel_at: null,
        ...extra,
      },
    },
  });

  it("links the Stripe customer to the new tenant at checkout and marks its book active", async () => {
    const kv = new InMemoryKeyValueStore();
    const books = newBookCalls();
    const env = stripeEnv(kv, fetch, new Map(), books);
    const response = await deliver(env, checkoutCompleted());
    expect(response.status).toBe(200);
    const tenantId = await kv.get("host:acme-dev.saldima.com");
    expect(tenantId).toMatch(/^tenant-/);
    expect(await kv.get("stripe:customer:cus_acme")).toBe(tenantId);
    expect(books.billing).toEqual([
      {
        tenant: tenantId,
        body: {
          customerId: "cus_acme",
          subscriptionId: "sub_acme",
          status: "active",
          cancelAtPeriodEnd: false,
          cancelAt: null,
          eventCreated: 1_765_000_000,
        },
      },
    ]);
  });

  it("retries a checkout whose billing link failed without provisioning a second book", async () => {
    const kv = new InMemoryKeyValueStore();
    const books = newBookCalls();
    books.failBilling = 1;
    const env = stripeEnv(kv, fetch, new Map(), books);
    const first = await deliver(env, checkoutCompleted());
    expect(first.status).toBe(500);
    expect(await kv.get("stripe:event:evt_checkout")).toBeNull();

    // Stripe redelivers the same event; before this fix a retry hit
    // TenantExistsError forever, since the host was already claimed.
    const retry = await deliver(env, checkoutCompleted());
    expect(retry.status).toBe(200);
    expect(books.provisions).toBe(1);
    expect(books.billing).toHaveLength(1);
    expect(await kv.get("stripe:event:evt_checkout")).toBe("1");
    expect(await kv.get("checkout:cs_live")).toContain("/app/setup?token=setup-token");
  });

  // A resubscribe Checkout Session (book.ts's `resubscribeCheckout`, from
  // the 402 page or Settings -> Billing) names the existing book's own
  // hostname in metadata instead of a brand-new signup's tenantName/email
  // -- this webhook resolves that through the same `host:<host>` mapping
  // that already routes every normal request, and must never re-provision,
  // only relink and restore the SAME tenant through the exact same code
  // every Checkout Session completes through.
  const resubscribeCheckoutCompleted = (
    host: string,
    created = 1_765_300_000,
    customer = "cus_acme",
  ) => ({
    id: "evt_resubscribe",
    type: "checkout.session.completed",
    created,
    data: {
      object: {
        id: "cs_resub",
        customer,
        subscription: "sub_acme_2",
        metadata: { resubscribeHost: host },
      },
    },
  });

  it("relinks an existing tenant from a resubscribe Checkout Session's host metadata, without provisioning a second book", async () => {
    const kv = new InMemoryKeyValueStore();
    const books = newBookCalls();
    const env = stripeEnv(kv, fetch, new Map(), books);
    const tenantId = "tenant-acme-existing";
    const host = "acme-existing.saldima.com";
    await kv.put(`host:${host}`, tenantId);
    const response = await deliver(env, resubscribeCheckoutCompleted(host));
    expect(response.status).toBe(200);
    // No provisioning call at all -- this is the same book, not a new one.
    expect(books.provisions).toBe(0);
    expect(await kv.get("stripe:customer:cus_acme")).toBe(tenantId);
    expect(books.billing).toEqual([
      {
        tenant: tenantId,
        body: {
          customerId: "cus_acme",
          subscriptionId: "sub_acme_2",
          status: "active",
          cancelAtPeriodEnd: false,
          cancelAt: null,
          eventCreated: 1_765_300_000,
        },
      },
    ]);
    expect(await kv.get("stripe:event:evt_resubscribe")).toBe("1");
    // Never a setup-link entry -- that only exists for a fresh signup.
    expect(await kv.get("checkout:cs_resub")).toBeNull();
  });

  it("retries a resubscribe checkout whose billing link failed, without provisioning a second book", async () => {
    const kv = new InMemoryKeyValueStore();
    const books = newBookCalls();
    books.failBilling = 1;
    const env = stripeEnv(kv, fetch, new Map(), books);
    const tenantId = "tenant-acme-existing";
    const host = "acme-existing.saldima.com";
    await kv.put(`host:${host}`, tenantId);
    const event = resubscribeCheckoutCompleted(host);
    const first = await deliver(env, event);
    expect(first.status).toBe(500);
    expect(await kv.get("stripe:event:evt_resubscribe")).toBeNull();

    const retry = await deliver(env, event);
    expect(retry.status).toBe(200);
    expect(books.provisions).toBe(0);
    expect(books.billing).toHaveLength(1);
    expect(await kv.get("stripe:event:evt_resubscribe")).toBe("1");
  });

  it("resubscribing with the already-linked customer never creates a duplicate stripe:customer mapping", async () => {
    const kv = new InMemoryKeyValueStore();
    const books = newBookCalls();
    const env = stripeEnv(kv, fetch, new Map(), books);
    // The book signed up, then cancelled -- its customer is already linked,
    // and its host (`acme-dev.saldima.com`, from TENANT_DOMAIN/TENANT_SUFFIX
    // above) is already in KV from that original provisioning.
    await deliver(env, checkoutCompleted());
    const tenantId = await kv.get("stripe:customer:cus_acme");
    if (!tenantId) throw new Error("missing tenant for cus_acme");
    await deliver(
      env,
      subscriptionEvent(
        "evt_deleted_before_resub",
        "customer.subscription.deleted",
        "canceled",
        1_765_250_000,
      ),
    );

    // The owner clicks Resubscribe; Stripe reuses the same customer for the
    // new Checkout Session (createResubscribeCheckout's job) and this
    // webhook relinks the SAME tenant to it.
    const response = await deliver(
      env,
      resubscribeCheckoutCompleted("acme-dev.saldima.com", 1_765_300_000, "cus_acme"),
    );
    expect(response.status).toBe(200);
    expect(await kv.get("stripe:customer:cus_acme")).toBe(tenantId);
    expect(books.billing.at(-1)).toMatchObject({
      tenant: tenantId,
      body: { customerId: "cus_acme", status: "active" },
    });
    // Still exactly one book provisioned, for the original signup only.
    expect(books.provisions).toBe(1);
  });

  it("rejects a resubscribe Checkout Session naming a host with no known tenant", async () => {
    const kv = new InMemoryKeyValueStore();
    const env = stripeEnv(kv, fetch);
    const response = await deliver(
      env,
      resubscribeCheckoutCompleted("ghost.saldima.com"),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Invalid checkout metadata");
  });

  it("rejects checkout metadata that names neither a resubscribe host nor a new signup", async () => {
    const kv = new InMemoryKeyValueStore();
    const env = stripeEnv(kv, fetch);
    const event = {
      id: "evt_blank_resub",
      type: "checkout.session.completed",
      created: 1_765_400_000,
      data: {
        object: {
          id: "cs_blank",
          customer: "cus_x",
          metadata: { resubscribeHost: "" },
        },
      },
    };
    const response = await deliver(env, event);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Invalid checkout metadata");
  });

  it("revokes access on customer.subscription.deleted, for the tenant that customer belongs to", async () => {
    const kv = new InMemoryKeyValueStore();
    const books = newBookCalls();
    const env = stripeEnv(kv, fetch, new Map(), books);
    await deliver(env, checkoutCompleted());
    const tenantId = await kv.get("stripe:customer:cus_acme");

    const deleted = subscriptionEvent(
      "evt_deleted",
      "customer.subscription.deleted",
      "canceled",
      1_765_100_000,
    );
    const response = await deliver(env, deleted);
    expect(response.status).toBe(200);
    expect(books.billing.at(-1)).toEqual({
      tenant: tenantId,
      body: {
        customerId: "cus_acme",
        subscriptionId: "sub_acme",
        status: "canceled",
        cancelAtPeriodEnd: false,
        cancelAt: null,
        eventCreated: 1_765_100_000,
      },
    });
    // The book's data is never touched: no provisioning, no deletion
    // call -- the only thing sent to the tenant's DO is the status change.
    expect(books.provisions).toBe(1);

    // Stripe redelivering the same event id is a no-op.
    const again = await deliver(env, deleted);
    expect(again.status).toBe(200);
    expect(books.billing).toHaveLength(2);
  });

  it("forwards customer.subscription.updated statuses (past_due after a failed renewal, then unpaid)", async () => {
    const kv = new InMemoryKeyValueStore();
    const books = newBookCalls();
    const env = stripeEnv(kv, fetch, new Map(), books);
    await deliver(env, checkoutCompleted());

    await deliver(
      env,
      subscriptionEvent(
        "evt_pd",
        "customer.subscription.updated",
        "past_due",
        1_765_200_000,
      ),
    );
    await deliver(
      env,
      subscriptionEvent(
        "evt_unpaid",
        "customer.subscription.updated",
        "unpaid",
        1_765_300_000,
        {
          cancel_at_period_end: true,
          cancel_at: 1_767_000_000,
        },
      ),
    );
    expect(
      books.billing.map((call) => (call.body as { status: string }).status),
    ).toEqual(["active", "past_due", "unpaid"]);
    expect(books.billing.at(-1)?.body).toMatchObject({
      cancelAtPeriodEnd: true,
      cancelAt: 1_767_000_000,
    });
  });

  it("acknowledges, but applies nothing for, a subscription event from a customer no book is linked to", async () => {
    const kv = new InMemoryKeyValueStore();
    const books = newBookCalls();
    const env = stripeEnv(kv, fetch, new Map(), books);
    const response = await deliver(
      env,
      subscriptionEvent("evt_stranger", "customer.subscription.deleted", "canceled", 1),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      received: true,
      ignored: "unknown customer",
    });
    expect(books.billing).toEqual([]);
  });

  it("rejects a subscription event with a bad signature or a malformed body", async () => {
    const kv = new InMemoryKeyValueStore();
    const books = newBookCalls();
    const env = stripeEnv(kv, fetch, new Map(), books);
    await deliver(env, checkoutCompleted());
    const forged = await deliver(
      env,
      subscriptionEvent("evt_forged", "customer.subscription.deleted", "canceled", 2),
      "whsec_wrong",
    );
    expect(forged.status).toBe(400);
    const malformed = await deliver(env, {
      id: "evt_bad",
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_acme" } },
    });
    expect(malformed.status).toBe(400);
    expect(books.billing).toHaveLength(1);
  });

  it("returns 500 (so Stripe retries) when the tenant's book can't record the change", async () => {
    const kv = new InMemoryKeyValueStore();
    const books = newBookCalls();
    const env = stripeEnv(kv, fetch, new Map(), books);
    await deliver(env, checkoutCompleted());
    books.failBilling = 1;
    const event = subscriptionEvent(
      "evt_retry",
      "customer.subscription.deleted",
      "canceled",
      1_765_400_000,
    );
    expect((await deliver(env, event)).status).toBe(500);
    expect(await kv.get("stripe:event:evt_retry")).toBeNull();
    expect((await deliver(env, event)).status).toBe(200);
    expect(await kv.get("stripe:event:evt_retry")).toBe("1");
  });
});
