// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../../../../apps/web/src/app.ts";
import { readAppleBilling } from "../../../../apps/web/src/data-access/billing-apple.ts";
import { tenantGatewayClientId } from "../../../../apps/web/src/mcp-gateway-shared.ts";
import type { KvNamespaceLike } from "../../../../apps/web/src/ports/cloudflare-kv.ts";
import { expectMatchesContract } from "../companion-contract.ts";
import { type FakeSubscription, fakeAppStore, unsignedJws } from "../fake-app-store.ts";
import { request, setupTenant } from "./bank-helpers.ts";
import { mcpClient } from "./mcp-client.ts";

interface NamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}
declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: NamespaceLike;
    KV: KvNamespaceLike;
    PROVISION_SECRET: string;
  }
}

type Sql = Parameters<typeof readAppleBilling>[0];
type Info = Record<string, unknown> & { access: boolean; app_account_token: string };
const DAY = 24 * 60 * 60 * 1000;
const APP = tenantGatewayClientId("saldima-ios");
let apple: Awaited<ReturnType<typeof fakeAppStore>>;

beforeEach(async () => {
  apple = await fakeAppStore(Date.now);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

/** A disposable book that needs paying for, with the App Store switched on. */
async function book(name: string, options: { flag?: string; free?: boolean } = {}) {
  const tenantId = `tenant-${name}`;
  const stub = env.BOOK.get(env.BOOK.idFromName(tenantId));
  const inside = <T>(run: (sql: Sql, instance: { env: object }) => T): Promise<T> =>
    runInDurableObject(stub as never, (instance: unknown, state: unknown) =>
      run((state as { storage: { sql: Sql } }).storage.sql, instance as never),
    ) as Promise<T>;
  await inside((_sql, instance) => {
    instance.env = {
      ...instance.env,
      ...apple.env,
      FETCH: apple.fetch,
      APPLE_BILLING: options.flag ?? "on",
      STRIPE_SECRET_KEY: "sk_test",
      STRIPE_PRICE_MONTHLY: "price_m",
      STRIPE_PRICE_YEARLY: "price_y",
    };
  });
  const { cookie } = await setupTenant(stub, Date.now());
  await env.KV.put(`tenant:${tenantId}`, JSON.stringify({ name }));
  if (!options.free) {
    await inside((sql) => {
      sql.exec(
        `INSERT INTO gcw_billing_apple
           (id, status, will_renew, app_account_token, updated_at, tenant_id)
         VALUES (1, 'pending', 0, '${crypto.randomUUID()}', '2026-01-01', '${tenantId}')`,
      );
    });
  }
  const userId = await inside((sql) =>
    String(sql.exec("SELECT id FROM gcw_users").toArray()[0]?.id),
  );
  const internal = (path: string, body: object, bearer = env.PROVISION_SECRET) =>
    request(stub, path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const { access_token: token } = (await (
    await internal("/internal/mcp-gateway/issue-token", {
      userId,
      clientId: APP,
      scope: "mcp",
    })
  ).json()) as { access_token: string };
  const app = mcpClient(stub, token);
  return {
    tenantId,
    inside,
    internal,
    app,
    token,
    stub,
    info: async () => (await app.ok("get_subscription")) as Info,
    redeem: (id: string) => app.ok("redeem_app_store_purchase", { transaction_id: id }),
    refused: async (id: string) =>
      (await app.refused("redeem_app_store_purchase", { transaction_id: id })).code,
    status: async () =>
      (await request(stub, "/app/accounts", { headers: { cookie } })).status,
    settings: async () =>
      (await request(stub, "/app/settings", { headers: { cookie } })).text(),
    post: (path: string) =>
      request(stub, path, {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: "plan=yearly",
      }),
    log: () =>
      inside((_sql, book) =>
        (book as unknown as { sql: Sql }).sql
          .exec(
            "SELECT description FROM gcw_audit_log WHERE action = 'update_subscription'",
          )
          .toArray()
          .map((row) => String(row.description)),
      ),
    stripe: (status: string) =>
      internal("/internal/billing", {
        customerId: `cus_${name}`,
        subscriptionId: `sub_${name}`,
        status,
        cancelAtPeriodEnd: false,
        cancelAt: null,
        eventCreated: status === "canceled" ? 2_000 : 1_000,
      }),
  };
}

let nextId = 3_000_000_000;
/** A purchase Apple knows about, made for `token`. */
function bought(token: string, more: Partial<FakeSubscription> = {}): FakeSubscription {
  nextId += 10;
  const subscription = {
    originalTransactionId: String(nextId),
    transactionIds: [String(nextId + 1)],
    status: 1,
    expiresDate: Date.now() + 365 * DAY,
    appAccountToken: token.toUpperCase(),
    ...more,
  };
  apple.set(subscription);
  return subscription;
}

const site = createApp();
const notify = (id: unknown, flag = "on") =>
  site.request(
    "https://saldima.com/apple/notifications",
    {
      method: "POST",
      body: JSON.stringify({
        signedPayload: unsignedJws({
          notificationType: "DID_RENEW",
          data: { signedTransactionInfo: unsignedJws({ originalTransactionId: id }) },
        }),
      }),
    },
    { ...env, APPLE_BILLING: flag } as never,
  );

describe("redeeming a purchase", () => {
  it("unlocks the book, and doing it again is harmless", async () => {
    const t = await book("ap-redeem");
    const before = await t.info();
    expectMatchesContract("get_subscription", before);
    expect(before).toMatchObject({ access: false, source: "none", status: "pending" });
    expect(await t.status()).toBe(402);

    const { transactionIds = [], originalTransactionId } = bought(
      before.app_account_token,
      { environment: "Sandbox" },
    );
    const after = await t.redeem(transactionIds[0] ?? "");
    expectMatchesContract("redeem_app_store_purchase", after);
    expect(after).toMatchObject({
      access: true,
      source: "apple",
      status: "active",
      will_renew: true,
      manage: "apple",
      app_account_token: before.app_account_token,
    });
    expect(await t.status()).toBe(200);
    expect(await t.redeem(originalTransactionId)).toEqual(after);
    const log = await t.log();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(/is active \(\d{4}-\d\d-\d\d, test purchase\)/);
    expect(await env.KV.get(`apple:otid:${originalTransactionId}`)).toBe(t.tenantId);
  });

  it("believes Apple, not the phone", async () => {
    const t = await book("ap-believe");
    const { app_account_token: token } = await t.info();
    expect(await t.refused("424242")).toBe("purchase_not_found");
    const ended = bought(token, { status: 2, expiresDate: Date.now() - DAY });
    expect(await t.redeem(ended.originalTransactionId)).toMatchObject({
      access: false,
      status: "expired",
      source: "apple",
    });
    apple.fault.reply = async () => new Response("", { status: 503 });
    expect(await t.refused(ended.originalTransactionId)).toBe("apple_unreachable");
    expect(await t.status()).toBe(402);
  });

  it("refuses someone else's, until that account is gone", async () => {
    const owner = await book("ap-owner");
    const other = await book("ap-other");
    const { originalTransactionId: id } = bought(
      (await owner.info()).app_account_token,
    );
    await owner.redeem(id);
    expect(await other.refused(id)).toBe("purchase_belongs_elsewhere");
    expect((await other.info()).access).toBe(false);

    await env.KV.delete(`tenant:${owner.tenantId}`);
    expect(await other.redeem(id)).toMatchObject({ access: true, source: "apple" });
    expect(await env.KV.get(`apple:otid:${id}`)).toBe(other.tenantId);
  });

  it("gives a purchase back to the account it was made for", async () => {
    const owner = await book("ap-rightful");
    const taker = await book("ap-taker");
    const { originalTransactionId: id } = bought(
      (await owner.info()).app_account_token,
    );
    // The owner's phone never reported it, and someone else did.
    expect((await taker.redeem(id)).access).toBe(true);
    expect((await owner.redeem(id)).access).toBe(true);
    await taker.internal("/internal/apple/refresh", {
      originalTransactionId: id,
      tenantId: taker.tenantId,
    });
    expect(await taker.info()).toMatchObject({ access: false, status: "revoked" });
    expect((await owner.info()).access).toBe(true);
  });

  it("never closes a book that is free to use", async () => {
    const t = await book("ap-free", { free: true });
    const info = await t.info();
    expectMatchesContract("get_subscription", info);
    expect(info).toMatchObject({ access: true, source: "ungated", manage: null });
    expect(info.app_account_token).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect((await t.info()).app_account_token).toBe(info.app_account_token);
    const { originalTransactionId } = bought(info.app_account_token);
    expect(await t.refused(originalTransactionId)).toBe("conflict");
    expect(await t.inside(readAppleBilling)).toBeNull();
    expect(await t.status()).toBe(200);
  });

  it("is hidden while switched off", async () => {
    const t = await book("ap-off", { flag: "off" });
    const reply = await request(t.stub, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${t.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_subscription", arguments: {} },
      }),
    });
    expect(await reply.text()).toContain("Unknown tool");
    expect((await notify("1", "off")).status).toBe(404);
  });
});

describe("Apple's notices", () => {
  it("make the book ask Apple, whose answer is what counts", async () => {
    const t = await book("ap-notice");
    const purchase = bought((await t.info()).app_account_token);
    const { originalTransactionId: id } = purchase;
    await t.redeem(id);
    const becomes = async (change: Partial<FakeSubscription>) => {
      apple.set({ ...purchase, ...change });
      expect((await notify(id)).status).toBe(200);
      return t.info();
    };
    const later = Date.now() + 700 * DAY;
    expect(await becomes({ expiresDate: later })).toMatchObject({
      access: true,
      renews_at: new Date(later).toISOString(),
    });
    expect(
      await becomes({ status: 4, gracePeriodExpiresDate: Date.now() + 5 * DAY }),
    ).toMatchObject({ access: true, status: "grace" });
    expect(await becomes({ status: 3 })).toMatchObject({
      access: false,
      status: "retry",
    });
    expect(await becomes({ status: 2 })).toMatchObject({
      access: false,
      status: "expired",
    });
    expect(await becomes({ status: 1 })).toMatchObject({ access: true });
    expect(await becomes({ status: 5 })).toMatchObject({
      access: false,
      status: "revoked",
    });
    expect(await t.status()).toBe(402);
  });

  it("change nothing when forged, unknown or unreadable", async () => {
    const t = await book("ap-forged");
    const { originalTransactionId: id } = bought((await t.info()).app_account_token);
    await t.redeem(id);
    const before = await t.info();
    expect((await notify(id)).status).toBe(200);
    expect(await t.info()).toEqual(before);
    const asked = apple.calls.length;
    for (const unknown of ["999999", "../x", 5, undefined]) {
      expect((await notify(unknown)).status).toBe(200);
    }
    for (const body of ["", "nonsense", "[]", "null", '{"signedPayload":"a.b.c"}']) {
      const reply = await site.request(
        "https://saldima.com/apple/notifications",
        { method: "POST", body },
        { ...env, APPLE_BILLING: "on" } as never,
      );
      expect(reply.status, body).toBe(200);
    }
    expect(apple.calls).toHaveLength(asked);
    const guess = { originalTransactionId: id, tenantId: t.tenantId };
    expect((await t.internal("/internal/apple/refresh", guess, "wrong")).status).toBe(
      403,
    );
  });

  it("are asked for again when Apple is down, and limited when repeated", async () => {
    const t = await book("ap-repeat");
    const { originalTransactionId: id } = bought((await t.info()).app_account_token);
    await t.redeem(id);
    apple.fault.reply = async () => new Response("", { status: 500 });
    expect((await notify(id)).status).toBe(503);
    expect((await t.info()).access).toBe(true);
    apple.fault.reply = null;
    const answers = [];
    for (let count = 0; count < 25; count += 1) answers.push((await notify(id)).status);
    expect(answers.filter((status) => status === 200)).toHaveLength(19);
    expect(answers.at(-1)).toBe(429);
  });
});

describe("a notice that never came", () => {
  it("is made up for once the paid period has passed", async () => {
    const t = await book("ap-missed");
    const purchase = bought((await t.info()).app_account_token);
    await t.redeem(purchase.originalTransactionId);
    const age = (expired: number, checked: number) =>
      t.inside((sql) => {
        sql.exec(
          "UPDATE gcw_billing_apple SET status = 'active', expires_at = ?, updated_at = ?",
          new Date(Date.now() - expired).toISOString(),
          new Date(Date.now() - checked).toISOString(),
        );
      });
    const asks = async (run: () => Promise<unknown>) => {
      const before = apple.calls.length;
      await run();
      return apple.calls.length - before;
    };
    // Renewed at Apple: the next visit finds out, and only that one asks.
    await age(DAY / 24, 2 * DAY);
    expect(await asks(t.status)).toBe(1);
    expect(await asks(t.status)).toBe(0);
    expect((await t.info()).access).toBe(true);

    // Ended at Apple.
    apple.set({ ...purchase, status: 2 });
    await age(DAY / 24, 2 * DAY);
    expect(await t.status()).toBe(402);

    // Apple silent: open for three days past the end, then closed.
    apple.fault.reply = async () => new Response("", { status: 500 });
    await age(2 * DAY, 2 * DAY);
    expect(await t.status()).toBe(200);
    await age(4 * DAY, 2 * DAY);
    expect(await t.status()).toBe(402);
    expect((await t.info()).status).toBe("expired");
  });
});

describe("Settings", () => {
  it("shows Apple's customers Apple's page, never Stripe's", async () => {
    const t = await book("ap-settings");
    expect(await t.settings()).toContain("This book needs a subscription");
    const { originalTransactionId: id } = bought((await t.info()).app_account_token);
    await t.redeem(id);
    const page = await t.settings();
    expect(page).toContain("Billed by Apple");
    expect(page).toContain("https://apps.apple.com/account/subscriptions");
    expect(page).not.toContain("/app/settings/billing/");
    // Nor can they start paying twice.
    const second = await t.post("/app/settings/billing/resubscribe");
    expect(second.status).toBe(409);
    expect(await second.text()).toContain("already have a subscription");
  });

  it("shows card customers Stripe, and warns anyone paying twice", async () => {
    const t = await book("ap-card");
    await t.stripe("active");
    const card = await t.settings();
    expect(card).toContain("/app/settings/billing/portal");
    expect(card).not.toContain("Billed by Apple");
    expect(await t.info()).toMatchObject({ source: "stripe", manage: "web" });

    const { originalTransactionId: id } = bought((await t.info()).app_account_token);
    await t.redeem(id);
    const both = await t.settings();
    expect(both).toContain("you are paying twice");
    expect(both).toContain("/app/settings/billing/portal");

    await t.stripe("canceled");
    const appleOnly = await t.settings();
    expect(appleOnly).toContain("Billed by Apple");
    expect(appleOnly).not.toContain("subscription has ended");
    expect(await t.status()).toBe(200);
  });
});
