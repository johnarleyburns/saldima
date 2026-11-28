// SPDX-License-Identifier: AGPL-3.0-only

import type { SimplefinAccount } from "@saldima/importers";

import { FaultInjector } from "../faults.ts";

/**
 * Fakes SimpleFIN's own two-step HTTP surface (claim a one-time Setup Token,
 * then `GET /accounts?version=2`), mirroring `FakeStripe`: deterministic,
 * instant, and scriptable through a `FaultInjector`. No test anywhere using
 * this fake makes a real network call to SimpleFIN.
 *
 * `fetch` is a `typeof fetch`-compatible method, so it can be passed directly
 * as the `fetchImpl` argument to `claimSetupToken`/`fetchSimplefinAccounts`
 * (Node unit tests), or assigned to `globalThis.fetch` for a workerd runtime
 * test driving the real `/app/settings/bank-accounts/*` routes -- the `Book`
 * Durable Object runs in the same isolate as the test file, so a global
 * mock there reaches it too.
 */
export class FakeSimplefin {
  readonly claims: string[] = [];
  readonly accountFetches: string[] = [];
  private readonly accessUrlByClaimUrl = new Map<string, string>();
  private readonly accountsByAccessUrl = new Map<string, SimplefinAccount[]>();
  private readonly claimedUrls = new Set<string>();
  private counter = 0;

  constructor(readonly faults = new FaultInjector()) {}

  /**
   * Registers a one-time Setup Token: claiming it returns a freshly-minted
   * Access URL that will then list `accounts`. Returns the base64 Setup
   * Token a user would paste in, and the Access URL it claims to (useful for
   * asserting what a test expects back).
   */
  addConnection(accounts: SimplefinAccount[] = []): {
    setupToken: string;
    accessUrl: string;
  } {
    this.counter += 1;
    const claimUrl = `https://bridge.simplefin.test/claim/${this.counter}`;
    const accessUrl = `https://user${this.counter}:pass${this.counter}@bridge.simplefin.test/simplefin`;
    this.accessUrlByClaimUrl.set(claimUrl, accessUrl);
    this.accountsByAccessUrl.set(accessUrl, accounts);
    return { setupToken: btoa(claimUrl), accessUrl };
  }

  /** Replaces what an already-claimed Access URL returns on the next sync. */
  setAccounts(accessUrl: string, accounts: SimplefinAccount[]): void {
    this.accountsByAccessUrl.set(accessUrl, accounts);
  }

  readonly fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    this.faults.throwIfPlanned("simplefin.fetch");
    if (init?.method === "POST" && this.accessUrlByClaimUrl.has(url)) {
      if (this.claimedUrls.has(url)) {
        return new Response("setup token already claimed", { status: 403 });
      }
      this.claimedUrls.add(url);
      this.claims.push(url);
      return new Response(this.accessUrlByClaimUrl.get(url) ?? "");
    }
    const match = /^(.*)\/accounts\?version=2$/.exec(url);
    const accessUrl = match?.[1];
    if (accessUrl) {
      this.accountFetches.push(accessUrl);
      const accounts = this.accountsByAccessUrl.get(accessUrl);
      if (!accounts) return new Response("unknown access url", { status: 403 });
      return Response.json({ accounts });
    }
    return new Response("not found", { status: 404 });
  };
}
