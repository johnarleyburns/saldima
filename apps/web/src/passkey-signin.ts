// SPDX-License-Identifier: AGPL-3.0-only

/**
 * What the three sign-in pages (the connector, the website and a book's own
 * page) share when someone uses a passkey. The page finds the book from the
 * passkey's handle; only that book can check the answer.
 */

import { escapeHtml, isValidMasterKey } from "./auth.ts";
import { passkeyRpId } from "./passkeys.ts";
import { mintChallenge } from "./webauthn.ts";

export const PASSKEY_SIGNIN_PURPOSE = "signin";

/** One message for every failure, so it never says which passkeys exist. */
export const PASSKEY_SIGNIN_ERROR =
  "That passkey didn't work. Try again, or use your password.";

export interface PasskeyAnswer {
  readonly challenge: string;
  readonly userHandle: string;
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
}

const FIELDS = [
  "challenge",
  "userHandle",
  "credentialId",
  "clientDataJSON",
  "authenticatorData",
  "signature",
] as const;

/** Reads a posted answer, or null if any part is missing or not base64url. */
export function readPasskeyAnswer(body: Record<string, unknown>): PasskeyAnswer | null {
  const answer: Partial<Record<(typeof FIELDS)[number], string>> = {};
  for (const field of FIELDS) {
    const value = body[field];
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,8192}$/.test(value))
      return null;
    answer[field] = value;
  }
  return answer as PasskeyAnswer;
}

/** The book a passkey's handle leads to. */
export async function passkeyBook(
  kv: { get(key: string): Promise<string | null> },
  answer: PasskeyAnswer,
): Promise<{ readonly tenantId: string; readonly host: string } | null> {
  // KV refuses keys over 512 bytes, and a real handle is 43 letters.
  if (answer.userHandle.length > 100) return null;
  const raw = await kv.get(`passkey:${answer.userHandle}`);
  if (!raw) return null;
  try {
    const { tenantId, host } = JSON.parse(raw) as Record<string, unknown>;
    if (typeof tenantId !== "string" || typeof host !== "string") return null;
    return tenantId && host ? { tenantId, host } : null;
  } catch {
    return null;
  }
}

/** Asked for when the button is pressed, so a page left open still works. */
export async function passkeyChallenge(
  env: { readonly MASTER_KEY?: string; readonly PASSKEY_RP_ID?: string },
  url: URL,
  nowMs: number,
): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  if (!isValidMasterKey(env.MASTER_KEY)) {
    return Response.json(
      { error: "Passkeys are not set up on this server." },
      { status: 503, headers },
    );
  }
  return Response.json(
    {
      challenge: await mintChallenge(env.MASTER_KEY, PASSKEY_SIGNIN_PURPOSE, nowMs),
      rpId: passkeyRpId(url.hostname, env.PASSKEY_RP_ID),
    },
    { headers },
  );
}

/** The passkey button. Hidden until `/passkey.js` finds the browser can use it. */
export function passkeySignInForm(
  action: string,
  challengePath: string,
  continueTarget = "",
): string {
  return `<form id="passkey-signin" method="post" action="${escapeHtml(action)}" data-challenge="${escapeHtml(challengePath)}" hidden>
${continueTarget ? `<input type="hidden" name="continue" value="${escapeHtml(continueTarget)}">` : ""}
<button type="submit">Continue with a passkey</button>
<p id="passkey-signin-status" role="status"></p>
<p class="muted">Or use your password.</p>
</form>
<script type="module" src="/passkey.js"></script>`;
}
