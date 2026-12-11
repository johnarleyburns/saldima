// SPDX-License-Identifier: AGPL-3.0-only
//
// Self-service "I forgot my password" recovery for a visitor who is NOT
// signed in -- the account-recovery counterpart to totp-reset.ts, which
// instead resets 2FA for someone already holding a password-verified
// session. Mirrors that file's real security properties (single-use,
// time-limited, hashed-at-rest token; rate limiting) plus one property
// totp-reset.ts doesn't need: no account enumeration. Nothing here reveals
// whether `email` matches a real account -- `requestPasswordReset` always
// returns "sent" once past rate limiting, and the rate limit itself is
// keyed by the submitted email (not a user id), so even the *rate-limit*
// outcome can't be used to infer whether an account exists (same idiom as
// `email-lookup.ts`/`app.ts`'s `/signin/email`).
//
// On a successful reset, every existing session for the account is
// invalidated -- not just "all but one" the way a password change from an
// already-authenticated session leaves the session making the change
// alone (see `book.ts`'s `changePassword`): there is no "current" session
// to spare here. Resetting a forgotten password is presumptively an
// account-recovery act, so anyone who had a live session under the old
// password (including an attacker who had it) is signed out.
//
// Kept framework-free like totp-reset.ts, for the same reason: the
// decision logic is unit-testable with fakes; book.ts wires a SQL-backed
// store and the real SMTP email port.

import {
  hashPassword,
  MIN_PASSWORD_LENGTH,
  newSessionToken,
  sha256Hex,
} from "./auth.ts";
import { isoAfter } from "./time/system-clock.ts";

/** How long a reset token stays usable after it's issued. */
export const PASSWORD_RESET_TOKEN_TTL_SECONDS = 20 * 60;
/** At most this many reset requests may be sent per rolling window, per email. */
export const PASSWORD_RESET_MAX_REQUESTS_PER_WINDOW = 3;
/** The rolling window reset-request attempts are counted over. */
export const PASSWORD_RESET_WINDOW_SECONDS = 60 * 60;

export interface PasswordResetEmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

/** Same shape as `packages/testkit`'s `EmailPort` -- its `FakeEmail` satisfies this directly. */
export interface PasswordResetEmailPort {
  send(message: PasswordResetEmailMessage): Promise<void>;
}

export interface PasswordResetUser {
  readonly id: string;
  readonly email: string;
}

export interface PasswordResetAttempt {
  readonly windowStartedAt: string;
  readonly count: number;
}

export interface PasswordResetToken {
  readonly tokenHash: string;
  readonly userId: string;
  readonly expiresAt: string;
  readonly usedAt: string | null;
}

export interface PasswordResetStore {
  getUserByEmail(email: string): Promise<PasswordResetUser | null>;
  /** Keyed by the normalized email itself, not a user id -- see the file doc comment on why. */
  getAttempt(emailKey: string): Promise<PasswordResetAttempt | null>;
  setAttempt(emailKey: string, attempt: PasswordResetAttempt): Promise<void>;
  createToken(token: PasswordResetToken): Promise<void>;
  getToken(tokenHash: string): Promise<PasswordResetToken | null>;
  markTokenUsed(tokenHash: string, usedAt: string): Promise<void>;
  setPasswordHash(userId: string, passwordHash: string): Promise<void>;
  invalidateAllSessions(userId: string): Promise<void>;
}

export interface PasswordResetDeps {
  readonly store: PasswordResetStore;
  /** Undefined when the deployment has no SMTP configured; the request is
   * still rate-limited and recorded, it just can't deliver a link. */
  readonly email?: PasswordResetEmailPort | undefined;
  readonly now: () => string;
}

/** True once `attempt`'s rolling window has elapsed as of `nowIso`. */
export function passwordResetAttemptWindowExpired(
  attempt: PasswordResetAttempt,
  nowIso: string,
): boolean {
  return isoAfter(attempt.windowStartedAt, PASSWORD_RESET_WINDOW_SECONDS) <= nowIso;
}

export type RequestPasswordResetOutcome = "sent" | "rate-limited";

export async function requestPasswordReset(
  deps: PasswordResetDeps,
  rawEmail: string,
  confirmUrl: (rawToken: string) => string,
): Promise<RequestPasswordResetOutcome> {
  const email = rawEmail.trim().toLowerCase();
  const nowIso = deps.now();

  // Rate-limited by the submitted email string itself, before any lookup,
  // so the limiter's own behavior is identical for a real account and a
  // made-up one -- never a side channel for account enumeration.
  const existing = await deps.store.getAttempt(email);
  const withinWindow =
    existing !== null && !passwordResetAttemptWindowExpired(existing, nowIso);
  const countSoFar = withinWindow ? existing.count : 0;
  if (countSoFar >= PASSWORD_RESET_MAX_REQUESTS_PER_WINDOW) return "rate-limited";
  await deps.store.setAttempt(email, {
    windowStartedAt: withinWindow ? existing.windowStartedAt : nowIso,
    count: countSoFar + 1,
  });

  const user = await deps.store.getUserByEmail(email);
  if (user) {
    const rawToken = await newSessionToken();
    const tokenHash = await sha256Hex(rawToken);
    await deps.store.createToken({
      tokenHash,
      userId: user.id,
      expiresAt: isoAfter(nowIso, PASSWORD_RESET_TOKEN_TTL_SECONDS),
      usedAt: null,
    });
    if (deps.email) {
      try {
        await deps.email.send({
          to: user.email,
          subject: "Reset your Saldima password",
          text: [
            "Someone -- hopefully you -- asked to reset the password on your Saldima book.",
            "",
            "If this was you, continue here. This link expires in 20 minutes and works only once:",
            confirmUrl(rawToken),
            "",
            "If this wasn't you, you can ignore this message -- your password has not been changed.",
          ].join("\n"),
        });
      } catch (error) {
        console.error("password_reset_email_failed", error);
      }
    }
  }
  // Identical outcome whether or not `email` matched a real account --
  // never branch the response on `user` existing.
  return "sent";
}

export type ConfirmPasswordResetOutcome =
  | "reset"
  | "invalid-token"
  | "password-too-short"
  | "password-mismatch";

export async function confirmPasswordReset(
  deps: PasswordResetDeps,
  rawToken: string,
  newPassword: string,
  confirmPassword: string,
): Promise<ConfirmPasswordResetOutcome> {
  const tokenHash = await sha256Hex(rawToken);
  const token = await deps.store.getToken(tokenHash);
  const nowIso = deps.now();
  if (!token || token.usedAt !== null || token.expiresAt <= nowIso) {
    return "invalid-token";
  }
  if (newPassword.length < MIN_PASSWORD_LENGTH) return "password-too-short";
  if (newPassword !== confirmPassword) return "password-mismatch";

  await deps.store.markTokenUsed(tokenHash, nowIso);
  await deps.store.setPasswordHash(token.userId, await hashPassword(newPassword));
  await deps.store.invalidateAllSessions(token.userId);
  return "reset";
}
