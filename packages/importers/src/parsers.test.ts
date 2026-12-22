// SPDX-License-Identifier: AGPL-3.0-only
import { formatMoney } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { detectCsvMap, parseCsv, parseCsvTable, serializeCsv } from "./csv.ts";
import { detectImportSource, parseImportFile } from "./detect.ts";
import { parseOfx } from "./ofx.ts";
import { parseQif, serializeQif } from "./qif.ts";
import { ImportFormatError } from "./types.ts";

function amounts(values: ReadonlyArray<{ amount: { num: bigint; denom: bigint } }>) {
  return values.map((row) => formatMoney(row.amount, 100n));
}

const QIF = `!Type:Bank
D01/15/2024
T-45.67
PGrocery Mart
MGroceries
LFood:Groceries
N1234
^
D01/16/2024
T1,500.00
PEmployer
LSalary
^
D01/17/2024
T-100.00
PTransfer
L[Savings]
^
D03/01/2024
T-60.00
PStore
SGroceries
$-40.00
SHousehold
$-20.00
^
`;

describe("QIF", () => {
  it("reads dates, exact amounts, categories, references and splits", () => {
    const result = parseQif(QIF);
    expect(result.source).toBe("qif");
    expect(result.rows).toHaveLength(4);
    expect(result.rows[0]).toMatchObject({
      date: "2024-01-15",
      payee: "Grocery Mart",
      memo: "Groceries",
      category: "Food:Groceries",
      reference: "1234",
    });
    expect(amounts(result.rows)).toEqual(["-45.67", "1500.00", "-100.00", "-60.00"]);
    expect(result.rows[2]?.category).toBe("[Savings]");
    expect(result.rows[3]?.splits.map((split) => split.category)).toEqual([
      "Groceries",
      "Household",
    ]);
    expect(amounts(result.rows[3]?.splits ?? [])).toEqual(["-40.00", "-20.00"]);
  });

  it("skips records without a date or amount with a warning", () => {
    const result = parseQif(`!Type:Bank
D01/01/2024
^
T10.00
^
D01/02/2024
PGood
T1.00
^
`);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.payee).toBe("Good");
    expect(result.warnings.length).toBe(2);
  });

  it("rejects a file with no usable rows", () => {
    expect(() => parseQif("not a qif file")).toThrow(ImportFormatError);
  });

  it("rejects investment QIF records with a clear error instead of misreading them as bank rows", () => {
    const investmentQif = `!Type:Invst
D01/15/2024
NBuy
YACME
I10.00
Q10
T-100.00
^
`;
    expect(() => parseQif(investmentQif)).toThrow(/investment QIF/i);
    expect(() => parseImportFile("brokerage.qif", investmentQif)).toThrow(
      /investment QIF/i,
    );
  });

  it("keeps the last record without a terminator and warns about odd splits", () => {
    const result = parseQif(`!Type:Bank
!Option:AutoSwitch
D01/01/2024
T0.00
^
D01/02/2024
T5.00
PGift
SFood
^
D01/03/2024
T6.00
PFinal
$9.00
`);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[1]?.payee).toBe("Final");
    expect(result.warnings).toHaveLength(3);
  });

  it("serializes rows into a file parseQif reads back exactly", () => {
    const rows = parseQif(QIF).rows;
    const serialized = serializeQif(rows);
    expect(serialized.startsWith("!Type:Bank\n")).toBe(true);
    const roundTripped = parseQif(serialized);
    expect(
      roundTripped.rows.map((row) => [
        row.date,
        row.payee,
        row.memo,
        row.category,
        row.reference,
      ]),
    ).toEqual(
      rows.map((row) => [row.date, row.payee, row.memo, row.category, row.reference]),
    );
    expect(amounts(roundTripped.rows)).toEqual(amounts(rows));
  });

  it("writes and reads QIF split lines for multi-split transactions", () => {
    const rows = [
      {
        date: "2026-03-01",
        amount: { num: -6000n, denom: 100n },
        payee: "Store",
        memo: "Split purchase",
        reference: "",
        category: "",
        splits: [
          { category: "Food:Groceries", amount: { num: -4000n, denom: 100n } },
          { category: "Household", amount: { num: -2000n, denom: 100n } },
        ],
      },
    ];
    const serialized = serializeQif(rows);
    expect(serialized).toContain("SFood:Groceries\n$-40.00");
    expect(serialized).toContain("SHousehold\n$-20.00");
    const roundTripped = parseQif(serialized);
    expect(roundTripped.rows[0]?.splits.map((split) => split.category)).toEqual([
      "Food:Groceries",
      "Household",
    ]);
  });

  it("serializes split breakdowns in CSV Category cells and round-trips them", () => {
    const rows = [
      {
        date: "2026-03-01",
        amount: { num: -6000n, denom: 100n },
        payee: "Store",
        memo: "Split purchase",
        reference: "",
        category: "",
        splits: [
          { category: "Food:Groceries", amount: { num: -4000n, denom: 100n } },
          { category: "Household", amount: { num: -2000n, denom: 100n } },
        ],
      },
    ];
    const serialized = serializeCsv(rows);
    expect(serialized).toContain("Food:Groceries=-40.00; Household=-20.00");
    const roundTripped = parseCsv(serialized);
    expect(roundTripped.rows[0]?.memo).toBe("Split purchase");
    expect(roundTripped.rows[0]?.category).toBe("");
    expect(
      roundTripped.rows[0]?.splits.map((split) => [
        split.category,
        formatMoney(split.amount, 100n),
      ]),
    ).toEqual([
      ["Food:Groceries", "-40.00"],
      ["Household", "-20.00"],
    ]);
  });

  it("omits blank optional fields when serializing", () => {
    const serialized = serializeQif([
      {
        date: "2026-03-01",
        amount: { num: -500n, denom: 100n },
        payee: "",
        memo: "",
        reference: "",
        category: "",
        splits: [],
      },
    ]);
    expect(serialized).toBe("!Type:Bank\nD2026-03-01\nT-5.00\n^\n");
  });
});

