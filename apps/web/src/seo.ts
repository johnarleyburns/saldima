// SPDX-License-Identifier: AGPL-3.0-only

/**
 * robots.txt and sitemap.xml for the public marketing site (served from
 * `apps/web/src/app.ts` on every host, same convention as `/terms`,
 * `/privacy` and `/guide`). Self-hosted, static text/XML -- no third-party
 * SEO or sitemap-generation service, consistent with CLAUDE.md's "the
 * marketing site is static and self-hosted" constraint. Plain text and XML
 * are not scripts; nothing here is executable.
 *
 * The real production domain is saldima.com (docs/spec/GO-TO-MARKET.md).
 * Both files are only ever meaningful to a crawler at that one canonical
 * public host, so it's hardcoded rather than derived per-request -- the
 * same way a sitemap's own `<loc>` entries must be absolute, real URLs
 * rather than request-relative ones.
 */

// Exported so landingPage() (apps/web/src/app.ts) can build its canonical
// link, Open Graph/Twitter Card URLs and JSON-LD `url` fields from the same
// one real production origin, instead of a second hardcoded copy drifting
// from this one.
export const SITE_ORIGIN = "https://saldima.com";

/**
 * The real public, unauthenticated routes this Worker serves -- the same
 * ones a logged-out visitor (or a search crawler) can actually reach
 * without signing in. Kept as one list so `sitemapXml()` can't silently
 * drift from reality: update this list in the same PR that adds or removes
 * a public route in `app.ts`.
 */
export const PUBLIC_ROUTES: readonly string[] = [
  "/",
  "/guide",
  "/compare/wave",
  "/terms",
  "/privacy",
  "/signup",
  "/signin",
];

// `/app`, `/oauth`, `/api` and `/mcp` are all either login-gated (a crawler
// gets redirected to sign-in, never real content) or, on the apex host a
// crawler actually visits, a flat 404 ("No book at this address" --
// `forwardToBook` in app.ts) -- dead ends for a crawler's budget either
// way, not real content to index.
export function robotsTxt(): string {
  return `User-agent: *
Disallow: /app/
Disallow: /oauth/
Disallow: /api/
Disallow: /mcp

Sitemap: ${SITE_ORIGIN}/sitemap.xml
`;
}

export function sitemapXml(): string {
  const urls = PUBLIC_ROUTES.map(
    (path) => `  <url><loc>${SITE_ORIGIN}${path}</loc></url>`,
  ).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}
