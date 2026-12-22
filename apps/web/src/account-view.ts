// SPDX-License-Identifier: AGPL-3.0-only

import { formatRational, type GncXmlDocument, type XmlAccount } from "@saldima/gnucash";

/**
 * An account shaped for API/tool consumption: the same fields the `/app/accounts`
 * page already has (via `Book`'s own `AccountRow`), plus the full colon-path
 * desktop GnuCash shows in its account picker -- useful off the register page,
 * where a bare name is ambiguous between e.g. two "Checking" accounts.
 */
export interface AccountView {
  readonly guid: string;
  readonly name: string;
  readonly path: string;
  readonly type: string;
  readonly code: string;
  readonly description: string;
  readonly notes: string;
  readonly color: string | null;
  readonly placeholder: boolean;
  readonly hidden: boolean;
  readonly currency: string | null;
  readonly equityType: string | null;
  readonly higherBalanceLimit: string | null;
  readonly lowerBalanceLimit: string | null;
  readonly balanceLimitIncludesSubaccounts: boolean;
  readonly autoInterestTransfer: boolean;
  readonly taxRelated: boolean;
  readonly taxUsCode: string | null;
  readonly taxUsPayerNameSource: string | null;
  readonly taxUsCopyNumber: string | null;
}

/**
 * `"Assets:Bank:Checking"`-style full path, the way desktop GnuCash's account
 * picker shows it.
 *
 * Ancestor walk stops naming a parent once it reaches the structural ROOT --
 * detected by `type === "ROOT"`, not by "has no parent of its own". Those are
 * not the same thing in this app: a top-level account can be parented either
 * way (a book template parents it under the real ROOT account; the "New
 * account" form's "No parent (top level)" choice stores `parentGuid: null`
 * directly, with no reference to ROOT at all). Checking "no parent" would
 * wrongly treat any *manually*-created top-level account as if it were the
 * ROOT itself, silently dropping its own name from every descendant's path
 * (e.g. a manually created top-level "Taxes" with a child "Federal" would
 * report the child's path as just "Federal" instead of "Taxes:Federal").
 */
export function accountPath(document: GncXmlDocument, account: XmlAccount): string {
  const names: string[] = [account.name];
  let parentGuid = account.parentGuid;
  const seen = new Set<string>([account.guid]);
  while (parentGuid) {
    const parent = document.account(parentGuid);
    if (!parent || seen.has(parent.guid)) break;
    seen.add(parent.guid);
    if (parent.type !== "ROOT") names.unshift(parent.name);
    parentGuid = parent.parentGuid;
  }
  return names.join(":");
}

/** The account's full path, or its bare guid if it no longer exists (never throws). */
export function accountPathOrGuid(
  document: GncXmlDocument,
  accountGuid: string,
): string {
  const account = document.account(accountGuid);
  return account ? accountPath(document, account) : accountGuid;
}

/**
 * Minimal account shape `accountRowPaths` needs -- matches `book.ts`'s own
 * `AccountRow`/`AccountNode` (and `reports.ts`'s `ReportAccount`)
 * structurally, so callers pass their existing rows with no reshaping.
 */
export interface AccountPathRow {
  readonly guid: string;
  readonly name: string;
  readonly parent_guid?: string | null;
}

/**
 * `"Assets:Bank:Checking"`-style full paths for a whole list of accounts at
 * once, keyed by guid -- the same convention as `accountPath` above, but for
 * callers that already have a flat row list (`book.ts`'s account pickers)
 * instead of a `GncXmlDocument` to call `document.account(guid)` against.
 *
 * Pass the *full* visible row list here, even when only rendering a
 * filtered-down subset as `<option>`s (e.g. non-placeholder leaf accounts
 * only): an ancestor that is itself a placeholder (the common case -- "Bank"
 * above "Checking" is almost always one) must still be present to resolve,
 * or its descendants' paths get silently truncated.
 *
 * Two different accounts can legitimately share a leaf name under different
 * parents (e.g. two "Checking" accounts in different top-level categories),
 * and a flat `<select>` has no tree indentation to tell them apart the way
 * desktop GnuCash's own account-tree widget does -- every picker must show
 * enough of the path to disambiguate them, and the full path is simplest.
 *
 * Unlike `accountPath`, this never needs to special-case the structural
 * ROOT: every caller (`visibleAccountRows` and everything derived from it)
 * already excludes ROOT-typed rows, so a top-level account's `parent_guid`
 * either is `null` or simply isn't a key in `rows` -- the walk stops there
 * either way, with no ROOT name to accidentally include or skip.
 */
