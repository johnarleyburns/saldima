// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The QuickBooks Desktop IIF import plan (Phase 4 of the plan): "match
 * each IIF account to an existing account by full path, or stage it as a
 * new account to create" plus "validate every transaction's splits net to
 * zero before building the plan". Modeled on
 * `packages/importers/src/plan.ts`'s own preview-before-posting shape for
 * the unrelated bank-statement import flow (see that module's own doc
 * comment) -- this is its spiritual counterpart for a whole chart of
 * accounts plus multi-split general-journal transactions, not a reuse of
 * `plan.ts`'s bank-statement-specific `ImportRow`/`ImportMapping` types,
 * which that module's own doc comment says stay scoped to bank
 * statements.
 *
 * `buildIifImportPlan` is a pure function: it never creates an account or
 * posts a transaction itself. That happens in
 * `apps/web/src/book.ts`'s `/app/import/quickbooks` route, through the
 * same `createAccount`/`postTransaction` path every other mutation in
 * this app already goes through (see those functions' own balance/
 * duplicate-guid invariants in `xml-document.ts`) -- never a second,
 * parallel "fast" insert path. Being pure also means the real
 * preview-then-confirm UI can call it twice against the exact same
 * inputs -- once to render the preview, once again right before posting
 * -- and get the identical plan both times, with nothing able to drift
 * between what the user reviewed and what actually gets written.
 */

import type { ParsedIif, ParsedIifAccountRow, ParsedIifTransaction } from "./iif.ts";
import { buildAccountPaths } from "./iif.ts";
import type { AccountType } from "./ledger.ts";
import { addMoney, formatMoney, isZeroMoney, type Money, money } from "./money.ts";
import { ACCOUNT_TYPES } from "./templates.ts";
import type { GncXmlDocument } from "./xml-document.ts";

/**
 * The reverse of `iif.ts`'s own `GNUCASH_TO_IIF_ACCOUNT_TYPE` table (see
 * that table's own doc comment for the full citation trail behind every
 * QuickBooks Desktop `ACCNTTYPE` keyword). Inverting a many-to-one table
 * necessarily loses information in one direction or the other; rather
 * than silently picking a value, every entry below that isn't an
 * unambiguous inverse is marked `confident: false` so the import preview
 * can flag it for the user to confirm or change, never a silent guess
 * that's indistinguishable from a sure thing.
 *
 * Unambiguous (the exact inverse of a forward-table entry that was itself
 * an exact match, with no other GnuCash type mapping to the same
 * keyword): `AP`->`PAYABLE`, `AR`->`RECEIVABLE`, `BANK`->`BANK`,
 * `CCARD`->`CREDIT`, `EQUITY`->`EQUITY`, `EXP`->`EXPENSE`, `INC`->`INCOME`.
 *
 * `OASSET`/`OCLIAB` were each the forward table's target for *several*
 * different GnuCash types (`ASSET`/`STOCK`/`MUTUAL`->`OASSET`;
 * `LIABILITY`->`OCLIAB` alone, so actually unambiguous on its own) -- but
 * this app's own restricted, user-creatable `AccountType` list
 * (`templates.ts`'s `ACCOUNT_TYPES`, the same list the "Add account" form
 * validates against) has no `STOCK`/`MUTUAL`/`CURRENCY`/`TRADING` choice
 * at all, so `ASSET` is in practice the *only* real candidate either
 * keyword could resolve to in this app: both are confident after all.
 * `NONPOSTING` (QuickBooks's own bucket for Estimates/Purchase
 * Orders/Sales Orders -- things that track something other than real
 * money) has no equivalent in that restricted list whatsoever, so it is
 * marked not confident and defaults to `ASSET` purely as a safe,
 * always-overridable starting point -- never silently treated as a real
 * balance-sheet account.
 *
 * The remaining keywords (`COGS`, `EXEXP`, `EXINC`, `FIXASSET`,
 * `LTLIAB`, `OCASSET`) never appear in anything this app's own
 * `serializeIif` writes -- that module's own forward table only ever
 * emits `BANK`/`OASSET`/`AR`/`NONPOSTING`/`CCARD`/`OCLIAB`/`AP`/`EQUITY`/
 * `INC`/`EXP` -- so they can only appear in a real, QuickBooks-authored
 * file this app didn't itself produce. Each still gets a sensible,
 * documented best-effort default rather than a blind guess: `COGS`/
 * `EXEXP`->`EXPENSE`, `EXINC`->`INCOME`, `FIXASSET`/`OCASSET`->`ASSET`,
 * `LTLIAB`->`LIABILITY` -- all marked `confident: false` because this
 * app's restricted type list collapses a real distinction QuickBooks
 * itself draws (current vs. fixed asset, short- vs. long-term liability,
 * ordinary vs. "other" income/expense), the same kind of lossy collapse
 * the forward table documents for the opposite direction.
 */
