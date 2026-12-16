// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import { BookFormatError } from "./book-file.ts";
import { openSqliteDatabase } from "./sqlite-engine.ts";

const require = createRequire(import.meta.url);

async function wasm(): Promise<WebAssembly.Module> {
  return new WebAssembly.Module(
    await readFile(require.resolve("sql.js/dist/sql-wasm.wasm")),
  );
}

async function fixture(name: string): Promise<Uint8Array> {
  return new Uint8Array(
    await readFile(new URL(`../../../fixtures/books/${name}`, import.meta.url)),
  );
}

describe("openSqliteDatabase", () => {
  it("reads a real GnuCash SQLite book's rows, INTEGER columns as bigint", async () => {
    const database = await openSqliteDatabase(
      await fixture("oracle-mini.sqlite.gnucash"),
      await wasm(),
    );
    try {
      const accounts = database.all(
        "SELECT name, account_type, commodity_scu FROM accounts ORDER BY name",
      );
      expect(accounts.map((row) => row.name)).toEqual([
        "Assets",
        "Bank",
        "Income",
        "Root Account",
        "Salary",
        "Template Root",
      ]);
      const splits = database.all(
        "SELECT value_num, value_denom FROM splits ORDER BY value_num",
      );
      expect(splits).toEqual([
        { value_num: -250000n, value_denom: 100n },
        { value_num: 250000n, value_denom: 100n },
      ]);
    } finally {
      database.close();
    }
  });

  it("keeps 64-bit integers exact and returns REAL, TEXT, BLOB and NULL as is", async () => {
    const database = await openSqliteDatabase(
      await fixture("oracle-mini.sqlite.gnucash"),
      await wasm(),
    );
    try {
      expect(
        database.all(
          "SELECT 9223372036854775807 AS big, 0.1 AS real, 'x' AS text, x'00ff' AS blob, NULL AS empty",
        ),
      ).toEqual([
        {
          big: 9223372036854775807n,
          real: 0.1,
          text: "x",
          blob: new Uint8Array([0, 255]),
          empty: null,
        },
      ]);
    } finally {
      database.close();
    }
  });

  it("rejects bytes without the SQLite magic header", async () => {
    await expect(
      openSqliteDatabase(new TextEncoder().encode("not a book"), await wasm()),
    ).rejects.toBeInstanceOf(BookFormatError);
  });

  it("rejects a file SQLite cannot read, instead of returning an empty database", async () => {
    const bytes = await fixture("oracle-mini.sqlite.gnucash");
    const corrupt = bytes.slice(0, 4096);
    corrupt.fill(0xff, 16, 100);
    await expect(openSqliteDatabase(corrupt, await wasm())).rejects.toBeInstanceOf(
      BookFormatError,
    );
  });

  it("turns a failing query into a BookFormatError", async () => {
    const database = await openSqliteDatabase(
      await fixture("oracle-mini.sqlite.gnucash"),
      await wasm(),
    );
    try {
      expect(() => database.all("SELECT * FROM no_such_table")).toThrow(
        BookFormatError,
      );
    } finally {
      database.close();
    }
  });
});
