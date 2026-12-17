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
 * These ratios were first measured (#252/#253) against a `GncXmlDocument`
 * that retained a full generic-DOM parse tree for the book's entire
 * lifetime -- the caps below were marked temporary at the time (#253)
 * because the real fix, a more compact in-memory representation, had not
 * been built yet.
 *
 * That representation has since shipped (#256-#268: `GuidPool`/
 * `StringPool`/`MoneyVector` interning, columnarized accounts/commodities/
 * transactions/splits, `UniqueGuidColumn`, and secondary indices --
 * `TransactionDateIndex` for date/account-scoped queries,
 * `AccountBalanceIndex` for O(log n) balance lookups). `GncXmlDocument` is
 * now dense per-row columnar tables plus those indices, not a DOM tree,
 * and every report/page/export/MCP-tool call site that used to
 * materialize every transaction in the book just to answer one page's
 * worth of it (`document.transactions()` + a JS filter) was converted to
 * a scoped index query or a non-materializing predicate scan instead
 * (#263-#268) -- so a page view on an already-resident book no longer
 * re-pays a second whole-book cost on top of what's already parsed.
 *
 * Re-measuring the same ratios below against that shipped representation
 * (same method as `memory-budget.test.ts`'s header, same fixtures the
 * numbers below were first measured against) shows a real, substantial
 * drop in RETAINED memory (what a parsed book holds once resident):
 *
 * - `gronewald-gl-2024-12`: 2.7 MB of XML -> 5.9 MB heap + 3.3 MB external
 *   (was 19 MB heap, ~7x).
 * - `gronewald-gl-2023-07`: 6.2 MB of XML -> 11.6 MB heap + 7.2 MB external
 *   (was 46 MB heap, ~7x).
 * - `gronewald-gl-full` (102,429 transactions, the "10 MB gzip file holds
 *   ~790 MB" case): 113 MB of XML -> 182 MB heap + 124 MB external, 306 MB
 *   total (was 673 MB heap + 111 MB external, 784 MB total) -- heap alone
 *   dropped from ~5.7x to ~1.6x its XML text; including external memory
 *   too, total retained dropped from ~6.6x to ~2.7x.
 * - Per transaction, a parsed book now holds roughly 1.9-2.5 KB in heap
 *   alone (was 7.6-9 KB), ~3.1-3.8 KB counting external memory too.
 *
 * `RETAINED_BYTES_PER_XML_BYTE` and `DOCUMENT_BYTES_PER_TRANSACTION` below
 * are deliberately NOT lowered to match: they were derived from, and
 * `memory-budget.test.ts` still checks against, the OLD (pre-#256) ratios,
 * so the caps below remain the same conservative values they always
 * were -- just with more real headroom underneath them than their own
 * numbers assume. Loosening them needs a dedicated re-derivation pass
 * (new fixture measurements, a new `memory-budget.test.ts` baseline), not
 * a doc-only update; this comment records the real numbers so that pass
 * has a starting point; it does not ship it.
 *
 * NOT re-measured here, and still an open question: the IMPORT PEAK ratio
 * (`IMPORT_PEAK_BYTES_PER_XML_BYTE`, ~10-13x) and the workerd RSS
 * cross-check below. Both depend on the save path (`serialize` + encode +
 * gzip) as well as the parsed representation, and importing a whole file
 * in one shot is unchanged by this work -- the import path still reads an
 * entire upload into memory before any of it is usable, which is exactly
 * what a genuine streaming importer would still fix. That is the only
 * sense in which "pending streaming" still applies: not to the resident
 * document model (fixed, measured above), but to the one-shot nature of
 * the import path itself. These caps stay in place unchanged until that
 * ratio is re-measured too.
 *
 * Numbers not revisited above, measured the same way they always were:
 *
 * - Gzip ratios run 10-15x for GnuCash XML, so the compressed upload size
 *   says nothing reliable about memory: the XML text size is what is
 *   bounded.
 * - Peak while importing (parse, then `serialize` + encode + gzip for the
 *   save) is ~10x the XML text for an XML upload and ~13x for a SQLite
 *   one, which also holds the upload bytes in sql.js's in-memory file and
 *   the XML text it converts them to. The same ratios held in workerd
 *   (RSS growth per document loaded, 7.3-8.7x the XML text).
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
