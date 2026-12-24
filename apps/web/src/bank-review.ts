// SPDX-License-Identifier: AGPL-3.0-only
import {
  addDays,
  equalsMoney,
  type GncXmlDocument,
  type Guid,
  type Money,
  parseMoney,
} from "@saldima/gnucash";
import {
  type ImportRow,
  isLikelyDuplicate,
  type PastPosting,
  type PayeeRule,
  planImport,
  suggestAccountForRow,
} from "@saldima/importers";
import { toImportRow } from "./bank-queue.ts";
import type { PendingBankRow, PendingBankStatus } from "./data-access/pending-bank.ts";
import { ToolError } from "./mcp-errors.ts";
import { receiptPath } from "./receipt-image.ts";

/** Pure logic for reviewing the bank queue; `Book` supplies the data and saves. */

const FRACTION = 100n;

/** `isLikelyDuplicate`'s own window, needed here to fetch only nearby transactions. */
const MATCH_WINDOW_DAYS = 3;

export interface PendingItem {
  readonly id: string;
  readonly link_id: string;
  readonly account_id: string;
  readonly date: string;
  readonly amount: string;
  readonly description: string;
  readonly memo: string;
  readonly suggestion: {
    readonly account_id: string;
    readonly source: "rule" | "history";
  } | null;
  readonly possible_match: {
    readonly transaction_id: string;
    readonly date: string;
    readonly description: string;
    readonly has_receipt: boolean;
  } | null;
}

export function pendingItem(
  document: GncXmlDocument,
  row: PendingBankRow,
  accountGuid: string,
  hints: {
    readonly rules: readonly PayeeRule[];
    readonly history: readonly PastPosting[];
    /** Accounts a row may post to. */
    readonly postable: ReadonlySet<string>;
  },
): PendingItem {
  const suggestion = suggestAccountForRow(toImportRow(row), hints.rules, hints.history);
  const suggested =
    suggestion.accountId !== null &&
    suggestion.source !== "none" &&
    suggestion.accountId !== accountGuid &&
    hints.postable.has(suggestion.accountId)
      ? { account_id: suggestion.accountId, source: suggestion.source }
      : null;
  return {
    id: row.id,
    link_id: row.linkId,
    account_id: accountGuid,
    date: row.date,
    amount: row.amount,
    description: row.payee,
    memo: row.memo,
    suggestion: suggested,
    possible_match: possibleMatch(document, row, accountGuid),
  };
}

function dayDistance(left: string, right: string): number {
  for (let days = 0; days <= MATCH_WINDOW_DAYS; days += 1) {
    if (addDays(left, days) === right || addDays(left, -days) === right) return days;
  }
  return MATCH_WINDOW_DAYS + 1;
}

/**
 * The nearest transaction already in the book that could be this same bank
 * transaction. One that carries another bank id is known to be a different
 * purchase, so it is never suggested.
 */
function possibleMatch(
  document: GncXmlDocument,
  row: PendingBankRow,
  accountGuid: string,
): PendingItem["possible_match"] {
  const amount = parseMoney(row.amount, FRACTION);
  let best: { distance: number; match: PendingItem["possible_match"] } | null = null;
  for (const transaction of document.transactionsMatching({
    accountGuid,
    from: addDays(row.date, -MATCH_WINDOW_DAYS),
    to: addDays(row.date, MATCH_WINDOW_DAYS),
  }).transactions) {
    if (transaction.voided || transaction.simplefinId) continue;
    const date = transaction.datePosted.slice(0, 10);
    const alike = isLikelyDuplicate(
      { date: row.date, amount },
      transaction.splits
        .filter((split) => split.accountGuid === accountGuid)
        .map((split) => ({ date, amount: split.value })),
      MATCH_WINDOW_DAYS,
    );
    if (!alike) continue;
    const distance = dayDistance(row.date, date);
    if (best && best.distance <= distance) continue;
    best = {
      distance,
      match: {
        transaction_id: transaction.guid,
        date,
        description: transaction.description,
        has_receipt: receiptPath(transaction.docLink) !== null,
      },
    };
  }
  return best?.match ?? null;
}

export function encodePendingCursor(row: PendingBankRow): string {
  return `${row.date}.${row.id}`;
}

export function decodePendingCursor(cursor: string): { date: string; id: string } {
  const match = /^(\d{4}-\d{2}-\d{2})\.([0-9a-f]{32})$/.exec(cursor);
  if (!match?.[1] || !match[2]) {
    throw new ToolError("invalid_argument", "That page is no longer available.");
  }
  return { date: match[1], id: match[2] };
}

export type ReviewAction = "import" | "match" | "skip" | "restore";

export interface ReviewItem {
  readonly id: string;
  readonly action: ReviewAction;
  readonly account_id?: string;
  readonly transaction_id?: string;
}

export interface ReviewStep {
  readonly item: ReviewItem;
  readonly row: PendingBankRow;
  /** The linked account in the book. */
  readonly accountGuid: string;
  readonly done: boolean;
}

const SETTLED: Readonly<Record<ReviewAction, PendingBankStatus>> = {
  import: "imported",
  match: "matched",
  skip: "skipped",
  restore: "pending",
};

const REPORTED: Readonly<Record<ReviewAction, string>> = {
  import: "imported",
  match: "matched",
  skip: "skipped",
  restore: "restored",
};

/** The status word the caller sees for a step that was carried out. */
export function reportedStatus(step: ReviewStep): string {
  return step.done ? "already_done" : REPORTED[step.item.action];
}

/**
 * Checks every item before anything is written, so one bad item leaves the
 * whole request undone. A repeat of something already done is reported as
 * such rather than refused: a phone that lost the reply will ask again.
 */
