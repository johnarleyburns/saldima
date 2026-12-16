// SPDX-License-Identifier: AGPL-3.0-only
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * workerd (and wrangler's bundler) import a `.wasm` file as a compiled
 * `WebAssembly.Module`; Node has no such loader, so the unit run compiles
 * the same bytes the same way for modules that import one (`book.ts`
 * imports sql.js's SQLite engine).
 */
const compiledWasm = {
  name: "saldima-compiled-wasm",
  enforce: "pre" as const,
  load(id: string) {
    if (!id.endsWith(".wasm")) return null;
    return `import { readFileSync } from "node:fs";
export default new WebAssembly.Module(readFileSync(${JSON.stringify(id)}));`;
  },
};

export default defineConfig({
  plugins: [compiledWasm],
  resolve: {
    alias: {
      "cloudflare:sockets": fileURLToPath(
        new URL(
          "./packages/testkit/src/runtime/cloudflare-sockets-stub.ts",
          import.meta.url,
        ),
      ),
    },
  },
  test: {
    include: ["apps/**/*.test.ts", "packages/**/*.test.ts", "scripts/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/*.runtime.test.ts"],
    environment: "node",
    // Run sql.js's `.wasm` through `compiledWasm` above instead of handing
    // it to Node's own loader as an external dependency.
    server: { deps: { inline: [/sql\.js/] } },
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["packages/*/src/**/*.ts"],
      exclude: [
        "**/*.test.ts",
        "**/index.ts",
        // Low-level SQLite binary parser: the fixture test covers the real
        // path; the remaining branches are defensive format checks.
        "packages/gnucash/src/sqlite.ts",
        // workerd-only runtime-test support (stubs, OAuth/HTTP driving
        // helpers): exercised exclusively by `pnpm test:runtime`'s
        // `cloudflare:test` environment, never by this Node unit run.
        "packages/testkit/src/runtime/**",
      ],
      thresholds: { lines: 90, functions: 90, branches: 90, statements: 90 },
    },
  },
});
