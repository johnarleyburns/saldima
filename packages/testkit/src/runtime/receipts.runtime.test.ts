// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

type BookStub = ReturnType<BookNamespaceLike["get"]>;

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

async function request(
  stub: BookStub,
  path: string,
  init: RequestInit & { cf?: { timezone?: string } } = {},
): Promise<Response> {
  return stub.fetch(
    new Request(`https://alice.localhost${path}`, {
      redirect: "manual",
      ...init,
      headers: {
        Origin: "https://alice.localhost",
        ...(init.headers ?? {}),
      },
    }),
  );
}

/** All cookie pairs (`name=value`, no attributes) a response's Set-Cookie
 * headers carry -- `Headers.get("set-cookie")` only ever returns one of
 * them, so a response setting more than one cookie (as `createReceiptExpense`
 * does, remembering both the expense and payment account at once) needs
 * `getSetCookie()`. */
function setCookiePairs(response: Response): string[] {
  return response.headers.getSetCookie().map((header) => header.split(";")[0] ?? "");
}

function cookieFrom(response: Response): string {
  const pair = setCookiePairs(response)[0];
  if (!pair) throw new Error("missing session cookie");
  return pair;
}

async function signUpAndVerify(stub: BookStub, email: string): Promise<string> {
  const setup = await request(stub, "/app/setup", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: "local-setup-token",
      name: "Receipts Owner",
      email,
      password: "correct horse battery staple",
      template: "personal",
    }),
  });
  expect(setup.status).toBe(302);
  const cookie = cookieFrom(setup);

  const totpPage = await request(stub, "/app/security/totp", { headers: { cookie } });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await totpPage.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  const { totpCode } = await import("../../../../apps/web/src/auth.ts");
  const enrolled = await request(stub, "/app/security/totp", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
  });
  expect(enrolled.status).toBe(302);
  return cookie;
}

function accountGuidFrom(html: string, name: string): string {
  const match = new RegExp(
    `data-account-guid="([0-9a-f]{32})" data-account-name="${name}"`,
  ).exec(html);
  if (!match?.[1]) throw new Error(`missing account ${name}`);
  return match[1];
}

async function createAccount(
  stub: BookStub,
  cookie: string,
  name: string,
  type: string,
): Promise<string> {
  const created = await request(stub, "/app/accounts", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ name, type, parent: "" }),
  });
  expect(created.status).toBe(302);
  const accountsHtml = await (
    await request(stub, "/app/accounts", { headers: { cookie } })
  ).text();
  return accountGuidFrom(accountsHtml, name);
}

function receiptUpload(
  expenseGuid: string,
  paymentGuid: string,
  date: string,
): FormData {
  const data = new FormData();
  data.set(
    "image",
    new File([new Uint8Array([1, 2, 3])], "receipt.jpg", {
      type: "image/jpeg",
    }),
  );
  data.set("description", "Office supplies");
  data.set("date", date);
  data.set("amount", "12.34");
  data.set("expense_account", expenseGuid);
  data.set("payment_account", paymentGuid);
  return data;
}

describe("Receipts: inline new-expense-account creation", () => {
  it("creates an account from the Add receipt page and selects it on return", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-receipts-new-account"));
    const cookie = await signUpAndVerify(stub, "new-account@example.test");

    const checkingGuid = await createAccount(stub, cookie, "Checking", "BANK");

    const newReceiptPage = await request(stub, "/app/receipts/new", {
      headers: { cookie },
    });
    const newReceiptHtml = await newReceiptPage.text();
    expect(newReceiptHtml).toContain(
      'href="/app/accounts/new?return_to=%2Fapp%2Freceipts%2Fnew&amp;type=EXPENSE"',
    );

    // Following that link shows the ordinary "Add account" page, preset to
    // Expense, with a return_to that survives the round trip -- the same
    // createAccount route and form the Accounts page itself uses.
    const newAccountPage = await request(
      stub,
      "/app/accounts/new?return_to=%2Fapp%2Freceipts%2Fnew&type=EXPENSE",
      { headers: { cookie } },
    );
    expect(newAccountPage.status).toBe(200);
    const newAccountHtml = await newAccountPage.text();
    expect(newAccountHtml).toContain('<option value="EXPENSE" selected>');
    expect(newAccountHtml).toContain(
      'action="/app/accounts?return_to=%2Fapp%2Freceipts%2Fnew"',
    );

    const created = await request(
      stub,
      "/app/accounts?return_to=%2Fapp%2Freceipts%2Fnew",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "Office Supplies",
          type: "EXPENSE",
          parent: "",
        }),
      },
    );
    expect(created.status).toBe(302);
    const location = created.headers.get("location") ?? "";
    expect(location).toMatch(/^\/app\/receipts\/new\?expense_account=[0-9a-f]{32}$/);
    const newGuid = /expense_account=([0-9a-f]{32})/.exec(location)?.[1];
    if (!newGuid) throw new Error("missing created account guid");

    // The receipts page the redirect lands on pre-selects exactly the
    // account just created.
    const backOnReceipts = await request(stub, location, { headers: { cookie } });
    const backHtml = await backOnReceipts.text();
    expect(backHtml).toContain(
      `<option value="${newGuid}" selected>Office Supplies</option>`,
    );

    // An unrelated return_to is never honoured -- no open redirect through
    // this param.
    const rejected = await request(
      stub,
      "/app/accounts?return_to=https%3A%2F%2Fevil.example",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "Should Redirect Normally",
          type: "EXPENSE",
          parent: "",
        }),
      },
    );
    expect(rejected.status).toBe(302);
    expect(rejected.headers.get("location")).toBe("/app/accounts");

    void checkingGuid;
  });
});

