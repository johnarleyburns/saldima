// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Acts as the iPhone app from first sign-up to closing the account, over real
 * HTTP. Every reply is checked against the contract the app is built from, and
 * at the end every tool in that contract must have been used.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";

import { expect, type Page, test } from "@playwright/test";

import {
  companionContract,
  contractTool,
  expectMatchesContract,
  expectMatchesContractError,
} from "../packages/testkit/src/companion-contract.ts";
import { checkReplies, type RecordedReply } from "./companion-replies.ts";
import { virtualPhone } from "./helpers.ts";
import {
  exchangeCodeForTokens,
  MCP_ORIGIN,
  REDIRECT_URI,
  refreshTokens,
  sha256Base64Url,
} from "./mcp/helpers.ts";

test.setTimeout(90_000);

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);
const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/** The bank: one account, and three things that happened in it. */
async function fakeBank() {
  // On different days, because the order within one day is not fixed.
  const posted = (days: number) => Math.floor(daysAgo(days).getTime() / 1000);
  const accounts = [
    {
      id: "acct-1",
      name: "Business Checking 4417",
      balance: "1000.00",
      transactions: [
        {
          id: "t-fuel",
          posted: posted(3),
          amount: "-46.20",
          description: "QUICK STOP FUEL 0231",
        },
        {
          id: "t-supply",
          posted: posted(2),
          amount: "-84.17",
          description: "HARBOR OFFICE",
        },
        {
          id: "t-mine",
          posted: posted(1),
          amount: "-12.00",
          description: "NOT FOR THE BOOKS",
        },
      ],
    },
  ];
  const server = createServer((request, response) => {
    const { port } = server.address() as AddressInfo;
    if (request.url === "/claim") {
      response.end(`http://phone:secret@127.0.0.1:${port}/simplefin`);
    } else {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ accounts }));
    }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  const setupToken = Buffer.from(`http://127.0.0.1:${port}/claim`).toString("base64");
  return { setupToken, close: () => server.close() };
}

