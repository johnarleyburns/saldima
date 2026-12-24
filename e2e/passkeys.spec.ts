// SPDX-License-Identifier: AGPL-3.0-only
import { type CDPSession, expect, type Page, test } from "@playwright/test";

import { bookUrl, PASSWORD, setUpOwnerAndSignIn } from "./helpers.ts";
import { MCP_ORIGIN, PORT, REDIRECT_URI, sha256Base64Url } from "./mcp/helpers.ts";

/** Gives this browser a phone's passkey store, answered without a prompt. */
async function virtualPhone(page: Page): Promise<[CDPSession, string]> {
  const session = await page.context().newCDPSession(page);
  await session.send("WebAuthn.enable");
  const { authenticatorId } = await session.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return [session, authenticatorId];
}

test.setTimeout(60_000);

test("the owner adds, renames and removes a passkey", async ({
  page,
  browserName,
}, testInfo) => {
  test.skip(browserName !== "chromium", "only Chromium has a virtual authenticator");
  await setUpOwnerAndSignIn(page, testInfo, "passkeys", "passkeys@example.test");
  await virtualPhone(page);

  await page.goto(bookUrl("passkeys", testInfo, "/app/settings"));
  await page.locator('main a[href="/app/settings/passkeys"]').click();
  await expect(page.getByText("You have no passkeys yet")).toBeVisible();
  const add = page.getByRole("button", { name: "Add a passkey" });
  const status = page.locator("#passkey-status");

  await page.locator("#passkey-password").fill("not my password");
  await add.click();
  await expect(status).toHaveText("Your current password is incorrect.");

  await page.locator("#passkey-name").fill("My iPhone");
  await page.locator("#passkey-password").fill(PASSWORD);
  await add.click();
  await page.waitForURL("**/app/settings/passkeys?added=1");
  await expect(page.getByRole("heading", { name: "My iPhone" })).toBeVisible();

  // The same device is told so, rather than adding a second.
  await page.locator("#passkey-password").fill(PASSWORD);
  await add.click();
  await expect(status).toHaveText(
    "This device already has a passkey for your account.",
  );

  await page.getByLabel("Name", { exact: true }).first().fill("Work phone");
  await page.getByRole("button", { name: "Rename" }).click();
  await expect(page.getByRole("heading", { name: "Work phone" })).toBeVisible();

  // The page fits a phone: nothing scrolls sideways.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  await page.getByRole("button", { name: "Remove Work phone" }).click();
  await expect(page.getByText("Passkey removed.")).toBeVisible();
  await expect(page.getByText("You have no passkeys yet")).toBeVisible();
});

test("a passkey signs in to the book, the website and the connector", async ({
  page,
  browserName,
}, testInfo) => {
  test.skip(browserName !== "chromium", "only Chromium has a virtual authenticator");
  const book = "passkey-signin";
  await setUpOwnerAndSignIn(page, testInfo, book, "passkey-signin@example.test");
  const [session, authenticatorId] = await virtualPhone(page);
  await page.goto(bookUrl(book, testInfo, "/app/settings/passkeys"));
  await page.locator("#passkey-password").fill(PASSWORD);
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await page.waitForURL("**/app/settings/passkeys?added=1");

  // In production one passkey serves every saldima.com page. Browsers forbid
  // that under localhost, so give the phone a copy for each page's own host.
  const { credentials } = await session.send("WebAuthn.getCredentials", {
    authenticatorId,
  });
  // Each copy counts on from the last, or the server would call it a clone.
  let signCount = 0;
  const copyFor = async (rpId: string) => {
    signCount += 100;
    const [credential] = credentials;
    if (!credential) throw new Error("the phone has no passkey");
    await session.send("WebAuthn.clearCredentials", { authenticatorId });
    await session.send("WebAuthn.addCredential", {
      authenticatorId,
      credential: { ...credential, rpId, isResidentCredential: true, signCount },
    });
  };
  const button = page.getByRole("button", { name: "Continue with a passkey" });

  await page.context().clearCookies();
  // A phone with no passkey for us is told so, and the password form is there.
  await page.goto(`http://localhost:${PORT}/signin`);
  await button.click();
  await expect(page.locator("#passkey-signin-status")).toContainText(
    "No passkey was used",
  );
  await expect(button).toBeEnabled();
  await expect(page.locator("#signin-password")).toBeVisible();

  await copyFor("localhost");
  await page.goto(`http://localhost:${PORT}/signin`);
  await button.click();
  await page.waitForURL("**/app/accounts");
  await expect(page.getByRole("heading", { name: "Accounts" }).first()).toBeVisible();

  await copyFor("mcp.localhost");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: "saldima-ios",
    redirect_uri: REDIRECT_URI,
    state: "passkey",
    code_challenge: sha256Base64Url("passkey-browser-verifier-0123456789abcdefghij"),
    code_challenge_method: "S256",
  });
  await page.goto(`${MCP_ORIGIN}/oauth/authorize?${query}`);
  const returned = page.waitForRequest((request) =>
    request.url().startsWith(REDIRECT_URI),
  );
  await button.click({ noWaitAfter: true });
  const back = new URL((await returned).url());
  expect(back.searchParams.get("state")).toBe("passkey");
  expect(back.searchParams.get("code")).toBeTruthy();
});

test("a browser without passkeys sees only the password form", async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "PublicKeyCredential");
  });
  await page.goto(`http://localhost:${PORT}/signin`);
  await expect(page.locator("#signin-password")).toBeVisible();
  await expect(page.locator("#passkey-signin")).toBeHidden();
});
