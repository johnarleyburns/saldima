// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />

/**
 * Runtime check for `sqlite-engine.ts`'s chosen dependency (`sql.js`, SQLite
 * compiled to WebAssembly): confirms it opens a real GnuCash-written SQLite
 * book's bytes and answers real queries *inside the actual Workers runtime*
 * (workerd), not only under Node -- the same precedent as
 * `general-ledger-export.runtime.test.ts`. workerd differs from Node in
 * exactly the ways that break WASM libraries: no filesystem to load a
 * `.wasm` from, no runtime WASM compilation from bytes (which is why
 * `@sqlite.org/sqlite-wasm` was ruled out), and a `WorkerGlobalScope`
 * without `location`. The `.wasm` is imported the way a Worker gets it --
 * as a compiled `WebAssembly.Module` bundled by wrangler.
 */
import sqlWasm from "sql.js/dist/sql-wasm.wasm";
import { describe, expect, it } from "vitest";
import fixtureDataUrl from "../../../fixtures/books/oracle-mini.sqlite.gnucash?inline";
import { BookFormatError } from "./book-file.ts";
import { openSqliteDatabase } from "./sqlite-engine.ts";

function fixtureBytes(): Uint8Array {
  const base64 = fixtureDataUrl.slice(fixtureDataUrl.indexOf(",") + 1);
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

describe("sql.js in the real workerd runtime", () => {
  it("imports the .wasm as an already-compiled module", () => {
    expect(sqlWasm).toBeInstanceOf(WebAssembly.Module);
  });

  it("opens a real GnuCash SQLite book from bytes and runs real queries", async () => {
    const database = await openSqliteDatabase(fixtureBytes(), sqlWasm);
    try {
      expect(
        database.all("SELECT name, account_type FROM accounts ORDER BY name"),
      ).toEqual([
        { name: "Assets", account_type: "ASSET" },
        { name: "Bank", account_type: "BANK" },
        { name: "Income", account_type: "INCOME" },
        { name: "Root Account", account_type: "ROOT" },
        { name: "Salary", account_type: "INCOME" },
        { name: "Template Root", account_type: "ROOT" },
      ]);
      expect(
        database.all(
          "SELECT t.description, s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.guid = s.tx_guid ORDER BY s.value_num",
        ),
      ).toEqual([
        { description: "Opening deposit", value_num: -250000n, value_denom: 100n },
        { description: "Opening deposit", value_num: 250000n, value_denom: 100n },
      ]);
      expect(
        database.all("SELECT table_name FROM versions WHERE table_name = 'Gnucash'"),
      ).toHaveLength(1);
    } finally {
      database.close();
    }
  });

  it("leaves no placeholder location behind on the global scope", () => {
    expect((globalThis as { location?: unknown }).location).toBeUndefined();
  });

  it("rejects a corrupt SQLite file cleanly", async () => {
    const corrupt = fixtureBytes().slice(0, 4096);
    corrupt.fill(0xff, 16, 100);
    await expect(openSqliteDatabase(corrupt, sqlWasm)).rejects.toBeInstanceOf(
      BookFormatError,
    );
  });
});
