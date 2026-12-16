<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Oracle book fixtures

Synthetic books used by every track (web, iOS, Android) to prove both GnuCash
backends are read identically. They were generated on 2026-11-23 with GnuCash
5.14 as an external oracle (Python bindings) and re-opened and re-saved by
GnuCash before being committed. No GnuCash source or data is included.

| File                         | Backend                                |
| ---------------------------- | -------------------------------------- |
| `oracle-mini.gnucash`        | XML, gzip-compressed (GnuCash default) |
| `oracle-mini.sqlite.gnucash` | SQLite                                 |

Contents (identical semantics, independent GUIDs):

- Commodity: USD, fraction 100.
- Accounts: Root Account (ROOT); Assets (ASSET) > Bank (BANK);
  Income (INCOME) > Salary (INCOME).
- Transaction: 2025-01-15, "Opening deposit", Bank +2500.00, Salary -2500.00.

Do not edit by hand. Regenerate with GnuCash 5.14 and record the new hashes:

```
eef19522ed04a7d657742f63d85d3fbdb249a02ff66f03ce894ff5c1353b3670  oracle-mini.gnucash
255d350f0b55a4d0154603648575895e0c16b6b3b66859aae5d7f3b3b8778a10  oracle-mini.sqlite.gnucash
```

## `fa-001-straight-line-equipment-depreciation.gnucash`

A larger, richer synthetic fixture from the sibling
[`saldima-accounting-verifier`](https://github.com/johnarleyburns/saldima-accounting-verifier)
project's reviewed `FA-001` scenario: a service business buys $60,000 of
equipment (zero salvage value, 60-month useful life, straight-line
depreciation) and operates for five full fiscal years with steady monthly
cash revenue and expense. 8 real accounts (Cash, Equipment, Accumulated
Depreciation, Owner's Equity, Retained Earnings, Service Revenue, Operating
Expense, Depreciation Expense) plus the implicit root account; 187
transactions.

Exported with that project's `scripts/export_gnucash_book.py`, hand-verified
against its own independent reference-model numbers (see its
`expected/reviewed/fa-001-straight-line-equipment-depreciation/`), then
re-opened and re-saved by GnuCash 5.5 as an external oracle -- the same
process used for `oracle-mini.*` above. Exporting this file surfaced and
fixed a real bug on that project's side (a transaction's currency was
written as `trn:commodity` instead of `trn:currency`, which the real
GnuCash engine rejected outright) -- see that project's commit
`5be2c418dadf706c0b25e697531628f098de5ae8` and its own
`docs/accounting-policy.md`.

This is **not** the owner's real anonymised book mentioned elsewhere as
still pending for the cross-track/oracle acceptance checks (see
`saldima-ios`'s `Fixtures/books/README.md` and its P0 plan's open risks) --
it's fully synthetic test data, useful for exercising the read path against
independently-verified, known-correct numbers across all three tracks.

```
791a5ddd8fa3e9ee293090dbe68ce8f2d5270b6ed2be3daea620265c99d6e0e9  fa-001-straight-line-equipment-depreciation.gnucash
```

## `gronewald-gl-<month>.gnucash`

A real, independently-published academic synthetic general-ledger dataset
-- **"DIB General Ledger Data"**, Jan Gronewald, Sebastian Stephan,
Alexander Rombach, and Peter Fettke (Saarland University / DFKI), Zenodo
record [22014653](https://doi.org/10.5281/zenodo.22014653) (v2,
2026-08-19), **CC BY 4.0**. A genuinely complex German SME chart of
accounts (VAT, trade receivables/payables, payroll, multiple expense
categories) and balanced multi-leg journal entries spanning 2023-01
through 2024-12 (256,232 source rows in total) -- used to exercise
accounting end to end against something richer than a handful of toy
fixtures.

