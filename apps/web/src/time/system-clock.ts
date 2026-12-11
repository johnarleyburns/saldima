// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The one place in apps/web allowed to read the wall clock. Product code calls
 * `nowIso()`; tests pass explicit times to pure functions.
 */
export function now(): Date {
  return new Date(Date.now());
}

export function nowIso(): string {
  return now().toISOString();
}

export function epochMs(): number {
  return now().getTime();
}

export function isoAfterSeconds(seconds: number): string {
  return new Date(epochMs() + seconds * 1000).toISOString();
}

/**
 * Pure ISO-8601 arithmetic from a caller-supplied timestamp, not the wall
 * clock -- unlike `isoAfterSeconds`, this never reads `now()`, so callers
 * that thread an explicit `nowIso` through (e.g. for deterministic tests)
 * can compute expirations without sleeping or mocking `Date`.
 */
export function isoAfter(fromIso: string, seconds: number): string {
  return new Date(new Date(fromIso).getTime() + seconds * 1000).toISOString();
}

/**
 * The epoch milliseconds a caller-supplied ISO-8601 instant represents --
 * pure arithmetic on the given string, never `now()`, so callers comparing
 * a stored timestamp against `epochMs()` don't have to reach for `new
 * Date(...)` themselves (the AST gate only allows that construct in this
 * file).
 */
export function epochMsOf(iso: string): number {
  return new Date(iso).getTime();
}

/**
 * The inverse of `epochMsOf`: the ISO-8601 instant a caller-supplied epoch
 * milliseconds value represents. Pure -- never reads `now()` -- so a
 * caller that needs to pick the earlier/later of two already-known
 * ISO-8601 instants can do it with real numeric `Math.min`/`Math.max` (via
 * `epochMsOf`) instead of relying on ISO-8601 strings happening to sort
 * lexically the same way they sort chronologically.
 */
export function isoFromEpochMs(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * The calendar date (`YYYY-MM-DD`) that `isoInstant` falls on in `timezone`,
 * an IANA zone name such as Cloudflare's `request.cf.timezone`
 * ("America/Chicago"). Pure -- never reads `now()` -- so tests can assert
 * the exact date for an injected instant instead of the wall clock.
 *
 * Workers (like the rest of this codebase) have no "local" timezone of
 * their own: `nowIso()` is always UTC. Slicing that UTC instant's own date
 * (`nowIso().slice(0, 10)`) silently shows the *wrong* calendar day to any
 * viewer whose local day differs from UTC's -- for example, a US-evening
 * viewer sees UTC's date roll over to tomorrow hours before their own local
 * midnight. Pass the viewer's own timezone (when known) to show their
 * actual calendar date instead of UTC's.
 *
 * Falls back to the UTC calendar date when `timezone` is missing or not a
 * zone name `Intl` recognises.
 */
export function localDateFor(isoInstant: string, timezone: string | undefined): string {
  if (!timezone) return isoInstant.slice(0, 10);
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(isoInstant));
  } catch {
    return isoInstant.slice(0, 10);
  }
}
