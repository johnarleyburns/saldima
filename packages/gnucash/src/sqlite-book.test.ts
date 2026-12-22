// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { gunzipSync } from "node:zlib";
import initSqlJs from "sql.js";
import { beforeAll, describe, expect, it } from "vitest";

import {
  BookFormatError,
  BookTooLargeError,
  parseXml,
  utf8ByteLength,
  type XmlNode,
} from "./book-file.ts";
import {
  formatKvpDouble,
  gnucashSqliteToXml,
  readSqliteBookDocument,
} from "./sqlite-book.ts";
import { openSqliteDatabase } from "./sqlite-engine.ts";
import { GncXmlDocument, readBookDocument } from "./xml-document.ts";

const require = createRequire(import.meta.url);

interface ScratchDatabase {
  exec(sql: string): void;
  export(): Uint8Array;
  close(): void;
}
type ScratchSqlJs = { Database: new (data?: Uint8Array) => ScratchDatabase };

let wasm: WebAssembly.Module;
let scratch: ScratchSqlJs;
/** The GnuCash-written SQLite book (GnuCash 5.5 saved it; see fixtures/books/README.md). */
let sqliteBook: Uint8Array;
/** The same book as GnuCash XML, before it was saved as SQLite: the truth. */
let truthXml: string;
/** GnuCash's own SQLite -> XML conversion of `sqliteBook`. */
let oracleXml: string;

async function fixture(name: string): Promise<Uint8Array> {
  return new Uint8Array(
    await readFile(new URL(`../../../fixtures/books/${name}`, import.meta.url)),
  );
}

beforeAll(async () => {
  wasm = new WebAssembly.Module(
    await readFile(require.resolve("sql.js/dist/sql-wasm.wasm")),
  );
  scratch = await (initSqlJs as unknown as () => Promise<ScratchSqlJs>)();
  sqliteBook = await fixture("sqlite-fidelity.sqlite.gnucash");
  truthXml = gunzipSync(await fixture("sqlite-fidelity.gnucash")).toString("utf8");
  oracleXml = gunzipSync(await fixture("sqlite-fidelity.oracle.gnucash")).toString(
    "utf8",
  );
});

/** The fixture with `sql` applied: how each edge case below is built. */
function mutated(sql: string, base: Uint8Array = sqliteBook): Uint8Array {
  const database = new scratch.Database(base);
  try {
    database.exec(sql);
    return database.export();
  } finally {
    database.close();
  }
}

async function convert(bytes: Uint8Array): Promise<string> {
  const database = await openSqliteDatabase(bytes, wasm);
  try {
    return gnucashSqliteToXml(database);
  } finally {
    database.close();
  }
}

async function refusal(bytes: Uint8Array): Promise<string> {
  const error = await convert(bytes).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(BookFormatError);
  return (error as Error).message;
}

/**
 * Order-insensitive where GnuCash's own order is hash/sort-dependent (the
 * book's top-level objects and the price list), whitespace-insensitive
 * everywhere -- otherwise exact.
 */
function canonical(
  xml: string,
  drop: (node: XmlNode) => boolean = () => false,
): string {
  const render = (node: XmlNode, depth: number): string => {
    const attributes = Object.entries(node.attributes)
      .filter(([key]) => !key.startsWith("xmlns"))
      .map(([key, value]) => ` ${key}="${value}"`)
      .join("");
    const kids = node.children
      .filter((child) => !drop(child))
      .map((child) => render(child, depth + 1));
    if (["gnc:book", "gnc:pricedb", "gnc:template-transactions"].includes(node.name))
      kids.sort();
    const text = node.children.length === 0 ? node.text.trim() : "";
    return [`${"  ".repeat(depth)}<${node.name}${attributes}>${text}`, ...kids].join(
      "\n",
    );
  };
  return render(parseXml(xml), 0);
}

const slotKey = (node: XmlNode): string =>
  node.children.find((child) => child.name === "slot:key")?.text ?? "";

const ACCOUNTS = {
  assets: "1f190c8e33fb43a5bf8ffb8466f2b7be",
  checking: "07aa90d7739245edb10c933f635d95cb",
  euroSavings: "40b4e395e4534999a219b9230107a490",
  brokerage: "97473e2955a742ff9da5a1f2044e7d05",
  oldSavings: "6adb9dd359d24aeb9180e84ee3ac44f2",
  sales: "e3cd074731414f0d912165ffc0b8f74d",
  groceries: "05725eff89c74d088966f5abaf687a2b",
  rent: "0bf92cc5de994e20a036a76ffabfcb87",
  receivable: "73c3f853fba74363afa5212ab910f302",
  payable: "4ddfda6d88a8423e8d78821ad4f0d65f",
};

