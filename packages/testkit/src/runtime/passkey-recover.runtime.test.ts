// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

import { sha256Base64Url, totpCode } from "../../../../apps/web/src/auth.ts";
import { McpGateway } from "../../../../apps/web/src/mcp-gateway.ts";
import type { KvNamespaceLike } from "../../../../apps/web/src/ports/cloudflare-kv.ts";
import { passkeyDevice } from "../passkey-device.ts";
import { request, setUpVerifiedOwnerWithSecret } from "./mcp-oauth-helpers.ts";

interface NamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}
declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: NamespaceLike;
    MCP_GATEWAY: NamespaceLike;
    KV: KvNamespaceLike;
    PROVISION_SECRET: string;
  }
}

const ORIGIN = "https://mcp.saldima.com";
type GatewayEnv = ConstructorParameters<typeof McpGateway>[1];
type Mail = { to: string; subject: string; text: string };

/** An owner with a session, an app token and an old passkey, about to lose it. */
async function owner(name: string, email = `${name}@example.test`, keepTotp = false) {
  const host = `${name}.saldima.com`;
  const tenantId = `tenant-${name}`;
  const stub = env.BOOK.get(env.BOOK.idFromName(tenantId));
  const { cookie, secret } = await setUpVerifiedOwnerWithSecret(
    stub,
    email,
    Date.now(),
    host,
  );
  await env.KV.put(`host:${host}`, tenantId);
  await env.KV.put(`tenant:${tenantId}`, JSON.stringify({ name, host, email }));
  const sql = (statement: string) =>
    runInDurableObject(stub as never, (_instance: unknown, state: unknown) =>
      (
        state as { storage: { sql: { exec(q: string): { toArray(): unknown[] } } } }
      ).storage.sql
        .exec(statement)
        .toArray(),
    ) as Promise<Array<Record<string, unknown>>>;
  const [user] = await sql("SELECT id FROM gcw_users");
  // A code works once; forget the one that set the book up.
  await sql("UPDATE gcw_credentials SET totp_last_counter = NULL");
  if (!keepTotp) await sql("DELETE FROM gcw_credentials");
  await sql(
    `INSERT INTO gcw_passkeys (credential_id, user_id, name, public_key, counter, backed_up, created_at)
     VALUES ('old', '${user?.id}', 'Lost phone', '{}', 0, 1, '2026-01-01')`,
  );
  const issued = (await (
    await request(stub, "/internal/mcp-gateway/issue-token", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.PROVISION_SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ userId: user?.id, clientId: "x", scope: "mcp" }),
    })
  ).json()) as { access_token: string };
  return {
    email,
    host,
    tenantId,
    secret,
    sql,
    internal: (path: string, body: object, bearer = env.PROVISION_SECRET) =>
      request(stub, path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    userId: String(user?.id),
    /** Whether the old session and the old token still work. */
    signedIn: async () => {
      const page = await request(stub, "/app/accounts", { headers: { cookie } }, host);
      const ping = await request(stub, "/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${issued.access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      return [page.status, ping.status];
    },
    passkeys: async () =>
      (await sql("SELECT credential_id FROM gcw_passkeys")).map((r) => r.credential_id),
  };
}

async function withRecovery(
  name: string,
  body: (t: ReturnType<typeof pages>) => Promise<void>,
) {
  await body(pages(name));
}

function pages(name: string) {
  const mail: Mail[] = [];
  const stub = env.MCP_GATEWAY.get(env.MCP_GATEWAY.idFromName(`recover-${name}`));
  /** Enters the gateway for one request only, so tests can visit books between. */
  const ask = (path: string, init: RequestInit) =>
    runInDurableObject(stub as never, async (_instance: unknown, state: unknown) => {
      const gateway = new McpGateway(state as never, {
        ...(env as unknown as GatewayEnv),
        EMAIL: { send: async (message: Mail) => void mail.push(message) },
      });
      const reply = await gateway.fetch(new Request(`${ORIGIN}${path}`, init));
      return {
        status: reply.status,
        location: reply.headers.get("location") ?? "",
        html: await reply.text(),
      };
    }) as Promise<{ status: number; location: string; html: string }>;
  let ip = 0;
  const send = async (path: string, fields: Record<string, string>, from = ORIGIN) => {
    ip += 1;
    return ask(`/oauth/recover${path}`, {
      method: "POST",
      headers: { Origin: from, "CF-Connecting-IP": `10.2.${name.length}.${ip}` },
      body: new URLSearchParams(fields),
    });
  };
  const start = async (email: string, search = "") => {
    const { html } = await send(`/email${search}`, { email });
    return { html, flow: /name="flow" value="([^"]+)"/.exec(html)?.[1] ?? "" };
  };
  const code = () => /code is (\d{6})/.exec(mail.at(-1)?.text ?? "")?.[1] ?? "";
  const press = async (flow: string) => {
    const reply = await ask("/oauth/recover/passkey-options", {
      method: "POST",
      headers: { Origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ flow }),
    });
    const device = await passkeyDevice();
    if (reply.status !== 200) return { device, ...(await send("/passkey", { flow })) };
    const { challenge, rpId } = JSON.parse(reply.html) as {
      challenge: string;
      rpId: string;
    };
    const answer = await device.create({ challenge, origin: ORIGIN, rpId });
    return { device, ...(await send("/passkey", { flow, challenge, ...answer })) };
  };
  return { mail, send, start, code, press };
}