Built by `scripts/import-gronewald-fixture.ts` from the source CSV
(`journal_entries_4203.csv`, 31 MB, not committed -- see the script's own
header comment for the download command) via `tsx
scripts/import-gronewald-fixture.ts <csv-path> [YYYY-MM|full]` (`YYYY-MM`
defaults to `2023-01`; `full` builds one continuous book spanning the
whole dataset instead). A `YYYY-MM` file is one calendar month's
postings, standalone -- not a cumulative, opening-balance-linked series
across months (matching `e2e/gronewald-fixture.spec.ts`'s own treatment:
each import lands in a fresh company); `gronewald-gl-full.gnucash` is the
opposite of that deliberately -- every posting across both years in one
book, for year-over-year comparison (e.g. total revenue 2023 vs 2024)
that a standalone month can't give you. The script proves its own output
re-parses to the same shape before writing it, and every file here was
also actually opened and re-saved by the real GnuCash engine
(`python3-gnucash`) as an external oracle, with zero errors, the same bar
`oracle-mini.*` and `fa-001-*` above already meet.

| File                           | Coverage         | Accounts | Transactions |                                                            SHA-256 |
| ------------------------------ | ---------------- | -------: | -----------: | -----------------------------------------------------------------: |
| `gronewald-gl-2023-01.gnucash` | 2023-01          |       22 |        3,305 | `d22e60590536ed28410d8199f69a19f050ab6ff4d507140fd89e407222770a0b` |
| `gronewald-gl-2023-07.gnucash` | 2023-07          |       21 |        5,620 | `59561e1347319086537d93fbca5d0d423cbca7d81d110d35844e5ea58a27c1a0` |
| `gronewald-gl-2024-12.gnucash` | 2024-12          |       21 |        2,429 | `df1cef1fa55083014ba01c8840ef4aa13a6e7a9a8b69cc9756d1dcdb21fe1011` |
| `gronewald-gl-full.gnucash`    | 2023-01..2024-12 |       25 |      102,429 | `89990d28bcf623307ea87a6dded20161c406ac3a7174a836705c9feedca5cc85` |

