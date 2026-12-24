<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Plan: web and MCP (`saldima`), phases W0 to W8

Finish this whole plan before starting `PLAN-IOS.md`. Each numbered item is one PR.
Do them in order. Tick the box in the same PR that completes it.

## Rules for every PR

1. Branch from fresh `main`. Write the named test first and see it fail for the
   stated reason. Paste that failure in the PR body.
2. Smallest change that passes. Do not reformat or split `book.ts`; put new logic in
   new modules and keep `book.ts` changes to wiring.
3. Before pushing:
   `pnpm typecheck && pnpm lint && pnpm check:spdx && pnpm check:docs && pnpm test:unit && pnpm test:runtime`
4. GitHub runs the browser tests on every PR. PRs marked **E2E** must add or change one.
5. `gh pr create`, then `gh pr merge --auto --squash --delete-branch`.
6. Merging deploys. Wait for it: `gh run watch` on `deploy-production`, then
   `curl -fsS https://www.saldima.com/health`. Only then start the next PR.
7. Never turn on a production flag, deploy by hand, or touch secrets, unless the
   owner asks in that conversation.
8. If a test or instruction here conflicts with the code, stop and write it under
   "Open questions" at the bottom. Do not guess.

Tests use disposable tenants only. Never a real or production book.

---

## W0. Groundwork

- [x] **W0.1 Adopt the plan.** Update `CLAUDE.md`: add `docs/companion/SPEC.md` as source
      of truth item 2 for the companion, MCP and app sign-in; replace every `/api/v1`
      statement with "MCP is the only app interface"; replace hard limit 5's `/api/v1`
      wording. Mark `/api/v1` as superseded in `docs/spec/DESIGN.md` and
      `docs/plans/mobile-parity.md`.
      _Test:_ extend `scripts/docs-parity.test.ts`: `CLAUDE.md` links the spec and has no
      live `/api/v1` instruction.
- [x] **W0.2 One tool count.** About 38 places hard-code 176. Keep one explicit
      expected number in `mcp-tools.test.ts`; make the `release-parity-*` tests check the
      names they care about. Change no behaviour.
      _Test:_ the existing suite, plus the docs-parity test still comparing each document
      with the real count.
- [x] **W0.3 Structured results.** In `mcpDispatch`, add `structuredContent` when the
      value is a plain object. Keep the text block byte for byte.
      _Test:_ `mcp-tools.runtime.test.ts`: `list_books` returns `structuredContent` equal to
      the parsed text, for both the legacy and the 2026-07-28 request styles.
- [x] **W0.4 Registries, errors and flags.** New `mcp-app-tools.ts`
      (`APP_TOOL_DEFINITIONS`, empty), `mcp-errors.ts` (`ToolError` with the contract's
      codes) and `feature-flags.ts` (the four flags, default off, only `"on"` enables).
      Unknown failures become `internal` with a generic message.
      _Test:_ flag parsing; a `ToolError` produces the exact error shape; an ordinary throw
      leaks nothing.
- [x] **W0.5 Contract test.** `packages/testkit/src/companion-contract.ts` loads
      `docs/companion/contract/tools.v1.json`. `expectMatchesContract(name, result)`
      validates against `outputSchema`. Use an MIT-licensed validator as a dev dependency.
      _Test:_ every example in the file validates; a broken example fails.

## W1. Ready for the directories

- [x] **W1.1 Create-account link. E2E.** `renderLoginPage` gains "New to Saldima?
      Create an account", linking to `https://saldima.com/signup` for now. Add `mcp`, `ios`,
      `apple`, `auth`, `static`, `demo`, `reviewer-demo` to `RESERVED_NAMES`. Today someone
      could sign up as `mcp` and pay for an unreachable book.
      _Test:_ the page has the link; `validateName("mcp")` returns the reserved message.
- [x] **W1.2 Say that no money moves.** Reword `pay_invoice`, `pay_bill`,
      `record_prepayment`, `refund_prepayment`, `apply_credit` and
      `record_interest_payment`: each "records" an entry and "does not move money". Match in
      `marketplace/openai/saldima/plugin.json`.
      _Test:_ those descriptions contain "does not move money".

**Owner gate O1:** submit to both directories. Work continues without waiting.

## W2. The review queue

This fixes a live data-loss bug. Do not reorder it behind anything else.

