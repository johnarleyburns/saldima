// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountGuid, form, request, setupTenant } from "./bank-helpers.ts";
import { mcpClient } from "./mcp-client.ts";
import {
  type BookStubLike,
  mintAccessTokenForExistingOwner,
} from "./mcp-oauth-helpers.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): BookStubLike;
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);

async function book(tenant: string) {
  const stub = env.BOOK.get(env.BOOK.idFromName(tenant));
  const { cookie, checking } = await setupTenant(stub, Date.now());
  const accounts = await (
    await request(stub, "/app/accounts", { headers: { cookie } })
  ).text();
  const token = await mintAccessTokenForExistingOwner(stub, cookie);
  return {
    stub,
    cookie,
    checking,
    rent: accountGuid(accounts, "Rent"),
    sales: accountGuid(accounts, "Sales"),
    ...mcpClient(stub, token),
  };
}

type Book = Awaited<ReturnType<typeof book>>;

async function sale(t: Book, date: string, amount: string, docLink = "") {
  const response = await form(t.stub, "/app/journal", t.cookie, {
    date,
    description: `Sale ${amount}`,
    "split-account-0": t.checking,
    "split-amount-0": amount,
    "split-account-1": t.sales,
    "split-amount-1": `-${amount}`,
    ...(docLink ? { doc_link: docLink } : {}),
  });
  expect(response.status).toBe(302);
}

