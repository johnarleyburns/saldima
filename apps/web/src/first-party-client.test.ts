// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { type AppBindings, createApp } from "./app.ts";
import {
  appleAppSiteAssociation,
  firstPartyClient,
  isReservedClientName,
} from "./first-party-client.ts";

const get = (url: string, more: Partial<AppBindings> = {}) =>
  createApp().request(url, {}, {
    KV: { get: async () => null, put: async () => undefined },
    ...more,
  } as unknown as AppBindings);

describe("the iPhone app's client", () => {
  it("has one redirect, plus a loopback one in local development only", () => {
    const only = ["https://saldima.com/ios/callback"];
    expect(firstPartyClient("production").redirectUris).toEqual(only);
    expect(firstPartyClient(undefined).redirectUris).toEqual(only);
    expect(firstPartyClient("Local").redirectUris).toEqual(only);
    expect(firstPartyClient("local").redirectUris).toEqual([
      ...only,
      "http://127.0.0.1:4321/callback",
    ]);
  });

  it("reserves its name however it is spelled", () => {
    for (const name of [
      "Saldima for iPhone",
      "SALDIMA FOR IPHONE",
      "Saldima\u00a0for\u200b iPhone!",
      "Ｓaldima for iPhone",
      "Saldima for iPhone 2",
    ]) {
      expect(isReservedClientName(name), name).toBe(true);
    }
    expect(isReservedClientName("ChatGPT")).toBe(false);
    expect(isReservedClientName("Saldima connector")).toBe(false);
  });
});

describe("Apple's associated-domains file", () => {
  it.each(["saldima.com", "www.saldima.com"])(
    "is served as JSON without a redirect on %s",
    async (host) => {
      const response = await get(
        `https://${host}/.well-known/apple-app-site-association`,
        { APPLE_TEAM_ID: "ABCDE12345" },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await response.json()).toEqual({
        webcredentials: { apps: ["ABCDE12345.guru.parso.saldima"] },
      });
    },
  );

  it("is absent until a real team id is set, and on other hosts", async () => {
    const path = "/.well-known/apple-app-site-association";
    expect((await get(`https://saldima.com${path}`)).status).toBe(404);
    expect(appleAppSiteAssociation("")).toBeNull();
    expect(appleAppSiteAssociation('X","evil')).toBeNull();
    const book = await get(`https://acme.saldima.com${path}`, {
      APPLE_TEAM_ID: "ABCDE12345",
      KV: { get: async () => "tenant-acme", put: async () => undefined },
    } as unknown as Partial<AppBindings>);
    expect(book.status).toBe(404);
  });
});

describe("the page a browser sees if the app does not open", () => {
  it("never repeats its query", async () => {
    const response = await get(
      "https://saldima.com/ios/callback?code=secret-code&state=<b>hi</b>",
    );
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("Return to the Saldima app");
    expect(body).not.toMatch(/secret-code|<b>hi|https?:/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });
});
