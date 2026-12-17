// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { PUBLIC_ROUTES, robotsTxt, sitemapXml } from "./seo.ts";

describe("robots.txt", () => {
  it("allows real content, disallows dead-end app/api/oauth paths a crawler would 404 or find login-gated, and points to the real sitemap", () => {
    const txt = robotsTxt();
    expect(txt).toContain("User-agent: *");
    expect(txt).toContain("Disallow: /app/");
    expect(txt).toContain("Disallow: /oauth/");
    expect(txt).toContain("Disallow: /api/");
    expect(txt).not.toContain("Disallow: /mcp");
    expect(txt).toContain("Sitemap: https://saldima.com/sitemap.xml");
    // Never disallows a real public page (exact line match, since
    // "Disallow: /" is a substring of "Disallow: /app/" and would
    // otherwise false-positive against the root route "/").
    const disallowLines = txt
      .split("\n")
      .filter((line) => line.startsWith("Disallow: "));
    for (const path of PUBLIC_ROUTES) {
      expect(disallowLines).not.toContain(`Disallow: ${path}`);
    }
  });
});

describe("sitemap.xml", () => {
  it("lists exactly the real public, unauthenticated routes as absolute saldima.com URLs", () => {
    const xml = sitemapXml();
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain(
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    );
    for (const path of PUBLIC_ROUTES) {
      expect(xml).toContain(`<loc>https://saldima.com${path}</loc>`);
    }
    // No invented freshness/priority signals Google ignores anyway.
    expect(xml).not.toContain("<changefreq>");
    expect(xml).not.toContain("<priority>");
  });

  it("matches PUBLIC_ROUTES exactly -- eight real routes, nothing invented", () => {
    expect(PUBLIC_ROUTES).toEqual([
      "/",
      "/mcp",
      "/guide",
      "/compare/wave",
      "/terms",
      "/privacy",
      "/signup",
      "/signin",
    ]);
  });
});
