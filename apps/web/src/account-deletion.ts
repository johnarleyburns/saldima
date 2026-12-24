// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Closing an account (`docs/companion/SPEC.md` section 9). Asking locks it at
 * once and starts a seven-day wait, during which an emailed link undoes it.
 * Nothing in this module removes any of the customer's data;
 * `account-purge.ts` does, once the wait is over.
 */

import { escapeHtml, newSessionToken, sha256Hex } from "./auth.ts";
import { type BillingState, subscriptionGrantsAccess } from "./billing.ts";
import {
  type DeletionRow,
  lockAccount,
  noteDeletionEmail,
  noteStripeCancelled,
  readDeletion,
  restartWait,
} from "./data-access/account-deletion.ts";
import type { ProvisionEmail } from "./provision.ts";
import { isoFromEpochMs } from "./time/system-clock.ts";

export const DELETION_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
export const UNDO_PATH = "/app/account/undo";

/** How the daily job finds accounts that are waiting. */
export const deletionKey = (tenantId: string): string => `deletion:${tenantId}`;

/** Written just before the book is emptied, and gone once that is finished. */
export interface WipeNote {
  readonly storageId: string;
  readonly email: string;
  readonly requestedAt: string;
  readonly startedAt: string;
  readonly applePays: boolean;
}

/** What `deletionKey` holds. */
export interface DeletionMarker {
  readonly host: string;
  readonly wipe?: WipeNote;
}

export interface DeletionDeps {
  readonly sql: Parameters<typeof readDeletion>[0];
  readonly email: ProvisionEmail | undefined;
  readonly fetch: typeof fetch;
  readonly stripeKey: string | undefined;
  readonly nowMs: number;
  /** Where the owner opens this book, such as `https://acme.saldima.com`. */
  readonly origin: string;
}

/**
 * What a locked account still answers: the undo page, and notices from the
 * companies that bill it.
 */
export function openWhileLocked(pathname: string): boolean {
  return (
    pathname === "/health" ||
    pathname === UNDO_PATH ||
    pathname === "/internal/billing" ||
    pathname === "/internal/apple/refresh" ||
    pathname === "/internal/deletion/tick" ||
    pathname.startsWith("/internal/purge/")
  );
}

export async function lockForDeletion(
  deps: DeletionDeps,
  owner: { readonly email: string },
): Promise<{ readonly row: DeletionRow; readonly undoToken: string } | null> {
  const undoToken = await newSessionToken();
  const undoHash = await sha256Hex(undoToken);
  // No waiting from here on: two requests cannot both lock it.
  if (readDeletion(deps.sql)) return null;
  lockAccount(deps.sql, {
    email: owner.email,
    requestedAt: isoFromEpochMs(deps.nowMs),
    purgeAfter: isoFromEpochMs(deps.nowMs + DELETION_WAIT_MS),
    undoHash,
  });
  const row = readDeletion(deps.sql);
  return row && { row, undoToken };
}

/**
 * The parts that depend on other companies: the email with the undo link, and
 * ending a card subscription. Each is tried again by the daily job until it
 * works; neither can hold up the lock.
 */
export async function finishRequest(
  deps: DeletionDeps,
  stripe: BillingState | null,
  applePays: boolean,
  undoToken?: string,
): Promise<void> {
  let row = readDeletion(deps.sql);
  if (!row) return;
  if (!row.emailSent) {
    try {
      if (!deps.email) throw new Error("no email sender is configured");
      let token = undoToken;
      if (!token) {
        // Only the hash was kept, so a second try needs a new link. The seven
        // days start again too: until now there was no way to undo.
        token = await newSessionToken();
        const purgeAfter = isoFromEpochMs(deps.nowMs + DELETION_WAIT_MS);
        restartWait(deps.sql, await sha256Hex(token), purgeAfter);
        row = { ...row, purgeAfter };
      }
      await deps.email.send({
        to: row.email,
        ...deletionEmail(row, `${deps.origin}${UNDO_PATH}?token=${token}`, applePays),
      });
      noteDeletionEmail(deps.sql);
    } catch (error) {
      console.error("deletion_email_failed", error);
    }
  }
  // Asked once more when the wait is over, in case a payment that was already
  // under way started a subscription after the first time.
  if (!row.stripeCancelled || row.purgeAfter <= isoFromEpochMs(deps.nowMs)) {
    try {
      await cancelStripe(deps, stripe);
      noteStripeCancelled(deps.sql, true);
    } catch (error) {
      noteStripeCancelled(deps.sql, false);
      console.error("deletion_stripe_cancel_failed", error);
    }
  }
}

async function cancelStripe(
  deps: DeletionDeps,
  stripe: BillingState | null,
): Promise<void> {
  if (!stripe?.subscriptionId || !subscriptionGrantsAccess(stripe.status)) return;
  if (!deps.stripeKey) throw new Error("Stripe is not configured");
  const response = await deps.fetch(
    `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(stripe.subscriptionId)}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${deps.stripeKey}` } },
  );
  // 404: Stripe has no such subscription, so there is nothing left to end.
  if (!response.ok && response.status !== 404) {
    throw new Error(`Stripe returned ${response.status}`);
  }
}

export function deletionEmail(
  row: Pick<DeletionRow, "purgeAfter">,
  undoUrl: string,
  applePays: boolean,
): { subject: string; text: string } {
  const day = row.purgeAfter.slice(0, 10);
  return {
    subject: `Your Saldima account will be deleted on ${day}`,
    text: [
      `You asked us to delete your Saldima account. It is locked now, everything is signed out, and it will be deleted on ${day}.`,
      "",
      "Changed your mind, or this wasn't you? Undo it before then:",
      undoUrl,
      "",
      ...(applePays
        ? [
            "Apple bills you for Saldima, and only you can stop that. Cancel here: https://apps.apple.com/account/subscriptions",
            "",
          ]
        : []),
      "Card subscriptions are cancelled for you.",
    ].join("\n"),
  };
}

// MARK: - Pages

export function deleteAccountCard(needsPassword: boolean, applePays: boolean): string {
  const apple = applePays
    ? `<p class="error">Apple bills you for Saldima, and we can't cancel that for you. <a href="https://apps.apple.com/account/subscriptions" target="_blank" rel="noopener">Cancel with Apple</a> first.</p>`
    : "";
  return `<section class="card form-card" id="delete-account"><h2>Delete account</h2>
<p>This locks your account now and deletes every company, receipt and setting after seven days. Until then, a link we email you undoes it. A card subscription is cancelled straight away.</p>
<p><a href="/app/export/xml">Download your .gnucash file</a> of each company first.</p>${apple}
<form method="post" action="/app/settings/delete-account">
<label for="delete-confirm">Type DELETE to confirm</label>
<input id="delete-confirm" name="confirm" autocomplete="off" required pattern="DELETE">
${
  needsPassword
    ? `<label for="delete-password">Current password</label>
<input id="delete-password" name="password" type="password" autocomplete="current-password" required>`
    : ""
}
<button type="submit" class="danger">Delete account</button>
</form></section>`;
}

export function lockedPageBody(row: Pick<DeletionRow, "purgeAfter">): string {
  return `<h1>This account is being deleted</h1>
<p>It is locked, and will be deleted on ${escapeHtml(row.purgeAfter.slice(0, 10))}.</p>
<p>To keep it, use the undo link in the email we sent to the owner.</p>`;
}

export function undoPageBody(token: string): string {
  return `<h1>Keep your account?</h1>
<p>This stops the deletion. Everything is still here, just as you left it.</p>
<form method="post" action="${UNDO_PATH}">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<button type="submit">Keep my account</button>
</form>`;
}