export function planReview(
  document: GncXmlDocument,
  items: readonly ReviewItem[],
  lookups: {
    readonly row: (id: string) => PendingBankRow | null;
    readonly accountForLink: (linkId: string) => string | null;
    readonly postable: ReadonlySet<string>;
  },
): ReviewStep[] {
  const seen = new Set<string>();
  const claimed = new Set<string>();
  return items.map((item) => {
    if (seen.has(item.id)) {
      throw new ToolError(
        "invalid_argument",
        "The same bank transaction is listed twice.",
      );
    }
    seen.add(item.id);
    const row = lookups.row(item.id);
    if (!row) {
      throw new ToolError("not_found", "That bank transaction is no longer here.");
    }
    const accountGuid = lookups.accountForLink(row.linkId);
    if (!accountGuid) {
      throw new ToolError(
        "conflict",
        "The account this bank is linked to no longer exists.",
      );
    }
    const step = { item, row, accountGuid };
    if (row.status === SETTLED[item.action]) {
      if (item.action === "match" && item.transaction_id !== row.transactionGuid) {
        throw new ToolError(
          "conflict",
          `"${row.payee}" is already matched to a different transaction.`,
        );
      }
      return { ...step, done: true };
    }
    if (item.action === "restore") {
      if (row.status === "skipped") return { ...step, done: false };
      throw new ToolError(
        "conflict",
        `"${row.payee}" is already in your book, so it can't be restored.`,
      );
    }
    if (row.status !== "pending") {
      throw new ToolError(
        "conflict",
        row.status === "skipped"
          ? `"${row.payee}" was skipped. Restore it first.`
          : `"${row.payee}" is already in your book.`,
      );
    }
    if (item.action === "import") checkImport(item, accountGuid, lookups.postable);
    if (item.action === "match") checkMatch(document, item, row, accountGuid, claimed);
    return { ...step, done: false };
  });
}

function checkImport(
  item: ReviewItem,
  accountGuid: string,
  postable: ReadonlySet<string>,
): void {
  if (item.account_id === undefined) {
    throw new ToolError("invalid_argument", "Choose an account for each import.");
  }
  if (item.account_id === accountGuid) {
    throw new ToolError(
      "invalid_argument",
      "Choose an account other than the bank account itself.",
    );
  }
  if (!postable.has(item.account_id)) {
    throw new ToolError(
      "not_found",
      "That account no longer exists or can't hold transactions.",
    );
  }
}

function checkMatch(
  document: GncXmlDocument,
  item: ReviewItem,
  row: PendingBankRow,
  accountGuid: string,
  claimed: Set<string>,
): void {
  if (item.transaction_id === undefined) {
    throw new ToolError("invalid_argument", "Choose a transaction for each match.");
  }
  const transaction = document.transaction(item.transaction_id);
  if (!transaction || transaction.voided) {
    throw new ToolError("not_found", "That transaction is no longer in your book.");
  }
  const amount: Money = parseMoney(row.amount, FRACTION);
  if (
    !transaction.splits.some(
      (split) => split.accountGuid === accountGuid && equalsMoney(split.value, amount),
    )
  ) {
    throw new ToolError(
      "conflict",
      `"${transaction.description}" is not for the same amount in this account.`,
    );
  }
  if (
    claimed.has(transaction.guid) ||
    (transaction.simplefinId && transaction.simplefinId !== row.simplefinId)
  ) {
    throw new ToolError(
      "conflict",
      `"${transaction.description}" is already tied to another bank transaction.`,
    );
  }
  claimed.add(transaction.guid);
}

/**
 * Carries out the planned imports and matches on `document` and returns each
 * step's transaction, by queue row id. Skips and restores touch only the queue.
 */
export function applyReview(
  document: GncXmlDocument,
  steps: readonly ReviewStep[],
  options: {
    readonly currency: string;
    readonly newGuid: () => Guid;
    readonly timestamp: (date: string) => string;
  },
): Map<string, string> {
  const transactions = new Map<string, string>();
  for (const { item, row, accountGuid, done } of steps) {
    if (done) {
      if (row.transactionGuid) transactions.set(row.id, row.transactionGuid);
    } else if (item.action === "match" && item.transaction_id) {
      document.setTransactionSimplefinId(item.transaction_id, row.simplefinId);
      transactions.set(row.id, item.transaction_id);
    } else if (item.action === "import" && item.account_id) {
      transactions.set(
        row.id,
        postBankRow(document, toImportRow(row), accountGuid, item.account_id, options),
      );
    }
  }
  return transactions;
}

function postBankRow(
  document: GncXmlDocument,
  row: ImportRow,
  accountGuid: string,
  otherAccountGuid: string,
  options: {
    readonly currency: string;
    readonly newGuid: () => Guid;
    readonly timestamp: (date: string) => string;
  },
): string {
  const [planned] = planImport([row], {
    targetAccountGuid: accountGuid,
    defaultAccountGuid: otherAccountGuid,
    categoryAccounts: {},
  });
  if (!planned) throw new Error("one row must plan one transaction");
  const guid = options.newGuid();
  document.postTransaction(
    {
      currency: { space: "CURRENCY", id: options.currency },
      datePosted: options.timestamp(planned.date),
      dateEntered: options.timestamp(planned.date),
      description: planned.description,
      splits: planned.splits.map((split) => ({
        accountGuid: split.accountGuid,
        value: split.value,
      })),
    },
    { transaction: guid, splits: planned.splits.map(() => options.newGuid()) },
  );
  document.setTransactionSimplefinId(guid, row.reference);
  const statement = document
    .statements(accountGuid)
    .find(
      (candidate) =>
        planned.date >= candidate.periodStart && planned.date <= candidate.periodEnd,
    );
  if (statement) document.setTransactionStatementGuid(guid, statement.guid);
  return guid;
}
