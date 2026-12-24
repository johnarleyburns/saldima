<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Saldima companion: design spec

Written 2026-12-22 against `saldima` at `03aa02f` and `saldima-ios` at `9af30ba`.
Line numbers drift; function names are the reliable reference.

| Read this                                   | For                                                        |
| ------------------------------------------- | ---------------------------------------------------------- |
| `SPEC.md` (this file)                       | What to build and why                                      |
| `MCP-CONTRACT.md`, `contract/tools.v1.json` | Exact tool inputs, outputs and errors                      |
| `PLAN-WEB.md`                               | Phases W0 to W8, in `saldima`. **All of it comes first**   |
| `PLAN-IOS.md`                               | Phases I0 to I6, in `saldima-ios`. Starts after gate G-WEB |
| `OWNER-TASKS.md`                            | What only J can do, and when it blocks                     |
| `mockups/index.html`, `mockups/png/`        | Every screen                                               |

## 1. What we are building

An iPhone app that opens with Face ID and shows your accounts at once. It also
refreshes the bank, lets you review new transactions, and captures receipts. For
anything bigger it opens ChatGPT or Claude, which use the Saldima plugin.

**Goals**

1. Balances on screen within one second of Face ID, even offline.
2. Sign in once per phone, not once per hour.
3. Bank refresh, review and receipts without opening the website.
4. A new person can go from the App Store to a working, paid book on the phone.
5. MCP is the only application interface. No second API.

**Not in version 1:** offline editing, invoices, reports, budgets, reconciling,
iPad-specific layouts, Android, widgets, push notifications, background sync, and
the standalone GnuCash app. The standalone engine is archived, not lost (I0).

## 2. Decisions

| #   | Decision                                                                             | Why                                                                                    |
| --- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| D1  | Companion app; the hosted book is the only book                                      | A second on-device book needs sync and merge that were never built                     |
| D2  | MCP is the sole interface                                                            | Each tool built for the app also works in ChatGPT and Claude                           |
| D3  | Web is finished before iOS starts                                                    | The app can then be built against a frozen, live contract                              |
| D4  | The server does all accounting                                                       | One implementation; the app only formats strings                                       |
| D5  | Passkeys for new accounts; password + TOTP stays for existing ones                   | One Face ID replaces a password and an authenticator, in the app and in ChatGPT/Claude |
| D6  | Apple subscription is the only purchase in the app; Stripe stays on the web          | Simplest path, and valid in every storefront                                           |
| D7  | Public tools for bank sync; app-only tools for secrets, photos, billing and deletion | A setup token or account deletion must never sit in front of a model                   |
| D8  | Unreviewed bank transactions live in a permanent queue                               | Today they can be lost (section 5)                                                     |
| D9  | Unfinished features merge behind flags that are off                                  | Merging deploys                                                                        |

`OWNER-TASKS.md` lists the defaults J may want to change. Unless J has written a
different choice there, use the default and do not stop to ask.

## 3. Architecture

```
 iPhone app ──┐                     mcp.saldima.com                 one per customer
 ChatGPT ─────┼── OAuth + MCP ──▶  McpGateway DO  ── bearer ──▶   Book DO ──▶ R2 (encrypted)
 Claude ──────┘                    sign-in, sign-up,               tools, queue,   SimpleFIN
                                   token routing                   billing gate    App Store API
 browser ───── saldima.com, <name>.saldima.com (unchanged, optional) ──▶ Book DO
```

HTTP that is **not** an MCP tool, because it cannot be:

| Endpoint                                  | Host              | Reason                                     |
| ----------------------------------------- | ----------------- | ------------------------------------------ |
| `/oauth/*`, sign-in and sign-up pages     | `mcp.saldima.com` | Happen before there is a token             |
| `/.well-known/apple-app-site-association` | `saldima.com`     | iOS fetches it                             |
| `/ios/callback`                           | `saldima.com`     | OAuth redirect target                      |
| `/apple/notifications`                    | `saldima.com`     | Apple calls it, like the Stripe webhook    |
| `/app/export/once/:token`                 | book host         | Streams a file too large for a tool result |

Do not add any other endpoint for the app. If the app seems to need one, add a tool.

## 4. MCP surface

Full shapes are in the contract. The rules:

