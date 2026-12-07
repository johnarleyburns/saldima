#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
//
// Generates the real product screenshots used on the logged-out marketing
// page (apps/web/src/app.ts's "/" handler). Not run in CI and not part of
// the Playwright e2e suite -- this is a one-off content-generation tool,
// re-run by hand whenever the UI changes enough that the screenshots go
// stale. It drives a real running dev server (pnpm dev, default
// http://localhost:8787) with Playwright/Chromium, sets up a throwaway
// tenant, imports the same anonymised synthetic "Gronewald" GnuCash fixture
// the e2e suite uses (fixtures/books/gronewald-gl-2024-12.gnucash -- never
// real customer data), adds one receipt with a synthetic photo, and saves
// PNGs at both a real desktop width and a real mobile width into
// apps/web/static/screenshots/ (tracked in git; see .gitignore's exception
// for that one subdirectory -- everything else under apps/web/static/ is
// build output from scripts/build-client.mjs and stays untracked).
//
// Usage: pnpm dev (in one terminal), then in another:
//   node scripts/capture-marketing-screenshots.mjs

import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 8787;
const SETUP_TOKEN = process.env.E2E_SETUP_TOKEN ?? "local-setup-token";
const PASSWORD = "correct horse battery staple";
const TENANT = "gronewald-shots";
const OUT_DIR = path.join(ROOT, "apps/web/static/screenshots");

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 }; // iPhone 15 logical viewport

function bookUrl(path = "") {
  return `http://${TENANT}.localhost:${PORT}${path}`;
}

function base32Decode(secret) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = secret.toUpperCase().replace(/=+$/, "");
  const bytes = [];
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

function totp(secret) {
  const counter = Math.floor(Date.now() / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = digest.at(-1) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, "0");
}

async function clickNavLink(page, name) {
  const toggle = page.locator(".nav-toggle-label");
  if (await toggle.isVisible()) await toggle.click();
  const link = page.getByRole("navigation").getByRole("link", { name });
  if (!(await link.isVisible().catch(() => false))) {
    const group = page.locator(".nav-group", { hasText: name }).first();
    if ((await group.count()) > 0) await group.locator("summary").click();
  }
  await link.click();
}

