// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("e2e email safety", () => {
  it("points the local e2e Worker at a dummy SMTP server instead of real Zoho credentials", () => {
    const config = read("playwright.config.ts");
    expect(config).toContain("scripts/dummy-smtp.mjs");
    expect(config).toContain("SMTP_HOST:127.0.0.1");
    expect(config).toContain("SMTP_PORT:2525");
    expect(config).toContain("SMTP_USER:test");
    expect(config).toContain("SMTP_PASS:test");
    expect(config).toContain("APP_ORIGIN:http://localhost:8789");
    expect(config).toContain("TENANT_DOMAIN:localhost");
    expect(config).not.toContain("smtp.zoho.com");
  });

  it("ships a local-only dummy SMTP sink that refuses mail delivery", () => {
    const script = read("scripts/dummy-smtp.mjs");
    expect(script).toContain("SPDX-License-Identifier: AGPL-3.0-only");
    expect(script).toContain("454 4.7.0");
    expect(script).toContain("/health");
    expect(script).toContain("Dummy SMTP");
  });
});