- [x] **W2.1 Table and module.** `data-access/pending-bank.ts` with the schema in spec
      5.2 and pure functions: `upsertFetched`, `listPending`, `resolve`, `restore`,
      `countByLink`. Create the table in `migrate()`.
      _Test:_ upserting twice adds nothing; a skipped or imported row is never reopened by
      an upsert.
- [x] **W2.2 Sync fills the queue. E2E.** `stageBankLinkSync` and the backfill step
      upsert every fetched row, then build the web batch from **all** pending rows of that
      link. Cancelling a review leaves the rows pending.
      _Test first:_ copy `docs/companion/snippets/pending-bank.runtime.test.ts.txt` to
      `packages/testkit/src/runtime/pending-bank.runtime.test.ts`. It fails today on its
      last line. Existing bank-link tests must stay green; if one asserts a row count that
      now correctly includes earlier pending rows, change it and explain why in the PR.
- [x] **W2.3 Commit tags and resolves.** The web commit calls
      `setTransactionSimplefinId` with the row's reference and marks the row `imported`.
      Rows left out as possible duplicates stay pending. A fetched id already in the book
      becomes `matched`.
      _Test:_ import, then sync the same id again: nothing pending, no second transaction.
      Round-trip the book through export and import, sync again: still nothing.
- [x] **W2.4 Recovery sweep.** Add nullable `queue_started_at` to `gcw_bank_links`. When
      it is null, the first sync looks back 90 days, then sets it.
      _Test:_ a link last synced yesterday, with a bank transaction from 40 days ago that is
      not in the book: it appears. The next sync asks for the normal window.
- [x] **W2.5 Read and sync tools.** `list_bank_links`, `sync_bank_links`,
      `list_pending_bank_transactions`. Extract the shared sync code so the web route and
      the tool call the same function. 15-minute throttle on success only.
      _Test:_ contract match for each; one failing bank does not stop the others; a sync
      within 15 minutes makes no request; a failed sync can be retried at once.
- [x] **W2.6 Commit tool.** `commit_pending_bank_transactions` through `mcpWrite`, in one
      save. Validate every item before writing any.
      _Test:_ import, match, skip and restore; a bad third item leaves all rows and the book
      untouched; a repeat answers `already_done`; matching a different amount is a
      `conflict`; `dry_run` changes nothing.

## W3. Overview, activity and receipts

- [x] **W3.1 `get_overview`.** Pure builder in `mcp-companion.ts` using
      `accountSummaryFromTotals` and the balance index, never a full split scan.
      _Test:_ contract match; totals equal `balance_sheet` for the small-business fixture;
      a foreign account with no price sets `complete: false`; the large Gronewald fixture
      still answers.
- [x] **W3.2 `get_account_activity`.** Newest first, running balance, cursor on
      `(date, guid)`.
      _Test:_ walking all pages gives every split once; the first running balance equals the
      account balance; two transactions on one day keep a stable order; a new transaction
      added between pages causes no repeats.
- [x] **W3.3 `get_transaction` and `get_receipt`.** Freeze and publish the first. The
      second returns an MCP image block. A `docLink` not starting `receipts/` is `not_found`.
      _Test:_ contract match; a link such as `../` or an `https` address reads nothing.
- [x] **W3.4 `create_receipt`.** App registry. Move the posting code out of
      `createReceiptExpense` so the web form shares it. Add `gcw_idempotency` with 24-hour
      expiry.
      _Test:_ same key twice posts once; PNG bytes labelled JPEG are rejected; over 4 MiB is
      `too_large`; a placeholder account is refused; a failed save deletes the image;
      `dry_run` returns a possible match.
- [x] **W3.5 `attach_receipt`.**
      _Test:_ attaches; a second attach is a `conflict`; `replace` deletes the old image.
- [x] **W3.6 Bank connection tools.** `claim_simplefin_token`, `create_bank_link`,
      `delete_bank_link`. The bank account name comes from the stored connection, not the
      caller.
      _Test:_ a reused token is `bank_token_used`; the token never appears in logs or the
      audit row; a non-BANK account is refused; unlinking discards its pending rows and
      keeps imported transactions.

Until W4.3 nothing can call the app tools except tests, which use the DO directly.

## W4. The first-party client

