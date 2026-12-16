// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { GncXmlDocument } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";
// A real desktop-GnuCash-written book (GnuCash 5.5 re-saved it; see
// `fixtures/books/README.md`) carrying every kind of data an import used to drop.
import fixtureDataUrl from "../../../../fixtures/books/import-fidelity.gnucash?inline";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

const PASSWORD = "correct horse battery staple";
type Stub = { fetch(request: Request): Promise<Response> };

const CHECKING = "2".repeat(32);
const BROKERAGE = "3".repeat(32);
const GROCERIES = "4".repeat(32);
const RENT = "5".repeat(32);
const PAYROLL = "a".repeat(32);
const BUY_ACME = "d".repeat(32);
const CORNER_MARKET = "7a".repeat(16);
const SCHEDULED_RENT = "8a".repeat(16);
const BUDGET = "9a".repeat(16);
const ACME_PRICE = "9b".repeat(16);

function fixtureBytes(): ArrayBuffer {
  const base64 = fixtureDataUrl.slice(fixtureDataUrl.indexOf(",") + 1);
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0)).buffer;
}

function gunzipText(body: ArrayBuffer | ReadableStream): Promise<string> {
  const stream = body instanceof ReadableStream ? body : new Blob([body]).stream();
  return new Response(stream.pipeThrough(new DecompressionStream("gzip"))).text();
}

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing session cookie");
  return header.split(";")[0] ?? "";
}

function request(stub: Stub, path: string, init: RequestInit = {}): Promise<Response> {
  return stub.fetch(
    new Request(`https://alice.localhost${path}`, {
      redirect: "manual",
      ...init,
      headers: { Origin: "https://alice.localhost", ...(init.headers ?? {}) },
    }),
  );
}

function form(
  stub: Stub,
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

async function importFixture(tenant: string): Promise<{ stub: Stub; cookie: string }> {
  const stub = env.BOOK.get(env.BOOK.idFromName(tenant));
  const setup = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "Fidelity Owner",
    email: `${tenant}@example.test`,
    password: PASSWORD,
    template: "personal",
  });
  expect(setup.status).toBe(302);
  const cookie = cookieFrom(setup);
  const enrollment = await request(stub, "/app/security/totp", { headers: { cookie } });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await enrollment.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  await form(stub, "/app/security/totp", cookie, {
    code: await totpCode(secret, Date.now()),
  });
  const upload = new FormData();
  upload.set(
    "file",
    new File([fixtureBytes()], "desktop.gnucash", { type: "application/gzip" }),
  );
  const imported = await request(stub, "/app/import", {
    method: "POST",
    headers: { cookie },
    body: upload,
  });
  expect(imported.status).toBe(302);
  return { stub, cookie };
}

async function exportedXml(stub: Stub, cookie: string): Promise<string> {
  const response = await request(stub, "/app/export/xml", { headers: { cookie } });
  expect(response.status).toBe(200);
  if (!response.body) throw new Error("missing export body");
  return gunzipText(response.body);
}

