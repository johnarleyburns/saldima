// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { stripeBillingPortalContract } from "../../../packages/testkit/src/contracts.ts";
import { FakeStripe } from "../../../packages/testkit/src/stripe/fake-stripe.ts";
import {
  applyBillingUpdate,
  type BillingState,
  billingExemptPath,
  checkoutBillingLink,
  createBillingPortalSession,
  createResubscribeCheckout,
  parseBillingUpdate,
  parseSubscriptionEvent,
  resubscribeCheckoutParams,
  subscriptionGrantsAccess,
} from "./billing.ts";

// The app's real portal call against FakeStripe's REST surface, every run.
stripeBillingPortalContract(
  "FakeStripe",
  () => ({ fetch: new FakeStripe().fetch, secretKey: "sk_test_fake" }),
  createBillingPortalSession,
);

// ...and against real Stripe test mode when an owner supplies a real test
// key locally (`STRIPE_TEST_SECRET_KEY=sk_test_... pnpm test:unit`). Never
// set in CI: hosted CI has no Stripe secret and must not make network calls.
// Real Stripe also requires a saved Customer Portal configuration in the
// test-mode dashboard (Settings -> Billing -> Customer portal) or this
// fails with Stripe's own "No configuration provided" message.
const realStripeKey = process.env.STRIPE_TEST_SECRET_KEY ?? "";
describe.skipIf(!realStripeKey.startsWith("sk_test_"))("real Stripe test mode", () => {
  stripeBillingPortalContract(
    "Stripe test mode",
    () => ({ fetch: globalThis.fetch.bind(globalThis), secretKey: realStripeKey }),
    createBillingPortalSession,
  );
});