- [x] **W4.1 Associated domain. E2E.** On `saldima.com` and `www`, serve
      `/.well-known/apple-app-site-association` as `application/json`, no redirect, with
      `webcredentials.apps` = `["<TEAM_ID>.guru.parso.saldima"]` from var `APPLE_TEAM_ID`.
      404 when unset. Register it **before** the `/.well-known/*` gateway-only route. Add
      `/ios/callback`: a static "Return to the Saldima app" page that echoes nothing.
      _Test:_ content type, body, no redirect on both hosts; the callback page never prints
      its query.
- [x] **W4.2 Fixed client. E2E.** `gatewayClient("saldima-ios")` returns a constant with
      the exact redirect. After sign-in it skips `renderConsent` and issues the code. Local
      development may add `http://127.0.0.1:4321/callback`, only when `ENVIRONMENT` is
      `local`.
      _Test:_ another redirect, a trailing slash or an extra query is refused; no consent
      page for this client; still a consent page for others; missing PKCE is refused.
- [x] **W4.3 App-tool gate.** Work out first-party from the token row's `client_id`.
      `tools/list` adds the app registry; `tools/call` enforces `app_only`.
      _Test:_ an ordinary client neither sees nor can call `create_receipt`; the first-party
      client can; a client that registers the name "Saldima for iPhone" cannot.
- [x] **W4.4 Refresh policy.** Spec 7.2. Add nullable `family_id` and `superseded_at` to
      `gcw_oauth_tokens`. Other clients keep today's behaviour exactly.
      _Test:_ lost reply then retry works; retry after the new token was used revokes the
      family; 90-day window with no 180-day limit; the existing ceiling tests are unchanged.
- [x] **W4.5 `POST /oauth/revoke`.** Always 200, revokes the family, and is advertised in
      the server metadata.
      _Test:_ both tokens stop working; an unknown token still gets 200.

## W5. Passkeys and sign-up

- [x] **W5.1 WebAuthn module.** `webauthn.ts`: challenge mint and check, registration and
      assertion verification, DER to raw. No new runtime dependency.
      _Test:_ sign real assertions in the test with WebCrypto keys. Reject wrong origin, RP
      id, type, expired or altered challenge, missing UV, bad signature, stale counter.
- [x] **W5.2 Add a passkey in Settings. E2E.** `gcw_passkeys`, `gcw_used_challenges`, the
      `passkey:` KV map, `src/client/passkey.ts` in `build-client.mjs`, Settings, Security:
      add, name, remove. An account must keep at least one way to sign in.
      _Test:_ Playwright's virtual authenticator adds one; removing the last way is refused.
- [x] **W5.3 Passkey sign-in on the gateway. E2E.** "Continue with a passkey" first,
      password form below.
      _Test:_ the virtual authenticator completes a full OAuth flow; a challenge used twice
      fails; the failure messages reveal nothing.
- [x] **W5.4 Passkey sign-in on the website. E2E.** On `/signin`, using the existing
      one-time handoff to the book host.
      _Test:_ lands signed in on Accounts with no TOTP step.
- [x] **W5.5 Email codes.** `data-access/email-codes.ts`: hashed codes, limits from spec 7.4. Give the
      gateway the SMTP settings.
      _Test:_ expiry, five tries, send limits, identical replies for known and unknown
      addresses. Use the manual clock.
- [x] **W5.6 Two billing sources.** Comes before sign-up, because an account without a billing row
      is free. `gcw_billing_apple` table, `apple-billing.ts` pure rules, `hasAccess(stripe, apple)`,
      used by `billingGate`. Apply the first-party gate from spec 8.3.
      _Test:_ the full table of both sources; no rows means ungated; an existing Stripe
      customer is unaffected; a lapsed first-party client can refresh its token, call exempt
      tools and nothing else; a lapsed third-party client still gets 402.
- [x] **W5.7 Hosted sign-up, behind `APP_SIGNUP`. E2E.** The three steps in the mockups,
      `/internal/app-signup`, derived book address, the gateway's own tenant row, then resume
      OAuth. `screen_hint=signup` opens it directly. **Writes the `pending` Apple row**
      before anything else can use the account. Point W1.1's link at it when the flag is on.
      _Test:_ end to end to a working token; the new account is refused
      `subscription_required`; a retry after a crash at each step leaves one tenant; a name
      collision picks another address; the KV-lag case (fake KV returns null after a write)
      still works.
- [x] **W5.8 Lost passkey. E2E.** Spec 7.3.
      _Test:_ recovery revokes old sessions and tokens and sends the notice; a TOTP account
      is not recovered by email alone.

## W6. Apple subscriptions (server side)