describe("MCP overview, activity and receipts", () => {
  it("counts this year's income the way the income statement does", async () => {
    const t = await book("tenant-mcp-this-year");
    const year = new Date().getUTCFullYear();
    const from = `${year}-01-01`;
    await sale(t, `${year - 1}-12-31`, "50.00");
    await sale(t, from, "20.00");
    const page = await request(t.stub, "/app/accounts", {
      headers: { cookie: t.cookie },
    });
    const equity = accountGuid(await page.text(), "Equity");
    // Closing the books empties the accounts. It does not undo the year.
    const closed = await t.call("close_book", {
      date: from,
      income_equity_account_id: equity,
      expense_equity_account_id: equity,
    });
    expect(closed.isError, JSON.stringify(closed)).toBeFalsy();
    expect((await t.ok("get_overview")).summary).toMatchObject({
      assets: "70.00",
      income: "20.00",
      expenses: "0.00",
      net_profit: "20.00",
      income_from: from,
    });
  });

  it("says when the bank last updated each account and when it was reconciled", async () => {
    const t = await book("tenant-mcp-freshness");
    const never = {
      bank_updated_at: null,
      bank_updated_by: null,
      reconciled_on: null,
      latest_transaction_on: null,
      waiting_since: null,
    };
    expect((await t.ok("get_overview")).freshness).toMatchObject(never);
    const page = async () =>
      (
        await request(t.stub, "/app/accounts", { headers: { cookie: t.cookie } })
      ).text();
    expect(await page()).toContain("Last bank update: never");

    const upload = new FormData();
    upload.set("target", t.checking);
    upload.set(
      "file",
      new File(["!Type:Bank\nD01/15/2026\nT100.00\nPClient\nLSales\n^\n"], "jan.qif"),
    );
    const batch = await request(t.stub, "/app/import/transactions", {
      method: "POST",
      headers: { cookie: t.cookie },
      body: upload,
    });
    const review = batch.headers.get("location") ?? "";
    expect(review).toMatch(/^\/app\/import\/transactions\/[0-9a-f]{32}/);
    // Uploaded, not imported yet: still nothing new in the book.
    expect((await t.ok("get_overview")).freshness).toMatchObject(never);
    const imported = await form(t.stub, review, t.cookie, { default_account: t.sales });
    expect(imported.status).toBe(302);

    const activity = await t.ok("get_account_activity", { account_id: t.checking });
    const split = await t.call("reconcile_split", {
      transaction_id: activity.entries[0].transaction_id,
      account_id: t.checking,
      state: "y",
      reconcile_date: "2026-01-31",
    });
    expect(split.isError, JSON.stringify(split)).toBeFalsy();

    const overview = await t.ok("get_overview");
    const checking = overview.accounts.find(
      (row: { id: string }) => row.id === t.checking,
    );
    expect(checking).toMatchObject({
      bank_updated_by: "statement",
      reconciled_on: "2026-01-31",
      latest_transaction_on: "2026-01-15",
      waiting_since: null,
    });
    expect(Date.now() - Date.parse(checking.bank_updated_at)).toBeLessThan(60_000);
    expect(overview.freshness).toEqual({
      bank_updated_at: checking.bank_updated_at,
      bank_updated_by: "statement",
      reconciled_on: "2026-01-31",
      latest_transaction_on: "2026-01-15",
      waiting_since: null,
      changed_at: expect.any(String),
      closed_through: null,
    });
    // A transaction dated ahead does not make the book look newer than it is.
    await sale(t, "2099-01-01", "5.00");
    expect((await t.ok("get_overview")).freshness.latest_transaction_on).toBe(
      "2026-01-15",
    );
    // Nor does an older one, entered later, make it look older.
    await sale(t, "2026-01-02", "7.00");
    const equity = accountGuid(await page(), "Equity");
    const closed = await t.call("close_book", {
      date: "2026-01-31",
      income_equity_account_id: equity,
      expense_equity_account_id: equity,
    });
    expect(closed.isError, JSON.stringify(closed)).toBeFalsy();
    expect((await t.ok("get_overview")).freshness).toMatchObject({
      latest_transaction_on: "2026-01-31",
      closed_through: "2026-01-31",
    });
    const html = await page();
    expect(html).toContain(checking.bank_updated_at);
    expect(html).toContain("Jan 31, 2026");
    expect(html).toContain("As of");
  });

  it("reads the whole small-business book in one call, to the cent with the balance sheet", async () => {
    const t = await book("tenant-mcp-overview");
    await sale(t, "2026-01-05", "1000.10");
    await sale(t, "2026-01-06", "0.20");
    const overview = await t.ok("get_overview");
    const sheet = (await t.call("balance_sheet")).structuredContent;
    expect(overview.totals).toEqual({
      assets: sheet.assets,
      liabilities: sheet.liabilities,
      net_worth: "1000.30",
      complete: true,
    });
    expect(overview.book.currency).toBe("USD");
    expect(overview.bank).toEqual({ links: 0, pending: 0, last_synced_at: null });

    const activity = await t.ok("get_account_activity", { account_id: t.checking });
    expect(activity.balance).toBe("1000.30");
    expect(activity.entries).toMatchObject([
      {
        amount: "0.20",
        running_balance: "1000.30",
        counter_account: { name: "Sales" },
      },
      { amount: "1000.10", running_balance: "1000.10" },
    ]);
    expect(
      await t.refused("get_account_activity", { account_id: "f".repeat(32) }),
    ).toMatchObject({ code: "not_found" });
    // Arguments the contract does not have are refused, not ignored.
    expect(await t.refused("get_overview", { book: "x" })).toMatchObject({
      code: "invalid_argument",
    });
  });

  it("returns a receipt as an image and its transaction to the frozen shape", async () => {
    const t = await book("tenant-mcp-receipt");
    const body = new FormData();
    body.set("description", "Harbor Office Supply");
    body.set("date", "2026-01-05");
    body.set("amount", "31.08");
    body.set("expense_account", t.rent);
    body.set("payment_account", t.checking);
    // The browser's label is wrong on purpose: only the bytes count.
    body.set("image", new File([PNG], "receipt.jpg", { type: "image/jpeg" }));
    const saved = await request(t.stub, "/app/receipts", {
      method: "POST",
      headers: { cookie: t.cookie },
      body,
    });
    expect(saved.status).toBe(302);
    const [entry] = (await t.ok("get_account_activity", { account_id: t.checking }))
      .entries;
    expect(entry).toMatchObject({ amount: "-31.08", has_receipt: true });

    const result = await t.call("get_receipt", {
      transaction_id: entry.transaction_id,
    });
    expect(result.structuredContent).toEqual({
      transaction_id: entry.transaction_id,
      mime_type: "image/png",
      size_bytes: PNG.byteLength,
    });
    const image = result.content.find((block) => block.type === "image");
    expect(image?.mimeType).toBe("image/png");
    expect(atob(image?.data ?? "").length).toBe(PNG.byteLength);

    const transaction = await t.ok("get_transaction", {
      transaction_id: entry.transaction_id,
    });
    expect(transaction.transaction.docLink).toMatch(/^receipts\//);
  });

  it("reads nothing for a link that is not one of our receipts", async () => {
    const t = await book("tenant-mcp-receipt-links");
    const links = [
      "https://example.com/receipt.jpg",
      "receipts/../../other/receipts/a.jpg",
      "../receipts/a.jpg",
    ];
    for (const [index, link] of links.entries()) {
      await sale(t, `2026-01-0${index + 1}`, `${index + 1}.00`, link);
    }
    const { entries } = await t.ok("get_account_activity", { account_id: t.checking });
    expect(entries).toHaveLength(links.length);
    for (const entry of entries) {
      expect(
        await t.refused("get_receipt", { transaction_id: entry.transaction_id }),
      ).toEqual({
        code: "not_found",
        message: "That transaction has no receipt image.",
        retryable: false,
      });
    }
    expect(
      await t.refused("get_transaction", { transaction_id: "f".repeat(32) }),
    ).toMatchObject({ code: "not_found" });
  });
});