describe("a lost passkey", () => {
  it("is replaced by emailed code; everything old stops and a notice is sent", async () => {
    const lost = await owner("rec-whole");
    expect(await lost.signedIn()).toEqual([200, 200]);
    await withRecovery("whole", async (t) => {
      const { flow } = await t.start(lost.email);
      const step = await t.send("/code", { flow, code: t.code() });
      expect(step.html).toContain("Make a new passkey");
      // Nothing has changed until the new passkey exists.
      expect(await lost.signedIn()).toEqual([200, 200]);
      const done = await t.press(flow);
      expect(done.html).toContain("You have a new passkey");
      expect(await lost.signedIn()).toEqual([302, 401]);
      expect(await lost.passkeys()).toEqual([done.device.credentialId]);
      expect(t.mail.map((m) => m.to)).toEqual([lost.email, lost.email]);
      expect(t.mail[1]?.subject).toBe("Your Saldima passkey was replaced");
      const [entry] = await lost.sql(
        "SELECT action FROM gcw_audit_log ORDER BY created_at DESC LIMIT 1",
      );
      expect(entry?.action).toBe("recover_passkey");
      expect((await t.press(flow)).html).toContain("Start again");
    });
  });

  it("returns to the app that was signing in", async () => {
    const lost = await owner("rec-app");
    const search = `?${new URLSearchParams({
      response_type: "code",
      client_id: "saldima-ios",
      redirect_uri: "https://saldima.com/ios/callback",
      state: "back",
      code_challenge: await sha256Base64Url(
        "recover-verifier-0123456789abcdefghijklmnop",
      ),
      code_challenge_method: "S256",
    })}`;
    await withRecovery("app", async (t) => {
      const { flow } = await t.start(lost.email, search);
      await t.send("/code", { flow, code: t.code() });
      const done = await t.press(flow);
      expect(done.status).toBe(302);
      const back = new URL(done.location);
      expect(back.pathname).toBe("/ios/callback");
      expect(back.searchParams.get("state")).toBe("back");
      const evil = search.replace("saldima.com%2Fios", "evil.example%2Fios");
      expect((await t.send(`/email${evil}`, { email: lost.email })).status).toBe(400);
    });
  });
});