- **Two registries.** `MCP_TOOL_DEFINITIONS` stays the public list and
  `APP_TOOL_DEFINITIONS` is new. `tools/list` returns the app list only to the
  first-party client. `tools/call` on an app tool from any other client returns
  `app_only`, even if the caller guesses the name.
- **Structured results.** Every tool whose result is an object returns it as
  `structuredContent` as well as today's JSON text. Contract tools also publish
  `outputSchema`. The app reads only `structuredContent`.
- **Structured errors.** Contract tools return `isError: true` with
  `structuredContent.error = {code, message, retryable}`. `message` is a sentence
  that can be shown as is.
- **Money is a decimal string** in GnuCash's raw sign. `credit_normal: true` tells
  the app to negate for display. No JSON number ever carries money.
- **Only additive changes** after the W8 freeze. Installed apps are never forced to
  update. Removing or retyping a field means a new tool name.
- **Writes** go through `mcpWrite`, so they are atomic and audited like the rest.
- **Idempotency.** Receipt tools take an `idempotency_key`. The Book DO stores the
  key and response for 24 hours and replays the response on a repeat. Queue commits
  are idempotent by row and answer `already_done`.

Tool descriptions must say what does _not_ happen to money. `sync_bank_links` reads
from the bank. `pay_invoice` and `pay_bill` record a payment already made elsewhere.

## 5. Bank refresh and the review queue

### 5.1 The bug this replaces

`stageBankLinkSync` stores each sync as a batch and moves `last_synced_at` forward
as soon as rows are **staged**, not when they are imported. Batches older than 24
hours are deleted by the next sync, which only asks the bank for activity since the
last sync minus one day. A transaction that was fetched but not reviewed in time is
gone from the queue, and no later normal sync asks for it again. This was reproduced
in the real runtime on 2026-12-22. The failing test is
`snippets/pending-bank.runtime.test.ts.txt`.

A phone makes this much worse, because people will refresh often and review later.

### 5.2 Design

New table in the Book DO:

```sql
CREATE TABLE IF NOT EXISTS gcw_pending_bank_rows (
  id TEXT PRIMARY KEY,                -- guid
  book_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  simplefin_id TEXT NOT NULL,
  date TEXT NOT NULL,                 -- YYYY-MM-DD
  amount TEXT NOT NULL,               -- decimal string, never REAL
  payee TEXT NOT NULL,
  memo TEXT NOT NULL,
  status TEXT NOT NULL,               -- pending | imported | matched | skipped
  transaction_guid TEXT,
  first_seen_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (book_id, link_id, simplefin_id)
);
```

- **Sync** upserts by `(book_id, link_id, simplefin_id)`. A row that exists is left
  alone whatever its status, so skipped and imported ones never come back.
- **Rows never expire.** They end only by import, match, skip, or unlinking.
- **Import** posts the transaction and tags it with `setTransactionSimplefinId`,
  which exists today but is never called by the web import.
- **Before queueing**, a fetched row whose id is already tagged on a transaction in
  the book is stored as `matched` and never shown.
- **Possible match** reuses `isLikelyDuplicate` (same amount, within three days). It
  is only a hint. The person decides. This matters because two real purchases of
  the same amount within three days look identical to that rule.
- **Match** requires the chosen transaction to have a split of exactly that amount in
  the linked account and no different SimpleFIN id. Otherwise it is a `conflict`.
- **Suggestions** reuse `suggestAccountForRow`: saved payee rules, then history.
- **Throttle:** a link synced less than 15 minutes ago answers `skipped_recent`.
  A failed sync does not start the timer.
- **Web page:** Sync now opens the same review page as today, now filled with every
  pending row for that link. Committing there marks the rows. The Backfill page
  feeds the same queue.
- **Recovery sweep:** the first sync of each existing link after this ships looks
  back 90 days once, so transactions lost earlier reappear. Most will be things
  already imported by hand, so they arrive with a possible match.

## 6. Receipts

- The app scans on the phone and reads the amount, date and shop name on the device.
  Nothing is sent anywhere until the person taps Save.
