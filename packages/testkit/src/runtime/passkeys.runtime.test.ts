// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { KvNamespaceLike } from "../../../../apps/web/src/ports/cloudflare-kv.ts";
import { passkeyDevice } from "../passkey-device.ts";
import { request, setUpVerifiedOwnerWithSecret } from "./mcp-oauth-helpers.ts";

interface Stub {
  fetch(request: Request): Promise<Response>;
}
interface NamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): Stub;
}
declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: NamespaceLike;
    KV: KvNamespaceLike;
  }
}

const PASSWORD = "correct horse battery staple";
const PAGE = "/app/settings/passkeys";
type Options = {
  challenge: string;
  rpId: string;
  userHandle: string;
  existing: string[];
};

async function owner(name: string) {
  const host = `${name}.localhost`;
  const origin = `https://${host}`;
  const stub = env.BOOK.get(env.BOOK.idFromName(`tenant-${name}`));
  await env.KV.put(`host:${host}`, `tenant-${name}`);
  const { cookie } = await setUpVerifiedOwnerWithSecret(
    stub,
    `${name}@example.test`,
    Date.now(),
    host,
  );
  const send = (path: string, body: object, headers: Record<string, string> = {}) =>
    request(
      stub,
      path,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
      host,
    );
  const options = async () => {
    const response = await send(`${PAGE}/options`, { password: PASSWORD });
    expect(response.status).toBe(200);
    return (await response.json()) as Options;
  };
  const answer = async (
    device: Awaited<ReturnType<typeof passkeyDevice>>,
    offered: Options,
    from = origin,
  ) => ({
    challenge: offered.challenge,
    ...(await device.create({
      challenge: offered.challenge,
      origin: from,
      rpId: offered.rpId,
    })),
  });
  return {
    stub,
    host,
    send,
    options,
    answer,
    add: async (label: string) => {
      const device = await passkeyDevice();
      const body = { name: label, ...(await answer(device, await options())) };
      expect((await send(PAGE, body)).status).toBe(201);
      return { device, body };
    },
    form: (path: string, values: Record<string, string> = {}) =>
      request(
        stub,
        path,
        {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(values),
        },
        host,
      ),
    page: async (path = PAGE) =>
      (await request(stub, path, { headers: { cookie } }, host)).text(),
    sql: (statement: string) =>
      runInDurableObject(
        stub as unknown as Parameters<typeof runInDurableObject>[0],
        (_instance: unknown, state: unknown) =>
          (
            state as {
              storage: { sql: { exec(q: string): { toArray(): unknown[] } } };
            }
          ).storage.sql
            .exec(statement)
            .toArray(),
      ) as Promise<Array<Record<string, unknown>>>,
  };
}

describe("passkeys in Settings", () => {
  it("adds one, points its handle at this book, and renames and removes it", async () => {
    const t = await owner("pk-add");
    const offered = await t.options();
    expect(offered).toMatchObject({ rpId: t.host, existing: [] });
    const { device, body } = await t.add("My <iPhone>");
    expect(await t.page()).toContain("My &lt;iPhone&gt;");
    expect((await t.options()).existing).toEqual([device.credentialId]);
    // One person keeps one handle, and it leads back to this book.
    expect((await t.options()).userHandle).toBe(offered.userHandle);
    expect(
      JSON.parse((await env.KV.get(`passkey:${offered.userHandle}`)) ?? "null"),
    ).toMatchObject({ tenantId: "tenant-pk-add" });

    // The same answer again is refused: its challenge is spent.
    expect((await t.send(PAGE, body)).status).toBe(400);

    const path = `${PAGE}/${device.credentialId}`;
    expect((await t.form(`${path}/rename`, { name: "Work phone" })).status).toBe(302);
    expect(await t.page()).toContain("Work phone");
    const removed = await t.form(`${path}/remove`);
    expect(removed.headers.get("location")).toBe(`${PAGE}?removed=1`);
    expect(await t.page()).toContain("You have no passkeys yet");
    const log = await t.sql("SELECT action FROM gcw_audit_log ORDER BY created_at");
    expect(log.map((row) => row.action)).toEqual(
      expect.arrayContaining(["add_passkey", "remove_passkey"]),
    );
  });

  it("asks for the password, a session and our own page", async () => {
    const t = await owner("pk-guard");
    for (const password of ["wrong", undefined]) {
      expect((await t.send(`${PAGE}/options`, { password })).status).toBe(403);
    }
    const right = { password: PASSWORD };
    const other = { Origin: "https://evil.example" };
    expect((await t.send(`${PAGE}/options`, right, other)).status).toBe(403);
    expect((await t.send(PAGE, {}, other)).status).toBe(403);
    expect((await t.send(`${PAGE}/options`, right, { cookie: "" })).status).toBe(401);
    expect((await t.send(PAGE, {}, { cookie: "" })).status).toBe(401);
  });

  it("refuses an answer from elsewhere, for someone else, or already on file", async () => {
    const t = await owner("pk-refuse");
    const stranger = await owner("pk-stranger");
    const device = await passkeyDevice();
    const elsewhere = await t.answer(device, await t.options(), "https://evil.example");
    expect((await t.send(PAGE, elsewhere)).status).toBe(400);
    const theirs = await t.answer(device, {
      ...(await stranger.options()),
      rpId: t.host,
    });
    expect((await t.send(PAGE, theirs)).status).toBe(400);
    expect((await t.send(PAGE, { challenge: "x" })).status).toBe(400);
    expect((await t.send(PAGE, await t.answer(device, await t.options()))).status).toBe(
      201,
    );
    expect((await t.send(PAGE, await t.answer(device, await t.options()))).status).toBe(
      409,
    );
  });

  it("will not remove the only way to sign in", async () => {
    const t = await owner("pk-last");
    const { device } = await t.add("Only one");
    await t.sql("UPDATE gcw_users SET password_hash = 'none'");
    const path = `${PAGE}/${device.credentialId}/remove`;
    const refused = await t.form(path);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("your only way to sign in");
    expect(await t.page()).toContain("Only one");
    expect(await t.page()).not.toContain('id="passkey-password"');
    // With no password to ask for, the session is enough to add a second.
    expect((await t.send(`${PAGE}/options`, {})).status).toBe(200);
    await t.add("Second");
    expect((await t.form(path)).status).toBe(302);
  });

  it("stops at ten", async () => {
    const t = await owner("pk-ten");
    for (let count = 1; count <= 10; count += 1) await t.add(`Key ${count}`);
    expect((await t.send(`${PAGE}/options`, { password: PASSWORD })).status).toBe(409);
    expect(await t.page()).not.toContain('id="passkey-add"');
  });
});
