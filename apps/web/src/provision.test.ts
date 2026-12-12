// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { InMemoryKeyValueStore } from "../../../packages/testkit/src/storage/memory-kv.ts";
import { hostsForEmail } from "./email-lookup.ts";
import { InMemoryFaux } from "./provision.test-fakes.ts";
import { provisionTenant, TenantExistsError } from "./provision.ts";

// Models book.ts's `internalClaimHost`: a real atomic check-and-set, one
// winner per host, backed by a shared `Map` so several `deps()` fixtures
// in the same test can race against the same claim. The check and the
// set happen with no `await` between them, matching the real Durable
// Object's own single-threaded guarantee -- see the file doc comment on
// `provisionTenant`'s race test below for why that property is what
// makes the race reproducible step by step without ever sleeping.
function fakeClaimHost(claims = new Map<string, string>()) {
  return async (host: string, tenantId: string): Promise<boolean> => {
    const existing = claims.get(host);
    if (existing !== undefined) return existing === tenantId;
    claims.set(host, tenantId);
    return true;
  };
}

function deps(claims = new Map<string, string>()) {
  const kv = new InMemoryKeyValueStore();
  const email = new InMemoryFaux();
  return {
    kv,
    email,
    provisionBook: async (tenantId: string) => ({
      setupToken: `token-${tenantId}`,
    }),
    claimHost: fakeClaimHost(claims),
    domain: "saldima.com",
    suffix: "-dev",
  };
}

describe("tenant provisioning", () => {
  it("maps the host, provisions the Book and emails a setup link", async () => {
    const d = deps();
    const result = await provisionTenant(d, {
      name: "acme",
      email: "owner@example.test",
      plan: "yearly",
    });
    expect(result.host).toBe("acme-dev.saldima.com");
    expect(result.tenantId).toMatch(/^tenant-[0-9a-f]{32}$/);
    expect(result.setupUrl).toBe(
      `https://acme-dev.saldima.com/app/setup?token=token-${result.tenantId}`,
    );
    expect(await d.kv.get("host:acme-dev.saldima.com")).toBe(result.tenantId);
    expect(d.email.messages).toHaveLength(1);
    expect(d.email.messages[0]?.to).toBe("owner@example.test");
    expect(d.email.messages[0]?.text).toContain(result.setupUrl);

    // Indexed so /signin's "email me my book's address" option (#169) can
    // map this owner's email back to their real tenant host.
    expect(await hostsForEmail(d.kv, "owner@example.test")).toEqual([
      "acme-dev.saldima.com",
    ]);
  });

  it("refuses an already-claimed host", async () => {
    const d = deps();
    await d.kv.put("host:acme-dev.saldima.com", "tenant-existing");
    await expect(
      provisionTenant(d, {
        name: "acme",
        email: "owner@example.test",
        plan: "monthly",
      }),
    ).rejects.toBeInstanceOf(TenantExistsError);
  });

  // Real incident this fixes: two near-simultaneous signups for the same
  // name both pass the KV pre-check (both read `null` for `host:<host>`
  // before either has written it), so without a real atomic
  // check-and-set, both provisioning calls succeed and the second
  // `kv.put("host:...", ...)` silently repoints the address at the
  // second book, orphaning the first owner's. `Promise.all` on two
  // un-awaited `provisionTenant()` calls reproduces this deterministically
  // (no sleeping, no polling): each call only yields at its own `await`
  // points, so the two interleave step by step in call order, hitting
  // exactly the same race window a production deployment would.
  it("lets exactly one of two near-simultaneous signups for the same name win, never repointing the loser's host", async () => {
    const kv = new InMemoryKeyValueStore();
    const claims = new Map<string, string>();
    const input = {
      name: "acme",
      email: "owner@example.test",
      plan: "yearly" as const,
    };
    const depsFor = () => ({
      kv,
      email: new InMemoryFaux(),
      provisionBook: async (tenantId: string) => ({ setupToken: `token-${tenantId}` }),
      claimHost: fakeClaimHost(claims),
      domain: "saldima.com",
      suffix: "-dev",
    });

    const [first, second] = await Promise.allSettled([
      provisionTenant(depsFor(), input),
      provisionTenant(depsFor(), input),
    ]);

    const outcomes = [first, second];
    const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      TenantExistsError,
    );

    // The KV mapping is exactly the winner's own tenantId -- never
    // overwritten by the loser, which must never have reached its own
    // `kv.put("host:...")` at all.
    const winner = (fulfilled[0] as PromiseFulfilledResult<{ tenantId: string }>).value;
    expect(await kv.get("host:acme-dev.saldima.com")).toBe(winner.tenantId);
  });
});
