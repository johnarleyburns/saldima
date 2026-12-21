// SPDX-License-Identifier: AGPL-3.0-only

/**
 * How big an import may be, derived from how much memory a book actually
 * takes once it is a live `GncXmlDocument` -- not from what seems a
 * reasonable file size. A Cloudflare Durable Object has a hard 128 MB
 * memory limit; the `Book` DO holds the book being served, the request,
 * and (if any SQLite book has been opened in that isolate) sql.js's
 * WebAssembly heap, all in that same 128 MB.
 *
 * Two generations of compact-model work are reflected here:
 *
 * 1. #256-#268 replaced the generic XML DOM with columnar tables and
 *    scoped query indexes.
 * 2. The streaming XML importer + streaming serializer + typed-array
 *    indexes now ingest a GnuCash XML file chunk by chunk without ever
 *    materializing the ~125 MB XML text or the ~2.66M-node DOM, and write
 *    XML back through `CompressionStream` in bounded chunks.
 *
 * Fresh measurements against `gronewald-gl-full.gnucash` (102,429
 * transactions, 256,232 splits, 124.8 MB XML / 119.0 MiB, 10.1 MB gzip):
 * - retained document (heapUsed + external delta after full GC):
 *   ~56.7 MiB total (~0.48 bytes per byte of XML, ~580 bytes/transaction);
 * - peak live-memory delta during streaming import: ~84 MiB (~0.70 bytes
 *   per byte of XML);
 * - `serializeChunks()`: ~2.7s and ~64 KiB bounded output chunks, with no
 *   full XML string or temporary per-transaction node tree;
 * - 2024-12 fixture (2.96 MB XML): tiny retained footprint, streaming
 *   read in tens of milliseconds.
 *
 * Ratios below are rounded conservatively upward from those measurements.
 * The 120 MiB XML cap is intentionally sized to admit the full Gronewald
 * fixture (119.04 MiB XML) while leaving headroom under the 128 MiB DO
 * limit even with V8/GC and the app isolate in the same object.
 *
 * Gzip ratios run 10-15x for GnuCash XML, so the compressed upload size
 * says nothing reliable about memory: the XML text size is what is bounded.
 * sql.js's WebAssembly heap is ~21 MB after opening any SQLite book and
 * stays resident for the isolate's lifetime, so the older SQLite reader
 * keeps its much smaller 4 MiB XML cap.
 *
 * Solution B (apps/web/src/sqlite-book-store.ts) handles plain ledgers at
 * or above 16 MiB decompressed XML by streaming them directly into the
 * Book Durable Object's built-in SQLite (`gcw_lb_*` tables), so neither cap
 * below is what keeps those books inside the 128 MB isolate limit. Rich
 * books that need unmodelled slots/business/scheduled/budget/price objects
 * still use this compact in-memory path under the same caps. Local
 * disposable `workerd` verification imported the full Gronewald fixture
 * through DO SQLite in ~19s and streamed its ~119 MB XML export in ~11s;
 * the 120 MiB XML cap leaves that path's rich-book fallback under the DO
 * ceiling too, while GnuCash SQLite-file uploads keep their 4 MiB cap.
 */

const MiB = 1024 * 1024;

/** Cloudflare's hard per-isolate memory limit for a Durable Object. */
export const DURABLE_OBJECT_MEMORY_LIMIT_BYTES = 128 * MiB;

/**
 * The most any import may bring the DO to: ~90% of the hard limit, leaving
 * ~12 MiB for GC headroom and books whose shape differs from the measured
 * fixtures. The XML streaming path was measured at ~105 MiB live memory
 * including Node/tsx baseline for the full Gronewald fixture; in workerd
 * the code isolate is ~20 MB and sql.js is not instantiated by XML import.
 */
export const IMPORT_MEMORY_CEILING_BYTES = 116 * MiB;