describe("GnuCash SQLite books read as the XML GnuCash itself writes", () => {
  it("matches the book as it was before GnuCash saved it as SQLite", async () => {
    // The one difference is real data: GnuCash's SQLite backend records the
    // "ISO-8601 date strings" feature flag in the book's own KVP.
    const features = (node: XmlNode): boolean =>
      node.name === "slot" && slotKey(node) === "features";
    expect(canonical(await convert(sqliteBook), features)).toBe(canonical(truthXml));
  });

  it("matches GnuCash's own SQLite-to-XML conversion, apart from GnuCash's load artefacts", async () => {
    // Opening a SQLite book, GnuCash (a) recounts billing-term and tax-table
    // refcounts on top of the stored ones and (b) stamps every unposted
    // invoice with a 1970 posted date. Neither is in the file; the XML
    // backend scrubs refcounts on load anyway.
    const artefact = (node: XmlNode): boolean =>
      node.name.endsWith(":refcount") ||
      (node.name === "invoice:posted" &&
        node.children[0]?.text.startsWith("1970-01-01 00:00:00") === true);
    expect(canonical(await convert(sqliteBook), artefact)).toBe(
      canonical(oracleXml, artefact),
    );
    // ...and the refcounts are the stored ones, which the truth has too.
    expect(await convert(sqliteBook)).toContain(
      "<taxtable:refcount>2</taxtable:refcount>",
    );
  });

  it("reads every kind of data item by item", async () => {
    const document = await readSqliteBookDocument(sqliteBook, wasm);

    expect(document.commodities()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          space: "NASDAQ",
          id: "ACME",
          name: "Acme & Sons <Ltd>",
          fraction: 10000,
        }),
        expect.objectContaining({
          space: "CURRENCY",
          id: "EUR",
          name: null,
          fraction: null,
        }),
      ]),
    );
    expect(document.account(ACCOUNTS.checking)).toMatchObject({
      name: "Checking éè & <co>",
      type: "BANK",
      code: "1010",
      parentGuid: ACCOUNTS.assets,
      commodity: { space: "CURRENCY", id: "USD" },
      commodityScu: 100,
    });
    expect(document.account(ACCOUNTS.assets)).toMatchObject({
      description: "Everything we own",
      placeholder: true,
      hidden: false,
    });
    expect(document.account(ACCOUNTS.oldSavings)?.hidden).toBe(true);
    expect(document.account(ACCOUNTS.brokerage)).toMatchObject({
      type: "STOCK",
      commodity: { space: "NASDAQ", id: "ACME" },
      commodityScu: 1000,
    });
    expect(document.account(ACCOUNTS.sales)).toMatchObject({
      taxRelated: true,
      taxUsCode: "N293",
    });
    expect(document.account(ACCOUNTS.euroSavings)?.commodity).toEqual({
      space: "CURRENCY",
      id: "EUR",
    });

    const payroll = document.transaction("4f50d8a4646e440fa27769b9a3e5477b");
    expect(payroll).toMatchObject({
      num: "DEP-77",
      description: 'Payroll "January" <net>',
      datePosted: "2025-01-05 10:59:00 +0000",
    });
    expect(payroll?.splits[0]).toMatchObject({
      memo: "January pay",
      action: "Deposit",
      reconcileState: "y",
      reconcileDate: "2025-01-31 10:59:00 +0000",
      value: { num: 400000n, denom: 100n },
    });
    expect(
      document.transaction("3b1c09bfbca84ce39f2360b6228f6813")?.splits[0],
    ).toMatchObject({
      accountGuid: ACCOUNTS.brokerage,
      value: { num: 151234n, denom: 100n },
      quantity: { num: 10000n, denom: 1000n },
      reconcileState: "c",
    });
    expect(
      document.transaction("c7b8f20c752a490da6143a05487dc802")?.splits[0],
    ).toMatchObject({
      value: { num: 108000n, denom: 100n },
      quantity: { num: 100000n, denom: 100n },
    });
    expect(document.transaction("03ba0f6d69094409863b0ce347fdd1b9")).toMatchObject({
      currency: { space: "CURRENCY", id: "EUR" },
    });
    expect(
      document.transaction("03ba0f6d69094409863b0ce347fdd1b9")?.splits[1]
        ?.reconcileState,
    ).toBe("f");
    const voided = document.transaction("823c244eef1c40e7bd4ba863b0cd5ab3");
    expect(voided?.splits[0]).toMatchObject({
      reconcileState: "v",
      value: { num: 0n, denom: 100n },
      voidFormerValue: { num: 1999n, denom: 100n },
    });
    expect(document.transaction("51383da7e0044bc29b0fb656087c5f52")).toMatchObject({
      docLink: "https://example.test/receipt?id=1&x=2",
    });
    expect(
      document.transaction("51383da7e0044bc29b0fb656087c5f52")?.splits,
    ).toHaveLength(3);
    // Template transactions stay templates, never real postings.
    expect(document.transaction("8c8c8c8c8c8c8c8c8c8c8c8c8c8c8c8c")).toBeUndefined();
    expect(document.transactions()).toHaveLength(11);

    expect(document.prices()).toHaveLength(3);
    expect(document.price("e55a0505e5764576a7fca3592c0f3ee3")).toMatchObject({
      commodity: { space: "NASDAQ", id: "ACME" },
      currency: { space: "CURRENCY", id: "USD" },
      time: "2025-02-03 15:59:00 +0000",
      source: "user:price-editor",
      type: "last",
      value: { num: 1512340n, denom: 10000n },
    });

    const rent = document.scheduledTransaction("8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a");
    expect(rent).toMatchObject({
      name: "Monthly rent & fees",
      enabled: true,
      autoCreate: true,
      advanceCreateDays: 3,
      advanceRemindDays: 5,
      instanceCount: 2,
      start: "2025-01-31",
      lastOccurred: "2025-02-28",
      end: { date: "2025-12-31" },
    });
    expect(rent?.templateSplits).toEqual(
      expect.arrayContaining([
        { accountGuid: ACCOUNTS.rent, value: { num: 120000n, denom: 100n } },
        { accountGuid: ACCOUNTS.checking, value: { num: -120000n, denom: 100n } },
      ]),
    );
    expect(
      document.scheduledTransaction("7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f"),
    ).toMatchObject({
      enabled: false,
      end: { occurrences: 20 },
    });

    expect(document.budget("9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a")).toMatchObject({
      name: "2025 & beyond",
      description: "Yearly plan",
      periodCount: 12,
    });
    expect(
      document.budgetAmount("9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a", ACCOUNTS.groceries, 2),
    ).toEqual({
      num: 45000n,
      denom: 100n,
    });
    expect(
      document.budgetAmount("9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a", ACCOUNTS.rent, 11),
    ).toEqual({
      num: 120000n,
      denom: 100n,
    });
    expect(document.budget("9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c")?.periodCount).toBe(4);

    expect(document.customer("d2fcdb93bf7c4dbe9600109d6e6ace35")).toMatchObject({
      name: "Bill & Bob <Industries>",
      customerNumber: "C001",
      addressName: "Bill & Bob",
      addressLine1: "201 Nowhere street",
      phone: "555-0100",
      email: "bb@example.test",
      notes: "Pays on time",
      active: true,
    });
    expect(document.customer("4ffe9ec3bdc0433589d975d76632a484")?.active).toBe(false);
    expect(document.invoice("c285d60e62d14ffb8ba59ed06f556075")).toMatchObject({
      invoiceNumber: "INV-1",
      customerGuid: "d2fcdb93bf7c4dbe9600109d6e6ace35",
      datePosted: "2025-03-02 10:59:00 +0000",
      postedTransactionGuid: "49e3bbd2ab64407b918954623696d7b8",
      receivableAccountGuid: ACCOUNTS.receivable,
    });
    expect(document.vendor("302d4647ee00404bac62a9f797ef98e3")).toMatchObject({
      name: "Dependable vendor",
      vendorNumber: "V001",
      notes: "Office supplies",
    });
    expect(document.bill("e5246c955bcf4f6a9d07fa29ddcc9ec7")).toMatchObject({
      billNumber: "BILL-1",
      payableAccountGuid: ACCOUNTS.payable,
    });
  });

  it("serialises to the same book the XML upload of the truth would give", async () => {
    const fromSqlite = await readSqliteBookDocument(sqliteBook, wasm);
    const fromXml = await readBookDocument(await fixture("sqlite-fidelity.gnucash"));
    const features = (node: XmlNode): boolean =>
      node.name === "slot" && slotKey(node) === "features";
    expect(canonical(fromSqlite.serialize(), features)).toBe(
      canonical(fromXml.serialize()),
    );
  });

  it("writes every KVP type exactly as GnuCash does", async () => {
    const xml = await convert(sqliteBook);
    expect(xml).toContain(
      '<slot:value type="double">0.100000000000000006</slot:value>',
    );
    expect(xml).toContain('<slot:value type="integer">-9007199254740993</slot:value>');
    expect(xml).toContain(
      '<slot:value type="numeric">-123456789012345/1000</slot:value>',
    );
    expect(xml).toContain(
      '<slot:value type="gdate"><gdate>2024-02-29</gdate></slot:value>',
    );
    expect(xml).toContain(
      '<slot:value type="timespec"><ts:date>2025-06-30 23:15:01 +0000</ts:date></slot:value>',
    );
    expect(xml).toContain(
      '<slot><slot:key>deeper/with slash</slot:key><slot:value type="string">slash key</slot:value></slot>',
    );
    expect(xml).toContain(
      '<slot:value type="list"><slot:value type="string">first &amp; foremost</slot:value><slot:value type="integer">2</slot:value><slot:value type="frame"><slot><slot:key>inner</slot:key>',
    );
  });
});

