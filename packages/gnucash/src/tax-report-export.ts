// SPDX-License-Identifier: AGPL-3.0-only

/**
 * CSV and XLSX serializers for the Schedule C / Schedule E tax reports
 * (`apps/web/src/reports.ts`'s `scheduleCReport`/`scheduleEReport`).
 *
 * No general-ledger CSV/XLSX export infrastructure exists on `main` yet (a
 * separate, concurrently-run phase owns that), so this is a small,
 * self-contained serializer scoped to just these two reports rather than a
 * shared "report export" module -- see the Schedule C/E PR description for
 * why, and reconcile with that infrastructure once it lands.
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

export interface ScheduleExportOptions {
  readonly scheduleLabel: string; // e.g. "Schedule C"
  readonly periodLabel: string; // e.g. "2024-01-01 to 2024-12-31"
  readonly qjv: boolean;
  readonly filerALabel?: string;
  readonly filerBLabel?: string;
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
    `# ${options.scheduleLabel} -- ${options.periodLabel}`,
    "# Not tax advice. Review every line with your tax professional before filing.",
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
  const data = [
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
