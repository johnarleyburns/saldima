// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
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

/**
 * One representative route per main nav item (`appPage`'s `<nav>` in
 * `book.ts`), plus a couple of settings sub-pages -- used by both the
 * inactivity-timeout tests and the root-cause investigation below to
 * check "every menu item" at once, the way the owner's bug report did,
 * rather than just the one route (`/app/accounts`) most tests happen to
 * exercise.
 */
const NAV_ROUTES = [
  "/app/accounts",
  "/app/journal",
  "/app/scheduled",
  "/app/budgets",
  "/app/prices",
  "/app/invoices",
  "/app/bills",
  "/app/receipts",
  "/app/reports",
  "/app/vault/setup",
  "/app/books",
  "/app/help",
  "/app/help/connect-ai",
  "/app/settings",
  "/app/settings/versions",
  "/app/settings/bank-accounts",
];

describe("apex sign-in handoff into a tenant", () => {
  it("verifies email/password on the tenant, redeems a one-time handoff once, then finishes TOTP into the active book", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-web-handoff"));
    const setup = await request(stub, "/app/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "local-setup-token",
        name: "Handoff Owner",
        email: "handoff@example.test",
        password: "correct horse battery staple",
        template: "personal",
      }),
    });
    expect(setup.status).toBe(302);
    const setupCookie = cookieFrom(setup);
    const totpPage = await request(stub, "/app/security/totp", {
      headers: { cookie: setupCookie },
    });
    const secret = /data-secret="([A-Z2-7]+)"/.exec(await totpPage.text())?.[1];
    if (!secret) throw new Error("missing TOTP secret");
    const enrolled = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: {
        cookie: setupCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
    });
    expect(enrolled.status).toBe(302);
    expect(enrolled.headers.get("location")).toBe("/app/accounts");

    const authenticate = (secretHeader: string, password: string) =>
      request(stub, "/internal/web-signin/authenticate", {
        method: "POST",
        headers: {
          authorization: `Bearer ${secretHeader}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "handoff@example.test", password }),
      });

    const forbidden = await authenticate(
      "wrong-secret",
      "correct horse battery staple",
    );
    expect(forbidden.status).toBe(403);
    const badPassword = await authenticate(env.PROVISION_SECRET, "wrong password");
    expect(badPassword.status).toBe(401);

    const authenticated = await authenticate(
      env.PROVISION_SECRET,
      "correct horse battery staple",
    );
    expect(authenticated.status).toBe(200);
    const { token } = (await authenticated.json()) as { token: string };
    expect(token.length).toBeGreaterThan(20);

    const handoff = await request(
      stub,
      `/app/login/handoff?token=${encodeURIComponent(token)}`,
    );
    expect(handoff.status).toBe(302);
    expect(handoff.headers.get("location")).toBe("/app/security/totp");
    const handoffCookie = cookieFrom(handoff);

    const replayed = await request(
      stub,
      `/app/login/handoff?token=${encodeURIComponent(token)}`,
    );
    expect(replayed.status).toBe(400);

    const totp = await request(stub, "/app/security/totp", {
      headers: { cookie: handoffCookie },
    });
    expect(await totp.text()).toContain("Two-factor code");
    const verified = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: {
        cookie: handoffCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        code: await totpCode(secret, Date.now() + 30_000),
      }),
    });
    expect(verified.status).toBe(302);
    expect(verified.headers.get("location")).toBe("/app/accounts");
    const accounts = await request(stub, "/app/accounts", {
      headers: { cookie: handoffCookie },
    });
    expect(accounts.status).toBe(200);
    expect(await accounts.text()).toContain("Savings");
  });
});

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
        body: JSON.stringify({
          email: "provisioned@example.test",
          bookName: "Cedar Street Insurance",
        }),
      }),
    );
    expect(provision.status).toBe(200);
    const { token } = (await provision.json()) as { token: string };
    expect(token).toBeTruthy();
    const named = await runInDurableObject(stub, (_book, state) =>
      state.storage.sql.exec("SELECT name FROM gcw_books").toArray(),
    );
    expect(named).toEqual([{ name: "Cedar Street Insurance" }]);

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
    expect(enrolled.headers.get("location")).toBe("/app/accounts");

    const appRoot = await request(stub, "/app", { headers: { cookie } });
    expect(appRoot.status).toBe(302);
    expect(appRoot.headers.get("location")).toBe("/app/accounts");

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

    // Real GnuCash desktop behaviour: clicking an account on the Accounts
    // tree opens its register (the General Journal filtered to just this
    // account), not its edit form -- the edit route below is still reached
    // directly by URL, and also from the register's own "Edit account"
    // button once filtered down to one real account.
    expect(createdHtml).toContain(`href="/app/journal?account=${pettyGuid}"`);
    expect(createdHtml).not.toContain(`href="/app/accounts/${pettyGuid}/edit"`);
    const filteredRegister = await request(stub, `/app/journal?account=${pettyGuid}`, {
      headers: { cookie },
    });
    expect(filteredRegister.status).toBe(200);
    const filteredRegisterHtml = await filteredRegister.text();
    expect(filteredRegisterHtml).toContain("Petty Cash");
    expect(filteredRegisterHtml).toContain(`href="/app/accounts/${pettyGuid}/edit"`);
    expect(filteredRegisterHtml).toContain("Edit account");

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

    // A fresh code for the *next* 30s step, not the one already spent
    // enrolling above -- a spent code is now rejected as a replay (see the
    // lockout/replay describe block below), so a genuine second login must
    // present a code for a counter that hasn't been accepted yet. The
    // server's own `verifyTotp` window (±1 step around its real "now")
    // still accepts it immediately, with no real wait needed.
    const codeAgain = await totpCode(secret, Date.now() + 30_000);
    const verified = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: {
        cookie: loginCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: codeAgain }),
    });
    expect(verified.status).toBe(302);
    expect(verified.headers.get("location")).toBe("/app/accounts");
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

  it("disambiguates two accounts that share a leaf name in the New Transaction split picker, instead of showing two indistinguishable 'Checking' options", async () => {
    // Reproduces the real collision: the "personal" template seeds
    // "Assets:Bank:Checking", and a second, differently-nested account
    // named "Checking" is entirely legitimate (e.g. a top-level one) --
    // before this fix, every account picker (including this one) rendered
    // only the leaf name, so the two were indistinguishable and a
    // transaction could silently post to the wrong one.
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-duplicate-leaf-name"));
    const setup = await request(stub, "/app/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "local-setup-token",
        name: "Collision Owner",
        email: "collision@example.test",
        password: "correct horse battery staple",
        template: "personal",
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

    // Grab the template-seeded "Checking" guid before a second "Checking"
    // exists, while its name is still unique in the HTML.
    const accountsBefore = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const nestedCheckingGuid = accountGuidFrom(accountsBefore, "Checking");
    expect(nestedCheckingGuid).not.toBe("");

    // A second, top-level "Checking" -- a different real account, not a
    // duplicate of the first (different parent, so this is legitimate
    // accounting, same as two different "Checking" accounts under two
    // different top-level categories).
    const created = await request(stub, "/app/accounts", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "Checking", type: "CASH", parent: "" }),
    });
    expect(created.status).toBe(302);
    const accountsAfter = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checkingGuids = [
      ...accountsAfter.matchAll(
        /data-account-guid="([0-9a-f]{32})" data-account-name="Checking"/g,
      ),
    ].map((match) => match[1]);
    expect(checkingGuids).toHaveLength(2);
    const topLevelCheckingGuid = checkingGuids.find(
      (guid) => guid !== nestedCheckingGuid,
    );
    expect(topLevelCheckingGuid).toBeTruthy();

    const newTransactionHtml = await (
      await request(stub, "/app/journal/new", { headers: { cookie } })
    ).text();
    // The whole point: each guid's own <option> now carries enough of the
    // path to tell the two "Checking" accounts apart.
    expect(newTransactionHtml).toContain(
      `<option value="${nestedCheckingGuid}">Assets:Bank:Checking</option>`,
    );
    expect(newTransactionHtml).toContain(
      `<option value="${topLevelCheckingGuid}">Checking</option>`,
    );
    // Never the old, ambiguous rendering -- both as the bare leaf name.
    expect(newTransactionHtml).not.toContain(
      `<option value="${nestedCheckingGuid}">Checking</option>`,
    );

    // Functional proof, not just a label check: posting against the
    // specific nested guid lands on that account's own register, not the
    // top-level one's.
    const posted = await request(stub, "/app/journal", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        date: "2026-03-01",
        description: "Paycheck",
        "split-account-0": nestedCheckingGuid,
        "split-amount-0": "500.00",
        "split-account-1": accountGuidFrom(accountsBefore, "Salary"),
        "split-amount-1": "-500.00",
      }),
    });
    expect(posted.status).toBe(302);
    const nestedRegister = await (
      await request(stub, `/app/journal?account=${nestedCheckingGuid}`, {
        headers: { cookie },
      })
    ).text();
    expect(nestedRegister).toContain("Paycheck");
    const topLevelRegister = await (
      await request(stub, `/app/journal?account=${topLevelCheckingGuid}`, {
        headers: { cookie },
      })
    ).text();
    expect(topLevelRegister).not.toContain("Paycheck");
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

describe("Book TOTP brute-force lockout and replay prevention", () => {
  async function enrolledSession(
    tenant: string,
  ): Promise<{ stub: BookStub; cookie: string; secret: string }> {
    const stub = env.BOOK.get(env.BOOK.idFromName(tenant));
    const setup = await request(stub, "/app/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "local-setup-token",
        name: "Lockout Owner",
        email: "lockout@example.test",
        password: "correct horse battery staple",
        template: "personal",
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
    return { stub, cookie, secret };
  }

  async function freshLoginCookie(stub: BookStub): Promise<string> {
    const login = await request(stub, "/app/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: "lockout@example.test",
        password: "correct horse battery staple",
      }),
    });
    expect(login.status).toBe(302);
    return cookieFrom(login);
  }

  it("locks out further attempts after 5 consecutive wrong codes", async () => {
    const { stub, secret } = await enrolledSession("tenant-totp-lockout");
    const cookie = await freshLoginCookie(stub);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await request(stub, "/app/security/totp", {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code: "000000" }),
      });
      expect(wrong.status).toBe(200);
      expect(await wrong.text()).toContain("not valid");
    }

    // The 6th attempt, even with the genuinely correct code, is locked out.
    const lockedOut = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: await totpCode(secret, Date.now() + 60_000) }),
    });
    expect(lockedOut.status).toBe(200);
    expect(await lockedOut.text()).toContain("Too many incorrect codes");
  });

  it("rejects a previously-accepted code when it is replayed", async () => {
    const { stub, secret } = await enrolledSession("tenant-totp-replay");
    const cookie = await freshLoginCookie(stub);
    const code = await totpCode(secret, Date.now() + 30_000);
    const first = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code }),
    });
    expect(first.status).toBe(302);

    // A second, independent session (e.g. an attacker who captured the
    // code in transit) presents the exact same code again, still within
    // its real validity window -- it must not be accepted twice.
    const secondCookie = await freshLoginCookie(stub);
    const replayed = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: {
        cookie: secondCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code }),
    });
    expect(replayed.status).toBe(200);
    expect(await replayed.text()).toContain("not valid");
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

/**
 * Reaches past the Book DO's own `fetch` handler, straight into its real
 * SQLite storage, to back-date the one session row this test's tenant has
 * -- the deterministic, no-sleeping way to put a session outside its
 * 1-hour inactivity window (see `INACTIVITY_SECONDS` in `book.ts`) without
 * needing a fake global clock. Every test tenant here signs in exactly
 * once, so an unconditional `UPDATE` (no `WHERE`) is always unambiguous.
 */
interface SqlStateLike {
  storage: {
    sql: { exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] } };
  };
}

async function setSessionLastActiveAt(stub: BookStub, iso: string): Promise<void> {
  await runInDurableObject(
    stub as Parameters<typeof runInDurableObject>[0],
    (_instance: unknown, state: unknown) => {
      (state as SqlStateLike).storage.sql.exec(
        "UPDATE gcw_sessions SET last_active_at = ?",
        iso,
      );
    },
  );
}

/**
 * Puts the session row back into the pre-migration state this test's bug
 * targets: a row written before `last_active_at` existed (or simply never
 * touched since) has a genuine SQL NULL there, not an ISO string -- which
 * `setSessionLastActiveAt` above cannot express since it only accepts a
 * string.
 */
async function clearSessionLastActiveAt(stub: BookStub): Promise<void> {
  await runInDurableObject(
    stub as Parameters<typeof runInDurableObject>[0],
    (_instance: unknown, state: unknown) => {
      (state as SqlStateLike).storage.sql.exec(
        "UPDATE gcw_sessions SET last_active_at = NULL",
      );
    },
  );
}

async function readSessionLastActiveAt(stub: BookStub): Promise<string | null> {
  return runInDurableObject(
    stub as Parameters<typeof runInDurableObject>[0],
    (_instance: unknown, state: unknown) => {
      const row = (state as SqlStateLike).storage.sql
        .exec("SELECT last_active_at FROM gcw_sessions LIMIT 1")
        .toArray()[0] as { last_active_at: string | null } | undefined;
      return row?.last_active_at ?? null;
    },
  );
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
    // A fresh code for the *next* step, not the one `setUpOwnerAndSignIn`
    // already spent enrolling -- see the TOTP replay-prevention tests
    // above for why reusing it would now be rejected.
    const verified = await request(stub, "/app/security/totp", {
      method: "POST",
      headers: {
        cookie: loginCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: await totpCode(secret, Date.now() + 30_000) }),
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

  it("covers connecting an AI assistant, linking a bank and exporting, with no stale or untrue lines", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-help-topics"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "help-topics@example.test");

    const html = await (
      await request(stub, "/app/help", { headers: { cookie } })
    ).text();
    expect(html).toContain("Connect an AI assistant");
    expect(html).toContain('href="/app/help/connect-ai"');
    expect(html).toContain("Linking a bank account");
    expect(html).toContain('href="/app/settings/bank-accounts"');
    expect(html).toContain("Exporting your book");
    expect(html).toContain('href="/app/export/xml"');
    // Reports already have date-range options; the old line said they didn't.
    expect(html).not.toContain("when reports gain options");
    // There is no appearance/preferences setting in Settings.
    expect(html).not.toContain("Preferences and appearance");
  });

  it("covers the real QuickBooks export/import, general-ledger/tax-schedule exports and audit CSV export, with real routes and the honest QuickBooks Online caveat", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-help-topics-quickbooks"));
    const { cookie } = await setUpOwnerAndSignIn(
      stub,
      "help-topics-quickbooks@example.test",
    );

    const html = await (
      await request(stub, "/app/help", { headers: { cookie } })
    ).text();

    expect(html).toContain("General ledger and tax schedule exports");
    expect(html).toContain('href="/app/reports/schedule-c"');
    expect(html).toContain('href="/app/reports/schedule-e"');
    expect(html).toContain("Not tax advice");

    expect(html).toContain("Exporting and importing QuickBooks");
    expect(html).toContain('href="/app/export/quickbooks.iif"');
    expect(html).toContain('href="/app/import/quickbooks"');
    expect(html).toContain(
      "QuickBooks Online's own Import Data screen can bring in the chart of accounts",
    );
    expect(html).not.toContain("no native bulk");

    expect(html).toContain("Audit trail");
    expect(html).toContain('href="/app/audit/export/csv"');
  });
});

describe("Book Connect AI setup guide", () => {
  it("is signed-in only, like the rest of Help", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-connect-ai-guide-auth"));
    const response = await request(stub, "/app/help/connect-ai");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/app/login");
  });

  it("walks through Claude, ChatGPT and Gemini step by step with the universal Saldima connector address", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-connect-ai-guide"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "connect-ai-guide@example.test");

    const response = await request(stub, "/app/help/connect-ai", {
      headers: { cookie },
    });
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain("<h1>Connect an AI assistant</h1>");
    // One universal connector URL, never a per-book hostname.
    expect(html).toContain("<code>https://mcp.saldima.com/mcp</code>");

    expect(html).toContain('<h2 id="claude" style="margin-top:0">Claude</h2>');
    expect(html).toContain("Add custom connector");
    expect(html).toContain('href="https://claude.ai"');

    expect(html).toContain('<h2 id="chatgpt" style="margin-top:0">ChatGPT</h2>');
    expect(html).toContain("Developer mode");
    expect(html).toContain('href="https://chatgpt.com"');

    expect(html).toContain('<h2 id="gemini" style="margin-top:0">Gemini</h2>');
    expect(html).toContain("Connected apps");
    expect(html).toContain('href="https://gemini.google.com"');

    // Assistant menus are outside this app; say so rather than presenting
    // their labels as guaranteed.
    expect(html).toContain("menu names change from time to time");

    // Saldima's own side of the flow, which this app controls exactly.
    expect(html).toContain("Approve MCP access");
    expect(html).toContain("6-digit");

    // Disconnecting, and the fact a password change does not do it.
    expect(html).toContain('href="/app/settings/mcp-connections"');
    expect(html).toContain("Changing your password does not disconnect");
  });

  it("shows the same universal Saldima connector address on every book hostname", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-connect-ai-guide-host"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "connect-ai-host@example.test");

    const response = await stub.fetch(
      new Request("https://a-tenants-own-domain.example/app/help/connect-ai", {
        headers: { cookie, Origin: "https://a-tenants-own-domain.example" },
      }),
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("<code>https://mcp.saldima.com/mcp</code>");
    expect(html).not.toContain("a-tenants-own-domain.example/mcp");
  });
});

describe("Book session 1-hour inactivity timeout", () => {
  it("a session idle for over an hour is treated as expired -- every nav route redirects cleanly, never 500s", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-inactivity-timeout"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "inactivity@example.test");

    // Confirm the session is good right after sign-in, before touching time.
    const before = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(before.status).toBe(200);

    // Back-date the session's last activity to 61 minutes ago -- past the
    // 1-hour inactivity window, but nowhere near the real 30-day absolute
    // `expires_at` lifetime, so this specifically exercises the new
    // inactivity rule rather than the pre-existing one.
    await setSessionLastActiveAt(
      stub,
      new Date(Date.now() - 61 * 60 * 1000).toISOString(),
    );

    for (const route of NAV_ROUTES) {
      const res = await request(stub, route, { headers: { cookie } });
      expect(res.status, `${route} should redirect once idle, not 500 or 200`).toBe(
        302,
      );
      expect(
        res.headers.get("location"),
        `${route}'s redirect target once idle`,
      ).toContain("/app/login");
    }
  });

  it("continued activity within the window does not log the user out", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-inactivity-still-ok"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "inactivity-ok@example.test");

    // 30 minutes of inactivity is well inside the 1-hour window.
    await setSessionLastActiveAt(
      stub,
      new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    );

    const res = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(res.status).toBe(200);
  });

  it("only rewrites last_active_at once the throttle window has passed, not on every request", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-inactivity-throttle"));
    const { cookie } = await setUpOwnerAndSignIn(
      stub,
      "inactivity-throttle@example.test",
    );

    const recentlyTouched = new Date(Date.now() - 30 * 1000).toISOString();
    await setSessionLastActiveAt(stub, recentlyTouched);

    // 30s since the last recorded touch is under the 60s throttle: this
    // request must not rewrite last_active_at.
    const untouched = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(untouched.status).toBe(200);
    expect(await readSessionLastActiveAt(stub)).toBe(recentlyTouched);

    const staleEnough = new Date(Date.now() - 70 * 1000).toISOString();
    await setSessionLastActiveAt(stub, staleEnough);

    // 70s since the last recorded touch is past the 60s throttle: this
    // request must rewrite last_active_at to (approximately) now.
    const touched = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(touched.status).toBe(200);
    const after = await readSessionLastActiveAt(stub);
    expect(after).not.toBe(staleEnough);
    expect(after).not.toBeNull();
  });

  it("backfills a NULL last_active_at (a pre-migration session row) to a real timestamp on its very first request, not forever", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-inactivity-null-backfill"));
    const { cookie } = await setUpOwnerAndSignIn(
      stub,
      "inactivity-null-backfill@example.test",
    );

    // Simulate a session row that predates the `last_active_at` migration
    // (or was otherwise never touched): a genuine SQL NULL, not an old ISO
    // string.
    await clearSessionLastActiveAt(stub);
    expect(await readSessionLastActiveAt(stub)).toBeNull();

    // `currentSession` treats a NULL as "active right now" so this first
    // request must not be logged out...
    const res = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(res.status).toBe(200);

    // ...but it must have backfilled the NULL to a real timestamp rather
    // than leaving it NULL forever: the bug this guards against is that the
    // backfill was gated behind the 60s touch-throttle check, which -- fed
    // "now" compared against "now" -- can never fire, so the column stayed
    // NULL on every single request and the 1-hour inactivity timeout could
    // never apply to this session.
    const backfilled = await readSessionLastActiveAt(stub);
    expect(backfilled).not.toBeNull();
    expect(Date.now() - new Date(backfilled as string).getTime()).toBeLessThan(5000);
  });
});

