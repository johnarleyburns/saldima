// SPDX-License-Identifier: AGPL-3.0-only

/**
 * IRS Schedule C / Schedule E tax-line codes, and a smart default
 * account-name mapping built from this repo's own starter templates.
 *
 * ## Where the codes come from
 *
 * Real desktop GnuCash has an account-level "Income Tax Info" feature: it
 * tags an account with a TXF (Tax eXchange Format) category code, which its
 * own TXF exporter writes out for TurboTax-family import. The codes below
 * are the Schedule C and Schedule E subset of that real table, confirmed by
 * reading GnuCash's own source directly (not from memory, and not copied):
 *
 * - `libgnucash/engine/Account.h`/`.cpp` (`Gnucash/gnucash`, GPL-2.0-or-later,
 *   read for schema only, no code copied): `xaccAccountGetTaxRelated`,
 *   `xaccAccountSetTaxUSCode` etc. confirm the real KVP slot *shape* --
 *   a flat `tax-related` boolean slot, plus a `tax-US` frame slot holding
 *   `code` (string), `payer-name-source` and `copy-number`.
 * - `libgnucash/tax/us/txf.scm` (same project/license, read for data only):
 *   the real `txf-income-categories`/`txf-expense-categories` table. Its
 *   "Sched C"/"Sched E" entries are the `code`/`label` pairs reproduced
 *   below -- these are IRS line identifiers and their own official line
 *   descriptions, not creative text, and no Scheme source was copied.
 * - `gnucash/gnome/dialog-tax-info.c` (same project/license, read for
 *   behaviour only): confirms the code string stored in the `tax-US/code`
 *   slot is literally the table symbol with its `N` prefix intact (e.g.
 *   `"N293"`), which is what {@linkcode GncXmlDocument.updateAccount}'s
 *   `taxUsCode` patch stores and what a real desktop GnuCash file would also
 *   contain for the same category -- so a mapping set here round-trips
 *   through a real `.gnucash` export/import and would still mean the same
 *   thing if opened in desktop GnuCash.
 *
 * This is a deliberate *subset*: only the Schedule C and Schedule E lines
 * that are a plain dollar amount on one account (GnuCash's table marks
 * several entries `not-impl` -- section headers like "Schedule C" itself, or
 * fields like "Principal business/prof" that aren't a dollar figure at all
 * -- those are excluded here, same as a real TXF export would never emit
 * them as an amount). See `NOTICE` for the credit this reliance requires.
 *
 * Two real, well-known tax-law limits show up here as *intentionally
 * unmapped* cases, not omissions: depreciation (Schedule C or E) needs
 * Form 4562's asset detail, not a flat dollar passthrough, so there is no
 * "depreciation" TXF line for either schedule; and a sole proprietor's
 * self-employed health insurance and self-employment tax are not Schedule C
 * deductions at all (they're adjustments on Schedule 1 and Schedule SE,
 * respectively) -- so a freelancer-template "Health Insurance" or
 * "Self-Employment Tax" account correctly has no Schedule C line.
 */

import {
  type Money,
  money,
  multiplyMoney,
  roundToFractionHalfUp,
  subtractMoney,
} from "./money.ts";
import { flattenTemplate, type TemplateId, templateById } from "./templates.ts";

export type TaxSchedule = "C" | "E";
export type TaxLineKind = "income" | "expense";

export interface TaxLine {
  /** The real GnuCash/TXF category code, e.g. `"N293"`. See the module doc. */
  readonly code: string;
  readonly schedule: TaxSchedule;
  readonly kind: TaxLineKind;
  /** The schedule's own line description, as named in the real TXF table. */
  readonly label: string;
}

/** Schedule C, Part I (income). */
export const SCHEDULE_C_INCOME_LINES: readonly TaxLine[] = [
  { code: "N293", schedule: "C", kind: "income", label: "Gross receipts or sales" },
  { code: "N303", schedule: "C", kind: "income", label: "Other business income" },
];

