// SPDX-License-Identifier: AGPL-3.0-only

import { FaultInjector } from "../faults.ts";
import type {
  CheckoutRequest,
  CheckoutSession,
  StripeEvent,
  StripePort,
} from "../ports.ts";

/** One `POST /v1/billing_portal/sessions` this fake accepted, as sent. */
export interface FakePortalSession {
  readonly id: string;
  readonly customer: string;
  readonly returnUrl: string | null;
  readonly url: string;
}

/**
 * One `POST /v1/checkout/sessions` this fake accepted, as sent -- both the
 * original signup flow's call (`signup.ts`'s `createStripeCheckout`,
 * `customerEmail` set, `customer` null) and a resubscribe's (`billing.ts`'s
 * `createResubscribeCheckout`, `customer` set when an existing Stripe
 * customer is reused). `metadata[key]` form fields are flattened into
 * `metadata` the same way Stripe itself parses them.
 */
export interface FakeCheckoutSession {
  readonly id: string;
  readonly mode: string | null;
  readonly customer: string | null;
  readonly customerEmail: string | null;
  readonly successUrl: string | null;
  readonly cancelUrl: string | null;
  readonly metadata: Readonly<Record<string, string>>;
  readonly url: string;
}

function stripeError(status: number, message: string, param?: string): Response {
  return Response.json(
    {
      error: {
        type: "invalid_request_error",
        message,
        ...(param === undefined ? {} : { param }),
      },
    },
    { status },
  );
}

function requestUrl(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input;
  if (typeof input === "string") return new URL(input);
  return new URL(input.url);
}

export class FakeStripe implements StripePort {
  readonly sessions: CheckoutRequest[] = [];
  /** Customers this fake knows (created through `POST /v1/customers` or `addCustomer`). */
  readonly customers = new Set<string>();
  /** Every billing-portal session created through `fetch`, in order. */
  readonly portalSessions: FakePortalSession[] = [];
  /** Every REST Checkout Session created through `fetch`, in order (see
   * `FakeCheckoutSession`) -- distinct from `sessions`, which only the
   * legacy `createCheckoutSession` method above fills. */
  readonly checkoutSessions: FakeCheckoutSession[] = [];
  private counter = 0;

  constructor(readonly faults = new FaultInjector()) {}

  async createCheckoutSession(request: CheckoutRequest): Promise<CheckoutSession> {
    this.faults.throwIfPlanned("stripe.createCheckoutSession");
    this.sessions.push(request);
    this.counter += 1;
    return {
      id: `cs_test_${this.counter}`,
      url: `https://checkout.stripe.test/${this.counter}`,
    };
  }