/**
 * `currentSession`'s 1-hour inactivity timeout is a server-side check: it
 * only runs when a real request reaches the Book DO. It cannot do anything
 * about a request that never happens -- and a browser's back/forward cache
 * (bfcache) is explicitly allowed to restore a previously-rendered page,
 * including one that shows signed-in content, without making any network
 * request at all, *unless* the response that produced it carried
 * `Cache-Control: no-store` (the standard mitigation; see Chrome/Firefox/
 * Safari bfcache docs and OWASP's session-management cheat sheet). Without
 * that header, a second report of "I'm still not being logged out after an
 * hour" right after #154's real session-logic fix shipped is consistent
 * with the owner hitting Back/Forward (or a disk-cache replay) on a page
 * rendered before the hour elapsed, never re-entering `currentSession` at
 * all -- the owner would see stale signed-in content with no server-side
 * check ever having a chance to reject it. This is a real, independent gap
 * regardless of whether it is the owner's exact mechanism: every
 * authenticated response must say so explicitly.
 */
describe("Book authenticated responses are never browser/back-forward cacheable", () => {
  it("a signed-in nav page response sets Cache-Control: no-store", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-no-store-authenticated"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "no-store-auth@example.test");

    for (const route of NAV_ROUTES) {
      const res = await request(stub, route, { headers: { cookie } });
      expect(res.status, route).toBe(200);
      expect(
        res.headers.get("cache-control"),
        `${route} must disable browser/back-forward caching of signed-in content`,
      ).toContain("no-store");
    }
  });

  it("the login page itself also sets Cache-Control: no-store (so a logged-out replay never shows a stale signed-in page underneath)", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-no-store-login"));
    const res = await request(stub, "/app/login");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("a redirect to /app/login (e.g. an idle-timed-out session) also sets Cache-Control: no-store", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-no-store-redirect"));
    const { cookie } = await setUpOwnerAndSignIn(
      stub,
      "no-store-redirect@example.test",
    );

    await setSessionLastActiveAt(
      stub,
      new Date(Date.now() - 61 * 60 * 1000).toISOString(),
    );

    const res = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toContain("no-store");
  });
});

