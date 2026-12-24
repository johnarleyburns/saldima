// SPDX-License-Identifier: AGPL-3.0-only

/** Passkey rules and pages that need no storage. See `webauthn.ts` for the checks. */

import { escapeHtml } from "./auth.ts";
import type { PasskeyRow } from "./data-access/passkeys.ts";

export const MAX_PASSKEYS = 10;
/** Stored as the hash of someone who never set a password. */
export const NO_PASSWORD = "none";

/**
 * The site a passkey belongs to. With `PASSKEY_RP_ID` set to `saldima.com`, one
 * passkey works on every book and on the connector's sign-in page. Browsers
 * refuse a shared id under `localhost`, so there it is the page's own host.
 */
export function passkeyRpId(host: string, shared: string | undefined): string {
  const name = host.toLowerCase();
  const id = shared?.trim().toLowerCase();
  return id && (name === id || name.endsWith(`.${id}`)) ? id : name;
}

export function passkeyName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim().slice(0, 60) : "";
  return name || "Passkey";
}

/** Whether removing one passkey would leave this person no way to sign in. */
export function isLastWayIn(
  passkeyCount: number,
  passwordHash: string,
  hasTotp: boolean,
): boolean {
  return passkeyCount <= 1 && (passwordHash === NO_PASSWORD || !hasTotp);
}

export function passkeysPageBody(input: {
  readonly passkeys: readonly PasskeyRow[];
  readonly needsPassword: boolean;
  readonly notice: string;
  readonly error: string;
}): string {
  const rows = input.passkeys
    .map((passkey) => {
      const path = `/app/settings/passkeys/${encodeURIComponent(passkey.credentialId)}`;
      const name = escapeHtml(passkey.name);
      const used = passkey.lastUsedAt?.slice(0, 10) ?? "Never";
      return `<section class="card form-card" style="margin-bottom:1rem">
<h2>${name}</h2>
<p class="muted">Added ${escapeHtml(passkey.createdAt.slice(0, 10))}. Last used: ${escapeHtml(used)}.</p>
<form method="post" action="${path}/rename">
<label for="name-${escapeHtml(passkey.credentialId)}">Name</label>
<input id="name-${escapeHtml(passkey.credentialId)}" name="name" maxlength="60" required value="${name}">
<button type="submit" class="secondary">Rename</button>
</form>
<form method="post" action="${path}/remove"><button type="submit" class="danger" aria-label="Remove ${name}">Remove</button></form>
</section>`;
    })
    .join("");
  const password = input.needsPassword
    ? `<label for="passkey-password">Current password</label>
<input id="passkey-password" name="password" type="password" autocomplete="current-password" required>`
    : "";
  const add =
    input.passkeys.length >= MAX_PASSKEYS
      ? `<p class="muted">You have ${MAX_PASSKEYS} passkeys, the most an account can hold. Remove one to add another.</p>`
      : `<form id="passkey-add" class="card form-card">
<h2>Add a passkey</h2>
<label for="passkey-name">Name</label>
<input id="passkey-name" name="name" maxlength="60" placeholder="My iPhone">
${password}
<button type="submit">Add a passkey</button>
<p id="passkey-status" role="status"></p>
</form>
<script type="module" src="/passkey.js"></script>`;
  return `<h1>Passkeys</h1>
<p class="muted">Sign in with your face, fingerprint or device passcode instead of a password and a code. Your password and authenticator app keep working.</p>
${input.error ? `<p class="error" role="alert">${escapeHtml(input.error)}</p>` : ""}
${input.notice ? `<p class="notice" role="status">${escapeHtml(input.notice)}</p>` : ""}
${rows || "<p>You have no passkeys yet.</p>"}
${add}
<p><a href="/app/settings">Back to settings</a></p>`;
}
