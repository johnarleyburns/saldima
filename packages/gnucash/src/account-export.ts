// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Desktop GnuCash's File > Export > Export Account Tree to CSV: the same
 * header and column order GnuCash's `csv-tree-export.cpp` writes (read for
 * behaviour only; no GnuCash code was copied), with the structural ROOT
 * account omitted and accounts sorted by full account path for deterministic
 * output.
 */

import type { XmlAccount } from "./xml-document.ts";

const HEADER = [
  "Type",
  "Full Account Name",
  "Account Name",
  "Account Code",
  "Description",
  "Account Color",
  "Notes",
  "Symbol",
  "Namespace",
  "Hidden",
  "Tax Info",
  "Placeholder",
] as const;

function escapeCsvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function fullAccountName(
  byGuid: ReadonlyMap<string, XmlAccount>,
  account: XmlAccount,
): string {
  const names: string[] = [account.name];
  const seen = new Set<string>([account.guid]);
  let parentGuid = account.parentGuid;
  while (parentGuid) {
    const parent = byGuid.get(parentGuid);
    if (!parent || seen.has(parent.guid)) break;
    seen.add(parent.guid);
    if (parent.type !== "ROOT") names.unshift(parent.name);
    parentGuid = parent.parentGuid;
  }
  return names.join(":");
}

/** Renders every non-ROOT account as a GnuCash-compatible account-tree CSV. */
export function serializeAccountTreeCsv(accounts: readonly XmlAccount[]): string {
  const byGuid = new Map(accounts.map((account) => [account.guid, account]));
  const rows = accounts
    .filter((account) => account.type !== "ROOT")
    .map((account) => ({
      account,
      fullName: fullAccountName(byGuid, account),
    }))
    .sort((left, right) => {
      const byName = left.fullName.localeCompare(right.fullName);
      return byName !== 0
        ? byName
        : left.account.guid.localeCompare(right.account.guid);
    });
  const lines = [HEADER.join(",")];
  for (const { account, fullName } of rows) {
    const fields = [
      account.type,
      fullName,
      account.name,
      account.code,
      account.description,
      account.color ?? "",
      account.notes,
      account.commodity?.id ?? "",
      account.commodity?.space ?? "",
      account.hidden ? "T" : "F",
      account.taxRelated ? "T" : "F",
      account.placeholder ? "T" : "F",
    ];
    lines.push(fields.map(escapeCsvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}
