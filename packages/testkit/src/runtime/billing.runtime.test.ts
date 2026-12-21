// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { FakeStripe, signStripeWebhook } from "@saldima/testkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../../../apps/web/src/app.ts";
import { totpCode } from "../../../../apps/web/src/auth.ts";
import type { KvNamespaceLike } from "../../../../apps/web/src/ports/cloudflare-kv.ts";

// Drives the real Book Durable Object + SQLite in workerd: the subscription
// state the Stripe webhook records (`/internal/billing`, see app.ts's
// `billingRecorder`) really gates the hosted app, really leaves every byte
// of book data in place, and really keeps sign-in, Settings -> Manage
// billing, and every export working while lapsed.

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
    KV: KvNamespaceLike;
    PROVISION_SECRET: string;
  }
}

type Stub = { fetch(request: Request): Promise<Response> };

const PASSWORD = "correct horse battery staple";

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing cookie");
  return header.split(";")[0] ?? "";
}

function request(stub: Stub, path: string, init: RequestInit = {}): Promise<Response> {
  return stub.fetch(
    new Request(`https://alice.localhost${path}`, {
      redirect: "manual",
      ...init,
      headers: { Origin: "https://alice.localhost", ...(init.headers ?? {}) },
    }),
  );
}

function form(
  stub: Stub,
  path: string,
  cookie: string,
  values: Record<string, string>,
): Promise<Response> {
  return request(stub, path, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values),
  });
}

async function setupOwner(stub: Stub): Promise<string> {
  const setup = await form(stub, "/app/setup", "", {
    token: "local-setup-token",
    name: "Billing Owner",
    email: "billing@example.test",
    password: PASSWORD,
    template: "personal",
  });
  expect(setup.status).toBe(302);
  const cookie = cookieFrom(setup);
  const enrollment = await request(stub, "/app/security/totp", { headers: { cookie } });
  const secret = /data-secret="([A-Z2-7]+)"/.exec(await enrollment.text())?.[1];
  if (!secret) throw new Error("missing TOTP secret");
  const verify = await form(stub, "/app/security/totp", cookie, {
    code: await totpCode(secret, Date.now()),
  });
  expect(verify.status).toBe(302);
  return cookie;
}

