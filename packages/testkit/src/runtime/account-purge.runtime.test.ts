// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDeletionFollowUps } from "../../../../apps/web/src/backup-schedule.ts";
import { hostClaimer, randomTenantId } from "../../../../apps/web/src/provision.ts";
import {
  type Account,
  account,
  askToDelete,
  type SqlLike,
} from "./deletion-account.ts";

/** Stands in for the separate backup bucket. */
const BACKUPS = "test-backups/";
interface Bucket {
  put(key: string, value: Uint8Array): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: Array<{ key: string }>;
    truncated: boolean;
    cursor?: string;
  }>;
}
const r2 = (env as unknown as { R2: Bucket }).R2;
const gateway = () => {
  const { MCP_GATEWAY: namespace } = env as unknown as { MCP_GATEWAY: typeof env.BOOK };
  return namespace.get(namespace.idFromName("global"));
};
const claim = hostClaimer(env as never);

const backups: Bucket = {
  put: (key, value) => r2.put(BACKUPS + key, value),
  get: (key) => r2.get(BACKUPS + key),
  delete: (keys) => r2.delete([keys].flat().map((key) => BACKUPS + key)),
  // Small pages, so more than one is always needed.
  list: async ({ prefix = "", ...rest }) => {
    const page = await r2.list({ ...rest, prefix: BACKUPS + prefix, limit: 2 });
    const objects = page.objects.map(({ key }) => ({ key: key.slice(BACKUPS.length) }));
    return { ...page, objects };
  },
};

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));
afterEach(() => vi.restoreAllMocks());

const mail: Array<{ to: string; subject: string; text: string }> = [];
const cron = {
  ...env,
  BOOK_BACKUPS: backups,
  ACCOUNT_PURGE: "on",
  EMAIL: { send: async (message: (typeof mail)[number]) => void mail.push(message) },
};
const daily = (changes: object = {}) =>
  runDeletionFollowUps({ ...cron, ...changes } as never);

/** An account with something in every place we keep things. */
async function fullAccount(name: string, purge = "on", tenantId = randomTenantId()) {
  const t = await account(name, "on", tenantId, { ACCOUNT_PURGE: purge });
  const storageId = String(env.BOOK.idFromName(tenantId));
  const bytes = new TextEncoder().encode(name);
  for (const path of ["a_1.gnucash.gz.enc", "receipts/r.jpg", "statements/s.csv"]) {
    await r2.put(`tenants/${storageId}/books/b/${path}`, bytes);
  }
  for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
    await backups.put(`daily/${day}/tenants/${storageId}/books/b/book.enc`, bytes);
  }
  await env.KV.put(`email:${t.email}`, JSON.stringify([t.host]));
  await env.KV.put(
    `passkey:h-${name}`,
    JSON.stringify({ tenantId, host: t.host, userId: "u" }),
  );
  await env.KV.put(`stripe:customer:cus-${name}`, tenantId);
  await env.KV.put(`apple:otid:otid-${name}`, tenantId);
  await claim(t.host, tenantId);
  await t.inside((sql) => {
    sql.exec(
      "INSERT INTO gcw_passkey_users (user_id, user_handle) VALUES ('u', ?)",
      `h-${name}`,
    );
    sql.exec(
      `INSERT INTO gcw_billing_apple
         (id, original_transaction_id, status, will_renew, app_account_token, updated_at)
       VALUES (1, ?, 'expired', 0, 'x', '2026-01-01')`,
      `otid-${name}`,
    );
  });
  await t.internal("/internal/billing", {
    customerId: `cus-${name}`,
    subscriptionId: `sub-${name}`,
    status: "canceled",
    cancelAtPeriodEnd: false,
    cancelAt: null,
    eventCreated: 1_000,
  });
  await inGateway((sql) => {
    sql.exec(
      `INSERT INTO mcp_gateway_new_tenants (tenant_id, host, name, email, created_at)
       VALUES (?, ?, ?, ?, 1)`,
      tenantId,
      t.host,
      name,
      t.email,
    );
    sql.exec(
      `INSERT INTO mcp_gateway_signups (flow_hash, search, email, tenant_id, expires_at)
       VALUES (?, '', ?, ?, 9e15)`,
      `flow-${name}`,
      t.email,
      tenantId,
    );
  });
  return { ...t, storageId, name };
}
type Full = Awaited<ReturnType<typeof fullAccount>>;

