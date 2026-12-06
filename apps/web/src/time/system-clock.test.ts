// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { localDateFor } from "./system-clock.ts";

describe("localDateFor", () => {
  // This instant is deliberately picked, rather than read from the wall
  // clock, to stand in for an injected Clock fake: 10:39pm on December 5th
  // in US Eastern time, which is already 3:39am on December 6th in UTC.
  // Any code that defaults a date field to `isoInstant.slice(0, 10)` shows
  // "tomorrow" to this viewer -- the real bug this regression test targets.
  const lateEveningUtcInstant = "2026-12-06T03:39:00.000Z";

  it("returns the UTC calendar date when no timezone is known", () => {
    expect(localDateFor(lateEveningUtcInstant, undefined)).toBe("2026-12-06");
  });

  it("returns the viewer's own calendar date, not UTC's, when behind UTC", () => {
    // US Eastern is still on December 5th even though UTC has already
    // rolled over to December 6th.
    expect(localDateFor(lateEveningUtcInstant, "America/New_York")).toBe("2026-12-05");
  });

  it("returns the viewer's own calendar date, not UTC's, when ahead of UTC", () => {
    // Tokyo is ahead of UTC, so an instant just before UTC midnight can
    // already be "tomorrow" there.
    const justBeforeUtcMidnight = "2026-12-05T20:00:00.000Z";
    expect(localDateFor(justBeforeUtcMidnight, "Asia/Tokyo")).toBe("2026-12-06");
  });

  it("agrees with the UTC slice when the timezone is UTC itself", () => {
    expect(localDateFor(lateEveningUtcInstant, "UTC")).toBe("2026-12-06");
  });

  it("falls back to the UTC calendar date for an unrecognised zone name", () => {
    expect(localDateFor(lateEveningUtcInstant, "Not/AZone")).toBe("2026-12-06");
  });

  it("falls back to the UTC calendar date for an empty timezone", () => {
    expect(localDateFor(lateEveningUtcInstant, "")).toBe("2026-12-06");
  });
});
