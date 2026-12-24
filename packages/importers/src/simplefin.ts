// SPDX-License-Identifier: AGPL-3.0-only

import { addDays, parseMoneyHalfUp } from "@saldima/gnucash";

import type { ImportRow } from "./types.ts";

export class SimplefinError extends Error {
  /**
   * `unreachable`: no usable answer, so trying again may work. `refused`:
   * SimpleFIN answered no, or what was sent could not be right.
   */
  readonly kind: "unreachable" | "refused";

  constructor(message: string, kind: "unreachable" | "refused" = "refused") {
    super(message);
    this.name = "SimplefinError";
    this.kind = kind;
  }
}

export interface SimplefinTransaction {
  readonly id: string;
  /** Unix seconds; `0` means the transaction is still pending. */
  readonly posted: number;
  /** Signed decimal string; positive = deposit, matching ImportRow.amount. */
  readonly amount: string;
  readonly description: string;
}

export interface SimplefinAccount {
  readonly id: string;
  readonly name: string;
  readonly balance: string;
  readonly transactions: readonly SimplefinTransaction[];
}

/**
 * One entry of the real SimpleFIN protocol's `errlist` (simplefin.org/
 * protocol.html, v2.0.0): a structured, bridge-reported error or warning on
 * the Account Set response, scoped to a connection (`connId`) or account
 * (`accountId`) when the bridge says so, or to nothing (general) otherwise.
 * `code` is a dotted prefix (`gen.`, `con.`, `act.`); two subcodes matter
 * most here because they are the bridge's own documented signal for
 * exactly the "returned less history than asked for" situation this type
 * exists to let callers detect instead of silently showing a shorter
 * history with no explanation: `act.missingdata` ("Incomplete transaction
 * listing. Try again later.") and `act.failed` ("Failed to get account
 * information. Try again later."), both account-scoped.
 */
export interface SimplefinErrlistEntry {
  readonly code: string;
  readonly msg: string;
  readonly accountId?: string;
  readonly connId?: string;
}

/**
 * The real protocol's Connection object (simplefin.org/protocol.html
 * v2.0.0), which deprecated the older per-account Organization object in
 * its favour: `conn_id`, `name`, `org_id`, `org_url` ("Domain name of the
 * financial institution"), `sfin_url`. The spec documents no "connection
 * established"/"consent given" timestamp anywhere on this object -- dug
 * into directly (and confirmed against the spec's own wording) while
 * investigating a real owner's "zero transactions for several leading
 * months" report, since a connection-creation date would have been
 * independent, concrete evidence either way. It isn't there to find.
 * Parsed and surfaced anyway, leniently, purely as diagnostic value this
 * app previously read nowhere and discarded entirely -- see
 * `fetchSimplefinAccounts`'s own doc comment.
 */
export interface SimplefinProtocolConnection {
  readonly connId?: string;
  readonly name: string;
  readonly orgId?: string;
  readonly orgUrl?: string;
  readonly sfinUrl?: string;
}

export interface SimplefinAccountsResult {
  readonly accounts: readonly SimplefinAccount[];
  /**
   * Parsed from the response's `errlist` (or, if absent, the deprecated
   * `errors` array of plain strings -- see the v2.0.0 changelog at
   * simplefin.org/protocol.html). Always `[]` when the bridge sent neither,
   * never `undefined`, so a caller can check `.length` unconditionally.
   */
  readonly errlist: readonly SimplefinErrlistEntry[];
  /**
   * Parsed from the response's top-level `connections` array (see
   * `SimplefinProtocolConnection`). Always `[]` when the bridge sent none, never
   * `undefined`. Diagnostic only today -- nothing in this app reads it to
   * make a decision -- but callers investigating a real sync discrepancy
   * (e.g. `apps/web/src/book.ts`'s backfill diagnostics) can log it
   * alongside a zero-result window instead of having nothing at all to
   * look at beyond "accounts" and "errlist".
   */
  readonly connections: readonly SimplefinProtocolConnection[];
}

