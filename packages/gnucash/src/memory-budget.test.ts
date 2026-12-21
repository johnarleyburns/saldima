// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Two kinds of check on the import caps in `memory-budget.ts`:
 *
 * 1. The arithmetic: every cap, at its worst case, stays under the ceiling
 *    -- so changing a cap or a measured ratio without re-deriving the other
 *    fails here instead of shipping a cap that no longer bounds anything.
 * 2. The measurement itself, re-run on a real book: if the parsed document
 *    model ever starts holding much more memory per byte of XML or per
 *    transaction than the ratios the caps were derived from, this fails,
 *    because the caps would then be letting through books that no longer
 *    fit.
 *
 * How the ratios were first measured (repeat this to re-derive them): each
 * fixture was read through the real `readBookDocument` /
 * `readSqliteBookDocument` in Node with `--expose-gc`, recording
 * `process.memoryUsage()` after two full GCs before and after (retained),
 * and the smallest `--max-old-space-size` (with `--max-semi-space-size=1`)
 * that lets the import plus the save path (`serialize`, `TextEncoder`,
 * gzip) finish (peak). Cross-checked in workerd by loading the same
 * fixtures into a Worker and reading the process's RSS growth per
 * document held.
 */

import { readFile } from "node:fs/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import {
  DOCUMENT_BYTES_PER_TRANSACTION,
  DURABLE_OBJECT_MEMORY_LIMIT_BYTES,
  IMPORT_MEMORY_CEILING_BYTES,
  IMPORT_PEAK_BYTES_PER_XML_BYTE,
  MAX_BOOK_IMPORT_BYTES,
  MAX_BOOK_XML_BYTES,
  MAX_IMPORTED_TRANSACTIONS,
  MAX_SQLITE_XML_BYTES,
  MAX_STATEMENT_IMPORT_BYTES,
  RESIDENT_ALLOWANCE_BYTES,
  RETAINED_BYTES_PER_XML_BYTE,
  SQLITE_IMPORT_PEAK_BYTES_PER_XML_BYTE,
  STATEMENT_PARSE_PEAK_BYTES_PER_FILE_BYTE,
  XML_RESIDENT_ALLOWANCE_BYTES,
} from "./memory-budget.ts";
import { readBookDocument } from "./xml-document.ts";

const liveBookAtCap = MAX_BOOK_XML_BYTES * RETAINED_BYTES_PER_XML_BYTE;

describe("import caps fit the Durable Object's memory", () => {
  it("leaves headroom under the 128 MB Durable Object limit", () => {
    expect(IMPORT_MEMORY_CEILING_BYTES).toBeLessThanOrEqual(
      DURABLE_OBJECT_MEMORY_LIMIT_BYTES * 0.92,
    );
  });

  it("bounds a streaming XML upload's peak at the XML cap", () => {
    expect(
      XML_RESIDENT_ALLOWANCE_BYTES +
        MAX_BOOK_XML_BYTES * IMPORT_PEAK_BYTES_PER_XML_BYTE,
    ).toBeLessThanOrEqual(IMPORT_MEMORY_CEILING_BYTES);
    expect(
      XML_RESIDENT_ALLOWANCE_BYTES + MAX_BOOK_XML_BYTES * RETAINED_BYTES_PER_XML_BYTE,
    ).toBeLessThanOrEqual(IMPORT_MEMORY_CEILING_BYTES);
    expect(MAX_BOOK_IMPORT_BYTES).toBeLessThanOrEqual(MAX_BOOK_XML_BYTES);
    // Full Gronewald fixture (119.04 MiB XML) must fit under the cap.
    expect(MAX_BOOK_XML_BYTES).toBeGreaterThanOrEqual(119.05 * 1024 * 1024);
  });

  it("keeps the older SQLite reader under the ceiling at its smaller cap", () => {
    expect(
      RESIDENT_ALLOWANCE_BYTES +
        MAX_SQLITE_XML_BYTES * SQLITE_IMPORT_PEAK_BYTES_PER_XML_BYTE,
    ).toBeLessThanOrEqual(IMPORT_MEMORY_CEILING_BYTES);
  });

  it("bounds a statement or IIF upload's parse alongside a book at the cap", () => {
    expect(
      RESIDENT_ALLOWANCE_BYTES +
        liveBookAtCap +
        MAX_STATEMENT_IMPORT_BYTES * STATEMENT_PARSE_PEAK_BYTES_PER_FILE_BYTE,
    ).toBeLessThanOrEqual(IMPORT_MEMORY_CEILING_BYTES);
  });

  it("bounds what committing one statement or IIF upload adds to that book", () => {
    expect(
      RESIDENT_ALLOWANCE_BYTES +
        liveBookAtCap +
        MAX_IMPORTED_TRANSACTIONS * DOCUMENT_BYTES_PER_TRANSACTION,
    ).toBeLessThanOrEqual(IMPORT_MEMORY_CEILING_BYTES);
  });
});

/** A forced full GC; Node only exposes one behind `--expose-gc`. */
function gc(): void {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  collect();
  collect();
}

describe("the parsed document model still fits the measured ratios", () => {
  it("holds a real book in no more memory than the caps assume", async () => {
    // One real year of a German SME's general ledger: 2,429 transactions,
    // 2.8 MB of XML in a 0.23 MB gzip file. Measured: 17 MB retained before
    // the compact-representation work (steps A-D of the memory-budget risk
    // tracked in `docs/plans/P0.md`); 4.6 MB retained after step D
    // columnarized transactions/splits (the last of the high-cardinality
    // data -- accounts/commodities, low-cardinality, were already
    // columnarized in step C). The much larger `gronewald-gl-full.gnucash`
    // fixture (102,429 transactions, 256,232 splits, 118.7 MB of XML) shows
    // the same shape: 671 MB retained before step D, 115 MB after.
    const bytes = new Uint8Array(
      await readFile(
        new URL(
          "../../../fixtures/books/gronewald-gl-2024-12.gnucash",
          import.meta.url,
        ),
      ),
    );
    gc();
    const before = process.memoryUsage();
    const document = await readBookDocument(bytes);
    gc();
    const after = process.memoryUsage();
    const retained =
      after.heapUsed + after.external - before.heapUsed - before.external;
    let xmlBytes = 0;
    for (const chunk of document.serializeChunks()) xmlBytes += chunk.length;
    const transactions = document.transactions().length;

    // Small fixtures include a fixed ~1-3 MB V8/JIT/external-memory
    // baseline in process.memoryUsage() that is amortized away on the 100k+
    // transaction book the caps were derived from; allow that fixed overhead
    // here while the large-book cap arithmetic is checked separately above.
    const fixedRuntimeAllowance = 4 * 1024 * 1024;
    expect(transactions).toBe(2429);
    expect(retained).toBeLessThanOrEqual(
      xmlBytes * RETAINED_BYTES_PER_XML_BYTE + fixedRuntimeAllowance,
    );
    expect(retained).toBeLessThanOrEqual(
      transactions * DOCUMENT_BYTES_PER_TRANSACTION + fixedRuntimeAllowance,
    );
    // Guards the guard: a measurement that came back near zero would mean
    // the GC above did not run and the bound was never really checked.
    expect(retained).toBeGreaterThan(1024 * 64);
  });
});
