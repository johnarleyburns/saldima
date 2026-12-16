// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";
// The real Gronewald January-2023 slice (fixtures/books/README.md).
import gronewaldDataUrl from "../../../../fixtures/books/gronewald-gl-2023-01.gnucash?inline";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

function bytesOf(dataUrl: string): Uint8Array<ArrayBuffer> {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

async function gzip(text: string): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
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

async function setup(tenant: string): Promise<{ stub: Stub; cookie: string }> {
  const stub = env.BOOK.get(env.BOOK.idFromName(tenant));
  const setupResponse = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "Import Owner",
    email: `${tenant}@example.test`,
    password: PASSWORD,
    template: "personal",
  });
  expect(setupResponse.status).toBe(302);
  const cookie = cookieFrom(setupResponse);
  const enrollment = await request(stub, "/app/security/totp", { headers: { cookie } });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await enrollment.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  await form(stub, "/app/security/totp", cookie, {
    code: await totpCode(secret, Date.now()),
  });
  return { stub, cookie };
}

function uploadBook(
  stub: Stub,
  cookie: string,
  body: BlobPart,
  name: string,
): Promise<Response> {
  const data = new FormData();
  data.set("file", new File([body], name, { type: "application/octet-stream" }));
  return request(stub, "/app/import", {
    method: "POST",
    headers: { cookie },
    body: data,
  });
}

// Real desktop GnuCash SQLite books start with this exact 16-byte magic
// header (see packages/gnucash/src/book-file.ts's SQLITE_HEADER); padding
// after it is irrelevant to detection but keeps this looking like a real
// (if truncated) database file rather than a 16-byte edge case.
function sqliteHeaderBytes(length = 4096): Uint8Array<ArrayBuffer> {
  const header = new TextEncoder().encode("SQLite format 3\u0000");
  const bytes = new Uint8Array(new ArrayBuffer(length));
  bytes.set(header);
  return bytes;
}

const MINIMAL_XML = writeGnuCashXml({
  bookGuid: "b".repeat(32),
  currencyCode: "USD",
  fraction: 100,
  accounts: [
    {
      guid: "1".repeat(32),
      name: "Root Account",
      type: "ROOT",
      parentGuid: null,
      commodityCode: null,
      code: "",
      description: "",
    },
    {
      guid: "2".repeat(32),
      name: "Checking",
      type: "BANK",
      parentGuid: "1".repeat(32),
      commodityCode: "USD",
      code: "",
      description: "",
    },
  ],
  transactions: [],
});

describe("/app/import rejects unreadable SQLite and oversized uploads with a clear message", () => {
  it("tells a SQLite upload it cannot read why, instead of a generic error", async () => {
    const { stub, cookie } = await setup("tenant-whole-book-sqlite");
    const response = await uploadBook(
      stub,
      cookie,
      sqliteHeaderBytes(),
      "book.gnucash",
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("GnuCash SQLite book");
    expect(html).toContain(
      "That file is a GnuCash SQLite book Saldima could not import",
    );
    expect(html).toContain("Save As");
    expect(html).not.toContain("That file is not a GnuCash SQLite or XML book.");
  });

  it("rejects an upload over the size cap with a clear message, not a crash", async () => {
    const { stub, cookie } = await setup("tenant-whole-book-oversized");
    // One byte over the 4 MB upload cap (MAX_BOOK_IMPORT_BYTES) -- not
    // valid XML, but the size check must reject it before any attempt to
    // parse it.
    const oversized = new Uint8Array(new ArrayBuffer(4 * 1024 * 1024 + 1));
    const response = await uploadBook(stub, cookie, oversized, "huge.gnucash");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("That file is larger than 4 MB.");
    expect(html).toContain("up to about 3,000 transactions");
  });

  it("refuses a small gzip book that expands to over 4 MB of XML, leaving the book untouched", async () => {
    const { stub, cookie } = await setup("tenant-whole-book-expands");
    // A valid book padded with a 5 MB XML comment: a ~5 KB upload whose
    // XML -- what the parsed document's memory actually follows -- is over
    // the MAX_BOOK_XML_BYTES cap.
    const padded = MINIMAL_XML.replace(">Checking<", ">Expanding Account<").replace(
      "<gnc:book",
      `<!--${" ".repeat(5 * 1024 * 1024)}--><gnc:book`,
    );
    const zipped = await gzip(padded);
    expect(zipped.byteLength).toBeLessThan(64 * 1024);
    const response = await uploadBook(stub, cookie, zipped, "book.gnucash");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("That book is too large to import");
    expect(html).toContain("over 4 MB once decompressed");
    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accounts).not.toContain("Expanding Account");
  });

  it("imports a real 3,305-transaction book, under the cap, unchanged", async () => {
    const { stub, cookie } = await setup("tenant-whole-book-real-size");
    // gronewald-gl-2023-01: 0.3 MB gzip, 3.9 MB of XML -- close to the
    // largest book the cap is meant to let through.
    const response = await uploadBook(
      stub,
      cookie,
      bytesOf(gronewaldDataUrl),
      "gronewald-gl-2023-01.gnucash",
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/app/accounts");
    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accounts).toContain("Bank (Postbank)");
  });

  it("still imports a normal XML .gnucash upload unaffected by the new checks", async () => {
    const { stub, cookie } = await setup("tenant-whole-book-normal-xml");
    const response = await uploadBook(stub, cookie, MINIMAL_XML, "book.gnucash");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/app/accounts");
    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accounts).toContain(">Checking<");
  });
});
