// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDeletionFollowUps } from "../../../../apps/web/src/backup-schedule.ts";
import { tenantGatewayClientId } from "../../../../apps/web/src/mcp-gateway-shared.ts";
import type { KvNamespaceLike } from "../../../../apps/web/src/ports/cloudflare-kv.ts";
import { readBookXmlText } from "../../../../packages/gnucash/src/index.ts";
import { expectMatchesContract } from "../companion-contract.ts";
import { mcpClient } from "./mcp-client.ts";
import { request, setUpVerifiedOwnerWithSecret } from "./mcp-oauth-helpers.ts";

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
interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] };
}

const PASSWORD = "correct horse battery staple";
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));
afterEach(() => vi.restoreAllMocks());

/** A signed-in owner with an app connection, a mailbox and a stand-in Stripe. */
async function account(name: string, flag = "on") {
  const host = `${name}.saldima.com`;
  const tenantId = `tenant-${name}`;
  const email = `${name}@example.test`;
  const stub = env.BOOK.get(env.BOOK.idFromName(tenantId));
  const mail: Array<{ to: string; subject: string; text: string }> = [];
  const stripe: string[] = [];
  const fault = { mail: false, stripe: 0 };
  const inside = <T>(run: (sql: SqlLike, instance: { env: object }) => T): Promise<T> =>
    runInDurableObject(stub as never, (instance: unknown, state: unknown) =>
      run((state as { storage: { sql: SqlLike } }).storage.sql, instance as never),
    ) as Promise<T>;
  await inside((_sql, instance) => {
    instance.env = {
      ...instance.env,
      ACCOUNT_DELETION: flag,
      STRIPE_SECRET_KEY: "sk_test",
      APP_ORIGIN: "https://saldima.com",
      EMAIL: {
        send: async (message: (typeof mail)[number]) => {
          if (fault.mail) throw new Error("smtp down");
          mail.push(message);
        },
      },
      FETCH: async (url: string, init?: RequestInit) => {
        stripe.push(`${init?.method ?? "GET"} ${url}`);
        return new Response("{}", { status: fault.stripe || 200 });
      },
    };
  });
  await env.KV.put(`host:${host}`, tenantId);
  await env.KV.put(`tenant:${tenantId}`, JSON.stringify({ name, host, email }));
  const { cookie } = await setUpVerifiedOwnerWithSecret(stub, email, Date.now(), host);
  const send = (path: string, init: RequestInit = {}) =>
    request(stub, path, init, host);
  const internal = (path: string, body: object) =>
    send(path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.PROVISION_SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const userId = await inside((sql) =>
    String((sql.exec("SELECT id FROM gcw_users").toArray()[0] as { id: string }).id),
  );
  const { access_token: token } = (await (
    await internal("/internal/mcp-gateway/issue-token", {
      userId,
      clientId: tenantGatewayClientId("saldima-ios"),
      scope: "mcp",
    })
  ).json()) as { access_token: string };
  const form = (path: string, values: Record<string, string>, headers = {}) =>
    send(path, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(values),
    });
  return {
    host,
    tenantId,
    email,
    mail,
    stripe,
    fault,
    inside,
    send,
    internal,
    form,
    app: mcpClient(
      {
        fetch: (sent: Request) =>
          stub.fetch(
            new Request(sent.url.replace(/^https?:\/\/[^/]+/, `https://${host}`), sent),
          ),
      },
      token,
    ),
    page: (path: string) => send(path, { headers: { cookie } }),
    ping: async () =>
      (
        await send("/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        })
      ).status,
    undoLink: () =>
      /\/app\/account\/undo\?token=(\S+)/.exec(mail.at(-1)?.text ?? "")?.[1] ?? "",
    /** Everything the owner has, to prove a request removes none of it. */
    contents: () =>
      inside((sql) =>
        [
          "SELECT * FROM gcw_users",
          "SELECT * FROM gcw_books",
          "SELECT kind FROM gcw_credentials",
        ].map((query) => sql.exec(query).toArray()),
      ),
  };
}

type Account = Awaited<ReturnType<typeof account>>;
const askToDelete = (t: Account, confirm = "DELETE", password = PASSWORD) =>
  t.form("/app/settings/delete-account", { confirm, password });

describe("the export link", () => {
  it("downloads the whole book once, without a subscription", async () => {
    const t = await account("del-export");
    await t.inside((sql) =>
      sql.exec(
        `INSERT INTO gcw_billing_apple (id, status, will_renew, app_account_token, updated_at)
         VALUES (1, 'expired', 0, 'x', '2026-01-01')`,
      ),
    );
    const link = (await t.app.ok("create_export_link")) as {
      url: string;
      filename: string;
    };
    expectMatchesContract("create_export_link", link);
    const { origin, pathname } = new URL(link.url);
    expect(origin).toBe(`https://${t.host}`);
    expect((await t.send(pathname, { method: "HEAD" })).status).toBe(405);
    const file = await t.send(pathname);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toContain(link.filename);
    const xml = await readBookXmlText(new Uint8Array(await file.arrayBuffer()));
    expect(xml).toContain("<gnc-v2");
    expect((await t.send(pathname)).status).toBe(404);

    const { url } = (await t.app.ok("create_export_link")) as { url: string };
    await t.inside((sql) =>
      sql.exec("UPDATE gcw_export_links SET expires_at = '2026-01-01T00:00:00.000Z'"),
    );
    expect((await t.send(new URL(url).pathname)).status).toBe(404);
    expect((await t.send("/app/export/once/guess")).status).toBe(404);
  });
});

describe("asking to delete the account", () => {
  it("ends every way in, removes nothing, and can be undone", async () => {
    const t = await account("del-whole");
    const before = await t.contents();
    expect(await t.ping()).toBe(200);
    const done = await t.app.ok("delete_saldima_account", { confirm: "DELETE" });
    expectMatchesContract("delete_saldima_account", done);
    const { purge_after: purgeAfter } = done as { purge_after: string };
    expect(Date.parse(purgeAfter) - Date.now()).toBeGreaterThan(7 * DAY - 60_000);

    expect(await t.ping()).toBe(401);
    const closed = await t.page("/app/accounts");
    expect(closed.status).toBe(410);
    expect(await closed.text()).toContain("This account is being deleted");
    for (const path of ["/app/login", "/app/login/forgot", "/app/export/xml"]) {
      expect((await t.page(path)).status, path).toBe(410);
    }
    const signIn = await t.internal("/internal/mcp-gateway/authenticate", {
      email: t.email,
      password: PASSWORD,
      totpCode: "000000",
    });
    expect(signIn.status).toBe(401);
    const recover = { email: t.email };
    expect((await t.internal("/internal/passkey/recover-check", recover)).status).toBe(
      401,
    );

    expect(t.mail).toHaveLength(1);
    expect(t.mail[0]).toMatchObject({ to: t.email });
    expect(t.mail[0]?.text).toContain(`https://${t.host}/app/account/undo?token=`);
    // The marker is not proof of anything by itself, and a guess undoes nothing.
    expect(await env.KV.get(`deletion:${t.tenantId}`)).toContain(t.host);
    expect((await t.form("/app/account/undo", { token: "guess" })).status).toBe(400);
    expect((await t.page("/app/accounts")).status).toBe(410);

    const link = t.undoLink();
    expect(await (await t.send(`/app/account/undo?token=${link}`)).text()).toContain(
      "Keep my account",
    );
    // Opening the page is not enough, since mail programs open links by themselves.
    expect((await t.page("/app/accounts")).status).toBe(410);
    const other = { Origin: "https://evil.example" };
    expect((await t.form("/app/account/undo", { token: link }, other)).status).toBe(
      403,
    );
    expect(await (await t.form("/app/account/undo", { token: link })).text()).toContain(
      "Your account is back",
    );
    expect((await t.send("/app/login")).status).toBe(200);
    expect(await t.contents()).toEqual(before);
    expect(await env.KV.get(`deletion:${t.tenantId}`)).toBeNull();
    // The old session and token stay ended.
    expect((await t.page("/app/accounts")).status).toBe(302);
    expect(await t.ping()).toBe(401);
  });

  it("needs the word, the password and our own page", async () => {
    const t = await account("del-guard");
    expect(await (await t.page("/app/settings")).text()).toContain("Delete account");
    for (const refused of [
      await askToDelete(t, "delete"),
      await askToDelete(t, "DELETE", "wrong"),
    ]) {
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain("Your account was not deleted");
    }
    const values = { confirm: "DELETE", password: PASSWORD };
    const from = (headers: object) =>
      t.form("/app/settings/delete-account", values, headers);
    expect((await from({ Origin: "https://evil.example" })).status).toBe(403);
    expect((await from({ cookie: "" })).headers.get("location")).toBe("/app/login");
    expect(await t.ping()).toBe(200);
    expect(await t.app.refused("delete_saldima_account", {})).toMatchObject({
      code: "invalid_argument",
    });
    expect((await askToDelete(t)).status).toBe(302);
    expect(await t.ping()).toBe(401);
  });

  it("is not there while switched off", async () => {
    const t = await account("del-off", "off");
    expect(await (await t.page("/app/settings")).text()).not.toContain(
      "Delete account",
    );
    expect((await askToDelete(t)).status).toBe(404);
    expect(await t.ping()).toBe(200);
  });

  it("refuses an undo once the wait is over", async () => {
    const t = await account("del-late");
    await askToDelete(t);
    await t.inside((sql) =>
      sql.exec(
        "UPDATE gcw_account_deletion SET purge_after = '2026-01-01T00:00:00.000Z'",
      ),
    );
    expect((await t.form("/app/account/undo", { token: t.undoLink() })).status).toBe(
      400,
    );
  });
});

describe("what it asks of others", () => {
  const paying = (t: Account) =>
    t.internal("/internal/billing", {
      customerId: "cus_d",
      subscriptionId: "sub_d",
      status: "active",
      cancelAtPeriodEnd: false,
      cancelAt: null,
      eventCreated: 1_000,
    });
  const DELETE = "DELETE https://api.stripe.com/v1/subscriptions/sub_d";

  it("ends a card subscription at once, and still hears from Stripe", async () => {
    const t = await account("del-stripe");
    await paying(t);
    await askToDelete(t);
    expect(t.stripe).toEqual([DELETE]);
    expect((await paying(t)).status).toBe(200);
  });

  it("tries again daily until the email and the cancellation work", async () => {
    const t = await account("del-retry");
    await paying(t);
    t.fault.mail = true;
    t.fault.stripe = 500;
    expect((await askToDelete(t)).status).toBe(302);
    expect((await t.page("/app/accounts")).status).toBe(410);
    const daily = () => runDeletionFollowUps(env as never);
    await daily();
    expect(t.stripe).toEqual([DELETE, DELETE]);
    expect(t.mail).toEqual([]);
    t.fault.mail = false;
    t.fault.stripe = 0;
    await daily();
    await daily();
    expect(t.stripe).toHaveLength(3);
    expect(t.mail).toHaveLength(1);
    expect(t.mail[0]?.text).toContain(`https://${t.host}/app/account/undo?token=`);
    const undone = await t.form("/app/account/undo", { token: t.undoLink() });
    expect(undone.status).toBe(200);
  });

  it("clears a marker left behind by an undo", async () => {
    const t = await account("del-marker");
    await env.KV.put(`deletion:${t.tenantId}`, "{}");
    await runDeletionFollowUps(env as never);
    expect(await env.KV.get(`deletion:${t.tenantId}`)).toBeNull();
    expect((await t.page("/app/accounts")).status).toBe(200);
  });

  it("says when only the customer can stop Apple's bill", async () => {
    const t = await account("del-apple");
    await t.inside((sql) =>
      sql.exec(
        `INSERT INTO gcw_billing_apple
           (id, original_transaction_id, status, expires_at, will_renew, app_account_token, updated_at)
         VALUES (1, '5', 'active', '2099-01-01T00:00:00.000Z', 1, 'x', '2026-01-01')`,
      ),
    );
    expect(await (await t.page("/app/settings")).text()).toContain("Cancel with Apple");
    expect(
      await t.app.ok("delete_saldima_account", { confirm: "DELETE" }),
    ).toMatchObject({ apple_subscription_active: true });
    expect(t.mail[0]?.text).toContain("apps.apple.com/account/subscriptions");
    expect(t.stripe).toEqual([]);
  });
});
