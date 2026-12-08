// SPDX-License-Identifier: AGPL-3.0-only
import { createServer, type IncomingMessage, type Server } from "node:http";

import { expect, test } from "@playwright/test";

import { clickNavLink, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

/**
 * The real owner-reported bug this spec exists to catch end to end: linking
 * a real SimpleFIN account worked, but syncing it reported "0 transactions"
 * for an account with real history, and some real-world bridge responses
 * (the `transactions` field is optional per the SimpleFIN protocol spec, see
 * `packages/importers/src/simplefin.ts`) crashed the sync route outright
 * with an unhandled exception -- a raw, unbranded 500 that looked to the
 * owner like being "redirected away from Saldima". Neither half of this was
 * ever covered end to end: `bank-link.spec.ts` deliberately stops short of
 * any network call (see its own doc comment) because this repo has no
 * injectable `FETCH` port reachable from a real `wrangler dev` process.
 *
 * This spec closes that gap a different way: `wrangler dev` is real
 * workerd, which really can make outbound `fetch()` calls to `127.0.0.1`
 * like any other local dev server, so a tiny real HTTP server standing in
 * for simplefin.org/the user's bank bridge lets every click -- including
 * the two real network calls (claim, then list accounts) -- run for real,
 * covering the exact click path a real owner takes: link bank account ->
 * sync -> see real transactions -> import.
 */
function startFakeSimplefinServer(): Promise<{
  server: Server;
  port: number;
  requestedUrls: string[];
}> {
  const requestedUrls: string[] = [];
  return new Promise((resolve) => {
    const server = createServer((req: IncomingMessage, res) => {
      const url = req.url ?? "";
      requestedUrls.push(url);
      if (req.method === "POST" && url === "/claim") {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        res.writeHead(200, { "content-type": "text/plain" });
        // A real SimpleFIN permanent Access URL: HTTP Basic-Auth
        // credentials embedded directly in the URL (see PR #133 /
        // `splitAccessUrl` for why that matters).
        res.end(`http://e2euser:e2epass@127.0.0.1:${port}/simplefin`);
        return;
      }
      if (req.method === "GET" && url.startsWith("/simplefin/accounts")) {
        const auth = req.headers.authorization;
        const expected = `Basic ${Buffer.from("e2euser:e2epass").toString("base64")}`;
        if (auth !== expected) {
          res.writeHead(403);
          res.end("missing or incorrect Authorization header");
          return;
        }
        const query = new URL(url, "http://localhost").searchParams;
        const startDate = query.get("start-date");
        const realHistoryTimestamp = Math.floor(Date.now() / 1000) - 5 * 86400;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accounts: [
              {
                id: "e2e-checking",
                name: "E2E Real Checking",
                balance: "1234.56",
                // Models the real bug this spec exists to catch: without
                // an explicit `start-date`, a real bridge sends back no
                // transaction history at all, even though the account
                // genuinely has some.
                transactions:
                  startDate === null
                    ? []
                    : [
                        {
                          id: "e2e-txn-1",
                          posted: realHistoryTimestamp,
                          amount: "-19.99",
                          description: "E2E Coffee Roasters",
                        },
                      ],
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
      resolve({ server, port, requestedUrls });
    });
  });
}

test("bank-link sync: real click path -- link a bank account, sync, see real transactions, and import them", async ({
  page,
}, testInfo) => {
  const { server, port, requestedUrls } = await startFakeSimplefinServer();
  try {
    const book = "priya";
    const email = `priya-${testInfo.project.name}@example.test`;
    await setUpOwnerAndSignIn(page, testInfo, book, email);

    await clickNavLink(page, "Accounts");
    await page.getByRole("link", { name: "Add account" }).click();
    await page.getByLabel("Name").fill("E2E Checking");
    await page.getByLabel("Type").selectOption("BANK");
    await page.getByRole("button", { name: "Add account" }).click();
    await expect(page.getByText("E2E Checking")).toBeVisible();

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
    await expect(page.getByText("E2E Real Checking")).toBeVisible();
    await page.getByLabel("Saldima account").selectOption({ label: "E2E Checking" });
    await page.getByRole("button", { name: "Link this account" }).click();

    await expect(
      page.getByRole("heading", { name: "Linked bank accounts" }),
    ).toBeVisible();
    await expect(page.getByText("E2E Real Checking")).toBeVisible();
    await page.getByRole("button", { name: "Sync now" }).click();

    await expect(page.getByRole("heading", { name: "Map transactions" })).toBeVisible();
    // The real regression check: a real account with real history shows
    // its real transaction, not "0 transactions".
    await expect(page.locator("p.muted").getByText("1 transaction")).toBeVisible();
    await expect(page.getByText("0 transactions")).toHaveCount(0);
    await expect(page.getByText("E2E Coffee Roasters")).toBeVisible();

    await page.getByRole("button", { name: "Import 1 transaction" }).click();
    await expect(page.getByRole("heading", { name: "Journal" })).toBeVisible();
    await expect(page.getByText("E2E Coffee Roasters")).toBeVisible();

    // Confirms the real fix: production sent a `start-date` on this sync.
    expect(requestedUrls.some((requested) => requested.includes("start-date="))).toBe(
      true,
    );
  } finally {
    server.close();
  }
});

/**
 * A fake bridge with one recent transaction (well inside the normal
 * 365-day first-sync lookback) and one old transaction 500 real days back
 * (outside it), both filtered by the real `start-date` query param exactly
 * like the fake above -- lets a test tell apart "the normal sync found
 * this" from "only the wider resync found this".
 */
function startFakeSimplefinServerWithOldHistory(): Promise<{
  server: Server;
  port: number;
  requestedUrls: string[];
}> {
  const requestedUrls: string[] = [];
  const recentTimestamp = Math.floor(Date.now() / 1000) - 10 * 86400;
  const oldTimestamp = Math.floor(Date.now() / 1000) - 500 * 86400;
  return new Promise((resolve) => {
    const server = createServer((req: IncomingMessage, res) => {
      const url = req.url ?? "";
      requestedUrls.push(url);
      if (req.method === "POST" && url === "/claim") {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`http://e2euser:e2epass@127.0.0.1:${port}/simplefin`);
        return;
      }
      if (req.method === "GET" && url.startsWith("/simplefin/accounts")) {
        const query = new URL(url, "http://localhost").searchParams;
        const startDate = Number(query.get("start-date") ?? "0");
        const transactions = [
          {
            id: "e2e-resync-recent",
            posted: recentTimestamp,
            amount: "-19.99",
            description: "E2E Coffee Roasters",
          },
          {
            id: "e2e-resync-old",
            posted: oldTimestamp,
            amount: "-42.42",
            description: "E2E Old Supplies",
          },
        ].filter((transaction) => transaction.posted >= startDate);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accounts: [
              {
                id: "e2e-resync-checking",
                name: "E2E Resync Checking",
                balance: "500.00",
                transactions,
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
      resolve({ server, port, requestedUrls });
    });
  });
}

test("bank-link resync: real click path -- a normal sync misses 500-day-old history, the adjustable resync pulls it in without duplicating what was already imported", async ({
  page,
}, testInfo) => {
  const { server, port, requestedUrls } =
    await startFakeSimplefinServerWithOldHistory();
  try {
    const book = "priya-resync";
    const email = `priya-resync-${testInfo.project.name}@example.test`;
    await setUpOwnerAndSignIn(page, testInfo, book, email);

    await clickNavLink(page, "Accounts");
    await page.getByRole("link", { name: "Add account" }).click();
    await page.getByLabel("Name").fill("E2E Resync Checking");
    await page.getByLabel("Type").selectOption("BANK");
    await page.getByRole("button", { name: "Add account" }).click();
    await expect(page.getByText("E2E Resync Checking")).toBeVisible();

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
    await page
      .getByLabel("Saldima account")
      .selectOption({ label: "E2E Resync Checking" });
    await page.getByRole("button", { name: "Link this account" }).click();

    // A normal "Sync now" uses the default lookback (365 days): it finds
    // the recent transaction but not the one 500 real days back.
    await expect(
      page.getByRole("heading", { name: "Linked bank accounts" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Sync now" }).click();
    await expect(page.getByRole("heading", { name: "Map transactions" })).toBeVisible();
    await expect(page.getByText("E2E Coffee Roasters")).toBeVisible();
    await expect(page.getByText("E2E Old Supplies")).toHaveCount(0);
    await page.getByRole("button", { name: "Import 1 transaction" }).click();
    await expect(page.getByRole("heading", { name: "Journal" })).toBeVisible();
    await expect(page.getByText("E2E Coffee Roasters")).toHaveCount(1);

    // The owner-adjustable resync action: a custom lookback wide enough to
    // reach the 500-day-old transaction, regardless of this link's own
    // `lastSyncedAt` watermark from the sync above.
    await clickNavLink(page, "Settings");
    await page.getByRole("link", { name: "Linked bank accounts" }).click();
    await page.locator("summary", { hasText: "Pull back further" }).click();
    await page
      .getByLabel("Pull history back to approximately this many days ago")
      .fill("600");
    await page.getByRole("button", { name: "Fetch earlier history" }).click();

    await expect(page.getByRole("heading", { name: "Map transactions" })).toBeVisible();
    // Both transactions come back from the wider window, but the one
    // already imported is flagged, not silently re-imported.
    await expect(page.getByText("E2E Old Supplies")).toBeVisible();
    await expect(page.getByText("E2E Coffee Roasters")).toBeVisible();
    await expect(page.getByText("1 possible duplicate")).toBeVisible();
    await page.getByRole("button", { name: "Import 2 transactions" }).click();

    await expect(page.getByRole("heading", { name: "Journal" })).toBeVisible();
    await expect(page.getByText("E2E Old Supplies")).toBeVisible();
    // The real assertion this test exists for: the already-imported
    // transaction appears exactly once in the real ledger, never twice.
    await expect(page.getByText("E2E Coffee Roasters")).toHaveCount(1);

    // Confirms the real fix: the resync actually requested a wider window
    // than the normal sync's default, not just a UI label change.
    const requestedStartDates = requestedUrls
      .map((requested) =>
        new URL(requested, "http://localhost").searchParams.get("start-date"),
      )
      .filter((value): value is string => value !== null)
      .map(Number);
    const widestRequested = Math.min(...requestedStartDates);
    const sixHundredDaysAgo = Math.floor(Date.now() / 1000) - 600 * 86400;
    // Allow generous slack for real wall-clock time elapsed during the test.
    expect(widestRequested).toBeLessThanOrEqual(sixHundredDaysAgo + 3600);
  } finally {
    server.close();
  }
});

/**
 * Real incident, covered end to end rather than only against the testkit
 * fake: the owner resynced a real, live SimpleFIN-linked account with a
 * 365-day lookback and got back only 50 recent transactions with no
 * explanation why. The one real, fixable gap found investigating it was
 * that `fetchSimplefinAccounts` fetched and discarded the real protocol's
 * own `errlist` field (simplefin.org/protocol.html v2.0.0) -- a bridge's
 * documented channel for saying "that's not all of it"
 * (`act.missingdata`: "Incomplete transaction listing. Try again later.").
 * This server returns real `errlist` JSON over a real HTTP connection that
 * real `wrangler dev` workerd fetches, the same way `startFakeSimplefinServer`
 * above proves the `start-date` fix end to end rather than only against
 * `FakeSimplefin` -- the exact kind of validation gap PR #156's own agent
 * was found to have left open (testkit-only, never against anything
 * resembling real bridge wire behaviour).
 */
function startFakeSimplefinServerWithMissingData(): Promise<{
  server: Server;
  port: number;
}> {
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
        const recentTimestamp = Math.floor(Date.now() / 1000) - 5 * 86400;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accounts: [
              {
                id: "e2e-missingdata-checking",
                name: "E2E Missing-Data Checking",
                balance: "500.00",
                transactions: [
                  {
                    id: "e2e-missingdata-txn",
                    posted: recentTimestamp,
                    amount: "-19.99",
                    description: "E2E Coffee Roasters",
                  },
                ],
              },
            ],
            // The real protocol's own structured diagnostics field, wire
            // field names (`account_id`) and all -- not this app's shape.
            errlist: [
              {
                code: "act.missingdata",
                msg: "Incomplete transaction listing. Try again later.",
                account_id: "e2e-missingdata-checking",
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

test("bank-link sync: real click path -- a real bridge's act.missingdata errlist entry reaches the mapping screen as an honest warning, never silently discarded", async ({
  page,
}, testInfo) => {
  const { server, port } = await startFakeSimplefinServerWithMissingData();
  try {
    const book = "priya-missingdata";
    const email = `priya-missingdata-${testInfo.project.name}@example.test`;
    await setUpOwnerAndSignIn(page, testInfo, book, email);

    await clickNavLink(page, "Accounts");
    await page.getByRole("link", { name: "Add account" }).click();
    await page.getByLabel("Name").fill("E2E Missing-Data Checking");
    await page.getByLabel("Type").selectOption("BANK");
    await page.getByRole("button", { name: "Add account" }).click();
    await expect(page.getByText("E2E Missing-Data Checking")).toBeVisible();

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
    await page
      .getByLabel("Saldima account")
      .selectOption({ label: "E2E Missing-Data Checking" });
    await page.getByRole("button", { name: "Link this account" }).click();

    await expect(
      page.getByRole("heading", { name: "Linked bank accounts" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Sync now" }).click();

    await expect(page.getByRole("heading", { name: "Map transactions" })).toBeVisible();
    // The real transaction that did come back is never hidden...
    await expect(page.getByText("E2E Coffee Roasters")).toBeVisible();
    // ...but the bridge's own real warning now reaches the owner instead of
    // vanishing, which is the real fix this spec exists to prove end to end.
    await expect(page.getByText("Incomplete transaction listing")).toBeVisible();
  } finally {
    server.close();
  }
});
