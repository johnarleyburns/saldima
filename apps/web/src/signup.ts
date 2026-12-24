// SPDX-License-Identifier: AGPL-3.0-only

export type SignupPlan = "monthly" | "yearly";

export interface SignupInput {
  readonly name: string;
  readonly email: string;
  readonly plan: SignupPlan;
}

export interface CheckoutSession {
  readonly id: string;
  readonly url: string;
}

export const RESERVED_NAMES = new Set([
  "admin",
  "api",
  "app",
  "apple",
  "auth",
  "billing",
  "blog",
  "demo",
  "dev",
  "docs",
  "ios",
  "mail",
  "mcp",
  "reviewer-demo",
  "stage",
  "static",
  "status",
  "support",
  "www",
]);

const NAME = /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeName(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateName(raw: string): string | null {
  const name = normalizeName(raw);
  if (name.length < 3 || name.length > 30) {
    return "Use 3 to 30 characters.";
  }
  if (!NAME.test(name)) {
    return "Use lowercase letters, numbers and hyphens; start and end with a letter or number.";
  }
  if (RESERVED_NAMES.has(name)) {
    return "That name is reserved.";
  }
  return null;
}

export function tenantHost(name: string, domain: string, suffix = ""): string {
  return `${normalizeName(name)}${suffix}.${domain}`;
}

/**
 * An address nobody has to think of, such as `cedar-street-7k2m`. The random
 * ending keeps it clear of reserved names and other people's books.
 */
export function signupAddress(bookName: string): string {
  const words = bookName
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f']/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .reduce((name, word) => {
      const longer = name ? `${name}-${word}` : word.slice(0, 20);
      return longer.length <= 20 ? longer : name;
    }, "");
  // No letters or digits that look alike.
  const letters = "abcdefghjkmnpqrstuvwxyz23456789";
  const ending = Array.from(
    crypto.getRandomValues(new Uint8Array(4)),
    (byte) => letters[byte % letters.length],
  ).join("");
  return `${words || "book"}-${ending}`;
}

// Sign-in's "Book address" field, unlike signup's "name" field, must accept
// whatever shape a returning owner already knows their real, complete
// address in: a bare subdomain label ("acme-dev"), a full hostname
// ("acme-dev.saldima.com"), or a full URL pasted in
// ("https://acme-dev.saldima.com/app"). In every case the literal
// subdomain label -- the part before the first dot -- is what was actually
// assigned at signup (tenantHost() applies any environment suffix exactly
// once, there) and is the only thing to look up; this never re-derives or
// re-applies a suffix. Parsing goes through the platform's own URL
// hostname parser (prefixing a scheme when one wasn't given) so a port,
// path, query string or userinfo pasted alongside the host is stripped the
// same way a browser would, rather than by ad hoc string surgery.
export function extractBookAddress(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return trimmed;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  let hostname: string;
  try {
    hostname = new URL(withScheme).hostname;
  } catch {
    hostname = trimmed;
  }
  const firstDot = hostname.indexOf(".");
  return firstDot === -1 ? hostname : hostname.slice(0, firstDot);
}

export function validateEmail(email: string): boolean {
  return EMAIL.test(email.trim());
}

export function checkoutParams(
  input: SignupInput,
  origin: string,
  prices: { monthly: string; yearly: string },
): URLSearchParams {
  const price = input.plan === "yearly" ? prices.yearly : prices.monthly;
  return new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: `${origin}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/billing/cancel`,
    customer_email: input.email,
    "metadata[tenantName]": normalizeName(input.name),
    "metadata[plan]": input.plan,
    "metadata[email]": input.email,
  });
}

/**
 * The raw `POST /v1/checkout/sessions` call itself, shared by every caller
 * that builds its own `URLSearchParams` -- this signup flow's
 * `createStripeCheckout` below and `billing.ts`'s `createResubscribeCheckout`
 * (an existing book restarting a lapsed subscription). Same raw-REST
 * convention as `createBillingPortalSession`: no Stripe SDK in this repo.
 */
export async function createCheckoutSessionFromParams(
  fetchImpl: typeof fetch,
  secretKey: string,
  params: URLSearchParams,
): Promise<CheckoutSession> {
  const response = await fetchImpl("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: params,
  });
  const payload = (await response.json()) as {
    id?: string;
    url?: string;
    error?: { message?: string };
  };
  if (!response.ok || !payload.id || !payload.url) {
    throw new Error(payload.error?.message ?? `Stripe returned ${response.status}`);
  }
  return { id: payload.id, url: payload.url };
}

export async function createStripeCheckout(
  fetchImpl: typeof fetch,
  secretKey: string,
  input: SignupInput,
  origin: string,
  prices: { monthly: string; yearly: string },
): Promise<CheckoutSession> {
  return createCheckoutSessionFromParams(
    fetchImpl,
    secretKey,
    checkoutParams(input, origin, prices),
  );
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Stripe-Signature: t=<unix>,v1=<hex>[,v1=<hex>]. */
export async function verifyStripeSignature(
  payload: string,
  header: string,
  secret: string,
  nowMs: number,
  toleranceSeconds = 300,
): Promise<boolean> {
  const parts = header.split(",").map((part) => part.trim());
  const timestamp = parts.find((part) => part.startsWith("t="))?.slice(2);
  const signatures = parts
    .filter((part) => part.startsWith("v1="))
    .map((part) => part.slice(3));
  if (!timestamp || signatures.length === 0) return false;
  const timestampNumber = Number(timestamp);
  if (!Number.isInteger(timestampNumber)) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - timestampNumber) > toleranceSeconds) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${timestamp}.${payload}`),
    ),
  );
  const expected = bytesToHex(signed);
  return signatures.some((signature) => {
    if (signature.length !== expected.length) return false;
    let difference = 0;
    for (let i = 0; i < expected.length; i += 1) {
      difference |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
    }
    return difference === 0;
  });
}
