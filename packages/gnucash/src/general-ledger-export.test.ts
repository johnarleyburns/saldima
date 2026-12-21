// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { read as readXlsx, utils } from "@e965/xlsx";
import { describe, expect, it } from "vitest";

import {
  type GeneralLedgerAccount,
  type GeneralLedgerReport,
  type GeneralLedgerRow,
  serializeGeneralLedgerCsv,
  serializeGeneralLedgerXlsx,
} from "./general-ledger-export.ts";
import { addMoney, money, negateMoney } from "./money.ts";
import { GncXmlDocument } from "./xml-document.ts";

const accounts: GeneralLedgerAccount[] = [
  { guid: "bank", name: "Checking", parent_guid: "assets-bank" },
  { guid: "assets-bank", name: "Bank", parent_guid: "assets" },
  { guid: "assets", name: "Assets", parent_guid: null },
  { guid: "equity", name: "Opening Balances", parent_guid: null },
  { guid: "sales", name: "Sales", parent_guid: null },
  { guid: "rent", name: "Rent", parent_guid: null },
  { guid: "unused", name: "Dormant Account", parent_guid: null },
];

function row(
  partial: Partial<GeneralLedgerRow> & Pick<GeneralLedgerRow, "date" | "accountGuid">,
): GeneralLedgerRow {
  return {
    description: "",
    debit: money(0n),
    credit: money(0n),
    ...partial,
  };
}

/** Minimal reader for `escapeCsvCell`'s own quoting convention (quote-wrap on `,`/`"`/newline, `""` escapes a literal quote) -- enough to reverse what `serializeGeneralLedgerCsv` writes, without pulling in a second package's CSV parser. */
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      cells.push(cell);
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell);
  return cells;
}

function parseCsvLines(csv: string): string[][] {
  return csv.trimEnd().split("\n").map(parseCsvLine);
}

async function readXlsxSheet(
  bytes: Uint8Array,
  sheetName = "General Ledger",
): Promise<Record<string, string>[]> {
  const workbook = readXlsx(bytes, { type: "array" });
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) throw new Error(`missing sheet ${sheetName}`);
  return utils.sheet_to_json<Record<string, string>>(sheet as never);
}

