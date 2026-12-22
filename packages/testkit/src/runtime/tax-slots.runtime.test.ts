// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { GncXmlDocument, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";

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

async function gzipText(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([new TextEncoder().encode(text)])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

async function exportedDocument(stub: Stub, cookie: string): Promise<GncXmlDocument> {
  const response = await request(stub, "/app/export/xml", { headers: { cookie } });
  expect(response.status).toBe(200);
  const stream = response.body?.pipeThrough(new DecompressionStream("gzip"));
  if (!stream) throw new Error("missing export body");
  return GncXmlDocument.parse(await new Response(stream).text());
}

const ROOT = "a".repeat(32);
const CHECKING = "b".repeat(32);
const CHARITY = "c".repeat(32);
const CONSULTING = "e".repeat(32);

/**
 * A book as desktop GnuCash's own Income Tax Info dialog might leave it:
 * a bank account and an expense account each tagged with a real TXF code
 * this app's Schedule C/E subset doesn't list (an interest-income 1099
 * code on the bank account, a Schedule A code on the expense account),
 * plus one ordinary Schedule C mapping.
 */
function desktopTaggedBookXml(): string {
  const account = (guid: string, name: string, type: string) => ({
    guid,
    name,
    type,
    parentGuid: ROOT,
    commodityCode: "USD",
    code: "",
    description: "",
  });
  const xml = writeGnuCashXml({
    bookGuid: "d".repeat(32),
    currencyCode: "USD",
    fraction: 100,
    accounts: [
      {
        guid: ROOT,
        name: "Root Account",
        type: "ROOT",
        parentGuid: null,
        commodityCode: null,
        code: "",
        description: "",
      },
      account(CHECKING, "Checking", "BANK"),
      account(CHARITY, "Charity", "EXPENSE"),
      account(CONSULTING, "Consulting", "INCOME"),
    ],
    transactions: [],
  });
  const document = GncXmlDocument.parse(xml);
  document.updateAccount(CHECKING, { taxUsCode: "N287" });
  document.updateAccount(CHARITY, { taxUsCode: "N280" });
  document.updateAccount(CONSULTING, { taxUsCode: "N293" });
  return document.serialize();
}

async function setupTenantWithDesktopTaxCodes(stub: Stub): Promise<string> {
  const setup = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "Tax Slot Owner",
    email: "tax-slots@example.test",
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
    new File([await gzipText(desktopTaggedBookXml())], "desktop.gnucash", {
      type: "application/gzip",
    }),
  );
  const imported = await request(stub, "/app/import", {
    method: "POST",
    headers: { cookie },
    body: upload,
  });
  expect(imported.status).toBe(302);
  return cookie;
}

describe("editing an account never wipes a desktop GnuCash tax code", () => {
  it("keeps a non-Schedule C/E code on an income/expense account, and any code on an account with no tax-line field", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-tax-slots-preserve"));
    const cookie = await setupTenantWithDesktopTaxCodes(stub);

    // The edit screen shows the existing code as the current choice,
    // rather than silently presenting "Not tax-related".
    const charityPage = await (
      await request(stub, `/app/accounts/${CHARITY}/edit`, { headers: { cookie } })
    ).text();
    expect(charityPage).toContain('name="tax_line"');
    expect(charityPage).toContain('value="N280"');

    // Saving an unrelated change (a rename) with the form exactly as
    // rendered keeps that code.
    const renamedCharity = await form(stub, `/app/accounts/${CHARITY}`, cookie, {
      name: "Charitable gifts",
      type: "EXPENSE",
      parent: "",
      code: "",
      description: "",
      tax_line: "N280",
    });
    expect(renamedCharity.status).toBe(302);

    // A bank account's edit form has no tax-line field at all; saving it
    // must not read that absence as "clear the tax code".
    const renamedChecking = await form(stub, `/app/accounts/${CHECKING}`, cookie, {
      name: "Main checking",
      type: "BANK",
      parent: "",
      code: "",
      description: "",
    });
    expect(renamedChecking.status).toBe(302);

    const document = await exportedDocument(stub, cookie);
    expect(document.account(CHARITY)).toMatchObject({
      name: "Charitable gifts",
      taxRelated: true,
      taxUsCode: "N280",
    });
    expect(document.account(CHECKING)).toMatchObject({
      name: "Main checking",
      taxRelated: true,
      taxUsCode: "N287",
    });
  });

  it("lets the owner enter a new GnuCash-shaped code, change or clear a mapping, and rejects malformed codes", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-tax-slots-change"));
    const cookie = await setupTenantWithDesktopTaxCodes(stub);
    const base = { type: "INCOME", parent: "", code: "", description: "" };

    const invented = await form(stub, `/app/accounts/${CONSULTING}`, cookie, {
      ...base,
      name: "Consulting",
      tax_line: "N999",
    });
    expect(invented.status).toBe(302);
    expect((await exportedDocument(stub, cookie)).account(CONSULTING)?.taxUsCode).toBe(
      "N999",
    );

    const malformed = await form(stub, `/app/accounts/${CONSULTING}`, cookie, {
      ...base,
      name: "Consulting",
      tax_line: "BOGUS",
    });
    expect(malformed.status).toBe(200);
    expect(await malformed.text()).toContain("Enter a valid GnuCash tax code");

    const changed = await form(stub, `/app/accounts/${CONSULTING}`, cookie, {
      ...base,
      name: "Consulting",
      tax_line: "N303",
    });
    expect(changed.status).toBe(302);
    expect((await exportedDocument(stub, cookie)).account(CONSULTING)?.taxUsCode).toBe(
      "N303",
    );

    const cleared = await form(stub, `/app/accounts/${CONSULTING}`, cookie, {
      ...base,
      name: "Consulting",
      tax_line: "",
    });
    expect(cleared.status).toBe(302);
    expect((await exportedDocument(stub, cookie)).account(CONSULTING)).toMatchObject({
      taxRelated: false,
      taxUsCode: null,
    });
  });
});