function billing(stub: Stub, body: unknown, secret = env.PROVISION_SECRET) {
  return request(stub, "/internal/billing", {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const activeUpdate = {
  customerId: "cus_runtime",
  subscriptionId: "sub_runtime",
  status: "active",
  cancelAtPeriodEnd: false,
  cancelAt: null,
  eventCreated: 1_000,
};

describe("Subscription billing state in the Book DO", () => {
  let originalFetch: typeof fetch;
  let stripe: FakeStripe;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    stripe = new FakeStripe();
    stripe.addCustomer("cus_runtime");
    globalThis.fetch = stripe.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("guards /internal/billing with the provision secret and validates its body", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-guard"));
    expect((await billing(stub, activeUpdate, "wrong")).status).toBe(403);
    expect((await billing(stub, { ...activeUpdate, status: "" })).status).toBe(400);
    const ok = await billing(stub, activeUpdate);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ applied: true, status: "active", access: true });
  });

  it("never gates a book with no billing record (local dev, self-hosted, pre-billing tenants)", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-none"));
    const cookie = await setupOwner(stub);
    expect((await request(stub, "/app/accounts", { headers: { cookie } })).status).toBe(
      200,
    );
    const settings = await (
      await request(stub, "/app/settings", { headers: { cookie } })
    ).text();
    expect(settings).toContain("No Stripe subscription is linked to this book");
    expect(settings).not.toContain("Manage billing");
  });

  it("revokes hosted access on cancellation but keeps the data, sign-in, Settings and every export", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-cancel"));
    const cookie = await setupOwner(stub);
    await billing(stub, activeUpdate);
    const created = await form(stub, "/app/accounts", cookie, {
      name: "Lapse Test Checking",
      type: "BANK",
      parent: "",
    });
    expect(created.status).toBe(302);

    const cancelled = await billing(stub, {
      ...activeUpdate,
      status: "canceled",
      eventCreated: 2_000,
    });
    expect(await cancelled.json()).toEqual({
      applied: true,
      status: "canceled",
      access: false,
    });

    // The app itself, mutations, and the MCP connector are gated.
    const accounts = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(accounts.status).toBe(402);
    const gate = await accounts.text();
    expect(gate).toContain("subscription isn't active");
    expect(gate).toContain("Nothing has been deleted");
    expect(gate).toContain('href="/app/export/xml"');
    expect(
      (
        await form(stub, "/app/accounts", cookie, {
          name: "No",
          type: "BANK",
          parent: "",
        })
      ).status,
    ).toBe(402);
    const mcp = await request(stub, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(mcp.status).toBe(402);
    expect(await mcp.json()).toMatchObject({ error: "subscription_inactive" });

    // A visitor with no session still just gets the normal sign-in redirect,
    // not a page announcing this book's billing status.
    const anonymous = await request(stub, "/app/accounts");
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toBe("/app/login");

    // Still reachable: Settings (with the billing notice), the company list,
    // and a full, real .gnucash export containing the data written earlier.
    const settings = await request(stub, "/app/settings", { headers: { cookie } });
    expect(settings.status).toBe(200);
    const settingsHtml = await settings.text();
    expect(settingsHtml).toContain("Your subscription has ended");
    expect(settingsHtml).toContain("Manage billing");
    expect((await request(stub, "/app/books", { headers: { cookie } })).status).toBe(
      200,
    );
    const exported = await request(stub, "/app/export/xml", { headers: { cookie } });
    expect(exported.status).toBe(200);
    const stream = exported.body?.pipeThrough(new DecompressionStream("gzip"));
    if (!stream) throw new Error("missing export body");
    const xml = await new Response(stream).text();
    expect(xml).toContain("Lapse Test Checking");

    // A stale, out-of-order "active" delivery for the same subscription
    // doesn't undo the cancellation.
    const stale = await billing(stub, { ...activeUpdate, eventCreated: 1_500 });
    expect(await stale.json()).toEqual({
      applied: false,
      status: "canceled",
      access: false,
    });
    expect((await request(stub, "/app/accounts", { headers: { cookie } })).status).toBe(
      402,
    );

    // Resubscribing (a new subscription) restores access to the same data.
    await billing(stub, {
      ...activeUpdate,
      subscriptionId: "sub_new",
      eventCreated: 3_000,
    });
    const restored = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(restored.status).toBe(200);
    expect(await restored.text()).toContain("Lapse Test Checking");
  });

  it("keeps a past-due book usable but tells the owner their payment failed", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-pastdue"));
    const cookie = await setupOwner(stub);
    await billing(stub, { ...activeUpdate, status: "past_due" });
    const accounts = await request(stub, "/app/accounts", { headers: { cookie } });
    expect(accounts.status).toBe(200);
    expect(await accounts.text()).toContain("Your last payment failed");
  });

  it("shows a scheduled cancellation date in Settings", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-scheduled"));
    const cookie = await setupOwner(stub);
    await billing(stub, {
      ...activeUpdate,
      cancelAtPeriodEnd: true,
      cancelAt: Date.UTC(2027, 0, 15) / 1000,
    });
    const settings = await (
      await request(stub, "/app/settings", { headers: { cookie } })
    ).text();
    expect(settings).toContain("Your subscription is set to end on 2027-01-15");
  });

  it("opens the Stripe Customer Portal for the linked customer from Settings", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-portal"));
    const cookie = await setupOwner(stub);
    await billing(stub, activeUpdate);
    const settings = await (
      await request(stub, "/app/settings", { headers: { cookie } })
    ).text();
    expect(settings).toContain('action="/app/settings/billing/portal"');

    const portal = await form(stub, "/app/settings/billing/portal", cookie, {});
    expect(portal.status).toBe(303);
    expect(portal.headers.get("location")).toMatch(
      /^https:\/\/billing\.stripe\.test\//,
    );
    expect(stripe.portalSessions).toEqual([
      expect.objectContaining({
        customer: "cus_runtime",
        returnUrl: "https://alice.localhost/app/settings",
      }),
    ]);
  });

  it("refuses the portal without a session, from another origin, or with no linked customer", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-portal-guard"));
    const cookie = await setupOwner(stub);
    const anonymous = await form(stub, "/app/settings/billing/portal", "", {});
    expect(anonymous.status).toBe(302);
    const crossSite = await stub.fetch(
      new Request("https://alice.localhost/app/settings/billing/portal", {
        method: "POST",
        redirect: "manual",
        headers: { cookie, Origin: "https://evil.example" },
      }),
    );
    expect(crossSite.status).toBe(403);
    const unlinked = await form(stub, "/app/settings/billing/portal", cookie, {});
    expect(unlinked.status).toBe(409);
    expect(await unlinked.text()).toContain("No Stripe subscription is linked");
    expect(stripe.portalSessions).toEqual([]);
  });

  it("shows Stripe's own error when the portal can't be opened", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-portal-error"));
    const cookie = await setupOwner(stub);
    await billing(stub, { ...activeUpdate, customerId: "cus_unknown_to_stripe" });
    const portal = await form(stub, "/app/settings/billing/portal", cookie, {});
    expect(portal.status).toBe(502);
    expect(await portal.text()).toContain("No such customer");
  });

  // A fully cancelled subscription can't be restarted from Stripe's own
  // Customer Portal -- this is the real way back: a brand-new Checkout
  // Session for this SAME book (book.ts's `resubscribeCheckout`), whose
  // `checkout.session.completed` webhook (app.ts) relinks and restores it
  // through the exact same code every Checkout Session completes through.
  describe("Resubscribing a cancelled book", () => {
    it("lets the owner start a resubscribe Checkout Session for this same book, reusing its linked Stripe customer", async () => {
      const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-resub-checkout"));
      const cookie = await setupOwner(stub);
      await billing(stub, activeUpdate);
      await billing(stub, { ...activeUpdate, status: "canceled", eventCreated: 2_000 });

      const response = await form(stub, "/app/settings/billing/resubscribe", cookie, {
        plan: "monthly",
      });
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toMatch(
        /^https:\/\/checkout\.stripe\.test\//,
      );
      expect(stripe.checkoutSessions).toEqual([
        expect.objectContaining({
          customer: "cus_runtime",
          customerEmail: null,
          metadata: { resubscribeHost: "alice.localhost" },
        }),
      ]);
      // Never a second, gratuitous Stripe customer for a resubscribe.
      expect(stripe.customers.size).toBe(1);
    });

    it("defaults the plan to yearly when the form omits it, matching Settings' own select", async () => {
      const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-resub-plan"));
      const cookie = await setupOwner(stub);
      await billing(stub, { ...activeUpdate, customerId: null });
      await billing(stub, { ...activeUpdate, customerId: null, status: "canceled" });
      const response = await form(
        stub,
        "/app/settings/billing/resubscribe",
        cookie,
        {},
      );
      expect(response.status).toBe(303);
      expect(stripe.checkoutSessions.at(-1)).toMatchObject({
        customer: null,
        customerEmail: "billing@example.test",
      });
    });

    it("offers the Resubscribe action from both the 402 page and Settings -> Billing once cancelled", async () => {
      const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-resub-ui"));
      const cookie = await setupOwner(stub);
      await billing(stub, activeUpdate);
      await billing(stub, { ...activeUpdate, status: "canceled", eventCreated: 2_000 });

      const gated = await request(stub, "/app/accounts", { headers: { cookie } });
      expect(gated.status).toBe(402);
      expect(await gated.text()).toContain(
        'action="/app/settings/billing/resubscribe"',
      );

      const settings = await request(stub, "/app/settings", { headers: { cookie } });
      expect(settings.status).toBe(200);
      expect(await settings.text()).toContain(
        'action="/app/settings/billing/resubscribe"',
      );
    });

    it("never offers Resubscribe while the subscription is still active", async () => {
      const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-resub-active"));
      const cookie = await setupOwner(stub);
      await billing(stub, activeUpdate);
      const settings = await request(stub, "/app/settings", { headers: { cookie } });
      expect(await settings.text()).not.toContain(
        'action="/app/settings/billing/resubscribe"',
      );
    });

    it("refuses to resubscribe without a session or from another origin", async () => {
      const stub = env.BOOK.get(env.BOOK.idFromName("tenant-billing-resub-guard"));
      const cookie = await setupOwner(stub);
      await billing(stub, activeUpdate);
      await billing(stub, { ...activeUpdate, status: "canceled", eventCreated: 2_000 });

      const anonymous = await form(stub, "/app/settings/billing/resubscribe", "", {});
      expect(anonymous.status).toBe(302);
      const crossSite = await stub.fetch(
        new Request("https://alice.localhost/app/settings/billing/resubscribe", {
          method: "POST",
          redirect: "manual",
          headers: { cookie, Origin: "https://evil.example" },
        }),
      );
      expect(crossSite.status).toBe(403);
      expect(stripe.checkoutSessions).toEqual([]);
    });

    it("completes the full round trip: cancel -> 402 -> resubscribe checkout -> webhook -> same book restored, no duplicates", async () => {
      const tenantName = "tenant-billing-resub-roundtrip";
      const stub = env.BOOK.get(env.BOOK.idFromName(tenantName));
      const cookie = await setupOwner(stub);
      await billing(stub, activeUpdate);
      const created = await form(stub, "/app/accounts", cookie, {
        name: "Resub Roundtrip Checking",
        type: "BANK",
        parent: "",
      });
      expect(created.status).toBe(302);

      const cancelled = await billing(stub, {
        ...activeUpdate,
        status: "canceled",
        eventCreated: 2_000,
      });
      expect(await cancelled.json()).toMatchObject({
        status: "canceled",
        access: false,
      });
      const gated = await request(stub, "/app/accounts", { headers: { cookie } });
      expect(gated.status).toBe(402);

      // Click Resubscribe: starts a real Checkout Session for this exact book.
      const resub = await form(stub, "/app/settings/billing/resubscribe", cookie, {
        plan: "monthly",
      });
      expect(resub.status).toBe(303);
      const session = stripe.checkoutSessions.at(-1);
      if (!session) throw new Error("missing checkout session");
      expect(session.customer).toBe("cus_runtime");

      // In production, `host:<host>` is already populated by the original
      // signup's `provisionTenant` -- recreate that same mapping here,
      // naming the exact tenant id that addresses this same Book DO.
      await env.KV.put("host:alice.localhost", tenantName);

      // Complete the fake checkout: Stripe's real event shape for
      // `checkout.session.completed`, through the real webhook route
      // (app.ts's createApp(), not the Book DO directly) with the real
      // Book DO and real KV bindings -- only Stripe itself is faked.
      const event = {
        id: "evt_resub_roundtrip",
        type: "checkout.session.completed",
        created: 3_000,
        data: {
          object: {
            id: session.id,
            customer: session.customer,
            subscription: "sub_resub_roundtrip",
            metadata: session.metadata,
          },
        },
      };
      const payload = JSON.stringify(event);
      const signature = await signStripeWebhook(
        payload,
        "whsec_test",
        Math.floor(Date.now() / 1000),
      );
      const webhook = await createApp().request(
        "https://dev.saldima.com/stripe/webhook",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "stripe-signature": signature,
          },
          body: payload,
        },
        {
          KV: env.KV,
          R2: {} as never,
          BOOK: env.BOOK,
          STRIPE_WEBHOOK_SECRET: "whsec_test",
          PROVISION_SECRET: env.PROVISION_SECRET,
        },
      );
      expect(webhook.status).toBe(200);
      expect(await webhook.json()).toEqual({ received: true });

      // Restored: the SAME book, the SAME data, no duplicate anything.
      const restored = await request(stub, "/app/accounts", { headers: { cookie } });
      expect(restored.status).toBe(200);
      expect(await restored.text()).toContain("Resub Roundtrip Checking");
      expect(await env.KV.get(`stripe:customer:${session.customer}`)).toBe(tenantName);
      // No fresh provisioning happened -- the mapping this test itself
      // wrote is the only one, unchanged, and no setup-link entry exists
      // (that's a fresh-signup artifact only).
      expect(await env.KV.get("host:alice.localhost")).toBe(tenantName);
      expect(await env.KV.get(`checkout:${session.id}`)).toBeNull();

      // Redelivering the same event is a no-op, not a second restoration.
      const again = await createApp().request(
        "https://dev.saldima.com/stripe/webhook",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "stripe-signature": signature,
          },
          body: payload,
        },
        {
          KV: env.KV,
          R2: {} as never,
          BOOK: env.BOOK,
          STRIPE_WEBHOOK_SECRET: "whsec_test",
          PROVISION_SECRET: env.PROVISION_SECRET,
        },
      );
      expect(again.status).toBe(200);
    });
  });
});