  async verifyWebhook(payload: string, signature: string): Promise<StripeEvent> {
    this.faults.throwIfPlanned("stripe.verifyWebhook");
    if (signature !== "test_signature") {
      throw new Error("invalid signature");
    }
    const parsed: unknown = JSON.parse(payload);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("type" in parsed) ||
      !("sessionId" in parsed) ||
      typeof parsed.type !== "string" ||
      typeof parsed.sessionId !== "string"
    ) {
      throw new Error("invalid event");
    }
    return { type: parsed.type, sessionId: parsed.sessionId };
  }

  /** Registers a customer id as known, as if created in the Stripe dashboard. */
  addCustomer(id?: string): string {
    this.counter += 1;
    const customerId = id ?? `cus_test_${this.counter}`;
    this.customers.add(customerId);
    return customerId;
  }

  /**
   * Stripe's own REST surface for the two calls Saldima's billing code
   * makes over raw `fetch` (`apps/web/src/billing.ts`), with real Stripe's
   * wire shapes: form-encoded request bodies, a `Bearer sk_test_...` key,
   * and `{ error: { type, message, param } }` bodies on failure (exact
   * messages copied from what real Stripe returns for the same mistakes).
   * A `typeof fetch`-compatible arrow property, so it can be passed as a
   * `fetchImpl` in Node or assigned to `globalThis.fetch` in a workerd
   * runtime test -- the same two uses `FakeSimplefin.fetch` supports.
   */
  readonly fetch = async (
    input: RequestInfo | URL,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = requestUrl(input);
    if (url.origin !== "https://api.stripe.com") {
      return new Response("FakeStripe only serves https://api.stripe.com", {
        status: 502,
      });
    }
    const headers = new Headers(
      init.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const authorization = headers.get("authorization") ?? "";
    if (!/^Bearer sk_test_\S+$/.test(authorization)) {
      return stripeError(401, "Invalid API Key provided.");
    }
    const method = (
      init.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const rawBody =
      init.body === undefined || init.body === null
        ? input instanceof Request
          ? await input.text()
          : ""
        : String(init.body);
    const form = new URLSearchParams(rawBody);

    if (method === "POST" && url.pathname === "/v1/customers") {
      this.faults.throwIfPlanned("stripe.createCustomer");
      const id = this.addCustomer();
      return Response.json({ id, object: "customer", email: form.get("email") });
    }

    if (method === "POST" && url.pathname === "/v1/billing_portal/sessions") {
      this.faults.throwIfPlanned("stripe.createBillingPortalSession");
      const customer = form.get("customer");
      if (!customer) {
        return stripeError(400, "Missing required param: customer.", "customer");
      }
      if (!this.customers.has(customer)) {
        return stripeError(400, `No such customer: '${customer}'`, "customer");
      }
      this.counter += 1;
      const session: FakePortalSession = {
        id: `bps_test_${this.counter}`,
        customer,
        returnUrl: form.get("return_url"),
        url: `https://billing.stripe.test/p/session/test_${this.counter}`,
      };
      this.portalSessions.push(session);
      return Response.json({
        id: session.id,
        object: "billing_portal.session",
        customer: session.customer,
        return_url: session.returnUrl,
        url: session.url,
      });
    }

    if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
      this.faults.throwIfPlanned("stripe.createCheckoutSessionRest");
      const customer = form.get("customer");
      if (customer && !this.customers.has(customer)) {
        return stripeError(400, `No such customer: '${customer}'`, "customer");
      }
      const metadata: Record<string, string> = {};
      for (const [key, value] of form.entries()) {
        const match = /^metadata\[(.+)\]$/.exec(key);
        if (match?.[1] !== undefined) metadata[match[1]] = value;
      }
      this.counter += 1;
      const session: FakeCheckoutSession = {
        id: `cs_test_${this.counter}`,
        mode: form.get("mode"),
        customer,
        customerEmail: form.get("customer_email"),
        successUrl: form.get("success_url"),
        cancelUrl: form.get("cancel_url"),
        metadata,
        url: `https://checkout.stripe.test/c/session/test_${this.counter}`,
      };
      this.checkoutSessions.push(session);
      return Response.json({
        id: session.id,
        object: "checkout.session",
        mode: session.mode,
        customer: session.customer,
        customer_email: session.customerEmail,
        success_url: session.successUrl,
        cancel_url: session.cancelUrl,
        metadata: session.metadata,
        url: session.url,
      });
    }

    return stripeError(404, `Unrecognized request URL (${method}: ${url.pathname}).`);
  };
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Builds a real `Stripe-Signature` header (`t=<unix>,v1=<hex HMAC-SHA256 of
 * "<t>.<payload>">`), exactly the scheme Stripe documents and the one
 * `apps/web/src/signup.ts`'s `verifyStripeSignature` checks -- so a test
 * can send a hand-crafted event through the app's real verification path
 * rather than around it.
 */
export async function signStripeWebhook(
  payload: string,
  secret: string,
  timestampSeconds: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${timestampSeconds}.${payload}`),
    ),
  );
  return `t=${timestampSeconds},v1=${hex(digest)}`;
}
