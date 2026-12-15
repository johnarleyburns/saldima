// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";

import { money } from "./money.ts";
import { type ScheduleExportRow, serializeScheduleXlsx } from "./tax-report-export.ts";

/**
 * Runs under workerd (`pnpm test:runtime`), not plain Node, so this is the
 * real check that the XLSX dependency chosen for this report (`json-as-xlsx`,
 * see `tax-report-export.ts`'s module doc) actually works in the runtime
 * this app ships on -- not just in Node.
 */
describe("serializeScheduleXlsx (workerd)", () => {
  it("produces a real zip-magic-byte XLSX workbook, not a stub", () => {
    const rows: ScheduleExportRow[] = [
      {
        code: "N293",
        label: "Gross receipts or sales",
        kind: "income",
        amount: money(100000n, 100n),
      },
      {
        code: "N304",
        label: "Advertising",
        kind: "expense",
        amount: money(4200n, 100n),
      },
    ];
    const bytes = serializeScheduleXlsx(rows, {
      scheduleLabel: "Schedule C",
      periodLabel: "2024-01-01 to 2024-12-31",
      qjv: false,
    });
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.length).toBeGreaterThan(500);
    // Real zip local-file-header magic bytes ("PK\x03\x04"), not a 0-byte or
    // placeholder buffer.
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
  });
});
