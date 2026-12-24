// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Shared setup helpers for the newer e2e spec files (book-management,
 * customers-vendors, bank-link, export). The older spec files in this
 * directory each inline their own copy of these same few functions; new
 * files import from here instead so a future pass can migrate the rest
 * without touching this module's call sites.
 */
import { createHmac } from "node:crypto";

import {
  type CDPSession,
  expect,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

export const PORT = 8789;
export const SETUP_TOKEN = process.env.E2E_SETUP_TOKEN ?? "local-setup-token";
export const PASSWORD = "correct horse battery staple";

export function bookUrl(name: string, testInfo: TestInfo, path = ""): string {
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

export function totp(secret: string): string {
  const counter = Math.floor(Date.now() / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, "0");
}

/** Signs up a fresh owner, enrolls TOTP, and lands in the active book's Accounts page. */
export async function setUpOwnerAndSignIn(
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

/**
 * Nav links live behind a collapsed Menu toggle below the desktop
 * breakpoint, and -- since the hierarchical main menu (#136) -- most links
 * also live inside a `<details class="nav-group">` disclosure that starts
 * closed, so an unopened group's own links are present in the DOM but not
 * visible/clickable. Opens that link's own group first if needed (same
 * `.nav-group` + `<summary>` pattern `nav-hierarchy.spec.ts`/
 * `mobile-nav.spec.ts` use directly) before clicking it.
 */
export async function clickNavLink(page: Page, name: string): Promise<void> {
  const toggle = page.locator(".nav-toggle-label");
  if (await toggle.isVisible()) await toggle.click();
  // With more than one book, "Books" is a menu and its page is "Manage books".
  const wanted = name === "Books" ? /^(Manage books|Books)$/ : name;
  const link = page
    .getByRole("navigation")
    .getByRole("link", { name: wanted, exact: true });
  if (!(await link.isVisible().catch(() => false))) {
    // Matching by text, same as `nav-hierarchy.spec.ts`/`mobile-nav.spec.ts`
    // do directly: a `has: link` filter here can't work, since `link` is
    // itself qualified by an ancestor `role=navigation` locator, which
    // `.nav-group` (nested *inside* `<nav>`, not the other way around)
    // can never contain as a descendant.
    const group = page.locator(".nav-group", { hasText: name }).first();
    if ((await group.count()) > 0) await group.locator("summary").click();
  }
  await link.click();
}

export async function addAccount(
  page: Page,
  testInfo: TestInfo,
  book: string,
  name: string,
  type: string,
): Promise<void> {
  await page.goto(bookUrl(book, testInfo, "/app/accounts/new"));
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Type").selectOption(type);
  await page.getByRole("button", { name: "Add account" }).click();
  await expect(page.getByText(name)).toBeVisible();
}

/**
 * Counts the distinct visual rows a set of controls occupies, clustering
 * vertical centres within `tolerance` px (a labelled input beside a select
 * or button differs in height by a few pixels). The layout specs use this
 * to assert real positions -- "these fields share one row on desktop, each
 * stacks on its own row on mobile" -- rather than a CSS class name.
 */
export async function visualRowsOf(items: Locator, tolerance = 16): Promise<number> {
  const centres: number[] = [];
  for (const item of await items.all()) {
    const box = await item.boundingBox();
    expect(
      box,
      "every measured control must be visible and have a layout box",
    ).not.toBeNull();
    if (box) centres.push(box.y + box.height / 2);
  }
  centres.sort((a, b) => a - b);
  let rows = 0;
  let last = Number.NEGATIVE_INFINITY;
  for (const centre of centres) {
    if (centre - last > tolerance) rows += 1;
    last = centre;
  }
  return rows;
}

/** Gives this browser a phone's passkey store, answered without a prompt. */
export async function virtualPhone(page: Page): Promise<[CDPSession, string]> {
  const session = await page.context().newCDPSession(page);
  await session.send("WebAuthn.enable");
  const { authenticatorId } = await session.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return [session, authenticatorId];
}
