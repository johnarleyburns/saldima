// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Desktop GnuCash's account-maintenance tools over this app's live
 * `GncXmlDocument`: Actions -> Check & Repair, Edit -> Renumber
 * Subaccounts and Edit -> Cascade Account Values. All behaviour here was
 * written from GnuCash's manual and dialog layout (read for behaviour
 * only; no GnuCash code was copied).
 */

import type { Guid } from "./guid.ts";
import { addMoney, equalsMoney, money, negateMoney } from "./money.ts";
import type { GncXmlDocument, XmlAccount } from "./xml-document.ts";
import { GncXmlError } from "./xml-document.ts";

// MARK: - Check & Repair

export interface CheckRepairFinding {
  readonly transaction_id: string;
  readonly date: string;
  readonly description: string;
  readonly currency: string;
  /** Signed amount that will be posted to Imbalance-<CUR>, or 0 if only orphan splits move. */
  readonly imbalance: string;
  readonly added_imbalance_split: boolean;
  readonly reassigned_orphan_splits: readonly string[];
}

export interface CheckRepairResult {
  readonly scope: "all" | "account";
  readonly account_id: string | null;
  readonly include_subaccounts: boolean;
  readonly checked_transactions: number;
  readonly balanced: boolean;
  readonly findings: readonly CheckRepairFinding[];
  readonly created_accounts: readonly {
    readonly account_id: string;
    readonly name: string;
    readonly type: string;
    readonly currency: string;
  }[];
  readonly repaired: boolean;
}

export interface CheckRepairOptions {
  readonly accountGuid?: string;
  readonly includeSubaccounts?: boolean;
  readonly repair: boolean;
  readonly nextAccountGuid?: () => Guid;
  readonly nextSplitGuid?: () => Guid;
}

function descendantsOf(accounts: readonly XmlAccount[], rootGuid: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const account of accounts) {
    if (!account.parentGuid) continue;
    const list = children.get(account.parentGuid) ?? [];
    list.push(account.guid);
    children.set(account.parentGuid, list);
  }
  const result = new Set<string>([rootGuid]);
  const queue = [rootGuid];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const child of children.get(current) ?? []) {
      if (result.has(child)) continue;
      result.add(child);
      queue.push(child);
    }
  }
  return result;
}

function rationalText(value: { readonly num: bigint; readonly denom: bigint }): string {
  if (value.denom === 1n) return value.num.toString();
  return `${value.num}/${value.denom}`;
}

/**
 * GnuCash's Actions -> Check & Repair: finds non-void transactions whose
 * split values do not sum to zero, plus splits whose account no longer
 * exists, and (with `repair: true`) repairs them non-destructively by
 * adding a balancing split to the top-level `Imbalance-<CUR>` bank
 * account (created on demand, matching GnuCash's own scrub) and/or moving
 * a missing-account split onto that same account. Nothing is deleted, and
 * existing split GUIDs and metadata are preserved through
 * `updateTransaction`.
 */
