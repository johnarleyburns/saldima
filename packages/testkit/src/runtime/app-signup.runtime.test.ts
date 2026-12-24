// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

import { sha256Base64Url } from "../../../../apps/web/src/auth.ts";
import { McpGateway } from "../../../../apps/web/src/mcp-gateway.ts";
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
    MCP_GATEWAY: NamespaceLike;
    KV: KvNamespaceLike;
    PROVISION_SECRET: string;
  }
}

const ORIGIN = "https://mcp.saldima.com";
const APP_REDIRECT = "https://saldima.com/ios/callback";
const VERIFIER = "sign-up-test-verifier-0123456789-abcdefghijklm";
type Mail = { to: string; subject: string; text: string };
type GatewayEnv = ConstructorParameters<typeof McpGateway>[1];

/**
 * A gateway with its own storage, sign-up turned on, a fake mailbox, and a KV
 * and book namespace each test can make fail or lag.
 */
async function withGateway(
  name: string,
  body: (t: Awaited<ReturnType<typeof tools>>) => Promise<void>,
  overrides: Partial<GatewayEnv> = {},
) {
  const stub = env.MCP_GATEWAY.get(env.MCP_GATEWAY.idFromName(`signup-${name}`));
  await runInDurableObject(
    stub as unknown as Parameters<typeof runInDurableObject>[0],
    async (_instance: unknown, state: unknown) =>
      body(await tools(name, state as never, overrides)),
  );
}

async function tools(
  name: string,
  state: ConstructorParameters<typeof McpGateway>[0],
  overrides: Partial<GatewayEnv>,
) {
  const mail: Mail[] = [];
  const puts: string[] = [];
  /** Called before each outside write; throw here to simulate a crash. */
  const fault = { before: (_step: string): void => undefined };
  const kv = {
    get: (key: string) => env.KV.get(key),
    list: (options: never) => env.KV.list(options),
    put: async (key: string, value: string) => {
      fault.before(`kv ${key.split(":")[0]}`);
      puts.push(key);
      await env.KV.put(key, value);
    },
  };
  const book: NamespaceLike = {
    idFromName: (id) => id,
    get: (id) => ({
      fetch: async (sent) => {
        const path = new URL(sent.url).pathname;
        fault.before(`before ${path}`);
        const reply = await env.BOOK.get(env.BOOK.idFromName(String(id))).fetch(sent);
        fault.before(`after ${path}`);
        return reply;
      },
    }),
  };
  const gateway = new McpGateway(state, {
    ...(env as unknown as GatewayEnv),
    KV: kv as never,
    BOOK: book as never,
    APP_SIGNUP: "on",
    TENANT_DOMAIN: "saldima.com",
    EMAIL: { send: async (message: Mail) => void mail.push(message) },
    ...overrides,
  });
  let ip = 0;
  const send = (path: string, fields?: Record<string, string>, from = ORIGIN) => {
    ip += 1;
    return gateway.fetch(
      new Request(`${ORIGIN}${path}`, {
        ...(fields && { method: "POST", body: new URLSearchParams(fields) }),
        headers: { Origin: from, "CF-Connecting-IP": `10.1.${name.length}.${ip}` },
      }),
    );
  };
  const search = async (client = "saldima-ios", redirect = APP_REDIRECT) =>
    `?${new URLSearchParams({
      response_type: "code",
      client_id: client,
      redirect_uri: redirect,
      state: "st",
      code_challenge: await sha256Base64Url(VERIFIER),
      code_challenge_method: "S256",
      screen_hint: "signup",
    })}`;
  const flowOf = (html: string) => /name="flow" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const lastCode = () => /code is (\d{6})/.exec(mail.at(-1)?.text ?? "")?.[1] ?? "";
  const start = async (email: string, query?: string) => {
    const page = await send(`/oauth/signup/email${query ?? (await search())}`, {
      email,
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    return { html, flow: flowOf(html) };
  };
  const device = await passkeyDevice();
  /** What `/passkey.js` posts: options, the device's answer, the hidden fields. */
  const passkeyFields = async (flow: string) => {
    const reply = await gateway.fetch(
      new Request(`${ORIGIN}/oauth/signup/passkey-options`, {
        method: "POST",
        headers: { Origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ flow }),
      }),
    );
    if (reply.status !== 200) return { status: reply.status };
    const options = (await reply.json()) as {
      challenge: string;
      rpId: string;
      userHandle: string;
    };
    return {
      status: 200,
      handle: options.userHandle,
      fields: {
        flow,
        challenge: options.challenge,
        ...(await device.create({
          challenge: options.challenge,
          origin: ORIGIN,
          rpId: options.rpId,
        })),
      },
    };
  };
  const upToPasskey = async (email: string, query?: string) => {
    const { flow } = await start(email, query);
    const business = await send("/oauth/signup/code", { flow, code: lastCode() });
    expect(await business.text()).toContain("About your business");
    const third = await send("/oauth/signup/business", {
      flow,
      name: "Cedar Street Insurance",
      template: "insurance-agency",
    });
    expect(await third.text()).toContain('id="passkey-signup"');
    return flow;
  };
  const press = async (flow: string) =>
    send("/oauth/signup/passkey", (await passkeyFields(flow)).fields ?? { flow });
  const token = async (location: string | null, client = "saldima-ios") => {
    const url = new URL(location ?? "");
    const reply = await send("/oauth/token", {
      grant_type: "authorization_code",
      code: url.searchParams.get("code") ?? "",
      redirect_uri: `${url.origin}${url.pathname}`,
      client_id: client,
      code_verifier: VERIFIER,
    });
    expect(reply.status).toBe(200);
    return ((await reply.json()) as { access_token: string }).access_token;
  };
  const call = (accessToken: string, tool: string) =>
    gateway.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: {} },
        }),
      }),
    );
  return {
    mail,
    puts,
    fault,
    gateway,
    send,
    search,
    start,
    lastCode,
    upToPasskey,
    passkeyFields,
    press,
    token,
    call,
    /** The books KV knows for an address, and the one record each has. */
    books: async (email: string) => {
      const found = [];
      for (const { name: key } of (await env.KV.list({ prefix: "tenant:" })).keys) {
        const record = JSON.parse((await env.KV.get(key)) ?? "{}");
        if (record.email === email) found.push({ id: key.slice(7), ...record });
      }
      return found as Array<{ id: string; host: string; name: string }>;
    },
  };
}