/**
 * True for `localhost`, a bare IPv4 literal in a private/loopback/link-
 * local/"this network" range, or a bare IPv6 literal (bracketed, as
 * `URL.hostname` always renders one) in the loopback/link-local/unique-
 * local ranges. Deliberately a literal-hostname check only, not a DNS
 * lookup: `packages/importers` is pure (no network access of its own
 * beyond the `fetchImpl` callers inject), and a real DNS-rebinding attack
 * (a public-looking hostname that resolves to a private address at
 * request time) is out of scope for this fix -- see `assertSafeOutboundUrl`'s
 * own doc comment for why that's an acceptable, deliberate limit here.
 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    // The regex above guarantees each group is 1-3 ASCII digits, so
    // `Number(...)` here is always a valid non-negative integer -- no
    // further validation needed before the range checks below.
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 127) return true; // loopback (127.0.0.0/8)
    if (a === 10) return true; // private (10.0.0.0/8)
    if (a === 172 && b >= 16 && b <= 31) return true; // private (172.16.0.0/12)
    if (a === 192 && b === 168) return true; // private (192.168.0.0/16)
    if (a === 169 && b === 254) return true; // link-local (169.254.0.0/16)
    if (a === 0) return true; // "this network" (0.0.0.0/8)
    return false;
  }
  if (host.startsWith("[")) {
    if (host === "[::1]") return true; // loopback
    if (host === "[::]") return true; // unspecified
    if (host.startsWith("[fe8") || host.startsWith("[fe9")) return true; // link-local fe80::/10
    if (host.startsWith("[fea") || host.startsWith("[feb")) return true;
    if (host.startsWith("[fc") || host.startsWith("[fd")) return true; // unique-local fc00::/7
    return false;
  }
  return false;
}

/**
 * Closes a blind SSRF: a SimpleFIN setup token decodes to an arbitrary
 * URL, and a claimed Access URL is itself just whatever that claim
 * response handed back -- this app POSTs/GETs to both. In Cloudflare's
 * hosted deployment the real risk is already low (no server credentials
 * attached, the response body is never shown back to the caller, and
 * Cloudflare's own network can't reach private addresses anyway), but
 * it's cheap and correct to close regardless, and it matters more for
 * anyone self-hosting (the AGPL path), where `localhost`/LAN addresses
 * really could be reachable. Requires `https` and rejects a private,
 * loopback or link-local target before either outbound call is made --
 * unless `allowInsecureLocalTargets` is set, which `apps/web/src/book.ts`
 * only ever does for `ENVIRONMENT === "local"` (never `dev`/`staging`/
 * `production`): local dev and this repo's own e2e suite routinely stand
 * a real loopback HTTP server in for a SimpleFIN bridge, since there is
 * no injectable `FETCH` port reachable from a real `wrangler dev`
 * process the way there is in the Vitest/workerd suites (see
 * `e2e/bank-link-sync.spec.ts`'s own doc comment).
 */
function assertSafeOutboundUrl(
  rawUrl: string,
  context: string,
  allowInsecureLocalTargets: boolean,
): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SimplefinError(`${context} is not a valid URL.`);
  }
  if (allowInsecureLocalTargets) return url;
  if (url.protocol !== "https:") {
    throw new SimplefinError(`${context} must use https.`);
  }
  if (isPrivateOrLoopbackHost(url.hostname)) {
    throw new SimplefinError(
      `${context} may not target a private, loopback or link-local address.`,
    );
  }
  return url;
}

/**
 * SimpleFIN's one-time Setup Token is a base64 string that decodes to the
 * claim URL. Thrown for anything that isn't base64, doesn't decode to a
 * URL, isn't `https`, or targets a private/loopback/link-local address
 * (see `assertSafeOutboundUrl` -- `allowInsecureLocalTargets` relaxes the
 * latter two, same meaning as there).
 */
