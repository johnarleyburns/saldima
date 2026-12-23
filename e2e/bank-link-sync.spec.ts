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
    await page.getByLabel("Name", { exact: true }).fill("E2E Checking");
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

interface FakeBridgeTransaction {
  readonly id: string;
  readonly posted: number;
  readonly amount: string;
  readonly description: string;
}

/**
 * A fake bridge whose own transaction list can be mutated mid-test
 * (`setTransactions`, mirroring `FakeSimplefin.setAccounts` from the
 * unit-level fake) -- lets a test reproduce the same real-world shape a
 * normal sync's own 1-day overlap window cannot reach: a transaction that
 * only becomes visible to the bridge *after* an already-synced link's
 * `lastSyncedAt` watermark has advanced past it, so a plain second "Sync
 * now" genuinely cannot find it no matter how it's requested, while the
 * dedicated Backfill page's own wider, owner-chosen range still can.
 */
function startFakeSimplefinServerWithOldHistory(): Promise<{
  server: Server;
  port: number;
  requestedUrls: string[];
  setTransactions: (transactions: readonly FakeBridgeTransaction[]) => void;
}> {
  const requestedUrls: string[] = [];
  let transactions: readonly FakeBridgeTransaction[] = [];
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
        const filtered = transactions.filter(
          (transaction) => transaction.posted >= startDate,
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accounts: [
              {
                id: "e2e-backfill-checking",
                name: "E2E Backfill Checking",
                balance: "500.00",
                transactions: filtered,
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
      resolve({
        server,
        port,
        requestedUrls,
        setTransactions: (next) => {
          transactions = next;
        },
      });
    });
  });
}

/**
 * A fake bridge whose backing store genuinely has no transaction record
 * before a fixed instant (`historyFloorSeconds`), applied *before* the
 * request's own `start-date` filtering -- mirrors `FakeSimplefin`'s
 * `setHistoryAvailableFrom` (`packages/testkit/src/simplefin/fake-simplefin.ts`)
 * at the real-HTTP level this file's other fakes use, for the real owner
 * incident right after the dedicated Backfill page shipped: a full
 * multi-month backfill reported every month before a certain point as a
 * plain, unexplained "0 transactions found" even though real transactions
 * existed there, because that bridge simply had nothing to return for a
 * window entirely before the point its own history started -- no
 * `start-date` a caller sends can retrieve what the bridge never kept.
 */
