// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  APPLE_STATUSES,
  type AppleStatus,
} from "../../../../apps/web/src/apple-billing.ts";
import {
  readAppleBilling,
  writeAppleBilling,
} from "../../../../apps/web/src/data-access/billing-apple.ts";
import { tenantGatewayClientId } from "../../../../apps/web/src/mcp-gateway-shared.ts";
import { request, setupTenant } from "./bank-helpers.ts";
import { mcpClient } from "./mcp-client.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
    PROVISION_SECRET: string;
  }
}

type Sql = Parameters<typeof readAppleBilling>[0];
const APP = tenantGatewayClientId("saldima-ios");
const OTHER = tenantGatewayClientId("some-assistant");

async function book(name: string) {
  const stub = env.BOOK.get(env.BOOK.idFromName(name));
  const { cookie } = await setupTenant(stub, Date.now());
  const withSql = <T>(run: (sql: Sql) => T): Promise<T> =>
    runInDurableObject(
      stub as unknown as Parameters<typeof runInDurableObject>[0],
      (_instance: unknown, state: unknown) =>
        run((state as { storage: { sql: Sql } }).storage.sql),
    ) as Promise<T>;
  const internal = (path: string, body: object) =>
    request(stub, path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.PROVISION_SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const userId = await withSql((sql) =>
    String(sql.exec("SELECT id FROM gcw_users").toArray()[0]?.id),
  );
  const issue = async (clientId: string) =>
    (await (
      await internal("/internal/mcp-gateway/issue-token", {
        userId,
        clientId,
        clientName: "Test client",
        scope: "mcp",
      })
    ).json()) as { access_token: string; refresh_token: string };
  const token = (path: string, values: Record<string, string>) =>
    request(stub, path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(values),
    });
  return {
    stub,
    cookie,
    withSql,
    issue,
    token,
    refresh: (refreshToken: string, clientId: string) =>
      token("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }),
    rpc: (accessToken: string, method: string) =>
      request(stub, "/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
      }),
    page: (path: string) => request(stub, path, { headers: { cookie } }),
    apple: (status: AppleStatus) =>
      withSql((sql) =>
        writeAppleBilling(
          sql,
          {
            originalTransactionId: status === "pending" ? null : "2000000123",
            productId: status === "pending" ? null : "guru.parso.saldima.monthly",
            status,
            expiresAt: "2099-02-01T00:00:00.000Z",
            willRenew: true,
            environment: "Sandbox",
            appAccountToken: "5f0c1f0e-0000-4000-8000-000000000001",
          },
          "2026-01-01T00:00:00.000Z",
        ),
      ),
    stripe: (status: string, eventCreated: number) =>
      internal("/internal/billing", {
        customerId: "cus_two_sources",
        subscriptionId: `sub_${eventCreated}`,
        status,
        cancelAtPeriodEnd: false,
        cancelAt: null,
        eventCreated,
      }),
  };
}

describe("two ways to pay", () => {
  it("opens the website for either one, and only for them", async () => {
    const t = await book("tenant-two-sources");
    const accounts = async () => (await t.page("/app/accounts")).status;
    expect(await accounts()).toBe(200);
    for (const status of APPLE_STATUSES) {
      await t.apple(status);
      const open = status === "active" || status === "grace";
      expect(await accounts(), status).toBe(open ? 200 : 402);
    }
    await t.apple("pending");
    const refused = await (await t.page("/app/accounts")).text();
    expect(refused).not.toContain("Stripe reports");
    expect(refused).toContain("Nothing has been deleted");
    expect((await t.page("/app/export/xml")).status).toBe(200);

    await t.stripe("active", 1_000);
    expect(await accounts()).toBe(200);
    await t.stripe("canceled", 2_000);
    expect(await accounts()).toBe(402);
    await t.apple("active");
    const paidByApple = await t.page("/app/accounts");
    expect(paidByApple.status).toBe(200);
    expect(await paidByApple.text()).not.toContain("subscription isn't active");
  });

  it("closes the book for a status this version does not know", async () => {
    const t = await book("tenant-unknown-apple-status");
    await t.apple("active");
    await t.withSql((sql) => {
      sql.exec("UPDATE gcw_billing_apple SET status = 'something_new'");
    });
    expect(await t.withSql(readAppleBilling)).toMatchObject({
      status: "expired",
      willRenew: true,
      environment: "Sandbox",
    });
    expect((await t.page("/app/accounts")).status).toBe(402);
  });
});

describe("an unpaid book", () => {
  it("lets the iPhone app connect, refresh and sign out, but use nothing", async () => {
    const t = await book("tenant-unpaid-app");
    await t.apple("pending");
    const tokens = await t.issue(APP);
    expect((await t.rpc(tokens.access_token, "tools/list")).status).toBe(200);
    const app = mcpClient(t.stub, tokens.access_token);
    for (const [tool, args] of [
      ["get_overview", {}],
      ["list_books", {}],
      ["create_receipt", {}],
    ] as const) {
      expect(await app.refused(tool, args), tool).toMatchObject({
        code: "subscription_required",
      });
    }

    const refreshed = await t.refresh(tokens.refresh_token, APP);
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as { access_token: string };
    await t.apple("active");
    expect(await mcpClient(t.stub, next.access_token).ok("get_overview")).toBeTruthy();

    await t.apple("expired");
    const out = await t.token("/oauth/revoke", {
      token: next.access_token,
      client_id: APP,
    });
    expect(out.status).toBe(200);
    expect((await t.rpc(next.access_token, "ping")).status).toBe(401);
  });

  it("still answers 402 to every other client, whatever it claims to be", async () => {
    const t = await book("tenant-unpaid-other");
    const other = await t.issue(OTHER);
    await t.apple("expired");
    expect((await t.rpc(other.access_token, "tools/list")).status).toBe(402);
    expect((await t.rpc("not-a-token", "tools/list")).status).toBe(401);
    expect((await t.refresh(other.refresh_token, OTHER)).status).toBe(402);
    // Naming the app's client id does not help with somebody else's token.
    expect((await t.refresh(other.refresh_token, APP)).status).toBe(400);
    // The refused calls did not cost the client its sign-in.
    await t.apple("active");
    expect((await t.rpc(other.access_token, "tools/list")).status).toBe(200);
    expect((await t.refresh(other.refresh_token, OTHER)).status).toBe(200);
  });
});
