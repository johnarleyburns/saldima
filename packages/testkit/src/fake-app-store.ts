// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Stands in for Apple's App Store Server API. It checks our signed pass the way
 * Apple does, keeps production and sandbox apart, and can be made to fail.
 */

export interface FakeSubscription {
  readonly originalTransactionId: string;
  /** Renewals: other ids that lead to the same subscription. */
  readonly transactionIds?: readonly string[];
  readonly environment?: "Production" | "Sandbox";
  readonly bundleId?: string;
  readonly productId?: string;
  /** Apple's number: 1 active, 2 expired, 3 retry, 4 grace, 5 revoked. */
  readonly status: number;
  readonly expiresDate: number;
  readonly gracePeriodExpiresDate?: number;
  readonly autoRenewStatus?: 0 | 1;
  readonly appAccountToken?: string;
}

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const encode = (value: object) =>
  base64Url(new TextEncoder().encode(JSON.stringify(value)));
const decode = (part: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), (character) =>
    character.charCodeAt(0),
  );

/** A JWS whose signature is worthless, as a forger's would be. */
export const unsignedJws = (payload: object): string =>
  `${encode({ alg: "ES256" })}.${encode(payload)}.AAAA`;

export async function fakeAppStore(now: () => number) {
  const keys = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer,
  );
  const body = btoa(String.fromCharCode(...pkcs8)).replace(/.{64}/g, "$&\n");
  const env = {
    APPLE_IAP_KEY: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`,
    APPLE_IAP_KEY_ID: "FAKEKEY123",
    APPLE_IAP_ISSUER_ID: "57246542-96fe-1a63-e053-0824d011072a",
  };
  const subscriptions = new Map<string, FakeSubscription>();
  const calls: string[] = [];
  /** Set to answer every request this way instead. */
  const fault: { reply: (() => Promise<Response>) | null } = { reply: null };

  async function passIsGood(header: string | null): Promise<boolean> {
    const [head, claims, signature] = (header ?? "").replace("Bearer ", "").split(".");
    if (!head || !claims || !signature) return false;
    const { kid, alg } = JSON.parse(new TextDecoder().decode(decode(head)));
    const { iss, aud, bid, iat, exp } = JSON.parse(
      new TextDecoder().decode(decode(claims)),
    );
    const seconds = now() / 1000;
    return (
      alg === "ES256" &&
      kid === env.APPLE_IAP_KEY_ID &&
      iss === env.APPLE_IAP_ISSUER_ID &&
      aud === "appstoreconnect-v1" &&
      bid === "guru.parso.saldima" &&
      iat <= seconds &&
      exp > seconds &&
      exp - iat <= 3600 &&
      (await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        keys.publicKey,
        decode(signature),
        new TextEncoder().encode(`${head}.${claims}`),
      ))
    );
  }

  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    calls.push(`${url.hostname}${url.pathname}`);
    if (fault.reply) return fault.reply();
    if (!(await passIsGood(request.headers.get("authorization")))) {
      return new Response("Unauthenticated", { status: 401 });
    }
    const environment =
      url.hostname === "api.storekit-sandbox.apple.com" ? "Sandbox" : "Production";
    const id = url.pathname.split("/").at(-1) ?? "";
    const found = [...subscriptions.values()].find(
      (one) =>
        (one.environment ?? "Production") === environment &&
        (one.originalTransactionId === id || one.transactionIds?.includes(id)),
    );
    if (!found) {
      return Response.json(
        { errorCode: 4040010, errorMessage: "Transaction id not found." },
        { status: 404 },
      );
    }
    const bundleId = found.bundleId ?? "guru.parso.saldima";
    return Response.json({
      environment,
      bundleId,
      data: [
        {
          subscriptionGroupIdentifier: "1",
          lastTransactions: [
            {
              originalTransactionId: found.originalTransactionId,
              status: found.status,
              signedTransactionInfo: unsignedJws({
                originalTransactionId: found.originalTransactionId,
                transactionId: found.transactionIds?.at(-1),
                bundleId,
                productId: found.productId ?? "guru.parso.saldima.yearly",
                expiresDate: found.expiresDate,
                appAccountToken: found.appAccountToken,
              }),
              signedRenewalInfo: unsignedJws({
                autoRenewStatus: found.autoRenewStatus ?? 1,
                gracePeriodExpiresDate: found.gracePeriodExpiresDate,
              }),
            },
          ],
        },
      ],
    });
  };

  return {
    env,
    calls,
    fault,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      answer(new Request(input, init))) as typeof fetch,
    set: (subscription: FakeSubscription) =>
      void subscriptions.set(subscription.originalTransactionId, subscription),
  };
}
