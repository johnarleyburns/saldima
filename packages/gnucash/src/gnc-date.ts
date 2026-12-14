// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Real desktop GnuCash (and this codebase's own `<ts:date>` readers, same
 * as anything parsing an ISO timestamp) interpret a stored `date-posted`/
 * `date-entered` UTC instant by converting it to the local system timezone
 * to recover a plain calendar date for the register, reports and
 * reconciliation. A date-only value written as literal midnight UTC
 * (`00:00:00 +0000`) therefore rolls back to the *previous* calendar day
 * as soon as it's opened anywhere west of UTC -- confirmed directly: real
 * GnuCash 5.5 desktop, opening a file exported with that literal-midnight
 * pattern, showed a transaction entered as 2026-01-05 as `01/04/2026` on a
 * UTC-5 machine (both the register and every date-filtered report).
 *
 * Real GnuCash's own file writer avoids this by never writing literal
 * midnight for a date-only value: every `date-posted`/`date-entered` it
 * writes is anchored at 10:59:00 UTC instead (confirmed directly against
 * `fixtures/books/oracle-mini.gnucash`, itself built by real GnuCash
 * 5.14's own file writer: its one transaction's `date-posted` is
 * `2025-01-15 10:59:00 +0000`, never midnight). 10:59:00 UTC keeps the
 * calendar date stable for every real-world UTC offset from -10:00 to
 * +13:00 -- the Americas, Europe, Africa, Asia and Australia/NZ -- which
 * is why GnuCash itself picked it long ago. Match that exact real
 * convention here rather than inventing a new one.
 */
const GNC_SAFE_TIME_OF_DAY = "10:59:00";

/**
 * Turns a plain `YYYY-MM-DD` calendar date into the `<ts:date>` timestamp
 * text GnuCash XML expects for a `date-posted`/`date-entered` (or any
 * other date-only) field, anchored so the calendar date survives being
 * opened in any realistic local timezone. See the module doc above --
 * every call site that turns a user-chosen plain date into a GnuCash
 * timestamp must go through this, never inline `${date} 00:00:00 +0000`.
 */
export function gncTimestamp(date: string): string {
  return `${date} ${GNC_SAFE_TIME_OF_DAY} +0000`;
}
