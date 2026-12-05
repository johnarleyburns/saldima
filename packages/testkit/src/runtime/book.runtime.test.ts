// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { newGuid } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";

import { totpCode } from "../../../../apps/web/src/auth.ts";
import { BookXmlStore } from "../../../../apps/web/src/book-xml-store.ts";
import { DEFAULT_BOOK_ID } from "../../../../apps/web/src/books.ts";
import type { R2BucketLike } from "../../../../apps/web/src/ports/cloudflare-r2.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

type BookStub = ReturnType<BookNamespaceLike["get"]>;

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
    PROVISION_SECRET: string;
    MASTER_KEY: string;
    R2: R2BucketLike;
  }
}

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing session cookie");
  return header.split(";")[0] ?? "";
}

async function request(
  stub: { fetch(request: Request): Promise<Response> },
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

describe("Book sign-in page", () => {
  it("shows the book's name, with the raw tenant id only behind a reveal", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-signin-page"));

    const setup = await request(stub, "/app/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "local-setup-token",
        name: "Sign-in Owner",
        email: "signin@example.test",
        password: "correct horse battery staple",
        template: "personal",
      }),
    });
    expect(setup.status).toBe(302);
    const cookie = cookieFrom(setup);

    const totpPage = await request(stub, "/app/security/totp", { headers: { cookie } });
    const secret = /data-secret="([A-Z2-7]+)"/.exec(await totpPage.text())?.[1];
    if (!secret) throw new Error("missing TOTP secret");
    const enrolled = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
    });
    expect(enrolled.status).toBe(302);

    // Logged out entirely: the default book's own name shows, not the
    // internal tenant id.
    const signIn = await request(stub, "/app/login");
    expect(signIn.status).toBe(200);
    const signInHtml = await signIn.text();
    const tenantId = /<summary>Show book ID<\/summary><code>([^<]+)<\/code>/.exec(
      signInHtml,
    )?.[1];
    if (!tenantId) throw new Error("missing tenant id reveal on sign-in page");
    expect(signInHtml).toContain('<p class="muted">Book My book</p>');
    expect(signInHtml).not.toContain(`<p class="muted">Book ${tenantId}</p>`);
    expect(signInHtml).toContain(
      `<details><summary>Show book ID</summary><code>${tenantId}</code></details>`,
    );

    // A second, differently-named company becomes the one shown pre-login
    // once it is the active book (same convention booksPage uses).
    const created = await request(stub, "/app/books", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "Acme Ltd",
        template: "small-business",
        currency: "EUR",
      }),
    });
    expect(created.status).toBe(302);
    const bookCookieHeader = cookieFrom(created);

    const signInSecondBook = await request(stub, "/app/login", {
      headers: { cookie: bookCookieHeader },
    });
    const secondHtml = await signInSecondBook.text();
    expect(secondHtml).toContain('<p class="muted">Book Acme Ltd</p>');
    expect(secondHtml).toContain(
      `<details><summary>Show book ID</summary><code>${tenantId}</code></details>`,
    );
    expect(secondHtml).not.toContain(`<p class="muted">Book ${tenantId}</p>`);
  });
});

