// SPDX-License-Identifier: AGPL-3.0-only
import { formatMoney, parseMoney } from "@saldima/gnucash";
import type { ImportRow } from "@saldima/importers";
import type { FetchedBankRow, PendingBankRow } from "./data-access/pending-bank.ts";

/**
 * Fetched rows as the queue stores them. The queue keys on the bank's own id,
 * so a bank that sends none would have all its rows collapse into one: those
 * get an id made of their contents, numbered when one fetch has several alike
 * (two identical coffees on one day are two purchases).
 */
export function toFetchedBankRows(rows: readonly ImportRow[]): FetchedBankRow[] {
  const alike = new Map<string, number>();
  return rows.map((row) => {
    const amount = formatMoney(row.amount, 100n);
    let simplefinId = row.reference;
    if (!simplefinId) {
      const contents = `noid:${row.date}:${amount}:${row.payee}`;
      const count = (alike.get(contents) ?? 0) + 1;
      alike.set(contents, count);
      simplefinId = `${contents}#${count}`;
    }
    return { simplefinId, date: row.date, amount, payee: row.payee, memo: row.memo };
  });
}

export function toImportRow(row: PendingBankRow): ImportRow {
  return {
    date: row.date,
    amount: parseMoney(row.amount, 100n),
    payee: row.payee,
    memo: row.memo,
    reference: row.simplefinId,
    category: "",
    splits: [],
  };
}
