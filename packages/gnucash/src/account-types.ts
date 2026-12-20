// SPDX-License-Identifier: AGPL-3.0-only

/**
 * GnuCash's full account-type vocabulary (`Account.h` `GNCAccountType`).
 *
 * `ACCOUNT_TYPES` is the ordered, creatable list used by every account
 * picker/form/import heuristic. It deliberately excludes GnuCash's
 * structural `ROOT` (and internal `NONE`/`INVALID`) types; `ROOT` can still
 * appear on an imported book and is preserved/read like any other string.
 * The four legacy alias types (`CHECKING`, `SAVINGS`, `MONEYMRKT`,
 * `CREDITLINE`) are included so an imported book carrying them can be edited
 * and saved without losing its original type, matching GnuCash's own
 * wire vocabulary.
 */
export type AccountType =
  | "ASSET"
  | "BANK"
  | "CASH"
  | "CHECKING"
  | "SAVINGS"
  | "MONEYMRKT"
  | "CREDIT"
  | "CREDITLINE"
  | "LIABILITY"
  | "RECEIVABLE"
  | "PAYABLE"
  | "STOCK"
  | "MUTUAL"
  | "CURRENCY"
  | "EQUITY"
  | "INCOME"
  | "EXPENSE"
  | "TRADING";

export const ACCOUNT_TYPES: readonly AccountType[] = [
  "ASSET",
  "BANK",
  "CASH",
  "CHECKING",
  "SAVINGS",
  "MONEYMRKT",
  "CREDIT",
  "CREDITLINE",
  "LIABILITY",
  "RECEIVABLE",
  "PAYABLE",
  "STOCK",
  "MUTUAL",
  "CURRENCY",
  "EQUITY",
  "INCOME",
  "EXPENSE",
  "TRADING",
];

/**
 * Desktop GnuCash's own display strings for account type codes
 * (`xaccAccountGetTypeStr`'s `account_type_name` table in
 * `libgnucash/engine/Account.cpp`). Display only: the stored/serialized type
 * code (`CREDIT`, `RECEIVABLE`, ...) never changes.
 */
const ACCOUNT_TYPE_LABELS: Readonly<Record<string, string>> = {
  BANK: "Bank",
  CASH: "Cash",
  ASSET: "Asset",
  CHECKING: "Checking",
  SAVINGS: "Savings",
  MONEYMRKT: "Money Market",
  CREDIT: "Credit Card",
  CREDITLINE: "Credit Line",
  LIABILITY: "Liability",
  STOCK: "Stock",
  MUTUAL: "Mutual Fund",
  CURRENCY: "Currency",
  INCOME: "Income",
  EXPENSE: "Expense",
  EQUITY: "Equity",
  RECEIVABLE: "A/Receivable",
  PAYABLE: "A/Payable",
  TRADING: "Trading",
  ROOT: "Root",
};

/** Friendly label for an account type code, for display only. */
export function accountTypeLabel(type: string): string {
  return ACCOUNT_TYPE_LABELS[type] ?? type;
}

const ASSET_ACCOUNT_TYPES: ReadonlySet<string> = new Set([
  "ASSET",
  "BANK",
  "CASH",
  "CHECKING",
  "SAVINGS",
  "MONEYMRKT",
  "RECEIVABLE",
  "STOCK",
  "MUTUAL",
  "CURRENCY",
]);

const LIABILITY_ACCOUNT_TYPES: ReadonlySet<string> = new Set([
  "LIABILITY",
  "CREDIT",
  "CREDITLINE",
  "PAYABLE",
]);

const CASH_ACCOUNT_TYPES: ReadonlySet<string> = new Set([
  "BANK",
  "CASH",
  "CHECKING",
  "SAVINGS",
  "MONEYMRKT",
]);

/** GnuCash's asset-like account types (the balance-sheet Assets group). */
export function isAssetAccountType(type: string): boolean {
  return ASSET_ACCOUNT_TYPES.has(type);
}

/** GnuCash's liability-like account types (the balance-sheet Liabilities group). */
export function isLiabilityAccountType(type: string): boolean {
  return LIABILITY_ACCOUNT_TYPES.has(type);
}

/** Cash/bank-like account types used by the Cash Flow report. */
export function isCashAccountType(type: string): boolean {
  return CASH_ACCOUNT_TYPES.has(type);
}