describe("Book provisioning in workerd", () => {
  it("exchanges the provision secret for a one-time setup link", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-provision-test"));
    const provision = await stub.fetch(
      new Request("https://book.internal/internal/provision", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.PROVISION_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "provisioned@example.test" }),
      }),
    );
    expect(provision.status).toBe(200);
    const { token } = (await provision.json()) as { token: string };
    expect(token).toBeTruthy();

    const page = await request(stub, `/app/setup?token=${encodeURIComponent(token)}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("provisioned@example.test");
    expect(html).not.toContain('id="token"');

    const created = await request(stub, "/app/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token,
        name: "Provisioned Owner",
        email: "provisioned@example.test",
        password: "correct horse battery staple",
        template: "personal",
      }),
    });
    expect(created.status).toBe(302);
    await expect(
      request(stub, `/app/setup?token=${encodeURIComponent(token)}`),
    ).resolves.toHaveProperty("status", 404);
  });
});

describe("Book auth in workerd", () => {
  it("sets up the owner, enrols TOTP, logs in and out", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-runtime"));

    const setup = await request(stub, "/app/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "local-setup-token",
        name: "Runtime Owner",
        email: "owner@example.test",
        password: "correct horse battery staple",
        template: "insurance-agency",
      }),
    });
    expect(setup.status).toBe(302);
    expect(setup.headers.get("location")).toBe("/app/security/totp");
    const cookie = cookieFrom(setup);

    const totpPage = await request(stub, "/app/security/totp", {
      headers: { cookie },
    });
    expect(totpPage.status).toBe(200);
    const html = await totpPage.text();
    const secret = /data-secret="([A-Z2-7]+)"/.exec(html)?.[1];
    expect(secret).toBeTruthy();
    if (!secret) throw new Error("missing TOTP secret in enrollment page");

    const code = await totpCode(secret, Date.now());
    const enrolled = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code }),
    });
    expect(enrolled.status).toBe(302);
    expect(enrolled.headers.get("location")).toBe("/app/books");

    const appRoot = await request(stub, "/app", { headers: { cookie } });
    expect(appRoot.status).toBe(302);
    expect(appRoot.headers.get("location")).toBe("/app/books");

    const books = await request(stub, "/app/books", { headers: { cookie } });
    expect(books.status).toBe(200);
    const booksHtml = await books.text();
    expect(booksHtml).toContain('href="/app/accounts"');
    expect(booksHtml).toContain('href="/app/settings"');
    expect(booksHtml).toContain("github.com/johnarleyburns/saldima");

    const settings = await request(stub, "/app/settings", { headers: { cookie } });
    expect(settings.status).toBe(200);
    const settingsHtml = await settings.text();
    expect(settingsHtml).toContain("owner@example.test");
    expect(settingsHtml).toContain("Book ");

    const accounts = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(accounts.status).toBe(200);
    const accountsHtml = await accounts.text();
    expect(accountsHtml).toContain("Premium Trust");
    // Account types show desktop GnuCash's own display strings, not the
    // raw wire codes (RECEIVABLE/PAYABLE), from the insurance-agency
    // template's "Commissions Receivable"/"Commissions Payable" accounts.
    expect(accountsHtml).toContain("A/Receivable");
    expect(accountsHtml).toContain("A/Payable");

    const newAccountPage = await request(stub, "/app/accounts/new", {
      headers: { cookie },
    });
    expect(newAccountPage.status).toBe(200);
    const newAccountHtml = await newAccountPage.text();
    expect(newAccountHtml).toContain('<option value="CREDIT">Credit Card</option>');
    expect(newAccountHtml).not.toContain('<option value="CREDIT">CREDIT</option>');

    const created = await request(stub, "/app/accounts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "Petty Cash", type: "BANK", parent: "" }),
    });
    expect(created.status).toBe(302);
    const afterCreate = await request(stub, "/app/accounts", { headers: { cookie } });
    const createdHtml = await afterCreate.text();
    expect(createdHtml).toContain("Petty Cash");
    const pettyGuid =
      /data-account-guid="([0-9a-f]{32})" data-account-name="Petty Cash"/.exec(
        createdHtml,
      )?.[1];
    expect(pettyGuid).toBeTruthy();
    if (!pettyGuid) throw new Error("missing account GUID");

    const editPage = await request(stub, `/app/accounts/${pettyGuid}/edit`, {
      headers: { cookie },
    });
    expect(editPage.status).toBe(200);
    const editHtml = await editPage.text();
    // The type <select>'s option VALUE stays the raw wire code, but its
    // visible text is the friendly label — never the other way around.
    expect(editHtml).toContain('<option value="CREDIT">Credit Card</option>');
    expect(editHtml).not.toContain('<option value="CREDIT">CREDIT</option>');
    expect(editHtml).toContain('<option value="BANK"');
    // The parent-account picker shows the same friendly label alongside
    // each candidate's name, not the raw code.
    expect(editHtml).toContain("Commissions Payable (A/Payable)");

    const updated = await request(stub, `/app/accounts/${pettyGuid}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "Petty Cash Box",
        type: "BANK",
        parent: "",
        code: "1010",
        description: "Cash box",
        hidden: "on",
      }),
    });
    expect(updated.status).toBe(302);
    const updatedHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(updatedHtml).toContain("Petty Cash Box");
    expect(updatedHtml).toContain("hidden");

    const deleted = await request(stub, `/app/accounts/${pettyGuid}/delete`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({}),
    });
    expect(deleted.status).toBe(302);
    const deletedHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(deletedHtml).not.toContain("Petty Cash Box");

    const closed = await request(stub, "/app/setup");
    expect(closed.status).toBe(404);

    const logout = await request(stub, "/app/logout", {
      method: "POST",
      headers: { cookie },
    });
    expect(logout.status).toBe(302);

    const login = await request(stub, "/app/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: "owner@example.test",
        password: "correct horse battery staple",
        template: "insurance-agency",
      }),
    });
    expect(login.status).toBe(302);
    const loginCookie = cookieFrom(login);

    const codeAgain = await totpCode(secret, Date.now());
    const verified = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: {
        cookie: loginCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: codeAgain }),
    });
    expect(verified.status).toBe(302);
    expect(verified.headers.get("location")).toBe("/app/books");
  });

  it("posts a multi-split transaction (expense + input tax + payable)", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-splits"));
    const setup = await request(stub, "/app/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "local-setup-token",
        name: "Splits Owner",
        email: "splits@example.test",
        password: "correct horse battery staple",
        template: "small-business",
      }),
    });
    const cookie = cookieFrom(setup);
    const totpPage = await request(stub, "/app/security/totp", { headers: { cookie } });
    const secret = /data-secret="([A-Z2-7]+)"/.exec(await totpPage.text())?.[1];
    if (!secret) throw new Error("missing TOTP secret");
    await request(stub, "/app/security/totp", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
    });

    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const expenseGuid = accountGuidFrom(accountsHtml, "Supplies");
    const payableGuid = accountGuidFrom(accountsHtml, "Accounts Payable");
    const bankGuid = accountGuidFrom(accountsHtml, "Business Checking");
    expect(expenseGuid).not.toBe("");
    expect(payableGuid).not.toBe("");
    expect(bankGuid).not.toBe("");

    const posted = await request(stub, "/app/journal", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        date: "2026-01-15",
        description: "Supplier invoice with input tax",
        "split-account-0": expenseGuid,
        "split-amount-0": "100.00",
        "split-account-1": bankGuid,
        "split-amount-1": "19.00",
        "split-account-2": payableGuid,
        "split-amount-2": "-119.00",
      }),
    });
    expect(posted.status).toBe(302);
    expect(posted.headers.get("location")).toBe("/app/journal");

    const journalHtml = await (
      await request(stub, "/app/journal", { headers: { cookie } })
    ).text();
    expect(journalHtml).toContain("Supplier invoice with input tax");

    const unbalanced = await request(stub, "/app/journal", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        date: "2026-01-16",
        description: "Should not post",
        "split-account-0": expenseGuid,
        "split-amount-0": "10.00",
        "split-account-1": payableGuid,
        "split-amount-1": "-5.00",
      }),
    });
    expect(unbalanced.status).toBe(200);
    expect(await unbalanced.text()).toContain("must sum to zero");
    expect(
      await (await request(stub, "/app/journal", { headers: { cookie } })).text(),
    ).not.toContain("Should not post");
  });

  it("exports an account's register as QIF and CSV", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-register-export"));
    const setup = await request(stub, "/app/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "local-setup-token",
        name: "Export Owner",
        email: "export@example.test",
        password: "correct horse battery staple",
        template: "small-business",
      }),
    });
    const cookie = cookieFrom(setup);
    const totpPage = await request(stub, "/app/security/totp", { headers: { cookie } });
    const secret = /data-secret="([A-Z2-7]+)"/.exec(await totpPage.text())?.[1];
    if (!secret) throw new Error("missing TOTP secret");
    await request(stub, "/app/security/totp", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
    });

    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const expenseGuid = accountGuidFrom(accountsHtml, "Supplies");
    const bankGuid = accountGuidFrom(accountsHtml, "Business Checking");
    expect(expenseGuid).not.toBe("");
    expect(bankGuid).not.toBe("");

    await request(stub, "/app/journal", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        date: "2026-01-15",
        description: "Office supplies",
        "split-account-0": expenseGuid,
        "split-amount-0": "42.00",
        "split-account-1": bankGuid,
        "split-amount-1": "-42.00",
      }),
    });

    const qif = await request(stub, `/app/accounts/${bankGuid}/export/qif`, {
      headers: { cookie },
    });
    expect(qif.status).toBe(200);
    expect(qif.headers.get("content-type")).toBe("text/qif");
    expect(qif.headers.get("content-disposition")).toContain(
      'filename="Business-Checking.qif"',
    );
    const qifText = await qif.text();
    expect(qifText).toContain("!Type:Bank");
    expect(qifText).toContain("D2026-01-15");
    expect(qifText).toContain("T-42.00");
    expect(qifText).toContain("POffice supplies");
    expect(qifText).toContain("LSupplies");

    const csv = await request(stub, `/app/accounts/${bankGuid}/export/csv`, {
      headers: { cookie },
    });
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toBe("text/csv");
    expect(csv.headers.get("content-disposition")).toContain(
      'filename="Business-Checking.csv"',
    );
    const csvText = await csv.text();
    expect(csvText).toContain("Date,Description,Memo,Amount,Category,Reference");
    expect(csvText).toContain("2026-01-15,Office supplies,,-42.00,Supplies,");

    const unknown = await request(stub, `/app/accounts/${"f".repeat(32)}/export/qif`, {
      headers: { cookie },
    });
    expect(unknown.status).toBe(404);
  });
});

