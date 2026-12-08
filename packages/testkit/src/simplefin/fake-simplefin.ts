// SPDX-License-Identifier: AGPL-3.0-only

import type {
  SimplefinAccount,
  SimplefinErrlistEntry,
  SimplefinTransaction,
} from "@saldima/importers";

import { FaultInjector } from "../faults.ts";

/** The `errlist` shape this fake sends over the wire, mirroring the real
 * protocol's snake_case field names (`account_id`/`conn_id`) exactly, since
 * `fetchSimplefinAccounts` parses the response as real JSON off the wire,
 * not as a `SimplefinErrlistEntry` -- see `parseSimplefinErrlist` in
 * `@saldima/importers`'s `simplefin.ts`. */
interface WireErrlistEntry {
  code: string;
  msg: string;
  account_id?: string;
  conn_id?: string;
}

function toWireErrlistEntry(entry: SimplefinErrlistEntry): WireErrlistEntry {
  return {
    code: entry.code,
    msg: entry.msg,
    ...(entry.accountId !== undefined ? { account_id: entry.accountId } : {}),
    ...(entry.connId !== undefined ? { conn_id: entry.connId } : {}),
  };
}

/**
 * Truncates to the `cap` most-recently-posted transactions, exempting
 * pending (`posted === 0`) ones -- see `setTransactionCap`. `undefined`
 * (the field genuinely absent, which the real protocol allows) passes
 * through unchanged; capping an absent field makes no sense.
 */
