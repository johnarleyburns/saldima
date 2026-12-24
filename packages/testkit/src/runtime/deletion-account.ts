// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";

import { tenantGatewayClientId } from "../../../../apps/web/src/mcp-gateway-shared.ts";
import type { KvNamespaceLike } from "../../../../apps/web/src/ports/cloudflare-kv.ts";
import { epochMs } from "../../../../apps/web/src/time/system-clock.ts";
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
export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] };
}

export const PASSWORD = "correct horse battery staple";

/** A signed-in owner with an app connection, a mailbox and a stand-in Stripe. */
export async function account(
  name: string,
  flag = "on",
  tenantId = `tenant-${name}`,
  more: object = {},
) {
  const host = `${name}.saldima.com`;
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
      ...more,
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
  const { cookie } = await setUpVerifiedOwnerWithSecret(stub, email, epochMs(), host);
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

export type Account = Awaited<ReturnType<typeof account>>;
export const askToDelete = (t: Account, confirm = "DELETE", password = PASSWORD) =>
  t.form("/app/settings/delete-account", { confirm, password });
