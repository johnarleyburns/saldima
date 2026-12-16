#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
//
// Generates the real product screenshots used on the public getting-started
// guide (apps/web/src/guide.ts's "/guide" page). Same real pattern as
// scripts/capture-marketing-screenshots.mjs (also not run in CI, also a
// one-off content-generation tool re-run by hand when the UI changes enough
// that the screenshots go stale): drives a real running dev server
// (pnpm dev, default http://localhost:8787) with Playwright/Chromium,
// walks the real first-run journey -- owner setup, a new book, adding an
// account, posting a transaction, running a report, the Reports hub's
// QuickBooks/tax-schedule export cards and the Import page's QuickBooks
// Desktop card, importing a real anonymised .gnucash fixture, and the
// bank-link setup-token screen -- and saves PNGs at a real desktop width
// and a real mobile width into
// apps/web/static/screenshots/ (tracked in git; see .gitignore's exception
// for that one subdirectory).
//
// Fixture data only, never real customer data: a throwaway demo tenant and
// fixtures/books/gronewald-gl-2024-12.gnucash, the same anonymised synthetic
// German SME ledger scripts/import-gronewald-fixture.ts built and
// scripts/capture-marketing-screenshots.mjs already uses.
//
// Usage: pnpm dev (in one terminal), then in another:
//   node scripts/capture-guide-screenshots.mjs

import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 8787;
const SETUP_TOKEN = process.env.E2E_SETUP_TOKEN ?? "local-setup-token";
const PASSWORD = "correct horse battery staple";
const TENANT = `guide-demo-${randomUUID().slice(0, 8)}`;
const FINAL_DIR = path.join(ROOT, "apps/web/static/screenshots");
// Screenshots are written here, not straight into FINAL_DIR, and only
// copied over at the very end, after the browser session is closed: wrangler
// dev watches apps/web/static/ (its Workers Assets directory) and reloads
// the Worker/Durable Object isolate the moment a file changes there, which
// raced a real page.goto()/click() still in flight here on a first attempt
// (a transient 503 on the setup POST that followed a mid-run screenshot
// write) and hung the run. Writing to a scratch directory during the run
// sidesteps that reload entirely.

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

async function shoot(
  page,
  scratchDir,
  file,
  { mobile = false, fullPage = false } = {},
) {
  await page.screenshot({
    path: path.join(scratchDir, `${file}-desktop.png`),
    fullPage,
  });
  if (mobile) {
    await page.setViewportSize(MOBILE);
    await page.screenshot({
      path: path.join(scratchDir, `${file}-mobile.png`),
      fullPage,
    });
    await page.setViewportSize(DESKTOP);
  }
}

