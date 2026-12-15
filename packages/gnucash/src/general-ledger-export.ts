// SPDX-License-Identifier: AGPL-3.0-only

/**
 * General-ledger CSV/XLSX export for audit purposes.
 *
 * This module is deliberately decoupled from `apps/web/src/reports.ts`'s own
 * `TransactionReport`/`TransactionReportRow` types -- `packages/gnucash` is
 * pure (see `CLAUDE.md`: "no Cloudflare, Hono, Stripe, network or fetch")
 * and never imports from `apps/web`, so the shapes below are declared here
 * and matched *structurally* by whatever `apps/web/src/book.ts` passes in
 * (the real `TransactionReport` returned by `transactionReport()` run with
 * no account filter -- the "general ledger" mode documented there). A plain
 * object satisfying these fields works equally well, e.g. from a hand-built
 * test fixture.
 */

import xlsxWrite, { type IJsonSheet } from "json-as-xlsx";

import { formatMoney, type Money } from "./money.ts";

/** Minimal account shape needed to resolve `"Assets:Bank:Checking"`-style full paths. */
export interface GeneralLedgerAccount {
  readonly guid: string;
  readonly name: string;
  /** `null`/absent for a root account. */
  readonly parent_guid?: string | null;
}

export interface GeneralLedgerRow {
  readonly date: string;
  readonly description: string;
  /** Omitted/empty when the underlying split carries no memo. */
  readonly memo?: string | undefined;
  readonly accountGuid: string;
  readonly debit: Money;
  readonly credit: Money;
  /**
   * Only ever set for a single-account "register" report; a whole-book
   * general-ledger report (every account's activity, no account filter) has
   * no single running balance to show, so this stays undefined and the
   * column is left blank -- matching `transactionReport()`'s own documented
   * general-ledger-vs-register distinction in `apps/web/src/reports.ts`.
   */
  readonly runningBalance?: Money | undefined;
}

export interface GeneralLedgerReport {
  readonly rows: readonly GeneralLedgerRow[];
}

const CSV_HEADER = [
  "Date",
  "Account",
  "Description",
  "Memo",
  "Debit",
  "Credit",
  "Running Balance",
];

/**
 * `"Assets:Bank:Checking"`-style full paths for every account, keyed by
 * guid. A local copy of the same walk-to-root algorithm
 * `apps/web/src/account-view.ts`'s `accountRowPaths` already does -- kept
 * here rather than imported, since `packages/gnucash` never depends on
 * `apps/web` (the dependency only ever runs the other way).
 */
function buildAccountPaths(
  accounts: readonly GeneralLedgerAccount[],
): Map<string, string> {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const paths = new Map<string, string>();
  for (const account of accounts) {
    const names: string[] = [account.name];
    let parentGuid = account.parent_guid;
    const seen = new Set<string>([account.guid]);
    while (parentGuid) {
      const parent = byGuid.get(parentGuid);
      if (!parent || seen.has(parent.guid)) break;
      seen.add(parent.guid);
      names.unshift(parent.name);
      parentGuid = parent.parent_guid;
    }
    paths.set(account.guid, names.join(":"));
  }
  return paths;
}

function accountLabel(paths: ReadonlyMap<string, string>, accountGuid: string): string {
  return paths.get(accountGuid) ?? "(unknown account)";
}

function formatAmount(value: Money): string {
  return value.num === 0n ? "" : formatMoney(value, 100n);
}

function escapeCsvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * A plain, complete transaction listing an auditor/tax professional can open
 * directly: one row per split, oldest first (the same order
 * `transactionReport()` already returns), full account path instead of the
 * bare account name the HTML view shows.
 */
export function serializeGeneralLedgerCsv(
  report: GeneralLedgerReport,
  accounts: readonly GeneralLedgerAccount[],
): string {
  const paths = buildAccountPaths(accounts);
  const lines = [CSV_HEADER.join(",")];
  for (const row of report.rows) {
    lines.push(
      [
        row.date.slice(0, 10),
        accountLabel(paths, row.accountGuid),
        row.description,
        row.memo ?? "",
        formatAmount(row.debit),
        formatAmount(row.credit),
        row.runningBalance ? formatAmount(row.runningBalance) : "",
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Same rows as {@linkcode serializeGeneralLedgerCsv}, as a real `.xlsx`
 * workbook (one sheet, "General Ledger") via `json-as-xlsx` -- chosen over
 * `write-excel-file` and `exceljs` for its small, Worker-friendly dependency
 * footprint (see this package's own `package.json` and the PR description
 * for the comparison); verified against a real workerd runtime in
 * `packages/testkit/src/runtime/xlsx-export.runtime.test.ts` before this
 * function was written.
 */
export function serializeGeneralLedgerXlsx(
  report: GeneralLedgerReport,
  accounts: readonly GeneralLedgerAccount[],
): Uint8Array {
  const paths = buildAccountPaths(accounts);
  const columns = [
    { label: "Date", value: "date" },
    { label: "Account", value: "account" },
    { label: "Description", value: "description" },
    { label: "Memo", value: "memo" },
    { label: "Debit", value: "debit" },
    { label: "Credit", value: "credit" },
    { label: "Running Balance", value: "runningBalance" },
  ];
  const content = report.rows.map((row) => ({
    date: row.date.slice(0, 10),
    account: accountLabel(paths, row.accountGuid),
    description: row.description,
    memo: row.memo ?? "",
    debit: formatAmount(row.debit),
    credit: formatAmount(row.credit),
    runningBalance: row.runningBalance ? formatAmount(row.runningBalance) : "",
  }));
  return writeXlsxWorkbook([{ sheet: "General Ledger", columns, content }]);
}

/**
 * Thin wrapper around `json-as-xlsx`'s `write()` mode, kept in one place so
 * every caller in this module passes the same Worker-safe settings:
 * `writeMode: "write"` with `writeOptions.type: "array"` returns a plain
 * in-memory `ArrayBuffer` instead of the library's default
 * (`xlsx.writeFile`, which reaches for Node's real filesystem -- never
 * available, and never wanted, in a Cloudflare Worker), and avoids any
 * dependence on Node's `Buffer` (the other `write()` output type) even
 * though `nodejs_compat` happens to polyfill it here.
 */
function writeXlsxWorkbook(sheets: readonly IJsonSheet[]): Uint8Array {
  const workbook = xlsxWrite(sheets as IJsonSheet[], {
    writeMode: "write",
    writeOptions: { type: "array" },
    // Write a real blank cell for an empty debit/credit/memo/running-balance
    // value instead of a literal empty-string cell, and -- for a book with
    // zero transactions -- an actually-empty sheet rather than the
    // library's own default of one all-blank placeholder row.
    writeEmptyValuesAsBlankCells: true,
  });
  if (!workbook) throw new Error("json-as-xlsx returned no workbook");
  return new Uint8Array(workbook);
}
