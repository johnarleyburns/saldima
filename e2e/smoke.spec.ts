// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "@playwright/test";

test("alice and bob are isolated tenants", async ({ page }) => {
  // The "Book {name}" paragraph shows the *book's own* name, which a
  // brand-new, never-set-up tenant defaults to the same placeholder
  // ("My book") for every tenant -- so it isn't a tenant-isolation signal by
  // itself. The "Show book ID" detail underneath it always holds the
  // Book Durable Object's own (opaque) instance id, which really is
  // per-tenant, so that's what actually proves alice and bob are separate
  // tenants.
  await page.goto("http://alice.localhost:8789/");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  const aliceBook = (await page.locator("main p").first().textContent()) ?? "";
  expect(aliceBook).toMatch(/^Book /);
  const aliceTenantId = (await page.locator("main code").first().textContent()) ?? "";
  expect(aliceTenantId).toMatch(/^[0-9a-f]+$/);

  await page.goto("http://bob.localhost:8789/");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  const bobBook = (await page.locator("main p").first().textContent()) ?? "";
  expect(bobBook).toMatch(/^Book /);
  const bobTenantId = (await page.locator("main code").first().textContent()) ?? "";
  expect(bobTenantId).toMatch(/^[0-9a-f]+$/);
  expect(bobTenantId).not.toBe(aliceTenantId);
});

test("health reports the resolved tenant", async ({ request }) => {
  const response = await request.get("http://alice.localhost:8789/health");
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({
    ok: true,
    tenant: "tenant-alice",
  });
});
