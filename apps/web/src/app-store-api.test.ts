// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import {
  fakeAppStore,
  unsignedJws,
} from "../../../packages/testkit/src/fake-app-store.ts";
import { fetchAppleSubscription, jwsPayload } from "./app-store-api.ts";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const TOKEN = "6F1C2F0E-6A53-4F55-9A39-0D5B0A6F1C11";
const active = {
  originalTransactionId: "2000000100",
  transactionIds: ["2000000101", "2000000102"],
  status: 1,
  expiresDate: NOW + 30 * DAY,
  appAccountToken: TOKEN,
};

async function store() {
  const apple = await fakeAppStore(() => NOW);
  return {
    ...apple,
    ask: (id: string, env: object = apple.env) =>
      fetchAppleSubscription(env, id, apple.fetch, NOW),
  };
}

describe("asking Apple about a purchase", () => {
  it("signs in as Apple expects, and reads the answer", async () => {
    const apple = await store();
    apple.set(active);
    expect(await apple.ask("2000000102")).toEqual({
      originalTransactionId: "2000000100",
      productId: "guru.parso.saldima.yearly",
      status: "active",
      expiresAt: "2026-07-01T12:00:00.000Z",
      willRenew: true,
      environment: "Production",
      appAccountToken: TOKEN.toLowerCase(),
    });
    expect(apple.calls).toEqual([
      "api.storekit.apple.com/inApps/v1/subscriptions/2000000102",
    ]);
  });

  it("accepts the key however it was pasted", async () => {
    const apple = await store();
    apple.set(active);
    const { APPLE_IAP_KEY: key } = apple.env;
    for (const pasted of [
      key.replaceAll("\n", "\\n"),
      key.replace(/-----[A-Z ]+-----/g, "").replace(/\s/g, ""),
      key.replaceAll("\n", "\r\n"),
    ]) {
      const env = { ...apple.env, APPLE_IAP_KEY: pasted };
      expect((await apple.ask("2000000100", env)).status).toBe("active");
    }
  });

  it("asks the sandbox only when production does not know the id", async () => {
    const apple = await store();
    apple.set({ ...active, environment: "Sandbox" });
    expect((await apple.ask("2000000100")).environment).toBe("Sandbox");
    expect(apple.calls.map((call) => call.split("/")[0])).toEqual([
      "api.storekit.apple.com",
      "api.storekit-sandbox.apple.com",
    ]);
    await expect(apple.ask("999")).rejects.toMatchObject({
      code: "purchase_not_found",
    });
  });

  it("uses the end of the grace period while in it", async () => {
    const apple = await store();
    apple.set({
      ...active,
      status: 4,
      expiresDate: NOW - DAY,
      gracePeriodExpiresDate: NOW + 15 * DAY,
      autoRenewStatus: 0,
    });
    expect(await apple.ask("2000000100")).toMatchObject({
      status: "grace",
      expiresAt: "2026-06-16T12:00:00.000Z",
      willRenew: false,
    });
  });

  it("does not recognise another app's or another product's purchase", async () => {
    for (const other of [
      { bundleId: "com.example.other" },
      { productId: "guru.parso.saldima.support.dev" },
      { status: 9 },
    ]) {
      const apple = await store();
      apple.set({ ...active, ...other });
      await expect(apple.ask("2000000100")).rejects.toMatchObject({
        code: "purchase_not_found",
      });
    }
    const apple = await store();
    for (const id of ["", "abc", "1/../2", "1".repeat(33)]) {
      await expect(apple.ask(id)).rejects.toMatchObject({ code: "purchase_not_found" });
    }
    expect(apple.calls).toEqual([]);
  });

  it("says Apple is unreachable for every kind of trouble, and never guesses", async () => {
    const apple = await store();
    apple.set(active);
    const replies: Array<() => Promise<Response>> = [
      async () => new Response("", { status: 401 }),
      async () => new Response("", { status: 429 }),
      async () => Response.json({ errorCode: 5000000 }, { status: 500 }),
      async () => new Response("<html>", { status: 503 }),
      async () => Response.json({ errorCode: 4040001 }, { status: 404 }),
      async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    ];
    for (const reply of replies) {
      apple.fault.reply = reply;
      await expect(apple.ask("2000000100")).rejects.toMatchObject({
        code: "apple_unreachable",
      });
    }
    apple.fault.reply = null;
    await expect(apple.ask("2000000100", {})).rejects.toMatchObject({
      code: "apple_unreachable",
    });
  });

  it("stops waiting for a silent Apple", async () => {
    const apple = await store();
    let limit: AbortSignal | null | undefined;
    await fetchAppleSubscription(
      apple.env,
      "1",
      (async (_url: string, init?: RequestInit) => {
        limit = init?.signal;
        return new Response("", { status: 500 });
      }) as typeof fetch,
      NOW,
    ).catch(() => undefined);
    expect(limit).toBeInstanceOf(AbortSignal);
  });

  it("uses the test address in local development only", async () => {
    const apple = await store();
    const test = { ...apple.env, APP_STORE_TEST_URL: "http://127.0.0.1:2526" };
    await apple.ask("5", { ...test, ENVIRONMENT: "production" }).catch(() => undefined);
    await apple.ask("5", { ...test, ENVIRONMENT: "local" }).catch(() => undefined);
    expect(apple.calls.map((call) => call.split("/")[0])).toEqual([
      "api.storekit.apple.com",
      "api.storekit-sandbox.apple.com",
      "127.0.0.1",
    ]);
  });
});

it("reads a JWS body, or says it is not one", () => {
  expect(jwsPayload(unsignedJws({ name: "Zoë" }))).toEqual({ name: "Zoë" });
  for (const bad of [
    undefined,
    5,
    "",
    "a",
    "a.b.c",
    "..",
    unsignedJws([]).slice(0, 9),
  ]) {
    expect(jwsPayload(bad)).toBeNull();
  }
});