describe("an account with an authenticator app", () => {
  it("is not recovered by email alone", async () => {
    const lost = await owner("rec-totp", undefined, true);
    await withRecovery("totp", async (t) => {
      const { flow } = await t.start(lost.email);
      const step = await t.send("/code", { flow, code: t.code() });
      expect(step.html).toContain("Code from your authenticator app");
      // Skipping ahead only leads back to the question.
      expect((await t.press(flow)).html).toContain("Code from your authenticator app");
      const wrong = await t.send("/confirm", { flow, totp: "000000" });
      expect(wrong.html).toMatch(/That code isn(&#39;|')t right/);
      expect(await lost.passkeys()).toEqual(["old"]);
      expect(await lost.signedIn()).toEqual([200, 200]);

      const totp = await totpCode(lost.secret, Date.now());
      const right = await t.send("/confirm", { flow, totp });
      expect(right.html).toContain("Make a new passkey");
      const done = await t.press(flow);
      expect(await lost.passkeys()).toEqual([done.device.credentialId]);
    });
  });

  it("is guarded by the book itself, not by the page", async () => {
    const lost = await owner("rec-guard", undefined, true);
    const other = await owner("rec-guard-other");
    const passkey = {
      credentialId: "new",
      publicKey: "{}",
      counter: 0,
      backedUp: true,
    };
    const recover = (proof: string, bearer?: string) =>
      lost.internal(
        "/internal/passkey/recover",
        { userId: lost.userId, proof, passkey },
        bearer,
      );
    const check = await lost.internal("/internal/passkey/recover-check", {
      email: lost.email,
    });
    expect(await check.json()).toEqual({ error: "totp_required" });
    expect((await recover("")).status).toBe(401);
    // A proof for someone else's account is no proof for this one.
    const { proof } = (await (
      await other.internal("/internal/passkey/recover-check", { email: other.email })
    ).json()) as { proof: string };
    expect((await recover(proof)).status).toBe(401);
    expect((await recover(proof, "wrong")).status).toBe(403);
    expect(
      (await lost.internal("/internal/passkey/recover-check", {}, "wrong")).status,
    ).toBe(403);
    expect(await lost.passkeys()).toEqual(["old"]);
  });

  it("locks after too many wrong codes", async () => {
    const lost = await owner("rec-lock", undefined, true);
    let last = "";
    for (let attempt = 0; attempt < 20 && last !== "locked"; attempt += 1) {
      const reply = await lost.internal("/internal/passkey/recover-check", {
        email: lost.email,
        totp: "000000",
      });
      last = ((await reply.json()) as { error: string }).error;
    }
    expect(last).toBe("locked");
  });
});

describe("who is told what", () => {
  it("shows a stranger the same page; only the email differs", async () => {
    const lost = await owner("rec-same");
    await withRecovery("same", async (t) => {
      const same = (page: { html: string; flow: string }, email: string) =>
        page.html.replaceAll(page.flow, "FLOW").replaceAll(email, "EMAIL");
      const known = await t.start(lost.email);
      const unknown = await t.start("stranger@example.test");
      expect(same(known, lost.email)).toBe(same(unknown, "stranger@example.test"));
      expect(t.mail[0]?.text).toMatch(/\d{6}/);
      expect(t.mail[1]?.text).not.toMatch(/\d{6}/);
    });
  });

  it("asks which book when there are several, and touches only that one", async () => {
    const email = "two-books@example.test";
    const one = await owner("rec-one", email);
    const two = await owner("rec-two", email);
    await withRecovery("several", async (t) => {
      const { flow } = await t.start(email);
      const step = await t.send("/code", { flow, code: t.code() });
      expect(step.html).toContain("Which book?");
      const stranger = await t.send("/confirm", { flow, book: "tenant-rec-whole" });
      expect(stranger.html).toContain("Which book?");
      const chosen = await t.send("/confirm", { flow, book: two.tenantId });
      expect(chosen.html).toContain("Make a new passkey");
      const done = await t.press(flow);
      expect(await two.passkeys()).toEqual([done.device.credentialId]);
      expect(await one.passkeys()).toEqual(["old"]);
      expect(await one.signedIn()).toEqual([200, 200]);
    });
  });

  it("does nothing without the code, or from another site", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const lost = await owner("rec-nocode");
    await withRecovery("nocode", async (t) => {
      const { flow } = await t.start(lost.email);
      expect((await t.press(flow)).html).toContain("Enter the code");
      expect((await t.send("/confirm", { flow })).html).toContain("Enter the code");
      expect(
        (await t.send("/email", { email: lost.email }, "https://evil.example")).status,
      ).toBe(403);
      expect(await lost.passkeys()).toEqual(["old"]);
    });
    quiet.mockRestore();
  });
});
