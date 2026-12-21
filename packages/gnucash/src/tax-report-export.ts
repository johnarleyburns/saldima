// SPDX-License-Identifier: AGPL-3.0-only

/**
 * CSV and XLSX serializers for the Schedule C / Schedule E tax reports
 * (`apps/web/src/reports.ts`'s `scheduleCReport`/`scheduleEReport`).
 *
 * A small serializer scoped to just these two reports (built alongside,
 * not on top of, `general-ledger-export.ts`; the two share only the
 * `json-as-xlsx` dependency). Both formats always carry the "not tax
 * advice" disclaimer and list every income/expense account left out of the
 * totals for having no line mapped -- the same two things the report page
 * itself never lets a reader miss, since this file is what actually gets
 * handed to a tax professional.
 */

import xlsx from "json-as-xlsx";

import { formatMoney, type Money } from "./money.ts";

export interface ScheduleExportRow {
  /** The TXF line code; blank on a `"total"` row. */
  readonly code: string;
  readonly label: string;
  /** `"total"` marks a summary row (total income, total expenses, net profit or loss). */
  readonly kind: "income" | "expense" | "total";
  /** Total across both filers (or the only filer, outside a QJV split). */
  readonly amount: Money;
  /** Present only when the report was generated with the QJV split toggled on. */
  readonly filerA?: Money;
  readonly filerB?: Money;
}

/** An income/expense account with activity but no tax line, excluded from the totals. */
export interface ScheduleExportUnmappedAccount {
  readonly name: string;
  readonly kind: "income" | "expense";
  readonly amount: Money;
}

export interface ScheduleExportOptions {
  readonly scheduleLabel: string; // e.g. "Schedule C"
  readonly periodLabel: string; // e.g. "2024-01-01 to 2024-12-31"
  readonly qjv: boolean;
  readonly filerALabel?: string;
  readonly filerBLabel?: string;
  /** The report page's own full disclaimer text; a short default is used if omitted. */
  readonly disclaimer?: string;
  readonly unmapped?: readonly ScheduleExportUnmappedAccount[];
}

const DEFAULT_DISCLAIMER =
  "Review every line with your tax professional before filing.";

/** The lines both formats put before the schedule itself: title, disclaimer, and what was left out. */
function noteLines(options: ScheduleExportOptions): string[] {
  return [
    `${options.scheduleLabel} -- ${options.periodLabel}`,
    `Not tax advice. ${options.disclaimer ?? DEFAULT_DISCLAIMER}`,
    ...(options.unmapped ?? []).map(
      (account) =>
        `Not included in the totals (no ${options.scheduleLabel} line mapped): ${account.name} (${account.kind}, ${formatMoney(account.amount, 100n)})`,
    ),
  ];
}

function escapeCsvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** A plain CSV rendering of a Schedule C/E report, one row per tax line with activity. */
export function serializeScheduleCsv(
  rows: readonly ScheduleExportRow[],
  options: ScheduleExportOptions,
): string {
  const header = options.qjv
    ? [
        "Code",
        "Line",
        "Type",
        "Total",
        options.filerALabel ?? "Filer A",
        options.filerBLabel ?? "Filer B",
      ]
    : ["Code", "Line", "Type", "Amount"];
  const lines = [
    // One quoted cell per note line, so a comma inside an account name or
    // the disclaimer never splits it across spreadsheet columns.
    ...noteLines(options).map((note) => escapeCsvCell(`# ${note}`)),
    header.map(escapeCsvCell).join(","),
  ];
  for (const row of rows) {
    const cells = options.qjv
      ? [
          row.code,
          row.label,
          row.kind,
          formatMoney(row.amount, 100n),
          formatMoney(row.filerA ?? row.amount, 100n),
          formatMoney(row.filerB ?? row.amount, 100n),
        ]
      : [row.code, row.label, row.kind, formatMoney(row.amount, 100n)];
    lines.push(cells.map(escapeCsvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * A real `.xlsx` workbook (verified Excel-openable zip bytes, see
 * `tax-report-export.runtime.test.ts`) via `json-as-xlsx` (MIT, wraps the
 * Apache-2.0 `@e965/xlsx` fork of SheetJS plus the MIT `fflate` deflate
 * implementation -- all allowed by `pnpm check:licenses`).
 */
export function serializeScheduleXlsx(
  rows: readonly ScheduleExportRow[],
  options: ScheduleExportOptions,
): Uint8Array {
  const columns = options.qjv
    ? [
        { label: "Code", value: "code" },
        { label: "Line", value: "label" },
        { label: "Type", value: "kind" },
        { label: "Total", value: "total" },
        { label: options.filerALabel ?? "Filer A", value: "filerA" },
        { label: options.filerBLabel ?? "Filer B", value: "filerB" },
      ]
    : [
        { label: "Code", value: "code" },
        { label: "Line", value: "label" },
        { label: "Type", value: "kind" },
        { label: "Amount", value: "amount" },
      ];
  const content = rows.map((row) => ({
    code: row.code,
    label: row.label,
    kind: row.kind,
    amount: formatMoney(row.amount, 100n),
    total: formatMoney(row.amount, 100n),
    filerA: formatMoney(row.filerA ?? row.amount, 100n),
    filerB: formatMoney(row.filerB ?? row.amount, 100n),
  }));
  // Excel opens on the first sheet, so the disclaimer sheet comes first --
  // prominent, not a footnote below the numbers.
  const data = [
    {
      sheet: "Not tax advice - read first",
      columns: [{ label: "Read this before using the schedule", value: "note" }],
      content: noteLines(options).map((note) => ({ note })),
    },
    {
      sheet: options.scheduleLabel,
      columns,
      content,
    },
  ];
  const buffer = xlsx(data, {
    fileName: options.scheduleLabel,
    writeMode: "write",
    writeOptions: { type: "buffer", bookType: "xlsx" },
  }) as unknown as Uint8Array;
  return buffer;
}

/**
 * One account's TXF contribution for the Schedule C / Schedule E tax-line
 * codes. `amount` follows the report's own display convention (income
 * positive, expense positive); {@linkcode serializeTaxTxf} applies TXF's
 * sign convention itself (income positive, expense negative).
 */
export interface TxfAccountEntry {
  readonly code: string;
  readonly kind: "income" | "expense";
  readonly accountName: string;
  readonly amount: Money;
}

export interface TxfExportOptions {
  /** Preparer date in `MM/DD/YYYY` form, written as TXF's third header line. */
  readonly preparedDate: string;
}

/**
 * Serializes Schedule C/E tax-line accounts into Intuit/TurboTax TXF
 * (`V042`), matching desktop GnuCash's Tax Schedule Report/TXF Export
 * shape: `V042`, an `A` producer line, the date, `^`, then one `TS` record
 * per account (`TS`, code, `C0`, `L1`, `$value`, `^`). Expense amounts are
 * written negative and income positive, the way TXF expects them.
 */
export function serializeTaxTxf(
  entries: readonly TxfAccountEntry[],
  options: TxfExportOptions,
): string {
  if (!/^\d{2}\/\d{2}\/\d{4}$/.test(options.preparedDate)) {
    throw new RangeError("preparedDate must be MM/DD/YYYY");
  }
  const lines = ["V042", "ASaldima", options.preparedDate, "^"];
  for (const entry of entries) {
    if (!/^N\d{3}$/.test(entry.code)) {
      throw new RangeError(`invalid TXF code "${entry.code}"`);
    }
    const txfAmount =
      entry.kind === "expense"
        ? { num: -entry.amount.num, denom: entry.amount.denom }
        : entry.amount;
    lines.push("TS", entry.code, "C0", "L1", `$${formatMoney(txfAmount, 100n)}`, "^");
  }
  return `${lines.join("\n")}\n`;
}