export function checkAndRepairDocument(
  document: GncXmlDocument,
  options: CheckRepairOptions,
): CheckRepairResult {
  const accounts = document.accounts();
  const accountByGuid = new Map(accounts.map((account) => [account.guid, account]));
  const root = accounts.find((account) => account.type === "ROOT");
  let scopeAccounts: Set<string> | null = null;
  if (options.accountGuid !== undefined) {
    if (!accountByGuid.has(options.accountGuid)) {
      throw new GncXmlError(`unknown account "${options.accountGuid}"`);
    }
    scopeAccounts = options.includeSubaccounts
      ? descendantsOf(accounts, options.accountGuid)
      : new Set([options.accountGuid]);
  }

  const findings: CheckRepairFinding[] = [];
  const createdAccounts: CheckRepairResult["created_accounts"][number][] = [];
  const imbalanceAccounts = new Map<string, XmlAccount>();
  const createdAccountIds = new Set<string>();
  let checked = 0;
  let repairedAny = false;

  const ensureImbalanceAccount = (currencyId: string): XmlAccount => {
    const existing = imbalanceAccounts.get(currencyId);
    if (existing) return existing;
    if (!root) {
      throw new GncXmlError(
        "Check & Repair needs a root account to hold the Imbalance account.",
      );
    }
    const name = `Imbalance-${currencyId}`;
    const found = accounts.find(
      (account) =>
        account.parentGuid === root.guid &&
        account.name === name &&
        account.commodity?.space === "CURRENCY" &&
        account.commodity.id === currencyId,
    );
    if (found) {
      imbalanceAccounts.set(currencyId, found);
      return found;
    }
    if (options.repair) {
      if (!options.nextAccountGuid) {
        throw new GncXmlError("repair requires a new account guid");
      }
      const commodity = { space: "CURRENCY", id: currencyId };
      const fraction =
        document
          .commodities()
          .find((item) => item.space === "CURRENCY" && item.id === currencyId)
          ?.fraction ?? 100;
      const created = document.createAccount(
        {
          name,
          type: "BANK",
          parentGuid: root.guid,
          commodity,
          commodityScu: fraction,
        },
        options.nextAccountGuid(),
      );
      accounts.push(created);
      accountByGuid.set(created.guid, created);
      imbalanceAccounts.set(currencyId, created);
      createdAccounts.push({
        account_id: created.guid,
        name: created.name,
        type: created.type,
        currency: currencyId,
      });
      return created;
    }
    // Dry-run preview: do not touch the document.
    const virtual: XmlAccount = {
      guid: "0".repeat(32),
      name,
      type: "BANK",
      parentGuid: root.guid,
      commodity: { space: "CURRENCY", id: currencyId },
      commodityScu: 100,
      code: "",
      description: "",
      notes: "",
      color: null,
      hidden: false,
      placeholder: false,
      equityType: null,
      higherBalanceLimit: null,
      lowerBalanceLimit: null,
      balanceLimitIncludesSubaccounts: false,
      autoInterestTransfer: false,
      taxRelated: false,
      taxUsCode: null,
      taxUsPayerNameSource: null,
      taxUsCopyNumber: null,
    };
    imbalanceAccounts.set(currencyId, virtual);
    createdAccounts.push({
      account_id: "",
      name,
      type: "BANK",
      currency: currencyId,
    });
    return virtual;
  };

  for (const tx of document.transactions()) {
    const touchesScope =
      scopeAccounts === null ||
      tx.splits.some((split) => scopeAccounts.has(split.accountGuid));
    if (!touchesScope) continue;
    checked += 1;
    if (tx.voided) continue;
    const total = tx.splits.reduce(
      (sum, split) => addMoney(sum, split.value),
      money(0n),
    );
    const adjustment = negateMoney(total);
    const unbalanced = !equalsMoney(adjustment, money(0n));
    const orphanSplits = tx.splits.filter(
      (split) => !accountByGuid.has(split.accountGuid),
    );
    if (!unbalanced && orphanSplits.length === 0) continue;
    const currencyId = tx.currency?.id ?? "USD";
    const finding: CheckRepairFinding = {
      transaction_id: tx.guid,
      date: tx.datePosted.slice(0, 10),
      description: tx.description,
      currency: currencyId,
      imbalance: rationalText(adjustment),
      added_imbalance_split: unbalanced,
      reassigned_orphan_splits: orphanSplits.map((split) => split.guid),
    };
    findings.push(finding);
    if (!options.repair) continue;
    const imbalanceAccount = ensureImbalanceAccount(currencyId);
    const newSplits = tx.splits.map((split) => ({
      splitGuid: split.guid as Guid,
      accountGuid: accountByGuid.has(split.accountGuid)
        ? split.accountGuid
        : imbalanceAccount.guid,
      value: split.value,
      quantity: split.quantity,
    }));
    if (unbalanced) {
      const splitGuid = options.nextSplitGuid?.();
      if (!splitGuid) throw new GncXmlError("repair requires a new split guid");
      newSplits.push({
        splitGuid,
        accountGuid: imbalanceAccount.guid,
        value: adjustment,
        quantity: adjustment,
      });
    }
    if (newSplits.length >= 2) {
      document.updateTransaction(tx.guid, { splits: newSplits });
      repairedAny = true;
      if (!createdAccountIds.has(imbalanceAccount.guid)) {
        createdAccountIds.add(imbalanceAccount.guid);
      }
    }
  }

  return {
    scope: options.accountGuid === undefined ? "all" : "account",
    account_id: options.accountGuid ?? null,
    include_subaccounts: Boolean(options.includeSubaccounts),
    checked_transactions: checked,
    balanced: findings.length === 0,
    findings,
    created_accounts: createdAccounts,
    repaired: options.repair ? repairedAny : false,
  };
}

// MARK: - Renumber Subaccounts

export interface RenumberSubaccountsOptions {
  readonly accountGuid: string;
  /** Defaults to the parent account's own code (or name when it has no code). */
  readonly prefix?: string;
  /** How much each successive immediate sub-account's number increases (default 10). */
  readonly interval?: number;
  /** Zero-pad width for the generated number (default 3). */
  readonly digits?: number;
}

export interface RenumberSubaccountsResult {
  readonly parent_id: string;
  readonly prefix: string;
  readonly interval: number;
  readonly digits: number;
  readonly changes: readonly {
    readonly account_id: string;
    readonly name: string;
    readonly old_code: string | null;
    readonly new_code: string;
  }[];
}

