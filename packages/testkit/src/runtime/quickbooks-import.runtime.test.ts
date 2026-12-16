// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";
import { DEFAULT_BOOK_ID } from "../../../../apps/web/src/books.ts";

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

async function setupTenant(stub: Stub): Promise<string> {
  const setup = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "IIF Owner",
    email: "iif@example.test",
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
  return cookie;
}

const IIF = [
  ["!ACCNT", "NAME", "ACCNTTYPE", "DESC", "ACCNUM"],
  ["ACCNT", "Quickbooks Bank", "BANK", "", ""],
  ["ACCNT", "Quickbooks Income", "INC", "", ""],
  ["!TRNS", "TRNSID", "TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO", "CLEAR"],
  ["!SPL", "SPLID", "TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO", "CLEAR"],
  ["!ENDTRNS"],
  ["TRNS", "", "", "1/15/2026", "Quickbooks Bank", "100.00", "", "First payment", "N"],
  ["SPL", "", "", "1/15/2026", "Quickbooks Income", "-100.00", "", "", "N"],
  ["ENDTRNS"],
  ["TRNS", "", "", "1/16/2026", "Quickbooks Bank", "50.00", "", "Second payment", "N"],
  ["SPL", "", "", "1/16/2026", "Quickbooks Income", "-50.00", "", "", "N"],
  ["ENDTRNS"],
]
  .map((row) => row.join("\t"))
  .join("\n");

interface PostTransactionHost {
  postTransaction: (...args: unknown[]) => unknown;
}

/**
 * Makes the live book document's `postTransaction` throw on its Nth call,
 * by patching the prototype the Book DO's own cached document uses -- a
 * fault injected on demand, standing in for any unexpected error partway
 * through a commit. Returns a restore function.
 */
async function failNthPostTransaction(stub: Stub, n: number): Promise<() => void> {
  let restore: () => void = () => {};
  await runInDurableObject(
    stub as Parameters<typeof runInDurableObject>[0],
    async (instance: unknown) => {
      const store = (instance as { store: { get(id: string): Promise<object | null> } })
        .store;
      const document = await store.get(DEFAULT_BOOK_ID);
      if (!document) throw new Error("no live book document");
      const prototype = Object.getPrototypeOf(document) as PostTransactionHost;
      const original = prototype.postTransaction;
      let calls = 0;
      prototype.postTransaction = function (this: unknown, ...args: unknown[]) {
        calls += 1;
        if (calls === n) throw new Error("injected failure");
        return original.apply(this, args);
      };
      restore = () => {
        prototype.postTransaction = original;
      };
    },
  );
  return restore;
}

describe("QuickBooks IIF import commit", () => {
  it("is all-or-nothing: a failure partway through leaves no new account or transaction behind", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-iif-atomic-commit"));
    const cookie = await setupTenant(stub);

    const upload = new FormData();
    upload.set("file", new File([IIF], "quickbooks.iif", { type: "text/plain" }));
    const staged = await request(stub, "/app/import/quickbooks", {
      method: "POST",
      headers: { cookie },
      body: upload,
    });
    expect(staged.status).toBe(302);
    const previewPath = staged.headers.get("location") ?? "";
    expect(previewPath).toMatch(/^\/app\/import\/quickbooks\/[0-9a-f]{32}$/);

    const restore = await failNthPostTransaction(stub, 2);
    let failed: Response;
    try {
      failed = await form(stub, previewPath, cookie, {
        type_0: "BANK",
        type_1: "INCOME",
      });
    } finally {
      restore();
    }
    expect(failed.status).toBe(200);
    expect(await failed.text()).toContain("Nothing was imported: injected failure");

    // "Nothing was imported" has to be true of the live book, not just of
    // what was saved: the accounts and the first transaction must not be
    // sitting in the in-memory working copy, waiting for the next save.
    const accounts = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accounts).not.toContain("Quickbooks Bank");
    expect(accounts).not.toContain("Quickbooks Income");

    // An unrelated later save must not persist a half-applied import either.
    const created = await form(stub, "/app/accounts", cookie, {
      name: "Unrelated",
      type: "ASSET",
      parent: "",
    });
    expect(created.status).toBe(302);
    const exported = await request(stub, "/app/export/xml", { headers: { cookie } });
    const stream = exported.body?.pipeThrough(new DecompressionStream("gzip"));
    if (!stream) throw new Error("missing export body");
    const xml = await new Response(stream).text();
    expect(xml).toContain("Unrelated");
    expect(xml).not.toContain("Quickbooks Bank");
    expect(xml).not.toContain("First payment");

    // The staged upload is still there, so the owner can simply retry.
    const retried = await form(stub, previewPath, cookie, {
      type_0: "BANK",
      type_1: "INCOME",
    });
    expect(retried.status).toBe(302);
    const after = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(after).toContain("Quickbooks Bank");
  });
});

describe("QuickBooks IIF import size limits", () => {
  it("refuses a file over 1 MB, and an export over 2,000 transactions, with a clear message", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-iif-size-limits"));
    const cookie = await setupTenant(stub);
    const post = (body: string) => {
      const upload = new FormData();
      upload.set("file", new File([body], "quickbooks.iif", { type: "text/plain" }));
      return request(stub, "/app/import/quickbooks", {
        method: "POST",
        headers: { cookie },
        body: upload,
      });
    };

    const oversized = await post(`${IIF}\n${" ".repeat(1024 * 1024)}`);
    expect(oversized.status).toBe(200);
    expect(await oversized.text()).toContain("That file is larger than 1 MB");

    const header = IIF.split("\n").slice(0, 6).join("\n");
    const block = (index: number) =>
      [
        [
          "TRNS",
          "",
          "",
          "1/15/2026",
          "Quickbooks Bank",
          "1.00",
          "",
          `Payment ${index}`,
          "N",
        ],
        ["SPL", "", "", "1/15/2026", "Quickbooks Income", "-1.00", "", "", "N"],
        ["ENDTRNS"],
      ]
        .map((row) => row.join("\t"))
        .join("\n");
    const tooMany = await post(
      `${header}\n${Array.from({ length: 2001 }, (_, index) => block(index)).join("\n")}`,
    );
    expect(tooMany.status).toBe(200);
    expect(await tooMany.text()).toContain(
      "That file has 2,001 transactions; Saldima can import at most 2,000 at once.",
    );
  });
});
