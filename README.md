# Saldima

<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# ⚠️ DEPRECATED

**This track (web) is deprecated as of 2026-12-02.** The hosted web app and
`saldima.com` are being taken offline while development focuses on the iOS
track. See `johnarleyburns/saldima-ios` for current, active development.

Saldima is a hosted, GnuCash-compatible accounting app: TypeScript end to end on
Cloudflare, mobile-first, with lossless `.gnucash` upload and download.

**Compatible with GnuCash.** Saldima is an independent project, not affiliated
with or endorsed by the GnuCash project.

## Status

Phase **P0 (Foundations)**. The web track lives here; the iPhone track lives in
[`johnarleyburns/saldima-ios`](https://github.com/johnarleyburns/saldima-ios).

- Checked-in spec, design and go-to-market: [`docs/spec/`](docs/spec/)
- Agent contract and stack: [`CLAUDE.md`](CLAUDE.md)
- P0 checklist and exit criteria: [`docs/plans/P0.md`](docs/plans/P0.md)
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

## Licence

`AGPL-3.0-only`. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). Copyright is
retained by John Arley Burns; outside contributions are accepted under the CLA.