async function main() {
  const scratchDir = await mkdtemp(path.join(os.tmpdir(), "saldima-guide-shots-"));
  const health = await fetch(`http://localhost:${PORT}/health`).catch(() => null);
  if (!health?.ok) {
    throw new Error(
      `dev server not reachable at http://localhost:${PORT} -- run "pnpm dev" first`,
    );
  }

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();

  // 1. Owner setup: the one form that creates the owner account *and* the
  // first book together (a "Chart of accounts" template picker lives right
  // on this page -- there's no separate "create your first book" screen).
  await page.goto(bookUrl("/app/setup"));
  await page.getByLabel("Setup token").fill(SETUP_TOKEN);
  await page.getByLabel("Chart of accounts").selectOption("personal");
  await page.getByLabel("Name").fill("Avery Quinn");
  await page.getByLabel("Email").fill("owner@guide-demo.example.test");
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await shoot(page, scratchDir, "guide-setup", { mobile: true });
  await page.getByRole("button", { name: "Create owner" }).click();

  // 2. TOTP enrolment is mandatory before anything else -- not screenshotted
  // (it's the same one-time secret/QR every book shows, not a distinct
  // "feature" screen worth a guide step), but required to get past.
  await page.getByRole("heading", { name: "Set up two-factor" }).waitFor();
  const secret = await page.locator("[data-secret]").getAttribute("data-secret");
  if (!secret) throw new Error("missing TOTP secret");
  await page.getByLabel("6-digit code").fill(totp(secret));
  await page.getByRole("button", { name: "Enable two-factor" }).click();
  await page.getByRole("heading", { name: "Books" }).waitFor();

  // 3. A second, named book for the everyday journey below -- leaves the
  // seeded default book from step 1 untouched, same as
  // e2e/gronewald-fixture.spec.ts's own convention.
  await page.getByLabel("Book name").fill("My Household Finances");
  await page.getByLabel("Chart of accounts").selectOption("personal");
  await page.getByRole("button", { name: "Create book" }).click();
  await page.getByRole("heading", { name: "Accounts" }).waitFor();

  // 4. Add an account: a real top-level Income account a reader would
  // actually want (not one the "Personal" template already seeds).
  await page.goto(bookUrl("/app/accounts/new"));
  await page.getByLabel("Name").fill("Side Gig Income");
  await page.getByLabel("Type").selectOption("INCOME");
  await shoot(page, scratchDir, "guide-new-account");
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByText("Side Gig Income").waitFor();

  // 5. Post a real, balanced two-split transaction between the template's
  // own checking account and the new income account.
  await page.goto(bookUrl("/app/journal/new"));
  await page.getByLabel("Description").fill("Freelance design payment");
  await page
    .locator("#split-account-0")
    .selectOption({ label: "Assets:Bank:Checking" });
  await page.locator("#split-amount-0").fill("350.00");
  await page.locator("#split-account-1").selectOption({ label: "Side Gig Income" });
  await page.locator("#split-amount-1").fill("-350.00");
  await shoot(page, scratchDir, "guide-new-transaction");
  await page.getByRole("button", { name: "Post transaction" }).click();
  await page.getByRole("heading", { name: "General Journal" }).waitFor();

  // 6. Accounts and the Journal, now with a real posted transaction behind
  // them -- captured after posting, not before, so the balances and the
  // entry itself are real rather than a zeroed-out empty state.
  await page.goto(bookUrl("/app/accounts"));
  await page.getByRole("heading", { name: "Accounts" }).waitFor();
  await shoot(page, scratchDir, "guide-accounts", { mobile: true });

  await page.goto(bookUrl("/app/journal"));
  await page.getByRole("heading", { name: "General Journal" }).waitFor();
  await shoot(page, scratchDir, "guide-journal", { mobile: true });

  // 7. Income Statement: today's transaction falls inside the report's own
  // default year-to-date range, so no explicit from/to is needed here
  // (unlike the marketing script's capture of the 2024 Gronewald fixture).
  // Same pitfall that script's own comments flag: a plain viewport
  // screenshot would show only the date-range form, with the actual
  // figures table below the fold, so scroll the results into view first.
  await page.goto(bookUrl("/app/reports/income-statement"));
  await page.getByRole("heading", { name: "Income Statement" }).waitFor();
  await page.getByText("Total revenue").scrollIntoViewIfNeeded();
  await shoot(page, scratchDir, "guide-report");

  // 7b. The Reports hub's own Export and Tax schedules cards (Phases 1b/2/3:
  // QuickBooks IIF/CSV/Excel export and the Schedule C/E tax report), and
  // the Import page's QuickBooks Desktop card (Phase 4) -- both full-page
  // captures, since each page's relevant card sits below the fold at this
  // viewport height and `getByRole("heading", { name: "Reports" })` alone
  // strict-mode-matches both the page's own <h1> and the "More reports"
  // card's <h3>, so this skips a scroll-to-element call in favour of
  // capturing the whole page.
  await page.goto(bookUrl("/app/reports"));
  await page.getByRole("heading", { name: "Reports", exact: true, level: 1 }).waitFor();
  await shoot(page, scratchDir, "guide-reports-export", { fullPage: true });

  await page.goto(bookUrl("/app/import"));
  await page.getByRole("heading", { name: "Import a GnuCash book" }).waitFor();
  await shoot(page, scratchDir, "guide-quickbooks-import", { fullPage: true });

  // 8. Linking a bank account: the real, blank Setup Token screen. Left
  // unfilled deliberately -- it's a real credential field, and this
  // repo's own e2e suite (bank-link.spec.ts) documents that actually
  // claiming a SimpleFIN token needs a real outbound network call this
  // tooling never makes, so there's no "linked and synced" state to show
  // honestly here anyway.
  await page.goto(bookUrl("/app/settings/bank-accounts"));
  await page.getByRole("heading", { name: "Linked bank accounts" }).waitFor();
  await page.getByRole("link", { name: "Link a bank account" }).click();
  await page.getByRole("heading", { name: "Link a bank account" }).waitFor();
  await shoot(page, scratchDir, "guide-bank-link");

  // 9. Importing an existing GnuCash file: its own book, so the import
  // (which replaces the *active* book's accounts and transactions) never
  // touches "My Household Finances" above.
  await page.goto(bookUrl("/app/books"));
  await page.getByLabel("Book name").fill("My Existing GnuCash Book");
  await page.getByLabel("Chart of accounts").selectOption("personal");
  await page.getByRole("button", { name: "Create book" }).click();
  await page.getByRole("heading", { name: "Accounts" }).waitFor();

  await page.goto(bookUrl("/app/import"));
  await page.getByLabel("Book file").setInputFiles({
    name: "gronewald-gl-2024-12.gnucash",
    mimeType: "application/gzip",
    buffer: readFileSync(
      path.join(ROOT, "fixtures/books/gronewald-gl-2024-12.gnucash"),
    ),
  });
  await shoot(page, scratchDir, "guide-import");

  await browser.close();

  // Only now does anything land in wrangler dev's watched assets directory,
  // after every page action above is safely done.
  await mkdir(FINAL_DIR, { recursive: true });
  await cp(scratchDir, FINAL_DIR, { recursive: true });
  await rm(scratchDir, { recursive: true, force: true });
  console.log(`Wrote screenshots to ${FINAL_DIR}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