function startFakeSimplefinServerWithHistoryFloor(
  transactions: readonly FakeBridgeTransaction[],
  historyFloorSeconds: number,
): Promise<{ server: Server; port: number }> {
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
        const query = new URL(url, "http://localhost").searchParams;
        const startDate = Number(query.get("start-date") ?? "0");
        const endDate = query.has("end-date")
          ? Number(query.get("end-date"))
          : Number.POSITIVE_INFINITY;
        const withinHistory = transactions.filter(
          (transaction) => transaction.posted >= historyFloorSeconds,
        );
        const filtered = withinHistory.filter(
          (transaction) =>
            transaction.posted >= startDate && transaction.posted < endDate,
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accounts: [
              {
                id: "e2e-history-floor-checking",
                name: "E2E History Floor Checking",
                balance: "500.00",
                transactions: filtered,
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

test("bank-link backfill: a full multi-month range against a bridge with no history before a fixed point reports every earlier month's real per-month count honestly, with the history-gap caveat shown", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  // A fixed calendar range (not wall-clock-relative) so every month's
  // expected count is deterministic: Feb-Apr 2024 have one real
  // transaction each, but the bridge's own history floor is set to May 1st
  // 2024, so Jan-Apr must all come back as genuine, unexplained zeros even
  // though Feb-Apr have real registered transactions -- the exact shape of
  // the real incident this spec exists to catch.
  const transactions: FakeBridgeTransaction[] = [
    {
      id: "e2e-floor-feb",
      posted: Math.floor(Date.UTC(2024, 1, 15, 12) / 1000),
      amount: "-11.00",
      description: "E2E Floor February",
    },
    {
      id: "e2e-floor-mar",
      posted: Math.floor(Date.UTC(2024, 2, 15, 12) / 1000),
      amount: "-22.00",
      description: "E2E Floor March",
    },
    {
      id: "e2e-floor-may",
      posted: Math.floor(Date.UTC(2024, 4, 15, 12) / 1000),
      amount: "-33.00",
      description: "E2E Floor May",
    },
  ];
  const historyFloorSeconds = Math.floor(Date.UTC(2024, 4, 1) / 1000);
  const { server, port } = await startFakeSimplefinServerWithHistoryFloor(
    transactions,
    historyFloorSeconds,
  );
  try {
    const book = "priya-history-floor";
    const email = `priya-history-floor-${testInfo.project.name}@example.test`;
    await setUpOwnerAndSignIn(page, testInfo, book, email);

    await clickNavLink(page, "Accounts");
    await page.getByRole("link", { name: "Add account" }).click();
    await page.getByLabel("Name", { exact: true }).fill("E2E History Floor Checking");
    await page.getByLabel("Type").selectOption("BANK");
    await page.getByRole("button", { name: "Add account" }).click();
    await expect(page.getByText("E2E History Floor Checking")).toBeVisible();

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
      .selectOption({ label: "E2E History Floor Checking" });
    await page.getByRole("button", { name: "Link this account" }).click();

    await expect(
      page.getByRole("heading", { name: "Linked bank accounts" }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Backfill…" }).click();
    await expect(page.getByRole("heading", { name: /Backfill/ })).toBeVisible();
    await page.getByLabel("From").fill("2024-01-01");
    await page.getByLabel("To").fill("2024-05-31");
    await page.getByRole("button", { name: "Start backfill" }).click();

    await expect(page.getByText("Done.")).toBeVisible({ timeout: 30_000 });

    // Real, correct per-month counts across the *full* range, not just the
    // months that happened to already work: January (genuinely nothing
    // registered) and February-April (real transactions registered, but
    // entirely before the bridge's own history floor) all honestly report
    // zero, while May -- on or after the floor -- reports its one real
    // transaction.
    await expect(page.getByText("January 2024: 0 transactions found")).toBeVisible();
    await expect(page.getByText("February 2024: 0 transactions found")).toBeVisible();
    await expect(page.getByText("March 2024: 0 transactions found")).toBeVisible();
    await expect(page.getByText("April 2024: 0 transactions found")).toBeVisible();
    await expect(page.getByText("May 2024: 1 transaction found")).toBeVisible();
    // No fabricated error -- the bridge gave no errlist explanation at all.
    await expect(page.locator(".error")).toHaveCount(0);
    // The real fix: an honest caveat instead of a bare "5 of 5 succeeded"
    // that would otherwise imply January-April are confidently, genuinely
    // empty.
    await expect(page.getByText(/bank's own connection|check your/i)).toBeVisible();

    await page.getByRole("link", { name: /Review and import/ }).click();
    await expect(page.getByRole("heading", { name: "Map transactions" })).toBeVisible();
    await expect(page.getByText("E2E Floor May")).toBeVisible();
    await expect(page.getByText("E2E Floor February")).toHaveCount(0);
    await expect(page.getByText("E2E Floor March")).toHaveCount(0);
  } finally {
    server.close();
  }
});

test("bank-link backfill: real click path -- a normal sync misses older history, the dedicated Backfill page pulls it in month by month without duplicating what was already imported", async ({
  page,
}, testInfo) => {
  // Several real sequential month-by-month round trips (the htmx chain
  // itself, against a real local `wrangler dev` process) take longer than
  // this file's default 60s budget leaves for everything else in this
  // test.
  test.setTimeout(90_000);
  const { server, port, requestedUrls, setTransactions } =
    await startFakeSimplefinServerWithOldHistory();
  try {
    const recentTimestamp = Math.floor(Date.now() / 1000) - 10 * 86400;
    const oldTimestamp = Math.floor(Date.now() / 1000) - 95 * 86400;
    setTransactions([
      {
        id: "e2e-backfill-recent",
        posted: recentTimestamp,
        amount: "-19.99",
        description: "E2E Coffee Roasters",
      },
    ]);

    const book = "priya-backfill";
    const email = `priya-backfill-${testInfo.project.name}@example.test`;
    await setUpOwnerAndSignIn(page, testInfo, book, email);

    await clickNavLink(page, "Accounts");
    await page.getByRole("link", { name: "Add account" }).click();
    await page.getByLabel("Name", { exact: true }).fill("E2E Backfill Checking");
    await page.getByLabel("Type").selectOption("BANK");
    await page.getByRole("button", { name: "Add account" }).click();
    await expect(page.getByText("E2E Backfill Checking")).toBeVisible();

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
      .selectOption({ label: "E2E Backfill Checking" });
    await page.getByRole("button", { name: "Link this account" }).click();

    // First "Sync now": only the recent transaction exists on the bridge
    // yet, so this is also what sets `lastSyncedAt`.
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

    // The real bank bridge now also reports an older, 95-real-day-old
    // transaction. A second plain "Sync now" uses only a 1-day overlap on
    // top of the `lastSyncedAt` the first sync just set -- nowhere close
    // to 95 days -- so it genuinely cannot reach it, the same real
    // everyday limitation the dedicated Backfill page exists to get past.
    setTransactions([
      {
        id: "e2e-backfill-recent",
        posted: recentTimestamp,
        amount: "-19.99",
        description: "E2E Coffee Roasters",
      },
      {
        id: "e2e-backfill-old",
        posted: oldTimestamp,
        amount: "-42.42",
        description: "E2E Old Supplies",
      },
    ]);
    await clickNavLink(page, "Settings");
    await page.getByRole("link", { name: "Linked bank accounts" }).click();
    await page.getByRole("button", { name: "Sync now" }).click();
    await expect(page.getByRole("heading", { name: "Map transactions" })).toBeVisible();
    await expect(page.getByText("E2E Old Supplies")).toHaveCount(0);

    // The dedicated Backfill page: an owner-chosen date range wide enough
    // to reach the older transaction, regardless of this link's own
    // `lastSyncedAt` watermark from the sync above. Replaces PR #167's
    // "Pull back further" day-count disclosure entirely -- see
    // `apps/web/src/book.ts`'s `SIMPLEFIN_BACKFILL_CHUNK_DAYS` doc comment.
    await clickNavLink(page, "Settings");
    await page.getByRole("link", { name: "Linked bank accounts" }).click();
    await page.getByRole("link", { name: "Backfill…" }).click();
    await expect(page.getByRole("heading", { name: /Backfill/ })).toBeVisible();
    const today = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 100 * 86400 * 1000).toISOString().slice(0, 10);
    await page.getByLabel("From").fill(from);
    await page.getByLabel("To").fill(today);
    // Hold htmx's step requests until the first state has been seen: on a
    // fast server the whole chain can finish before the first assertion.
    let releaseSteps = (): void => {};
    const stepsReleased = new Promise<void>((resolve) => {
      releaseSteps = resolve;
    });
    await page.route(/\/backfill\/[^/]+\/step$/, async (route) => {
      await stepsReleased;
      await route.continue();
    });
    await page.getByRole("button", { name: "Start backfill" }).click();

    // The server-rendered progress page's very first state, before htmx's
    // own `hx-trigger="load"` has fired even once: "Month 1 of n" and the
    // real `<progress>` bar, proving the owner's requested text/bar
    // feedback is really there -- not just a final "Done." screen that
    // happened to assemble itself in one server-side loop.
    await expect(page.getByText(/Month 1 of \d+/)).toBeVisible();
    await expect(page.locator("progress")).toBeVisible();
    releaseSteps();

    // The real htmx chain: each month is its own real request/response
    // round trip against this real local `wrangler dev` process, driving
    // itself with no further clicks until it reports done.
    await expect(page.getByText("Done.")).toBeVisible({ timeout: 30_000 });
    await page.getByRole("link", { name: /Review and import/ }).click();

    await expect(page.getByRole("heading", { name: "Map transactions" })).toBeVisible();
    // Both transactions come back from the wider range, but the one
    // already imported is flagged, not silently re-imported.
    await expect(page.getByRole("cell", { name: "E2E Old Supplies" })).toBeVisible();
    await expect(page.getByRole("cell", { name: "E2E Coffee Roasters" })).toBeVisible();
    await expect(page.getByText("1 possible duplicate")).toBeVisible();
    await page.getByRole("button", { name: /Import \d+ transaction/ }).click();

    await expect(page.getByRole("heading", { name: "Journal" })).toBeVisible();
    await expect(page.getByText("E2E Old Supplies")).toBeVisible();
    // The real assertion this test exists for: the already-imported
    // transaction appears exactly once in the real ledger, never twice.
    await expect(page.getByText("E2E Coffee Roasters")).toHaveCount(1);

    // Confirms the real fix: the backfill actually requested a window wide
    // enough to reach the older transaction, not just a UI label change.
    const accountFetches = requestedUrls.filter((requested) =>
      requested.startsWith("/simplefin/accounts"),
    );
    const requestedStartDates = accountFetches
      .map((requested) =>
        new URL(requested, "http://localhost").searchParams.get("start-date"),
      )
      .filter((value): value is string => value !== null)
      .map(Number);
    const widestRequested = Math.min(...requestedStartDates);
    const hundredDaysAgo = Math.floor(Date.now() / 1000) - 100 * 86400;
    // Allow generous slack for real wall-clock time elapsed during the test.
    expect(widestRequested).toBeLessThanOrEqual(hundredDaysAgo + 86400);
    // Direct, non-racy proof it really is month by month: a 100-day range
    // (the first plain sync's own listing call aside) issues several real
    // sequential HTTP requests, never one request for the whole range.
    expect(accountFetches.length).toBeGreaterThanOrEqual(4);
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
    await page.getByLabel("Name", { exact: true }).fill("E2E Missing-Data Checking");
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