- [x] **W6.1 App Store client.** `app-store-api.ts`: ES256 JWT with WebCrypto, production
      then sandbox on `4040010`, timeouts. Secrets `APPLE_IAP_KEY`, `APPLE_IAP_KEY_ID`,
      `APPLE_IAP_ISSUER_ID`. Add `FakeAppStore` to the testkit.
      _Test:_ verify the JWT with the public key; fallback order; 401, 429, 5xx and timeout
      become `apple_unreachable`; wrong bundle or product is `purchase_not_found`.
- [x] **W6.2 `get_subscription` and `redeem_app_store_purchase`,** behind `APPLE_BILLING`.
      _Test:_ unlocks; token mismatch gives `purchase_belongs_elsewhere`; takeover works when
      the old owner was deleted; redeeming twice is harmless.
- [x] **W6.3 `/apple/notifications`.**
      _Test:_ renewal, expiry, refund and grace update access from Apple's answer, not from
      the body; a forged body changes nothing; an unknown id is 200; repeats are limited.
- [x] **W6.4 Settings shows who bills you. E2E.** Apple customers see "Billed by Apple" with
      a link to Apple's subscription page, never Stripe's portal. Block starting a second
      subscription while one is active.
      _Test:_ both cases.

## W7. Export and deletion

- [x] **W7.1 `create_export_link`.** Token hashed, single use, five minutes, works unpaid.
      _Test:_ second use is 404; expired is 404; the file opens and round-trips.
- [x] **W7.2 Delete request, behind `ACCOUNT_DELETION`. E2E.** The tool plus Settings,
      Delete account. Lock, revoke, email with undo, cancel Stripe.
      _Test:_ every old token and session fails; undo within seven days restores sign-in; the
      Stripe failure path retries and does not block the lock.
- [x] **W7.3 Purge, behind `ACCOUNT_PURGE`.** In the daily cron.
      _Test:_ before seven days nothing is deleted; after, no key with the tenant id remains
      in primary, backups or KV; **a second tenant is byte for byte untouched**; a crash after
      each step then a re-run finishes; an undone request is never purged.
- [x] **W7.4 `saldima-eraser` Worker.** `apps/eraser/`, its own Wrangler config, archive
      bucket and the deletion records only, daily cron. Add its deploy job; the owner runs the
      first deploy.
      _Test:_ deletes only the listed account's prefix; refuses a storage id that is not
      64 hex (see SPEC section 9), an empty id, and a record younger than seven days.
- [x] **W7.5 Words match behaviour.** Privacy, terms, README backup policy, website
      `#backups` and FAQ, and the `CLAUDE.md` rule that data is never deleted.
      The public pages follow `ACCOUNT_DELETION`, so they never promise
      what is switched off.
      _Test:_ with the flag on, the privacy page no longer says there is no self-service deletion.

## W8. Prove it and freeze it

- [x] **W8.1 Simulated app. E2E.** `e2e/companion.spec.ts` acts as the phone over real HTTP:
      sign up with a virtual passkey, get refused, redeem with the fake App Store, overview,
      connect the fake bank, sync, import, match, skip, receipt, attach, activity, lose a
      refresh reply and recover, export, delete. It validates every reply against the contract.
- [x] **W8.2 Freeze.** `pnpm companion:contract` writes `fixtures/companion/contract.json`
      and one recorded reply per tool, from the real code. CI fails if they change without a
      bump. No tag: the iPhone repo pins the commit it was
      built from, and `contractVersion` in the file says which contract it is.
      _Test:_ regenerating is a no-op; removing a field fails.
- [x] **W8.3 Final docs and listing.** Tool counts, `STATUS.md`, `MCP-GTM.md`, guide page.
      Remove "does not connect to banks" from the plugin listing and describe read-only bank
      sync. Rebuild the ZIP instructions.

## Gate G-WEB: web is finished

- [ ] Every box above is ticked and production is healthy.
- [ ] Production flags are on for `APP_SIGNUP`, `APPLE_BILLING` and `ACCOUNT_DELETION`
      (owner tasks O3 to O6). `ACCOUNT_PURGE` is on, or J chose to wait.
- [ ] J signed in to ChatGPT or Claude with a passkey against his own book.
- [x] `fixtures/companion/` is on `main` (merged in #348, commit `744907b`).
- [ ] "Open questions" is empty.

## Open questions

None yet. Agents add them here with the task number.