describe("importing a desktop GnuCash book keeps everything in it", () => {
  it("keeps split memos, quantities, reconcile state and check numbers", async () => {
    const { stub, cookie } = await importFixture("tenant-import-fidelity-splits");
    const document = GncXmlDocument.parse(await exportedXml(stub, cookie));

    const payroll = document.transaction(PAYROLL);
    expect(payroll?.num).toBe("DEP-77");
    expect(
      payroll?.splits.find((split) => split.accountGuid === CHECKING),
    ).toMatchObject({
      memo: "March pay",
      reconcileState: "y",
      reconcileDate: "2025-03-31 10:59:00 +0000",
    });

    const buy = document.transaction(BUY_ACME);
    expect(buy?.num).toBe("1001");
    expect(buy?.splits.find((split) => split.accountGuid === BROKERAGE)).toMatchObject({
      memo: "10 sh @ 151.234",
      action: "Buy",
      reconcileState: "c",
      value: { num: 151234n, denom: 100n },
      quantity: { num: 100000n, denom: 10000n },
    });
    expect(document.transaction(CORNER_MARKET)?.num).toBe("1002");
  });

  it("keeps KVP slots the app does not model, at book, account and transaction level", async () => {
    const { stub, cookie } = await importFixture("tenant-import-fidelity-slots");
    const xml = await exportedXml(stub, cookie);
    expect(xml).toMatch(
      /<slot:key>Company Name<\/slot:key>\s*<slot:value type="string">Fidelity Test Co<\/slot:value>/,
    );
    expect(xml).toMatch(
      /<slot:key>color<\/slot:key>\s*<slot:value type="string">#1c8f3c<\/slot:value>/,
    );
    expect(xml).toMatch(
      /<slot:key>notes<\/slot:key>\s*<slot:value type="string">Food &amp; household<\/slot:value>/,
    );
    expect(xml).toMatch(
      /<slot:key>notes<\/slot:key>\s*<slot:value type="string">receipt in shoebox<\/slot:value>/,
    );
  });

  it("keeps scheduled transactions, budgets and prices", async () => {
    const { stub, cookie } = await importFixture("tenant-import-fidelity-sx");
    const document = GncXmlDocument.parse(await exportedXml(stub, cookie));

    const rent = document.scheduledTransaction(SCHEDULED_RENT);
    expect(rent).toMatchObject({ name: "Monthly rent", start: "2025-04-01" });
    expect(rent?.templateSplits).toEqual(
      expect.arrayContaining([
        { accountGuid: RENT, value: { num: 120000n, denom: 100n } },
        { accountGuid: CHECKING, value: { num: -120000n, denom: 100n } },
      ]),
    );

    expect(document.budget(BUDGET)).toMatchObject({
      name: "2025 household",
      periodCount: 12,
    });
    expect(document.budgetAmount(BUDGET, GROCERIES, 2)).toEqual({
      num: 45000n,
      denom: 100n,
    });

    expect(document.price(ACME_PRICE)).toMatchObject({
      commodity: { space: "NASDAQ", id: "ACME" },
      currency: { space: "CURRENCY", id: "USD" },
      type: "last",
      value: { num: 1512340n, denom: 10000n },
    });

    // ...and the app's own screens show them, not just the exported file.
    const scheduled = await (
      await request(stub, "/app/scheduled", { headers: { cookie } })
    ).text();
    expect(scheduled).toContain("Monthly rent");
    const budgets = await (
      await request(stub, "/app/budgets", { headers: { cookie } })
    ).text();
    expect(budgets).toContain("2025 household");
    const prices = await (
      await request(stub, "/app/prices", { headers: { cookie } })
    ).text();
    expect(prices).toContain("ACME");
  });

  it("still keeps it all after the imported book is edited in the app", async () => {
    const { stub, cookie } = await importFixture("tenant-import-fidelity-edit");
    const renamed = await form(stub, `/app/accounts/${GROCERIES}`, cookie, {
      name: "Food",
      type: "EXPENSE",
      parent: "",
      code: "",
      description: "",
      tax_line: "",
    });
    expect(renamed.status).toBe(302);
    const xml = await exportedXml(stub, cookie);
    const document = GncXmlDocument.parse(xml);
    expect(document.account(GROCERIES)?.name).toBe("Food");
    expect(xml).toMatch(
      /<slot:key>color<\/slot:key>\s*<slot:value type="string">#1c8f3c<\/slot:value>/,
    );
    expect(document.transaction(BUY_ACME)?.splits[0]).toMatchObject({
      memo: "10 sh @ 151.234",
      quantity: { num: 100000n, denom: 10000n },
    });
    expect(document.scheduledTransaction(SCHEDULED_RENT)).toBeDefined();
    expect(document.budgetAmount(BUDGET, GROCERIES, 2)).toEqual({
      num: 45000n,
      denom: 100n,
    });
    expect(document.price(ACME_PRICE)).toBeDefined();
    expect(document.account(BROKERAGE)).toMatchObject({
      commodity: { space: "NASDAQ", id: "ACME" },
      commodityScu: 10000,
    });
  });

  it("round-trips the whole file: the export is exactly the imported book", async () => {
    const { stub, cookie } = await importFixture("tenant-import-fidelity-roundtrip");
    const original = GncXmlDocument.parse(await gunzipText(fixtureBytes())).serialize();
    expect(await exportedXml(stub, cookie)).toBe(original);
  });
});
