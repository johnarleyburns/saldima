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