/**
 * Writes a new, "newer than anything real" R2 version directly -- bypassing
 * the Book DO's own `fetch` handler and its in-memory `BookXmlStore` cache
 * entirely -- so a later request through the DO can only see this content
 * if the DO actually re-decrypted from R2 rather than reusing a stale
 * cached document. `2099-...` sorts after any real wall-clock timestamp, so
 * it always becomes the new latest version regardless of when the test runs.
 */
async function injectAccountDirectlyIntoR2(tenantId: string, accountName: string) {
  const sideChannel = new BookXmlStore(env.R2, tenantId, env.MASTER_KEY);
  const document = await sideChannel.get(DEFAULT_BOOK_ID);
  if (!document) throw new Error("expected the default book to already exist in R2");
  document.createAccount(
    {
      name: accountName,
      type: "BANK",
      parentGuid: null,
      commodity: { space: "CURRENCY", id: "USD" },
    },
    newGuid(),
  );
  await sideChannel.save(DEFAULT_BOOK_ID, document, "2099-01-01T00:00:00.000Z");
}

async function setUpOwnerAndSignIn(
  stub: BookStub,
  email: string,
): Promise<{ cookie: string; secret: string }> {
  const setup = await request(stub, "/app/setup", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: "local-setup-token",
      name: "Cache Owner",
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
  const enrolled = await request(stub, "/app/security/totp", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
  });
  expect(enrolled.status).toBe(302);
  return { cookie, secret };
}

