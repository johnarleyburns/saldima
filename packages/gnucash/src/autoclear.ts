// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Desktop GnuCash's Actions -> Auto clear... tool (`gnc-autoclear.cpp` and
 * `window-autoclear.c`, read for behaviour only): given an account's ending
 * balance (for example the current online-bank balance), find the unique
 * subset of uncleared splits whose sum, together with splits already
 * cleared/reconciled/frozen, reaches that balance, and mark exactly those
 * splits cleared (`c`). The search mirrors GnuCash's: zero-amount splits are
 * skipped, ambiguous subsets are refused rather than guessing, unreachable
 * balances are refused, and the search is bounded so a large account cannot
 * spin a request forever.
 *
 * Original TypeScript implementation; no GnuCash source code copied.
 */

import { addMoney, formatMoney, type Money, money, subtractMoney } from "./money.ts";
import type { GncXmlDocument } from "./xml-document.ts";
import { GncXmlError } from "./xml-document.ts";

export interface AutoClearInputSplit {
  readonly splitGuid: string;
  readonly transactionGuid: string;
  readonly date: string;
  readonly description?: string;
  /** Split amount in the account's own commodity (`<split:quantity>`). */
  readonly amount: Money;
  readonly reconcileState: string;
}

export interface AutoClearClearedSplit {
  readonly splitGuid: string;
  readonly transactionGuid: string;
  readonly date: string;
  readonly description: string;
  readonly amount: Money;
}

export interface AutoClearSolveResult {
  readonly alreadyCleared: Money;
  readonly target: Money;
  readonly cleared: readonly AutoClearClearedSplit[];
}

export interface AutoClearSolveOptions {
  /** Deterministic search-node budget, not a wall-clock timeout. */
  readonly maxNodes?: number;
}

export interface AutoClearAccountResult {
  readonly accountId: string;
  readonly endingBalance: Money;
  readonly alreadyCleared: string;
  readonly cleared: readonly AutoClearClearedSplit[];
  readonly count: number;
}

const DEFAULT_MAX_NODES = 1_000_000;

