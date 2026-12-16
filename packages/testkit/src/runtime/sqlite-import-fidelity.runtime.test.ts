// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { GncXmlDocument, parseXml, type XmlNode } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";
// The same feature-rich book twice, both written by desktop GnuCash 5.5
// (see `fixtures/books/README.md`): as GnuCash XML, and after GnuCash's own
// File -> Save As... into its SQLite format.
import truthDataUrl from "../../../../fixtures/books/sqlite-fidelity.gnucash?inline";
import sqliteDataUrl from "../../../../fixtures/books/sqlite-fidelity.sqlite.gnucash?inline";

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

const CHECKING = "07aa90d7739245edb10c933f635d95cb";
const BROKERAGE = "97473e2955a742ff9da5a1f2044e7d05";
const GROCERIES = "05725eff89c74d088966f5abaf687a2b";
const PAYROLL = "4f50d8a4646e440fa27769b9a3e5477b";
const BUY_ACME = "3b1c09bfbca84ce39f2360b6228f6813";
const SCHEDULED_RENT = "8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a";
const BUDGET = "9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a";
const ACME_PRICE = "e55a0505e5764576a7fca3592c0f3ee3";
const INVOICE = "c285d60e62d14ffb8ba59ed06f556075";

function bytesOf(dataUrl: string): ArrayBuffer {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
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

async function signedIn(tenant: string): Promise<{ stub: Stub; cookie: string }> {
  const stub = env.BOOK.get(env.BOOK.idFromName(tenant));
  const setup = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "SQLite Owner",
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
  return { stub, cookie };
}

function upload(stub: Stub, cookie: string, bytes: ArrayBuffer): Promise<Response> {
  const data = new FormData();
  data.set(
    "file",
    new File([bytes], "desktop.gnucash", { type: "application/octet-stream" }),
  );
  return request(stub, "/app/import", {
    method: "POST",
    headers: { cookie },
    body: data,
  });
}

async function importSqlite(tenant: string): Promise<{ stub: Stub; cookie: string }> {
  const session = await signedIn(tenant);
  const imported = await upload(session.stub, session.cookie, bytesOf(sqliteDataUrl));
  expect(imported.status).toBe(302);
  expect(imported.headers.get("location")).toBe("/app/accounts");
  return session;
}

async function exportedXml(stub: Stub, cookie: string): Promise<string> {
  const response = await request(stub, "/app/export/xml", { headers: { cookie } });
  expect(response.status).toBe(200);
  if (!response.body) throw new Error("missing export body");
  return gunzipText(response.body);
}

/** Whitespace- and top-level-order-insensitive; otherwise exact. */
function canonical(xml: string): string {
  // GnuCash's SQLite backend stores one extra book slot of its own (the
  // "ISO-8601 date strings" feature flag); the only difference from the XML.
  const isFeatures = (node: XmlNode): boolean =>
    node.name === "slot" && node.children.some((child) => child.text === "features");
  const render = (node: XmlNode, depth: number): string => {
    const attributes = Object.entries(node.attributes)
      .filter(([key]) => !key.startsWith("xmlns"))
      .map(([key, value]) => ` ${key}="${value}"`)
      .join("");
    const kids = node.children
      .filter((child) => !isFeatures(child))
      .map((child) => render(child, depth + 1));
    if (["gnc:book", "gnc:pricedb", "gnc:template-transactions"].includes(node.name))
      kids.sort();
    const text = node.children.length === 0 ? node.text.trim() : "";
    return [`${"  ".repeat(depth)}<${node.name}${attributes}>${text}`, ...kids].join(
      "\n",
    );
  };
  return render(parseXml(xml), 0);
}

describe("importing a desktop GnuCash SQLite book keeps everything in it", () => {
  it("keeps split memos, quantities, reconcile state, check numbers and commodities", async () => {
    const { stub, cookie } = await importSqlite("tenant-sqlite-fidelity-splits");
    const document = GncXmlDocument.parse(await exportedXml(stub, cookie));
    expect(document.transaction(PAYROLL)?.num).toBe("DEP-77");
    expect(document.transaction(PAYROLL)?.splits[0]).toMatchObject({
      accountGuid: CHECKING,
      memo: "January pay",
      action: "Deposit",
      reconcileState: "y",
      reconcileDate: "2025-01-31 10:59:00 +0000",
    });
    expect(document.transaction(BUY_ACME)?.splits[0]).toMatchObject({
      accountGuid: BROKERAGE,
      value: { num: 151234n, denom: 100n },
      quantity: { num: 10000n, denom: 1000n },
    });
    expect(document.account(BROKERAGE)).toMatchObject({
      commodity: { space: "NASDAQ", id: "ACME" },
      commodityScu: 1000,
    });
    expect(document.account(CHECKING)?.name).toBe("Checking éè & <co>");
  });

  it("keeps scheduled transactions, budgets, prices and business data, and shows them", async () => {
    const { stub, cookie } = await importSqlite("tenant-sqlite-fidelity-sx");
    const document = GncXmlDocument.parse(await exportedXml(stub, cookie));
    expect(document.scheduledTransaction(SCHEDULED_RENT)).toMatchObject({
      name: "Monthly rent & fees",
      start: "2025-01-31",
    });
    expect(document.budgetAmount(BUDGET, GROCERIES, 2)).toEqual({
      num: 45000n,
      denom: 100n,
    });
    expect(document.price(ACME_PRICE)?.value).toEqual({ num: 1512340n, denom: 10000n });
    expect(document.invoice(INVOICE)).toMatchObject({ invoiceNumber: "INV-1" });

    for (const [path, text] of [
      ["/app/scheduled", "Monthly rent &amp; fees"],
      ["/app/budgets", "2025 &amp; beyond"],
      ["/app/prices", "ACME"],
      ["/app/customers", "Bill &amp; Bob &lt;Industries&gt;"],
    ] as const) {
      const page = await (await request(stub, path, { headers: { cookie } })).text();
      expect(page, path).toContain(text);
    }
  });

  it("exports the same book desktop GnuCash wrote, item for item", async () => {
    const { stub, cookie } = await importSqlite("tenant-sqlite-fidelity-roundtrip");
    const truth = await gunzipText(bytesOf(truthDataUrl));
    expect(canonical(await exportedXml(stub, cookie))).toBe(canonical(truth));
  });

  it("still keeps it all after the imported book is edited in the app", async () => {
    const { stub, cookie } = await importSqlite("tenant-sqlite-fidelity-edit");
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
    expect(document.budgetAmount(BUDGET, GROCERIES, 2)).toEqual({
      num: 45000n,
      denom: 100n,
    });
    expect(document.scheduledTransaction(SCHEDULED_RENT)).toBeDefined();
  });

  it("refuses a corrupt SQLite upload with a clear message and leaves the book alone", async () => {
    const { stub, cookie } = await signedIn("tenant-sqlite-fidelity-corrupt");
    const before = await exportedXml(stub, cookie);
    const corrupt = new Uint8Array(bytesOf(sqliteDataUrl).slice(0, 8192));
    corrupt.fill(0xff, 16, 100);
    const response = await upload(stub, cookie, corrupt.buffer);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(
      "That file is a GnuCash SQLite book Saldima could not import",
    );
    expect(html).toContain("Save As");
    expect(await exportedXml(stub, cookie)).toBe(before);
  });
});
