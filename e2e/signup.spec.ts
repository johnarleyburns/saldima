// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "@playwright/test";

import { virtualPhone } from "./helpers.ts";
import {
  exchangeCodeForTokens,
  MCP_ORIGIN,
  PORT,
  REDIRECT_URI,
  sha256Base64Url,
} from "./mcp/helpers.ts";

test.setTimeout(60_000);

test("someone new signs up, subscribes, signs in again, and recovers a lost passkey", async ({
  page,
  browserName,
}, testInfo) => {
  test.skip(browserName !== "chromium", "only Chromium has a virtual authenticator");
  const [phone, authenticatorId] = await virtualPhone(page);
  const email = `new-${testInfo.project.name}@example.test`;
  const verifier = `${testInfo.project.name}-signup-verifier-0123456789abcdefghijkl`;
  const query = new URLSearchParams({
    response_type: "code",
    client_id: "saldima-ios",
    redirect_uri: REDIRECT_URI,
    state: "joined",
    code_challenge: sha256Base64Url(verifier),
    code_challenge_method: "S256",
  });
  // Nothing listens at the redirect, so the browser shows its own error page.
  // Moving on before that has loaded would cancel the next navigation.
  // Not `waitForURL`: it reports the refused connection if it is still under way.
  const redirectSettled = async () => {
    await expect.poll(() => page.url()).toMatch(/^chrome-error:/);
    await page.waitForLoadState();
  };
  const fits = async () =>
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);

  await page.goto(`${MCP_ORIGIN}/oauth/authorize?${query}`);
  await page.getByRole("link", { name: "Create an account" }).click();
  await expect(
    page.getByRole("heading", { name: "Create your account" }),
  ).toBeVisible();
  await fits();
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page.getByRole("heading", { name: "Enter the code" })).toBeVisible();
  const lastMail = async () => {
    const reply = await page.request.get("http://127.0.0.1:2526/messages");
    const mail = (await reply.json()) as Array<{ to: string; text: string }>;
    return mail.findLast((message) => message.to === email)?.text ?? "";
  };
  const code = /code is (\d{6})/.exec(await lastMail());
  await page.getByLabel("6-digit code").fill("no");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("alert")).toHaveText("That code isn't right. Try again.");
  await page.getByLabel("6-digit code").fill(code?.[1] ?? "");
  await fits();
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(
    page.getByRole("heading", { name: "About your business" }),
  ).toBeVisible();
  await page.getByLabel("Business name").fill("Cedar Street Insurance");
  await page.getByLabel("Type of business").selectOption("insurance-agency");
  await fits();
  await page.getByRole("button", { name: "Continue" }).click();

  const create = page.getByRole("button", { name: "Create passkey" });
  await expect(create).toBeVisible();
  await fits();
  const returned = page.waitForRequest((request) =>
    request.url().startsWith(REDIRECT_URI),
  );
  await create.click({ noWaitAfter: true });
  const back = new URL((await returned).url());
  expect(back.searchParams.get("state")).toBe("joined");

  const tokens = await exchangeCodeForTokens(
    "saldima-ios",
    back.searchParams.get("code") ?? "",
    verifier,
  );
  const reply = await fetch(`${MCP_ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_overview", arguments: {} },
    }),
  });
  expect(await reply.text()).toContain("subscription_required");

  // They subscribe on the phone, and the website shows who bills them.
  const tool = async (name: string, args: object = {}) => {
    const answer = await fetch(`${MCP_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const body = (await answer.json()) as {
      result: { structuredContent: Record<string, unknown> };
    };
    return body.result.structuredContent;
  };
  const before = await tool("get_subscription");
  expect(before).toMatchObject({ access: false, status: "pending" });
  const originalTransactionId = testInfo.project.name === "android" ? "7001" : "7002";
  await fetch("http://127.0.0.1:2526/purchases", {
    method: "POST",
    body: JSON.stringify({
      originalTransactionId,
      productId: "guru.parso.saldima.yearly",
      status: 1,
      expiresDate: Date.now() + 365 * 24 * 60 * 60 * 1000,
      appAccountToken: before.app_account_token,
    }),
  });
  expect(
    await tool("redeem_app_store_purchase", { transaction_id: originalTransactionId }),
  ).toMatchObject({ access: true, source: "apple", status: "active" });
  expect(await tool("get_overview")).toHaveProperty("book");

  // Under localhost each host needs its own copy of the passkey; see passkeys.spec.
  const { credentials } = await phone.send("WebAuthn.getCredentials", {
    authenticatorId,
  });
  const [made] = credentials;
  if (!made) throw new Error("the phone has no passkey");
  const useOn = async (rpId: string, signCount: number) => {
    await phone.send("WebAuthn.clearCredentials", { authenticatorId });
    await phone.send("WebAuthn.addCredential", {
      authenticatorId,
      credential: { ...made, rpId, isResidentCredential: true, signCount },
    });
  };
  await redirectSettled();
  await useOn("localhost", 100);
  await page.goto(`http://localhost:${PORT}/signin`);
  await page.getByRole("button", { name: "Continue with a passkey" }).click();
  await page.waitForURL("**/app/accounts");
  await page.goto(new URL("/app/settings", page.url()).toString());
  await expect(page.getByRole("heading", { name: "Billed by Apple" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Manage with Apple" })).toHaveAttribute(
    "href",
    "https://apps.apple.com/account/subscriptions",
  );
  await expect(page.getByRole("button", { name: "Manage billing" })).toHaveCount(0);
  await useOn("mcp.localhost", 200);

  // Next time, the passkey made here is all it takes.
  await page.goto(`${MCP_ORIGIN}/oauth/authorize?${query}`);
  const again = page.waitForRequest((request) =>
    request.url().startsWith(REDIRECT_URI),
  );
  await page
    .getByRole("button", { name: "Continue with a passkey" })
    .click({ noWaitAfter: true });
  expect(new URL((await again).url()).searchParams.get("code")).toBeTruthy();

  // The phone is lost: an emailed code makes a new passkey and ends the old sign-in.
  await phone.send("WebAuthn.clearCredentials", { authenticatorId });
  await redirectSettled();
  await page.goto(`${MCP_ORIGIN}/oauth/authorize?${query}`);
  await page.getByRole("link", { name: "Lost your passkey?" }).click();
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Enter the code" })).toBeVisible();
  await page
    .getByLabel("6-digit code")
    .fill(/code is (\d{6})/.exec(await lastMail())?.[1] ?? "");
  await fits();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Make a new passkey" })).toBeVisible();
  const recovered = page.waitForRequest((request) =>
    request.url().startsWith(REDIRECT_URI),
  );
  await create.click({ noWaitAfter: true });
  expect(new URL((await recovered).url()).searchParams.get("code")).toBeTruthy();
  const old = await fetch(`${MCP_ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  expect(old.status).toBe(401);
  expect(await lastMail()).toContain("Your old passkeys no longer work");
});
