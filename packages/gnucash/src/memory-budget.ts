// SPDX-License-Identifier: AGPL-3.0-only

/**
 * How big an import may be, derived from how much memory a book actually
 * takes once it is a live `GncXmlDocument` -- not from what seems a
 * reasonable file size. A Cloudflare Durable Object has a hard 128 MB
 * memory limit; the `Book` DO holds the book being served, the request,
 * and (once any SQLite book has been imported in that isolate) sql.js's
 * WebAssembly heap, all in that same 128 MB. Over the limit the DO is
 * killed mid-request, so these caps refuse an upload up front instead.
 *
 * TEMPORARY: these caps are an interim safety net, not the intended
 * product limit. They exist only because today's importer parses the
 * whole book into memory at once; the owner has chosen a streaming
 * importer as the real fix, and these caps are expected to be loosened or
 * removed once it lands (re-derive them from fresh measurements then).
 *
 * Every ratio below was measured, not estimated (method and raw numbers in
 * `memory-budget.test.ts`'s header and in the PR that set them):
 *
 * - A parsed book retains 6.3-8.1x its XML text size in V8 heap
 *   (`gronewald-gl-2024-12`: 2.8 MB of XML -> 19 MB; `-2023-07`: 6.5 MB ->
 *   46 MB; `-full`: 119 MB -> 673 MB heap + 111 MB external, the
 *   "10 MB file holds ~790 MB" case: 10 MB is its gzip size, not its XML).
 *   Gzip ratios run 10-15x for GnuCash XML, so the compressed upload size
 *   says nothing reliable about memory: the XML text size is what is
 *   bounded.
 * - Peak while importing (parse, then `serialize` + encode + gzip for the
 *   save) is ~10x the XML text for an XML upload and ~13x for a SQLite
 *   one, which also holds the upload bytes in sql.js's in-memory file and
 *   the XML text it converts them to. The same ratios held in workerd
 *   (RSS growth per document loaded, 7.3-8.7x the XML text).
 * - Per transaction, a parsed book holds 7.6-9 KB.
 * - sql.js's WebAssembly memory is 21.1 MB after opening any SQLite book,
 *   whatever its size, and sql.js caches that instance for the isolate's
 *   lifetime, so it stays resident afterwards.
 */

const MiB = 1024 * 1024;

/** Cloudflare's hard per-isolate memory limit for a Durable Object. */
export const DURABLE_OBJECT_MEMORY_LIMIT_BYTES = 128 * MiB;

/**
 * The most any import may bring the DO to: 75% of the limit. The rest
 * covers what the ratios here cannot see -- GC needing room to work (V8
 * collects lazily; a heap run right at its limit thrashes, then dies) and
 * books whose shape differs from the measured fixtures.
 */
export const IMPORT_MEMORY_CEILING_BYTES = 96 * MiB;

/**
 * Memory the DO already has committed before an import starts: the Worker
 * isolate with this app's code loaded (20 MB allowed) plus sql.js's
 * resident WebAssembly heap (21.1 MB measured, 22 MB allowed).
 */
export const RESIDENT_ALLOWANCE_BYTES = (20 + 22) * MiB;

/** Worst measured import peak per byte of XML text (SQLite upload; XML is ~10x). */
export const IMPORT_PEAK_BYTES_PER_XML_BYTE = 13;

/** Worst measured retained heap per byte of XML text, once a book is parsed. */
export const RETAINED_BYTES_PER_XML_BYTE = 8.1;

/** Retained memory allowed per transaction in a parsed book (7.6-9 KB measured). */
export const DOCUMENT_BYTES_PER_TRANSACTION = 10 * 1024;

/**
 * Peak memory of parsing a bank statement or QuickBooks IIF upload, per
 * byte of file: its text, the parsed rows and the staged JSON payload
 * (measured 7.7x + 2.6x for CSV, 6.5x + 2x for IIF) plus the request body.
 */
export const STATEMENT_PARSE_PEAK_BYTES_PER_FILE_BYTE = 13;

/**
 * The most XML text a whole-book import may expand to (decompressed for a
 * gzip XML file, converted for a SQLite one). Peak at the cap:
 * 4 MiB x 13 + 42 MiB resident = 94 MiB, under the 96 MiB ceiling. Real
 * books at this size: `gronewald-gl-2023-01` (3,305 transactions, 3.9 MB
 * of XML, 0.3 MB gzip) fits; `-2023-07` (5,620, 6.5 MB) does not.
 */
export const MAX_BOOK_XML_BYTES = 4 * MiB;

/**
 * The most bytes a whole-book upload may be, checked before reading it.
 * Never more than {@linkcode MAX_BOOK_XML_BYTES}: a plain XML file is
 * already its own XML text, and a SQLite file this size converts to more
 * XML than that (SQLite stores ~0.8x the XML's bytes), so anything bigger
 * could only be refused later, after costing memory to find out.
 */
export const MAX_BOOK_IMPORT_BYTES = 4 * MiB;

/**
 * The most bytes a bank-statement (QIF/CSV/OFX) or QuickBooks IIF upload
 * may be. Its parse peak is 13x its size and the book it lands in is
 * resident alongside it: 42 MiB resident + a book at the import cap
 * (4 MiB x 8.1 = 32.4 MiB) + 1 MiB x 13 = 87.4 MiB.
 */
export const MAX_STATEMENT_IMPORT_BYTES = 1 * MiB;

/**
 * The most transactions one bank-statement or IIF upload may add. A file
 * under the byte cap can still hold tens of thousands of short rows (a
 * 1 MiB CSV is ~16,000), and committing them grows the live book by
 * ~10 KB each: 42 MiB resident + 32.4 MiB book + 2,000 x 10 KiB
 * (19.5 MiB) = 93.9 MiB.
 */
export const MAX_IMPORTED_TRANSACTIONS = 2000;