describe("Receipts: remembered expense/payment accounts", () => {
  it("defaults to the accounts used on the previous receipt", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-receipts-remembered"));
    const cookie = await signUpAndVerify(stub, "remembered@example.test");

    // Deliberately distinct from the "personal" template's own seeded leaf
    // names ("Expenses:Groceries", "Assets:Bank:Checking"): `createAccount`'s
    // `accountGuidFrom` matches by bare leaf name with no disambiguation, so
    // a same-named account here would grab the template's pre-existing
    // guid instead of this test's own new one -- exactly the real-world
    // mixup this fix's account-path display addresses, just hitting the
    // test fixture instead of a live form.
    const groceriesGuid = await createAccount(
      stub,
      cookie,
      "Office Supplies",
      "EXPENSE",
    );
    const travelGuid = await createAccount(stub, cookie, "Travel", "EXPENSE");
    const checkingGuid = await createAccount(stub, cookie, "Business Checking", "BANK");
    const cashGuid = await createAccount(stub, cookie, "Petty Cash", "CASH");

    // First receipt: nothing remembered yet, so neither account is
    // specially preselected.
    const firstFormHtml = await (
      await request(stub, "/app/receipts/new", { headers: { cookie } })
    ).text();
    expect(firstFormHtml).not.toMatch(/<option value="[0-9a-f]{32}" selected>/);

    const firstReceipt = await request(stub, "/app/receipts", {
      method: "POST",
      headers: { cookie },
      body: receiptUpload(groceriesGuid, checkingGuid, "2026-06-01"),
    });
    expect(firstReceipt.status).toBe(302);
    const rememberedPairs = setCookiePairs(firstReceipt);
    expect(rememberedPairs).toContain(`receipt_expense_account=${groceriesGuid}`);
    expect(rememberedPairs).toContain(`receipt_payment_account=${checkingGuid}`);
    const rememberedCookie = `${cookie}; ${rememberedPairs.join("; ")}`;

    // Opening "Add receipt" again pre-selects exactly the accounts used on
    // the receipt just posted, not the first option in each list.
    const secondFormHtml = await (
      await request(stub, "/app/receipts/new", {
        headers: { cookie: rememberedCookie },
      })
    ).text();
    expect(secondFormHtml).toContain(
      `<option value="${groceriesGuid}" selected>Office Supplies</option>`,
    );
    expect(secondFormHtml).not.toContain(
      `<option value="${travelGuid}" selected>Travel</option>`,
    );
    expect(secondFormHtml).toContain(
      `<option value="${checkingGuid}" selected>Business Checking</option>`,
    );
    expect(secondFormHtml).not.toContain(
      `<option value="${cashGuid}" selected>Petty Cash</option>`,
    );

    // Posting a second receipt with different accounts updates the
    // remembered pair to those, not the first ever used.
    const secondReceipt = await request(stub, "/app/receipts", {
      method: "POST",
      headers: { cookie: rememberedCookie },
      body: receiptUpload(travelGuid, cashGuid, "2026-06-02"),
    });
    expect(secondReceipt.status).toBe(302);
    const updatedPairs = setCookiePairs(secondReceipt);
    expect(updatedPairs).toContain(`receipt_expense_account=${travelGuid}`);
    expect(updatedPairs).toContain(`receipt_payment_account=${cashGuid}`);
  });

  it("falls back to no preselection when the remembered account no longer exists", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-receipts-stale-cookie"));
    const cookie = await signUpAndVerify(stub, "stale@example.test");
    await createAccount(stub, cookie, "Office Supplies", "EXPENSE");

    const staleCookie = `${cookie}; receipt_expense_account=${"a".repeat(32)}; receipt_payment_account=${"b".repeat(32)}`;
    const formHtml = await (
      await request(stub, "/app/receipts/new", { headers: { cookie: staleCookie } })
    ).text();
    expect(formHtml).not.toMatch(/<option value="[0-9a-f]{32}" selected>/);
  });
});

