# Saldima

<!-- SPDX-License-Identifier: AGPL-3.0-only -->

Saldima is a hosted, GnuCash-compatible accounting app: TypeScript end to end on
Cloudflare, mobile-first, with lossless `.gnucash` upload and download.

**Compatible with GnuCash.** Saldima is an independent project, not affiliated
with or endorsed by the GnuCash project.

## Status

Saldima is a real, substantially complete hosted accounting product, not an
early-stage foundation. As of this writing, the app has:

- **Lossless GnuCash XML import/export**, round-trip verified by opening a
  real Saldima export in actual desktop GnuCash (not just a unit test) — that
  check is what caught and fixed a real date-off-by-one bug (`#193`).
- **Real double-entry accounting**: accounts, transactions and splits, plus
  manual reconciliation (GnuCash's Reconcile window), void/unvoid, scheduled
  transactions and a multi-currency price database.
- **Invoicing, bills, customers and vendors** as real GnuCash business
  objects, plus receipts.
- **Six financial reports** — trial balance, balance sheet, income statement,
  cash flow statement, account summary and a transaction report — with
  GAAP-informed formatting, year-to-date defaults, and drill-down from a
  report line straight into the account register.
- A **built-in remote MCP connector** at `/mcp` (OAuth 2.1 with dynamic
  client registration) that Claude, ChatGPT or Gemini can connect to
  directly, with its own read and write tool sets and its own book
  management (`list_books`/`create_book`/`switch_book`).
- **SimpleFIN bank-linking** with a chunked, month-by-month historical
  backfill.
- A **security pass** covering login/TOTP brute-force throttling, OAuth/DCR
  hardening, an SSRF closure in the SimpleFIN link flow, CSP and nosniff
  headers, and self-service password-change, forgot-password and
  MCP-connection management — plus a follow-up pass that closed a gap
  (missing headers on signed-in book pages) the first one missed.
- **Real Stripe billing** with a webhook-driven cancellation/resubscription
  lifecycle that never deletes a book's data: access pauses, but sign-in,
  export and billing stay available, and resubscribing restores the same
  book.
- Draft Terms of Service and Privacy Policy pages (`/terms`, `/privacy`),
  filled in with the owner's real business decisions but still pending an
  actual attorney review.

The iPhone track, `johnarleyburns/saldima-ios`, existed and reached its own
early milestones, but it was deprecated on 2026-12-05; development is web and
MCP only now (see that repo's own README for the exact wording). Don't confuse
it with `johnarleyburns/saldima-mcp`, a separate, file-based MCP server over
local `.gnucash` files — the MCP connector described above is this repo's own
`/mcp` endpoint, not that project.

- Checked-in spec, design and go-to-market: [`docs/spec/`](docs/spec/)
- Agent contract and stack: [`CLAUDE.md`](CLAUDE.md)
- Phase plans: [`docs/plans/`](docs/plans/) — `P0.md`'s checklist and exit
  criteria, `P1.md` (signup/accounts), `P2.md` (book formats, templates,
  localisation). `docs/plans/STATUS.md` is a cross-repo snapshot dated
  2026-11-28; it predates most of what's listed above and is due a refresh.
- Contributions: [`CONTRIBUTING.md`](CONTRIBUTING.md), [`CLA.md`](CLA.md)

## Development

Requires Node 22+ and pnpm 11+.

```sh
pnpm install
cp .dev.vars.example .dev.vars   # local-only master key and setup token
pnpm typecheck
pnpm lint
pnpm test:unit
```

`pnpm dev` starts the local Workers runtime at `http://alice.localhost:8787`
and `http://bob.localhost:8787`.

Deployments use the same script. Local development plus the full local e2e
suite is the real pre-production gate; production is the only hosted
environment, and only the owner deploys it:

```sh
pnpm deploy:production  # owner approval required: -- --yes
pnpm e2e                # Playwright setup/login journey on an isolated local state
```

## Encryption

Books are encrypted at rest in R2: each saved version is gzip'd then
AES-256-GCM-encrypted (key derived from a Worker-held `MASTER_KEY` plus the
tenant). The server decrypts a book only while actively serving a request
for it, in the tenant's `Book` Durable Object. **This is explicitly not
zero-knowledge** — the key is server-held, not derived from anything the
user holds, so Saldima's own server code can read a book's contents. The
separate, already-shipped zero-knowledge vault (passphrase- and
recovery-code-derived keys, client-side encryption, opt-in) is the actual
zero-knowledge path today, and it is backup/verify only, not live editing —
see [`docs/plans/P0.md`](docs/plans/P0.md#risks-and-open-questions) for what
Milestone 1 shipped and what Milestone 2+ (live client-side editing) does
not yet cover. Don't conflate the two: most of the app still runs on
server-held-key storage, not the vault.

The decrypted book lives in the `Book` Durable Object's memory
(`BookXmlStore`) only while that DO instance is active. It is cleared
explicitly on logout, and by an idle-eviction alarm that clears it after
150 seconds (2.5 minutes) without a request — a concrete, owned bound,
rather than leaning only on Cloudflare's own incidental DO eviction
(observed in the 70-140s range of inactivity). Both bring the decrypted
book's in-memory lifetime back to roughly "while someone is actively using
it," not "until the platform happens to reclaim the instance."

Be honest about what that buys you: this JavaScript/V8 runtime has no
manual memory control and immutable, garbage-collected strings, so there
is no true secure erasure here — "cleared" means the reference is dropped
and the memory becomes eligible for garbage collection, not that it is
zeroed out on command. The real, deliverable property is minimizing how
long and how widely decrypted data stays _reachable_, not erasing it from
memory; we say that plainly rather than promise more than the runtime can
give.

Per-book encryption keys (envelope encryption, replacing today's single
`MASTER_KEY` root secret) have been researched but are **not implemented**.
`MASTER_KEY`-derived decryption, as described above, is what runs today.

## Book size and scaling

Every open book's parsed representation lives in its `Book` Durable Object's
memory for the DO's lifetime (see `BookXmlStore` above), bounded by a
128MB hard ceiling per DO. `packages/gnucash/src/memory-budget.ts` holds
the current real, measured cap on how large a book can be imported and
served — see that file and [`CLAUDE.md`](CLAUDE.md) for the current number
and how it was measured.

`GncXmlDocument` itself is a compact, columnar, typed-array-backed
structure — guid/string/money interning, dense per-row tables for
accounts/commodities/transactions/splits, plus a date index and a
per-account balance index — not a generic DOM parse tree. Just as
importantly, every page that used to scan the whole book now reads only
the slice it actually needs, through that date index, a per-account
index, an O(log n) balance lookup, or a non-materializing predicate
scan: the register (Journal, date/account-scoped), the Transaction
Report and the general-ledger export (one date range, every account),
the Cash Flow Statement (same date range, plus each cash account's own
balance checkpoint for the opening figure), one account's own QIF/CSV
register export, its Reconcile window and its bank-import
duplicate-detection check (all three: that account's full history, no
date bound), the receipts list (every transaction with a receipt
attached) and the MCP connector's `complete_statement_reconciliation`
tool (one statement's tagged transactions, plus its account's balance as
of one date) — never the whole book a second time on top of what's
already resident. Real measured numbers (the same
`gronewald-gl-full.gnucash` fixture, 102,429 transactions) for what used
to be a whole-book `document.transactions()` scan on every one of those
page views: the Journal went from +138 MB to +0.3 MB per view; the
QIF/CSV register export, the Reconcile window and bank-import duplicate
detection each went from +138 MB to +0.1 MB or less for one account; the
receipts list and `complete_statement_reconciliation` each went from
+138 MB to under +0.3 MB; the Transaction Report/general-ledger export
and the Cash Flow Statement went from +88 MB/+65 MB to +56 MB/+33 MB for
one realistic fiscal year — smaller wins there because that one-year
window still covers roughly half of this particular fixture's two-year
span, not because the scoped query itself is less effective.

That still leaves the underlying parsed representation itself: a
sufficiently large, long-lived book's compact form can still exceed the
128MB ceiling on its own, however much smaller it now is than the DOM
tree it replaced (`memory-budget.ts`'s header has the real before/after
numbers — roughly 2.4-3.6x less retained memory per byte of XML,
depending on whether V8's separately-tracked "external" memory is
counted alongside the regular heap).
The only path to a genuinely unlimited book size regardless of how
compact that representation gets is a streaming _importer_ — never
holding a whole uploaded file in memory at once during import/save, which
is unrelated to and unchanged by the compact-representation work above.
That is a substantial, separate piece of work (the import/save path, not
the already-converted read paths), not yet built, and is tracked here as
a known future enhancement rather than something planned for the near
term.

## Licence

`AGPL-3.0-only`. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). Copyright is
retained by John Arley Burns; outside contributions are accepted under the CLA.
