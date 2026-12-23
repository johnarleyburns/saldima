<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Web bank statement import (QIF, CSV, OFX/QFX, MT940)

Status: **implemented** (2026-11-24; extended 2026-12-22 with MT940, the
Import Map Editor, manual CSV column/date mapping and investment QIF/OFX/QFX
import). Issue #52 covers the wider import/export menu; this flow adds
statement and investment import with account mapping, saved import maps and
duplicate detection. `.gnucash` import/export already existed.

## Formats

- **Sniffed by content, never the extension.** OFX (`OFXHEADER` or `<OFX>`),
  QIF (`!Type:` or a `^` record terminator plus a date/amount line), otherwise
  CSV. CSV delimiters `, ; \t |` are detected from the header; quoted fields,
  escaped quotes, CRLF and a UTF-8 BOM are handled.
- **Amounts** are read to exact cents with `parseImportAmount`, which handles
  currency symbols, thousands separators, European `1.234,56`, accounting
  parentheses and trailing minus. Posting stays half-up.
- **Dates** accept ISO, US and European slash forms (a first component above 12
  selects day-first), two-digit years and OFX timestamps, plus a forced date
  order (`mdy`, `dmy` or `ymd`) chosen at upload for ambiguous files.
- **QIF** reads date, amount, payee, memo, number, category, transfer categories
  (`[Savings]`) and split lines (`S`/`$`).
- **OFX** reads both SGML (unclosed tags) and XML, using `DTPOSTED`, `TRNAMT`,
  `NAME`/`PAYEE`, `MEMO`, `FITID`/`CHECKNUM`.
- **Investment QIF (`!Type:Invst`/`Port`) and OFX/QFX** reads Buy/Sell,
  Dividend/Interest/Capital Gain/Return of Capital/Reinvest, share transfers,
  stock splits and cash/fee entries from standard tags (`BUYSTOCK`/`BUYMF`,
  `SELLSTOCK`/`SELLMF`, `REINVEST`, `INCOME`, `TRANSFER`, `SPLIT`,
  `INVBANKTRAN`, `MARGININTEREST`). Commission is carved out of the cash
  total; buy/sell rows map securities to existing or newly created STOCK/MUTUAL
  accounts and categories/fees to chosen accounts. Bank-only parsers still
  reject investment records so they can't be misread as bank rows.
- **MT940** reads `:61:` statement lines (C/D and RC/RD reversal markers,
  optional entry date, exact comma-decimal amounts, references) with following
  `:86:` information fields as payee/memo.
- **CSV** detects date, description, amount-or-debit/credit, category and
  reference columns from common bank headers. Upload can also tick **Review /
  choose CSV columns manually** (or falls back to it when auto-detection
  fails), previews the file and lets the user pick the date, description,
  signed amount or debit/credit pair, memo, category and reference columns.
  Multi-split `Category=amount; ...` cells written by the CSV register export
  parse back into splits.

## Mapping and posting

1. Choose the statement account (asset/liability types only), a date order if
   needed and optionally manual CSV column mapping, then upload.
   Investment QIF/OFX/QFX uploads go to the investment mapping screen.
2. Parsed rows are staged in `gcw_import_batches`, scoped by book; nothing is
   posted yet.
3. The mapping screen lists the statement categories. Each maps to an existing
   account, pre-selected by name when possible. The default account, a visible
   top-level EQUITY account named **Imports**, receives unmatched rows and is
   created on first use. A named map can be saved on commit; the Import Map
   Editor at `/app/import/maps` lists saved maps and lets the owner reload,
   rename/edit (name, default account, category accounts) and delete them.
4. Each row posts one split on the statement account and one split on the mapped
   category account (or the QIF splits). A QIF split remainder posts to the
   default account so the transaction balances. The description is payee, then
   memo, capped at 200 characters.
5. Positive statement amounts increase the statement account; negative amounts
   decrease it. For a card, a payment may need the statement's sign convention
   checked by the user.
6. Investment imports stage parsed investment rows and show a mapping screen:
   each security (symbol/name) maps to an existing STOCK/MUTUAL account or
   creates one under a chosen parent; each income/fee/category maps to an
   account and a default catches the rest. Confirming posts balanced
   transactions with share quantities, actions, lots and optional capitalized
   commissions; the cash side posts to the selected statement account.

## Duplicate detection

Rows are compared with existing splits on the statement account: same exact
amount and a date within three days (the rule in `docs/spec/SPEC.md`). Possible
duplicates are marked on the mapping screen and skipped by default; a checkbox
imports them anyway. Duplicate checks and every read/write are scoped to the
active `book_id`.

## Tests

- `packages/importers/src/*.test.ts`: date/amount formats (including forced
  date orders), QIF/CSV/OFX/MT940 parsing, investment QIF/OFX parsing/planning,
  CSV manual column mapping, CSV split round-trip, format sniffing, duplicate
  matcher, double-entry planning and staged-row encoding.
- `packages/testkit/src/runtime/imports.runtime.test.ts`: a QIF upload maps and
  posts, a repeat upload is flagged and skipped, the override imports it, CSV
  works, a second company imports independently, cancel removes the batch, and
  the Import Map Editor lists, edits, reloads and deletes saved maps.
- `packages/testkit/src/runtime/release-parity-round11.runtime.test.ts`:
  manual CSV mapping/date order and investment QIF mapping into a new STOCK
  account through the real web flow.
- `e2e/auth.setup.spec.ts`: browser journey for upload, mapping, posting and the
  duplicate warning.

## Risks and open questions

- QIF/CSV export lives in the account register and is not part of this upload
  flow; issue #52 still tracks the wider menu.
- Investment OFX/QFX parser covers the standard investment tags; proprietary
  broker extensions or journaled security transfers may be skipped with
  warnings for manual entry.
- Hidden accounts are excluded from mapping pickers; a hidden account named
  `Imports` is made visible when it is reused as the default.
- Statement imports are capped at 1 MB / 2,000 rows; investment rows share the
  same cap.
