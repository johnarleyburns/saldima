// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";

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

const TENANT = "tenant-journal-provenance";
const OWNER_EMAIL = "journal-owner@example.test";
const PASSWORD = "correct horse battery staple";

const QIF = `!Type:Bank
D01/15/2024
T100.00
PClient payment
LSales
N1001
^
`;

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing session cookie");
  return header.split(";")[0] ?? "";
}

function request(
  stub: BookStub,
  path: string,
  init: RequestInit = {},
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

function form(
  stub: BookStub,
  path: string,
  cookie: string,
  values: Record<string, string>,
): Promise<Response> {
  return request(stub, path, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values),
  });
}

function accountGuid(html: string, name: string): string {
  const match = new RegExp(
    `data-account-guid="([0-9a-f]{32})" data-account-name="${name}"`,
  ).exec(html);
  if (!match?.[1]) throw new Error(`missing account ${name}`);
  return match[1];
}

function transactionGuid(html: string, description: string): string {
  const match = new RegExp(`href="/app/journal/([0-9a-f]{32})">${description}<`).exec(
    html,
  );
  if (!match?.[1]) throw new Error(`missing transaction ${description}`);
  return match[1];
}

async function setupTenant(stub: BookStub): Promise<{
  cookie: string;
  checking: string;
  sales: string;
  rent: string;
}> {
  const setup = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "Journal Owner",
    email: OWNER_EMAIL,
    password: PASSWORD,
    template: "small-business",
  });
  expect(setup.status).toBe(302);
  const cookie = cookieFrom(setup);
  const enrollment = await request(stub, "/app/security/totp", {
    headers: { cookie },
  });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await enrollment.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  await form(stub, "/app/security/totp", cookie, {
    code: await totpCode(secret, Date.now()),
  });
  const accountsHtml = await (
    await request(stub, "/app/accounts", { headers: { cookie } })
  ).text();
  return {
    cookie,
    checking: accountGuid(accountsHtml, "Business Checking"),
    sales: accountGuid(accountsHtml, "Sales"),
    rent: accountGuid(accountsHtml, "Rent"),
  };
}

