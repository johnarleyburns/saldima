// SPDX-License-Identifier: AGPL-3.0-only
//
// Self-service "lost access to your authenticator" recovery. Before this,
// a user with a TOTP credential and no matching code had no way back in --
// not a math bug (see `verifyTotp` in auth.ts), just a missing feature.
//
// The reset requires both something you know (the account's current
// password, re-checked here even though the request is already behind a
// password-verified session) and something you can access (a single-use
// token emailed to the account's registered address). Neither alone is
// enough to clear the credential, which keeps this from being a trivial
// 2FA bypass.
//
// Kept framework-free (no Hono, no Durable Object storage) so the decision
// logic -- rate limiting, token expiry/single-use, password re-check -- is
// unit-testable with fakes. `book.ts` wires a SQL-backed `TotpResetStore`
// and an SMTP-backed email port; see data-access/totp-resets.ts.

import { newSessionToken, sha256Hex, verifyPassword } from "./auth.ts";
import { isoAfter } from "./time/system-clock.ts";

/** How long a reset token stays usable after it's issued. */
export const RESET_TOKEN_TTL_SECONDS = 20 * 60;
/** At most this many reset requests may be sent per rolling window. */
export const RESET_MAX_REQUESTS_PER_WINDOW = 3;
/** The rolling window reset-request attempts are counted over. */
export const RESET_WINDOW_SECONDS = 60 * 60;

export interface TotpResetEmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

/** Same shape as `packages/testkit`'s `EmailPort` -- its `FakeEmail` satisfies this directly. */
export interface TotpResetEmailPort {
  send(message: TotpResetEmailMessage): Promise<void>;
}

export interface TotpResetUser {
  readonly id: string;
  readonly email: string;
  readonly passwordHash: string;
}

export interface TotpResetAttempt {
  readonly windowStartedAt: string;
  readonly count: number;
}

export interface TotpResetToken {
  readonly tokenHash: string;
  readonly userId: string;
  readonly expiresAt: string;
  readonly usedAt: string | null;
}

export interface TotpResetStore {
  getUser(userId: string): Promise<TotpResetUser | null>;
  getAttempt(userId: string): Promise<TotpResetAttempt | null>;
  setAttempt(userId: string, attempt: TotpResetAttempt): Promise<void>;
  createToken(token: TotpResetToken): Promise<void>;
  getToken(tokenHash: string): Promise<TotpResetToken | null>;
  markTokenUsed(tokenHash: string, usedAt: string): Promise<void>;
  clearTotpCredential(userId: string): Promise<void>;
}

export interface TotpResetDeps {
  readonly store: TotpResetStore;
  /** Undefined when the deployment has no SMTP configured; the request is
   * still rate-limited and recorded, it just can't deliver a link. */
  readonly email?: TotpResetEmailPort | undefined;
  readonly now: () => string;
}

/** True once `attempt`'s rolling window has elapsed as of `nowIso`. */
export function attemptWindowExpired(
  attempt: TotpResetAttempt,
  nowIso: string,
): boolean {
  return isoAfter(attempt.windowStartedAt, RESET_WINDOW_SECONDS) <= nowIso;
}

export type RequestResetOutcome = "sent" | "rate-limited" | "wrong-password";

export async function requestTotpReset(
  deps: TotpResetDeps,
  userId: string,
  password: string,
  confirmUrl: (rawToken: string) => string,
): Promise<RequestResetOutcome> {
  const user = await deps.store.getUser(userId);
  if (!user) return "wrong-password";

  const nowIso = deps.now();
  const existing = await deps.store.getAttempt(userId);
  const withinWindow = existing !== null && !attemptWindowExpired(existing, nowIso);
  const countSoFar = withinWindow ? existing.count : 0;
  if (countSoFar >= RESET_MAX_REQUESTS_PER_WINDOW) return "rate-limited";
  await deps.store.setAttempt(userId, {
    windowStartedAt: withinWindow ? existing.windowStartedAt : nowIso,
    count: countSoFar + 1,
  });

  if (!(await verifyPassword(password, user.passwordHash))) return "wrong-password";

  const rawToken = await newSessionToken();
  const tokenHash = await sha256Hex(rawToken);
  await deps.store.createToken({
    tokenHash,
    userId: user.id,
    expiresAt: isoAfter(nowIso, RESET_TOKEN_TTL_SECONDS),
    usedAt: null,
  });

  if (deps.email) {
    try {
      await deps.email.send({
        to: user.email,
        subject: "Reset your Saldima two-factor authenticator",
        text: [
          "Someone -- hopefully you -- asked to reset two-factor authentication on your Saldima book.",
          "",
          "If this was you, continue here. This link expires in 20 minutes and works only once:",
          confirmUrl(rawToken),
          "",
          "If this wasn't you, you can ignore this message -- your authenticator has not been changed.",
        ].join("\n"),
      });
    } catch (error) {
      console.error("totp_reset_email_failed", error);
    }
  }
  return "sent";
}

export type ConfirmResetOutcome = "cleared" | "invalid-token" | "wrong-password";

export async function confirmTotpReset(
  deps: TotpResetDeps,
  rawToken: string,
  password: string,
): Promise<ConfirmResetOutcome> {
  const tokenHash = await sha256Hex(rawToken);
  const token = await deps.store.getToken(tokenHash);
  const nowIso = deps.now();
  if (!token || token.usedAt !== null || token.expiresAt <= nowIso)
    return "invalid-token";

  const user = await deps.store.getUser(token.userId);
  if (!user) return "invalid-token";
  if (!(await verifyPassword(password, user.passwordHash))) return "wrong-password";

  await deps.store.markTokenUsed(tokenHash, nowIso);
  await deps.store.clearTotpCredential(user.id);
  return "cleared";
}