The three `YYYY-MM` months were picked non-adjacent (first, a mid-year
month of the same year, and the dataset's final month) for temporal
spread while keeping committed file count small; `gronewald-gl-full.gnucash`
supersedes that for anything needing the complete picture (it's the
entire 256,232-row dataset, so every one of the three months above is a
strict subset of it -- kept separately anyway since the standalone-month
shape and the continuous-book shape genuinely test different things). Any
other single month in the 2023-01..2024-12 range is still available by
re-running the script with that `YYYY-MM` directly against the source
CSV.

**Note:** `gronewald-gl-full.gnucash` is a single ~10 MB file (~119 MB
decompressed) and took GnuCash itself about 2.5 minutes to open, verify,
and re-save during oracle validation -- noticeably slower than the small
fixtures above. Prefer a single `YYYY-MM` month for a fast unit/e2e test
and reach for `full` specifically when the test needs more than one
month's data.

## `import-fidelity.gnucash`

A small synthetic book carrying every kind of data a whole-book import must
keep even when the app has no screen for it, used by
`packages/testkit/src/runtime/import-fidelity.runtime.test.ts` and
`packages/gnucash/src/xml-document.test.ts` to prove `/app/import` is
lossless:

- Split memos and an action (`Buy`), reconcile states `y` (with a reconcile
  date), `c` and `n`, and check numbers (`DEP-77`, `1001`, `1002`).
- A `NASDAQ:ACME` stock account (SCU 10000) whose split quantity (10 shares)
  differs from its value ($1,512.34).
- KVP slots this app does not model: the book's `options/Business/Company
  Name`, an account's `color` and `notes`, a transaction's `notes`.
- A monthly scheduled transaction ("Monthly rent"), a 12-period budget with
  one budgeted amount (Groceries, period 2, $450.00), and one price
  (ACME = 151.234 USD).

Built with `GncXmlDocument`'s own create methods plus the hand-added slots
above, then opened, edited (an account description changed and changed back
to mark the book dirty) and re-saved by the real GnuCash 5.5 engine
(`python3-gnucash`), so the committed file is GnuCash's own output. The
importer's round-trip was checked the same way: the exported book (with an
in-app edit applied) was opened by GnuCash 5.5, which read back every memo,
quantity, reconcile state, number, slot, price, the scheduled transaction
and the budget amount, and re-saved them.

```
c1e8f0c65a860927ed19309fe15c4811ef4528c2c194331ebced4605d88b5233  import-fidelity.gnucash
```

## `sqlite-fidelity.*`

One synthetic book carrying every kind of data GnuCash's SQLite backend
stores, used by `packages/gnucash/src/sqlite-book.test.ts` and
`packages/testkit/src/runtime/sqlite-import-fidelity.runtime.test.ts` to
prove a SQLite `/app/import` is lossless:

- Commodities: USD, EUR and a `NASDAQ:ACME` stock (SCU 10000, CUSIP, quote
  source and time zone); three prices.
- 22 accounts across 11 account types (hidden and placeholder flags,
  notes, colours, tax, reconcile and balance-limit KVP) and 13
  transactions / 29 splits: multi-currency, a stock buy and sell with
  quantities differing from values, a voided transaction, every reconcile
  state (`n`, `c`, `y`, `f`, `v`), memos, actions, numbers and lots.
- Two scheduled transactions with template accounts and transactions, two
  budgets with recurrences and budgeted amounts.
- Business data: customers, a vendor, an employee, a job, posted and
  unposted invoices, a bill and an expense voucher with entries and
  payments, bill terms and tax tables.
- KVP slots of every type GnuCash stores (int64, double, numeric, string,
  guid, timespec, gdate, frame, list), including XML-special characters.

| File                             | What it is                                               |
| -------------------------------- | -------------------------------------------------------- |
| `sqlite-fidelity.sqlite.gnucash` | The book in GnuCash's SQLite format (the import input)   |
| `sqlite-fidelity.gnucash`        | The same book as GnuCash XML, before the SQLite save     |
| `sqlite-fidelity.oracle.gnucash` | GnuCash's own SQLite → XML conversion of the SQLite file |

Built with `generate-sqlite-fidelity.py` and the real GnuCash 5.5 engine
(`python3-gnucash`):

```
python3 -I generate-sqlite-fidelity.py base base.gnucash
python3 -I generate-sqlite-fidelity.py splice base.gnucash spliced.gnucash
python3 -I generate-sqlite-fidelity.py convert xml://spliced.gnucash xml://sqlite-fidelity.gnucash
python3 -I generate-sqlite-fidelity.py convert xml://sqlite-fidelity.gnucash sqlite3://sqlite-fidelity.sqlite.gnucash
python3 -I generate-sqlite-fidelity.py convert sqlite3://sqlite-fidelity.sqlite.gnucash xml://sqlite-fidelity.oracle.gnucash
python3 -I generate-sqlite-fidelity.py scrub sqlite-fidelity.sqlite.gnucash
```

(`convert` takes absolute URIs; `scrub` only empties `gnclock`, which
records the generating machine's hostname, and compacts the file.)

Expected differences, which the tests encode:

- Against `sqlite-fidelity.gnucash`, the SQLite file adds one book slot,
  `features/ISO-8601 formatted date strings in SQLite3 databases.`, which
  GnuCash's SQLite backend writes into the book itself.
- Against `sqlite-fidelity.oracle.gnucash`, GnuCash's own loader recounts
  bill-term and tax-table reference counts while loading, and writes an
  unposted invoice's missing post date as 1970-01-01. Saldima keeps the
  stored reference counts and writes no post date, as GnuCash's XML does.

```
ad5acd1ff23c3ef01689fdf06a1c327d2f7ed062d25bdc0238c92944626c8a28  sqlite-fidelity.sqlite.gnucash
8a5a8f88d3289a88e62c3634db324947f1d6d19aafc9b2ad42ac844d6be3ae7a  sqlite-fidelity.gnucash
d8c4281730778e3dae8baa07a80bb5f5adab427ba191a3ea53caeecda96f7c58  sqlite-fidelity.oracle.gnucash
```