// A tiny, valid 1x1 PNG, synthesised in-memory -- not a real photo, but a
// real image file the receipt upload will actually decode and store, which
// is what "realistic but synthetic" means here.
const SYNTHETIC_RECEIPT_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const health = await fetch(`http://localhost:${PORT}/health`).catch(() => null);
  if (!health?.ok) {
    throw new Error(
      `dev server not reachable at http://localhost:${PORT} -- run "pnpm dev" first`,
    );
  }

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();

  // 1. Owner setup + TOTP enrolment (same flow every e2e spec drives).
  await page.goto(bookUrl("/app/setup"));
  await page.getByLabel("Setup token").fill(SETUP_TOKEN);
  await page.getByLabel("Name").fill("Owner Gronewald");
  await page.getByLabel("Email").fill("owner@gronewald-shots.example.test");
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Create owner" }).click();
  await page.getByRole("heading", { name: "Set up two-factor" }).waitFor();
  const secret = await page.locator("[data-secret]").getAttribute("data-secret");
  if (!secret) throw new Error("missing TOTP secret");
  await page.getByLabel("6-digit code").fill(totp(secret));
  await page.getByRole("button", { name: "Enable two-factor" }).click();
  await page.getByRole("heading", { name: "Books" }).waitFor();

  // 2. A named company, then import the real anonymised Gronewald fixture
  // (3,305 balanced journal entries across 22 real GnuCash accounts) so
  // every screenshot shows a book that actually looks used, not a
  // hand-built toy with three rows.
  await clickNavLink(page, "Books");
  await page.getByLabel("Company name").fill("Gronewald Supply Co.");
  await page.getByLabel("Chart of accounts").selectOption("personal");
  await page.getByRole("button", { name: "Create company" }).click();
  await page.getByRole("heading", { name: "Accounts" }).waitFor();

  await page.goto(bookUrl("/app/import"));
  await page.getByLabel("Book file").setInputFiles({
    name: "gronewald-gl-2024-12.gnucash",
    mimeType: "application/gzip",
    buffer: readFileSync(
      path.join(ROOT, "fixtures/books/gronewald-gl-2024-12.gnucash"),
    ),
  });
  await page.getByRole("button", { name: "Import" }).click();
  await page.getByRole("heading", { name: "Accounts" }).waitFor();

  // 3. Capture Accounts and the Journal/register *before* adding the
  // receipt below -- both sort most-recent-first, and the receipt's
  // today's-date transaction would otherwise sit alone at the top of the
  // Journal screenshot ahead of the imported fixture's 2024 history.
  // Income Statement needs an explicit period that overlaps the fixture's
  // dates (it's imported with 2024 postings, so a default
  // year-to-date-2026 range would show "No revenue/expenses" -- a real but
  // misleadingly empty-looking screenshot) and scrolls its results card
  // into view before capturing (a plain viewport screenshot would otherwise
  // show only the date-range form, with the actual figures table below the
  // fold -- and a fullPage capture makes a hugely tall, narrow image on the
  // mobile viewport, 390x2178, that breaks the gallery's layout next to the
  // other 1440x900/390x844 shots).
  const scrollIntoViewShots = new Set(["income-statement"]);
  const shots = [
    { path: "/app/accounts", heading: "Accounts", file: "accounts" },
    { path: "/app/journal", heading: "General Journal", file: "journal" },
    {
      path: "/app/reports/income-statement?from=2024-01-01&to=2024-12-31",
      heading: "Income Statement",
      file: "income-statement",
    },
  ];

  async function captureAll(suffix) {
    for (const shot of shots) {
      await page.goto(bookUrl(shot.path));
      await page.getByRole("heading", { name: shot.heading }).waitFor();
      if (scrollIntoViewShots.has(shot.file)) {
        await page.getByText("Total revenue").scrollIntoViewIfNeeded();
      }
      await page.screenshot({ path: path.join(OUT_DIR, `${shot.file}-${suffix}.png`) });
    }
  }

  await captureAll("desktop");
  await page.setViewportSize(MOBILE);
  await captureAll("mobile");
  await page.setViewportSize(DESKTOP);

  // 4. A few real receipts, so the Receipts screenshot shows an actually
  // used page instead of a near-empty one. Captured last and separately
  // since each adds a today's-date transaction that would otherwise sit
  // ahead of the imported fixture's 2024 history in the Journal screenshot.
  const receipts = [
    { description: "Office supplies — Buroshop Mueller", amount: "48.30" },
    { description: "Fuel — Shell Tankstelle", amount: "62.15" },
    { description: "Client lunch — Gasthaus Linde", amount: "34.80" },
  ];
  for (const receipt of receipts) {
    await page.goto(bookUrl("/app/receipts/new"));
    await page.getByLabel("Receipt photo").setInputFiles({
      name: "receipt.png",
      mimeType: "image/png",
      buffer: SYNTHETIC_RECEIPT_PNG,
    });
    await page.getByLabel("Description").fill(receipt.description);
    await page.getByLabel("Amount").fill(receipt.amount);
    await page.getByRole("button", { name: "Post expense" }).click();
    await page.getByRole("heading", { name: "Receipts" }).waitFor();
  }

  await page.goto(bookUrl("/app/receipts"));
  await page.getByRole("heading", { name: "Receipts" }).waitFor();
  await page.screenshot({ path: path.join(OUT_DIR, "receipts-desktop.png") });
  await page.setViewportSize(MOBILE);
  await page.goto(bookUrl("/app/receipts"));
  await page.getByRole("heading", { name: "Receipts" }).waitFor();
  await page.screenshot({ path: path.join(OUT_DIR, "receipts-mobile.png") });

  await browser.close();
  console.log(`Wrote screenshots to ${OUT_DIR}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