/**
 * Desktop GnuCash's Edit -> Renumber Subaccounts: rewrites the code field
 * of each *immediate* sub-account (`<prefix>-<zero-padded n>`, n starting
 * at `interval` and stepping by `interval`), in current code/name order.
 */
export function renumberSubaccounts(
  document: GncXmlDocument,
  options: RenumberSubaccountsOptions,
): RenumberSubaccountsResult {
  const parent = document.account(options.accountGuid);
  if (!parent) {
    throw new GncXmlError(`unknown account "${options.accountGuid}"`);
  }
  const children = document
    .accounts()
    .filter((account) => account.parentGuid === parent.guid)
    .sort((left, right) => {
      const byCode = (left.code ?? "").localeCompare(right.code ?? "");
      if (byCode !== 0) return byCode;
      return left.name.localeCompare(right.name);
    });
  if (children.length === 0) {
    throw new GncXmlError("This account has no sub-accounts to renumber.");
  }
  const prefix = (options.prefix ?? parent.code ?? "").trim() || parent.name;
  const interval = options.interval ?? 10;
  const digits = options.digits ?? 3;
  if (!Number.isInteger(interval) || interval < 1 || interval > 10_000) {
    throw new GncXmlError("interval must be a whole number from 1 to 10000");
  }
  if (!Number.isInteger(digits) || digits < 1 || digits > 100) {
    throw new GncXmlError("digits must be a whole number from 1 to 100");
  }
  const changes = children.map((child, index) => {
    const oldCode = child.code || null;
    const number = interval * (index + 1);
    const newCode = `${prefix}-${String(number).padStart(digits, "0")}`;
    document.updateAccount(child.guid, { code: newCode });
    return {
      account_id: child.guid,
      name: child.name,
      old_code: oldCode,
      new_code: newCode,
    };
  });
  return {
    parent_id: parent.guid,
    prefix,
    interval,
    digits,
    changes,
  };
}

// MARK: - Cascade Account Values

export type CascadeProperty = "color" | "placeholder" | "hidden";

export interface CascadeAccountPropertiesOptions {
  readonly accountGuid: string;
  /** Which sections to cascade; defaults to all three, matching GnuCash's dialog. */
  readonly properties?: readonly CascadeProperty[];
  /** When false (default), an existing descendant color is kept. */
  readonly replaceExistingColor?: boolean;
}

export interface CascadeAccountPropertiesResult {
  readonly source_account_id: string;
  readonly properties: readonly CascadeProperty[];
  readonly updated_accounts: readonly {
    readonly account_id: string;
    readonly name: string;
  }[];
}

/**
 * Desktop GnuCash's Edit -> Cascade Account Values: copies the source
 * account's color, placeholder and hidden settings to all of its
 * descendants. Existing descendant colors are left alone unless
 * `replaceExistingColor` is true, matching the dialog's own checkbox.
 */
export function cascadeAccountProperties(
  document: GncXmlDocument,
  options: CascadeAccountPropertiesOptions,
): CascadeAccountPropertiesResult {
  const source = document.account(options.accountGuid);
  if (!source) {
    throw new GncXmlError(`unknown account "${options.accountGuid}"`);
  }
  const properties = options.properties ?? ["color", "placeholder", "hidden"];
  const valid: readonly CascadeProperty[] = ["color", "placeholder", "hidden"];
  for (const property of properties) {
    if (!valid.includes(property)) {
      throw new GncXmlError(`unknown cascade property "${property}"`);
    }
  }
  const descendants = [...descendantsOf(document.accounts(), source.guid)]
    .filter((guid) => guid !== source.guid)
    .map((guid) => document.account(guid))
    .filter((account): account is XmlAccount => account !== undefined);
  const updated: Array<{ account_id: string; name: string }> = [];
  for (const child of descendants) {
    const patch: {
      color?: string | null;
      placeholder?: boolean;
      hidden?: boolean;
    } = {};
    if (properties.includes("placeholder")) patch.placeholder = source.placeholder;
    if (properties.includes("hidden")) patch.hidden = source.hidden;
    if (
      properties.includes("color") &&
      source.color !== null &&
      (options.replaceExistingColor || child.color === null)
    ) {
      patch.color = source.color;
    }
    if (Object.keys(patch).length === 0) continue;
    const before = child;
    const after = document.updateAccount(child.guid, patch);
    if (
      before.placeholder !== after.placeholder ||
      before.hidden !== after.hidden ||
      before.color !== after.color
    ) {
      updated.push({ account_id: child.guid, name: child.name });
    }
  }
  return {
    source_account_id: source.guid,
    properties,
    updated_accounts: updated,
  };
}