export function accountRowPaths<T extends AccountPathRow>(
  rows: readonly T[],
): Map<string, string> {
  const byGuid = new Map<string, AccountPathRow>(rows.map((row) => [row.guid, row]));
  const paths = new Map<string, string>();
  for (const row of rows) {
    const names: string[] = [row.name];
    let parentGuid = row.parent_guid;
    const seen = new Set<string>([row.guid]);
    while (parentGuid) {
      const parent = byGuid.get(parentGuid);
      if (!parent || seen.has(parent.guid)) break;
      seen.add(parent.guid);
      names.unshift(parent.name);
      parentGuid = parent.parent_guid;
    }
    paths.set(row.guid, names.join(":"));
  }
  return paths;
}

/**
 * True when an account named `name` already exists directly under
 * `parentGuid` -- i.e. creating (or renaming/reparenting into) it would
 * produce a second account with the exact same full path, which should
 * never happen even though two *different* accounts legitimately share a
 * leaf name under different parents (that's the problem `accountRowPaths`
 * disambiguates in pickers, not this). Case/whitespace-insensitive, matching
 * `ensureImportsAccount`'s own name-matching convention elsewhere in this
 * app.
 *
 * `parentGuid` is normalized so a `null` parent and the structural ROOT's
 * own guid are treated as the same "top level" slot: this app creates
 * top-level accounts both ways (a book template parents them under the real
 * ROOT account; the "New account" form's "No parent (top level)" choice
 * stores `null`), so comparing the raw values would miss a real top-level
 * duplicate whenever the two sides used different representations.
 *
 * Pass `excludeGuid` (the account being edited) when checking a rename/
 * reparent, so renaming an account to the name and parent it already has
 * doesn't flag itself as a duplicate.
 */
export function hasDuplicateAccountPath(
  document: GncXmlDocument,
  parentGuid: string | null,
  name: string,
  excludeGuid?: string,
): boolean {
  const accounts = document.accounts();
  const rootGuid = accounts.find((account) => account.type === "ROOT")?.guid ?? null;
  const normalize = (guid: string | null): string | null =>
    guid === rootGuid ? null : guid;
  const target = normalize(parentGuid);
  const trimmed = name.trim().toLowerCase();
  return accounts.some(
    (account) =>
      account.type !== "ROOT" &&
      account.guid !== excludeGuid &&
      normalize(account.parentGuid) === target &&
      account.name.trim().toLowerCase() === trimmed,
  );
}

/**
 * Desktop GnuCash's Edit -> Find Account search over the account tree:
 * matches name, full path, code, description or notes (case-insensitive),
 * then keeps matching accounts plus their ancestor rows so the result can
 * still render as a tree with context. Empty query returns all rows.
 */
export interface FindableAccountRow extends AccountPathRow {
  readonly code?: string;
  readonly description?: string;
  readonly notes?: string;
}

export function filterAccountRowsForFind<T extends FindableAccountRow>(
  rows: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...rows];
  const paths = accountRowPaths(rows);
  const byGuid = new Map<string, T>(rows.map((row) => [row.guid, row]));
  const keep = new Set<string>();
  for (const row of rows) {
    const haystack = [
      row.name,
      paths.get(row.guid) ?? "",
      row.code ?? "",
      row.description ?? "",
      row.notes ?? "",
    ]
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(needle)) continue;
    let current: T | undefined = row;
    const seen = new Set<string>();
    while (current && !seen.has(current.guid)) {
      seen.add(current.guid);
      keep.add(current.guid);
      current = current.parent_guid ? byGuid.get(current.parent_guid) : undefined;
    }
  }
  return rows.filter((row) => keep.has(row.guid));
}

export function toAccountView(
  document: GncXmlDocument,
  account: XmlAccount,
): AccountView {
  return {
    guid: account.guid,
    name: account.name,
    path: accountPath(document, account),
    type: account.type,
    code: account.code,
    description: account.description,
    notes: account.notes,
    color: account.color,
    placeholder: account.placeholder,
    hidden: account.hidden,
    currency: account.commodity?.id ?? null,
    equityType: account.equityType,
    higherBalanceLimit:
      account.higherBalanceLimit === null
        ? null
        : formatRational(account.higherBalanceLimit),
    lowerBalanceLimit:
      account.lowerBalanceLimit === null
        ? null
        : formatRational(account.lowerBalanceLimit),
    balanceLimitIncludesSubaccounts: account.balanceLimitIncludesSubaccounts,
    autoInterestTransfer: account.autoInterestTransfer,
    taxRelated: account.taxRelated,
    taxUsCode: account.taxUsCode,
    taxUsPayerNameSource: account.taxUsPayerNameSource,
    taxUsCopyNumber: account.taxUsCopyNumber,
  };
}