describe("serializeGeneralLedgerCsv", () => {
  it("emits just the header for a book with zero transactions", () => {
    const report: GeneralLedgerReport = { rows: [] };
    expect(serializeGeneralLedgerCsv(report, accounts)).toBe(
      "Date,Account,Description,Memo,Debit,Credit,Running Balance\n",
    );
  });

  it("resolves full account paths, not bare names", () => {
    const report: GeneralLedgerReport = {
      rows: [
        row({
          date: "2026-02-10",
          accountGuid: "bank",
          description: "Opening deposit",
          debit: money(10_000n, 100n),
        }),
      ],
    };
    const [, dataLine] = parseCsvLines(serializeGeneralLedgerCsv(report, accounts));
    expect(dataLine?.[1]).toBe("Assets:Bank:Checking");
  });

  it("splits a multi-split transaction into one row per split, each tying to its own account", () => {
    // One payment, three-way split: rent plus a utilities share, both paid
    // out of the bank account -- the classic "general journal" shape a
    // single-account register would never show in full.
    const report: GeneralLedgerReport = {
      rows: [
        row({
          date: "2026-03-01",
          accountGuid: "bank",
          description: "Landlord combined payment",
          credit: money(15_000n, 100n),
        }),
        row({
          date: "2026-03-01",
          accountGuid: "rent",
          description: "Landlord combined payment",
          memo: "March rent",
          debit: money(12_000n, 100n),
        }),
        row({
          date: "2026-03-01",
          accountGuid: "sales",
          description: "Landlord combined payment",
          memo: "Reimbursed utilities",
          debit: money(3_000n, 100n),
        }),
      ],
    };
    const lines = parseCsvLines(serializeGeneralLedgerCsv(report, accounts));
    expect(lines).toHaveLength(4); // header + 3 splits
    expect(lines[1]).toEqual([
      "2026-03-01",
      "Assets:Bank:Checking",
      "Landlord combined payment",
      "",
      "",
      "150.00",
      "",
    ]);
    expect(lines[2]).toEqual([
      "2026-03-01",
      "Rent",
      "Landlord combined payment",
      "March rent",
      "120.00",
      "",
      "",
    ]);
    expect(lines[3]).toEqual([
      "2026-03-01",
      "Sales",
      "Landlord combined payment",
      "Reimbursed utilities",
      "30.00",
      "",
      "",
    ]);
  });

  it("includes an account with no activity in path resolution without emitting a row for it", () => {
    // "Dormant Account" never appears in `report.rows` (no splits), but
    // must not blow up path resolution for everything else, and must
    // produce zero rows of its own.
    const report: GeneralLedgerReport = {
      rows: [
        row({ date: "2026-01-01", accountGuid: "sales", debit: money(500n, 100n) }),
      ],
    };
    const csv = serializeGeneralLedgerCsv(report, accounts);
    expect(csv).not.toContain("Dormant Account");
    expect(parseCsvLines(csv)).toHaveLength(2); // header + 1 row
  });

  it("leaves the running balance column blank in general-ledger mode (no single account to track)", () => {
    const report: GeneralLedgerReport = {
      rows: [
        row({ date: "2026-01-01", accountGuid: "bank", debit: money(100n, 100n) }),
      ],
    };
    const [, dataLine] = parseCsvLines(serializeGeneralLedgerCsv(report, accounts));
    expect(dataLine?.[6]).toBe("");
  });

  it("fills in the running balance column when the caller supplies one (register-shaped input)", () => {
    const report: GeneralLedgerReport = {
      rows: [
        row({
          date: "2026-01-01",
          accountGuid: "bank",
          debit: money(100n, 100n),
          runningBalance: money(100n, 100n),
        }),
      ],
    };
    const [, dataLine] = parseCsvLines(serializeGeneralLedgerCsv(report, accounts));
    expect(dataLine?.[6]).toBe("1.00");
  });

  it("quotes a description containing a comma", () => {
    const report: GeneralLedgerReport = {
      rows: [
        row({
          date: "2026-01-01",
          accountGuid: "bank",
          description: "Smith, Jones & Co.",
          debit: money(100n, 100n),
        }),
      ],
    };
    const csv = serializeGeneralLedgerCsv(report, accounts);
    expect(csv).toContain('"Smith, Jones & Co."');
  });

  it("leaves a zero debit or credit blank rather than printing 0.00", () => {
    const report: GeneralLedgerReport = {
      rows: [
        row({
          date: "2026-01-01",
          accountGuid: "bank",
          debit: money(100n, 100n),
          credit: money(0n),
        }),
      ],
    };
    const [, dataLine] = parseCsvLines(serializeGeneralLedgerCsv(report, accounts));
    expect(dataLine?.[4]).toBe("1.00");
    expect(dataLine?.[5]).toBe("");
  });

  it("falls back to '(unknown account)' for a split referencing an account guid not in the given account list", () => {
    const report: GeneralLedgerReport = {
      rows: [
        row({
          date: "2026-01-01",
          accountGuid: "does-not-exist",
          debit: money(100n, 100n),
        }),
      ],
    };
    const [, dataLine] = parseCsvLines(serializeGeneralLedgerCsv(report, accounts));
    expect(dataLine?.[1]).toBe("(unknown account)");
  });

  it("doesn't loop forever on a cyclic parent chain -- a malformed book, but a bug here would hang the export, not just mislabel one account", () => {
    const cyclic: GeneralLedgerAccount[] = [
      { guid: "a", name: "A", parent_guid: "b" },
      { guid: "b", name: "B", parent_guid: "a" },
    ];
    const report: GeneralLedgerReport = {
      rows: [row({ date: "2026-01-01", accountGuid: "a", debit: money(100n, 100n) })],
    };
    const [, dataLine] = parseCsvLines(serializeGeneralLedgerCsv(report, cyclic));
    // Breaks the cycle rather than hanging; the exact label isn't the
    // point, termination is.
    expect(dataLine?.[1]).toContain("A");
  });
});

describe("serializeGeneralLedgerXlsx", () => {
  it("writes a real, parseable .xlsx with the same rows as the CSV export", async () => {
    const report: GeneralLedgerReport = {
      rows: [
        row({
          date: "2026-03-01",
          accountGuid: "bank",
          description: "Landlord combined payment",
          credit: money(15_000n, 100n),
        }),
        row({
          date: "2026-03-01",
          accountGuid: "rent",
          description: "Landlord combined payment",
          memo: "March rent",
          debit: money(12_000n, 100n),
        }),
      ],
    };
    const bytes = serializeGeneralLedgerXlsx(report, accounts);
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const rows = await readXlsxSheet(bytes);
    expect(rows).toEqual([
      {
        Date: "2026-03-01",
        Account: "Assets:Bank:Checking",
        Description: "Landlord combined payment",
        Credit: "150.00",
      },
      {
        Date: "2026-03-01",
        Account: "Rent",
        Description: "Landlord combined payment",
        Memo: "March rent",
        Debit: "120.00",
      },
    ]);
  });

  it("fills in the Running Balance column when the caller supplies one (register-shaped input)", async () => {
    const report: GeneralLedgerReport = {
      rows: [
        row({
          date: "2026-01-01",
          accountGuid: "bank",
          debit: money(100n, 100n),
          runningBalance: money(100n, 100n),
        }),
      ],
    };
    const bytes = serializeGeneralLedgerXlsx(report, accounts);
    const rows = await readXlsxSheet(bytes);
    expect(rows).toEqual([
      {
        Date: "2026-01-01",
        Account: "Assets:Bank:Checking",
        Debit: "1.00",
        "Running Balance": "1.00",
      },
    ]);
  });

  it("still writes a valid (empty) workbook for zero transactions", async () => {
    const bytes = serializeGeneralLedgerXlsx({ rows: [] }, accounts);
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const rows = await readXlsxSheet(bytes);
    expect(rows).toEqual([]);
  });
});

