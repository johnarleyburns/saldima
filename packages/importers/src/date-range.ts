// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Splits an owner-chosen `[fromDate, toDate]` range (inclusive, `YYYY-MM-DD`)
 * into calendar-month-sized segments for the dedicated "Backfill" page (see
 * `apps/web/src/book.ts`'s backfill job routes). This replaces PR #167's
 * "guess a safe chunk width and narrow on the fly when a bridge's own cap
 * turns out tighter" heuristic for this feature entirely: a real owner,
 * trying that feature on a real live account, got back a bare ">45 day date
 * range" warning and 52 records with no further explanation -- the
 * auto-narrowing loop apparently never actually kept going past that
 * tighter-than-expected real-world cap. A calendar month (28-31 days) sits
 * safely under every real per-request cap seen so far (90 days, then 45)
 * without needing to guess or detect a bridge's exact cap at all, which is
 * almost certainly why the narrow-and-continue heuristic proved unreliable.
 *
 * Pure civil-calendar arithmetic on `YYYY-MM-DD` strings, never `Date`
 * objects (the AST gate only allows `new Date`/`Date.now()` in
 * `apps/web/src/time/system-clock.ts`) -- same convention
 * `packages/gnucash/src/recurrence.ts` already uses. Deliberately
 * independent of that module (no shared `daysInMonth`/`isLeapYear`): this
 * package never imports `@saldima/gnucash` for date math today, and the
 * calculation here is small and self-contained enough that reaching across
 * packages for it would cost more coupling than it saves duplication.
 */

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export interface MonthSegment {
  /** `YYYY-MM-DD`, inclusive. */
  readonly startDate: string;
  /** `YYYY-MM-DD`, inclusive. */
  readonly endDate: string;
  /** The calendar month this segment belongs to, e.g. "March 2025" -- even
   * when the segment itself is only a partial month (a clipped first or
   * last segment), since it still falls entirely within that one month. */
  readonly label: string;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  const days = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month === 2 && isLeapYear(year)) return 29;
  return days[month - 1] ?? 30;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Validates `YYYY-MM-DD` and that the date is a real calendar date. */
function assertValidIsoDate(date: string): { year: number; month: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new RangeError(`invalid date: ${date}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new RangeError(`invalid date: ${date}`);
  }
  return { year, month };
}

/**
 * Splits `[fromDate, toDate]` (inclusive, both `YYYY-MM-DD`) into one
 * segment per calendar month it touches, each clipped to the requested
 * range so a partial first or last month is bounded correctly rather than
 * spilling outside what was actually asked for. Throws a `RangeError` for
 * a malformed date or an inverted range (`fromDate` after `toDate`).
 *
 * Relies on `YYYY-MM-DD`'s fixed-width, zero-padded fields sorting
 * identically under plain string comparison and civil-date ordering, so
 * every boundary below is computed and compared as a string -- no epoch
 * arithmetic needed for this.
 */
export function splitIntoCalendarMonths(
  fromDate: string,
  toDate: string,
): MonthSegment[] {
  assertValidIsoDate(fromDate);
  assertValidIsoDate(toDate);
  if (fromDate > toDate) {
    throw new RangeError(`inverted date range: ${fromDate} is after ${toDate}`);
  }

  const segments: MonthSegment[] = [];
  let { year, month } = assertValidIsoDate(fromDate);
  while (true) {
    const monthStart = `${year}-${pad2(month)}-01`;
    const monthEnd = `${year}-${pad2(month)}-${pad2(daysInMonth(year, month))}`;
    const segmentStart = monthStart < fromDate ? fromDate : monthStart;
    const segmentEnd = monthEnd > toDate ? toDate : monthEnd;
    segments.push({
      startDate: segmentStart,
      endDate: segmentEnd,
      label: `${MONTH_NAMES[month - 1]} ${year}`,
    });
    if (monthEnd >= toDate) break;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return segments;
}