describe("createBillingPortalSession", () => {
  it("posts the customer and return URL form-encoded, and returns Stripe's URL", async () => {
    const stripe = new FakeStripe();
    const customer = stripe.addCustomer("cus_acme");
    const session = await createBillingPortalSession(
      stripe.fetch,
      "sk_test_fake",
      customer,
      "https://acme.saldima.com/app/settings",
    );
    expect(session.url).toMatch(/^https:\/\/billing\.stripe\.test\//);
    expect(stripe.portalSessions).toEqual([
      expect.objectContaining({
        customer: "cus_acme",
        returnUrl: "https://acme.saldima.com/app/settings",
      }),
    ]);
  });

  it("surfaces Stripe's own error message on a rejected key", async () => {
    await expect(
      createBillingPortalSession(
        new FakeStripe().fetch,
        "not-a-key",
        "cus_x",
        "https://acme.saldima.com/app/settings",
      ),
    ).rejects.toThrow("Invalid API Key provided.");
  });

  it("falls back to the HTTP status when the error body has no message", async () => {
    const failing = (async () =>
      new Response("{}", { status: 503 })) as unknown as typeof fetch;
    await expect(
      createBillingPortalSession(failing, "sk_test_x", "cus_x", "https://a.test/"),
    ).rejects.toThrow("Stripe returned 503");
  });
});

const resubscribePrices = { monthly: "price_month", yearly: "price_year" };

describe("resubscribeCheckoutParams", () => {
  it("names the existing book's host in metadata and reuses the customer when one is known", () => {
    const params = resubscribeCheckoutParams(
      {
        host: "acme.saldima.com",
        customerId: "cus_acme",
        email: "owner@example.test",
        plan: "monthly",
      },
      "https://acme.saldima.com",
      resubscribePrices,
    );
    expect(params.get("mode")).toBe("subscription");
    expect(params.get("line_items[0][price]")).toBe("price_month");
    expect(params.get("customer")).toBe("cus_acme");
    expect(params.get("customer_email")).toBeNull();
    expect(params.get("metadata[resubscribeHost]")).toBe("acme.saldima.com");
    expect(params.get("success_url")).toBe("https://acme.saldima.com/app/settings");
    expect(params.get("cancel_url")).toBe("https://acme.saldima.com/app/settings");
  });

  it("falls back to the owner's email when no Stripe customer is linked yet", () => {
    const params = resubscribeCheckoutParams(
      {
        host: "acme.saldima.com",
        customerId: null,
        email: "owner@example.test",
        plan: "yearly",
      },
      "https://acme.saldima.com",
      resubscribePrices,
    );
    expect(params.get("customer")).toBeNull();
    expect(params.get("customer_email")).toBe("owner@example.test");
    expect(params.get("line_items[0][price]")).toBe("price_year");
  });
});

describe("createResubscribeCheckout", () => {
  it("creates a real Checkout Session reusing the book's existing Stripe customer", async () => {
    const stripe = new FakeStripe();
    const customer = stripe.addCustomer("cus_acme");
    const session = await createResubscribeCheckout(
      stripe.fetch,
      "sk_test_fake",
      {
        host: "acme.saldima.com",
        customerId: customer,
        email: "owner@example.test",
        plan: "monthly",
      },
      "https://acme.saldima.com",
      resubscribePrices,
    );
    expect(session.id).toMatch(/^cs_test_/);
    expect(session.url).toMatch(/^https:\/\//);
    expect(stripe.checkoutSessions).toEqual([
      expect.objectContaining({
        customer,
        customerEmail: null,
        metadata: { resubscribeHost: "acme.saldima.com" },
      }),
    ]);
    // Never a second, gratuitous Stripe customer for a resubscribe.
    expect(stripe.customers.size).toBe(1);
  });

  it("never creates a new customer implicitly: an unknown customer id surfaces Stripe's own error", async () => {
    const stripe = new FakeStripe();
    await expect(
      createResubscribeCheckout(
        stripe.fetch,
        "sk_test_fake",
        {
          host: "acme.saldima.com",
          customerId: "cus_gone",
          email: "owner@example.test",
          plan: "monthly",
        },
        "https://acme.saldima.com",
        resubscribePrices,
      ),
    ).rejects.toThrow("No such customer: 'cus_gone'");
  });
});

describe("subscriptionGrantsAccess", () => {
  it("keeps the hosted app usable while active, trialing, or past due (Stripe still retrying)", () => {
    for (const status of ["active", "trialing", "past_due"]) {
      expect(subscriptionGrantsAccess(status)).toBe(true);
    }
  });

  it("revokes hosted access once cancelled, unpaid, paused, or never completed", () => {
    for (const status of [
      "canceled",
      "unpaid",
      "paused",
      "incomplete",
      "incomplete_expired",
      "some_future_status",
    ]) {
      expect(subscriptionGrantsAccess(status)).toBe(false);
    }
  });
});

const active: BillingState = {
  customerId: "cus_1",
  subscriptionId: "sub_1",
  status: "active",
  cancelAtPeriodEnd: false,
  cancelAt: null,
  eventCreated: 100,
};

describe("applyBillingUpdate", () => {
  it("applies the first update onto an empty record", () => {
    expect(applyBillingUpdate(null, active)).toEqual(active);
  });

  it("ignores an update older than the one already applied (Stripe doesn't order deliveries)", () => {
    const canceled = { ...active, status: "canceled", eventCreated: 200 };
    expect(applyBillingUpdate(canceled, { ...active, eventCreated: 150 })).toBeNull();
  });

  it("never revives a cancelled subscription from a same-second update for that subscription", () => {
    const canceled = { ...active, status: "canceled", eventCreated: 200 };
    expect(applyBillingUpdate(canceled, { ...active, eventCreated: 200 })).toBeNull();
  });

  it("does accept a brand-new subscription for the same customer after a cancellation", () => {
    const canceled = { ...active, status: "canceled", eventCreated: 200 };
    const resubscribed = { ...active, subscriptionId: "sub_2", eventCreated: 300 };
    expect(applyBillingUpdate(canceled, resubscribed)).toEqual(resubscribed);
  });

  it("keeps the known customer id when an update omits it", () => {
    const pastDue = {
      ...active,
      customerId: null,
      status: "past_due",
      eventCreated: 150,
    };
    expect(applyBillingUpdate(active, pastDue)).toEqual({
      ...pastDue,
      customerId: "cus_1",
    });
  });
});

describe("parseBillingUpdate", () => {
  it("accepts a well-formed internal update", () => {
    expect(parseBillingUpdate(active)).toEqual(active);
  });

  it("rejects malformed shapes", () => {
    for (const bad of [
      null,
      "x",
      { ...active, status: "" },
      { ...active, status: "Not A Status!" },
      { ...active, eventCreated: -1 },
      { ...active, eventCreated: 1.5 },
      { ...active, customerId: 7 },
      { ...active, subscriptionId: 7 },
      { ...active, cancelAtPeriodEnd: "no" },
      { ...active, cancelAt: "soon" },
    ]) {
      expect(parseBillingUpdate(bad)).toBeNull();
    }
  });
});

function subscriptionEvent(
  type: string,
  object: Record<string, unknown>,
  created = 1_765_000_000,
) {
  return { id: "evt_sub", type, created, data: { object } };
}

describe("parseSubscriptionEvent", () => {
  it("reads a customer.subscription.updated event into a billing update", () => {
    expect(
      parseSubscriptionEvent(
        subscriptionEvent("customer.subscription.updated", {
          id: "sub_1",
          object: "subscription",
          customer: "cus_1",
          status: "past_due",
          cancel_at_period_end: true,
          cancel_at: 1_767_000_000,
        }),
      ),
    ).toEqual({
      eventId: "evt_sub",
      customerId: "cus_1",
      update: {
        customerId: "cus_1",
        subscriptionId: "sub_1",
        status: "past_due",
        cancelAtPeriodEnd: true,
        cancelAt: 1_767_000_000,
        eventCreated: 1_765_000_000,
      },
    });
  });

  it("treats customer.subscription.deleted as cancelled, and accepts an expanded customer object", () => {
    const parsed = parseSubscriptionEvent(
      subscriptionEvent("customer.subscription.deleted", {
        id: "sub_1",
        customer: { id: "cus_1", object: "customer" },
        status: "active",
      }),
    );
    expect(parsed?.customerId).toBe("cus_1");
    expect(parsed?.update.status).toBe("canceled");
    expect(parsed?.update.cancelAtPeriodEnd).toBe(false);
    expect(parsed?.update.cancelAt).toBeNull();
  });

  it("ignores other event types and malformed subscription events", () => {
    expect(
      parseSubscriptionEvent(subscriptionEvent("invoice.paid", { id: "in_1" })),
    ).toBeNull();
    expect(parseSubscriptionEvent(null)).toBeNull();
    expect(
      parseSubscriptionEvent({
        ...subscriptionEvent("customer.subscription.updated", {}),
      }),
    ).toBeNull();
    expect(
      parseSubscriptionEvent(
        subscriptionEvent("customer.subscription.updated", {
          id: "sub_1",
          customer: "cus_1",
        }),
      ),
    ).toBeNull();
    expect(
      parseSubscriptionEvent({
        id: "evt",
        type: "customer.subscription.updated",
        data: { object: { id: "sub_1", customer: "cus_1", status: "active" } },
      }),
    ).toBeNull();
  });
});

describe("checkoutBillingLink", () => {
  it("reads the customer and subscription a subscription-mode Checkout Session created", () => {
    expect(checkoutBillingLink({ customer: "cus_1", subscription: "sub_1" })).toEqual({
      customerId: "cus_1",
      subscriptionId: "sub_1",
    });
    expect(
      checkoutBillingLink({ customer: { id: "cus_1" }, subscription: { id: "sub_1" } }),
    ).toEqual({ customerId: "cus_1", subscriptionId: "sub_1" });
  });

  it("returns null when the session carries no customer", () => {
    expect(checkoutBillingLink({})).toBeNull();
    expect(checkoutBillingLink({ customer: null, subscription: "sub_1" })).toBeNull();
  });

  it("allows a missing subscription id", () => {
    expect(checkoutBillingLink({ customer: "cus_1" })).toEqual({
      customerId: "cus_1",
      subscriptionId: null,
    });
  });
});

describe("billingExemptPath", () => {
  it("keeps sign-in, billing, company switching and every export reachable once access lapses", () => {
    for (const [method, path] of [
      ["GET", "/health"],
      ["POST", "/internal/billing"],
      ["GET", "/app"],
      ["GET", "/app/login"],
      ["POST", "/app/login"],
      ["GET", "/app/login/forgot"],
      ["POST", "/app/logout"],
      ["GET", "/app/setup"],
      ["GET", "/app/security/totp"],
      ["POST", "/app/security/totp/reset/confirm"],
      ["GET", "/app/settings"],
      ["POST", "/app/settings/billing/portal"],
      ["POST", "/app/settings/billing/resubscribe"],
      ["GET", "/app/books"],
      ["POST", "/app/books/abc123/select"],
      ["GET", "/app/export/xml"],
      ["GET", "/app/accounts/0123456789abcdef0123456789abcdef/export/qif"],
      ["GET", "/app/accounts/0123456789abcdef0123456789abcdef/export/csv"],
    ] as const) {
      expect(billingExemptPath(method, path), `${method} ${path}`).toBe(true);
    }
  });

  it("gates everything else: the app itself, mutations, MCP and OAuth", () => {
    for (const [method, path] of [
      ["GET", "/app/accounts"],
      ["POST", "/app/journal"],
      ["POST", "/app/books"],
      ["POST", "/app/books/abc/delete"],
      ["POST", "/app/settings/password"],
      ["GET", "/app/settings/versions"],
      ["GET", "/app/reports/balance-sheet"],
      ["POST", "/mcp"],
      ["GET", "/oauth/authorize"],
      ["POST", "/oauth/token"],
      ["GET", "/app/accounts/x/y/export/csv"],
    ] as const) {
      expect(billingExemptPath(method, path), `${method} ${path}`).toBe(false);
    }
  });
});
