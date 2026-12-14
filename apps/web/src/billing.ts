// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Subscription lifecycle for the hosted service: what a Stripe subscription
 * status means for access, how Stripe's webhook events map onto the one
 * billing record each tenant's Book Durable Object keeps (`gcw_billing`),
 * and the one Stripe call a signed-in owner can trigger (a Customer Portal
 * session, where Stripe itself handles cancelling, card changes and
 * invoices). Pure apart from `createBillingPortalSession`'s injected
 * `fetchImpl`; same raw-REST-over-fetch convention as `signup.ts`'s
 * `createStripeCheckout` (no Stripe SDK in this repo).
 *
 * "Access revoked" here means only that the hosted UI and the MCP connector
 * stop working for that book: nothing is ever deleted on cancellation, and
 * `billingExemptPath` keeps sign-in, billing and every export reachable so
 * the owner can always take their .gnucash file and go. A book with no
 * billing record at all (local dev, a self-hosted AGPL deployment with no
 * Stripe, or a tenant that predates this record) is never gated.
 */

/**
 * Stripe subscription statuses that keep the hosted app usable. `past_due`
 * is included deliberately: it is Stripe's retry window after a failed
 * renewal (Smart Retries), and the account's own dunning settings decide
 * when that ends in `unpaid` or `canceled` -- both of which do revoke
 * access. Every other status, including any Stripe adds later, revokes it.
 */
const ACCESS_GRANTING_STATUSES: ReadonlySet<string> = new Set([
  "active",
  "trialing",
  "past_due",
]);

export function subscriptionGrantsAccess(status: string): boolean {
  return ACCESS_GRANTING_STATUSES.has(status);
}

/** The tenant's single billing record, as stored in `gcw_billing`. */
export interface BillingState {
  readonly customerId: string | null;
  readonly subscriptionId: string | null;
  /** Stripe's own subscription status string, e.g. "active", "canceled". */
  readonly status: string;
  readonly cancelAtPeriodEnd: boolean;
  /** Unix seconds at which Stripe will end the subscription, if scheduled. */
  readonly cancelAt: number | null;
  /** The Stripe event's own `created` (unix seconds) this state came from. */
  readonly eventCreated: number;
}

/** What the edge posts to the DO's `/internal/billing`. Same shape. */
export type BillingUpdate = BillingState;

const STATUS = /^[a-z_]{1,40}$/;

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/** Validates an `/internal/billing` request body. */
export function parseBillingUpdate(value: unknown): BillingUpdate | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const {
    customerId,
    subscriptionId,
    status,
    cancelAtPeriodEnd,
    cancelAt,
    eventCreated,
  } = record;
  if (!nullableString(customerId) || !nullableString(subscriptionId)) return null;
  if (typeof status !== "string" || !STATUS.test(status)) return null;
  if (typeof cancelAtPeriodEnd !== "boolean") return null;
  if (
    cancelAt !== null &&
    !(typeof cancelAt === "number" && Number.isInteger(cancelAt))
  ) {
    return null;
  }
  if (
    typeof eventCreated !== "number" ||
    !Number.isInteger(eventCreated) ||
    eventCreated < 0
  ) {
    return null;
  }
  return {
    customerId,
    subscriptionId,
    status,
    cancelAtPeriodEnd,
    cancelAt,
    eventCreated,
  };
}

/**
 * Stripe does not guarantee webhook delivery order, and retries a failed
 * delivery for days. Returns the new state to store, or `null` when
 * `incoming` must be ignored: it is older than what's already applied, or
 * it would revive a subscription Stripe already cancelled (`canceled` is
 * terminal for a given subscription id -- a resubscription is always a
 * new subscription id, which is accepted).
 */
export function applyBillingUpdate(
  current: BillingState | null,
  incoming: BillingUpdate,
): BillingState | null {
  if (!current) return incoming;
  if (incoming.eventCreated < current.eventCreated) return null;
  if (
    current.status === "canceled" &&
    current.subscriptionId !== null &&
    incoming.subscriptionId === current.subscriptionId &&
    incoming.status !== "canceled"
  ) {
    return null;
  }
  return { ...incoming, customerId: incoming.customerId ?? current.customerId };
}

const SUBSCRIPTION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "customer.subscription.updated",
  "customer.subscription.deleted",
]);

/** Whether `type` is one of the subscription lifecycle events handled here. */
export function isSubscriptionEventType(type: unknown): boolean {
  return typeof type === "string" && SUBSCRIPTION_EVENT_TYPES.has(type);
}

