// SPDX-License-Identifier: AGPL-3.0-only

import { isZeroMoney } from "@saldima/gnucash";

import { parseImportAmount } from "./amount.ts";
import { parseImportDate } from "./date.ts";
import { ImportFormatError, type ImportResult, type ImportRow } from "./types.ts";

interface Mt940Field {
  readonly tag: string;
  value: string;
}

function fields(text: string): Mt940Field[] {
  const result: Mt940Field[] = [];
  for (const raw of text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n")) {
    const match = /^:([0-9]{2}[A-Z]?):(.*)$/.exec(raw);
    if (match?.[1] !== undefined) {
      result.push({ tag: match[1], value: match[2] ?? "" });
      continue;
    }
    if (raw.trim() === "" || raw.trim() === "-") continue;
    const last = result[result.length - 1];
    if (last) last.value += `\n${raw}`;
  }
  return result;
}

export function isMt940(text: string): boolean {
  const head = text.slice(0, 16_384);
  return (
    /(^|\n):20:/.test(head) &&
    (/(^|\n):(?:25|60F|61|62F):/.test(head) || /(^|\n):61:/.test(head))
  );
}

function mt940Date(value: string): string | null {
  if (!/^\d{6}$/.test(value)) return null;
  const year = Number(value.slice(0, 2));
  const fullYear = year >= 70 ? 1900 + year : 2000 + year;
  return parseImportDate(`${fullYear}${value.slice(2)}`);
}

/**
 * Reads MT940 bank statement files (tag `:61:` statement lines with the
 * following `:86:` information field as payee/memo). Both C/D and RC/RD
 * reversal markers are supported; RC reverses a credit (money out) and RD
 * reverses a debit (money in), matching the SWIFT MT940 meaning.
 */
export function parseMt940(text: string): ImportResult {
  if (!isMt940(text) && !/(^|\n):61:/.test(text)) {
    throw new ImportFormatError("No MT940 transactions found.");
  }
  const entries = fields(text);
  const rows: ImportRow[] = [];
  const warnings: string[] = [];
  let statementLine = 0;

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry?.tag !== "61") continue;
    statementLine += 1;
    const details: string[] = [];
    for (let lookahead = index + 1; lookahead < entries.length; lookahead += 1) {
      const next = entries[lookahead];
      if (!next) break;
      if (next.tag === "61" || next.tag.startsWith("6")) break;
      if (next.tag === "86") details.push(next.value);
    }
    const value = entry.value.trim();
    const match =
      /^(\d{6})(\d{4})?(RC|RD|C|D)([A-Z])?([+-]?)(\d[\d.,]*)([A-Za-z0-9]{1,4})(.*)$/.exec(
        value,
      );
    if (!match) {
      warnings.push(`statement line ${statementLine}: skipped (unreadable line)`);
      continue;
    }
    const date = mt940Date(match[1] ?? "");
    const mark = match[3] ?? "";
    const explicitSign = match[5] ?? "";
    const amount = parseImportAmount(match[6] ?? "");
    if (!date) {
      warnings.push(`statement line ${statementLine}: skipped (invalid date)`);
      continue;
    }
    if (!amount) {
      warnings.push(`statement line ${statementLine}: skipped (invalid amount)`);
      continue;
    }
    const magnitude =
      amount.num < 0n ? { num: -amount.num, denom: amount.denom } : amount;
    const negative =
      explicitSign === "-"
        ? true
        : explicitSign === "+"
          ? false
          : mark === "D" || mark === "RC";
    const signed = negative
      ? { num: -magnitude.num, denom: magnitude.denom }
      : magnitude;
    if (isZeroMoney(signed)) {
      warnings.push(`statement line ${statementLine}: skipped (zero amount)`);
      continue;
    }
    const rest = (match[8] ?? "").trim();
    const reference = rest.split("//")[0]?.trim() ?? "";
    const detailText = details
      .flatMap((detail) =>
        detail.split(/\r?\n|(?=\?[0-9]{2})/).map((part) =>
          part
            .replace(/^\?[0-9]{2}/, "")
            .replace(/\s+/g, " ")
            .trim(),
        ),
      )
      .filter(Boolean)
      .join(" ")
      .slice(0, 500);
    rows.push({
      date,
      amount: signed,
      payee: detailText || rest || "MT940 transaction",
      memo: "",
      reference: reference.slice(0, 200),
      category: "",
      splits: [],
    });
  }

  if (rows.length === 0) {
    throw new ImportFormatError("No usable MT940 transactions found.");
  }
  return { source: "mt940", rows, warnings };
}