const IIF_TO_GNUCASH_ACCOUNT_TYPE: Readonly<
  Record<string, { readonly type: AccountType; readonly confident: boolean }>
> = {
  AP: { type: "PAYABLE", confident: true },
  AR: { type: "RECEIVABLE", confident: true },
  BANK: { type: "BANK", confident: true },
  CCARD: { type: "CREDIT", confident: true },
  COGS: { type: "EXPENSE", confident: false },
  EQUITY: { type: "EQUITY", confident: true },
  EXEXP: { type: "EXPENSE", confident: false },
  EXINC: { type: "INCOME", confident: false },
  EXP: { type: "EXPENSE", confident: true },
  FIXASSET: { type: "ASSET", confident: false },
  INC: { type: "INCOME", confident: true },
  LTLIAB: { type: "LIABILITY", confident: false },
  NONPOSTING: { type: "ASSET", confident: false },
  OASSET: { type: "ASSET", confident: true },
  OCASSET: { type: "ASSET", confident: false },
  OCLIAB: { type: "LIABILITY", confident: true },
};

/**
 * Last-resort default for a blank or wholly unrecognised `ACCNTTYPE`
 * (a future QuickBooks keyword this table doesn't know, or a hand-edited
 * file) -- never thrown away, so no account goes missing from the plan,
 * but always `confident: false` so the review UI never implies this was
 * a real inference.
 */
const FALLBACK_ACCOUNT_TYPE_INFERENCE = {
  type: "ASSET" as AccountType,
  confident: false,
};

/**
 * Infers a GnuCash account type from a raw IIF `ACCNTTYPE` keyword. Case-
 * insensitive (real files are consistently uppercase, but this is cheap
 * insurance against a hand-edited one that isn't).
 */
export function inferGnucashAccountType(iifAccountType: string): {
  readonly type: AccountType;
  readonly confident: boolean;
} {
  const key = iifAccountType.trim().toUpperCase();
  return IIF_TO_GNUCASH_ACCOUNT_TYPE[key] ?? FALLBACK_ACCOUNT_TYPE_INFERENCE;
}

/** Every inferred type is always one of this app's own creatable account types -- never a type the "Add account" form itself couldn't produce. */
export function isCreatableAccountType(value: string): value is AccountType {
  return (ACCOUNT_TYPES as readonly string[]).includes(value);
}

/** Trims each colon-separated segment, preserving case -- the display form shown to the user. */
export function trimIifPathSegments(path: string): string {
  return path
    .split(":")
    .map((segment) => segment.trim())
    .join(":");
}

/**
 * Case/whitespace-insensitive per segment, matching
 * `apps/web/src/account-view.ts`'s `hasDuplicateAccountPath` convention
 * (PR #198's "no duplicate full account paths" invariant) -- two accounts
 * differing only by case or stray whitespace are the same real-world
 * account, never two to create.
 */
export function normalizeIifAccountPathKey(path: string): string {
  return trimIifPathSegments(path).toLowerCase();
}

function pathPrefixes(path: string): string[] {
  const segments = trimIifPathSegments(path).split(":");
  const prefixes: string[] = [];
  for (let end = 1; end <= segments.length; end += 1) {
    prefixes.push(segments.slice(0, end).join(":"));
  }
  return prefixes;
}