/**
 * The real reproduction the bug report asked for: a session that's expired
 * (by either the idle-cache-eviction alarm or genuine session expiry) must
 * redirect to `/app/login`, never surface "Internal Server Error". Every
 * route already guards its own session explicitly (confirmed by reading
 * all ~106 `currentSession` call sites in `book.ts`), and both scenarios
 * below pass against the *current* `currentSession`/`BookXmlStore`
 * behaviour even before this PR's `handleUnhandledError` backstop --
 * documented here as a permanent regression check, not a red-before test,
 * since the investigation did not find a live way to make either of these
 * specific mechanisms 500. The backstop itself (added by this PR to guard
 * against a *future* route skipping its own check) is exercised directly
 * below via the secret-gated `/internal/test-support/throw` route, which
 * is the one genuinely red-before/green-after case for that change.
 */
describe("Book root-cause investigation: session-expiry and idle-cache-eviction do not 500", () => {
  it("firing the idle-cache-eviction alarm with a still-valid session never 500s on any nav route", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-root-cause-alarm"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "root-cause-alarm@example.test");

    // Warm the cache and (re)schedule the idle-eviction alarm.
    await request(stub, "/app/accounts", { headers: { cookie } });
    const ran = await runDurableObjectAlarm(
      stub as Parameters<typeof runDurableObjectAlarm>[0],
    );
    expect(ran).toBe(true);

    for (const route of NAV_ROUTES) {
      const res = await request(stub, route, { headers: { cookie } });
      expect(
        res.status,
        `${route} should not 500 after the idle-cache-eviction alarm fires`,
      ).not.toBe(500);
    }
  });

  it("an unhandled error on a request with no valid session redirects to login instead of 500ing", async () => {
    const stub = env.BOOK.get(
      env.BOOK.idFromName("tenant-root-cause-onerror-nosession"),
    );
    const res = await stub.fetch(
      new Request("https://alice.localhost/internal/test-support/throw", {
        method: "POST",
        headers: {
          Origin: "https://alice.localhost",
          authorization: `Bearer ${env.PROVISION_SECRET}`,
        },
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/app/login");
    // Even a response produced by the error-handling backstop (not a normal
    // route return) must still be marked non-cacheable -- it's the blanket
    // `app.use("*", ...)` middleware doing this, not each route.
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("an unhandled error on a request with a genuinely valid session still 500s, not swallowed", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-root-cause-onerror-session"));
    const { cookie } = await setUpOwnerAndSignIn(
      stub,
      "root-cause-onerror@example.test",
    );

    const res = await stub.fetch(
      new Request("https://alice.localhost/internal/test-support/throw", {
        method: "POST",
        headers: {
          cookie,
          Origin: "https://alice.localhost",
          authorization: `Bearer ${env.PROVISION_SECRET}`,
        },
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Internal Server Error");
  });
});

describe("Hierarchical main menu", () => {
  it("groups the flat link list into named, collapsible sections", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-nav-groups"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "nav-groups@example.test");

    const books = await request(stub, "/app/books", { headers: { cookie } });
    expect(books.status).toBe(200);
    const html = await books.text();

    for (const group of [
      "Accounts",
      "Business",
      "Reports",
      "Tools",
      "Settings",
      "Connect AI",
    ]) {
      expect(html).toContain(`<details class="nav-group"><summary>${group}</summary>`);
    }
  });

  it("every link reachable through the grouped nav resolves to a real page, not just a string in the markup", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-nav-reachability"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "nav-reach@example.test");

    const books = await request(stub, "/app/books", { headers: { cookie } });
    const html = await books.text();
    const navPanel = /<nav class="nav-panel">([\s\S]*?)<\/nav>/.exec(html)?.[1];
    if (!navPanel) throw new Error("missing nav panel in rendered page");

    // Collect every link reachable by expanding each group in turn -- the
    // same links a person clicking through the hierarchy would reach.
    const hrefs = [...navPanel.matchAll(/href="(\/app\/[^"]+)"/g)]
      .map((m) => m[1])
      .filter((href): href is string => href !== undefined);
    expect(hrefs).toEqual(
      expect.arrayContaining([
        "/app/books",
        "/app/accounts",
        "/app/journal",
        "/app/invoices",
        "/app/customers",
        "/app/bills",
        "/app/vendors",
        "/app/receipts",
        "/app/reports",
        "/app/budgets",
        "/app/scheduled",
        "/app/prices",
        "/app/settings",
        "/app/vault/setup",
        "/app/help",
      ]),
    );

    for (const href of hrefs) {
      const page = await request(stub, href, { headers: { cookie } });
      expect(page.status, `expected ${href} to be reachable`).toBe(200);
    }
  });

  it("renders the universal connector URL in every AI provider's popover on every host", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-nav-ai-popovers"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "nav-ai@example.test");

    const onAlice = await request(stub, "/app/books", { headers: { cookie } });
    const aliceHtml = await onAlice.text();
    const aliceOccurrences = aliceHtml.split("https://mcp.saldima.com/mcp").length - 1;
    // One popover per supported provider (Claude, ChatGPT, Gemini).
    expect(aliceOccurrences).toBe(3);

    const onOtherHost = await stub.fetch(
      new Request("https://a-tenants-own-domain.example/app/books", {
        headers: { cookie, Origin: "https://a-tenants-own-domain.example" },
      }),
    );
    expect(onOtherHost.status).toBe(200);
    const otherHtml = await onOtherHost.text();
    expect(otherHtml).not.toContain("alice.localhost");
    expect(otherHtml.split("https://mcp.saldima.com/mcp").length - 1).toBe(3);
  });

  it("each AI provider's popover gives real, correct connector setup steps and a direct link to that provider", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-nav-ai-copy"));
    const { cookie } = await setUpOwnerAndSignIn(stub, "nav-ai-copy@example.test");

    const html = await (
      await request(stub, "/app/books", { headers: { cookie } })
    ).text();

    expect(html).toContain("Settings → Connectors");
    expect(html).toContain("Add custom connector");
    expect(html).toContain('href="https://claude.ai"');

    // "Customize ChatGPT" is ChatGPT's personalization dialog, not where
    // connectors are added.
    expect(html).not.toContain("Customize ChatGPT");
    expect(html).toContain("Developer mode");
    expect(html).toContain('href="https://chatgpt.com"');

    // The step every connector hits on Saldima's own side, and a way to the
    // full guide, in all three provider popovers.
    expect(html.split("click <strong>Approve</strong>").length - 1).toBe(2);
    expect(html.split('href="/app/help/connect-ai#').length - 1).toBe(3);

    expect(html).toContain("Settings → Connected apps");
    expect(html).toContain('href="https://gemini.google.com"');
  });
});

function accountGuidFrom(html: string, name: string): string {
  const pattern = new RegExp(
    `data-account-guid="([0-9a-f]{32})" data-account-name="${name}"`,
  );
  return pattern.exec(html)?.[1] ?? "";
}
