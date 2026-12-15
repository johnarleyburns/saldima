# Environments

<!-- SPDX-License-Identifier: AGPL-3.0-only -->

As of 2026-12-14 Saldima runs two tiers, not three: **local** for all
day-to-day development and testing, and one **hosted production**
environment. The previous `dev.saldima.com` and `stage.saldima.com` hosted
tiers are retired as separate deployment targets.

| Environment | Purpose                                   | Deploy                                           |
| ----------- | ----------------------------------------- | ------------------------------------------------ |
| **local**   | All development, demos and Playwright e2e | `pnpm dev`, `pnpm e2e`                           |
| production  | Live customers                            | owner-approved `pnpm deploy:production -- --yes` |

## Local

`pnpm dev` starts `wrangler dev` with the real Workers runtime (workerd),
local Durable Objects, KV and R2 saved under `.wrangler/state`. It creates
`.dev.vars` from `.dev.vars.example` when missing. The local setup token is
`local-setup-token`; it is development-only.

`pnpm e2e` uses a separate `.wrangler/e2e-state` and port 8789, so it never
disturbs local data.

Local `wrangler dev` plus the full local Playwright e2e suite (`pnpm e2e`) is
now the real pre-production gate — there is no intermediate hosted tier to
catch what local testing misses. `ci.yml` runs the same automated guards
(typecheck, Biome/AST gates, SPDX, licence scan, actionlint, unit + coverage,
workerd runtime) on every push and PR as the local-equivalent hosted check.

## Production

The one hosted, live environment. Deploys are owner-approved only, triggered
by pushing a `v*` tag (`.github/workflows/release.yml`), never by an agent.
See `docs/ops/LAUNCH-RUNBOOK.md` for the full, step-by-step process and
what's still a stub (`wrangler.jsonc`'s `env.production` KV id, routes,
Stripe/SMTP vars).

The first time code runs on real hosted infrastructure is production itself,
right after a release deploy.
