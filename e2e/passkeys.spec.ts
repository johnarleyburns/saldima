// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "@playwright/test";

import { bookUrl, PASSWORD, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

test("the owner adds, renames and removes a passkey", async ({
  page,
  browserName,
}, testInfo) => {
  test.skip(browserName !== "chromium", "only Chromium has a virtual authenticator");
  await setUpOwnerAndSignIn(page, testInfo, "passkeys", "passkeys@example.test");
  const session = await page.context().newCDPSession(page);
  await session.send("WebAuthn.enable");
  await session.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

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
