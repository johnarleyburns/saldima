// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { FakeStripe } from "@saldima/testkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";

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

function billing(stub: Stub, body: unknown, secret = "test-provision-secret") {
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
});
