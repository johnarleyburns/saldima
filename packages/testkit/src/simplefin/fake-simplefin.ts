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
   *
   * Each connection gets its own host (`bridge<N>.simplefin.test`), not just
   * its own credentials on a shared host: `findByCredentialFreeUrl` below
   * looks a stored connection up by its credential-free URL (production
   * strips credentials before ever making the real request -- see
   * `splitAccessUrl` in `@saldima/importers`), so two connections sharing
   * one host would be indistinguishable there regardless of their
   * different usernames/passwords, and the lookup would silently resolve
   * to whichever one happened to be inserted first. Real distinct
   * SimpleFIN connections (different bridges, or even the same bridge
   * claimed twice) are never actually ambiguous like that, so this fake
   * isn't either -- this matters for real multi-link scenarios like the
   * Accounts page's "Sync all linked bank accounts" bulk action, which a
   * test needs to exercise against more than one real connection at once.
   */
  addConnection(accounts: SimplefinAccount[] = []): {
    setupToken: string;
    accessUrl: string;
  } {
    this.counter += 1;
    const host = `bridge${this.counter}.simplefin.test`;
    const claimUrl = `https://${host}/claim/${this.counter}`;
    const accessUrl = `https://user${this.counter}:pass${this.counter}@${host}/simplefin`;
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
    // Mirrors real `fetch()`: every runtime this app targets (Node,
    // workerd, browsers) throws a `TypeError` before ever reaching the
    // network when handed a URL with embedded userinfo, instead of
    // sending it as Basic Auth. A fake that accepted a credentialed URL
    // here would pass in tests while production always threw this exact
    // TypeError -- which is the real bug this fake exists to catch.
    if (/^https?:\/\/[^/]*:[^/]*@/.test(url)) {
      throw new TypeError(
        `Request cannot be constructed from a URL that includes credentials: ${url}`,
      );
    }
    this.faults.throwIfPlanned("simplefin.fetch");
    if (init?.method === "POST" && this.accessUrlByClaimUrl.has(url)) {
      if (this.claimedUrls.has(url)) {
        return new Response("setup token already claimed", { status: 403 });
      }
      this.claimedUrls.add(url);
      this.claims.push(url);
      return new Response(this.accessUrlByClaimUrl.get(url) ?? "");
    }
    const match = /^(.*)\/accounts\?(.*)$/.exec(url);
    const credentialFreeBase = match?.[1];
    const queryString = match?.[2];
    if (credentialFreeBase && queryString !== undefined) {
      const params = new URLSearchParams(queryString);
      if (params.get("version") !== "2")
        return new Response("not found", { status: 404 });
      this.faults.throwIfPlanned("simplefin.accounts");
      const entry = this.findByCredentialFreeUrl(credentialFreeBase);
      if (!entry) return new Response("unknown access url", { status: 403 });
      const headers = new Headers(init?.headers);
      const expectedAuth = this.authorizationHeaderFor(entry.accessUrl);
      if (headers.get("Authorization") !== expectedAuth) {
        return new Response("missing or incorrect Authorization header", {
          status: 403,
        });
      }
      this.accountFetches.push(entry.accessUrl);
      const startDateParam = params.get("start-date");
      // Real fidelity, confirmed against real SimpleFIN client
      // implementations: the protocol spec marks `start-date` optional and
      // never documents a default, but real bridges do not return "all
      // history" when it's omitted -- they return no transaction history
      // at all, even for an account with real history. This is the exact
      // real bug ("sync said 0 transactions") this fake exists to let a
      // test reproduce; production must always send `start-date` (see
      // `fetchSimplefinAccounts` in `@saldima/importers`'s `simplefin.ts`).
      const accounts =
        startDateParam === null
          ? entry.accounts.map((account) => ({ ...account, transactions: [] }))
          : entry.accounts.map((account) => ({
              ...account,
              // `account.transactions` is itself allowed to be absent -- a
              // test deliberately registering a malformed/incomplete
              // real-world response (the field is optional per the real
              // SimpleFIN protocol spec) -- and this fake stays a
              // faithful transport in that case: it reflects that exact
              // missing shape back out (`JSON.stringify` drops an
              // `undefined` value, so the key disappears entirely, same
              // as a real bridge omitting it) rather than itself
              // papering over a shape production code must handle.
              transactions: account.transactions
                ? account.transactions.filter(
                    (transaction) =>
                      transaction.posted === 0 ||
                      transaction.posted >= Number(startDateParam),
                  )
                : account.transactions,
            }));
      return Response.json({ accounts });
    }
    return new Response("not found", { status: 404 });
  };

  /**
   * The real `accessUrl` (credentials still embedded) is the map key;
   * production code must now send the credential-free form of that same
   * URL (see `splitAccessUrl` in `@saldima/importers`'s `simplefin.ts`),
   * so this looks a stored connection up by comparing against each
   * stored URL with its own userinfo stripped the same way.
   */
  private findByCredentialFreeUrl(
    credentialFreeBase: string,
  ): { accessUrl: string; accounts: SimplefinAccount[] } | null {
    for (const [accessUrl, accounts] of this.accountsByAccessUrl) {
      if (accessUrl.replace(/\/\/[^/@]*@/, "//") === credentialFreeBase) {
        return { accessUrl, accounts };
      }
    }
    return null;
  }

  private authorizationHeaderFor(accessUrl: string): string {
    const { username, password } = new URL(accessUrl);
    return `Basic ${btoa(`${decodeURIComponent(username)}:${decodeURIComponent(password)}`)}`;
  }
}