/** Schedule C, Part II (expenses) and Part III (cost of goods sold). */
export const SCHEDULE_C_EXPENSE_LINES: readonly TaxLine[] = [
  { code: "N296", schedule: "C", kind: "expense", label: "Returns and allowances" },
  { code: "N304", schedule: "C", kind: "expense", label: "Advertising" },
  { code: "N306", schedule: "C", kind: "expense", label: "Car and truck expenses" },
  { code: "N307", schedule: "C", kind: "expense", label: "Commissions and fees" },
  { code: "N685", schedule: "C", kind: "expense", label: "Contract labor" },
  { code: "N309", schedule: "C", kind: "expense", label: "Depletion" },
  { code: "N308", schedule: "C", kind: "expense", label: "Employee benefit programs" },
  {
    code: "N310",
    schedule: "C",
    kind: "expense",
    label: "Insurance, other than health",
  },
  { code: "N311", schedule: "C", kind: "expense", label: "Interest expense, mortgage" },
  { code: "N312", schedule: "C", kind: "expense", label: "Interest expense, other" },
  {
    code: "N298",
    schedule: "C",
    kind: "expense",
    label: "Legal and professional fees",
  },
  { code: "N313", schedule: "C", kind: "expense", label: "Office expenses" },
  {
    code: "N314",
    schedule: "C",
    kind: "expense",
    label: "Pension/profit sharing plans",
  },
  {
    code: "N299",
    schedule: "C",
    kind: "expense",
    label: "Rent/lease vehicles, equip.",
  },
  {
    code: "N300",
    schedule: "C",
    kind: "expense",
    label: "Rent/lease other bus. prop.",
  },
  { code: "N315", schedule: "C", kind: "expense", label: "Repairs and maintenance" },
  {
    code: "N301",
    schedule: "C",
    kind: "expense",
    label: "Supplies (not from Cost of Goods Sold)",
  },
  { code: "N316", schedule: "C", kind: "expense", label: "Taxes and licenses" },
  { code: "N317", schedule: "C", kind: "expense", label: "Travel" },
  { code: "N294", schedule: "C", kind: "expense", label: "Meals and entertainment" },
  { code: "N318", schedule: "C", kind: "expense", label: "Utilities" },
  { code: "N297", schedule: "C", kind: "expense", label: "Wages paid" },
  { code: "N302", schedule: "C", kind: "expense", label: "Other business expenses" },
  { code: "N305", schedule: "C", kind: "expense", label: "Bad debts" },
  { code: "N493", schedule: "C", kind: "expense", label: "Purchases, cost of goods" },
  { code: "N295", schedule: "C", kind: "expense", label: "Cost of goods sold" },
  { code: "N494", schedule: "C", kind: "expense", label: "Labor, cost of goods sold" },
  { code: "N495", schedule: "C", kind: "expense", label: "Materials, cost of goods" },
  { code: "N496", schedule: "C", kind: "expense", label: "Other costs, cost of goods" },
];

/** Schedule E, Part I (rental/royalty income). */
export const SCHEDULE_E_INCOME_LINES: readonly TaxLine[] = [
  { code: "N326", schedule: "E", kind: "income", label: "Rents received" },
  { code: "N327", schedule: "E", kind: "income", label: "Royalties received" },
];

/** Schedule E, Part I (rental expenses). */
export const SCHEDULE_E_EXPENSE_LINES: readonly TaxLine[] = [
  { code: "N328", schedule: "E", kind: "expense", label: "Advertising" },
  { code: "N329", schedule: "E", kind: "expense", label: "Auto and travel" },
  { code: "N330", schedule: "E", kind: "expense", label: "Cleaning and maintenance" },
  { code: "N331", schedule: "E", kind: "expense", label: "Commissions" },
  { code: "N332", schedule: "E", kind: "expense", label: "Insurance" },
  {
    code: "N333",
    schedule: "E",
    kind: "expense",
    label: "Legal and professional fees",
  },
  { code: "N502", schedule: "E", kind: "expense", label: "Management fees" },
  { code: "N334", schedule: "E", kind: "expense", label: "Mortgage interest expense" },
  { code: "N335", schedule: "E", kind: "expense", label: "Other interest expense" },
  { code: "N336", schedule: "E", kind: "expense", label: "Repairs" },
  { code: "N337", schedule: "E", kind: "expense", label: "Supplies" },
  { code: "N338", schedule: "E", kind: "expense", label: "Taxes" },
  { code: "N339", schedule: "E", kind: "expense", label: "Utilities" },
  { code: "N340", schedule: "E", kind: "expense", label: "Wages paid" },
  { code: "N341", schedule: "E", kind: "expense", label: "Other expenses" },
];

/** Every Schedule C / Schedule E line this report engine knows, in real-schedule order. */
export const TAX_LINES: readonly TaxLine[] = [
  ...SCHEDULE_C_INCOME_LINES,
  ...SCHEDULE_C_EXPENSE_LINES,
  ...SCHEDULE_E_INCOME_LINES,
  ...SCHEDULE_E_EXPENSE_LINES,
];

const TAX_LINES_BY_CODE: ReadonlyMap<string, TaxLine> = new Map(
  TAX_LINES.map((line) => [line.code, line]),
);

/** Looks up a stored `tax-US/code` value; `null`/unknown code returns `null`, never throws. */
export function taxLineByCode(code: string | null | undefined): TaxLine | null {
  if (!code) return null;
  return TAX_LINES_BY_CODE.get(code) ?? null;
}

export function taxLinesForSchedule(schedule: TaxSchedule): readonly TaxLine[] {
  return TAX_LINES.filter((line) => line.schedule === schedule);
}

