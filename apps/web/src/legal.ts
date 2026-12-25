// SPDX-License-Identifier: AGPL-3.0-only

import { designCss } from "./design.ts";

/**
 * The hosted service's Terms of Service (`/terms`) and Privacy Policy
 * (`/privacy`). Every factual statement here was checked against this
 * repository's own code and docs when written; the file/function each one
 * rests on is noted beside it, so a change to that behaviour can update
 * the page in the same PR.
 *
 * The operator supplied the real entity details (John Arley Burns, a sole
 * proprietor, 5606 Hazen St, Houston, TX 77081, USA), contact email, refund
 * policy, data-retention period, minimum age, governing law/venue and Zoho
 * Mail as the production SMTP provider, and asked for the draft banner and
 * visible placeholders to be filled in with reasonable standard wording.
 * The warranty disclaimer, limitation of liability and
 * consumer-privacy-rights sections are drafted in line with those facts and
 * current Cloudflare Workers Logs retention (up to seven days), not the
 * product of an actual attorney review.
 */

const LEGAL_CSS = `
.legal { max-width: 46rem; }
.legal h1 { margin-bottom: .25rem; }
.legal h2 { margin-top: 2.25rem; }
.legal li { margin: .35rem 0; }
.legal table { width: 100%; border-collapse: collapse; font-size: .95rem; }
.legal th, .legal td { text-align: left; vertical-align: top; padding: .5rem .6rem; border-bottom: 1px solid var(--border); }
`;

const OPERATOR =
  "John Arley Burns, a sole proprietor, 5606 Hazen St, Houston, TX 77081, USA";
const CONTACT = '<a href="mailto:contact@parso.guru">contact@parso.guru</a>';
const EFFECTIVE = "December 24, 2026";