function absBig(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function gcdBig(left: bigint, right: bigint): bigint {
  let a = absBig(left);
  let b = absBig(right);
  while (b !== 0n) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a === 0n ? 1n : a;
}

function lcmBig(left: bigint, right: bigint): bigint {
  return (left / gcdBig(left, right)) * right;
}

interface Candidate {
  readonly split: AutoClearInputSplit;
  readonly intAmount: bigint;
}

/**
 * Pure subset-sum part of Auto-clear. `endingBalance` and every split amount
 * are exact `Money` values; internally scaled to a common integer denominator
 * (the same exact-rational precision, without floating point).
 */
export function solveAutoClear(
  splits: readonly AutoClearInputSplit[],
  endingBalance: Money,
  options: AutoClearSolveOptions = {},
): AutoClearSolveResult {
  const alreadyCleared = splits
    .filter((split) => split.reconcileState !== "n")
    .reduce((sum, split) => addMoney(sum, split.amount), money(0n));
  const target = subtractMoney(endingBalance, alreadyCleared);
  if (target.num === 0n) {
    throw new GncXmlError("Account is already at Auto-Clear Balance.");
  }
  if (splits.length > 500) {
    throw new GncXmlError(
      "Auto-clear is limited to 500 uncleared splits; clear some manually first.",
    );
  }
  const uncleared = splits.filter(
    (split) => split.reconcileState === "n" && split.amount.num !== 0n,
  );
  let scale = 1n;
  for (const split of uncleared) scale = lcmBig(scale, split.amount.denom);
  scale = lcmBig(scale, target.denom);
  const toInt = (value: Money): bigint => value.num * (scale / value.denom);
  const targetInt = toInt(target);
  const candidates: Candidate[] = uncleared
    .map((split) => ({ split, intAmount: toInt(split.amount) }))
    .sort((left, right) => {
      const absDiff = absBig(right.intAmount) - absBig(left.intAmount);
      if (absDiff > 0n) return 1;
      if (absDiff < 0n) return -1;
      if (left.intAmount !== right.intAmount) {
        return left.intAmount > right.intAmount ? -1 : 1;
      }
      return left.split.splitGuid.localeCompare(right.split.splitGuid);
    });
  const size = candidates.length;
  const remPos: bigint[] = new Array<bigint>(size + 1).fill(0n);
  const remNeg: bigint[] = new Array<bigint>(size + 1).fill(0n);
  for (let index = size - 1; index >= 0; index -= 1) {
    const amount = candidates[index]?.intAmount ?? 0n;
    remPos[index] = (remPos[index + 1] ?? 0n) + (amount > 0n ? amount : 0n);
    remNeg[index] = (remNeg[index + 1] ?? 0n) + (amount < 0n ? amount : 0n);
  }
  if (targetInt < (remNeg[0] ?? 0n) || targetInt > (remPos[0] ?? 0n)) {
    throw new GncXmlError("The selected amount cannot be cleared.");
  }
  const maxNodes = Math.max(1, options.maxNodes ?? DEFAULT_MAX_NODES);
  let nodes = 0;
  let aborted = false;
  let ambiguous = false;
  let solution: Candidate[] | null = null;
  const path: Candidate[] = [];
  const search = (index: number, remaining: bigint): void => {
    if (aborted || ambiguous) return;
    nodes += 1;
    if (nodes > maxNodes) {
      aborted = true;
      return;
    }
    if (remaining === 0n) {
      if (solution !== null) {
        ambiguous = true;
        return;
      }
      solution = [...path];
      return;
    }
    if (index >= size) return;
    if (remaining < (remNeg[index] ?? 0n) || remaining > (remPos[index] ?? 0n)) {
      return;
    }
    const candidate = candidates[index];
    if (!candidate) return;
    path.push(candidate);
    search(index + 1, remaining - candidate.intAmount);
    path.pop();
    search(index + 1, remaining);
  };
  search(0, targetInt);
  if (aborted) {
    throw new GncXmlError("Auto-clear exceeds the allocated search limit.");
  }
  if (ambiguous) {
    throw new GncXmlError(
      "Cannot uniquely clear splits. Found multiple possibilities.",
    );
  }
  if (solution === null) {
    throw new GncXmlError("The selected amount cannot be cleared.");
  }
  const cleared = (solution as Candidate[]).map((candidate) => ({
    splitGuid: candidate.split.splitGuid,
    transactionGuid: candidate.split.transactionGuid,
    date: candidate.split.date,
    description: candidate.split.description ?? "",
    amount: candidate.split.amount,
  }));
  return { alreadyCleared, target, cleared };
}

/**
 * Document-level Auto-clear: gathers the account's actual splits, runs the
 * unique-subset solver, then marks the found splits cleared (`c`) through the
 * same `setSplitReconcileState` Reconcile uses. Nothing is deleted; running
 * it again with the same balance reports "already at Auto-Clear Balance."
 */
export function autoClearAccount(
  document: GncXmlDocument,
  accountGuid: string,
  endingBalance: Money,
  options: AutoClearSolveOptions = {},
): AutoClearAccountResult {
  const account = document.account(accountGuid);
  if (!account) throw new GncXmlError(`unknown account "${accountGuid}"`);
  const splits: AutoClearInputSplit[] = [];
  for (const transaction of document.transactions()) {
    const date = transaction.datePosted.slice(0, 10);
    for (const split of transaction.splits) {
      if (split.accountGuid !== accountGuid) continue;
      splits.push({
        splitGuid: split.guid,
        transactionGuid: transaction.guid,
        date,
        description: transaction.description,
        amount: split.quantity,
        reconcileState: split.reconcileState,
      });
    }
  }
  const result = solveAutoClear(splits, endingBalance, options);
  for (const cleared of result.cleared) {
    document.setSplitReconcileState(cleared.transactionGuid, cleared.splitGuid, "c");
  }
  const fraction =
    document
      .commodities()
      .find(
        (commodity) =>
          commodity.space === account.commodity?.space &&
          commodity.id === account.commodity?.id,
      )?.fraction ?? 100;
  return {
    accountId: accountGuid,
    endingBalance,
    alreadyCleared: formatMoney(result.alreadyCleared, BigInt(fraction)),
    cleared: result.cleared,
    count: result.cleared.length,
  };
}