describe("CSV", () => {
  it("detects headers, quoted fields and exact amounts", () => {
    const result = parseCsv(`Date,Description,Amount,Category,Reference
2024-01-05,"Coffee, shop",-4.50,Meals,1001
2024-01-06,Paycheck,"2,000.00",Salary,
`);
    expect(result.source).toBe("csv");
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toMatchObject({
      date: "2024-01-05",
      payee: "Coffee, shop",
      category: "Meals",
      reference: "1001",
    });
    expect(amounts(result.rows)).toEqual(["-4.50", "2000.00"]);
  });

  it("uses debit and credit columns and a semicolon delimiter", () => {
    const table = parseCsvTable(`Date;Description;Debit;Credit
01/05/2024;Rent;1,200.00;
01/06/2024;Refund;;25.00
`);
    expect(table.delimiter).toBe(";");
    const map = detectCsvMap(table.header);
    expect(map.valueIndex).toBeNull();
    expect(map.outflowIndex).not.toBeNull();
    expect(map.inflowIndex).not.toBeNull();
    const result = parseCsv(
      `Date;Description;Debit;Credit
01/05/2024;Rent;1,200.00;
01/06/2024;Refund;;25.00
`,
      map,
    );
    expect(amounts(result.rows)).toEqual(["-1200.00", "25.00"]);
  });

  it("warns about rows it cannot read but keeps the rest", () => {
    const result = parseCsv(`Posted,Payee,Debit,Credit
2024-01-01,Good,10.00,
not-a-date,Bad,5.00,
2024-01-03,Also good,,7.00
`);
    expect(result.rows).toHaveLength(2);
    expect(result.warnings).toHaveLength(1);
  });

  it("rejects a table without a date or amount column", () => {
    expect(() => detectCsvMap(["Name", "Note"])).toThrow(ImportFormatError);
  });

  it("handles BOM, pipes, escaped quotes and CRLF", () => {
    const result = parseCsv(
      '\uFEFFDate|Description|Amount\r\n2024-01-01|"A ""quoted"" shop"|-1.00\r\n',
    );
    expect(result.rows[0]?.payee).toBe('A "quoted" shop');
    expect(amounts(result.rows)).toEqual(["-1.00"]);
  });

  it("skips bad debit, credit, empty and zero rows", () => {
    const result = parseCsv(`Date,Description,Debit,Credit
2024-01-01,Bad debit,xx,
2024-01-02,Bad credit,,yy
2024-01-03,None,,
2024-01-04,Zero,0.00,
,
2024-01-05,Good,3.00,
`);
    expect(result.rows).toHaveLength(1);
    expect(result.warnings).toHaveLength(4);
  });

  it("uses the first unclaimed column for the description and value headers", () => {
    const result = parseCsv(`Date,Merchant,Value,Type,Check Number
2024-01-01,Bar,5.00,Income,42
`);
    expect(result.rows[0]).toMatchObject({
      payee: "Bar",
      category: "Income",
      reference: "42",
    });
  });

  it("throws when every row is unusable", () => {
    expect(() => parseCsv("Date,Amount\nnot-a-date,5.00")).toThrow(ImportFormatError);
  });

  it("serializes rows into a table parseCsv reads back exactly", () => {
    const rows = parseCsv(`Date,Description,Amount,Category,Reference
2024-01-05,"Coffee, shop",-4.50,Meals,1001
2024-01-06,Paycheck,"2,000.00",Salary,
`).rows;
    const serialized = serializeCsv(rows);
    expect(
      serialized.startsWith("Date,Description,Memo,Amount,Category,Reference\n"),
    ).toBe(true);
    const roundTripped = parseCsv(serialized);
    expect(
      roundTripped.rows.map((row) => [
        row.date,
        row.payee,
        row.category,
        row.reference,
      ]),
    ).toEqual(rows.map((row) => [row.date, row.payee, row.category, row.reference]));
    expect(amounts(roundTripped.rows)).toEqual(amounts(rows));
  });

  it("quotes cells containing commas, quotes or newlines", () => {
    const serialized = serializeCsv([
      {
        date: "2024-01-01",
        amount: { num: -100n, denom: 100n },
        payee: 'Coffee, "the" shop',
        memo: "",
        reference: "",
        category: "",
        splits: [],
      },
    ]);
    expect(serialized).toContain('"Coffee, ""the"" shop"');
  });
});