- **Avoiding double entries.** A receipt and the bank feed describe the same purchase.
  - Before posting, the app calls `create_receipt` with `dry_run` and offers any
    match: "Already in your book. Attach the photo to it?" That calls
    `attach_receipt` and posts nothing.
  - If the receipt comes first, the bank row arrives later with a possible match, and
    review offers Match by default.
- Images: JPEG or PNG, checked by leading bytes and not by the claimed type, at most
  4 MiB decoded. The app scales the long edge to 2,000 pixels at JPEG quality 0.7.
- Storage is the existing encrypted `ReceiptStore`, linked by `assoc_uri` as now.
- If posting fails after the image is stored, delete the image.

## 7. Identity and sign-in

### 7.1 First-party client

A fixed OAuth client, not dynamic registration:

| Field          | Value                                                                  |
| -------------- | ---------------------------------------------------------------------- |
| `client_id`    | `saldima-ios`                                                          |
| `redirect_uri` | `https://saldima.com/ios/callback` exactly                             |
| PKCE           | S256, required                                                         |
| Consent page   | Skipped: the app is Saldima, and only the app can receive the redirect |

The client id is public. What protects it is that the redirect only reaches an app
signed by J's team, through the associated-domains file. Dynamic registration must
refuse the name "Saldima for iPhone" and can never mint this id, because it issues
random UUIDs. The tenant-side id is `tenantGatewayClientId("saldima-ios")`.

The app uses `ASWebAuthenticationSession` with an `https` callback, which needs the
`webcredentials` associated domain.

### 7.2 Tokens for the first-party client

|                    | Third-party clients (unchanged)       | `saldima-ios`       |
| ------------------ | ------------------------------------- | ------------------- |
| Access token       | 1 hour                                | 1 hour              |
| Refresh window     | 30 days, sliding                      | 90 days, sliding    |
| Absolute limit     | 180 days                              | None                |
| Lost refresh reply | Old token already deleted: signed out | Retry works (below) |

Today a refresh deletes the old token before replying. On a phone that loses signal
mid-reply, that means signing in again. For the first-party client:

1. Refresh marks the old pair `superseded_at` and links the new pair in one `family_id`.
2. The old refresh token still works **until the new access token is first used**, for
   at most 24 hours. Using it again revokes the unused new pair and issues another.
3. If the old token is presented after the new one has been used, treat it as stolen:
   revoke the whole family.

`POST /oauth/revoke` (RFC 7009) signs a phone out. Settings, MCP connections on the
web already lists and revokes clients; the app shows up there as "Saldima for iPhone".

### 7.3 Passkeys

- RP id `saldima.com`, so one passkey works on `mcp.saldima.com`, `saldima.com` and
  each book host, set by `PASSKEY_RP_ID`. Unset, it is the page's own host: browsers
  refuse a shared id under `localhost`.
- User verification **required**. A verified passkey counts as both factors, so it
  starts a fully verified session. `totp_verified` is set directly.
- Discoverable credentials: no email to type. The user handle is 32 random bytes,
  mapped in KV as `passkey:<handle>` to tenant and user.
- Verification uses WebCrypto: ES256 (required) and RS256. Attestation is `none`.
  Convert the DER signature to raw before `verify`.
- Challenges are stateless: `base64url(nonce || expiry || HMAC(MASTER_KEY-derived))`,
  five minutes. The Book DO records used challenges, so each works once.
- Check origin, RP id hash, type, UP and UV flags, and that a non-zero counter grows.
- Pages that use passkeys load `/passkey.js`, bundled from `src/client/passkey.ts`.
  Add `script-src 'self'` only on those pages.
- An existing owner adds a passkey in Settings, Security. Password + TOTP keeps
  working.
- **Lost passkey:** an emailed code lets the person register a new one. All their
  sessions and tokens are revoked and a notice is emailed. This is no weaker than
  today, where email already resets both the password and TOTP. An account that has
  TOTP enrolled must also give a TOTP code or use the existing reset flow.

### 7.4 Sign-up

One hosted flow, reached from the app, and from "Create account" on the plugin
sign-in page. So a person who finds Saldima by searching inside ChatGPT can join too.

1. **Email.** Send a six-digit code. Valid ten minutes, five tries, three sends per
   hour per address and ten per IP. Reply identically whether or not the address has
   an account. If it has one, the email says so and offers sign-in.
