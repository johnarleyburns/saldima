// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "@playwright/test";

import { clickNavLink, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

/**
 * SimpleFIN linking is the one feature whose happy path genuinely requires
 * an outbound network call (claiming a real Setup Token against
 * simplefin.org, then listing that connection's real accounts) -- this repo
 * never hits the network in tests, and there is no injectable `FETCH` port
 * reachable from a real `wrangler dev` process the way there is in the
 * Vitest/workerd suites. So this spec exercises every real click path up to
 * that boundary -- the "add a bank account first" guard and the Setup
 * Token's own client-visible validation (`decodeSetupToken`, which runs
 * before any fetch) -- without ever calling `claimSetupToken`'s network
 * step. The network step itself is covered by the project's unit tests with
 * a fake `FETCH` port, per CLAUDE.md.
 */
test("bank-link: the settings flow guards against no account and surfaces a real validation error, with no network call", async ({
  page,
}, testInfo) => {
  const book = "sylvia";
  const email = `sylvia-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  // Every shipped chart-of-accounts template seeds at least one BANK
  // account, so reaching the "no account yet" guard for real means
  // deleting this owner's starting Bank/Checking/Savings first (children
  // before their parent, same as any other account deletion).
  await clickNavLink(page, "Accounts");
  for (const name of ["Checking", "Savings", "Bank"]) {
    // Clicking an account now opens its register (real GnuCash desktop
    // behaviour), not its edit page -- the edit page is still one explicit
    // click away via the register's own "Edit account" button.
    await page.getByRole("link", { name, exact: true }).click();
    await page.getByRole("link", { name: "Edit account" }).click();
    await page.getByRole("button", { name: "Delete account" }).click();
    await expect(page.getByText(name, { exact: true })).toHaveCount(0);
  }

  await clickNavLink(page, "Settings");
  await page.getByRole("link", { name: "Linked bank accounts" }).click();
  await expect(
    page.getByRole("heading", { name: "Linked bank accounts" }),
  ).toBeVisible();
  await expect(page.getByText("No bank accounts linked yet.")).toBeVisible();

  // With no BANK-type account left, the "link a bank account" form doesn't
  // even render -- just a guard pointing at adding one first.
  await page.getByRole("link", { name: "Link a bank account" }).click();
  await expect(
    page.getByText("Add a bank account first, so there's somewhere to link it to."),
  ).toBeVisible();
  await expect(page.locator("#setup-token")).toHaveCount(0);

  await page.getByRole("link", { name: "Add account" }).click();
  await expect(page.getByRole("heading", { name: "Add account" })).toBeVisible();
  await page.getByLabel("Name").fill("E2E Linked Checking");
  await page.getByLabel("Type").selectOption("BANK");
  await page.getByRole("button", { name: "Add account" }).click();
  await expect(page.getByText("E2E Linked Checking")).toBeVisible();

  await clickNavLink(page, "Settings");
  await page.getByRole("link", { name: "Linked bank accounts" }).click();
  await page.getByRole("link", { name: "Link a bank account" }).click();
  await expect(page.locator("#setup-token")).toBeVisible();

  // Not valid base64, so `decodeSetupToken` rejects it before any fetch.
  await page.locator("#setup-token").fill("not*a*setup*token");
  await page.getByRole("button", { name: "Claim setup token" }).click();
  await expect(
    page.getByText(
      "That setup token could not be claimed: That setup token could not be read.",
    ),
  ).toBeVisible();

  // Valid base64, but it doesn't decode to an http(s) URL -- still rejected
  // before any fetch.
  const nonHttpToken = Buffer.from("ftp://not-a-claim-url").toString("base64");
  await page.locator("#setup-token").fill(nonHttpToken);
  await page.getByRole("button", { name: "Claim setup token" }).click();
  await expect(
    page.getByText(
      "That setup token could not be claimed: That setup token did not decode to a claim URL.",
    ),
  ).toBeVisible();

  await page.getByRole("link", { name: "Back to linked bank accounts" }).click();
  await expect(
    page.getByRole("heading", { name: "Linked bank accounts" }),
  ).toBeVisible();
});
