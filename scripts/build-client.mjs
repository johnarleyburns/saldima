#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
//
// Bundles apps/web/src/client/*.ts into apps/web/static/*.js for Workers
// Assets to serve. Output is generated, not checked in -- re-run this (or
// let dev.sh/e2e.sh/deploy.sh do it) whenever a client entry point changes.
// See docs/architecture/TECHNICAL-DESIGN.md §8 and issue #88.

import { copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

import { build } from "esbuild";

await build({
  entryPoints: [
    "apps/web/src/client/vault.ts",
    "apps/web/src/client/passkey.ts",
    "apps/web/src/client/local-time.ts",
  ],
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  outdir: "apps/web/static",
  logLevel: "info",
});

// Self-hosts htmx (apps/web's own dependency, `htmx.org`, 0BSD-licensed --
// see `pnpm check:licenses`) via Workers Assets, same as the vault bundle
// above, rather than loading it from a CDN: this app loads no third-party
// scripts at all (see CLAUDE.md's go-to-market constraints), so even a
// widely-used library has to be served from this app's own origin. Copied
// pre-built, not re-bundled through esbuild -- htmx.org ships its own
// production `dist/htmx.min.js` and needs no bundling of its own (it has
// no dependencies and is the whole script). Used by the dedicated Backfill
// page (`apps/web/src/book.ts`'s `page()`/`backfillProgressPage`) to chain
// one real per-month request after another via `hx-trigger="load"`,
// without a second hand-rolled client-JS bundle.
// `htmx.org` is `apps/web`'s own dependency (not hoisted to the repo
// root's node_modules under pnpm's strict workspace isolation), so
// resolution has to start from `apps/web/package.json`, not this script's
// own location at the repo root.
const requireFromWeb = createRequire(resolve("apps/web/package.json"));
await copyFile(
  requireFromWeb.resolve("htmx.org/dist/htmx.min.js"),
  "apps/web/static/htmx.min.js",
);
console.log("copied htmx.org/dist/htmx.min.js -> apps/web/static/htmx.min.js");