const OFX_SGML = `OFXHEADER:100
DATA:OFXSGML
VERSION:102

<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240115120000<TRNAMT>-45.67<FITID>abc123<NAME>Grocery Mart<MEMO>Card</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20240116<TRNAMT>1500.00<FITID>def456<NAME>Employer</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

const OFX_XML = `<?xml version="1.0"?>
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20240115</DTPOSTED><TRNAMT>-45.67</TRNAMT><FITID>abc123</FITID><NAME>Grocery Mart</NAME><MEMO>Card</MEMO></STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

describe("OFX", () => {
  it("reads SGML bank transactions", () => {
    const result = parseOfx(OFX_SGML);
    expect(result.source).toBe("ofx");
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toMatchObject({
      date: "2024-01-15",
      payee: "Grocery Mart",
      memo: "Card",
      reference: "abc123",
    });
    expect(amounts(result.rows)).toEqual(["-45.67", "1500.00"]);
  });

  it("reads XML bank transactions", () => {
    const result = parseOfx(OFX_XML);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.payee).toBe("Grocery Mart");
  });

  it("keeps usable rows and falls back to payee and check number", () => {
    const result = parseOfx(`<OFX>
<STMTTRN><DTPOSTED>bad<TRNAMT>1.00</STMTTRN>
<STMTTRN><DTPOSTED>20240101<TRNAMT>bad</STMTTRN>
<STMTTRN><DTPOSTED>20240101<TRNAMT>0.00</STMTTRN>
<STMTTRN><DTPOSTED>20240102<TRNAMT>2.00<PAYEE>Payee Co<CHECKNUM>77</STMTTRN>
</OFX>`);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      payee: "Payee Co",
      reference: "77",
    });
    expect(result.warnings).toHaveLength(3);
  });

  it("rejects files without transactions", () => {
    expect(() => parseOfx("<OFX></OFX>")).toThrow(ImportFormatError);
  });

  it("rejects investment OFX statements with a clear error instead of as an empty statement", () => {
    const investmentOfx = `OFXHEADER:100
<OFX><INVSTMTRS><INVTRANLIST><BUYSTMT><INVBUY><INVTRAN>
<FITID>1<DTTRADE>20240115
</INVTRAN><SECID><UNIQUEID>ACME</UNIQUEID></SECID><UNITS>10<TOTAL>-100</TOTAL></INVBUY></BUYSTMT></INVTRANLIST></INVSTMTRS></OFX>`;
    expect(() => parseOfx(investmentOfx)).toThrow(/investment OFX/i);
    expect(() => parseImportFile("brokerage.ofx", investmentOfx)).toThrow(
      /investment OFX/i,
    );
  });
});

