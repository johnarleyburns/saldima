// SPDX-License-Identifier: AGPL-3.0-only
import { createServer, type IncomingMessage, type Server } from "node:http";

import { expect, type Page, test } from "@playwright/test";

import { clickNavLink, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

/**
 * Real owner report: "The bank linking screen with Sync button is horribly
 * formatted on mobile with the Sync button going way off the screen and a
 * lot of text squashed into a single narrow column taking up pages."
 *
 * Root cause: `bankAccountsPage` (and `pickBankAccountPage`, the "Choose an
 * account" step of the same linking flow) wrapped each rich, multi-element
 * `<li class="card">` row -- name/arrow/target, a "Last synced" paragraph, a
 * "Sync now" form, a "Resync history..." disclosure with its own form, and
 * an "Unlink" form -- in `<ul class="journal">`. `.journal li` in
 * `apps/web/src/design.ts` is `display: flex; justify-content: space-between`,
 * a layout meant for a simple two-span row (an account name and a right-
 * aligned amount, as used for real journal/split rows elsewhere in this
 * file). Applied to a `<li>` with many block-level children instead, it
 * forces every child onto one unwrapped flex row: each child gets squeezed
 * into its own narrow flex column (the squashed single-column text the
 * owner saw), and the row's total min-content width exceeds a real phone
 * viewport, pushing the trailing "Unlink" button off screen and forcing
 * horizontal page scroll. Every other rich `<li class="card">` list in this
 * file (books, customers, vendors, invoices, bills, receipts) instead uses
 * a plain `<ul style="list-style:none;padding:0">` with no flex, which lays
 * out each card's children as normal stacked blocks -- the fix here matches
 * that existing, working convention instead of inventing a new one.
 */
function startFakeSimplefinServer(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req: IncomingMessage, res) => {
      const url = req.url ?? "";
      if (req.method === "POST" && url === "/claim") {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`http://e2euser:e2epass@127.0.0.1:${port}/simplefin`);
        return;
      }
      if (req.method === "GET" && url.startsWith("/simplefin/accounts")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accounts: [
              {
                // A real, longish institution/account name -- the kind of
                // unbreakable-looking running text that first exposed the
                // squashed-column symptom.
                id: "mobile-layout-checking",
                name: "Mobile Layout Household Checking",
                balance: "1234.56",
                transactions: [],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, port });
    });
  });
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(
    scrollWidth,
    `page content (${scrollWidth}px) must not force horizontal scroll past the viewport (${clientWidth}px)`,
  ).toBeLessThanOrEqual(clientWidth);
}

async function assertWithinViewport(
  page: Page,
  locator: ReturnType<Page["getByRole"]>,
): Promise<void> {
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  const box = await locator.boundingBox();
  expect(box, "element must be visible and have a layout box").not.toBeNull();
  if (box && viewport) {
    expect(box.x, "element's left edge must not be off screen").toBeGreaterThanOrEqual(
      0,
    );
    expect(
      box.x + box.width,
      "element's right edge must stay within the real viewport width",
    ).toBeLessThanOrEqual(viewport.width);
  }
}

/** Links one real bank account through the real click path and lands back on "Linked bank accounts". */
async function linkOneBankAccount(
  page: Page,
  testInfo: Parameters<typeof setUpOwnerAndSignIn>[1],
  port: number,
  book: string,
): Promise<void> {
  const email = `${book}-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await clickNavLink(page, "Accounts");
  await page.getByRole("link", { name: "Add account" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Mobile Layout Checking");
  await page.getByLabel("Type").selectOption("BANK");
  await page.getByRole("button", { name: "Add account" }).click();
  await expect(page.getByText("Mobile Layout Checking")).toBeVisible();

  await clickNavLink(page, "Settings");
  await page.getByRole("link", { name: "Linked bank accounts" }).click();
  await page.getByRole("link", { name: "Link a bank account" }).click();
  await expect(page.locator("#setup-token")).toBeVisible();

  const claimUrl = `http://127.0.0.1:${port}/claim`;
  const setupToken = Buffer.from(claimUrl).toString("base64");
  await page.locator("#setup-token").fill(setupToken);
  await page.getByRole("button", { name: "Claim setup token" }).click();

  await expect(page.getByRole("heading", { name: "Choose an account" })).toBeVisible();
  await page
    .getByLabel("Saldima account")
    .selectOption({ label: "Mobile Layout Checking" });
  await page.getByRole("button", { name: "Link this account" }).click();

  await expect(
    page.getByRole("heading", { name: "Linked bank accounts" }),
  ).toBeVisible();
}

test("mobile: the linked bank accounts page keeps the Sync, Backfill and Unlink buttons on screen with no horizontal scroll", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { server, port } = await startFakeSimplefinServer();
  try {
    await linkOneBankAccount(page, testInfo, port, "mobile-layout");

    await assertWithinViewport(page, page.getByRole("button", { name: "Sync now" }));
    await assertWithinViewport(page, page.getByRole("link", { name: "Backfill…" }));
    await assertWithinViewport(page, page.getByRole("button", { name: "Unlink" }));
    await assertNoHorizontalOverflow(page);

    // The dedicated Backfill page (replaces PR #167's "Pull back
    // further..." disclosure entirely) must not push its own date inputs
    // or submit button off screen either.
    await page.getByRole("link", { name: "Backfill…" }).click();
    await assertWithinViewport(page, page.getByLabel("From"));
    await assertWithinViewport(page, page.getByLabel("To"));
    await assertWithinViewport(
      page,
      page.getByRole("button", { name: "Start backfill" }),
    );
    await assertNoHorizontalOverflow(page);
  } finally {
    server.close();
  }
});

test("mobile: the 'Choose an account' step of the same linking flow also keeps its button on screen with no horizontal scroll", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { server, port } = await startFakeSimplefinServer();
  try {
    const book = "mobile-layout-pick";
    const email = `${book}-${testInfo.project.name}@example.test`;
    await setUpOwnerAndSignIn(page, testInfo, book, email);

    await clickNavLink(page, "Accounts");
    await page.getByRole("link", { name: "Add account" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Mobile Layout Checking");
    await page.getByLabel("Type").selectOption("BANK");
    await page.getByRole("button", { name: "Add account" }).click();
    await expect(page.getByText("Mobile Layout Checking")).toBeVisible();

    await clickNavLink(page, "Settings");
    await page.getByRole("link", { name: "Linked bank accounts" }).click();
    await page.getByRole("link", { name: "Link a bank account" }).click();
    await expect(page.locator("#setup-token")).toBeVisible();

    const claimUrl = `http://127.0.0.1:${port}/claim`;
    const setupToken = Buffer.from(claimUrl).toString("base64");
    await page.locator("#setup-token").fill(setupToken);
    await page.getByRole("button", { name: "Claim setup token" }).click();

    await expect(
      page.getByRole("heading", { name: "Choose an account" }),
    ).toBeVisible();
    await assertWithinViewport(
      page,
      page.getByRole("button", { name: "Link this account" }),
    );
    await assertNoHorizontalOverflow(page);
  } finally {
    server.close();
  }
});

test("desktop: the linked bank accounts page still renders the full-width card list with no regression", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { server, port } = await startFakeSimplefinServer();
  try {
    await linkOneBankAccount(page, testInfo, port, "desktop-layout");

    await assertWithinViewport(page, page.getByRole("button", { name: "Sync now" }));
    await assertWithinViewport(page, page.getByRole("button", { name: "Unlink" }));
    await assertNoHorizontalOverflow(page);
  } finally {
    server.close();
  }
});
