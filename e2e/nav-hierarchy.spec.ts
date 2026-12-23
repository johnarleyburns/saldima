// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";

import { expect, type Page, type TestInfo, test } from "@playwright/test";

const PORT = 8789;
/** One connector address serves every book: `MCP_PUBLIC_URL` in wrangler.jsonc. */
const SHARED_MCP_URL = "http://mcp.localhost:8787/mcp";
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

/** Opens the mobile "Menu" toggle first, if it's the one showing on this project. */
async function openNavPanel(page: Page): Promise<void> {
  const toggle = page.locator(".nav-toggle-label");
  if (await toggle.isVisible()) {
    await toggle.click();
  }
}

// Every group and the real route each of its links must land on. This is
// the app's actual existing feature set -- nothing invented -- grouped per
// the redesign (Accounts/Register together; Invoices/Customers/Bills/
// Vendors/Receipts under Business; Reports/Budgets together; Scheduled/
// Prices under Tools; Settings/Vault/Audit together).
const GROUPS: Record<string, Array<{ link: string; heading: string | RegExp }>> = {
  Accounts: [
    { link: "Accounts", heading: "Accounts" },
    { link: "Journal", heading: "General Journal" },
  ],
  Business: [
    { link: "Invoices", heading: "Invoices" },
    { link: "Customers", heading: "Clients" },
    { link: "Bills", heading: "Bills" },
    { link: "Vendors", heading: "Vendors" },
    { link: "Receipts", heading: "Receipts" },
  ],
  Reports: [
    { link: "Reports", heading: /^Reports$/ },
    { link: "Budgets", heading: "Budgets" },
  ],
  Tools: [
    { link: "Scheduled", heading: "Scheduled transactions" },
    { link: "Prices", heading: "Prices" },
  ],
  Settings: [
    { link: "Settings", heading: "Settings" },
    { link: "Backup vault", heading: "Backup vault" },
    { link: "Audit", heading: /^Audit$/ },
  ],
};

test("the grouped main menu reaches every page in its feature set by clicking through it, not just by URL", async ({
  page,
}, testInfo) => {
  // Fifteen page loads in one test: more than the default minute on a slow machine.
  test.slow();
  const book = "hazel";
  const email = `hazel-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  for (const [groupName, items] of Object.entries(GROUPS)) {
    for (const { link, heading } of items) {
      // Start back at Books every time so each group starts collapsed.
      await page.goto(bookUrl(book, testInfo, "/app/books"));
      await openNavPanel(page);

      const group = page.locator(".nav-group", { hasText: groupName });
      await expect(group.locator("summary")).toBeVisible();
      await group.locator("summary").click();

      await group.getByRole("link", { name: link, exact: true }).click();
      await expect(page.getByRole("heading", { name: heading })).toBeVisible({
        timeout: 15_000,
      });
    }
  }

  // The two flat, ungrouped items are reachable directly, no group to open.
  await page.goto(bookUrl(book, testInfo, "/app/books"));
  await openNavPanel(page);
  await page
    .locator(".nav-panel")
    .getByRole("link", { name: "Help", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "Help" })).toBeVisible();
});

test("the Connect AI group opens a real popover per provider with a copy-pasteable /mcp URL and a link to that provider", async ({
  page,
}, testInfo) => {
  const book = "ivy";
  const email = `ivy-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await openNavPanel(page);
  const group = page.locator(".nav-group", { hasText: "Connect AI" });
  await group.locator("summary").click();

  const expectedMcpUrl = SHARED_MCP_URL;

  for (const [name, providerSite] of [
    ["Claude", "https://claude.ai"],
    ["ChatGPT", "https://chatgpt.com"],
    ["Gemini", "https://gemini.google.com"],
  ] as const) {
    await group.getByRole("button", { name, exact: true }).click();
    const popover = page.locator(".ai-popover", { hasText: `Connect ${name}` });
    await expect(popover).toBeVisible();
    await expect(popover.locator("code")).toHaveText(expectedMcpUrl);
    await expect(popover.getByRole("link", { name: /^Open / })).toHaveAttribute(
      "href",
      providerSite,
    );

    await popover.getByRole("button", { name: "Close" }).click();
    await expect(popover).toBeHidden();
  }
});

test("the Claude and ChatGPT popovers each link to the full setup guide, which shows this book's real /mcp address", async ({
  page,
}, testInfo) => {
  const book = "juno";
  const email = `juno-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  const expectedMcpUrl = SHARED_MCP_URL;

  for (const [name, anchor] of [
    ["Claude", "claude"],
    ["ChatGPT", "chatgpt"],
  ] as const) {
    await page.goto(bookUrl(book, testInfo, "/app/books"));
    await openNavPanel(page);
    const group = page.locator(".nav-group", { hasText: "Connect AI" });
    await group.locator("summary").click();
    await group.getByRole("button", { name, exact: true }).click();
    const popover = page.locator(".ai-popover", { hasText: `Connect ${name}` });
    await expect(popover).toBeVisible();
    await popover.getByRole("link", { name: "Step-by-step guide" }).click();

    await expect(page).toHaveURL(
      bookUrl(book, testInfo, `/app/help/connect-ai#${anchor}`),
    );
    await expect(
      page.getByRole("heading", { name: "Connect an AI assistant", level: 1 }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name, exact: true, level: 2 }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Approve on Saldima" }),
    ).toBeVisible();
    await expect(
      page.locator(".card", { hasText: "Saldima connector address" }).locator("code"),
    ).toHaveText(expectedMcpUrl);
  }

  // And Help itself reaches the guide.
  await page.goto(bookUrl(book, testInfo, "/app/help"));
  await page.getByRole("link", { name: "Step-by-step setup guide" }).click();
  await expect(
    page.getByRole("heading", { name: "Connect an AI assistant", level: 1 }),
  ).toBeVisible();
});