describe("MT940", () => {
  const MT940 = `:20:STMT20240115
:25:DE89370400440532013000
:60F:C240114USD1000,00
:61:2401150115D45,67NTRFREF123//BANKREF
:86:Card purchase
:61:2401160116C1500,00NTRFN2024//BANKREF2
:86:Client payment?00SEPA?20Round 3
:62F:C240116USD2454,33
-`;

  it("parses statement lines with signs, dates, references and descriptions", () => {
    const result = parseImportFile("statement.mt940", MT940);
    expect(result.source).toBe("mt940");
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toMatchObject({
      date: "2024-01-15",
      reference: "REF123",
    });
    expect(result.rows[0]?.payee).toContain("Card purchase");
    expect(result.rows[1]?.payee).toContain("Client payment");
    expect(amounts(result.rows)).toEqual(["-45.67", "1500.00"]);
    expect(detectImportSource("statement.txt", MT940)).toBe("mt940");
  });

  it("supports debit and credit reversal markers and skips unusable lines", () => {
    const result = parseImportFile(
      "statement.sta",
      `:20:REVERSALS
:61:240201D10,00NTRFREF1
:61:240202RD5,50NTRFREF2
:61:240203C20,00NTRFREF3
:61:240204RC1,25NTRFREF4
:61:badline
:62F:C240204USD24,75
-`,
    );
    // RD reverses a debit (money back in); RC reverses a credit (money out).
    expect(amounts(result.rows)).toEqual(["-10.00", "5.50", "20.00", "-1.25"]);
    expect(result.warnings).toHaveLength(1);
  });

  it("rejects an MT940 file with no usable transactions", () => {
    expect(() =>
      parseImportFile("empty.mt940", ":20:X\n:62F:C240204USD0,00\n"),
    ).toThrow(ImportFormatError);
  });
});

describe("format detection", () => {
  it("sniffs QIF, OFX, MT940 and CSV regardless of extension", () => {
    expect(detectImportSource("statement.txt", ":20:REF\n:61:240115D1,00NTRF\n")).toBe(
      "mt940",
    );
    expect(detectImportSource("statement.txt", QIF)).toBe("qif");
    expect(detectImportSource("statement.csv", OFX_SGML)).toBe("ofx");
    expect(detectImportSource("statement.qif", "Date,Amount\n2024-01-01,5.00")).toBe(
      "csv",
    );
    expect(detectImportSource("statement.qfx", "no markers here")).toBe("ofx");
    expect(detectImportSource("statement.txt", "^ only\nsomething")).toBe("csv");
  });

  it("routes a parsed file through the right parser", () => {
    const result = parseImportFile("statement.qif", QIF);
    expect(result.source).toBe("qif");
    expect(result.rows).toHaveLength(4);
    expect(() => parseImportFile("empty.csv", "Name,Note\n")).toThrow(
      ImportFormatError,
    );
  });
});