describe("Receipts: date default", () => {
  it("defaults to the viewer's own calendar date, not UTC's, from request.cf.timezone", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-receipts-date-default"));
    const cookie = await signUpAndVerify(stub, "date-default@example.test");

    const withTimezone = await request(stub, "/app/receipts/new", {
      headers: { cookie },
      cf: { timezone: "America/New_York" },
    });
    const html = await withTimezone.text();
    const value = /id="date" name="date" type="date" required value="([^"]+)"/.exec(
      html,
    )?.[1];
    expect(value).toBeTruthy();
    expect(value).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Whatever "now" the test runs at, UTC's own calendar date and
    // America/New_York's are never further than a day apart, and the
    // default must be the viewer's, not UTC's, when they differ.
    const utcToday = new Date().toISOString().slice(0, 10);
    const nyToday = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    expect(value).toBe(nyToday);
    if (utcToday !== nyToday) {
      // This is the exact regression this feature fixes: without it the
      // default would be UTC's date, one day ahead of the US-evening
      // viewer's own.
      expect(value).not.toBe(utcToday);
    }
  });

  it("falls back to the UTC calendar date with no cf.timezone", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-receipts-date-default-no-cf"),
    );
    const cookie = await signUpAndVerify(stub, "no-cf@example.test");

    const html = await (
      await request(stub, "/app/receipts/new", { headers: { cookie } })
    ).text();
    const value = /id="date" name="date" type="date" required value="([^"]+)"/.exec(
      html,
    )?.[1];
    expect(value).toBe(new Date().toISOString().slice(0, 10));
  });
});

describe("Receipts: detail view", () => {
  it("shows the full receipt detail, with the same fields as the Add receipt form", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-receipts-detail"));
    const cookie = await signUpAndVerify(stub, "detail@example.test");

    const expenseGuid = await createAccount(stub, cookie, "Office Supplies", "EXPENSE");
    const paymentGuid = await createAccount(stub, cookie, "Checking", "BANK");

    const posted = await request(stub, "/app/receipts", {
      method: "POST",
      headers: { cookie },
      body: receiptUpload(expenseGuid, paymentGuid, "2026-03-14"),
    });
    expect(posted.status).toBe(302);

    const receiptsHtml = await (
      await request(stub, "/app/receipts", { headers: { cookie } })
    ).text();
    const txGuid = /href="\/app\/receipts\/([0-9a-f]{32})"/.exec(receiptsHtml)?.[1];
    if (!txGuid) throw new Error("missing receipt link on the list page");
    expect(receiptsHtml).toContain(`href="/app/receipts/${txGuid}"`);

    const detail = await request(stub, `/app/receipts/${txGuid}`, {
      headers: { cookie },
    });
    expect(detail.status).toBe(200);
    const detailHtml = await detail.text();
    expect(detailHtml).toContain(`src="/app/receipts/image/${txGuid}"`);
    expect(detailHtml).toContain("Office supplies");
    expect(detailHtml).toContain("12.34");
    expect(detailHtml).toContain("2026-03-14");
    expect(detailHtml).toContain("Office Supplies");
    expect(detailHtml).toContain("Checking");
    expect(detailHtml).toContain("Back to receipts");
  });

  it("returns 404 for a transaction with no receipt image attached", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-receipts-detail-404"));
    const cookie = await signUpAndVerify(stub, "detail-404@example.test");

    const missing = await request(stub, `/app/receipts/${"c".repeat(32)}`, {
      headers: { cookie },
    });
    expect(missing.status).toBe(404);
  });
});