/**
 * Memory the DO has already committed before an XML book import starts:
 * the Worker isolate with this app's code loaded (20 MB allowed). sql.js
 * is only instantiated by the SQLite reader/exporter, not by XML import.
 */
export const XML_RESIDENT_ALLOWANCE_BYTES = 20 * MiB;

/**
 * Memory committed when sql.js may be resident too (SQLite reader/exporter
 * or a DO that previously opened/exported a SQLite book): 20 MB app
 * isolate + 22 MB sql.js.
 */
export const RESIDENT_ALLOWANCE_BYTES = (20 + 22) * MiB;

/** Conservative streamed XML import peak ratio (measured ~0.70 on full Gronewald). */
export const IMPORT_PEAK_BYTES_PER_XML_BYTE = 0.75;

/** Conservative retained XML document ratio (measured ~0.48 on full Gronewald). */
export const RETAINED_BYTES_PER_XML_BYTE = 0.5;

/** Conservative retained bytes per transaction (measured ~580 bytes). */
export const DOCUMENT_BYTES_PER_TRANSACTION = 1024;

/** Older SQLite-import DOM-style peak ratio (unchanged SQLite reader path). */
export const SQLITE_IMPORT_PEAK_BYTES_PER_XML_BYTE = 13;

/**
 * Peak memory of parsing a bank statement or QuickBooks IIF upload, per
 * byte of file: its text, the parsed rows and the staged JSON payload
 * (measured 7.7x + 2.6x for CSV, 6.5x + 2x for IIF) plus the request body.
 */
export const STATEMENT_PARSE_PEAK_BYTES_PER_FILE_BYTE = 13;

/**
 * The most XML text a whole-book XML import may expand to. 120 MiB admits
 * the full 102,429-transaction Gronewald fixture (119.04 MiB XML) while
 * staying within the measured streaming peak ratio + resident allowance;
 * plain ledgers at or above 16 MiB decompressed XML are instead streamed
 * into DO SQLite by `apps/web/src/sqlite-book-store.ts`.
 */
export const MAX_BOOK_XML_BYTES = 120 * MiB;

/**
 * The most XML text a SQLite whole-book import may expand to. The SQLite
 * reader still renders GnuCash XML into a string/DOM before parsing, so it
 * keeps the old conservative 4 MiB cap until that path is streamed too.
 */
export const MAX_SQLITE_XML_BYTES = 4 * MiB;

/**
 * The most bytes a whole-book upload may be, checked before reading it.
 * Covers the ~10 MB gzip full Gronewald fixture with headroom; plain XML
 * larger than this is expected to be uploaded gzipped (GnuCash's default).
 * The large-book SQLite threshold is the same 16 MiB value applied to the
 * decompressed XML estimate (`SQLITE_BOOK_THRESHOLD_BYTES`).
 */
export const MAX_BOOK_IMPORT_BYTES = 16 * MiB;

/** SQLite uploads convert to more XML and use the older in-memory reader. */
export const MAX_SQLITE_IMPORT_BYTES = 4 * MiB;

/**
 * The most bytes a bank-statement (QIF/CSV/OFX) or QuickBooks IIF upload
 * may be. Its parse peak is 13x its size and the book it lands in is
 * resident alongside it: 42 MiB resident + a book at the XML cap
 * (120 MiB x 0.5 = 60 MiB) + 1 MiB x 13 = 115 MiB, under the 116 MiB
 * ceiling.
 */
export const MAX_STATEMENT_IMPORT_BYTES = 1 * MiB;

/**
 * The most transactions one bank-statement or IIF upload may add. A file
 * under the byte cap can still hold tens of thousands of short rows (a
 * 1 MiB CSV is ~16,000), and committing them grows the live book by
 * ~1 KiB each: 42 MiB resident + 60 MiB book + 2,000 x 1 KiB = ~104 MiB.
 */
export const MAX_IMPORTED_TRANSACTIONS = 2000;
