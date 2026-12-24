// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";

import { expect, type Page, type TestInfo, test } from "@playwright/test";

const PORT = 8789;
const SETUP_TOKEN = process.env.E2E_SETUP_TOKEN ?? "local-setup-token";
const PASSWORD = "correct horse battery staple";

test.setTimeout(60_000);

function bookUrl(name: string, testInfo: TestInfo, path = ""): string {
  return `http://${name}-${testInfo.project.name}.localhost:${PORT}${path}`;
}

function base32Decode(secret: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = secret.toUpperCase().replace(/=+$/, "");
  const bytes: number[] = [];
  let value = 0;
  let bits = 0;
  for (const character of clean) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error(`invalid base32 character ${character}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function totp(secret: string): string {
  const counter = Math.floor(Date.now() / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, "0");
}

async function setUpOwnerAndSignIn(
  page: Page,
  testInfo: TestInfo,
  book: string,
  email: string,
): Promise<void> {
  await page.goto(bookUrl(book, testInfo, "/app/setup"));
  await page.getByLabel("Setup token").fill(SETUP_TOKEN);
  await page.getByLabel("Name", { exact: true }).fill(`Owner ${book}`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Create owner" }).click();

  await expect(page.getByRole("heading", { name: "Set up two-factor" })).toBeVisible();
  const secret = await page.locator("[data-secret]").getAttribute("data-secret");
  expect(secret).toBeTruthy();
  if (!secret) throw new Error("missing TOTP secret");
  await page.getByLabel("6-digit code").fill(totp(secret));
  await page.getByRole("button", { name: "Enable two-factor" }).click();
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();
}

test("mobile: the nav bar stays collapsed behind a Menu toggle instead of pushing content down", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "desktop-chromium" ||
      testInfo.project.name === "desktop-firefox",
  );
  const book = "nadia";
  const email = `nadia-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  const navLinks = page.locator(".nav-panel summary");
  await expect(navLinks.first()).toBeHidden();

  const toggle = page.locator(".nav-toggle-label");
  await expect(toggle).toBeVisible();
  const toggleBox = await toggle.boundingBox();
  const viewport = page.viewportSize();
  expect(toggleBox).toBeTruthy();
  expect(viewport).toBeTruthy();
  // The collapsed bar itself is small -- nowhere near "half the screen".
  if (toggleBox && viewport) {
    expect(toggleBox.y + toggleBox.height).toBeLessThan(viewport.height * 0.2);
  }

  await toggle.click();
  await expect(navLinks.first()).toBeVisible();

  // "Prices" now lives inside the collapsible "Tools" group rather than as
  // a flat top-level link -- open that group before it becomes visible.
  await page.locator(".nav-group", { hasText: "Tools" }).locator("summary").click();
  await expect(page.locator(".nav-panel a", { hasText: "Prices" })).toBeVisible();
});

test("desktop: the nav bar shows inline with no Menu toggle", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-chromium" &&
      testInfo.project.name !== "desktop-firefox",
  );
  const book = "opal";
  const email = `opal-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await expect(page.locator(".nav-toggle-label")).toBeHidden();

  // "Prices" now lives inside the collapsible "Tools" group rather than as
  // a flat top-level link -- open that group before it becomes visible.
  await page.locator(".nav-group", { hasText: "Tools" }).locator("summary").click();
  await expect(page.locator(".nav-panel a", { hasText: "Prices" })).toBeVisible();
});