export function decodeSetupToken(
  setupToken: string,
  allowInsecureLocalTargets = false,
): string {
  let decoded: string;
  try {
    decoded = atob(setupToken.trim());
  } catch {
    throw new SimplefinError("That setup token could not be read.");
  }
  assertSafeOutboundUrl(
    decoded,
    "That setup token's claim URL",
    allowInsecureLocalTargets,
  );
  return decoded;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Claims a one-time Setup Token: decodes it to a claim URL, `POST`s it once,
 * and returns the permanent Access URL (HTTP Basic Auth baked in) SimpleFIN
 * returns as the plain-text response body.
 */
export async function claimSetupToken(
  fetchImpl: typeof fetch,
  setupToken: string,
  allowInsecureLocalTargets = false,
): Promise<string> {
  const claimUrl = decodeSetupToken(setupToken, allowInsecureLocalTargets);
  let response: Response;
  try {
    response = await fetchImpl(claimUrl, { method: "POST" });
  } catch (error) {
    throw new SimplefinError(
      `Could not reach SimpleFIN to claim the setup token: ${errorDetail(error)}`,
      "unreachable",
    );
  }
  if (!response.ok) {
    throw new SimplefinError(
      `SimpleFIN returned ${response.status} claiming the setup token.`,
      response.status >= 500 || response.status === 429 ? "unreachable" : "refused",
    );
  }
  const accessUrl = (await response.text()).trim();
  if (!/^https?:\/\/[^/\s]+:[^/\s]+@[^/\s]+/.test(accessUrl)) {
    throw new SimplefinError("SimpleFIN did not return a usable Access URL.");
  }
  return accessUrl;
}

/**
 * Strips the Access URL's embedded HTTP Basic-Auth credentials into a
 * manual `Authorization` header. `fetch()` never sends embedded userinfo on
 * its own -- in every runtime this app targets (Node, workerd, browsers) it
 * throws a `TypeError` *before any network call* when handed a URL with a
 * non-empty username, confirmed directly against this Node runtime -- so
 * the credentials must always be extracted before the URL ever reaches
 * `fetchImpl`. This mirrors `saldima-mcp`'s `splitAccessUrl` for the same
 * protocol.
 */
function splitAccessUrl(
  accessUrl: string,
  allowInsecureLocalTargets: boolean,
): {
  url: string;
  authorizationHeader: string | null;
} {
  // Validated here, right before the one place this URL is ever
  // dereferenced (`fetchSimplefinAccounts`'s GET): the Access URL is
  // whatever `claimSetupToken`'s response handed back, not something
  // this app itself constructed, so it gets the same SSRF check as the
  // claim URL (see `assertSafeOutboundUrl`).
  const parsed = assertSafeOutboundUrl(
    accessUrl,
    "The stored SimpleFIN Access URL",
    allowInsecureLocalTargets,
  );
  const { username, password } = parsed;
  parsed.username = "";
  parsed.password = "";
  if (!username && !password) {
    return { url: parsed.toString(), authorizationHeader: null };
  }
  const credentials = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`;
  return {
    url: parsed.toString(),
    authorizationHeader: `Basic ${btoa(credentials)}`,
  };
}

/**
 * `GET <accessUrl>/accounts?version=2[&start-date=...][&end-date=...]`, the
 * only read this feature ever makes.
 *
 * `startDateSeconds` (Unix epoch seconds) is SimpleFIN's own `start-date`
 * query parameter (see the protocol spec at simplefin.org/protocol.html):
 * "transactions will be restricted to those on or after this Unix epoch
 * timestamp" -- but the spec never defines what a real bridge does when
 * it's omitted. In practice this is not safe to leave unset: omitting it
 * was confirmed (both by reading real-world SimpleFIN client
 * implementations and by this package's own `fake-simplefin.ts`, written
 * to match) to make real bridges return no transaction history at all, even
 * for an account with real history, rather than "all of it" -- exactly the
 * "sync said 0 transactions" bug this parameter exists to fix. Every
 * caller that wants transactions back must pass one explicitly.
 *
 * `endDateSeconds` is the protocol's `end-date`: "transactions will be
 * restricted to those before (but not on) this Unix epoch timestamp" --
 * exclusive, per the same spec. Nothing required it until the chunked
 * backfill feature (see `apps/web/src/book.ts`'s `stageBankLinkSync`): a
 * real owner's own live bank bridge reported `Requested date range exceeds
 * limit of 90 days and was capped.` for a single wide `start-date`-only
 * request (no documented cap exists in the protocol itself -- this is a
 * genuine, bridge-specific external constraint). Pairing every request
 * with an explicit `end-date` lets a caller keep each single request's
 * *width* (`end - start`) safely under a cap like that regardless of how
 * far in the past the window sits, instead of relying on the bridge to
 * trim an overly-wide request on its own.
 *
 * Returns both `accounts` and `errlist`: the real protocol's Account Set
 * response always carries an `errlist` field (structured per-connection or
 * per-account diagnostics; the deprecated `errors` is a plain-string
 * fallback -- see `parseSimplefinErrlist`), and a real bridge can report an
 * account's own `transactions` as a plain "subset ... ordered by posted"
 * (the spec's own wording, which never promises completeness) while saying
 * so through `errlist` (`act.missingdata`: "Incomplete transaction listing.
 * Try again later."). A caller that fetches only `.accounts` and discards
 * `.errlist` cannot tell "the bridge has no more history" apart from "the
 * bridge is withholding history it has and said so" -- every caller that
 * shows sync results to the owner must read `.errlist`, not just `.accounts`.
 */
export async function fetchSimplefinAccounts(
  fetchImpl: typeof fetch,
  accessUrl: string,
  startDateSeconds?: number,
  endDateSeconds?: number,
  allowInsecureLocalTargets = false,
): Promise<SimplefinAccountsResult> {
  const { url, authorizationHeader } = splitAccessUrl(
    accessUrl,
    allowInsecureLocalTargets,
  );
  const base = url.endsWith("/") ? url.slice(0, -1) : url;
  const queryParts = ["version=2"];
  if (startDateSeconds !== undefined) {
    queryParts.push(`start-date=${Math.floor(startDateSeconds)}`);
  }
  if (endDateSeconds !== undefined) {
    queryParts.push(`end-date=${Math.floor(endDateSeconds)}`);
  }
  const query = queryParts.join("&");
  let response: Response;
  try {
    response = await fetchImpl(`${base}/accounts?${query}`, {
      headers: authorizationHeader ? { Authorization: authorizationHeader } : {},
    });
  } catch (error) {
    throw new SimplefinError(
      `Could not reach SimpleFIN to list accounts: ${errorDetail(error)}`,
    );
  }
  if (!response.ok) {
    throw new SimplefinError(
      `SimpleFIN returned ${response.status} fetching accounts.`,
    );
  }
  const payload = (await response.json()) as {
    accounts?: unknown;
    errlist?: unknown;
    errors?: unknown;
    connections?: unknown;
  };
  if (!Array.isArray(payload.accounts)) {
    throw new SimplefinError("SimpleFIN returned an unexpected accounts response.");
  }
  for (const account of payload.accounts) {
    if (
      typeof account !== "object" ||
      account === null ||
      typeof (account as { id?: unknown }).id !== "string" ||
      typeof (account as { name?: unknown }).name !== "string"
    ) {
      throw new SimplefinError(
        "SimpleFIN returned an account with an unexpected shape.",
      );
    }
  }
  return {
    accounts: payload.accounts as SimplefinAccount[],
    errlist: parseSimplefinErrlist(payload),
    connections: parseSimplefinConnections(payload),
  };
}

/**
 * Lenient by design, same as `parseSimplefinErrlist`: this is diagnostic
 * data, not something any caller depends on to function, so a malformed or
 * unexpected `connections` entry is skipped rather than failing the whole
 * fetch.
 */
function parseSimplefinConnections(payload: {
  connections?: unknown;
}): SimplefinProtocolConnection[] {
  if (!Array.isArray(payload.connections)) return [];
  const entries: SimplefinProtocolConnection[] = [];
  for (const raw of payload.connections) {
    if (typeof raw !== "object" || raw === null) continue;
    const name = (raw as { name?: unknown }).name;
    if (typeof name !== "string") continue;
    const connId = (raw as { conn_id?: unknown }).conn_id;
    const orgId = (raw as { org_id?: unknown }).org_id;
    const orgUrl = (raw as { org_url?: unknown }).org_url;
    const sfinUrl = (raw as { sfin_url?: unknown }).sfin_url;
    entries.push({
      name,
      ...(typeof connId === "string" ? { connId } : {}),
      ...(typeof orgId === "string" ? { orgId } : {}),
      ...(typeof orgUrl === "string" ? { orgUrl } : {}),
      ...(typeof sfinUrl === "string" ? { sfinUrl } : {}),
    });
  }
  return entries;
}

/**
 * Lenient by design, unlike the account/transaction parsing above: `errlist`
 * is an advisory signal, not data the rest of the sync depends on, so a
 * malformed or unexpected entry is skipped rather than failing the whole
 * fetch -- a bridge sending a slightly-off diagnostic field must never be
 * able to break a sync that would otherwise have worked. Prefers the
 * current `errlist` (structured) and only falls back to the deprecated
 * `errors` (plain strings) when `errlist` itself is absent, per the real
 * protocol's v2.0.0 changelog (simplefin.org/protocol.html).
 */
function parseSimplefinErrlist(payload: {
  errlist?: unknown;
  errors?: unknown;
}): SimplefinErrlistEntry[] {
  const entries: SimplefinErrlistEntry[] = [];
  if (Array.isArray(payload.errlist)) {
    for (const raw of payload.errlist) {
      if (typeof raw !== "object" || raw === null) continue;
      const code = (raw as { code?: unknown }).code;
      const msg = (raw as { msg?: unknown }).msg;
      if (typeof code !== "string" || typeof msg !== "string") continue;
      const accountId = (raw as { account_id?: unknown }).account_id;
      const connId = (raw as { conn_id?: unknown }).conn_id;
      entries.push({
        code,
        msg,
        ...(typeof accountId === "string" ? { accountId } : {}),
        ...(typeof connId === "string" ? { connId } : {}),
      });
    }
    return entries;
  }
  if (Array.isArray(payload.errors)) {
    for (const raw of payload.errors) {
      if (typeof raw === "string" && raw.length > 0) {
        entries.push({ code: "gen.", msg: raw });
      }
    }
  }
  return entries;
}

/**
 * Heuristically reads an `errlist` entry's free-text `msg` for the number
 * of days a bridge says it actually honoured when it capped a request
 * wider than that -- e.g. the exact real wording one owner's live bank
 * bridge returned: `Requested date range exceeds limit of 90 days and was
 * capped.` (see `apps/web/src/book.ts`'s chunked backfill, built in direct
 * response to that real incident).
 *
 * This is deliberately a best-effort reading of free text, not a protocol
 * feature: the spec only promises `msg` is a "string error suitable for
 * displaying to users" (simplefin.org/protocol.html) -- no bridge is
 * obligated to phrase a cap this way, mention a day count at all, or even
 * mean "days" when a number appears. Returns `null` for any message this
 * can't confidently read as a day count, so callers can fall back to
 * narrowing conservatively (e.g. halving the window and retrying) instead
 * of trusting a wrong guess.
 */
export function guessDateRangeCapDays(message: string): number | null {
  const match = /(\d+)\s*days?\b/i.exec(message);
  if (!match?.[1]) return null;
  const days = Number(match[1]);
  return Number.isInteger(days) && days > 0 ? days : null;
}

/**
 * SimpleFIN -> ImportRow mapping (identical across every Saldima platform):
 * `posted` Unix seconds -> `YYYY-MM-DD` (pending transactions, `posted === 0`,
 * are skipped in V1); `amount` is SimpleFIN's own signed decimal string
 * parsed directly, no sign flip, since positive-is-deposit already matches
 * `ImportRow.amount`'s convention; `description` -> `payee`; no memo or
 * category, same as a plain OFX/QIF row; `reference` is the SimpleFIN
 * transaction id (not used by `isLikelyDuplicate`, which stays amount + date
 * based for every import source).
 *
 * `account.transactions` is a third party's JSON response, never trusted at
 * the type level alone: the real protocol marks it optional on an Account
 * object (simplefin.org/protocol.html), so a real bridge can and does omit
 * it entirely instead of sending `[]` -- confirmed to throw an uncaught,
 * unhandled `TypeError` here ("account.transactions is not iterable") and
 * crash the whole sync request with a raw 500 before this fix, which is the
 * real cause of the "clicked Import/Sync and got a page error" bug report.
 * Every field actually read off a transaction is checked before use for the
 * same reason -- a malformed field now surfaces as a caught `SimplefinError`
 * with a real message instead of an uncaught exception.
 */
export function mapSimplefinTransactionsToImportRows(
  account: SimplefinAccount,
): ImportRow[] {
  const transactions = account.transactions ?? [];
  if (!Array.isArray(transactions)) {
    throw new SimplefinError(
      `SimpleFIN returned an unexpected transactions list for "${account.name}".`,
    );
  }
  const rows: ImportRow[] = [];
  for (const transaction of transactions) {
    if (
      typeof transaction !== "object" ||
      transaction === null ||
      typeof (transaction as { id?: unknown }).id !== "string" ||
      typeof (transaction as { amount?: unknown }).amount !== "string" ||
      typeof (transaction as { posted?: unknown }).posted !== "number" ||
      typeof (transaction as { description?: unknown }).description !== "string"
    ) {
      throw new SimplefinError(
        `SimpleFIN returned a transaction with an unexpected shape for "${account.name}".`,
      );
    }
    if (transaction.posted === 0) continue;
    let amount: ReturnType<typeof parseMoneyHalfUp>;
    try {
      amount = parseMoneyHalfUp(transaction.amount, 100n);
    } catch {
      throw new SimplefinError(
        `SimpleFIN returned a transaction with an unparsable amount for "${account.name}".`,
      );
    }
    const days = Math.floor(transaction.posted / 86400);
    rows.push({
      date: addDays("1970-01-01", days),
      amount,
      payee: transaction.description,
      memo: "",
      reference: transaction.id,
      category: "",
      splits: [],
    });
  }
  return rows;
}
