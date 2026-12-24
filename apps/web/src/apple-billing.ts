// SPDX-License-Identifier: AGPL-3.0-only

/**
 * App Store subscriptions, the second of two independent ways to pay. Stripe's
 * rules stay in `billing.ts`; this module says what an App Store status means
 * and how the two combine. See `docs/companion/SPEC.md` section 8.
 */

import { type BillingState, subscriptionGrantsAccess } from "./billing.ts";

export const APPLE_STATUSES = [
  "pending",
  "active",
  "grace",
  "retry",
  "expired",
  "revoked",
] as const;

export type AppleStatus = (typeof APPLE_STATUSES)[number];

/** The tenant's single App Store record, as stored in `gcw_billing_apple`. */
export interface AppleBillingState {
  /** Null while `pending`: signed up, nothing bought yet. */
  readonly originalTransactionId: string | null;
  readonly productId: string | null;
  readonly status: AppleStatus;
  readonly expiresAt: string | null;
  readonly willRenew: boolean;
  readonly environment: "Production" | "Sandbox" | null;
  /** Ties a purchase to this book; made at sign-up. */
  readonly appAccountToken: string;
}

/** Apple's status number, from Get All Subscription Statuses. Unknown is null. */
export function appleStatus(code: unknown): AppleStatus | null {
  switch (code) {
    case 1:
      return "active";
    case 2:
      return "expired";
    case 3:
      return "retry";
    case 4:
      return "grace";
    case 5:
      return "revoked";
    default:
      return null;
  }
}

export function appleGrantsAccess(status: AppleStatus): boolean {
  return status === "active" || status === "grace";
}

/** How long an unconfirmed renewal is trusted if Apple cannot be reached. */
const UNCONFIRMED_DAYS = 3;

/** The status to act on: a paid period long over is not `active`, whatever is stored. */
export function appleStatusNow(
  state: Pick<AppleBillingState, "status" | "expiresAt">,
  nowIso: string,
): AppleStatus {
  if (!appleGrantsAccess(state.status) || !state.expiresAt) return state.status;
  const trustedUntil =
    Date.parse(state.expiresAt) + UNCONFIRMED_DAYS * 24 * 60 * 60 * 1000;
  return Date.parse(nowIso) > trustedUntil ? "expired" : state.status;
}

/**
 * Whether the book may be used. Either source is enough. A book with neither
 * record was never sold (self-hosted, local, or older than billing) and is
 * open, which is why sign-up must write a `pending` record straight away.
 */
export function hasAccess(
  stripe: Pick<BillingState, "status"> | null,
  apple: Pick<AppleBillingState, "status"> | null,
): boolean {
  if (!stripe && !apple) return true;
  return (
    (stripe !== null && subscriptionGrantsAccess(stripe.status)) ||
    (apple !== null && appleGrantsAccess(apple.status))
  );
}