describe("General Journal transaction provenance", () => {
  it("shows entry source, actor, audit history, statement file, receipt link, and isolates books", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName(TENANT));
    const { cookie, checking, sales, rent } = await setupTenant(stub);

    // 1. Manual web transaction: source, actor, timestamp, and audit history.
    const created = await form(stub, "/app/journal", cookie, {
      date: "2024-03-01",
      description: "Owner draw test",
      "split-account-0": rent,
      "split-amount-0": "50.00",
      "split-account-1": checking,
      "split-amount-1": "-50.00",
    });
    expect(created.status).toBe(302);
    expect(created.headers.get("location")).toBe("/app/journal");

    const manualJournal = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(manualJournal).toContain("Source: General Journal (web form)");
    expect(manualJournal).toContain(`by ${OWNER_EMAIL}`);
    expect(manualJournal).toContain("View source, attachments &amp; audit history");
    const manualGuid = transactionGuid(manualJournal, "Owner draw test");
    expect(manualJournal).toContain(`/app/journal/${manualGuid}`);

    const manualDetail = await (
      await request(stub, `/app/journal/${manualGuid}`, { headers: { cookie } })
    ).text();
    expect(manualDetail).toContain(
      "<dt>Entered from</dt><dd>General Journal (web form)</dd>",
    );
    expect(manualDetail).toContain(OWNER_EMAIL);
    expect(manualDetail).toContain("web user");
    expect(manualDetail).toContain("create_transaction");
    expect(manualDetail).toContain("Created transaction &quot;Owner draw test&quot;");
    expect(manualDetail).not.toContain("Imported transaction");

    // Voiding appends an audit row to the same transaction's history.
    const voided = await form(stub, `/app/journal/${manualGuid}/void`, cookie, {
      reason: "entered twice",
    });
    expect(voided.status).toBe(302);
    const afterVoid = await (
      await request(stub, `/app/journal/${manualGuid}`, { headers: { cookie } })
    ).text();
    expect(afterVoid).toContain("void_transaction");
    expect(afterVoid).toContain("create_transaction");
    expect(afterVoid).toContain("VOID");

    // 2. Statement import: retains the uploaded file and links each posted
    // transaction back to it.
    const statementBody = QIF;
    const uploadData = new FormData();
    uploadData.set("target", checking);
    uploadData.set(
      "file",
      new File([statementBody], "statement-2024-01.qif", { type: "text/plain" }),
    );
    const uploaded = await request(stub, "/app/import/transactions", {
      method: "POST",
      headers: { cookie },
      body: uploadData,
    });
    expect(uploaded.status).toBe(302);
    const importId = /\/app\/import\/transactions\/([0-9a-f]{32})$/.exec(
      uploaded.headers.get("location") ?? "",
    )?.[1];
    if (!importId) throw new Error("missing import id");
    const committed = await form(stub, `/app/import/transactions/${importId}`, cookie, {
      default_account: sales,
      category_0: sales,
    });
    expect(committed.status).toBe(302);
    expect(committed.headers.get("location")).toBe("/app/journal");

    const importedJournal = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(importedJournal).toContain(
      "Source: QIF statement import for &quot;Business Checking&quot;",
    );
    expect(importedJournal).toContain("Attached statement (statement-2024-01.qif)");
    expect(importedJournal).toContain(`/app/statements/${importId}/file`);
    expect(importedJournal).toContain(`by ${OWNER_EMAIL}`);
    const importedGuid = transactionGuid(importedJournal, "Client payment");

    const importedDetail = await (
      await request(stub, `/app/journal/${importedGuid}`, {
        headers: { cookie },
      })
    ).text();
    expect(importedDetail).toContain(
      "QIF statement import for &quot;Business Checking&quot;",
    );
    expect(importedDetail).toContain("View attached statement (statement-2024-01.qif)");
    expect(importedDetail).toContain(`/app/statements/${importId}/file`);
    expect(importedDetail).toContain("import_transaction");
    expect(importedDetail).toContain("Imported transaction &quot;Client payment&quot;");
    expect(importedDetail).not.toContain("Created transaction");
    expect(importedDetail).not.toContain("void_transaction");

    const statementResponse = await request(stub, `/app/statements/${importId}/file`, {
      headers: { cookie },
    });
    expect(statementResponse.status).toBe(200);
    expect(statementResponse.headers.get("content-type")).toContain("text/plain");
    expect(statementResponse.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await statementResponse.text()).toBe(statementBody);

    // 3. Receipt expense: journal links directly to the receipt and detail
    // page shows its source and creation audit row.
    const receiptData = new FormData();
    receiptData.set(
      "image",
      new File([new Uint8Array([1, 2, 3])], "receipt.jpg", {
        type: "image/jpeg",
      }),
    );
    receiptData.set("description", "Office supplies");
    receiptData.set("date", "2024-03-05");
    receiptData.set("amount", "12.34");
    receiptData.set("expense_account", rent);
    receiptData.set("payment_account", checking);
    const receipt = await request(stub, "/app/receipts", {
      method: "POST",
      headers: { cookie },
      body: receiptData,
    });
    expect(receipt.status).toBe(302);
    expect(receipt.headers.get("location")).toBe("/app/receipts");

    const receiptJournal = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    const receiptGuid = transactionGuid(receiptJournal, "Office supplies");
    expect(receiptJournal).toContain("Source: Receipt expense");
    expect(receiptJournal).toContain(`/app/receipts/${receiptGuid}`);
    expect(receiptJournal).toContain("View receipt");

    const receiptDetail = await (
      await request(stub, `/app/journal/${receiptGuid}`, { headers: { cookie } })
    ).text();
    expect(receiptDetail).toContain("<dt>Entered from</dt><dd>Receipt expense</dd>");
    expect(receiptDetail).toContain(`/app/receipts/${receiptGuid}`);
    expect(receiptDetail).toContain("View receipt &amp; image");
    expect(receiptDetail).toContain("create_receipt");

    // 4. Another book in the same tenant cannot open this transaction or its
    // retained statement file.
    const secondBook = await form(stub, "/app/books", cookie, {
      name: "Second Co",
      template: "small-business",
      currency: "USD",
    });
    expect(secondBook.status).toBe(302);
    const secondCookie = `${cookie}; ${cookieFrom(secondBook)}`;
    expect(
      (
        await request(stub, `/app/journal/${importedGuid}`, {
          headers: { cookie: secondCookie },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(stub, `/app/statements/${importId}/file`, {
          headers: { cookie: secondCookie },
        })
      ).status,
    ).toBe(404);

    // Signed-out visitors never reach the statement file or transaction detail.
    const anonymousStatement = await request(stub, `/app/statements/${importId}/file`);
    expect(anonymousStatement.status).toBe(302);
    expect(anonymousStatement.headers.get("location")).toBe("/app/login");
    const anonymousDetail = await request(stub, `/app/journal/${manualGuid}`);
    expect(anonymousDetail.status).toBe(302);
    expect(anonymousDetail.headers.get("location")).toBe("/app/login");
  });
});