/**
 * Every existing account's full colon path in this book, normalised and
 * mapped to its guid -- the "does this IIF account already exist" side of
 * the match. `ROOT` is excluded, the same as `iif.ts`'s own
 * `exportableAccounts` excludes it from export: it is a structural
 * container, never a real, matchable account.
 */
export function existingIifAccountPaths(document: GncXmlDocument): Map<string, string> {
  const accounts = document.accounts().filter((account) => account.type !== "ROOT");
  // `buildAccountPaths` sets an entry for every guid in the array it is
  // given, so looking one back up here for the very same array always
  // finds it -- the non-null assertion below reflects that, not a guess.
  const pathsByGuid = buildAccountPaths(accounts);
  const byPath = new Map<string, string>();
  for (const account of accounts) {
    byPath.set(
      normalizeIifAccountPathKey(pathsByGuid.get(account.guid) as string),
      account.guid,
    );
  }
  return byPath;
}

/**
 * The same match as `existingIifAccountPaths`, but mapped to the
 * account's own real display path rather than its guid -- used to show
 * an existing account under *its own* casing in the preview/plan, never
 * under whatever casing the IIF file itself happened to use (the file's
 * casing might legitimately differ, e.g. "assets:bank" referencing the
 * real "Assets:Bank").
 */
function existingIifAccountDisplayPaths(document: GncXmlDocument): Map<string, string> {
  const accounts = document.accounts().filter((account) => account.type !== "ROOT");
  const pathsByGuid = buildAccountPaths(accounts);
  const byKey = new Map<string, string>();
  for (const account of accounts) {
    const path = pathsByGuid.get(account.guid) as string;
    byKey.set(normalizeIifAccountPathKey(path), path);
  }
  return byKey;
}

/** A chart-of-accounts entry this plan proposes creating -- never created silently; see this module's own doc comment. */
export interface PlannedNewIifAccount {
  /** The full colon path this account will be created at, trimmed but case-preserved. */
  readonly path: string;
  /** `null` for a top-level account; otherwise another entry in this same plan, or an account that already exists. */
  readonly parentPath: string | null;
  readonly inferredType: AccountType;
  /** `false` when `inferredType` is a documented best-effort default, not an unambiguous inverse -- see `inferGnucashAccountType`. */
  readonly typeConfident: boolean;
  /**
   * `true` only when this path has no `ACCNT` row of its own in the file
   * *and* no split posts to it directly -- it exists purely to complete
   * the tree down to a deeper account (e.g. the file declares
   * "Assets:Bank:Checking" but never "Assets" on its own). An explicitly declared account is never
   * assumed to be a non-posting placeholder: a real QuickBooks chart of
   * accounts routinely posts directly to a "parent" account as well as
   * having sub-accounts under it, and this app has no signal from IIF
   * either way, so the safer default -- never silently making an
   * account unusable -- is to leave every declared account postable.
   */
  readonly placeholder: boolean;
  readonly description: string;
  readonly code: string;
}

/** One split inside a `PlannedIifTransaction`, resolved to a canonical (existing-or-planned) account path. */
export interface PlannedIifSplit {
  readonly accountPath: string;
  readonly value: Money;
  readonly memo: string;
}

/** A transaction whose splits balance and is ready to post. */
export interface PlannedIifTransaction {
  /** The source file's `TRNS` row line number, for cross-referencing the preview against the original file. */
  readonly line: number;
  readonly date: string;
  readonly num: string;
  readonly description: string;
  readonly splits: readonly PlannedIifSplit[];
}

/** A transaction the plan refuses to post, and why -- never silently dropped; see this module's own doc comment. */
export interface RejectedIifTransaction {
  readonly line: number;
  readonly date: string;
  readonly description: string;
  readonly reason: string;
}

export interface IifImportPlan {
  /** Parents always appear before their own children -- safe to create in array order. */
  readonly newAccounts: readonly PlannedNewIifAccount[];
  readonly transactions: readonly PlannedIifTransaction[];
  readonly rejectedTransactions: readonly RejectedIifTransaction[];
  readonly skippedSections: ParsedIif["skippedSections"];
}

