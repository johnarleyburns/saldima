// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { openSqliteDatabase } from "./sqlite-engine.ts";

// Its own file so the engine starts uninitialised: `sqlite-engine.ts` keeps
// one sql.js start per isolate.
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

describe("openSqliteDatabase engine start", () => {
  it("rejects, rather than hanging, when the .wasm module is not sql.js's", async () => {
    const bytes = new Uint8Array(
      await readFile(
        new URL("../../../fixtures/books/oracle-mini.sqlite.gnucash", import.meta.url),
      ),
    );
    await expect(
      openSqliteDatabase(bytes, new WebAssembly.Module(EMPTY_WASM)),
    ).rejects.toThrow();
  });
});
