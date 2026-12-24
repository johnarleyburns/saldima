// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Asks Apple what a subscription's state is. This is the only thing the server
 * believes about an App Store purchase: a phone and a notification each supply
 * nothing but an id to ask about. See `docs/companion/SPEC.md` section 8.2.
 */

import { type AppleStatus, appleGrantsAccess, appleStatus } from "./apple-billing.ts";
import { bytesToBase64Url } from "./auth.ts";
import { isoFromEpochMs } from "./time/system-clock.ts";

export const APPLE_BUNDLE_ID = "guru.parso.saldima";
export const APPLE_PRODUCT_IDS = [
  "guru.parso.saldima.monthly",
  "guru.parso.saldima.yearly",
] as const;

const PRODUCTION = "https://api.storekit.apple.com";
const SANDBOX = "https://api.storekit-sandbox.apple.com";
const TRANSACTION_NOT_FOUND = 4040010;
const TIMEOUT_MS = 8_000;
const TOKEN_SECONDS = 5 * 60;

export interface AppStoreEnv {
  /** The `.p8` file's text, with or without its header lines. A secret. */
  APPLE_IAP_KEY?: string;
  APPLE_IAP_KEY_ID?: string;
  APPLE_IAP_ISSUER_ID?: string;
  ENVIRONMENT?: string;
  /** Local browser tests stand in for Apple here. Ignored elsewhere. */
  APP_STORE_TEST_URL?: string;
}

export class AppStoreError extends Error {
  constructor(
    readonly code: "purchase_not_found" | "apple_unreachable",
    /** For the log. */
    reason: string,
  ) {
    super(reason);
    this.name = "AppStoreError";
  }
}

export interface AppleSubscription {
  readonly originalTransactionId: string;
  readonly productId: string;
  readonly status: AppleStatus;
  /** When the paid period, or the grace period after it, ends. */
  readonly expiresAt: string | null;
  readonly willRenew: boolean;
  readonly environment: "Production" | "Sandbox";
  /** The account the app named when it was bought, in lower case. */
  readonly appAccountToken: string | null;
}

export function appStoreConfigured(env: AppStoreEnv): boolean {
  return Boolean(env.APPLE_IAP_KEY && env.APPLE_IAP_KEY_ID && env.APPLE_IAP_ISSUER_ID);
}

const encodeJson = (value: object): string =>
  bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));

/** The signed pass every request carries. */
export async function appStoreToken(env: AppStoreEnv, nowMs: number): Promise<string> {
  const der = Uint8Array.from(
    atob(
      (env.APPLE_IAP_KEY ?? "")
        .replace(/-----[A-Z ]+-----/g, "")
        .replace(/\\n|\s/g, ""),
    ),
    (character) => character.charCodeAt(0),
  );
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const issued = Math.floor(nowMs / 1000);
  const signed = [
    encodeJson({ alg: "ES256", kid: env.APPLE_IAP_KEY_ID, typ: "JWT" }),
    encodeJson({
      iss: env.APPLE_IAP_ISSUER_ID,
      iat: issued,
      exp: issued + TOKEN_SECONDS,
      aud: "appstoreconnect-v1",
      bid: APPLE_BUNDLE_ID,
    }),
  ].join(".");
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signed),
  );
  return `${signed}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

/** Reads a JWS payload without checking who signed it. Null if it is not one. */
export function jwsPayload(jws: unknown): Record<string, unknown> | null {
  if (typeof jws !== "string") return null;
  const middle = jws.split(".")[1];
  if (!middle) return null;
  try {
    const text = atob(middle.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(text, (character) => character.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const instant = (value: unknown): string | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? isoFromEpochMs(value)
    : null;

/** Our own subscriptions in Apple's answer. */
function readSubscriptions(
  answer: Record<string, unknown>,
  environment: AppleSubscription["environment"],
): AppleSubscription[] {
  if (answer.bundleId !== APPLE_BUNDLE_ID) return [];
  const groups = Array.isArray(answer.data) ? answer.data : [];
  const found: AppleSubscription[] = [];
  for (const group of groups as Array<{ lastTransactions?: unknown }>) {
    const last = Array.isArray(group?.lastTransactions) ? group.lastTransactions : [];
    for (const item of last as Array<Record<string, unknown>>) {
      // This came from Apple over TLS, so the signatures need no second check.
      const transaction = jwsPayload(item.signedTransactionInfo);
      const renewal = jwsPayload(item.signedRenewalInfo);
      const status = appleStatus(item.status);
      const productId = String(transaction?.productId ?? "");
      if (
        !transaction ||
        !status ||
        transaction.bundleId !== APPLE_BUNDLE_ID ||
        !(APPLE_PRODUCT_IDS as readonly string[]).includes(productId)
      ) {
        continue;
      }
      const token = transaction.appAccountToken;
      found.push({
        originalTransactionId: String(
          transaction.originalTransactionId ?? item.originalTransactionId,
        ),
        productId,
        status,
        expiresAt:
          (status === "grace" ? instant(renewal?.gracePeriodExpiresDate) : null) ??
          instant(transaction.expiresDate),
        willRenew: renewal?.autoRenewStatus === 1,
        environment,
        appAccountToken: typeof token === "string" ? token.toLowerCase() : null,
      });
    }
  }
  return found;
}

/**
 * The subscription a transaction id belongs to. Production is asked first, then
 * the sandbox, which App Review and TestFlight use.
 */
export async function fetchAppleSubscription(
  env: AppStoreEnv,
  transactionId: string,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<AppleSubscription> {
  if (!appStoreConfigured(env)) {
    throw new AppStoreError("apple_unreachable", "App Store keys are not set");
  }
  if (!/^\d{1,32}$/.test(transactionId)) {
    throw new AppStoreError("purchase_not_found", "not a transaction id");
  }
  const token = await appStoreToken(env, nowMs);
  const test = env.ENVIRONMENT === "local" ? env.APP_STORE_TEST_URL : undefined;
  const places = test
    ? ([[test, "Sandbox"]] as const)
    : ([
        [PRODUCTION, "Production"],
        [SANDBOX, "Sandbox"],
      ] as const);
  for (const [base, environment] of places) {
    let status: number;
    let answer: Record<string, unknown>;
    try {
      const response = await fetchImpl(
        `${base}/inApps/v1/subscriptions/${transactionId}`,
        {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      status = response.status;
      answer = ((await response.json().catch(() => null)) ?? {}) as typeof answer;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AppStoreError("apple_unreachable", `${environment}: ${reason}`);
    }
    if (status === 404 && answer.errorCode === TRANSACTION_NOT_FOUND) continue;
    if (status !== 200) {
      const detail = `${environment}: ${status} ${String(answer.errorCode ?? "")}`;
      throw new AppStoreError("apple_unreachable", detail);
    }
    // An id may name a renewal, so a match on the original id is only preferred.
    // Then whichever is open, then whichever lasts longest.
    const rank = (one: AppleSubscription) =>
      [
        one.originalTransactionId === transactionId ? 1 : 0,
        appleGrantsAccess(one.status) ? 1 : 0,
        one.expiresAt ?? "",
      ].join(" ");
    const [best] = readSubscriptions(answer, environment).sort((a, b) =>
      rank(b).localeCompare(rank(a)),
    );
    if (best) return best;
    throw new AppStoreError("purchase_not_found", `${environment}: not our product`);
  }
  throw new AppStoreError("purchase_not_found", "unknown to Apple");
}
