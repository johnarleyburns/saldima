<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Desktop layout audit — 2026-12-16

Triggered by a real report: `/app/reports/income-statement`'s date-range
filter looked "obviously mobile" on a real desktop browser. A full audit
followed, screenshotting 52 screens at 1280x720 and 1440x900 (desktop) and
393x852 (iPhone 15, mobile) with a real seeded book (the Gronewald fixture).

## Root cause

A shared CSS rule, `.form-card`, caps width at 30rem with no desktop media
query. It was meant for simple single-purpose forms, but got applied to
filter bars too (report date-range pickers, Audit search, Journal search),
so on desktop those pages rendered the mobile single-column layout, left-
aligned in otherwise empty space. An existing e2e test asserted the 30rem
cap, which is why the bug was locked in by its own test rather than caught.

## Fixed (shipped, CI green, merged)

| PR   | Merge SHA                                  | Fix                                                                                                                                                                             |
| ---- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #227 | `c6383961b134801fd791b7d57e78a05f5623c8e8` | Report/Audit/Journal filter bars: one shared `.filter-bar` desktop layout replaces `.form-card` on all 10 instances — fields and Apply in one row, preset pills in a row below. |
| #228 | `fa0a130977a7c3284c86697d8aaa76579cf0d021` | Checkboxes render inline with their label instead of as a full-width box with the label beneath.                                                                                |
| #229 | `73af659811bd58f391c0fdab3801938df59198c5` | New transaction's splits: one Account \| Amount row per split under column headers on desktop (was a stacked 30rem column of ~12 fields).                                       |
| #230 | `3c52bc43229edf146d18dda6d371378292e9a6dd` | Reports hub's Export card spans its full grid row on desktop (was a 244px-wide column).                                                                                         |

Each PR added a new Playwright e2e test that measures real element
positions (same-row vs. stacked) at both desktop and mobile viewports —
fails on the old layout, passes on the new one — rather than asserting a
CSS class name.

### Open design choices for the owner to review

- **#227**: the filter card now spans full content width with fixed-width
  fields inside, lining up with the report card below it. A compact
  toolbar with no surrounding card is a small follow-up change if a
  tighter look is preferred.
- **#229**: on desktop, the field labels on split rows 2+ are visually
  hidden (row 1's labels act as column headers; screen readers still get
  them via the markup). The "optional split" hint text is consequently
  not visible next to rows 2+ on desktop — the intro sentence above the
  grid still states splits beyond the first two are optional.

## Outstanding at time of first report (all fixed since, see below)

1. **New scheduled transaction** — ~20 fields stacked in a 30rem column;
   needs a grouped 2-column layout.
2. **Bank-statement mapping page** — the category→account mapping table is
   squeezed into a 30rem card (column header wraps) while the transaction
   preview below it is full width.
3. **Reconcile** — Statement date / Ending balance inputs stretch the full
   64rem content width; a candidate to reuse #227's filter-bar layout.
4. **App-wide**: preset/toggle link-buttons render with an underline, like
   a plain text link rather than a button-styled control.
5. **`/guide` screenshots** (`apps/web/static/screenshots/`) are stale —
   they still show the pre-#227/#230 filter and Reports-hub layouts. Need
   a re-run of `scripts/capture-guide-screenshots.mjs` against a live
   `pnpm dev` once the fixes above land.

### Follow-up fixes (shipped, CI green, merged)

| Item | PR      | Merge SHA                                  | Fix                                                                                                                                                                                                                                    |
| ---- | ------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | #232    | `de88fbff8aee11d7662e6e9fc1969b574719615a` | New scheduled transaction: `<fieldset>` groups (Transaction, Schedule, Posting, Splits) with a `.form-row` grid -- related fields share a row on desktop, splits are Account \| Amount rows.                                           |
| 2    | #234    | `2f3aecb4e8e17036c036f66ab1a463df182fdb6f` | Bank-import mapping table (and the QuickBooks review's New accounts table, same shape) span the Preview's width; only the default-account picker and Import button stay a 30rem column.                                                |
| 3    | #236    | `3f8a3929bcda980e8d23ed82153865aafe49238a` | Reconcile's two statement fields reuse #227's `.filter-fields` row at a fixed width; Update/Finish stay under the checklist.                                                                                                           |
| 4    | #239    | `6cd3fca92a864c68f3c5c4164aa6f0340b484000` | Root cause was app-wide: `button, .button` never reset `text-decoration`, so every `<a class="button">` (~30 call sites) was underlined.                                                                                               |
| 5    | this PR | --                                         | Re-ran `capture-guide-screenshots.mjs` and `capture-marketing-screenshots.mjs` (the latter needed its "Company name"/"Create company" selectors updated to "Book name"/"Create book"); committed only the shots whose content changed. |

Noticed while fixing, not yet fixed: on mobile, `.journal` list amounts
wrap mid-number ("-42.1 / 7") beside a long payee line (e.g. the bank
import Preview).

## Left as-is (judged acceptable on desktop)

Simple single-purpose forms — Add client/vendor/price/receipt/budget,
Settings, New Book, Edit account — stay as 30rem left-aligned columns on
desktop. A narrow, left-aligned single-purpose form is a reasonable
desktop pattern; this is not the same defect as a filter bar or a
multi-field grid losing the width it needs.
