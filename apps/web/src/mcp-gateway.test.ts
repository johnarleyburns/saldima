// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { InMemoryKeyValueStore } from "../../../packages/testkit/src/storage/memory-kv.ts";
import { createApp } from "./app.ts";
import {
  decodeGatewayToken,
  encodeGatewayToken,
  tenantGatewayClientId,
} from "./mcp-gateway-shared.ts";

describe("gateway token encoding and tenant routing", () => {
  it("round-trips a tenant id and opaque tenant token", () => {
    const token = encodeGatewayToken("tenant-test3", "opaque-tenant-secret");
    expect(decodeGatewayToken(token)).toEqual({
      tenantId: "tenant-test3",
      tenantToken: "opaque-tenant-secret",
    });
    expect(tenantGatewayClientId("client-123")).toBe("saldima-mcp-gateway:client-123");
  });

  it("rejects malformed, wrong-version, or unsafe-tenant tokens", () => {
    expect(decodeGatewayToken("")).toBeNull();
    expect(decodeGatewayToken("smp0.abc.def")).toBeNull();
    expect(decodeGatewayToken("smp1.bm90LWEtdGVuYW50.c2VjcmV0")).toBeNull();
    expect(() => encodeGatewayToken("../evil", "secret")).toThrow(RangeError);
    expect(() => encodeGatewayToken("tenant-a", "")).toThrow(RangeError);
  });
});

describe("gateway module isolation", () => {
  it("does not import Book, XML/domain, or primary book storage code", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./mcp-gateway.ts", import.meta.url)),
      "utf8",
    );
    const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
    const forbidden = [
      "./book.ts",
      "./book-xml-store.ts",
      "./mcp-tools.ts",
      "./receipt-store.ts",
      "./vault-store.ts",
      "./book-backups.ts",
      "@saldima/gnucash",
    ];
    for (const specifier of imports) {
      expect(forbidden).not.toContain(specifier);
    }
    expect(source).not.toContain("gnc-v2");
    expect(source).not.toContain(".R2");
  });
});

describe("public MCP landing and gateway host routing", () => {
  const fakeEnv = (gatewayHandler?: (request: Request) => Promise<Response>) => {
    const kv = new InMemoryKeyValueStore();
    return {
      kv,
      env: {
        KV: kv,
        R2: {} as never,
        BOOK: {
          idFromName(name: string) {
            return name;
          },
          get() {
            return {
              async fetch(request: Request) {
                return new Response(`${new URL(request.url).pathname}:book`);
              },
            };
          },
        },
        MCP_HOST: "mcp.saldima.com",
        MCP_PUBLIC_URL: "https://mcp.saldima.com/mcp",
        MCP_GATEWAY: {
          idFromName(name: string) {
            return name;
          },
          get() {
            return {
              async fetch(request: Request) {
                return gatewayHandler
                  ? gatewayHandler(request)
                  : new Response(`gateway:${new URL(request.url).pathname}`);
              },
            };
          },
        },
      },
    };
  };

  it("serves public docs at /mcp on the root domain and /llms.txt", async () => {
    const { env } = fakeEnv();
    const app = createApp();
    const landing = await app.request("http://localhost/mcp", {}, env);
    expect(landing.status).toBe(200);
    const html = await landing.text();
    expect(html).toContain("https://mcp.saldima.com/mcp");
    expect(html).toContain("One connector address");
    expect(html).not.toContain("<script");

    const llms = await app.request("http://localhost/llms.txt", {}, env);
    expect(llms.status).toBe(200);
    expect(await llms.text()).toContain("https://mcp.saldima.com/mcp");
  });

  it("routes the demo host root to one-click demo login and shows demo links on marketing pages", async () => {
    const { kv, env } = fakeEnv();
    const demoEnv = { ...env, DEMO_HOST: "demo.saldima.com" };
    await kv.put("host:demo.saldima.com", "tenant-demo");
    const app = createApp();

    const root = await app.request("http://demo.saldima.com/", {}, demoEnv);
    expect(root.status).toBe(302);
    expect(root.headers.get("location")).toBe("/app/demo");

    const normalRoot = await app.request("http://alice.localhost/", {}, demoEnv);
    expect(normalRoot.status).toBe(302);
    expect(normalRoot.headers.get("location")).toBe("/app");

    const landing = await app.request("http://localhost/", {}, demoEnv);
    expect(landing.status).toBe(200);
    expect(await landing.text()).toContain("Try the live demo");

    const mcp = await app.request("http://localhost/mcp", {}, demoEnv);
    expect(mcp.status).toBe(200);
    const mcpHtml = await mcp.text();
    expect(mcpHtml).toContain("Try the demo book");
    expect(mcpHtml).toContain("Open the demo Saldima book");
  });

  it("fails closed on the reviewer demo admin route without the configured secret", async () => {
    const { env } = fakeEnv();
    const app = createApp();
    const withoutSecret = await app.request(
      "http://www.saldima.com/internal/admin/demo-tenant",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      env,
    );
    expect(withoutSecret.status).toBe(404);
    const wrongSecret = await app.request(
      "http://www.saldima.com/internal/admin/demo-tenant",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer wrong",
        },
        body: "{}",
      },
      {
        ...env,
        DEMO_ADMIN_TOKEN: "right-secret",
        REVIEWER_DEMO_HOST: "reviewer-demo.example",
      },
    );
    expect(wrongSecret.status).toBe(404);
  });

  it("routes the universal MCP host to the gateway and blocks per-tenant MCP/OAuth URLs", async () => {
    const { env } = fakeEnv();
    const app = createApp();

    const gateway = await app.request(
      "http://mcp.saldima.com/oauth/authorize?client_id=x",
      {},
      env,
    );
    expect(gateway.status).toBe(200);
    expect(await gateway.text()).toBe("gateway:/oauth/authorize");

    const gatewayMcp = await app.request(
      "http://mcp.saldima.com/mcp",
      { method: "POST" },
      env,
    );
    expect(gatewayMcp.status).toBe(200);
    expect(await gatewayMcp.text()).toBe("gateway:/mcp");

    const tenantMcp = await app.request(
      "http://alice.localhost/mcp",
      { method: "POST" },
      env,
    );
    expect(tenantMcp.status).toBe(404);
    expect(await tenantMcp.text()).toContain("https://mcp.saldima.com/mcp");

    const tenantOauth = await app.request(
      "http://alice.localhost/oauth/register",
      {
        method: "POST",
      },
      env,
    );
    expect(tenantOauth.status).toBe(404);

    const tenantDiscovery = await app.request(
      "http://alice.localhost/.well-known/oauth-authorization-server",
      {},
      env,
    );
    expect(tenantDiscovery.status).toBe(404);
  });
});
