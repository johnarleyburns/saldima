// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `sql.js` ships no TypeScript types; `sqlite-engine.ts` declares the small
 * surface it uses and casts to it, so the default export stays opaque here.
 */
declare module "sql.js" {
  const initSqlJs: unknown;
  export default initSqlJs;
}

/** A `.wasm` import: wrangler (and workerd tests) bundle it as a compiled module. */
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
