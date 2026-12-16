// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A committed binary book fixture, inlined by Vite as a base64 `data:` URL
 * (`vitest.runtime.config.ts`'s `assetsInclude`), since workerd tests have
 * no filesystem to read `fixtures/books/` from.
 */
declare module "*.gnucash?inline" {
  const dataUrl: string;
  export default dataUrl;
}