const inGateway = <T>(run: (sql: SqlLike) => T): Promise<T> =>
  runInDurableObject(gateway() as never, (_instance: unknown, state: unknown) =>
    run((state as { storage: { sql: SqlLike } }).storage.sql),
  ) as Promise<T>;

/** Everything kept outside the book's own database, whoever it belongs to. */
async function everything(): Promise<Record<string, string>> {
  const all: Record<string, string> = {};
  let cursor: string | undefined;
  do {
    const page = await r2.list(cursor ? { cursor } : {});
    for (const { key } of page.objects) {
      const object = await r2.get(key);
      all[`r2:${key}`] = new TextDecoder().decode(await object?.arrayBuffer());
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  for (const { name } of (await env.KV.list({ prefix: "" })).keys) {
    all[`kv:${name}`] = String(await env.KV.get(name));
  }
  await inGateway((sql) => {
    for (const table of ["mcp_gateway_new_tenants", "mcp_gateway_signups"]) {
      for (const row of sql.exec(`SELECT * FROM ${table}`).toArray()) {
        all[`${table}:${JSON.stringify(row)}`] = "";
      }
    }
  });
  return all;
}
const mentioning = (all: Record<string, string>, ...words: string[]) =>
  Object.entries(all)
    .map((entry) => entry.join(" = "))
    .filter((line) => words.some((word) => line.includes(word)));
const traces = async (t: Full) =>
  mentioning(await everything(), t.tenantId, t.storageId, t.host, t.email, t.name);

const waitOver = (t: Account) =>
  t.inside((sql) =>
    sql.exec(
      "UPDATE gcw_account_deletion SET purge_after = '2026-01-01T00:00:00.000Z', requested_at = '2025-12-25T00:00:00.000Z'",
    ),
  );
const tableCount = (t: Account) =>
  t.inside(
    (sql) =>
      sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'gcw_%'").toArray()
        .length,
  );

describe("purging an account", () => {
  it("removes every trace of it, and nothing of its neighbour", async () => {
    const gone = await fullAccount("purge-gone");
    const kept = await fullAccount("purge-kept");
    // They share an email address, so the lookup entry has to be edited.
    await env.KV.put(`email:${gone.email}`, JSON.stringify([gone.host, kept.host]));
    const keptBefore = await traces(kept);
    const keptBook = await kept.contents();
    await askToDelete(gone);
    await waitOver(gone);
    mail.length = 0;

    await daily();

    const erase = `kv:erase:${gone.storageId}`;
    const left = await everything();
    expect(JSON.parse(left[erase] ?? "{}")).toMatchObject({
      requestedAt: "2025-12-25T00:00:00.000Z",
    });
    delete left[erase];
    expect(
      mentioning(left, gone.tenantId, gone.storageId, gone.host, "h-purge-gone"),
    ).toEqual([]);
    expect(mentioning(left, gone.email)).toEqual([
      `kv:email:${gone.email} = ["${kept.host}"]`,
    ]);
    expect(await tableCount(gone)).toBe(0);
    expect((await gone.send("/app/login")).status).toBe(410);
    // What stays: the day, under a name that leads back to nobody.
    const records = Object.entries(left).filter(([key]) =>
      key.startsWith("kv:deleted:"),
    );
    expect(records).toHaveLength(1);
    expect(records[0]?.[0]).toMatch(/^kv:deleted:[0-9a-f]{64}$/);
    expect(records[0]?.[1]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ to: gone.email });

    const keptLines = keptBefore.filter((line) => !line.includes(gone.host));
    expect((await traces(kept)).filter((l) => !l.includes(gone.email))).toEqual(
      keptLines,
    );
    expect(await kept.contents()).toEqual(keptBook);
    expect(await kept.ping()).toBe(200);

    // The address can be used again, and running again changes nothing.
    expect(await claim(gone.host, "tenant-next")).toBe(true);
    const after = await everything();
    await daily();
    expect(await everything()).toEqual(after);
    expect(mail).toHaveLength(1);
  });

  it("removes nothing early, undone, unasked, or while switched off", async () => {
    const early = await fullAccount("purge-early");
    await askToDelete(early);
    const undone = await fullAccount("purge-undone");
    await askToDelete(undone);
    await undone.form("/app/account/undo", { token: undone.undoLink() });
    const unasked = await fullAccount("purge-unasked");
    const off = await fullAccount("purge-off", "off");
    await askToDelete(off);
    await waitOver(off);
    // Markers prove nothing: these claim to be ready, and the books disagree.
    for (const t of [undone, unasked]) {
      await env.KV.put(`deletion:${t.tenantId}`, JSON.stringify({ host: t.host }));
    }
    const all = [early, undone, unasked, off];
    const isMarker = (line: string) => line.startsWith("kv:deletion:");
    const look = () =>
      Promise.all(
        all.map(async (t) => [
          (await traces(t)).filter((line) => !isMarker(line)),
          await t.contents(),
        ]),
      );
    const before = await look();
    await daily();
    await daily({ ACCOUNT_PURGE: "off" });
    // Each book also refuses when asked directly.
    for (const t of all) {
      expect((await t.internal("/internal/purge/facts", {})).status).toBe(409);
      expect((await t.internal("/internal/purge/wipe", {})).status).toBe(409);
      const stranger = { method: "POST", body: "{}" };
      expect((await t.send("/internal/purge/wipe", stranger)).status).toBe(403);
    }
    expect(await look()).toEqual(before);
  });

  it("does not believe a marker that says the files are already gone", async () => {
    const t = await fullAccount("purge-forged");
    const before = await t.contents();
    await env.KV.put(
      `deletion:${t.tenantId}`,
      JSON.stringify({
        host: t.host,
        wipe: {
          storageId: t.storageId,
          email: t.email,
          requestedAt: "2025-12-25T00:00:00.000Z",
          startedAt: "2026-01-01T00:00:00.000Z",
          applePays: false,
        },
      }),
    );
    await daily();
    expect(await t.contents()).toEqual(before);
    expect(await t.ping()).toBe(200);
  });

  it("waits while a card could still be charged", async () => {
    const t = await fullAccount("purge-card");
    await t.internal("/internal/billing", {
      customerId: "cus-purge-card",
      subscriptionId: "sub-first",
      status: "active",
      cancelAtPeriodEnd: false,
      cancelAt: null,
      eventCreated: 2_000,
    });
    await askToDelete(t);
    expect(t.stripe).toHaveLength(1);
    // A checkout that was open at the time finishes, and Stripe is down.
    await t.internal("/internal/billing", {
      customerId: "cus-purge-card",
      subscriptionId: "sub-late",
      status: "active",
      cancelAtPeriodEnd: false,
      cancelAt: null,
      eventCreated: 3_000,
    });
    t.fault.stripe = 500;
    await waitOver(t);
    const before = await t.contents();
    await daily();
    expect(await t.contents()).toEqual(before);
    t.fault.stripe = 0;
    await daily();
    expect(t.stripe.at(-1)).toContain("sub-late");
    expect(await tableCount(t)).toBe(0);
  });

  it("finishes after a crash at any step", async () => {
    const kept = await fullAccount("purge-bystander");
    const keptBefore = await traces(kept);
    /** Fails the nth change the job makes, before or after it takes effect. */
    const crashing = (nth: number, after: boolean) => {
      let changes = 0;
      const guard =
        <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
        async (...args: A): Promise<R> => {
          changes += 1;
          if (changes > nth || (changes === nth && !after)) throw new Error("crash");
          const result = await run(...args);
          if (changes === nth) throw new Error("crash");
          return result;
        };
      const namespace = (real: typeof env.BOOK) => ({
        idFromName: (name: string) => real.idFromName(name),
        get: (id: unknown) => {
          const stub = real.get(id);
          const change = guard((request: Request) => stub.fetch(request));
          return {
            fetch: (request: Request) =>
              /wipe|release|gateway/.test(new URL(request.url).pathname)
                ? change(request)
                : stub.fetch(request),
          };
        },
      });
      return {
        fired: () => changes >= nth,
        env: {
          R2: {
            list: (o: object) => r2.list(o),
            delete: guard((k: string[]) => r2.delete(k)),
          },
          BOOK_BACKUPS: { ...backups, delete: guard(backups.delete) },
          KV: {
            get: (k: string) => env.KV.get(k),
            list: (o: { prefix: string }) => env.KV.list(o),
            put: guard((k: string, v: string) => env.KV.put(k, v)),
            delete: guard((k: string) => env.KV.delete(k)),
          },
          BOOK: namespace(env.BOOK),
          MCP_GATEWAY: namespace(
            (env as unknown as { MCP_GATEWAY: typeof env.BOOK }).MCP_GATEWAY,
          ),
        },
      };
    };
    let steps = 0;
    for (const after of [false, true]) {
      for (let nth = 1; ; nth += 1) {
        const name = `purge-crash-${after ? "a" : "b"}${nth}x`;
        const t = await fullAccount(name);
        await askToDelete(t);
        await waitOver(t);
        mail.length = 0;
        const crash = crashing(nth, after);
        await daily(crash.env);
        await daily();
        const left = (await traces(t)).filter((line) => !line.startsWith("kv:erase:"));
        expect(left, name).toEqual([]);
        expect(await env.KV.get(`erase:${t.storageId}`), name).toContain("requestedAt");
        expect(await tableCount(t), name).toBe(0);
        expect(mail.length, name).toBeGreaterThan(0);
        if (!crash.fired()) break;
        steps = nth;
      }
    }
    expect(steps).toBeGreaterThan(10);
    expect(await traces(kept)).toEqual(keptBefore);
    expect(await kept.ping()).toBe(200);
  }, 120_000);

  it("stops before touching anything if a place it must clean is missing", async () => {
    const t = await fullAccount("purge-config");
    await askToDelete(t);
    await waitOver(t);
    const before = await traces(t);
    for (const missing of ["R2", "BOOK_BACKUPS", "MCP_GATEWAY"]) {
      await daily({ [missing]: undefined });
    }
    // The id the book gives must be the one its name leads to.
    await daily({
      BOOK: {
        idFromName: (name: string) => env.BOOK.idFromName(name),
        get: (id: unknown) => ({
          fetch: async (sent: Request) => {
            const reply = await env.BOOK.get(id).fetch(sent);
            if (!sent.url.endsWith("/facts")) return reply;
            const facts = (await reply.json()) as object;
            return Response.json({ ...facts, storageId: "0".repeat(64) });
          },
        }),
      },
    });
    expect(await traces(t)).toEqual(before);
  });

  it("stops keeping the address if the last email never goes out", async () => {
    const t = await fullAccount("purge-nomail");
    await askToDelete(t);
    await waitOver(t);
    const broken = {
      EMAIL: {
        send: async () => {
          throw new Error("smtp down");
        },
      },
    };
    await daily(broken);
    const marker = JSON.parse((await env.KV.get(`deletion:${t.tenantId}`)) ?? "{}");
    expect(marker.wipe.email).toBe(t.email);
    marker.wipe.startedAt = "2026-01-01T00:00:00.000Z";
    await env.KV.put(`deletion:${t.tenantId}`, JSON.stringify(marker));
    await daily(broken);
    expect(await env.KV.get(`deletion:${t.tenantId}`)).toBeNull();
  });
});