/**
 * The smart default mapping, built entirely from the real account names in
 * `templates.ts`'s own `property-rental`, `airbnb-host` and `freelancer`
 * templates (confirmed by plan-time research to already match these
 * schedules' real categories) -- see the module doc for the research trail.
 * Every entry here is checked against `flattenTemplate(templateById(id))`
 * by `tax-lines.test.ts`, so a future rename in `templates.ts` fails that
 * test loudly instead of silently drifting out of sync.
 *
 * Deliberately *not* exhaustive: a template account with no clean,
 * confident match (see the module doc's depreciation/health-insurance/
 * self-employment-tax examples) is simply absent here, so
 * {@linkcode defaultTaxLineForAccount} returns `null` for it rather than
 * guessing.
 */
const DEFAULT_TAX_LINE_MAP: Readonly<Record<string, Readonly<Record<string, string>>>> =
  {
    "property-rental": {
      "Rental Income": "N326",
      "Mortgage Interest": "N334",
      "Property Tax": "N338",
      "Repairs & Maintenance": "N336",
      "Property Management Fees": "N502",
      Insurance: "N332",
      Utilities: "N339",
    },
    "airbnb-host": {
      "Guest Rental Income": "N326",
      "Mortgage Interest": "N334",
      "Property Tax": "N338",
      "Repairs & Maintenance": "N336",
      Insurance: "N332",
      Utilities: "N339",
    },
    freelancer: {
      "Consulting Income": "N293",
      "Project Income": "N293",
      Travel: "N317",
      Marketing: "N304",
      "Office Supplies": "N301",
    },
  };

/**
 * The templates whose default mapping above is exercised, exported so
 * `tax-lines.test.ts` can assert every mapped name exists in its own real
 * template without hand-maintaining a second copy of the id list.
 */
export const DEFAULT_MAPPED_TEMPLATE_IDS: readonly TemplateId[] = [
  "property-rental",
  "airbnb-host",
  "freelancer",
];

/**
 * A smart default tax-line suggestion for an account, by its book's
 * template and its own (exact, case-sensitive) name -- never by name alone
 * across templates, since e.g. a plain "Utilities" account in a `personal`
 * book is not rental activity. Returns `null` whenever there's no
 * confident match, including for templates with no default table at all;
 * callers must treat this as a *suggestion* a user can see and confirm or
 * change, never as a silent substitute for the real per-account slot.
 */
export function defaultTaxLineForAccount(
  templateId: string | null | undefined,
  accountName: string,
): TaxLine | null {
  if (!templateId) return null;
  const table = DEFAULT_TAX_LINE_MAP[templateId];
  if (!table) return null;
  const code = table[accountName];
  return code ? taxLineByCode(code) : null;
}

/** Every template-id/account-name pair the default map wires up, for the drift-check test. */
export function defaultTaxLineMapEntries(): ReadonlyArray<{
  readonly templateId: TemplateId;
  readonly accountName: string;
  readonly code: string;
}> {
  const entries: Array<{
    templateId: TemplateId;
    accountName: string;
    code: string;
  }> = [];
  for (const templateId of DEFAULT_MAPPED_TEMPLATE_IDS) {
    const table = DEFAULT_TAX_LINE_MAP[templateId] ?? {};
    for (const [accountName, code] of Object.entries(table)) {
      entries.push({ templateId, accountName, code });
    }
  }
  return entries;
}

/** Re-exported only so `tax-lines.test.ts` can walk real template account names without a second import. */
export function templateAccountNames(templateId: TemplateId): readonly string[] {
  return flattenTemplate(templateById(templateId)).map((row) => row.name);
}

export interface QjvSplit {
  readonly filerA: Money;
  readonly filerB: Money;
}

/**
 * Splits one Schedule C/E line total between two co-owning spouses electing
 * Qualified Joint Venture treatment (IRC §761(f) -- each spouse reports
 * their own percentage share as if operating a separate sole
 * proprietorship, rather than filing a partnership return). Default is an
 * even 50/50 split; `filerAPercent` is an editable percentage of Filer A's
 * share, e.g. `money(50n)` for 50%, `money(3333n, 100n)` for 33.33%.
 *
 * Filer A's share is rounded to the nearest cent (half-up, matching this
 * package's own posting-rounding convention); Filer B's share is always
 * computed as `total - filerA`, never rounded a second time -- so the two
 * halves sum back to the real total exactly, to the cent, even when the
 * total isn't evenly divisible by the percentage. Because Filer A's share
 * rounds half-up, an exactly-half cent goes to Filer A (a $0.01 total split
 * 50/50 is $0.01 / $0.00); Filer B always takes whatever remains.
 */
export function splitForQjv(
  total: Money,
  filerAPercent: Money = money(50n),
  fraction = 100n,
): QjvSplit {
  const rawShare = multiplyMoney(
    total,
    money(filerAPercent.num, filerAPercent.denom * 100n),
  );
  const filerA = roundToFractionHalfUp(rawShare, fraction);
  const filerB = subtractMoney(total, filerA);
  return { filerA, filerB };
}