describe("formatKvpDouble", () => {
  it("matches C's %.18g", () => {
    expect(formatKvpDouble(0.1)).toBe("0.100000000000000006");
    expect(formatKvpDouble(1.5)).toBe("1.5");
    expect(formatKvpDouble(100)).toBe("100");
    expect(formatKvpDouble(-2.25)).toBe("-2.25");
    expect(formatKvpDouble(0.0001)).toBe("0.000100000000000000005");
    expect(formatKvpDouble(0.00001)).toBe("1.00000000000000008e-05");
    expect(formatKvpDouble(1e20)).toBe("1e+20");
    expect(formatKvpDouble(123456789012345680)).toBe("123456789012345680");
    expect(formatKvpDouble(0)).toBe("0");
    expect(formatKvpDouble(-0)).toBe("-0");
    expect(formatKvpDouble(Number.NaN)).toBe("nan");
    expect(formatKvpDouble(Number.POSITIVE_INFINITY)).toBe("inf");
    expect(formatKvpDouble(Number.NEGATIVE_INFINITY)).toBe("-inf");
  });
});

describe("what GnuCash itself drops or derives on load", () => {
  it("reads legacy timestamps, skips orphans and NULL slot values, keeps split-less transactions", async () => {
    const xml = await convert(
      mutated(`
        UPDATE transactions SET post_date = '20250102105900', enter_date = NULL
          WHERE guid = '91e8b4fae50c40ea9fecfffcdccd63cb';
        INSERT INTO slots (obj_guid, name, slot_type, string_val)
          VALUES ('ffffffffffffffffffffffffffffffff', 'orphan', 4, 'x');
        INSERT INTO splits VALUES ('eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 'ffffffffffffffffffffffffffffffff',
          '${ACCOUNTS.checking}', '', '', 'n', NULL, 1, 100, 1, 100, NULL);
        INSERT INTO splits VALUES ('edededededededededededededededed', '',
          '${ACCOUNTS.checking}', '', '', 'n', NULL, 1, 100, 1, 100, NULL);
        INSERT INTO slots (obj_guid, name, slot_type, string_val)
          VALUES ('${ACCOUNTS.rent}', 'null string', 4, NULL);
        INSERT INTO slots (obj_guid, name, slot_type, guid_val)
          VALUES ('${ACCOUNTS.rent}', 'null guid', 5, NULL),
                 ('${ACCOUNTS.rent}', 'null frame', 9, NULL),
                 ('${ACCOUNTS.rent}', 'null list', 8, NULL);
        INSERT INTO slots (obj_guid, name, slot_type, double_val, gdate_val, timespec_val)
          VALUES ('${ACCOUNTS.rent}', 'null double', 2, NULL, NULL, NULL),
                 ('${ACCOUNTS.rent}', 'null gdate', 10, NULL, NULL, NULL),
                 ('${ACCOUNTS.rent}', 'null time', 6, NULL, NULL, NULL);
        INSERT INTO slots (obj_guid, name, slot_type, numeric_val_num, numeric_val_denom)
          VALUES ('${ACCOUNTS.rent}', 'null numeric', 3, NULL, NULL);
        INSERT INTO slots (obj_guid, name, slot_type, double_val)
          VALUES ('${ACCOUNTS.rent}', 'integral double', 2, 3);
        INSERT INTO slots (obj_guid, name, slot_type, guid_val)
          VALUES ('${ACCOUNTS.rent}', 'empty frame', 9, 'abababababababababababababababab'),
                 ('${ACCOUNTS.rent}', 'empty list', 8, 'acacacacacacacacacacacacacacacac');
        INSERT INTO slots (obj_guid, name, slot_type, string_val)
          VALUES ('', 'no owner', 4, 'x'),
                 ('${ACCOUNTS.rent}', 'elsewhere/control', 4, 'a' || char(7) || 'b' || char(13) || 'c');
        INSERT INTO transactions VALUES ('dddddddddddddddddddddddddddddddd',
          '404d0834e9e145669ac3ca78d190ebbc', '', NULL, NULL, NULL);
      `),
    );
    const document = GncXmlDocument.parse(xml);
    expect(document.transaction("91e8b4fae50c40ea9fecfffcdccd63cb")).toMatchObject({
      datePosted: "2025-01-02 10:59:00 +0000",
      dateEntered: "1970-01-01 00:00:00 +0000",
    });
    expect(document.transaction("dddddddddddddddddddddddddddddddd")?.splits).toEqual(
      [],
    );
    expect(xml).not.toContain("orphan");
    expect(xml).not.toContain("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
    for (const skipped of ["string", "guid", "frame", "list", "double", "gdate"]) {
      expect(xml).not.toContain(`null ${skipped}`);
    }
    expect(xml).toContain(
      '<slot><slot:key>null time</slot:key><slot:value type="timespec"><ts:date>1970-01-01 00:00:00 +0000</ts:date></slot:value></slot>',
    );
    expect(xml).toContain(
      '<slot:key>null numeric</slot:key><slot:value type="numeric">0/1</slot:value>',
    );
    expect(xml).toContain(
      '<slot:key>integral double</slot:key><slot:value type="double">3</slot:value>',
    );
    expect(xml).toContain('<slot:key>empty frame</slot:key><slot:value type="frame"/>');
    expect(xml).toContain('<slot:key>empty list</slot:key><slot:value type="list"/>');
    // Not under its parent's path, so the whole name is the key (GnuCash's rule);
    // characters XML cannot carry become "?", a carriage return an entity.
    expect(xml).toContain(
      '<slot:key>elsewhere/control</slot:key><slot:value type="string">a?b&#13;c</slot:value>',
    );
  });

  it("drops dangling references, empty-ID business objects and entries attached to nothing", async () => {
    const xml = await convert(
      mutated(`
        UPDATE customers SET terms = 'ffffffffffffffffffffffffffffffff' WHERE id = 'C001';
        UPDATE customers SET id = '' WHERE id = 'C002';
        UPDATE entries SET invoice = NULL WHERE description = 'Draft line';
        UPDATE invoices SET owner_type = 9 WHERE id = 'INV-2';
        UPDATE jobs SET owner_guid = 'ffffffffffffffffffffffffffffffff';
        UPDATE billterms SET type = 'SOMETHING_ELSE' WHERE name = 'EOM+';
      `),
    );
    expect(xml).not.toContain("Gone Ltd");
    expect(xml).not.toContain("Draft line");
    expect(xml).not.toContain('<cust:terms type="guid">');
    expect(xml).toContain(
      "<billterm:name>EOM+</billterm:name><billterm:desc>Proximo</billterm:desc>",
    );
    expect(xml).not.toContain("<billterm:proximo>");
    expect(xml).not.toContain("<job:owner");
    expect(xml).toMatch(/<invoice:id>INV-2<\/invoice:id><invoice:opened>/);
  });

  it("writes orders, bill entries with bill-to owners and charge amounts", async () => {
    const xml = await convert(
      mutated(`
        INSERT INTO orders VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'ORD-1', 'rush', 'PO-1', 1,
          '2025-03-01 10:00:00', '2025-03-09 10:00:00', 2, 'd2fcdb93bf7c4dbe9600109d6e6ace35');
        INSERT INTO orders VALUES ('abababababababababababababababab', 'ORD-2', '', '', 1,
          '2025-03-01 10:00:00', '', 2, 'd2fcdb93bf7c4dbe9600109d6e6ace35');
        UPDATE entries SET bill = invoice, invoice = NULL, billable = 1, billto_type = 2,
          billto_guid = 'd2fcdb93bf7c4dbe9600109d6e6ace35', b_paytype = 2,
          order_guid = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
          WHERE description = 'Taxi';
        UPDATE entries SET bill = invoice, invoice = NULL, b_paytype = 7 WHERE description = 'Paper';
        UPDATE invoices SET billto_type = 2, billto_guid = 'd2fcdb93bf7c4dbe9600109d6e6ace35',
          charge_amt_num = 1250, charge_amt_denom = 100 WHERE id = 'EXP-1';
        INSERT INTO taxtable_entries (taxtable, account, amount_num, amount_denom, type)
          VALUES ('d2c6966e2de8445eb3eabfbd382dd377', '${ACCOUNTS.checking}', 1, 100, 1),
                 ('d2c6966e2de8445eb3eabfbd382dd377', '', 2, 100, 2),
                 ('ffffffffffffffffffffffffffffffff', '', 3, 100, 2);
      `),
    );
    expect(xml).toContain(
      '<gnc:GncOrder version="2.0.0"><order:guid type="guid">aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</order:guid><order:id>ORD-1</order:id><order:owner version="2.0.0"><owner:type>gncCustomer</owner:type>',
    );
    expect(xml).toContain(
      "<order:closed><ts:date>2025-03-09 10:00:00 +0000</ts:date></order:closed><order:notes>rush</order:notes><order:reference>PO-1</order:reference>",
    );
    expect(xml).toMatch(
      /ORD-2<\/order:id>.*?<order:opened>.*?<\/order:opened><order:active>/,
    );
    expect(xml).toContain('<gnc:count-data cd:type="gnc:GncOrder">2</gnc:count-data>');
    expect(xml).toContain(
      '<entry:bill type="guid">91046a6303fb4351b86d5da08cb928e1</entry:bill><entry:billable>1</entry:billable><entry:billto version="2.0.0"><owner:type>gncCustomer</owner:type>',
    );
    expect(xml).toContain("<entry:b-pay>CARD</entry:b-pay>");
    expect(xml).toContain(
      '<entry:order type="guid">aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</entry:order>',
    );
    expect(xml).toMatch(
      /Paper.*<entry:b-taxincluded>0<\/entry:b-taxincluded><entry:b-taxtable/,
    );
    expect(xml).toContain(
      '<invoice:billto version="2.0.0"><owner:type>gncCustomer</owner:type>',
    );
    expect(xml).toContain("<invoice:charge-amt>1250/100</invoice:charge-amt>");
    // Tax-table lines sorted by account full name; a line with no account has none.
    expect(xml).toContain(
      '<taxtable:entries><gnc:GncTaxTableEntry><tte:amount>2/100</tte:amount><tte:type>PERCENT</tte:type></gnc:GncTaxTableEntry><gnc:GncTaxTableEntry><tte:acct type="guid">07aa90d7739245edb10c933f635d95cb</tte:acct>',
    );
  });

  it("writes currencies, commodities and books the way GnuCash's XML backend does", async () => {
    const xml = await convert(
      mutated(`
        UPDATE commodities SET quote_flag = 0 WHERE mnemonic = 'EUR';
        UPDATE commodities SET quote_source = NULL, quote_tz = NULL WHERE mnemonic = 'USD';
        INSERT INTO commodities VALUES ('cccccccccccccccccccccccccccccccc', 'CURRENCY', 'GBP',
          'Pound', '826', 100, 0, NULL, NULL);
        INSERT INTO slots (obj_guid, name, slot_type, string_val)
          VALUES ('cccccccccccccccccccccccccccccccc', 'user_symbol', 4, '£');
        UPDATE commodities SET fullname = NULL, cusip = '' WHERE mnemonic = 'ACME';
        UPDATE books SET root_template_guid = '';
        DELETE FROM accounts WHERE guid = '5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f' OR parent_guid = '5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f';
        DELETE FROM schedxactions;
        DELETE FROM splits WHERE tx_guid IN ('8c8c8c8c8c8c8c8c8c8c8c8c8c8c8c8c', '6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c');
        DELETE FROM slots WHERE obj_guid = '31186cf74450429ab23ccfd58423b8c8';
        DELETE FROM prices;
        DROP TABLE vendors;
        CREATE TABLE something_new (x INTEGER);
      `),
    );
    expect(xml).not.toContain(
      '<gnc:commodity version="2.0.0"><cmdty:space>CURRENCY</cmdty:space><cmdty:id>EUR',
    );
    expect(xml).toContain(
      "<cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id><cmdty:get_quotes/><cmdty:quote_source>currency</cmdty:quote_source></gnc:commodity>",
    );
    expect(xml).toContain(
      '<cmdty:id>GBP</cmdty:id><cmdty:slots><slot><slot:key>user_symbol</slot:key><slot:value type="string">£</slot:value></slot></cmdty:slots>',
    );
    expect(xml).toContain(
      "<cmdty:id>ACME</cmdty:id><cmdty:fraction>10000</cmdty:fraction>",
    );
    expect(xml).not.toContain("<gnc:template-transactions>");
    expect(xml).not.toContain("<book:slots>");
    expect(xml).not.toContain("<gnc:pricedb");
    expect(xml).not.toContain("GncVendor");
    expect(xml).not.toContain('cd:type="price"');
  });
});

describe("refusing what cannot be imported losslessly", () => {
  it("refuses files that are not GnuCash SQLite books", async () => {
    await expect(
      readSqliteBookDocument(new TextEncoder().encode("<gnc-v2/>"), wasm),
    ).rejects.toThrow(BookFormatError);
    const blank = new scratch.Database();
    blank.exec("CREATE TABLE notes (body TEXT)");
    const notGnuCash = blank.export();
    blank.close();
    expect(await refusal(notGnuCash)).toMatch(/no versions table/);
    expect(
      await refusal(mutated("DELETE FROM versions WHERE table_name = 'Gnucash'")),
    ).toMatch(/no GnuCash version/);
  });

  it("refuses GnuCash releases, table versions and columns outside the tested matrix", async () => {
    expect(
      await refusal(
        mutated(
          "UPDATE versions SET table_version = 3000005 WHERE table_name = 'Gnucash'",
        ),
      ),
    ).toMatch(/GnuCash 3\.5 books are outside the tested releases/);
    expect(
      await refusal(
        mutated("UPDATE versions SET table_version = 2 WHERE table_name = 'accounts'"),
      ),
    ).toMatch(/table accounts is version 2; this importer reads version 1/);
    expect(
      await refusal(mutated("DELETE FROM versions WHERE table_name = 'splits'")),
    ).toMatch(/table splits is version unknown/);
    expect(
      await refusal(mutated("ALTER TABLE accounts ADD COLUMN favourite INTEGER")),
    ).toMatch(/table accounts has columns this importer does not know/);
    expect(
      await refusal(
        mutated(
          "CREATE TABLE plugin_data (x TEXT); INSERT INTO plugin_data VALUES ('kept?');",
        ),
      ),
    ).toMatch(/a table this importer does not know: plugin_data/);
  });

  it("refuses KVP it cannot carry and broken structure", async () => {
    const cases: [string, RegExp][] = [
      [
        `INSERT INTO slots (obj_guid, name, slot_type) VALUES ('${ACCOUNTS.rent}', 'odd', 7)`,
        /unknown KVP slot type 7/,
      ],
      [
        "INSERT INTO slots (obj_guid, name, slot_type, string_val) VALUES ('e55a0505e5764576a7fca3592c0f3ee3', 'note', 4, 'x')",
        /price e55a0505e5764576a7fca3592c0f3ee3 has KVP slots/,
      ],
      [
        `INSERT INTO slots (obj_guid, name, slot_type, guid_val) VALUES ('${ACCOUNTS.rent}', 'loop', 9, 'abababababababababababababababab'), ('abababababababababababababababab', 'loop/again', 9, 'abababababababababababababababab')`,
        /loop/,
      ],
      [
        "INSERT INTO books VALUES ('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '', '')",
        /exactly one book, found 2/,
      ],
      ["UPDATE books SET guid = ''", /the book has no GUID/],
      ["UPDATE books SET root_account_guid = ''", /no root account/],
      [
        "UPDATE books SET root_account_guid = 'ffffffffffffffffffffffffffffffff'",
        /root account f{32} is missing/,
      ],
      [
        `UPDATE accounts SET parent_guid = 'ffffffffffffffffffffffffffffffff' WHERE guid = '${ACCOUNTS.rent}'`,
        /has no parent account/,
      ],
      [
        `UPDATE accounts SET parent_guid = '${ACCOUNTS.groceries}' WHERE guid = '488e997ae5df454da848d34d9641603c'`,
        /not under the book's root account/,
      ],
      [
        `UPDATE accounts SET account_type = '' WHERE guid = '${ACCOUNTS.rent}'`,
        /has no type/,
      ],
      [
        "UPDATE accounts SET guid = 'not-a-guid' WHERE name = 'Rent'",
        /not a GnuCash GUID: "not-a-guid"/,
      ],
      [
        "UPDATE lots SET account_guid = NULL WHERE guid = 'd76e1804287d4901bc2fde2bcf70ac23'",
        /belongs to no account/,
      ],
      [
        "UPDATE splits SET lot_guid = 'ffffffffffffffffffffffffffffffff' WHERE lot_guid IS NOT NULL",
        /refers to a missing lot/,
      ],
      ["UPDATE splits SET account_guid = '' WHERE memo = 'oops'", /has no account/],
      [
        "UPDATE splits SET account_guid = '05725eff89c74d088966f5abaf687a2b' WHERE guid = '8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d'",
        /mixes template and real accounts/,
      ],
      [
        "UPDATE transactions SET currency_guid = '' WHERE num = 'DEP-77'",
        /has no known commodity/,
      ],
      [
        "UPDATE transactions SET post_date = 'yesterday' WHERE num = 'DEP-77'",
        /not a GnuCash timestamp: "yesterday"/,
      ],
      ["UPDATE commodities SET namespace = '' WHERE mnemonic = 'ACME'", /no namespace/],
      ["UPDATE commodities SET mnemonic = '' WHERE mnemonic = 'ACME'", /no symbol/],
      ["UPDATE schedxactions SET template_act_guid = ''", /has no template account/],
      ["UPDATE schedxactions SET start_date = NULL", /has no start date/],
      [
        "UPDATE schedxactions SET last_occur = '2025/02/28' WHERE last_occur IS NOT NULL",
        /not a GnuCash date/,
      ],
      [
        "UPDATE recurrences SET recurrence_period_type = 'fortnight'",
        /unknown recurrence period "fortnight"/,
      ],
      [
        "UPDATE recurrences SET recurrence_weekend_adjust = 'sideways'",
        /unknown weekend adjustment "sideways"/,
      ],
      [
        "UPDATE recurrences SET recurrence_period_start = ''",
        /a recurrence has no start date/,
      ],
      [
        "DELETE FROM recurrences WHERE obj_guid = '9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c'",
        /budget (9c)+ has no recurrence/,
      ],
      [
        "UPDATE customers SET tax_included = 9 WHERE id = 'C001'",
        /unknown tax-included setting/,
      ],
      ["UPDATE vendors SET tax_inc = 'MAYBE'", /unknown tax-included setting/],
      [
        "UPDATE entries SET i_disc_how = 'LATER' WHERE description = 'Consulting'",
        /unknown discount setting/,
      ],
      ["UPDATE taxtable_entries SET type = 3", /unknown amount type/],
      [
        "UPDATE taxtable_entries SET account = 'ffffffffffffffffffffffffffffffff'",
        /missing account/,
      ],
      [
        "UPDATE accounts SET name = X'00ff' WHERE guid = '0bf92cc5de994e20a036a76ffabfcb87'",
        /binary value/,
      ],
      [
        "UPDATE accounts SET commodity_scu = 'lots' WHERE guid = '0bf92cc5de994e20a036a76ffabfcb87'",
        /expected an integer/,
      ],
      [
        "UPDATE accounts SET commodity_scu = 1.5 WHERE guid = '0bf92cc5de994e20a036a76ffabfcb87'",
        /expected an integer/,
      ],
      [
        "UPDATE transactions SET guid = '' WHERE num = 'DEP-77'",
        /a transaction has no GUID/,
      ],
      ["UPDATE splits SET guid = '' WHERE memo = 'oops'", /a split has no GUID/],
      [
        "UPDATE prices SET guid = '' WHERE rowid = (SELECT MIN(rowid) FROM prices)",
        /a price has no GUID/,
      ],
      [
        "UPDATE commodities SET guid = '' WHERE mnemonic = 'ACME'",
        /a commodity has no GUID/,
      ],
      [
        "UPDATE schedxactions SET guid = '' WHERE rowid = (SELECT MIN(rowid) FROM schedxactions)",
        /a scheduled transaction has no GUID/,
      ],
      [
        "UPDATE budgets SET guid = '' WHERE rowid = (SELECT MIN(rowid) FROM budgets)",
        /a budget has no GUID/,
      ],
      [
        "UPDATE billterms SET guid = '' WHERE rowid = (SELECT MIN(rowid) FROM billterms)",
        /a billing term has no GUID/,
      ],
      [
        "UPDATE taxtables SET guid = '' WHERE rowid = (SELECT MIN(rowid) FROM taxtables)",
        /a tax table has no GUID/,
      ],
      [
        "UPDATE entries SET guid = '' WHERE rowid = (SELECT MIN(rowid) FROM entries)",
        /an invoice entry has no GUID/,
      ],
    ];
    for (const [sql, message] of cases) {
      expect(await refusal(mutated(sql)), sql).toMatch(message);
    }
  });

  it("refuses an account with no GUID", async () => {
    expect(
      await refusal(mutated("UPDATE accounts SET guid = '' WHERE name = 'Rent'")),
    ).toMatch(/an account has no GUID/);
  });

  it("accepts integers stored as text and a numeric-text column read back", async () => {
    const xml = await convert(
      mutated(
        `UPDATE accounts SET commodity_scu = '100', code = 42 WHERE guid = '${ACCOUNTS.rent}'`,
      ),
    );
    expect(xml).toContain(
      "<act:commodity-scu>100</act:commodity-scu><act:code>42</act:code>",
    );
  });

  it("ignores budget amounts GnuCash would not load", async () => {
    const xml = await convert(
      mutated(`
        DELETE FROM slots WHERE obj_guid = '9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a';
        INSERT INTO budget_amounts (budget_guid, account_guid, period_num, amount_num, amount_denom)
          VALUES ('9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a', '${ACCOUNTS.groceries}', 12, 1, 1),
                 ('9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a', 'ffffffffffffffffffffffffffffffff', 0, 1, 1),
                 ('ffffffffffffffffffffffffffffffff', '${ACCOUNTS.groceries}', 0, 1, 1);
      `),
    );
    const document = GncXmlDocument.parse(xml);
    expect(
      document.budgetAmount("9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a", ACCOUNTS.groceries, 0),
    ).toEqual({
      num: 40000n,
      denom: 100n,
    });
    expect(xml).not.toContain("<slot:key>12</slot:key>");
    expect(xml).not.toContain("<slot:key>ffffffffffffffffffffffffffffffff</slot:key>");
  });
});

describe("readSqliteBookDocument's XML size limit", () => {
  it("refuses a book whose converted XML is over maxXmlBytes, before parsing it", async () => {
    const db = await openSqliteDatabase(sqliteBook, wasm);
    let xml: string;
    try {
      xml = gnucashSqliteToXml(db);
    } finally {
      db.close();
    }
    const size = utf8ByteLength(xml);
    await expect(
      readSqliteBookDocument(sqliteBook, wasm, { maxXmlBytes: size - 1 }),
    ).rejects.toBeInstanceOf(BookTooLargeError);
    const atLimit = await readSqliteBookDocument(sqliteBook, wasm, {
      maxXmlBytes: size,
    });
    expect(atLimit.transactions().length).toBeGreaterThan(0);
  });
});
