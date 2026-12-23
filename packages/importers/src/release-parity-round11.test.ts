// SPDX-License-Identifier: AGPL-3.0-only

import { formatMoney } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { type CsvColumnMap, parseCsv, parseCsvTable } from "./csv.ts";
import { parseImportDate } from "./date.ts";
import { parseImportFile } from "./detect.ts";
import { parseQif } from "./qif.ts";

describe("GnuCash round 11 import parity", () => {
  it("supports forced date orders for ambiguous bank dates", () => {
    expect(parseImportDate("03/04/2024", "auto")).toBe("2024-03-04");
    expect(parseImportDate("03/04/2024", "mdy")).toBe("2024-03-04");
    expect(parseImportDate("03/04/2024", "dmy")).toBe("2024-04-03");
    expect(parseImportDate("2024/03/04", "ymd")).toBe("2024-03-04");
    expect(parseImportDate("25/01/2024", "mdy")).toBeNull();
    expect(parseImportDate("25/01/2024", "dmy")).toBe("2024-01-25");
    const qif = `!Type:Bank
D25/01/2024
T-10.00
PShop
^
`;
    expect(parseQif(qif, "dmy").rows[0]?.date).toBe("2024-01-25");
    expect(() => parseQif(qif, "mdy")).toThrow(/No QIF transactions/);
  });

  it("parses unusual CSV headers with an explicit column map and date order", () => {
    const text = `When;Narrative;Money left;Tag;Our ref
03/04/2024;Rent payment;1.200,00;Housing;A-1
03/05/2024;Refund;;Misc;
`;
    const table = parseCsvTable(text);
    expect(table.delimiter).toBe(";");
    expect(table.header).toEqual(["When", "Narrative", "Money left", "Tag", "Our ref"]);
    const map: CsvColumnMap = {
      dateIndex: 0,
      descriptionIndex: 1,
      memoIndex: null,
      valueIndex: null,
      outflowIndex: 2,
      inflowIndex: null,
      categoryIndex: 3,
      referenceIndex: 4,
    };
    // Money left is an outflow column: 1.200,00 becomes -1200.00 only if the
    // exporter stores unsigned debit amounts. Here the value is positive,
    // so verify the parsed magnitude and date order through a signed value map.
    const signedMap: CsvColumnMap = { ...map, valueIndex: 2, outflowIndex: null };
    const result = parseCsv(text, signedMap, "dmy");
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      date: "2024-04-03",
      payee: "Rent payment",
      category: "Housing",
      reference: "A-1",
    });
    expect(formatMoney(result.rows[0]?.amount ?? { num: 0n, denom: 1n }, 100n)).toBe(
      "1200.00",
    );
    const flow = parseCsv(text, map, "dmy");
    expect(flow.rows).toHaveLength(1);
    expect(formatMoney(flow.rows[0]?.amount ?? { num: 0n, denom: 1n }, 100n)).toBe(
      "-1200.00",
    );
  });

  it("threads manual CSV maps and date formats through parseImportFile", () => {
    const text = `When,Text,Debit,Credit
04/03/2024,Shop,12.50,
`;
    const map: CsvColumnMap = {
      dateIndex: 0,
      descriptionIndex: 1,
      memoIndex: null,
      valueIndex: null,
      outflowIndex: 2,
      inflowIndex: 3,
      categoryIndex: null,
      referenceIndex: null,
    };
    const result = parseImportFile("bank.csv", text, {
      dateFormat: "dmy",
      csvMap: map,
    });
    expect(result.source).toBe("csv");
    expect(result.rows[0]).toMatchObject({
      date: "2024-03-04",
      payee: "Shop",
    });
  });
});