function applyTransactionCap(
  transactions: readonly SimplefinTransaction[] | undefined,
  cap: number,
): readonly SimplefinTransaction[] | undefined {
  if (!transactions) return transactions;
  const pending = transactions.filter((transaction) => transaction.posted === 0);
  const posted = transactions
    .filter((transaction) => transaction.posted !== 0)
    .slice()
    .sort((a, b) => b.posted - a.posted)
    .slice(0, cap);
  return [...pending, ...posted].sort((a, b) => a.posted - b.posted);
}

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
  /**
   * The exact `<base>/accounts?...` URL (query string and all) sent on
   * every real account fetch, in order -- unlike `accountFetches` (just
   * the access URL, for "was this connection ever queried" assertions),
   * this is what a test needs to trace the real `start-date` value a
   * caller computed and sent, e.g. to confirm a 365-day resync's lookback
   * reaches the wire unmolested.
   */
  readonly accountFetchUrls: string[] = [];
  private readonly accessUrlByClaimUrl = new Map<string, string>();
  private readonly accountsByAccessUrl = new Map<string, SimplefinAccount[]>();
  private readonly errlistByAccessUrl = new Map<string, SimplefinErrlistEntry[]>();
  private readonly transactionCapByAccessUrl = new Map<string, number>();
  private readonly dateRangeCapDaysByAccessUrl = new Map<string, number>();
  private readonly historyFloorByAccessUrl = new Map<string, number>();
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

  /**
   * Makes this Access URL's next response carry the given `errlist` entries
   * (the real protocol's structured diagnostics -- see `SimplefinErrlistEntry`
   * in `@saldima/importers`), on every account fetch until changed again.
   * Pass `[]` (the default when never called) to go back to a clean
   * response with no errors. Useful for testing the honest-truncation path:
   * a real bridge reporting `act.missingdata` ("Incomplete transaction
   * listing. Try again later.") for an account instead of silently
   * returning less history than asked for.
   */
  setErrlist(accessUrl: string, entries: SimplefinErrlistEntry[]): void {
    this.errlistByAccessUrl.set(accessUrl, entries);
  }

  /**
   * Simulates a real bridge-side cap: regardless of `start-date` or how
   * much history is registered via `addConnection`/`setAccounts`, every
   * account's `transactions` in this Access URL's response is truncated to
   * at most `cap` entries, keeping the most-recently-posted ones (pending,
   * `posted === 0`, transactions are exempt from the cap, same as they're
   * exempt from `start-date` filtering above). This models a real,
   * documented-nowhere external constraint some bridges are reported to
   * have -- a hard transaction-count ceiling with no pagination escape
   * hatch -- as distinct from this fake's `start-date` filtering, which
   * models the protocol's own documented behaviour. Call with no `cap` (or
   * `undefined`) to remove a previously-set cap.
   */
  setTransactionCap(accessUrl: string, cap: number | undefined): void {
    if (cap === undefined) {
      this.transactionCapByAccessUrl.delete(accessUrl);
    } else {
      this.transactionCapByAccessUrl.set(accessUrl, cap);
    }
  }

  /**
   * Models the real, confirmed external constraint behind a real owner's
   * incident report (PR #163's follow-up): at least one real bank's
   * SimpleFIN bridge rejects -- by silently narrowing, not erroring -- any
   * single request whose `start-date`..`end-date` window is wider than
   * `capDays`, reporting it through `errlist` with the exact wording that
   * bridge used: "Requested date range exceeds limit of {capDays} days and
   * was capped." Unlike `setTransactionCap` (a flat count regardless of the
   * window requested), this is about the *width of a single request*, so a
   * caller that chunks its request into narrower windows (see
   * `apps/web/src/book.ts`'s chunked backfill) can get past it instead of
   * losing history -- the whole reason that feature exists.
   *
   * Only takes effect when the request carries an explicit `end-date`: this
   * fake has no clock of its own, so with no `end-date` to measure the
   * window's width against, there is nothing to compare `capDays` to. A
   * real bridge may well also cap a `start-date`-only request against its
   * own idea of "now" (this is exactly what the real incident looked like),
   * but this fake models the width-bounded case precisely instead of
   * reaching for a wall clock -- production always sends an explicit
   * `end-date` for every chunked request for this exact reason (see
   * `fetchSimplefinAccounts`'s own doc comment).
   *
   * Call with no `capDays` (or `undefined`) to remove a previously-set cap.
   */
  setDateRangeCapDays(accessUrl: string, capDays: number | undefined): void {
    if (capDays === undefined) {
      this.dateRangeCapDaysByAccessUrl.delete(accessUrl);
    } else {
      this.dateRangeCapDaysByAccessUrl.set(accessUrl, capDays);
    }
  }

  /**
   * Models a different real, documented-nowhere external constraint than
   * either cap above: a bridge (or the institution behind it) whose own
   * backing store simply has no transaction record at all before a fixed
   * instant -- e.g. because the connection only started retaining history
   * once it was linked, regardless of how far back a caller's `start-date`
   * reaches. This is a genuine data-availability floor, not a per-request
   * limit: unlike `setDateRangeCapDays` (too *wide* a single request gets
   * narrowed, with an honest `errlist` explanation) or `setTransactionCap`
   * (too *many* matching transactions in one response get trimmed to the
   * most recent, also within the requested window), a request entirely
   * before this floor gets back a plain, empty `transactions: []` -- no
   * `errlist` entry, because from the bridge's own point of view nothing
   * is being withheld, there is simply nothing there. Applied *before*
   * `start-date`/`end-date` filtering (the floor is on what the bridge
   * even has, not on what it chooses to return from what it has), so a
   * caller cannot work around it no matter how it shapes its request --
   * this is the real root cause behind "every month before some point
   * reports 0 transactions and 'succeeded', with no explanation at all",
   * as distinct from a narrower per-request cap a caller genuinely can
   * chunk its way past. Call with no `floorSeconds` (or `undefined`) to
   * remove a previously-set floor.
   */
  setHistoryAvailableFrom(accessUrl: string, floorSeconds: number | undefined): void {
    if (floorSeconds === undefined) {
      this.historyFloorByAccessUrl.delete(accessUrl);
    } else {
      this.historyFloorByAccessUrl.set(accessUrl, floorSeconds);
    }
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
      this.accountFetchUrls.push(url);
      const startDateParam = params.get("start-date");
      const endDateParam = params.get("end-date");
      // History floor: see `setHistoryAvailableFrom`. Applied to the full
      // registered dataset *before* the request's own `start-date`/
      // `end-date` filtering below -- this models the bridge's backing
      // store genuinely having nothing before this instant, not a
      // per-request cap, so it applies no matter what window is asked for.
      const historyFloor = this.historyFloorByAccessUrl.get(entry.accessUrl);
      const withinHistoryFloor =
        historyFloor === undefined
          ? entry.accounts
          : entry.accounts.map((account) => ({
              ...account,
              transactions: account.transactions
                ? account.transactions.filter(
                    (transaction) =>
                      transaction.posted === 0 || transaction.posted >= historyFloor,
                  )
                : account.transactions,
            }));
      // Real fidelity, confirmed against real SimpleFIN client
      // implementations: the protocol spec marks `start-date` optional and
      // never documents a default, but real bridges do not return "all
      // history" when it's omitted -- they return no transaction history
      // at all, even for an account with real history. This is the exact
      // real bug ("sync said 0 transactions") this fake exists to let a
      // test reproduce; production must always send `start-date` (see
      // `fetchSimplefinAccounts` in `@saldima/importers`'s `simplefin.ts`).
      const startFiltered =
        startDateParam === null
          ? withinHistoryFloor.map((account) => ({ ...account, transactions: [] }))
          : withinHistoryFloor.map((account) => ({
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
      // `end-date` is exclusive per the real protocol spec ("restricted to
      // those before (but not on) this Unix epoch timestamp"). Added for
      // the chunked backfill feature -- see `fetchSimplefinAccounts`'s own
      // doc comment for why production now always pairs it with
      // `start-date`.
      const accounts =
        endDateParam === null
          ? startFiltered
          : startFiltered.map((account) => ({
              ...account,
              transactions: account.transactions
                ? account.transactions.filter(
                    (transaction) =>
                      transaction.posted === 0 ||
                      transaction.posted < Number(endDateParam),
                  )
                : account.transactions,
            }));
      const cap = this.transactionCapByAccessUrl.get(entry.accessUrl);
      const cappedAccounts =
        cap === undefined
          ? accounts
          : accounts.map((account) => ({
              ...account,
              transactions: applyTransactionCap(account.transactions, cap),
            }));
      // Date-range cap: see `setDateRangeCapDays`. Only ever triggers with
      // an explicit `end-date` present, since that's the fake's only
      // reference point for "now" -- it has no clock of its own.
      const rangeCapDays = this.dateRangeCapDaysByAccessUrl.get(entry.accessUrl);
      let finalAccounts = cappedAccounts;
      const rangeCapErrlist: WireErrlistEntry[] = [];
      if (
        rangeCapDays !== undefined &&
        startDateParam !== null &&
        endDateParam !== null
      ) {
        const requestedSeconds = Number(endDateParam) - Number(startDateParam);
        const capSeconds = rangeCapDays * 24 * 60 * 60;
        if (requestedSeconds > capSeconds) {
          const effectiveStart = Number(endDateParam) - capSeconds;
          finalAccounts = cappedAccounts.map((account) => ({
            ...account,
            transactions: account.transactions
              ? account.transactions.filter(
                  (transaction) =>
                    transaction.posted === 0 || transaction.posted >= effectiveStart,
                )
              : account.transactions,
          }));
          for (const account of finalAccounts) {
            rangeCapErrlist.push({
              code: "act.missingdata",
              msg: `Requested date range exceeds limit of ${rangeCapDays} days and was capped.`,
              account_id: account.id,
            });
          }
        }
      }
      const errlist = [
        ...(this.errlistByAccessUrl.get(entry.accessUrl) ?? []).map(toWireErrlistEntry),
        ...rangeCapErrlist,
      ];
      return Response.json({ accounts: finalAccounts, errlist });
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