/**
 * `null` when a transaction balances and is postable; otherwise a clear,
 * human-readable reason, with no coercion or dropped splits. Splits are
 * compared in IIF's own decimal precision (`parseDecimal` in `iif.ts`
 * keeps the exact value from the file, not rounded to cents), the same
 * exact-rational arithmetic `GncXmlDocument.postTransaction` itself
 * enforces -- this is the identical invariant, checked before planning
 * rather than left to fail later inside a mutation that's already
 * supposed to have been reviewed.
 */
function balanceIssue(transaction: ParsedIifTransaction): string | null {
  if (transaction.splits.length < 2) {
    return `has only ${transaction.splits.length} split${transaction.splits.length === 1 ? "" : "s"} -- a transaction needs at least two to balance`;
  }
  let total: Money = money(0n);
  for (const split of transaction.splits) total = addMoney(total, split.amount);
  if (!isZeroMoney(total)) {
    const sign = total.num > 0n ? "+" : "";
    return `splits sum to ${sign}${formatMoney(total, 100n)} instead of 0.00`;
  }
  return null;
}

/**
 * An undeclared account (one with no `ACCNT` row of its own) has no
 * `ACCNTTYPE` to infer from. When the file declares at least one account
 * *under* it, that descendant's type is the best available evidence --
 * GnuCash keeps a parent and its children in the same broad category
 * (an "Expenses" parent of an expense account is itself an expense
 * account), so proposing the generic `ASSET` fallback there would only
 * hand the user a wrong default to fix. Always `confident: false`: the
 * type is still a suggestion for review, never a real declaration.
 */
function undeclaredAccountTypeInference(
  key: string,
  declaredAccounts: readonly ParsedIifAccountRow[],
): { readonly type: AccountType; readonly confident: boolean } {
  const prefix = `${key}:`;
  const descendant = declaredAccounts.find((row) =>
    normalizeIifAccountPathKey(row.name).startsWith(prefix),
  );
  if (!descendant) return FALLBACK_ACCOUNT_TYPE_INFERENCE;
  return { type: inferGnucashAccountType(descendant.type).type, confident: false };
}

/** Every existing placeholder account in this book, by normalised path -> its own display path. */
function existingPlaceholderDisplayPaths(
  document: GncXmlDocument,
): Map<string, string> {
  const accounts = document.accounts().filter((account) => account.type !== "ROOT");
  const pathsByGuid = buildAccountPaths(accounts);
  const byKey = new Map<string, string>();
  for (const account of accounts) {
    if (!account.placeholder) continue;
    const path = pathsByGuid.get(account.guid) as string;
    byKey.set(normalizeIifAccountPathKey(path), path);
  }
  return byKey;
}

/**
 * `null` unless a split posts to an account that already exists in this
 * book as a placeholder -- this app never lets a posting land in a
 * placeholder anywhere else (the journal and bank import only ever offer
 * postable accounts), so an imported one is rejected with a clear reason
 * too, rather than quietly breaking that invariant.
 */
function placeholderIssue(
  transaction: ParsedIifTransaction,
  existingPlaceholders: ReadonlyMap<string, string>,
): string | null {
  for (const split of transaction.splits) {
    const path = existingPlaceholders.get(
      normalizeIifAccountPathKey(split.accountPath),
    );
    if (path) {
      return `posts to "${path}", a placeholder account -- placeholder accounts only group other accounts and cannot receive postings`;
    }
  }
  return null;
}

/**
 * Builds the reviewable import plan: every IIF account matched against
 * this book's existing accounts by full path (never a second account at
 * a path that already exists -- PR #198's invariant), every unmatched one
 * staged as new with an inferred-but-overridable type, and every
 * transaction's splits validated to net to zero *before* it's allowed
 * into `transactions` -- a transaction that doesn't balance is rejected
 * on its own, with a clear reason, rather than blocking every other
 * transaction in the file or silently coercing its amounts to force a
 * balance.
 */
