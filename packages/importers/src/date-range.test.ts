// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";

import { splitIntoCalendarMonths } from "./date-range.ts";

describe("splitIntoCalendarMonths", () => {
  it("a range inside a single calendar month produces exactly one segment spanning the requested dates", () => {
    const segments = splitIntoCalendarMonths("2025-03-05", "2025-03-19");
    expect(segments).toEqual([
      { startDate: "2025-03-05", endDate: "2025-03-19", label: "March 2025" },
    ]);
  });

  it("a range spanning N whole calendar months produces exactly N segments, one per month", () => {
    // Jan 2025 .. Dec 2025: 12 whole months.
    const segments = splitIntoCalendarMonths("2025-01-01", "2025-12-31");
    expect(segments).toHaveLength(12);
    expect(segments[0]).toEqual({
      startDate: "2025-01-01",
      endDate: "2025-01-31",
      label: "January 2025",
    });
    expect(segments[11]).toEqual({
      startDate: "2025-12-01",
      endDate: "2025-12-31",
      label: "December 2025",
    });
    // Every segment in between is a full, correctly-bounded calendar month.
    expect(segments[1]).toEqual({
      startDate: "2025-02-01",
      endDate: "2025-02-28",
      label: "February 2025",
    });
    expect(segments[6]).toEqual({
      startDate: "2025-07-01",
      endDate: "2025-07-31",
      label: "July 2025",
    });
  });

  it("clips the first segment to the requested start when it starts mid-month (a partial first month)", () => {
    const segments = splitIntoCalendarMonths("2025-03-15", "2025-05-10");
    expect(segments).toEqual([
      { startDate: "2025-03-15", endDate: "2025-03-31", label: "March 2025" },
      { startDate: "2025-04-01", endDate: "2025-04-30", label: "April 2025" },
      { startDate: "2025-05-01", endDate: "2025-05-10", label: "May 2025" },
    ]);
  });

  it("handles a leap-February correctly within a multi-month range", () => {
    const segments = splitIntoCalendarMonths("2024-01-15", "2024-03-15");
    expect(segments).toEqual([
      { startDate: "2024-01-15", endDate: "2024-01-31", label: "January 2024" },
      { startDate: "2024-02-01", endDate: "2024-02-29", label: "February 2024" },
      { startDate: "2024-03-01", endDate: "2024-03-15", label: "March 2024" },
    ]);
  });

  it("a non-leap February ends on the 28th", () => {
    const segments = splitIntoCalendarMonths("2025-02-01", "2025-02-28");
    expect(segments).toEqual([
      { startDate: "2025-02-01", endDate: "2025-02-28", label: "February 2025" },
    ]);
  });

  it("spans a year boundary correctly", () => {
    const segments = splitIntoCalendarMonths("2024-11-20", "2025-02-05");
    expect(segments).toEqual([
      { startDate: "2024-11-20", endDate: "2024-11-30", label: "November 2024" },
      { startDate: "2024-12-01", endDate: "2024-12-31", label: "December 2024" },
      { startDate: "2025-01-01", endDate: "2025-01-31", label: "January 2025" },
      { startDate: "2025-02-01", endDate: "2025-02-05", label: "February 2025" },
    ]);
  });

  it("a single-day range produces exactly one segment covering just that day", () => {
    const segments = splitIntoCalendarMonths("2025-06-15", "2025-06-15");
    expect(segments).toEqual([
      { startDate: "2025-06-15", endDate: "2025-06-15", label: "June 2025" },
    ]);
  });

  it("throws when the range is inverted (from after to)", () => {
    expect(() => splitIntoCalendarMonths("2025-06-15", "2025-06-01")).toThrow(
      RangeError,
    );
  });

  it("throws on a malformed date string", () => {
    expect(() => splitIntoCalendarMonths("not-a-date", "2025-06-01")).toThrow(
      RangeError,
    );
    expect(() => splitIntoCalendarMonths("2025-06-01", "2025-13-40")).toThrow(
      RangeError,
    );
  });
});
