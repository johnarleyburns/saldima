// SPDX-License-Identifier: AGPL-3.0-only

import { addDays, parseMoneyHalfUp } from "@saldima/gnucash";

import type { ImportRow } from "./types.ts";

export class SimplefinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SimplefinError";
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
 * SimpleFIN's one-time Setup Token is a base64 string that decodes to the
 * claim URL. Thrown for anything that isn't base64 or doesn't decode to an
 * `http(s)://` URL.
 */
export function decodeSetupToken(setupToken: string): string {
  let decoded: string;
  try {
    decoded = atob(setupToken.trim());
  } catch {
    throw new SimplefinError("That setup token could not be read.");
  }
  if (!/^https?:\/\//.test(decoded)) {
    throw new SimplefinError("That setup token did not decode to a claim URL.");
  }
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
): Promise<string> {
  const claimUrl = decodeSetupToken(setupToken);
  let response: Response;
  try {
    response = await fetchImpl(claimUrl, { method: "POST" });
  } catch (error) {
    throw new SimplefinError(
      `Could not reach SimpleFIN to claim the setup token: ${errorDetail(error)}`,
    );
  }
  if (!response.ok) {
    throw new SimplefinError(
      `SimpleFIN returned ${response.status} claiming the setup token.`,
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
function splitAccessUrl(accessUrl: string): {
  url: string;
  authorizationHeader: string | null;
} {
  let parsed: URL;
  try {
    parsed = new URL(accessUrl);
  } catch {
    throw new SimplefinError("The stored SimpleFIN Access URL is not a valid URL.");
  }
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

/** `GET <accessUrl>/accounts?version=2`, the only read this feature ever makes. */
export async function fetchSimplefinAccounts(
  fetchImpl: typeof fetch,
  accessUrl: string,
): Promise<readonly SimplefinAccount[]> {
  const { url, authorizationHeader } = splitAccessUrl(accessUrl);
  const base = url.endsWith("/") ? url.slice(0, -1) : url;
  let response: Response;
  try {
    response = await fetchImpl(`${base}/accounts?version=2`, {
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
  const payload = (await response.json()) as { accounts?: unknown };
  if (!Array.isArray(payload.accounts)) {
    throw new SimplefinError("SimpleFIN returned an unexpected accounts response.");
  }
  return payload.accounts as SimplefinAccount[];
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
 */
export function mapSimplefinTransactionsToImportRows(
  account: SimplefinAccount,
): ImportRow[] {
  const rows: ImportRow[] = [];
  for (const transaction of account.transactions) {
    if (transaction.posted === 0) continue;
    const days = Math.floor(transaction.posted / 86400);
    rows.push({
      date: addDays("1970-01-01", days),
      amount: parseMoneyHalfUp(transaction.amount, 100n),
      payee: transaction.description,
      memo: "",
      reference: transaction.id,
      category: "",
      splits: [],
    });
  }
  return rows;
}
