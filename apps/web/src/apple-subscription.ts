// SPDX-License-Identifier: AGPL-3.0-only

/**
 * One book's App Store subscription: redeeming a purchase, checking it again,
 * and saying who bills the owner. Everything stored here came from Apple's own
 * answer (`app-store-api.ts`). See `docs/companion/SPEC.md` section 8.
 */

import {
  APPLE_PRODUCT_IDS,
  type AppleSubscription,
  type AppStoreEnv,
  AppStoreError,
  fetchAppleSubscription,
} from "./app-store-api.ts";
import {
  type AppleBillingState,
  type AppleStatus,
  appleGrantsAccess,
  appleStatusNow,
  hasAccess,
} from "./apple-billing.ts";
import { type BillingState, subscriptionGrantsAccess } from "./billing.ts";
import {
  appleCheckedAt,
  readAppleBilling,
  touchAppleBilling,
  writeAppleBilling,
} from "./data-access/billing-apple.ts";
import { ToolError } from "./mcp-errors.ts";
import { isoFromEpochMs } from "./time/system-clock.ts";

const HOUR = 60 * 60 * 1000;

export interface AppleDeps {
  readonly sql: Parameters<typeof readAppleBilling>[0];
  readonly env: AppStoreEnv;
  readonly kv: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<void>;
  };
  readonly fetch: typeof fetch;
  readonly nowMs: number;
  /** Notes a change in the book's audit log. */
  readonly audit: (description: string) => void;
}

/** Which book a subscription belongs to, by Apple's id for it. */
export const appleOwnerKey = (originalTransactionId: string): string =>
  `apple:otid:${originalTransactionId}`;

/**
 * Whether this book may use the subscription: it was bought for this account, or
 * the account it was bought for no longer exists.
 */
async function isOurs(
  deps: AppleDeps,
  subscription: AppleSubscription,
  tenantId: string,
  token: string,
): Promise<boolean> {
  if (subscription.appAccountToken === token.toLowerCase()) return true;
  const owner = await deps.kv.get(appleOwnerKey(subscription.originalTransactionId));
  if (owner === null || owner === tenantId) return true;
  return (await deps.kv.get(`tenant:${owner}`)) === null;
}

function store(
  deps: AppleDeps,
  subscription: AppleSubscription,
  status: AppleStatus,
  token: string,
): void {
  const before = readAppleBilling(deps.sql);
  writeAppleBilling(
    deps.sql,
    {
      originalTransactionId: subscription.originalTransactionId,
      productId: subscription.productId,
      status,
      expiresAt: subscription.expiresAt,
      willRenew: subscription.willRenew,
      environment: subscription.environment,
      appAccountToken: token,
    },
    isoFromEpochMs(deps.nowMs),
  );
  if (
    before?.status !== status ||
    before.expiresAt !== subscription.expiresAt ||
    before.originalTransactionId !== subscription.originalTransactionId
  ) {
    const until = subscription.expiresAt?.slice(0, 10) ?? "no end date";
    const test = subscription.environment === "Sandbox" ? ", test purchase" : "";
    deps.audit(`App Store subscription is ${status} (${until}${test})`);
  }
}

/** Unlocks the book with a purchase. Doing it twice changes nothing. */
export async function redeemPurchase(
  deps: AppleDeps,
  transactionId: string,
  ownTenantId: () => Promise<string>,
  stripe: BillingState | null,
  newToken: string,
): Promise<void> {
  const before = readAppleBilling(deps.sql);
  if (!before && !stripe) {
    // Saving a record here would start charging a book that is free to use.
    throw new ToolError("conflict", "This book does not need a subscription.");
  }
  const token = before?.appAccountToken ?? newToken;
  const tenantId = await ownTenantId();
  let subscription: AppleSubscription;
  try {
    subscription = await fetchAppleSubscription(
      deps.env,
      transactionId,
      deps.fetch,
      deps.nowMs,
    );
  } catch (error) {
    if (!(error instanceof AppStoreError)) throw error;
    console.error("app_store_redeem_failed", error.code, error.message);
    throw new ToolError(
      error.code,
      error.code === "purchase_not_found"
        ? "Apple doesn't know that purchase yet. Try again in a moment."
        : "The App Store didn't answer. Try again in a moment.",
    );
  }
  if (!(await isOurs(deps, subscription, tenantId, token))) {
    throw new ToolError(
      "purchase_belongs_elsewhere",
      "That subscription belongs to another Saldima account. Sign in to that account to use it.",
    );
  }
  // First, so a notice about this purchase can always find the book.
  await deps.kv.put(appleOwnerKey(subscription.originalTransactionId), tenantId);
  store(deps, subscription, subscription.status, token);
}

/** Asks Apple again. Throws `AppStoreError` if Apple does not answer. */
export async function refreshSubscription(
  deps: AppleDeps,
  tenantId: string,
): Promise<void> {
  const before = readAppleBilling(deps.sql);
  if (!before?.originalTransactionId) return;
  // Counts as a check even if it fails, so a silent Apple is not asked nonstop.
  touchAppleBilling(deps.sql, isoFromEpochMs(deps.nowMs));
  const subscription = await fetchAppleSubscription(
    deps.env,
    before.originalTransactionId,
    deps.fetch,
    deps.nowMs,
  );
  const ours = await isOurs(deps, subscription, tenantId, before.appAccountToken);
  store(
    deps,
    subscription,
    ours ? subscription.status : "revoked",
    before.appAccountToken,
  );
}

/**
 * True when a paid period has ended and no notice said what came next. Notices
 * can be lost, and without this a missed one would leave a book open for good.
 */
export function recheckDue(sql: AppleDeps["sql"], nowMs: number): boolean {
  const state = readAppleBilling(sql);
  if (!state?.originalTransactionId || !state.expiresAt) return false;
  return (
    appleGrantsAccess(state.status) &&
    state.expiresAt <= isoFromEpochMs(nowMs) &&
    (appleCheckedAt(sql) ?? "") <= isoFromEpochMs(nowMs - HOUR)
  );
}

/** What `get_subscription` answers. */
export function subscriptionInfo(
  stripe: BillingState | null,
  apple: AppleBillingState | null,
  newToken: string,
  nowIso: string,
) {
  const status = apple ? appleStatusNow(apple, nowIso) : null;
  const applePays = status !== null && appleGrantsAccess(status);
  const stripePays = stripe !== null && subscriptionGrantsAccess(stripe.status);
  const shared = {
    access: hasAccess(stripe, apple && status ? { status } : null),
    app_account_token: apple?.appAccountToken ?? newToken,
    product_ids: [...APPLE_PRODUCT_IDS],
  };
  if (!stripe && !apple) {
    return {
      ...shared,
      source: "ungated",
      status: "ungated",
      renews_at: null,
      will_renew: null,
      manage: null,
    };
  }
  // Whoever is paying now; otherwise whoever was paying last.
  if (apple && status && (applePays || (!stripe && apple.originalTransactionId))) {
    return {
      ...shared,
      source: "apple",
      status,
      renews_at: apple.expiresAt,
      will_renew: apple.willRenew,
      manage: "apple",
    };
  }
  if (stripe) {
    return {
      ...shared,
      source: "stripe",
      status: stripe.status,
      renews_at: null,
      will_renew: stripePays && !stripe.cancelAtPeriodEnd && stripe.cancelAt === null,
      manage: "web",
    };
  }
  return {
    ...shared,
    source: "none",
    status: "pending",
    renews_at: null,
    will_renew: null,
    manage: null,
  };
}
