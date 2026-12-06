// SPDX-License-Identifier: AGPL-3.0-only
import { gunzipSync } from "node:zlib";

import { expect, test } from "@playwright/test";

import { addAccount, clickNavLink, setUpOwnerAndSignIn } from "./helpers.ts";

test.setTimeout(60_000);

test("export: the Export link on Accounts downloads a real gzipped .gnucash XML file", async ({
  page,
}, testInfo) => {
  const book = "tobias";
  const email = `tobias-${testInfo.project.name}@example.test`;
  await setUpOwnerAndSignIn(page, testInfo, book, email);
  await addAccount(page, testInfo, book, "E2E Export Checking", "BANK");

  await clickNavLink(page, "Accounts");
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export", exact: true }).click();
  const download = await downloadPromise;

  // bookExportFilename() turns spaces into hyphens and always ends in
  // .gnucash, even though the bytes underneath are gzip-compressed --
  // exactly what real GnuCash itself does for a compressed book file.
  expect(download.suggestedFilename()).toMatch(/^[\w-]+\.gnucash$/);

  const path = await download.path();
  expect(path).toBeTruthy();
  if (!path) throw new Error("download produced no local path");
  const gzipped = await import("node:fs").then((fs) => fs.promises.readFile(path));

  // Real gzip magic bytes, not a stub/placeholder payload.
  expect(gzipped.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));

  const xml = gunzipSync(gzipped).toString("utf8");
  expect(xml).toContain("<?xml");
  expect(xml).toContain("gnc-v2");
  expect(xml).toContain("E2E Export Checking");
});
