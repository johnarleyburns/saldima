// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { gunzipSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";

import { gnucashSqliteToXml, readSqliteBookDocument } from "./sqlite-book.ts";
import { openSqliteDatabase } from "./sqlite-engine.ts";
import { serializeSqliteBook } from "./sqlite-export.ts";
import { GncXmlDocument } from "./xml-document.ts";

const require = createRequire(import.meta.url);
let wasm: WebAssembly.Module;

beforeAll(async () => {
  wasm = new WebAssembly.Module(
    await readFile(require.resolve("sql.js/dist/sql-wasm.wasm")),
  );
});

async function fixture(name: string): Promise<Uint8Array> {
  return new Uint8Array(
    await readFile(new URL(`../../../fixtures/books/${name}`, import.meta.url)),
  );
}

describe("GnuCash SQLite export", () => {
  it("round-trips the feature-rich fidelity book through SQLite", async () => {
    const xml = gunzipSync(await fixture("sqlite-fidelity.gnucash")).toString("utf8");
    const original = GncXmlDocument.parse(xml);
    const bytes = await serializeSqliteBook(original, wasm);
    const db = await openSqliteDatabase(bytes, wasm);
    let converted: string;
    try {
      converted = gnucashSqliteToXml(db);
    } finally {
      db.close();
    }
    const reparsed = await readSqliteBookDocument(bytes, wasm);

    // Accounts, transactions and reports survive exactly.
    expect(reparsed.accounts()).toEqual(original.accounts());
    expect(reparsed.transactions()).toEqual(original.transactions());
    expect(reparsed.commodities()).toEqual(original.commodities());
    expect(reparsed.prices()).toEqual(original.prices());
    expect(reparsed.scheduledTransactions()).toEqual(original.scheduledTransactions());
    expect(reparsed.budgets()).toEqual(original.budgets());
    expect(reparsed.lots()).toEqual(original.lots());
    expect(reparsed.customers()).toEqual(original.customers());
    expect(reparsed.vendors()).toEqual(original.vendors());
    expect(reparsed.employees()).toEqual(original.employees());
    expect(reparsed.jobs()).toEqual(original.jobs());
    expect(reparsed.billTerms()).toEqual(original.billTerms());
    expect(reparsed.taxTables()).toEqual(original.taxTables());
    expect(reparsed.invoices()).toEqual(original.invoices());
    expect(reparsed.bills()).toEqual(original.bills());
    for (const invoice of original.invoices()) {
      expect(reparsed.invoiceEntries(invoice.guid)).toEqual(
        original.invoiceEntries(invoice.guid),
      );
    }
    // Generic slots (including unknown KVP frames and lists) survive too.
    expect(converted).toContain("deeper/with slash");
    expect(converted).toContain("in a list");
    expect(converted).toContain("a-double");
  });

  it("exports a small freshly created book that has no template root", async () => {
    const doc = GncXmlDocument.parse(
      `<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:book="http://www.gnucash.org/XML/book" xmlns:act="http://www.gnucash.org/XML/act" xmlns:cmdty="http://www.gnucash.org/XML/cmdty">
<gnc:book version="2.0.0">
<book:id type="guid">11111111111111111111111111111111</book:id>
<gnc:commodity version="2.0.0"><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></gnc:commodity>
<gnc:account version="2.0.0"><act:name>Root Account</act:name><act:id type="guid">22222222222222222222222222222222</act:id><act:type>ROOT</act:type></gnc:account>
<gnc:account version="2.0.0"><act:name>Checking</act:name><act:id type="guid">33333333333333333333333333333333</act:id><act:type>BANK</act:type><act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity><act:commodity-scu>100</act:commodity-scu><act:parent type="guid">22222222222222222222222222222222</act:parent></gnc:account>
</gnc:book>
</gnc-v2>`,
    );
    const bytes = await serializeSqliteBook(doc, wasm);
    const reparsed = await readSqliteBookDocument(bytes, wasm);
    expect(reparsed.accounts()).toEqual(doc.accounts());
  });
});
