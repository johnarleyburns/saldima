// SPDX-License-Identifier: AGPL-3.0-only

import {
  type AppleBillingState,
  type AppleStatus,
  appleGrantsAccess,
} from "./apple-billing.ts";
import { escapeHtml } from "./auth.ts";

/** Apple's own page for changing or cancelling a subscription. */
const MANAGE_URL = "https://apps.apple.com/account/subscriptions";

/** The Settings card for someone Apple bills. Never links to Stripe. */
export function appleBillingCard(
  apple: AppleBillingState,
  status: AppleStatus,
  stripePaysToo: boolean,
): string {
  const day = apple.expiresAt ? escapeHtml(apple.expiresAt.slice(0, 10)) : "";
  const plan = apple.productId?.endsWith(".yearly") ? "yearly" : "monthly";
  const summary: Record<AppleStatus, string> = {
    pending: "",
    active: apple.willRenew
      ? `Your ${plan} subscription is active and renews on ${day}.`
      : `Your ${plan} subscription is active until ${day} and won't renew.`,
    grace: `Apple couldn't take your last payment. Saldima keeps working until ${day}; update your payment method with Apple before then.`,
    retry:
      "Apple couldn't take your last payment, so the hosted app is paused. Update your payment method with Apple to carry on.",
    expired: `Your subscription ended${day ? ` on ${day}` : ""}. Subscribe again in the iPhone app, or pay by card here.`,
    revoked:
      "Apple cancelled or refunded this subscription. Subscribe again in the iPhone app, or pay by card here.",
  };
  const tone = appleGrantsAccess(status) && status !== "grace" ? "" : ' class="error"';
  const twice = stripePaysToo
    ? `<p class="error">You are also paying by card, so you are paying twice. Cancel one of them.</p>`
    : "";
  const test =
    apple.environment === "Sandbox"
      ? `<p class="muted">This is a test purchase.</p>`
      : "";
  return `<section class="card form-card"><h2>Billed by Apple</h2>
<p${tone}>${summary[status]}</p>${twice}${test}
<p><a class="button secondary" href="${MANAGE_URL}" target="_blank" rel="noopener">Manage with Apple</a></p>
<p class="muted">Apple handles your payments, receipts and refunds. Your book stays exportable with or without a subscription.</p></section>`;
}