describe("signing up", () => {
  it("ends with a connected app and a set-up book that must be paid for", async () => {
    await withGateway("whole", async (t) => {
      const first = await t.send(`/oauth/authorize${await t.search()}`);
      const page = await first.text();
      expect(page).toContain("Create your account");
      expect(page).toMatch(/authorize\?(?!.*screen_hint)[^"]*">Sign in/);

      const flow = await t.upToPasskey("dana@example.test");
      expect(t.mail).toHaveLength(1);
      const { handle } = await t.passkeyFields(flow);
      const done = await t.press(flow);
      expect(done.status).toBe(302);
      expect(done.headers.get("location")).toContain(APP_REDIRECT);
      const accessToken = await t.token(done.headers.get("location"));
      expect(await (await t.call(accessToken, "get_overview")).text()).toContain(
        "subscription_required",
      );

      const [book, ...others] = await t.books("dana@example.test");
      expect(others).toEqual([]);
      expect(book?.host).toMatch(/^cedar-street-[a-z2-9]{4}\.saldima\.com$/);
      expect(JSON.parse((await env.KV.get(`passkey:${handle}`)) ?? "{}")).toMatchObject(
        { tenantId: book?.id, host: book?.host },
      );
      const inside = (await runInDurableObject(
        env.BOOK.get(env.BOOK.idFromName(book?.id ?? "")) as never,
        (_instance: unknown, state: unknown) => {
          const { sql } = (
            state as {
              storage: { sql: { exec(q: string): { toArray(): unknown[] } } };
            }
          ).storage;
          const all = (query: string) => sql.exec(query).toArray();
          return {
            users: all("SELECT email, role, password_hash FROM gcw_users"),
            books: all("SELECT name, template_id FROM gcw_books"),
            billing: all("SELECT status FROM gcw_billing_apple"),
            passkeys: all("SELECT 1 AS n FROM gcw_passkeys"),
          };
        },
      )) as unknown;
      expect(inside).toEqual({
        users: [{ email: "dana@example.test", role: "owner", password_hash: "none" }],
        books: [{ name: "Cedar Street Insurance", template_id: "insurance-agency" }],
        billing: [{ status: "pending" }],
        passkeys: [{ n: 1 }],
      });
      // The finished sign-up cannot be used again.
      expect(await (await t.press(flow)).text()).toContain("Start again");
    });
  });

  it("asks before connecting anyone else's app, and says how to pay", async () => {
    await withGateway("assistant", async (t) => {
      const reply = await t.gateway.fetch(
        new Request(`${ORIGIN}/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "An assistant",
            redirect_uris: ["https://client.example/callback"],
          }),
        }),
      );
      const { client_id: client } = (await reply.json()) as { client_id: string };
      const flow = await t.upToPasskey(
        "plugin@example.test",
        await t.search(client, "https://client.example/callback"),
      );
      const consent = await t.press(flow);
      expect(consent.status).toBe(200);
      const html = await consent.text();
      const [book] = await t.books("plugin@example.test");
      expect(html).toContain("Approve MCP access");
      expect(html).toContain(`https://${book?.host}/app`);
      expect(html).toContain("choose how to pay");
    });
  });
});

describe("while it is switched off", () => {
  it("shows the old page and has no sign-up routes", async () => {
    await withGateway(
      "off",
      async (t) => {
        const page = await (await t.send(`/oauth/authorize${await t.search()}`)).text();
        expect(page).toContain("Sign in to Saldima");
        expect(page).toContain('href="https://saldima.com/signup"');
        for (const step of [
          "email",
          "code",
          "business",
          "passkey-options",
          "passkey",
        ]) {
          const reply = await t.send(`/oauth/signup/${step}`, { email: "a@b.cd" });
          expect(reply.status).toBe(404);
        }
        expect(t.mail).toEqual([]);
      },
      { APP_SIGNUP: "off" },
    );
  });
});

describe("an address that already has an account", () => {
  it("sees the same page; only the email differs", async () => {
    const host = "signup-known.saldima.com";
    const known = "known@example.test";
    await setUpVerifiedOwnerWithSecret(
      env.BOOK.get(env.BOOK.idFromName("tenant-signup-known")),
      known,
      Date.now(),
      host,
    );
    await env.KV.put(`host:${host}`, "tenant-signup-known");
    await env.KV.put(
      "tenant:tenant-signup-known",
      JSON.stringify({ name: "signup-known", host, email: known }),
    );
    await withGateway("known", async (t) => {
      const same = (page: { html: string; flow: string }, email: string) =>
        page.html.replaceAll(page.flow, "FLOW").replaceAll(email, "EMAIL");
      const stranger = await t.start("nobody@example.test");
      const owner = await t.start(known);
      expect(same(owner, known)).toBe(same(stranger, "nobody@example.test"));
      const [codeMail, joinedMail] = t.mail;
      expect(codeMail?.text).toMatch(/\d{6}/);
      expect(joinedMail?.text).not.toMatch(/\d{6}/);
      expect(joinedMail?.text).toContain("already has an account");
      // Guessing answers the same way for both as well.
      const guess = async (flow: string) =>
        (await t.send("/oauth/signup/code", { flow, code: "x" })).text();
      expect(await guess(owner.flow)).toContain("That code isn&#39;t right");
      expect(await guess(stranger.flow)).toContain("That code isn&#39;t right");
    });
  });

  it("is refused at the end if the account appeared meanwhile", async () => {
    await withGateway("meanwhile", async (t) => {
      const email = "twice@example.test";
      const one = await t.upToPasskey(email);
      const two = await t.upToPasskey(email);
      expect((await t.press(one)).status).toBe(302);
      expect(await (await t.press(two)).text()).toContain("already has an account");
      expect(await t.books(email)).toHaveLength(1);
    });
  });
});

describe("when something breaks half-way", () => {
  it("finishes the same single book when the button is pressed again", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const steps = [
      "before /internal/app-signup",
      "after /internal/app-signup",
      "before /internal/claim-host",
      "after /internal/claim-host",
      "kv host",
      "kv tenant",
      "kv email",
      "kv passkey",
    ];
    for (const [index, step] of steps.entries()) {
      await withGateway(`crash-${index}`, async (t) => {
        const email = `crash-${index}@example.test`;
        const flow = await t.upToPasskey(email);
        let crashed = false;
        t.fault.before = (now) => {
          if (now === step && !crashed) {
            crashed = true;
            throw new Error(`crashed at ${step}`);
          }
        };
        const broken = await t.press(flow);
        expect(crashed, step).toBe(true);
        expect(await broken.text(), step).toContain("Try again");
        const done = await t.press(flow);
        expect(done.status, step).toBe(302);
        const accessToken = await t.token(done.headers.get("location"));
        expect(await (await t.call(accessToken, "get_overview")).text()).toContain(
          "subscription_required",
        );
        expect(await t.books(email), step).toHaveLength(1);
        expect(new Set(t.puts.filter((key) => key.startsWith("host:"))).size).toBe(1);
      });
    }
    quiet.mockRestore();
  });

  it("makes one book when the button is pressed twice at once", async () => {
    await withGateway("double", async (t) => {
      const flow = await t.upToPasskey("double@example.test");
      await Promise.all([t.press(flow), t.press(flow)]);
      expect(await t.books("double@example.test")).toHaveLength(1);
    });
  });

  it("takes another address when the first is someone else's", async () => {
    let asked = 0;
    const kv = {
      get: async (key: string) => {
        if (key.startsWith("host:cedar")) {
          asked += 1;
          if (asked === 1) return "tenant-other";
        }
        return env.KV.get(key);
      },
      list: (options: never) => env.KV.list(options),
      put: (key: string, value: string) => env.KV.put(key, value),
    };
    await withGateway(
      "collision",
      async (t) => {
        const flow = await t.upToPasskey("collision@example.test");
        expect((await t.press(flow)).status).toBe(302);
        expect(asked).toBeGreaterThan(1);
        expect(await t.books("collision@example.test")).toHaveLength(1);
      },
      { KV: kv as never },
    );
  });

  it("works while KV still says the new book does not exist", async () => {
    const written = new Set<string>();
    const kv = {
      get: (key: string) =>
        written.has(key) ? Promise.resolve(null) : env.KV.get(key),
      list: (options: never) => env.KV.list(options),
      put: async (key: string, value: string) => {
        written.add(key);
        await env.KV.put(key, value);
      },
    };
    await withGateway(
      "lag",
      async (t) => {
        const flow = await t.upToPasskey("lag@example.test");
        const done = await t.press(flow);
        const accessToken = await t.token(done.headers.get("location"));
        const reply = await t.call(accessToken, "get_overview");
        expect(reply.status).toBe(200);
        expect(await reply.text()).toContain("subscription_required");
      },
      { KV: kv as never },
    );
  });
});

describe("what is refused", () => {
  it("steps out of order, other sites, bad input and unknown flows", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await withGateway("order", async (t) => {
      const { flow } = await t.start("order@example.test");
      const early = await t.send("/oauth/signup/business", {
        flow,
        name: "X",
        template: "personal",
      });
      expect(await early.text()).toContain("Enter the code");
      expect((await t.passkeyFields(flow)).status).toBe(400);
      expect(await (await t.press(flow)).text()).toContain("Enter the code");
      expect(
        await (await t.send("/oauth/signup/code", { flow: "nope" })).text(),
      ).toContain("Start again");
      const query = await t.search();
      expect(
        (
          await t.send(
            `/oauth/signup/email${query}`,
            { email: "a@b.cd" },
            "https://evil.example",
          )
        ).status,
      ).toBe(403);
      const bad = await t.send(`/oauth/signup/email${query}`, {
        email: "not an email",
      });
      expect(await bad.text()).toContain("Enter a valid email address.");
      const redirect = await t.search("saldima-ios", "https://evil.example/x");
      const wrongPlace = await t.send(`/oauth/signup/email${redirect}`, {
        email: "a@b.cd",
      });
      expect(wrongPlace.status).toBe(400);

      await t.send("/oauth/signup/code", { flow, code: t.lastCode() });
      const nameless = await t.send("/oauth/signup/business", {
        flow,
        name: "  ",
        template: "personal",
      });
      expect(await nameless.text()).toContain("Enter your business name.");
      expect(await t.books("order@example.test")).toEqual([]);
    });
    quiet.mockRestore();
  });

  it("another owner's book, and strangers, at the internal call", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-signup-owned"));
    await setUpVerifiedOwnerWithSecret(stub, "owned@example.test", Date.now());
    const post = (secret: string) =>
      request(stub, "/internal/app-signup", {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ userId: "someone-new" }),
      });
    expect((await post("wrong")).status).toBe(403);
    expect((await post(env.PROVISION_SECRET)).status).toBe(409);
  });

  it("an email that could not be sent, without losing the person", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await withGateway(
      "mail-down",
      async (t) => {
        const { html } = await t.start("down@example.test");
        expect(html).toContain("couldn&#39;t send the email");
        expect(html).toContain('value="down@example.test"');
      },
      {
        EMAIL: {
          send: async () => {
            throw new Error("smtp down");
          },
        },
      },
    );
    quiet.mockRestore();
  });
});
