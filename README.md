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

Deployments use the same script:

```sh
pnpm deploy:dev         # dev.saldima.com (also auto-deployed on main)
pnpm deploy:staging     # stage.saldima.com
pnpm deploy:production  # owner approval required: -- --yes
pnpm e2e                # Playwright setup/login journey on an isolated local state
```

## Licence

`AGPL-3.0-only`. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). Copyright is
retained by John Arley Burns; outside contributions are accepted under the CLA.
