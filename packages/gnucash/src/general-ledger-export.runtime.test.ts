// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />

/**
 * Runtime spike for `general-ledger-export.ts`'s chosen XLSX dependency
 * (`json-as-xlsx`, wrapping `@e965/xlsx` + `fflate`): confirms it produces a
 * real, Excel-openable `.xlsx` file *inside the actual Workers runtime*
 * (workerd), not just under plain Node. A library that behaves under Node
 * can still reach for `fs`, real OS temp files, or other primitives a
 * Worker doesn't have (this is exactly why `exceljs` was ruled out at plan
 * time), so this is checked for real, in workerd, before
 * `serializeGeneralLedgerXlsx` is allowed to rely on it anywhere else --
 * this file is colocated with that module for that reason -- it is picked
 * up by `vitest.runtime.config.ts`'s same include pattern as every other
 * `*.runtime.test.ts` file, just not placed under `packages/testkit` like
 * the app/Book runtime tests, since this one only exercises a plain
 * dependency of this package (so it can declare it directly, instead of
 * relying on cross-package hoisting), with no Durable Object/KV/R2 bindings
 * needed.
 *
 * Three independent checks, deliberately not just one:
 *  1. The output starts with the real ZIP local-file-header magic bytes
 *     (`PK\x03\x04`) -- every `.xlsx` is a ZIP container, so a
 *     stub/placeholder output would fail this immediately.
 *  2. The bytes parse back with `@e965/xlsx`'s own reader (the same library
 *     doing the writing, but exercising its independent read path) and the
 *     expected sheet name and cell values come back out -- not just "looks
 *     like a zip", but "is actually readable as the workbook we asked for".
 *  3. The output isn't a trivially small/empty ZIP that happens to start
 *     with the right magic bytes.
 */
import { read as readXlsx, utils } from "@e965/xlsx";
import xlsxWrite from "json-as-xlsx";
import { describe, expect, it } from "vitest";

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

function writeSample(): ArrayBuffer {
  const bytes = xlsxWrite(
    [
      {
        sheet: "General Ledger",
        columns: [
          { label: "Date", value: "date" },
          { label: "Account", value: "account" },
          { label: "Debit", value: "debit" },
        ],
        content: [
          { date: "2026-03-01", account: "Assets:Bank:Checking", debit: "42.17" },
        ],
      },
    ],
    { writeMode: "write", writeOptions: { type: "array" } },
  );
  if (!bytes) throw new Error("json-as-xlsx returned no workbook");
  return bytes;
}

describe("json-as-xlsx in the real workerd runtime", () => {
  it("writes a real ZIP-backed .xlsx file, not a stub", () => {
    const bytes = writeSample();
    const out = new Uint8Array(bytes);
    expect(out.byteLength).toBeGreaterThan(0);
    expect(Array.from(out.slice(0, 4))).toEqual(ZIP_MAGIC);
  });

  it("round-trips through @e965/xlsx's own reader with the right sheet and cell values", () => {
    const workbook = readXlsx(new Uint8Array(writeSample()), { type: "array" });
    expect(workbook.SheetNames).toEqual(["General Ledger"]);
    const sheet = workbook.Sheets["General Ledger"];
    expect(sheet).toBeDefined();
    const rows = utils.sheet_to_json<Record<string, string>>(sheet as never);
    expect(rows).toEqual([
      { Date: "2026-03-01", Account: "Assets:Bank:Checking", Debit: "42.17" },
    ]);
  });

  it("produces output that doesn't collapse to an empty or trivially small ZIP", () => {
    // A hand-rolled "fake xlsx" stub could still start with the ZIP magic
    // bytes (e.g. a single empty entry); a real workbook with real sheet
    // XML, shared strings and relationships is reliably well over 1 KB even
    // for one tiny row, so this catches a regression back to a placeholder.
    expect(writeSample().byteLength).toBeGreaterThan(1024);
  });
});
