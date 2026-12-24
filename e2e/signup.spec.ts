// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "@playwright/test";

import { virtualPhone } from "./helpers.ts";
import {
  exchangeCodeForTokens,
  MCP_ORIGIN,
  REDIRECT_URI,
  sha256Base64Url,
} from "./mcp/helpers.ts";

test.setTimeout(60_000);

test("someone new signs up from the app and comes back connected", async ({
  page,
  browserName,
}, testInfo) => {
  test.skip(browserName !== "chromium", "only Chromium has a virtual authenticator");
  await virtualPhone(page);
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
  const mail = (await (
    await page.request.get("http://127.0.0.1:2526/messages")
  ).json()) as Array<{ to: string; text: string }>;
  const code = /code is (\d{6})/.exec(mail.findLast((m) => m.to === email)?.text ?? "");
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

  // Next time, the passkey made here is all it takes.
  await page.goto("about:blank").catch(() => undefined);
  await page.goto(`${MCP_ORIGIN}/oauth/authorize?${query}`);
  const again = page.waitForRequest((request) =>
    request.url().startsWith(REDIRECT_URI),
  );
  await page
    .getByRole("button", { name: "Continue with a passkey" })
    .click({ noWaitAfter: true });
  expect(new URL((await again).url()).searchParams.get("code")).toBeTruthy();
});