/** Stripe sends an id string, or the full object when the field is expanded. */
function stripeId(value: unknown): string | null {
  if (typeof value === "string" && value !== "") return value;
  if (typeof value === "object" && value !== null) {
    const id = (value as { id?: unknown }).id;
    if (typeof id === "string" && id !== "") return id;
  }
  return null;
}

export interface SubscriptionEvent {
  readonly eventId: string;
  readonly customerId: string;
  readonly update: BillingUpdate;
}

/**
 * Reads a `customer.subscription.updated`/`.deleted` webhook event into the
 * billing update it implies, or `null` for any other event type or a
 * malformed one. `deleted` always means `canceled`, whatever status the
 * object carries.
 */
export function parseSubscriptionEvent(event: unknown): SubscriptionEvent | null {
  if (typeof event !== "object" || event === null) return null;
  const { id, type, created, data } = event as Record<string, unknown>;
  if (!isSubscriptionEventType(type)) return null;
  if (typeof id !== "string" || id === "") return null;
  if (typeof created !== "number" || !Number.isInteger(created)) return null;
  const object = (data as { object?: unknown } | undefined)?.object;
  if (typeof object !== "object" || object === null) return null;
  const subscription = object as Record<string, unknown>;
  const subscriptionId = stripeId(subscription.id);
  const customerId = stripeId(subscription.customer);
  const status =
    type === "customer.subscription.deleted" ? "canceled" : subscription.status;
  if (!subscriptionId || !customerId) return null;
  if (typeof status !== "string" || !STATUS.test(status)) return null;
  const cancelAt =
    typeof subscription.cancel_at === "number" &&
    Number.isInteger(subscription.cancel_at)
      ? subscription.cancel_at
      : null;
  return {
    eventId: id,
    customerId,
    update: {
      customerId,
      subscriptionId,
      status,
      cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
      cancelAt,
      eventCreated: created,
    },
  };
}

/**
 * The customer and subscription a completed subscription-mode Checkout
 * Session created -- recorded at provisioning time so later subscription
 * events can be mapped back to the tenant (`stripe:customer:<id>` in KV)
 * and the owner can open the billing portal.
 */
export function checkoutBillingLink(
  session: Record<string, unknown>,
): { customerId: string; subscriptionId: string | null } | null {
  const customerId = stripeId(session.customer);
  if (!customerId) return null;
  return { customerId, subscriptionId: stripeId(session.subscription) };
}

/**
 * Paths a book whose subscription has lapsed still serves: signing in and
 * out (including two-factor and its reset flows), the Settings page and
 * its billing actions, choosing which company is active, and every export
 * (.gnucash, and per-account QIF/CSV) -- so lapsing never traps data.
 * Everything else (the app's pages, every mutation, MCP and OAuth) is
 * gated. `/internal/*` and `/health` are infrastructure, never gated.
 */
export function billingExemptPath(method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  if (pathname.startsWith("/internal/") || pathname === "/health") return true;
  if (
    pathname === "/app" ||
    pathname === "/app/setup" ||
    pathname === "/app/logout" ||
    pathname === "/app/login" ||
    pathname.startsWith("/app/login/") ||
    pathname === "/app/security/totp" ||
    pathname.startsWith("/app/security/totp/") ||
    pathname.startsWith("/app/settings/billing/") ||
    pathname === "/app/export/xml"
  ) {
    return true;
  }
  if (verb === "GET" && (pathname === "/app/settings" || pathname === "/app/books")) {
    return true;
  }
  if (verb === "POST" && /^\/app\/books\/[^/]+\/select$/.test(pathname)) return true;
  return /^\/app\/accounts\/[^/]+\/export\/(qif|csv)$/.test(pathname);
}

/**
 * Creates a Stripe Customer Portal session (`POST /v1/billing_portal/
 * sessions`) and returns its one-time URL. Stripe hosts the whole portal:
 * cancelling, switching plan, updating the card and viewing invoices all
 * happen there, and each change comes back to this app as a
 * `customer.subscription.*` webhook.
 */
export async function createBillingPortalSession(
  fetchImpl: typeof fetch,
  secretKey: string,
  customerId: string,
  returnUrl: string,
): Promise<{ url: string }> {
  const response = await fetchImpl(
    "https://api.stripe.com/v1/billing_portal/sessions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ customer: customerId, return_url: returnUrl }),
    },
  );
  const payload = (await response.json()) as {
    url?: string;
    error?: { message?: string };
  };
  if (!response.ok || !payload.url) {
    throw new Error(payload.error?.message ?? `Stripe returned ${response.status}`);
  }
  return { url: payload.url };
}
