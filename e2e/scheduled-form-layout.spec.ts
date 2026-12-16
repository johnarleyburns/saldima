// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Desktop layout audit (docs/ops/desktop-layout-audit-2026-12-16.md, item
 * 1): New scheduled transaction stacked its ~14 settings fields and six
 * Account/Amount split rows in one 30rem `.form-card` column on every
 * viewport (about 1,900px tall at 1280x720, the right half of the page
 * empty). On desktop its fields are now grouped into rows of related
 * settings -- Name | Description, First due date | Recurs, Every N | Weekend,
 * Ends | Number of times | End date, Create days | Remind days -- with the
 * splits as one Account | Amount row each, like New transaction (#229). On
 * mobile every field still stacks full width.
 */
import { expect, test } from "@playwright/test";

import { bookUrl, setUpOwnerAndSignIn, visualRowsOf } from "./helpers.ts";

test.setTimeout(60_000);

const DESKTOP = { width: 1280, height: 720 };
const MOBILE = { width: 393, height: 852 };

/** Each group of related settings that should share one desktop row. */
const DESKTOP_ROWS = [
  ["#name", "#description"],
  ["#start", "#period_type"],
  ["#multiplier", "#weekend_adjust"],
  ["#end_type", "#end_occurrences", "#end_date"],
  ["#advance_create_days", "#advance_remind_days"],
] as const;

test("desktop: New scheduled transaction groups related settings into rows and each split into one Account | Amount row", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESKTOP);
  const book = `sxform${Date.now()}`;
  await setUpOwnerAndSignIn(
    page,
    testInfo,
    book,
    `sxform-${testInfo.project.name}@example.test`,
  );
  await page.goto(bookUrl(book, testInfo, "/app/scheduled/new"));

  for (const ids of DESKTOP_ROWS) {
    expect(await visualRowsOf(page.locator(ids.join(", "))), ids.join(" | ")).toBe(1);
  }
  // The groups are separate rows, in reading order, not all crammed onto one.
  expect(
    await visualRowsOf(page.locator(DESKTOP_ROWS.map((ids) => ids[0]).join(", "))),
  ).toBe(DESKTOP_ROWS.length);

  const splits = await page.locator('select[id^="split-account-"]').count();
  expect(splits).toBeGreaterThanOrEqual(2);
  expect(
    await visualRowsOf(page.locator('[id^="split-account-"], [id^="split-amount-"]')),
  ).toBe(splits);

  // The form uses real desktop width instead of a 30rem (480px) column.
  const description = await page.locator("#description").boundingBox();
  const name = await page.locator("#name").boundingBox();
  const lastAmount = await page.locator('[id^="split-amount-"]').last().boundingBox();
  expect(name).not.toBeNull();
  expect(lastAmount).not.toBeNull();
  if (!name || !lastAmount || !description) return;
  expect(description.x + description.width - name.x).toBeGreaterThan(700);
  // A date field still isn't stretched edge to edge.
  const start = await page.locator("#start").boundingBox();
  expect(start?.width ?? 0).toBeLessThan(450);

  // Every split field keeps its own accessible label.
  await expect(page.getByLabel("Account (optional)").first()).toBeVisible();
});

test("mobile: New scheduled transaction still stacks every field full width", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(MOBILE);
  const book = `sxformm${Date.now()}`;
  await setUpOwnerAndSignIn(
    page,
    testInfo,
    book,
    `sxformm-${testInfo.project.name}@example.test`,
  );
  await page.goto(bookUrl(book, testInfo, "/app/scheduled/new"));

  const fields = page.locator(
    [...DESKTOP_ROWS.flat(), '[id^="split-account-"]', '[id^="split-amount-"]'].join(
      ", ",
    ),
  );
  expect(await visualRowsOf(fields)).toBe(await fields.count());
  const main = await page.locator("main").boundingBox();
  const description = await page.locator("#description").boundingBox();
  expect(description?.width ?? 0).toBeGreaterThan((main?.width ?? 0) * 0.85);
});
