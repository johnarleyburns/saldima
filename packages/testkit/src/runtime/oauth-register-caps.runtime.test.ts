// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Drives the real Book Durable Object + SQLite over HTTP, in workerd, the
// same way the other runtime suites do -- proving DCR's abuse-resistant
// caps against the real runtime: a bounded redirect_uris count/length, a
// per-IP rate limit, and opportunistic cleanup of clients that never
// complete a real consent approval.

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): BookStubLike;
}

interface BookStubLike {
  fetch(request: Request): Promise<Response>;
}

interface SqlStateLike {
  storage: {
    sql: { exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] } };
  };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

async function register(
  stub: BookStubLike,
  body: Record<string, unknown>,
  ip = "203.0.113.1",
): Promise<Response> {
  return stub.fetch(
    new Request("https://alice.localhost/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
      body: JSON.stringify(body),
    }),
  );
}

/** Reaches past the DO's own fetch handler to back-date a client's `created_at`. */
async function backDateClient(
  stub: BookStubLike,
  clientId: string,
  iso: string,
): Promise<void> {
  await runInDurableObject(
    stub as Parameters<typeof runInDurableObject>[0],
    (_instance: unknown, state: unknown) => {
      (state as SqlStateLike).storage.sql.exec(
        "UPDATE gcw_oauth_clients SET created_at = ? WHERE client_id = ?",
        iso,
        clientId,
      );
    },
  );
}

describe("DCR (/oauth/register) abuse-resistant caps in workerd", () => {
  it("rejects more than 10 redirect_uris", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-dcr-too-many-uris"));
    const redirectUris = Array.from(
      { length: 11 },
      (_, i) => `https://client.example/callback-${i}`,
    );
    const response = await register(stub, {
      client_name: "Too Many URIs",
      redirect_uris: redirectUris,
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("invalid_redirect_uri");
  });

  it("rejects a redirect_uri longer than 2KB", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-dcr-long-uri"));
    const longUri = `https://client.example/${"a".repeat(2050)}`;
    const response = await register(stub, {
      client_name: "Long URI",
      redirect_uris: [longUri],
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("invalid_redirect_uri");
  });

  it("rate-limits repeated registrations from the same IP", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-dcr-rate-limit"));
    const ip = "198.51.100.7";
    let lastStatus = 0;
    for (let i = 0; i < 21; i += 1) {
      const response = await register(
        stub,
        {
          client_name: `Client ${i}`,
          redirect_uris: ["https://client.example/callback"],
        },
        ip,
      );
      lastStatus = response.status;
      if (i < 20) expect(response.status).toBe(201);
    }
    expect(lastStatus).toBe(429);

    // A different IP is unaffected.
    const other = await register(
      stub,
      { client_name: "Other IP", redirect_uris: ["https://client.example/callback"] },
      "198.51.100.8",
    );
    expect(other.status).toBe(201);
  });
});

describe("DCR unauthorized-client cleanup in workerd", () => {
  it("deletes a never-authorized client older than 48h on the next registration, keeps a recent one", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-dcr-cleanup"));
    const staleResponse = await register(stub, {
      client_name: "Stale Unauthorized",
      redirect_uris: ["https://stale.example/callback"],
    });
    expect(staleResponse.status).toBe(201);
    const { client_id: staleClientId } = (await staleResponse.json()) as {
      client_id: string;
    };
    await backDateClient(
      stub,
      staleClientId,
      new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString(),
    );

    const recentResponse = await register(
      stub,
      {
        client_name: "Recent Unauthorized",
        redirect_uris: ["https://recent.example/callback"],
      },
      "198.51.100.9",
    );
    expect(recentResponse.status).toBe(201);
    const { client_id: recentClientId } = (await recentResponse.json()) as {
      client_id: string;
    };

    // Trigger the opportunistic cleanup via one more registration.
    await register(
      stub,
      { client_name: "Trigger", redirect_uris: ["https://trigger.example/callback"] },
      "198.51.100.10",
    );

    const staleAuthorize = await stub.fetch(
      new Request(
        `https://alice.localhost/oauth/authorize?response_type=code&client_id=${staleClientId}&redirect_uri=${encodeURIComponent("https://stale.example/callback")}&code_challenge=x&code_challenge_method=S256`,
        { redirect: "manual" },
      ),
    );
    expect(staleAuthorize.status).toBe(400); // "Unknown MCP client" -- gone.

    const recentAuthorize = await stub.fetch(
      new Request(
        `https://alice.localhost/oauth/authorize?response_type=code&client_id=${recentClientId}&redirect_uri=${encodeURIComponent("https://recent.example/callback")}&code_challenge=x&code_challenge_method=S256`,
        { redirect: "manual" },
      ),
    );
    // Still known (redirected to login, not "Unknown MCP client").
    expect(recentAuthorize.status).toBe(302);
  });
});