2. **Business.** Name, and type of business (the existing chart templates).
3. **Passkey.** Create it.
4. The server provisions the tenant and continues the OAuth request it interrupted.

Provisioning reuses `provisionTenant`, then a new `/internal/app-signup` on the Book DO
creates the owner, seeds the chart, stores the passkey and writes the unpaid billing
row, all in that order and safe to repeat. The book address is derived, for example
`cedar-street-7k2m`, and never asked for. A passwordless user stores the literal
`none` as its hash; `verifyPassword` already returns false for it.

**KV caution.** KV can keep serving "not found" for up to a minute after a write. The
gateway therefore keeps its own SQLite copy of a tenant it just created and
`tenantRecordById` checks that first. Otherwise a new user's first call could be a 401.

**Plugin sign-ups have no Apple purchase.** They finish at "Choose how to pay": get the
iPhone app, or pay by card on the web. The ChatGPT and Claude listings must not sell
inside the conversation.

## 8. Billing

### 8.1 Two independent sources

Leave `gcw_billing` and all Stripe logic alone. Add `gcw_billing_apple` (one row):
`original_transaction_id`, `product_id`, `status`, `expires_at`, `will_renew`,
`environment`, `app_account_token`, `updated_at`.

Access is granted when **either** source grants it. With no row in either table the
book is ungated, exactly as today (self-hosted, local and older books).

> **Critical:** because "no row" means free access, sign-up must write the Apple row
> with status `pending` before the account can be used. A test must prove a new,
> unpaid account is refused.

| Apple status | Stored    | Access |
| ------------ | --------- | ------ |
| 1            | `active`  | yes    |
| 4            | `grace`   | yes    |
| 3            | `retry`   | no     |
| 2            | `expired` | no     |
| 5            | `revoked` | no     |
| none yet     | `pending` | no     |

### 8.2 Trusting a purchase

Never trust purchase data sent by a phone. The app sends only a transaction id.

1. `redeem_app_store_purchase` calls Apple's Get All Subscription Statuses at
   `api.storekit.apple.com`, and if Apple answers `4040010`, at
   `api.storekit-sandbox.apple.com`. Requests carry an ES256 JWT made with WebCrypto.
2. The reply comes from Apple over TLS, so its payloads may be decoded without
   checking the certificate chain. Check bundle id and product id.
3. `appAccountToken` must equal this tenant's token. If it does not, look up
   `apple:otid:<originalTransactionId>` in KV. If that owner no longer exists, take it
   over. If it does, return `purchase_belongs_elsewhere`.
4. Save the row and the KV mapping.

`/apple/notifications` treats the body only as a hint: read the original transaction
id, find the tenant, ask Apple for the real status and store that. A forged
notification can therefore only cause a harmless re-check. Limit re-checks per id, and
answer 200 for unknown ids.

Sandbox purchases are accepted in production, because App Review and TestFlight use
them. They expire by themselves within hours or days. Record `environment`, and show
it in the audit log.

### 8.3 The gate

The MCP endpoint must stop returning a blanket 402 to the first-party client, or a
person who has not paid could never pay. For `saldima-ios`, `billing_exempt` tools
always work and every other tool returns `subscription_required`. `/oauth/token` and
`/oauth/revoke` stay open to it. Third-party clients keep the existing 402.

Products: `guru.parso.saldima.monthly` and `guru.parso.saldima.yearly`, one group.

## 9. Account deletion and export

Apple requires deletion inside any app that offers sign-up, and customer-service-only
deletion is not accepted. Today there is no self-service deletion, the monthly archive
has no delete path, and the audit log is kept forever. All three change.

1. `delete_saldima_account` revokes every session and token, marks the tenant locked, and sends
   an email with an undo link. Purge is seven days later.
2. A Stripe subscription is cancelled at once. **Apple's cannot be cancelled by us**,
   so the app says so before deletion and opens Apple's subscription screen.
3. After seven days the daily cron purges, in this order, and may safely be re-run:
   primary R2 `tenants/<storage id>/`, the rotating backups, KV (`tenant:`, `host:`, `email:`,
   `passkey:`, `stripe:customer:`, `apple:otid:`), the address claim and the gateway's own
   rows, then `storage.deleteAll()` in the
   Book DO. Then it sends the confirmation email and records completion.
