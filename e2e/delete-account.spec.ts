// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "@playwright/test";

import { addAccount, bookUrl, PASSWORD, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

test("the owner deletes the account, then changes their mind", async ({
  page,
}, testInfo) => {
  const book = "delete-account";
  const email = `${book}-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await addAccount(page, testInfo, book, "Petty cash tin", "CASH");

  await page.goto(bookUrl(book, testInfo, "/app/settings"));
  const card = page.locator("#delete-account");
  await card.getByLabel("Type DELETE to confirm").fill("DELETE");
  await card.getByLabel("Current password").fill(PASSWORD);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await card.getByRole("button", { name: "Delete account" }).click();
  await expect(
    page.getByRole("heading", { name: "This account is being deleted" }),
  ).toBeVisible();

  const reply = await page.request.get("http://127.0.0.1:2526/messages");
  const mail = (await reply.json()) as Array<{ to: string; text: string }>;
  const text = mail.findLast((message) => message.to === email)?.text ?? "";
  await page.goto(/http\S+\/app\/account\/undo\?token=\S+/.exec(text)?.[0] ?? "");
  await page.getByRole("button", { name: "Keep my account" }).click();
  await expect(
    page.getByRole("heading", { name: "Your account is back" }),
  ).toBeVisible();

  await page.getByRole("link", { name: "Sign in" }).click();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Two-factor code" })).toBeVisible();
});
