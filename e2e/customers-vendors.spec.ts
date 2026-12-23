// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "@playwright/test";

import { clickNavLink, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

test("customers: a client reached from the Invoices page can be edited and then deleted", async ({
  page,
}, testInfo) => {
  const book = "quinn";
  const email = `quinn-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await clickNavLink(page, "Invoices");
  await page.getByRole("link", { name: "Clients" }).click();
  await expect(page.getByRole("heading", { name: "Clients" })).toBeVisible();
  await expect(page.getByText("No clients yet.")).toBeVisible();

  await page.getByRole("link", { name: "Add client" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Northwind Traders");
  await page.getByLabel("Email", { exact: true }).fill("ap@northwind.test");
  await page.getByRole("button", { name: "Add client" }).click();
  await expect(page.getByText("Northwind Traders")).toBeVisible();

  await page.getByRole("link", { name: "Northwind Traders" }).click();
  await expect(page.getByRole("heading", { name: "Edit client" })).toBeVisible();
  await page.getByLabel("Name", { exact: true }).fill("Northwind Traders Ltd");
  await page.getByLabel("Client number").fill("CL-1");
  await page.getByLabel("Phone", { exact: true }).fill("555-0100");
  await page.getByRole("button", { name: "Save client" }).click();
  await expect(page.getByRole("heading", { name: "Clients" })).toBeVisible();
  await expect(page.getByText("Northwind Traders Ltd")).toBeVisible();
  await expect(page.getByText("Northwind Traders", { exact: true })).toHaveCount(0);

  await page.getByRole("link", { name: "Northwind Traders Ltd" }).click();
  await page.getByRole("button", { name: "Delete client" }).click();
  await expect(page.getByRole("heading", { name: "Clients" })).toBeVisible();
  await expect(page.getByText("Northwind Traders")).toHaveCount(0);
  await expect(page.getByText("No clients yet.")).toBeVisible();
});

test("vendors: a vendor reached from the Bills page can be edited and then deleted", async ({
  page,
}, testInfo) => {
  const book = "rex";
  const email = `rex-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);

  await clickNavLink(page, "Bills");
  await page.getByRole("link", { name: "Vendors" }).click();
  await expect(page.getByRole("heading", { name: "Vendors" })).toBeVisible();
  await expect(page.getByText("No vendors yet.")).toBeVisible();

  await page.getByRole("link", { name: "Add vendor" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Acme Office Supply");
  await page.getByLabel("Email", { exact: true }).fill("billing@acme-office.test");
  await page.getByRole("button", { name: "Add vendor" }).click();
  await expect(page.getByText("Acme Office Supply")).toBeVisible();

  await page.getByRole("link", { name: "Acme Office Supply" }).click();
  await expect(page.getByRole("heading", { name: "Edit vendor" })).toBeVisible();
  await page.getByLabel("Name", { exact: true }).fill("Acme Office Supply Co");
  await page.getByLabel("Vendor number").fill("V-1");
  await page.getByLabel("Phone", { exact: true }).fill("555-0200");
  await page.getByRole("button", { name: "Save vendor" }).click();
  await expect(page.getByRole("heading", { name: "Vendors" })).toBeVisible();
  await expect(page.getByText("Acme Office Supply Co")).toBeVisible();
  await expect(page.getByText("Acme Office Supply", { exact: true })).toHaveCount(0);

  await page.getByRole("link", { name: "Acme Office Supply Co" }).click();
  await page.getByRole("button", { name: "Delete vendor" }).click();
  await expect(page.getByRole("heading", { name: "Vendors" })).toBeVisible();
  await expect(page.getByText("Acme Office Supply")).toHaveCount(0);
  await expect(page.getByText("No vendors yet.")).toBeVisible();
});