describe("Book DO decrypted-book cache eviction", () => {
  it("logout clears the cached decrypted book, so a later request re-decrypts instead of reusing stale state", async () => {
    const id = env.BOOK.idFromName("tenant-cache-clear-logout");
    const stub = env.BOOK.get(id);
    const tenantId = String(id);

    const { cookie, secret } = await setUpOwnerAndSignIn(
      stub,
      "cache-logout@example.test",
    );

    // Warm the DO's in-memory document cache.
    const before = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(before.status).toBe(200);
    expect(await before.text()).not.toContain("Injected While Cached");

    await injectAccountDirectlyIntoR2(tenantId, "Injected While Cached");

    // Still cached: a new R2 version exists, but the DO's own in-memory
    // copy -- unaware of it -- keeps serving the pre-injection document.
    const stillCached = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(await stillCached.text()).not.toContain("Injected While Cached");

    const logout = await request(stub, "/app/logout", {
      method: "POST",
      headers: { cookie },
    });
    expect(logout.status).toBe(302);

    // The same cookie is dead post-logout, so this would redirect to
    // /app/login if the session mattered here -- what we're actually
    // proving is the cache side: reopen the session and check again.
    const login = await request(stub, "/app/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: "cache-logout@example.test",
        password: "correct horse battery staple",
      }),
    });
    expect(login.status).toBe(302);
    const loginCookie = cookieFrom(login);
    const verified = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: {
        cookie: loginCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
    });
    expect(verified.status).toBe(302);

    const after = await request(stub, "/app/accounts", {
      headers: { cookie: loginCookie },
    });
    expect(after.status).toBe(200);
    expect(await after.text()).toContain("Injected While Cached");
  });

  it("the idle-eviction alarm clears the cached decrypted book when it fires", async () => {
    const id = env.BOOK.idFromName("tenant-cache-clear-alarm");
    const stub = env.BOOK.get(id);
    const tenantId = String(id);

    const { cookie } = await setUpOwnerAndSignIn(stub, "cache-alarm@example.test");

    // Warm the cache (this request also (re)schedules the idle-eviction alarm).
    const before = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(before.status).toBe(200);
    expect(await before.text()).not.toContain("Injected While Cached");

    await injectAccountDirectlyIntoR2(tenantId, "Injected While Cached");

    // Firing the alarm (without any further request first) must clear the
    // cache by itself -- this is `Book.alarm()`, not another request. The
    // local `BookStub` type is intentionally minimal (just `fetch`), so the
    // real stub is handed to `runDurableObjectAlarm` by its own inferred
    // parameter type rather than a named ambient type we'd have to import.
    const ran = await runDurableObjectAlarm(
      stub as Parameters<typeof runDurableObjectAlarm>[0],
    );
    expect(ran).toBe(true);

    const after = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(after.status).toBe(200);
    expect(await after.text()).toContain("Injected While Cached");
  });
});

describe("Book help page", () => {
  it("links to the README's Encryption section", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-help-page"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "help@example.test");

    const help = await request(stub, "/app/help", { headers: { cookie } });
    expect(help.status).toBe(200);
    expect(await help.text()).toContain(
      '<a href="https://github.com/johnarleyburns/saldima#encryption">Encryption</a>',
    );
  });
});

function accountGuidFrom(html: string, name: string): string {
  const pattern = new RegExp(
    `data-account-guid="([0-9a-f]{32})" data-account-name="${name}"`,
  );
  return pattern.exec(html)?.[1] ?? "";
}