4. **Archive:** the main app keeps its write-only adapter. A second, very small Worker,
   `saldima-eraser`, has delete rights on the archive bucket and nothing else to do. It
   deletes `monthly/*/tenants/<storage id>/` only for ids whose deletion record (KV
   `erase:<storage id>`, written by the purge) is more than seven days old. An error in
   the main app still cannot erase the archive.

   **The storage id is not the tenant id.** Files are kept under the Book object's own
   id, 64 hex characters; KV uses `tenant-` plus 32 hex. Looking for files under the
   tenant id finds nothing and reports success.
5. What remains: a salted hash of the tenant id and the date. No personal data.
6. The purge waits for the undo email to have gone out and for any card subscription to
   be ended. A late email restarts the seven days. The shared demo accounts cannot be
   deleted.

The purge changes the "never delete primary data" rule in `CLAUDE.md` for this one
case, so J turns it on (`OWNER-TASKS.md`).

`create_export_link` gives a five-minute, single-use link to the `.gnucash` file. It
works without a subscription and is offered on the deletion screen.

## 10. The iPhone app

### 10.1 Structure

The coding agent runs on Linux and cannot build the app target. So nearly everything
lives in packages that build and test on Linux, and the app target holds only SwiftUI
and thin Apple adapters.

| Target                | Contents                                                                                      | Tested on Linux     |
| --------------------- | --------------------------------------------------------------------------------------------- | ------------------- |
| `SaldimaCore`         | `Money`, `Guid`, clock and id ports, design tokens                                            | yes                 |
| `SaldimaClient`       | MCP client, contract types, OAuth, token refresh, encrypted cache format                      | yes                 |
| `SaldimaPresentation` | `@Observable` view models, lock state machine, formatting, receipt text parser, handoff links | yes                 |
| `SaldimaTestKit`      | Fakes and contract fixtures                                                                   | yes                 |
| `Saldima` (app)       | Views, Keychain, Face ID, web sign-in, camera, Vision, StoreKit                               | compiled in CI only |

Rule: an `if` that matters belongs in a package. An adapter is reviewed by reading it.

### 10.2 Lock and storage

- One Keychain item holds the refresh token and the cache key. Access control is
  `.userPresence` with `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly`, so Face ID
  falls back to the passcode and the item never leaves the phone or enters a backup.
- One prompt per unlock. The secret stays in memory and is dropped on lock.
- Lock at launch and after 5 minutes in the background (Immediately, 1, 5 or 15).
- Cover the content in the app switcher.
- Cache: the last overview and the first page of each opened account, AES-GCM with the
  cache key, file protection complete. Sign-out deletes the key and the files.
- No passcode set on the phone: explain it and do not sign in.
- Never log tokens, names, descriptions or amounts. No analytics, no crash SDK.

### 10.3 Loading

1. Unlock, decrypt the cache and show it with "Updated 2 h ago".
2. Call `get_overview` and replace the numbers in place.
3. Offline: keep the cached numbers and say so. Never show a blank screen or a zero
   that is really "unknown".
4. On 401, refresh once and retry once. Only one refresh runs at a time. Sign out only
   on a definite `invalid_grant`. A timeout is never a reason to sign out.
5. Read tools may be retried. Write tools are retried only with the same
   `idempotency_key`, or when they are queue commits.

### 10.4 Screens

