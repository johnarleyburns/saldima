// SPDX-License-Identifier: AGPL-3.0-only
//
// KV-based rate limiting for the two pre-login routes in app.ts that have
// no Durable Object behind them to hold a real SQLite rolling-window
// counter the way book.ts's totp-reset/login-throttle/DCR limiters do
// (totp-reset.ts, requestTotpReset): /signin/email (inbox flooding -- an
// attacker repeatedly sending "your book address" email to a victim) and
// /api/signup/checkout (Stripe Checkout session flooding). Kept
// framework-free, the same shape as totp-reset.ts, so the window/count
// decision is unit-testable with packages/testkit's InMemoryKeyValueStore;
// only app.ts talks to a real KV binding.
//
// Eventual-consistency caveat: Cloudflare KV is eventually consistent --
// a write made in one Cloudflare colo can take up to ~60 seconds to
// become visible to a read in another. Two requests from the same caller
// landing in different colos within that window could each read a stale
// "0 requests so far" count and both be let through, undercounting by a
// request or two. That is an accepted gap for an abuse-resistance
// limiter -- its job is to make flooding meaningfully more expensive, not
// to produce an exact count -- and this must never be relied on for a
// hard guarantee (e.g. "this can never be exceeded").

export interface RateLimitKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

interface RateLimitWindow {
  readonly windowStartedSeconds: number;
  readonly count: number;
}

/**
 * Attempts to consume one request against a rolling-window counter
 * stored at `key`. Returns `true` if this request is allowed (and the
 * counter was incremented), `false` if the window's cap is already
 * reached (nothing is written). `windowSeconds` doubles as the KV
 * entry's `expirationTtl` (plus a little slack), so an idle key expires
 * on its own rather than needing a separate cleanup job.
 */
export async function tryConsumeRateLimit(
  kv: RateLimitKv,
  key: string,
  maxRequestsPerWindow: number,
  windowSeconds: number,
  nowMs: number,
): Promise<boolean> {
  const nowSeconds = Math.floor(nowMs / 1000);
  const raw = await kv.get(key);
  let windowStartedSeconds = nowSeconds;
  let count = 0;
  if (raw) {
    const parsed = JSON.parse(raw) as RateLimitWindow;
    if (nowSeconds - parsed.windowStartedSeconds < windowSeconds) {
      windowStartedSeconds = parsed.windowStartedSeconds;
      count = parsed.count;
    }
  }
  if (count >= maxRequestsPerWindow) return false;
  await kv.put(
    key,
    JSON.stringify({
      windowStartedSeconds,
      count: count + 1,
    } satisfies RateLimitWindow),
    { expirationTtl: windowSeconds + 60 },
  );
  return true;
}