function legalPage(title: string, description: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — Saldima</title>
<meta name="description" content="${description}">
<style>${designCss}${LEGAL_CSS}</style></head>
<body>
<header class="appbar"><a class="brand" href="/">Saldima</a><nav><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a href="/signin">Sign in</a></nav></header>
<main class="legal">
${body}
</main>
${legalFooter()}
</body></html>`;
}

/** The public footer links: AGPL source offer plus Terms and Privacy. */
const DELETE_TERMS =
  " If you delete your account yourself (Settings &rarr; Delete account), your data is removed as the Privacy Policy describes, and we can't bring it back.";

const SELF_DELETE = `In Settings &rarr; Delete account, or in the iPhone app. Your account is locked at once and a card subscription is cancelled; Apple subscriptions can only be cancelled by you, with Apple. For seven days, a link we email you undoes it. After that your companies, receipts, settings, change history and daily backups are deleted, and then the monthly archive copies, all within 30 days of your request. This can't be undone. We keep only the date and a scrambled code that doesn't identify you. Stripe, Apple and our email provider keep their own records of payments and messages. If you can't sign in, write to ${CONTACT}.`;

/** Section 3 of the terms, once people can subscribe through Apple. */
const APPLE_TERMS = `
<li><strong>Subscribing in the iPhone app.</strong> You can subscribe through Apple instead. The app shows the price in your currency before you buy, and it can differ from the price on this website. Apple charges your Apple Account when you confirm, and again for each new period unless you cancel at least 24 hours before the current one ends. Manage or cancel it in your Apple Account settings: we can't cancel an Apple subscription for you, and deleting your Saldima account doesn't cancel it. Apple decides on refunds for what it sold; ask at reportaproblem.apple.com. If a renewal fails, your book stays usable during Apple's grace period and then pauses as described above. One subscription, from Apple or by card, covers the app and the website.</li>`;

/** The privacy policy's additions for the iPhone app and Apple's billing. */
const APPLE_BILLING_STATUS =
  " If you subscribed in the iPhone app: Apple's identifier for the subscription, which plan it is, its status and when it renews.";
const APPLE_ROW = `
<tr><td>Apple (only if you subscribe in the app)</td><td>Sells the subscription and takes the payment, using your Apple Account. We give Apple a random code that stands for your Saldima account, so that a purchase finds it. Apple tells us whether the subscription is active and when it renews, never your card number, name or email address.</td></tr>`;
const ON_IPHONE = `
<li><strong>On your iPhone.</strong> The app keeps the last balances and recently opened accounts it showed you, and a receipt you haven't saved yet, encrypted on the phone, so that it opens at once and works offline. The key opens only with Face ID, Touch ID or your passcode. None of it goes into backups, and signing out erases it. Receipts are read on the phone; the photo is sent to us when you save it.</li>`;

export function legalFooter(): string {
  return `<footer class="appfoot">
<span>AGPL-3.0-only. Compatible with GnuCash; not affiliated with the GnuCash project.</span>
<span>Need help? Real email support: ${CONTACT} — a real person reads it, not a chatbot.</span>
<a href="https://github.com/johnarleyburns/saldima">Source code</a>
<a href="/terms">Terms</a>
<a href="/privacy">Privacy</a>
<a href="https://www.gnucash.org">GnuCash</a>
<span>Created by <a href="https://parso.guru">parso.guru</a></span>
<a href="/signin">Sign in</a>
<a href="/signup">Start a book</a>
</footer>`;
}

/**
 * What the pages say depends on whether owners can really delete an account
 * themselves, so turning `ACCOUNT_DELETION` on changes the words with it.
 * `APPLE_BILLING` does the same for what is said about Apple and the app.
 */
export function termsPage(selfDelete = false, applePays = false): string {
  return legalPage(
    "Terms of Service",
    "Terms of Service for the hosted Saldima service.",
    `<h1>Terms of Service</h1>
<p class="muted">Effective ${EFFECTIVE}.</p>

<p>These terms cover the <strong>hosted</strong> Saldima service: the website at saldima.com and every book's own address (like <code style="display:inline;padding:.1rem .3rem">acme.saldima.com</code>). The service is operated by ${OPERATOR} ("we", "us"). Saldima's software itself is free, open-source software under the GNU Affero General Public License v3.0 only (AGPL-3.0-only); these terms don't change or limit anything that license gives you &mdash; see <a href="#open-source">Open source and self-hosting</a>.</p>

<h2 id="service">1. The service</h2>
<p>Saldima is a hosted, double-entry accounting app that reads and writes real GnuCash files. Saldima is compatible with GnuCash but is not made by, or affiliated with, the GnuCash project. Each book you start lives at its own address and has one owner account, protected by a password and two-factor authentication.</p>

<h2 id="account">2. Your account</h2>
<ul>
<li>Keep your password and your two-factor authenticator secure. Anyone who has both can use your book.</li>
<li>Use an email address you can receive mail at: it's where your setup link, password resets and two-factor resets are sent.</li>
<li>You're responsible for what happens under your account, including changes made by any AI assistant you connect to it (see section 7).</li>
<li>You must be at least 18 years old &mdash; the age of majority in Texas &mdash; to create or use an account.</li>
</ul>

<h2 id="billing">3. Plans, billing and cancellation</h2>
<ul>
<li><strong>Price.</strong> One plan with every feature: $5 a month or $50 a year, in US dollars, billed in advance through Stripe. It renews automatically until you cancel. Sales tax is not currently collected; you're responsible for any tax you owe on your subscription. We'll give at least 30 days' notice by email before any price increase takes effect for an existing subscriber.</li>
<li><strong>Cancelling.</strong> Cancel any time from <strong>Settings &rarr; Billing &rarr; Manage billing</strong>, which opens Stripe's own secure billing page, where you can also update your card and see invoices. When the subscription ends, the hosted app pauses for that book.</li>
<li><strong>What "paused" means.</strong> Nothing is deleted when a subscription ends. You can still sign in, open Settings, choose a company, and download a complete .gnucash file of each company (plus per-account QIF and CSV exports) &mdash; with or without a subscription. Everything else, including the AI connector, stops until the subscription is active again; reactivating gives you back the same book exactly as you left it.</li>
<li><strong>Failed payments.</strong> If a renewal payment fails, Stripe retries it. While it's retrying, your book stays fully usable and Saldima shows a notice asking you to update your card. If the payment still isn't recovered and Stripe marks the subscription unpaid or cancelled, the hosted app pauses in the same way.</li>
<li><strong>Refunds.</strong> All payments are final. We don't offer refunds, including for a partial billing period after you cancel.</li>${applePays ? APPLE_TERMS : ""}
</ul>

<h2 id="your-data">4. Your data is yours</h2>
<p>You own your books and everything you put in them. We claim no ownership of them. You give us only the permission we need to run the service for you: to store, encrypt, decrypt, process and back up your data so the app works. We don't sell your data or use it for advertising. The <a href="/privacy">Privacy Policy</a> explains exactly what is stored, how it's protected, and who else sees it.</p>
<p>Your book is always one click from a real, lossless GnuCash file: <strong>Accounts &rarr; Export</strong> downloads the active company as a gzip-compressed GnuCash XML file that desktop GnuCash opens directly.</p>

<h2 id="acceptable-use">5. Acceptable use</h2>
<p>Don't use the hosted service to:</p>
<ul>
<li>break the law, or store or process data you don't have the right to;</li>
<li>try to get into a book, account or system that isn't yours, or get around Saldima's sign-in, two-factor or rate limits;</li>
<li>overload, probe, scan or disrupt the service or the infrastructure it runs on;</li>
<li>upload malware, or use the service to send spam;</li>
<li>resell or provide the hosted service to others as if it were your own. (Running and offering your own copy of the open-source software is a different thing, and always allowed under the AGPL.)</li>
</ul>
<p>If we reasonably believe you've violated this section, we may suspend or terminate your access to the hosted service. Where practical, we'll tell you what the issue is and give you a chance to fix it before suspending you; for a serious violation (for example, trying to break into another customer's book, or using the service to send malware or spam), or where we're legally required to, we may suspend immediately without advance notice. A suspended or terminated account can still request an export of its data by contacting us at ${CONTACT}, for as long as that data is retained (see <a href="/privacy#retention">Privacy Policy</a>).</p>

<h2 id="accounting">6. Your accounting is your responsibility</h2>
<p>Saldima is a bookkeeping tool. It isn't accounting, tax, legal or financial advice, and it doesn't replace an accountant. Check your figures and reports before relying on them, and keep your own copies: export a .gnucash file regularly. Saldima keeps the 30 most recent saved versions of each company in Settings &rarr; Backups for rollback, writes encrypted daily copies to a separate rotating backup bucket kept for 30 days, and writes an encrypted monthly copy to a separate write-only archive bucket kept indefinitely &mdash; but no backup system is a substitute for your own copies.</p>

<h2 id="third-parties">7. AI assistants, bank links and other third parties</h2>
<ul>
<li><strong>AI assistants.</strong> If you connect Claude, ChatGPT, Gemini or another MCP-compatible assistant, the assistant you approve can read and change every company in your account. What it reads is sent to that assistant's provider under their terms, not ours. You can revoke any connection at any time in Settings &rarr; MCP connections.</li>
<li><strong>Bank links.</strong> Bank linking is optional and goes through SimpleFIN Bridge, a separate service you sign up for and pay directly, under its own terms. Saldima only fetches transactions when you press Sync or Backfill.</li>
<li><strong>Payments</strong> are handled by Stripe under Stripe's terms. We never see your full card number.</li>
</ul>

<h2 id="availability">8. Availability and changes to the service</h2>
<p>We work to keep Saldima available and your data safe, but the service is provided without an uptime guarantee. We'll give at least 30 days' notice before removing a feature you rely on, and at least 90 days' notice before shutting down the hosted service entirely, so you have time to export your data. Features may change over time; the GnuCash export will remain available.</p>

<h2 id="open-source">9. Open source and self-hosting</h2>
<p>Saldima's source code is public at <a href="https://github.com/johnarleyburns/saldima">github.com/johnarleyburns/saldima</a> under AGPL-3.0-only. You can run your own copy, on your own infrastructure, for free, in which case these terms and our hosting don't apply to that copy at all. These terms cover only the hosted service we run. Nothing in them restricts the rights the AGPL gives you.</p>

<h2 id="ending">10. Ending this agreement</h2>
<p>You can stop using the hosted service at any time by cancelling your subscription. We may also end or suspend your access for the reasons described in <a href="#acceptable-use">Acceptable use</a>, with notice first where practical. Either way, your data isn't deleted when your access ends: you can still sign in, manage billing and export a complete GnuCash file of each company for as long as your data is retained &mdash; seven years, as described in the <a href="/privacy#retention">Privacy Policy</a> &mdash; even though the interactive app (editing, reports, bank sync, the AI connector) is paused.${selfDelete ? DELETE_TERMS : ""}</p>

<h2 id="warranty">11. Disclaimer of warranties</h2>
<p>To the maximum extent permitted by applicable law, the hosted service is provided &ldquo;as is&rdquo; and &ldquo;as available,&rdquo; with all faults and without warranties of any kind, whether express, implied or statutory. We disclaim all implied warranties, including merchantability, fitness for a particular purpose, title, non-infringement, accuracy and any warranty arising from course of dealing or usage of trade. We do not warrant that the service will be uninterrupted, timely, secure or error-free, that it will preserve or recover any particular data, or that any file will be compatible with any particular version of GnuCash or other software. Some jurisdictions do not allow the exclusion of certain warranties, so some of the exclusions above may not apply to you; in that case they apply to the greatest extent permitted by law.</p>

<h2 id="liability">12. Limitation of liability</h2>
<p>To the maximum extent permitted by applicable law, in no event will ${OPERATOR}, together with his agents and suppliers, be liable for any indirect, incidental, special, consequential, exemplary or punitive damages, or for any loss of profits, revenue, goodwill, business, opportunity, data or data use, arising out of or relating to these terms or the hosted service, whether based in contract, tort (including negligence), strict liability or otherwise, even if advised of the possibility of such damages. To the same extent, our total aggregate liability for all claims arising out of or relating to these terms or the hosted service will not exceed the greater of (a) the total amount you paid to us for the hosted service during the twelve (12) months immediately before the event giving rise to the claim, or (b) fifty US dollars (US$50). Nothing in these terms limits or excludes liability that cannot be limited or excluded under applicable law, including liability for fraud, willful misconduct, gross negligence, death or personal injury caused by negligence, or any statutory consumer rights that cannot be waived. Some jurisdictions do not allow certain limitations, so some of the limits above may not apply to you; in that case our liability is limited to the greatest extent permitted by law.</p>

<h2 id="law">13. Governing law and disputes</h2>
<p>These terms are governed by the laws of the State of Texas, without regard to its conflict-of-laws rules. Any dispute arising out of or relating to these terms or the service will be brought exclusively in the state courts of Harris County, Texas, or the United States District Court for the Southern District of Texas, Houston Division, and you consent to the personal jurisdiction of those courts.</p>

<h2 id="changes">14. Changes to these terms</h2>
<p>If we change these terms in a way that matters, we'll email you at least 30 days before the change takes effect.</p>

<h2 id="contact">15. Contact</h2>
<p>${CONTACT}</p>`,
  );
}

export function privacyPage(selfDelete = false, applePays = false): string {
  return legalPage(
    "Privacy Policy",
    "Privacy Policy for the hosted Saldima service.",
    `<h1>Privacy Policy</h1>
<p class="muted">Effective ${EFFECTIVE}.</p>

<p>This policy covers the hosted Saldima service at saldima.com and every book's own address, operated by ${OPERATOR} ("we", "us"). It describes what the service actually stores, how it's protected, who else sees it, and what you control. Saldima's source code is public, so every statement here can be checked against the code itself.</p>

<h2 id="short">The short version</h2>
<ul>
<li><strong>No analytics, no ads, no trackers.</strong> Saldima loads no analytics, advertising, tracking pixels, third-party scripts or third-party fonts &mdash; in the app or on this website. Every page loads only from Saldima's own address.</li>
<li><strong>Encrypted at rest, but not zero-knowledge while you work.</strong> Your books are encrypted whenever they're stored. To show and change them, the server decrypts what it needs in memory while you use it. The optional Backup vault is different: it's encrypted in your browser and we can't read it.</li>
<li><strong>Few third parties, each for one job:</strong> Cloudflare (hosting), Stripe${applePays ? " or Apple" : ""} (payments), an email provider (account emails), and &mdash; only if you choose to use them &mdash; SimpleFIN (bank links) and the AI assistant you connect.</li>
<li><strong>Always exportable.</strong> You can download your whole book as a real GnuCash file at any time, including after your subscription ends. Cancelling doesn't delete anything.</li>
</ul>

<h2 id="what">1. What we store</h2>
<table>
<thead><tr><th>What</th><th>Details</th></tr></thead>
<tbody>
<tr><td>Your account</td><td>Your name and email address. Your password is stored only as a salted PBKDF2-SHA256 hash (100,000 iterations), never in a readable form. Your two-factor secret is stored encrypted. Sign-in sessions are stored only as hashes of their tokens.</td></tr>
<tr><td>Your books</td><td>Each company's accounts, transactions, customers, vendors, invoices, bills, budgets, prices and scheduled transactions, stored as a GnuCash XML file. Receipt images you upload.</td></tr>
<tr><td>Your book's address</td><td>The web address made for you at signup, your email and your plan, plus an index from your email to that address so you can sign in with your email alone.</td></tr>
<tr><td>Billing status</td><td>Your Stripe customer and subscription identifiers and the subscription's status (for example active, past due or cancelled). No card details: Stripe keeps those.${applePays ? APPLE_BILLING_STATUS : ""}</td></tr>
<tr><td>Change history</td><td>An audit log of every change made to a book: when, which action, who made it (you, or a connected AI assistant by name), and a short description that can include details like an account name or an amount.</td></tr>
<tr><td>Bank links (optional)</td><td>Only if you link a bank: the SimpleFIN access address that lets Saldima fetch your bank data, stored encrypted, and which Saldima account each bank account feeds. The bank transactions it fetches (date, amount, payee and memo) are stored too, encrypted, including after you've imported or skipped them, so the same one is never offered twice. Unlinking the bank account deletes them.</td></tr>
<tr><td>Work in progress</td><td>Files you've uploaded to import but not finished reviewing, and, if you use the iPhone app, recent replies to it, kept so that a lost connection can't record something twice. Both are stored encrypted.</td></tr>
<tr><td>AI connections (optional)</td><td>Only if you connect an assistant: its registered name, hashed access tokens, and when you approved it and last used it.</td></tr>
<tr><td>Security counters</td><td>IP addresses, used only as rate-limit and lockout counters: for starting checkout (kept about an hour), for failed sign-ins (kept until a later successful sign-in from that address), and for registering AI connections. IP addresses aren't recorded in the audit log or with your sessions.</td></tr>
<tr><td>Error logs</td><td>When something goes wrong, the service logs an error message for us to fix it. An error message can include details from the request it happened in, such as an account name. Logs are kept by Cloudflare Workers Logs for up to seven days (Cloudflare's current maximum retention period); we do not export these error logs to any longer-lived third-party logging service.</td></tr>
</tbody>
</table>

<h2 id="cookies">2. Cookies</h2>
<p>Saldima only sets cookies the app needs to work. None track you, and none are shared with anyone.</p>
<ul>
<li><code style="display:inline;padding:.1rem .3rem">__Host-saldima_session</code> keeps you signed in. It lasts at most 30 days, and you're signed out after an hour of inactivity.</li>
<li><code style="display:inline;padding:.1rem .3rem">book</code> remembers which company you last had open (1 year).</li>
<li><code style="display:inline;padding:.1rem .3rem">receipt_expense_account</code> and <code style="display:inline;padding:.1rem .3rem">receipt_payment_account</code> remember the accounts you last chose for a receipt (1 year).</li>
</ul>

<h2 id="protection">3. How your data is protected</h2>
<ul>
<li><strong>Encryption at rest.</strong> Every saved version of every book, every receipt image, your two-factor secret and any bank-link address is encrypted with AES-256-GCM before it's stored. The key for your account is derived (with HKDF-SHA256) from a master key the service holds as a server secret.</li>
<li><strong>Inside the live database.</strong> The names, descriptions, notes, memos and amounts in these are encrypted the same way before they're stored: bank transactions, imports in progress, change-history descriptions, and books whose file is 16 MB or larger, which are kept in the database while in use. Dates, account types, currencies, reconciliation marks, internal ids and the links between records are not; for those, as for your name, email address and company names, we rely on Cloudflare's own disk encryption. So do change-history descriptions written before December 24, 2026, because that log can't be edited. Cloudflare also keeps a recovery history of the database for 30 days.</li>
<li><strong>Not zero-knowledge for everyday use &mdash; plainly stated.</strong> Because the service holds that master key, it can decrypt your books, and it does so every time you use the app: the current version is decrypted into server memory to show pages and make changes, then re-encrypted when saved. That decrypted working copy is cleared after about two and a half minutes without activity, and when you sign out. For a book of 16 MB or larger, only the parts a page needs are decrypted. In practice this means we, as the operator, are technically able to read your books, the same as with most hosted accounting software. We only actually look at a customer's book when you ask us to for troubleshooting or support, or where the law requires it.</li>
<li><strong>Backup vault: genuinely zero-knowledge.</strong> The optional Backup vault encrypts a backup copy of your book in your browser, with a key protected by your passphrase (PBKDF2-SHA256, 600,000 iterations) and a separate recovery code. Your passphrase, your recovery code and the vault key never leave your browser; we store only the encrypted backups and the encrypted key, so we can't read vault backups &mdash; and can't recover them if you lose both your passphrase and your recovery code. The vault is a backup copy only: your live book is still stored and decrypted by the service as described above.</li>
<li><strong>Sign-in.</strong> Two-factor authentication is required for every book. Sessions expire after 30 days at most and after an hour of inactivity, and changing your password signs out every other session.</li>${applePays ? ON_IPHONE : ""}
</ul>

<h2 id="third-parties">4. Who else sees your data</h2>
<table>
<thead><tr><th>Who</th><th>Why, and what they see</th></tr></thead>
<tbody>
<tr><td>Cloudflare</td><td>Runs the whole service: Workers (the app), Durable Objects (the live database: accounts, sessions and the details listed in section 3), R2 (encrypted books, receipts and vault backups), Workers KV (book-address lookup, signup records and rate-limit counters) and Workers Logs (error logs). Requests, and the in-memory working copy of your book while you use it, are processed on Cloudflare's infrastructure. Your data isn't currently restricted to a particular country or region; an EU-only storage option is planned but not available yet.</td></tr>
<tr><td>Stripe</td><td>Takes payments and manages your subscription. Stripe receives your email address, your business name, your book's address and your plan when you check out. You enter card details only on Stripe's own pages (Checkout and the billing page behind Manage billing); Saldima never receives your card number.</td></tr>${applePays ? APPLE_ROW : ""}
<tr><td>Our email provider</td><td>Sends the emails Saldima needs to send you: your setup link, password and two-factor resets, and account-recovery codes. It receives your email address and the message. Our production email provider is Zoho Mail (Zoho Corporation), used directly over SMTP for the hosted service.</td></tr>
<tr><td>SimpleFIN Bridge (only if you link a bank)</td><td>You sign up with SimpleFIN yourself and paste in a one-time token. Saldima then uses it to fetch account balances and transactions &mdash; only when you press Sync or Backfill; nothing syncs on its own. Your relationship with SimpleFIN is under their terms.</td></tr>
<tr><td>An AI assistant (only if you connect one)</td><td>An assistant you approve can read and change every company in your account. What it reads goes to that assistant's provider under their terms. Saldima itself never sends your data to any AI provider. Revoke a connection at any time in Settings &rarr; MCP connections.</td></tr>
</tbody>
</table>
<p>That's the complete list. There are no analytics providers, advertising networks, script CDNs or font services. Links to other sites (like GitHub or gnucash.org) are plain links that send nothing until you click them.</p>

<h2 id="retention">5. How long data is kept</h2>
<ul>
<li><strong>Book versions.</strong> Every save writes a new encrypted version; the 30 most recent versions of each company are kept (and offered in Settings &rarr; Backups), and older ones are deleted automatically. Encrypted copies are also written to a separate rotating backup bucket (30-day retention) and a monthly archive bucket kept ${selfDelete ? "until you delete your account" : "indefinitely"} so books can be recovered after accidental loss.</li>
<li><strong>Change history.</strong> The audit log is append-only and kept ${selfDelete ? "for as long as the account exists" : "indefinitely"}: entries can't be edited or deleted${selfDelete ? " one by one" : ""}, by you or by the app.</li>
<li><strong>Deleting a company.</strong> Deleting a company removes its saved book versions, any imports still waiting for review, and its bank links. It currently does not remove that company's receipt images, vault backups or audit-log entries.</li>
<li><strong>After your subscription ends.</strong> Nothing is deleted right away. The interactive app (editing, reports, bank sync, the AI connector) pauses, but you can still sign in, download a GnuCash file of each company, and manage billing. We keep your data for seven years after your account becomes inactive, after which it may be permanently deleted.</li>
<li><strong>Deleting your account.</strong> ${selfDelete ? SELF_DELETE : `There's no self-service way to delete a whole account yet. To have your account and all of its data deleted, contact us at ${CONTACT}; we'll complete a deletion request within 30 days.`}</li>
<li><strong>Security counters</strong> are kept for the periods in section 1.</li>
</ul>

<h2 id="choices">6. Your choices</h2>
<ul>
<li>Download each company as a .gnucash file any time (Accounts &rarr; Export), plus QIF and CSV exports per account.</li>
<li>Correct or change anything in your books, and change your password, from the app.</li>
<li>Disconnect AI assistants and unlink banks whenever you like.</li>
<li>${selfDelete ? "Delete your whole account yourself (Settings &rarr; Delete account), or ask" : "Ask"} us for a copy of your data, or for it to be deleted: ${CONTACT}.</li>
<li>Depending on where you live, you may have additional privacy rights. If you are a California resident, the CCPA/CPRA gives you the right to know what personal information we collect, use and disclose; to request deletion or correction; to opt out of the sale or sharing of personal information (we do not sell personal information and do not share it for cross-context behavioral advertising); to limit use of sensitive personal information (we do not collect such information for that purpose); and not to be discriminated against for exercising these rights. If you are in the European Economic Area, the United Kingdom or Switzerland, the GDPR as adopted locally gives you the right to access, correct, delete, restrict or object to processing, to data portability, to withdraw consent where processing is based on consent, and to lodge a complaint with your local supervisory authority; we process personal data to perform our contract with you, to comply with law, to protect legitimate interests such as securing the service, and on your consent where required. To exercise any of these rights, contact us at ${CONTACT}; we may need to verify your identity and will respond within the time required by applicable law (generally 30&ndash;45 days). These rights are not absolute and may be limited by law or by our need to retain records such as billing and audit history.</li>
</ul>

<h2 id="self-host">7. Prefer to keep it all yourself?</h2>
<p>Saldima is free, open-source software (AGPL-3.0-only). You can run your own copy on your own infrastructure &mdash; <a href="https://github.com/johnarleyburns/saldima">the source code is on GitHub</a> &mdash; in which case your data stays with you and the providers you choose, and this policy doesn't apply. The hosted app works in any modern desktop or phone browser.</p>

<h2 id="children">8. Children</h2>
<p>Saldima is not directed at children. You must be at least 18 &mdash; the age of majority in Texas &mdash; to create or use an account.</p>

<h2 id="changes">9. Changes to this policy</h2>
<p>If we change this policy in a way that matters, we'll email you at least 30 days before the change takes effect.</p>

<h2 id="contact">10. Contact</h2>
<p>${CONTACT}</p>`,
  );
}