| #   | Screen                    | Mockup                                              | Notes                                                                                        |
| --- | ------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1   | Lock                      | `lock`                                              | Prompts by itself once; then a button                                                        |
| 2   | Welcome                   | `welcome`                                           | Create account, Sign in                                                                      |
| 3   | Sign in, hosted           | `signin`                                            | Passkey first, password below                                                                |
| 4   | Sign up, hosted           | `signup-email`, `signup-business`, `signup-passkey` |                                                                                              |
| 5   | Subscribe                 | `subscribe`                                         | Price from StoreKit, never hard-coded; Restore; Terms and Privacy links                      |
| 6   | Accounts                  | `accounts`, `accounts-dark`                         | Net worth, bank card, tree. Pull to refresh reloads the book; the bank button calls the bank |
| 7   | Account                   | `account`                                           | Newest first, running balance, loads older                                                   |
| 8   | Transaction               | `transaction`                                       | Splits, receipt, Ask                                                                         |
| 9   | Review                    | `review`                                            | Confirm with one tap when there is a suggestion                                              |
| 10  | Category picker           | `category`                                          | Search; most used first                                                                      |
| 11  | Receipts tab, new receipt | `receipts`, `receipt`                               | Prefilled from the scan; everything editable                                                 |
| 12  | Possible match            | `receipt-match`                                     | Attach, or Record separately                                                                 |
| 13  | Ask an assistant          | `ask`                                               |                                                                                              |
| 14  | Settings                  | `settings`                                          |                                                                                              |
| 15  | Connect a bank            | `connect-bank`                                      |                                                                                              |
| 16  | Delete account            | `delete`                                            |                                                                                              |
| 17  | Offline, and lapsed       | `offline`, `lapsed`                                 | Lapsed still allows export and deletion                                                      |

Tabs: **Accounts, Review** (badge with the count)**, Receipts**. Settings is the gear on
Accounts. Accent, spacing, radii and row styles come from the existing design system.

Display rules: negate when `credit_normal`; show liabilities as "owed"; hide accounts
that are `hidden`, and zero-balance income and expense accounts, behind "Show all".
Support Dynamic Type to the largest size, VoiceOver labels that speak the amount and
its direction, Reduce Transparency and Increase Contrast. Colour is never the only sign.

### 10.5 Handing off to ChatGPT or Claude

- "Ask" opens `https://chatgpt.com/?q=<text>` or `https://claude.ai/new?q=<text>`.
- The text names the record, never its contents:
  `Using Saldima, look at transaction a1a1… and tell me if it is categorised correctly.`
- The chosen assistant is remembered. Settings has "Use with ChatGPT" and "Use with
  Claude", which open the public listing.
- An app cannot run another app's Shortcuts action directly, so links are the mechanism.
- Neither company documents these links for a normal chat in its phone app. I4 tests
  them on a real phone. Fallback: copy the text and open the app.

## 11. Security summary

| Threat                                        | Answer                                                                                                                                 |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Phone stolen, unlocked                        | App lock; revoke from the web                                                                                                          |
| Phone stolen, thief knows the passcode        | Can open the app, as with most apps. Cannot delete the account without a new Face ID or passcode prompt, and there is a seven-day undo |
| Another app captures the login                | `https` redirect tied to the signing team, plus PKCE                                                                                   |
| A model is tricked into something destructive | App-only tools are invisible and refused to it                                                                                         |
| Fake purchase                                 | Only Apple's server decides                                                                                                            |
| One purchase shared by many accounts          | `appAccountToken` and the KV mapping                                                                                                   |
| Email address probing                         | Identical replies                                                                                                                      |
| Setup token leaked in a chat                  | Never accepted by a public tool                                                                                                        |

## 12. Delivery model

J works with small, test-first PRs that merge automatically.

|                              | `saldima`                                             | `saldima-ios`                         |
| ---------------------------- | ----------------------------------------------------- | ------------------------------------- |
| On merge                     | `ci`, then **deploys to production**                  | **Uploads a TestFlight build**        |
| Hosted CI covers             | Types, lint, unit, workerd                            | Linux tests, iOS compile, macOS tests |
| Hosted CI does **not** cover | Playwright                                            | Anything on a device                  |
| Roll back                    | Automatic if `/health` fails; otherwise revert the PR | Ship another build                    |

So in the web repo **every merged PR must be safe in production by itself**:

- New behaviour is off until its flag is on. Flags are plain `vars` in `wrangler.jsonc`,
  read in one module, default off: `APP_SIGNUP`, `APPLE_BILLING`, `ACCOUNT_DELETION`,
  `ACCOUNT_PURGE`. Local and tests turn them on. Turning one on in production is its own
  one-line PR, made only when the owner task says so.
- Database changes only add. Production can be rolled back to code that has never seen
  the new column, so old code must keep working with the new schema.
- Since Playwright is not in hosted CI, run `pnpm e2e` locally before opening a PR that
  touches pages, sign-in or billing, and paste the result in the PR.
- Do not start the next PR until the previous deploy finished and `/health` is good.