// Real-fixture regression check, the same fixture and tie-out discipline
// `apps/web/src/reports.test.ts`'s "reports against the real Gronewald
// fixture" suite (added for PR #135) already uses: the Gronewald December
// 2024 general ledger slice (22 accounts, 2429 transactions) rather than a
// hand-built toy book, so a serializer bug that only shows up at real-world
// scale -- multi-currency splits, deep hierarchy, thousands of rows -- can't
// hide behind a tidy fixture.
const gronewaldFixture = fileURLToPath(
  new URL("../../../fixtures/books/gronewald-gl-2024-12.gnucash", import.meta.url),
);

let gronewaldLoad:
  | Promise<{
      accounts: GeneralLedgerAccount[];
      report: GeneralLedgerReport;
      splitCount: number;
    }>
  | undefined;

/** Parse the read-only Gronewald fixture once per test file, not once per test. */
function loadGronewald(): Promise<{
  accounts: GeneralLedgerAccount[];
  report: GeneralLedgerReport;
  splitCount: number;
}> {
  gronewaldLoad ??= (async () => {
    const xml = gunzipSync(await readFile(gronewaldFixture)).toString("utf8");
    const document = GncXmlDocument.parse(xml);
    const glAccounts: GeneralLedgerAccount[] = document.accounts().map((account) => ({
      guid: account.guid,
      name: account.name,
      parent_guid: account.parentGuid,
    }));
    const rows: GeneralLedgerRow[] = [];
    let splitCount = 0;
    for (const transaction of document.transactions()) {
      for (const split of transaction.splits) {
        splitCount += 1;
        rows.push({
          date: transaction.datePosted,
          description: transaction.description,
          memo: split.memo || undefined,
          accountGuid: split.accountGuid,
          debit: split.value.num > 0n ? split.value : money(0n),
          credit: split.value.num < 0n ? negateMoney(split.value) : money(0n),
        });
      }
    }
    return { accounts: glAccounts, report: { rows }, splitCount };
  })();
  return gronewaldLoad;
}

describe("general ledger export against the real Gronewald fixture", () => {
  it("CSV export has one data row per split and ties out debits to credits", async () => {
    const { accounts: glAccounts, report, splitCount } = await loadGronewald();
    expect(splitCount).toBeGreaterThan(2000);
    const csv = serializeGeneralLedgerCsv(report, glAccounts);
    const lines = parseCsvLines(csv);
    expect(lines).toHaveLength(splitCount + 1); // + header

    let totalDebits = money(0n);
    let totalCredits = money(0n);
    for (const line of lines.slice(1)) {
      const debit = line[4];
      const credit = line[5];
      if (debit)
        totalDebits = addMoney(
          totalDebits,
          money(BigInt(Math.round(Number(debit) * 100)), 100n),
        );
      if (credit)
        totalCredits = addMoney(
          totalCredits,
          money(BigInt(Math.round(Number(credit) * 100)), 100n),
        );
    }
    expect(totalDebits.num).toBe(totalCredits.num);
  });

  it("XLSX export round-trips the same row count and debit/credit tie-out as the CSV", async () => {
    const { accounts: glAccounts, report, splitCount } = await loadGronewald();
    const bytes = serializeGeneralLedgerXlsx(report, glAccounts);
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const rows = await readXlsxSheet(bytes);
    expect(rows).toHaveLength(splitCount);

    let totalDebits = 0n;
    let totalCredits = 0n;
    for (const sheetRow of rows) {
      if (sheetRow.Debit)
        totalDebits += BigInt(Math.round(Number(sheetRow.Debit) * 100));
      if (sheetRow.Credit)
        totalCredits += BigInt(Math.round(Number(sheetRow.Credit) * 100));
    }
    expect(totalDebits).toBe(totalCredits);
  }, 20_000);

  it("every account referenced by a split resolves to a non-empty path", async () => {
    const { accounts: glAccounts, report } = await loadGronewald();
    const csv = serializeGeneralLedgerCsv(report, glAccounts);
    expect(csv).not.toContain("(unknown account)");
  });
});
