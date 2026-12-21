// SPDX-License-Identifier: AGPL-3.0-only

import { read as readXlsx, utils } from "@e965/xlsx";
import { describe, expect, it } from "vitest";

import { money } from "./money.ts";
import {
  type ScheduleExportRow,
  serializeScheduleCsv,
  serializeScheduleXlsx,
  serializeTaxTxf,
} from "./tax-report-export.ts";

const ROWS: ScheduleExportRow[] = [
  {
    code: "N293",
    label: "Gross receipts or sales",
    kind: "income",
    amount: money(100000n, 100n),
  },
  { code: "N304", label: "Advertising", kind: "expense", amount: money(4200n, 100n) },
];

describe("serializeScheduleCsv", () => {
  it("renders a header, the disclaimer comment line and one row per tax line", () => {
    const csv = serializeScheduleCsv(ROWS, {
      scheduleLabel: "Schedule C",
      periodLabel: "2024-01-01 to 2024-12-31",
      qjv: false,
    });
    expect(csv).toContain("Not tax advice");
    expect(csv).toContain("Code,Line,Type,Amount");
    expect(csv).toContain("N293,Gross receipts or sales,income,1000.00");
    expect(csv).toContain("N304,Advertising,expense,42.00");
  });

  it("adds Filer A/B columns when the QJV split is on, summing back to the total", () => {
    const qjvRows: ScheduleExportRow[] = [
      {
        code: "N293",
        label: "Gross receipts or sales",
        kind: "income",
        amount: money(10001n, 100n),
        filerA: money(5001n, 100n),
        filerB: money(5000n, 100n),
      },
    ];
    const csv = serializeScheduleCsv(qjvRows, {
      scheduleLabel: "Schedule C",
      periodLabel: "all of 2024",
      qjv: true,
      filerALabel: "Alex",
      filerBLabel: "Sam",
    });
    expect(csv).toContain("Code,Line,Type,Total,Alex,Sam");
    expect(csv).toContain("N293,Gross receipts or sales,income,100.01,50.01,50.00");
  });

  it("quotes a line label containing a comma", () => {
    const csv = serializeScheduleCsv(
      [
        {
          code: "N302",
          label: "Other, miscellaneous",
          kind: "expense",
          amount: money(0n),
        },
      ],
      { scheduleLabel: "Schedule C", periodLabel: "2024", qjv: false },
    );
    expect(csv).toContain('"Other, miscellaneous"');
  });
});

const DISCLAIMER =
  "This report reshapes your own real numbers into this IRS schedule's line items. It is not tax advice, and Saldima is not a tax preparer.";

const UNMAPPED = [
  { name: "Bank fees", kind: "expense" as const, amount: money(1250n, 100n) },
  { name: "Gifts, misc", kind: "income" as const, amount: money(500n, 100n) },
];

describe("schedule exports carry the disclaimer and the accounts left out", () => {
  it("CSV: the full disclaimer, and every unmapped account by name, type and amount", () => {
    const csv = serializeScheduleCsv(ROWS, {
      scheduleLabel: "Schedule C",
      periodLabel: "2024",
      qjv: false,
      disclaimer: DISCLAIMER,
      unmapped: UNMAPPED,
    });
    // Each note is one quoted cell, so its commas never split it across columns.
    expect(csv).toContain(`"# Not tax advice. ${DISCLAIMER}"`);
    expect(csv).toContain(
      '"# Not included in the totals (no Schedule C line mapped): Bank fees (expense, 12.50)"',
    );
    expect(csv).toContain(
      '"# Not included in the totals (no Schedule C line mapped): Gifts, misc (income, 5.00)"',
    );
  });

  it("XLSX: opens on a 'Not tax advice' sheet with the disclaimer and the unmapped accounts, then the schedule itself", () => {
    const bytes = serializeScheduleXlsx(ROWS, {
      scheduleLabel: "Schedule C",
      periodLabel: "2024",
      qjv: false,
      disclaimer: DISCLAIMER,
      unmapped: UNMAPPED,
    });
    const workbook = readXlsx(bytes, { type: "array" });
    expect(workbook.SheetNames).toEqual(["Not tax advice - read first", "Schedule C"]);
    const notes = utils
      .sheet_to_json<string[]>(
        workbook.Sheets["Not tax advice - read first"] as never,
        {
          header: 1,
        },
      )
      .map((row) => row.join(" | "));
    expect(notes).toContain(`Not tax advice. ${DISCLAIMER}`);
    expect(notes).toContain("Schedule C -- 2024");
    expect(notes).toContain(
      "Not included in the totals (no Schedule C line mapped): Bank fees (expense, 12.50)",
    );
    const data = utils.sheet_to_json<Record<string, string>>(
      workbook.Sheets["Schedule C"] as never,
    );
    expect(data[0]).toMatchObject({ Code: "N293", Amount: "1000.00" });
  });
});

describe("serializeScheduleXlsx", () => {
  it("produces real zip-magic-byte XLSX bytes for a plain (non-QJV) report", () => {
    const bytes = serializeScheduleXlsx(ROWS, {
      scheduleLabel: "Schedule C",
      periodLabel: "2024-01-01 to 2024-12-31",
      qjv: false,
    });
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes[0]).toBe(0x50); // "P"
    expect(bytes[1]).toBe(0x4b); // "K"
  });

  it("produces real zip-magic-byte XLSX bytes with Filer A/B columns for a QJV report", () => {
    const qjvRows: ScheduleExportRow[] = [
      {
        code: "N293",
        label: "Gross receipts or sales",
        kind: "income",
        amount: money(10001n, 100n),
        filerA: money(5001n, 100n),
        filerB: money(5000n, 100n),
      },
    ];
    const bytes = serializeScheduleXlsx(qjvRows, {
      scheduleLabel: "Schedule C",
      periodLabel: "2024",
      qjv: true,
      filerALabel: "Alex",
      filerBLabel: "Sam",
    });
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.length).toBeGreaterThan(500);
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
  });

  it("produces valid bytes for an empty report (no rows)", () => {
    const bytes = serializeScheduleXlsx([], {
      scheduleLabel: "Schedule E",
      periodLabel: "all time",
      qjv: false,
    });
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
  });
});

describe("serializeTaxTxf", () => {
  it("writes V042 header and signed TS records", () => {
    const text = serializeTaxTxf(
      [
        {
          code: "N293",
          kind: "income",
          accountName: "Sales",
          amount: money(15000n, 100n),
        },
        {
          code: "N304",
          kind: "expense",
          accountName: "Advertising",
          amount: money(2500n, 100n),
        },
      ],
      { preparedDate: "12/20/2026" },
    );
    expect(text).toBe(
      [
        "V042",
        "ASaldima",
        "12/20/2026",
        "^",
        "TS",
        "N293",
        "C0",
        "L1",
        "$150.00",
        "^",
        "TS",
        "N304",
        "C0",
        "L1",
        "$-25.00",
        "^",
      ].join("\n") + "\n",
    );
    expect(() => serializeTaxTxf([], { preparedDate: "2026-12-20" })).toThrow(
      /preparedDate/,
    );
  });
});