export function buildIifImportPlan(
  parsed: ParsedIif,
  document: GncXmlDocument,
): IifImportPlan {
  const existing = existingIifAccountPaths(document);
  const existingDisplayPaths = existingIifAccountDisplayPaths(document);

  // First-seen casing wins for every distinct normalised path. Declared
  // `ACCNT` rows are folded in before any transaction split, so an
  // explicit chart-of-accounts declaration's own casing always wins over
  // a stray differently-cased reference inside a transaction.
  const canonicalPaths = new Map<string, string>(); // normalized key -> display path
  const declaredByKey = new Map<string, ParsedIifAccountRow>();

  function notePath(path: string): void {
    for (const prefix of pathPrefixes(path)) {
      const key = normalizeIifAccountPathKey(prefix);
      if (!canonicalPaths.has(key)) canonicalPaths.set(key, prefix);
    }
  }

  for (const row of parsed.accounts) {
    notePath(row.name);
    const key = normalizeIifAccountPathKey(row.name);
    if (!declaredByKey.has(key)) declaredByKey.set(key, row);
  }
  // Every account a split posts to directly -- such an account can never
  // be staged as a placeholder, declared or not, since a placeholder
  // account only groups other accounts and never receives a posting.
  const postedToKeys = new Set<string>();
  for (const transaction of parsed.transactions) {
    for (const split of transaction.splits) {
      notePath(split.accountPath);
      postedToKeys.add(normalizeIifAccountPathKey(split.accountPath));
    }
  }

  // Shallowest paths first, so every parent is already resolved (either
  // matched to an existing account or earlier in `newAccounts`) by the
  // time its own children are processed.
  const orderedPaths = [...canonicalPaths.entries()].sort(([a], [b]) => {
    const depthA = a.split(":").length;
    const depthB = b.split(":").length;
    return depthA !== depthB ? depthA - depthB : a.localeCompare(b);
  });

  const newAccounts: PlannedNewIifAccount[] = [];
  for (const [key, path] of orderedPaths) {
    if (existing.has(key)) continue; // already a real account; nothing to plan
    const declared = declaredByKey.get(key);
    const segments = path.split(":");
    const parentPath = segments.length > 1 ? segments.slice(0, -1).join(":") : null;
    const inference = declared
      ? inferGnucashAccountType(declared.type)
      : undeclaredAccountTypeInference(key, parsed.accounts);
    newAccounts.push({
      path,
      parentPath,
      inferredType: inference.type,
      typeConfident: inference.confident,
      placeholder: declared === undefined && !postedToKeys.has(key),
      description: declared?.description ?? "",
      code: declared?.code ?? "",
    });
  }

  const transactions: PlannedIifTransaction[] = [];
  const rejectedTransactions: RejectedIifTransaction[] = [];
  const existingPlaceholders = existingPlaceholderDisplayPaths(document);
  for (const transaction of parsed.transactions) {
    const reason =
      balanceIssue(transaction) ?? placeholderIssue(transaction, existingPlaceholders);
    if (reason) {
      rejectedTransactions.push({
        line: transaction.line,
        date: transaction.date,
        description: transaction.description,
        reason,
      });
      continue;
    }
    transactions.push({
      line: transaction.line,
      date: transaction.date,
      num: transaction.num,
      description: transaction.description,
      splits: transaction.splits.map((split) => {
        const key = normalizeIifAccountPathKey(split.accountPath);
        // `notePath` above already ran over every split of every parsed
        // transaction (rejected ones included), so `canonicalPaths` is
        // guaranteed to hold this exact key by now -- the non-null
        // assertion reflects that invariant, not an assumption.
        const canonicalPath =
          existingDisplayPaths.get(key) ?? (canonicalPaths.get(key) as string);
        return {
          // An already-existing account is always shown under its own real
          // path, never under whatever casing the file's split happened to
          // use (see `existingIifAccountDisplayPaths`'s own doc comment).
          accountPath: canonicalPath,
          value: split.amount,
          memo: split.memo,
        };
      }),
    });
  }

  return {
    newAccounts,
    transactions,
    rejectedTransactions,
    skippedSections: parsed.skippedSections,
  };
}