/** Calls tools the way the app does, and refuses any reply off the contract. */
function appClient(token: () => string) {
  const replies: RecordedReply[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: the contract checks each shape.
  type Reply = { status: number; structuredContent?: any; isError?: boolean };
  const send = async (name: string, args: object): Promise<Reply> => {
    const response = await fetch(`${MCP_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    if (response.status !== 200) return { status: response.status };
    const { result } = (await response.json()) as { result: Omit<Reply, "status"> };
    return { ...result, status: 200 };
  };
  return {
    replies,
    ok: async (name: string, args: object = {}) => {
      const result = await send(name, args);
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      expect(result.status, name).toBe(200);
      expectMatchesContract(name, result.structuredContent);
      replies.push({ tool: name, structuredContent: result.structuredContent });
      return result.structuredContent;
    },
    refused: async (name: string, args: object = {}): Promise<string> => {
      const result = await send(name, args);
      expect(result.isError, JSON.stringify(result)).toBe(true);
      expectMatchesContractError(result.structuredContent);
      replies.push({
        tool: name,
        isError: true,
        structuredContent: result.structuredContent,
      });
      return result.structuredContent.error.code;
    },
    status: async (name: string) => (await send(name, {})).status,
  };
}

const lastMail = async (page: Page, email: string) => {
  const reply = await page.request.get("http://127.0.0.1:2526/messages");
  const mail = (await reply.json()) as Array<{ to: string; text: string }>;
  return mail.findLast((message) => message.to === email)?.text ?? "";
};

async function signUp(page: Page, email: string, project: string) {
  const verifier = `${project}-companion-verifier-0123456789abcdefghijkl`;
  const query = new URLSearchParams({
    response_type: "code",
    client_id: "saldima-ios",
    redirect_uri: REDIRECT_URI,
    state: "phone",
    code_challenge: sha256Base64Url(verifier),
    code_challenge_method: "S256",
  });
  await page.goto(`${MCP_ORIGIN}/oauth/authorize?${query}`);
  await page.getByRole("link", { name: "Create an account" }).click();
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Enter the code" })).toBeVisible();
  const code = /code is (\d{6})/.exec(await lastMail(page, email))?.[1] ?? "";
  await page.getByLabel("6-digit code").fill(code);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Business name").fill("Alder Lane Insurance");
  await page.getByLabel("Type of business").selectOption("insurance-agency");
  await page.getByRole("button", { name: "Continue" }).click();
  const returned = page.waitForRequest((request) =>
    request.url().startsWith(REDIRECT_URI),
  );
  await page
    .getByRole("button", { name: "Create passkey" })
    .click({ noWaitAfter: true });
  const back = new URL((await returned).url());
  return exchangeCodeForTokens(
    "saldima-ios",
    back.searchParams.get("code") ?? "",
    verifier,
  );
}

interface Account {
  readonly id: string;
  readonly path: string;
  readonly type: string;
  readonly placeholder: boolean;
  readonly balance: string;
}

test("the iPhone app does everything it promises, from sign-up to goodbye", async ({
  page,
  browserName,
}, testInfo) => {
  test.skip(browserName !== "chromium", "only Chromium has a virtual authenticator");
  const project = testInfo.project.name;
  const startedAt = new Date();
  const email = `companion-${project}@example.test`;
  await virtualPhone(page);
  let { accessToken, refreshToken } = await signUp(page, email, project);
  const app = appClient(() => accessToken);

  // Nothing works until it is paid for, except paying and leaving.
  expect(await app.refused("get_overview")).toBe("subscription_required");
  expect(await app.refused("list_bank_links")).toBe("subscription_required");
  const unpaid = await app.ok("get_subscription");
  expect(unpaid.access).toBe(false);
  const transactionId = project === "android" ? "7101" : "7102";
  expect(
    await app.refused("redeem_app_store_purchase", { transaction_id: "7199" }),
  ).toBe("purchase_not_found");
  await fetch("http://127.0.0.1:2526/purchases", {
    method: "POST",
    body: JSON.stringify({
      originalTransactionId: transactionId,
      productId: unpaid.product_ids[0],
      status: 1,
      expiresDate: Date.now() + 30 * DAY,
      appAccountToken: unpaid.app_account_token,
    }),
  });
  const paid = await app.ok("redeem_app_store_purchase", {
    transaction_id: transactionId,
  });
  expect(paid).toMatchObject({ access: true, manage: "apple" });

  const overview = await app.ok("get_overview");
  expect(overview.book.name).toBe("Alder Lane Insurance");
  const usable = (type: string) =>
    (overview.accounts as Account[]).filter(
      (account) => account.type === type && !account.placeholder,
    );
  const [checking] = usable("BANK");
  const [expense, otherExpense] = usable("EXPENSE");
  if (!checking || !expense || !otherExpense) throw new Error("no accounts to use");

  // A receipt first, so the bank's copy of the same purchase has a match.
  const { image } = contractTool("create_receipt").example.arguments;
  const receipt = {
    idempotency_key: randomUUID(),
    image,
    date: isoDay(daysAgo(4)),
    description: "Harbor Office Supply",
    amount: "84.17",
    expense_account_id: expense.id,
    payment_account_id: checking.id,
  };
  const { transaction_id: supplies } = await app.ok("create_receipt", receipt);
  // The phone lost the reply and sends it again: still one transaction.
  expect((await app.ok("create_receipt", receipt)).transaction_id).toBe(supplies);

  const bank = await fakeBank();
  try {
    const claimed = await app.ok("claim_simplefin_token", {
      setup_token: bank.setupToken,
    });
    const { link_id: linkId } = await app.ok("create_bank_link", {
      connection_id: claimed.connection_id,
      simplefin_account_id: claimed.bank_accounts[0].simplefin_account_id,
      account_id: checking.id,
    });
    const synced = await app.ok("sync_bank_links");
    expect(synced).toMatchObject({ pending: 3 });
    expect((await app.ok("list_bank_links")).links).toMatchObject([
      { id: linkId, pending: 3 },
    ]);

    const { items } = await app.ok("list_pending_bank_transactions");
    const item = (amount: string) => {
      const found = items.find((row: { amount: string }) => row.amount === amount);
      if (!found) throw new Error(`the bank's ${amount} is missing`);
      return found;
    };
    const fuel = item("-46.20");
    const supply = item("-84.17");
    const personal = item("-12.00");
    expect(supply.possible_match).toMatchObject({
      transaction_id: supplies,
      has_receipt: true,
    });
    const committed = await app.ok("commit_pending_bank_transactions", {
      items: [
        { id: fuel.id, action: "import", account_id: otherExpense.id },
        { id: supply.id, action: "match", transaction_id: supplies },
        { id: personal.id, action: "skip" },
      ],
    });
    expect(committed.results.map((row: { status: string }) => row.status)).toEqual([
      "imported",
      "matched",
      "skipped",
    ]);
    expect(committed.pending).toBe(0);
    const imported = committed.results[0].transaction_id;

    await app.ok("attach_receipt", {
      idempotency_key: randomUUID(),
      transaction_id: imported,
      image,
    });
    expect(await app.ok("get_receipt", { transaction_id: imported })).toMatchObject({
      mime_type: "image/png",
    });
    const detail = await app.ok("get_transaction", { transaction_id: imported });
    const withFile = await app.ok("search_transactions", { has_doc_link: true });
    expect(
      withFile.transactions.map(
        (each: { docLink: string }) => each.docLink.split("/")[0],
      ),
    ).toEqual(["receipts", "receipts"]);
    expect(detail.transaction).toMatchObject({ simplefinId: "t-fuel" });

    // 84.17 once, not twice, and nothing for the one that was skipped.
    const activity = await app.ok("get_account_activity", { account_id: checking.id });
    expect(activity.balance).toBe("-130.37");
    expect(
      activity.entries
        .map((entry: { amount: string }) => entry.amount)
        .sort((left: string, right: string) => left.localeCompare(right)),
    ).toEqual(["-46.20", "-84.17"]);
    expect(
      activity.entries.every((entry: { has_receipt: boolean }) => entry.has_receipt),
    ).toBe(true);

    // The phone loses the reply to a refresh, and asks again with the old token.
    expect((await refreshTokens("saldima-ios", refreshToken)).status).toBe(200);
    const again = await refreshTokens("saldima-ios", refreshToken);
    expect(again.status).toBe(200);
    const fresh = (await again.json()) as {
      access_token: string;
      refresh_token: string;
    };
    accessToken = fresh.access_token;
    refreshToken = fresh.refresh_token;
    const after = await app.ok("get_overview");
    expect(
      (after.accounts as Account[]).find((account) => account.id === checking.id)
        ?.balance,
    ).toBe("-130.37");

    await app.ok("delete_bank_link", { link_id: linkId });
    expect((await app.ok("list_bank_links")).links).toEqual([]);
  } finally {
    bank.close();
  }

  // A second company, made in ChatGPT or on the website. The phone switches to it
  // and back without signing in again.
  await app.ok("create_book", { name: "Harbor Rentals", template: "property-rental" });
  const { books } = await app.ok("list_books");
  expect(overview.freshness.bank_updated_by).toBe(null);
  const bookNamed = (name: string) =>
    books.find((row: { name: string }) => row.name === name);
  await app.ok("switch_book", { book_id: bookNamed("Harbor Rentals").book_id });
  expect((await app.ok("get_overview")).book.name).toBe("Harbor Rentals");
  expect(await app.refused("switch_book", { book_id: "nope" })).toBe("not_found");
  await app.ok("switch_book", { book_id: overview.book.id });
  expect((await app.ok("get_overview")).book.name).toBe("Alder Lane Insurance");

  const link = await app.ok("create_export_link");
  const file = await fetch(link.url);
  expect(file.status).toBe(200);
  const book = gunzipSync(await file.arrayBuffer()).toString("utf8");
  expect(book).toContain("Harbor Office Supply");
  expect((await fetch(link.url)).status).toBe(404);

  expect(await app.refused("delete_saldima_account")).toBe("invalid_argument");
  const goodbye = await app.ok("delete_saldima_account", { confirm: "DELETE" });
  expect(goodbye.apple_subscription_active).toBe(true);
  expect(await app.status("get_overview")).toBe(401);
  expect((await refreshTokens("saldima-ios", refreshToken)).status).not.toBe(200);
  expect(await lastMail(page, email)).toContain("/app/account/undo?token=");

  const all = companionContract.tools.map((tool) => tool.name);
  const used = app.replies.filter((reply) => !reply.isError).map(({ tool }) => tool);
  expect([...new Set(used)].sort()).toEqual([...all].sort());
  checkReplies(app.replies, startedAt);
});
