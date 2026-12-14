// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { gncTimestamp } from "./gnc-date.ts";

/**
 * Real desktop GnuCash (and this codebase's own `ts:date` readers) store a
 * single UTC instant and recover the calendar date by converting it to the
 * local system timezone -- the same thing `new Date(...).getFullYear()` /
 * `getMonth()` / `getDate()` do in Node. A date-only value written as
 * literal midnight UTC therefore rolls back to the *previous* calendar day
 * in every timezone west of UTC (confirmed directly: real GnuCash 5.5
 * desktop, loading a file exported with the old `00:00:00 +0000` pattern,
 * showed 2026-01-05 as 01/04/2026 on a UTC-5 machine). `gncTimestamp` must
 * anchor at a time of day that survives this conversion for every
 * realistic local offset, the same way real GnuCash's own file writer does
 * (confirmed against the committed `fixtures/books/oracle-mini.gnucash`,
 * itself written by real GnuCash 5.14, whose own `date-posted` is
 * `2025-01-15 10:59:00 +0000` -- never midnight).
 */

/** Simulates what a real GnuCash-like reader recovers as the calendar date
 * for a `<ts:date>` string, in a given UTC offset (hours, can be negative). */
function localCalendarDate(tsDate: string, utcOffsetHours: number): string {
  const epochMs = Date.parse(tsDate.replace(" ", "T").replace(" +0000", "Z"));
  const shifted = new Date(epochMs + utcOffsetHours * 60 * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

describe("gncTimestamp", () => {
  it("matches real GnuCash's own safe anchor time, not literal midnight", () => {
    expect(gncTimestamp("2026-01-05")).toBe("2026-01-05 10:59:00 +0000");
  });

  it.each([-10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 5, 8, 9, 10, 12, 13])(
    "keeps the calendar date stable at UTC offset %i (covers the Americas through Australia/NZ)",
    (offsetHours) => {
      const date = "2026-01-05";
      expect(localCalendarDate(gncTimestamp(date), offsetHours)).toBe(date);
    },
  );

  it("documents why literal midnight UTC is unsafe: it fails for every negative offset", () => {
    const date = "2026-01-05";
    const midnightUtc = `${date} 00:00:00 +0000`;
    // This is the exact real bug this helper replaces: a US timezone
    // (UTC-5, America/New_York) reading a midnight-UTC transaction date
    // sees the previous day.
    expect(localCalendarDate(midnightUtc, -5)).toBe("2026-01-04");
    expect(localCalendarDate(midnightUtc, -5)).not.toBe(date);
  });
});
