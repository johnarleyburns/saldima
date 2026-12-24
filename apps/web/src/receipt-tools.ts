// SPDX-License-Identifier: AGPL-3.0-only
import {
  addDays,
  equalsMoney,
  formatMoney,
  type GncXmlDocument,
  type Guid,
  isZeroMoney,
  type Money,
  negateMoney,
  parseMoney,
} from "@saldima/gnucash";
import { base64ToBytes } from "./auth.ts";
import { ToolError } from "./mcp-errors.ts";
import { receiptPath, sniffReceiptImage } from "./receipt-image.ts";

/** Receipt rules shared by the web form and the app's tools. `Book` saves. */

const FRACTION = 100n;
const MATCH_WINDOW_DAYS = 3;
export const RECEIPT_MAX_BYTES = 4 * 1024 * 1024;

export interface ReceiptImage {
  readonly bytes: Uint8Array;
  readonly extension: string;
}

/** Decodes a sent image, trusting its bytes and not its label. */
export function decodeReceiptImage(image: {
  readonly mime_type: string;
  readonly data_base64: string;
}): ReceiptImage {
  // Four characters carry three bytes, so the size is known before decoding.
  if (image.data_base64.length > Math.ceil(RECEIPT_MAX_BYTES / 3) * 4) {
    throw new ToolError("too_large", "That photo is over 4 MB. Try a smaller one.");
  }
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(image.data_base64);
  } catch {
    throw new ToolError("invalid_argument", "That photo could not be read.");
  }
  if (bytes.byteLength > RECEIPT_MAX_BYTES) {
    throw new ToolError("too_large", "That photo is over 4 MB. Try a smaller one.");
  }
  const type = sniffReceiptImage(bytes);
  if (type !== image.mime_type) {
    throw new ToolError(
      "invalid_argument",
      "That file is not the photo it claims to be.",
    );
  }
  return { bytes, extension: type === "image/png" ? "png" : "jpg" };
}

export interface ReceiptExpense {
  readonly date: string;
  readonly description: string;
  readonly amount: Money;
  readonly expenseAccount: string;
  readonly paymentAccount: string;
}

/** Checks a receipt sent by the app against the book. */
export function planReceiptExpense(
  document: GncXmlDocument,
  args: {
    readonly date: string;
    readonly description: string;
    readonly amount: string;
    readonly expense_account_id: string;
    readonly payment_account_id: string;
  },
): ReceiptExpense {
  // The schema checks the shape; this checks that the day exists.
  if (addDays(addDays(args.date, 1), -1) !== args.date) {
    throw new ToolError("invalid_argument", "That date does not exist.");
  }
  const description = args.description.trim();
  if (!description) {
    throw new ToolError("invalid_argument", "Add a shop name or description.");
  }
  const amount = parseMoney(args.amount, FRACTION);
  if (isZeroMoney(amount)) {
    throw new ToolError("invalid_argument", "The amount must be more than zero.");
  }
  if (args.expense_account_id === args.payment_account_id) {
    throw new ToolError("invalid_argument", "Choose two different accounts.");
  }
  for (const guid of [args.expense_account_id, args.payment_account_id]) {
    const account = document.account(guid);
    if (!account || account.type === "ROOT") {
      throw new ToolError("not_found", "That account is no longer in your book.");
    }
    if (account.placeholder) {
      throw new ToolError(
        "invalid_argument",
        `"${account.name}" only groups other accounts. Choose one inside it.`,
      );
    }
  }
  return {
    date: args.date,
    description,
    amount,
    expenseAccount: args.expense_account_id,
    paymentAccount: args.payment_account_id,
  };
}

/** Transactions that may already record this purchase, nearest day first. */
export function receiptMatches(document: GncXmlDocument, expense: ReceiptExpense) {
  const paid = negateMoney(expense.amount);
  const distance = (date: string): number => {
    for (let days = 0; days < MATCH_WINDOW_DAYS; days += 1) {
      if (addDays(expense.date, days) === date) return days;
      if (addDays(expense.date, -days) === date) return days;
    }
    return MATCH_WINDOW_DAYS;
  };
  return document
    .transactionsMatching({
      accountGuid: expense.paymentAccount,
      from: addDays(expense.date, -MATCH_WINDOW_DAYS),
      to: addDays(expense.date, MATCH_WINDOW_DAYS),
    })
    .transactions.filter(
      (transaction) =>
        !transaction.voided &&
        transaction.splits.some(
          (split) =>
            split.accountGuid === expense.paymentAccount &&
            equalsMoney(split.value, paid),
        ),
    )
    .map((transaction) => ({
      transaction_id: transaction.guid,
      date: transaction.datePosted.slice(0, 10),
      description: transaction.description,
      amount: formatMoney(paid, FRACTION),
      has_receipt: receiptPath(transaction.docLink) !== null,
    }))
    .sort((left, right) => distance(left.date) - distance(right.date));
}

/** Posts the expense and ties the stored image to it. */
export function postReceiptExpense(
  document: GncXmlDocument,
  expense: ReceiptExpense,
  options: {
    readonly currency: string;
    readonly imagePath: string;
    readonly newGuid: () => Guid;
    readonly timestamp: (date: string) => string;
  },
): string {
  const guid = options.newGuid();
  document.postTransaction(
    {
      currency: { space: "CURRENCY", id: options.currency },
      datePosted: options.timestamp(expense.date),
      dateEntered: options.timestamp(expense.date),
      description: expense.description,
      splits: [
        { accountGuid: expense.expenseAccount, value: expense.amount },
        { accountGuid: expense.paymentAccount, value: negateMoney(expense.amount) },
      ],
    },
    { transaction: guid, splits: [options.newGuid(), options.newGuid()] },
  );
  document.setTransactionDocLink(guid, options.imagePath);
  return guid;
}
