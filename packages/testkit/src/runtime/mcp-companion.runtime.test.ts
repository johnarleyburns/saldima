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
