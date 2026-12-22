// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { serializeAccountTreeCsv } from "./account-export.ts";
import { newGuid } from "./new-guid.ts";
import { GncXmlDocument } from "./xml-document.ts";
import { writeGnuCashXml } from "./xml-writer.ts";

const USD = { space: "CURRENCY", id: "USD" };

function fixtureDocument(): GncXmlDocument {
  const document = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "a".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = document.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("missing root account");
  return document;
}

describe("serializeAccountTreeCsv", () => {
  it("writes the real GnuCash Export Account Tree CSV columns and rows", () => {
    const document = fixtureDocument();
    const root = document.accounts().find((account) => account.type === "ROOT");
    if (!root) throw new Error("missing root account");
    const assets = document.createAccount(
      {
        name: "Assets",
        type: "ASSET",
        parentGuid: root.guid,
        commodity: USD,
        placeholder: true,
      },
      newGuid(),
    );
    document.createAccount(
      {
        name: "Checking",
        type: "BANK",
        parentGuid: assets.guid,
        commodity: USD,
        code: "1000",
        description: 'Main "operating", account',
        notes: "Line one\nLine two",
        color: "#2563eb",
        hidden: true,
        taxRelated: true,
        taxUsCode: "N293",
      },
      newGuid(),
    );

    const csv = serializeAccountTreeCsv(document.accounts());
    expect(csv).toBe(
      [
        "Type,Full Account Name,Account Name,Account Code,Description,Account Color,Notes,Symbol,Namespace,Hidden,Tax Info,Placeholder",
        [
          "ASSET",
          "Assets",
          "Assets",
          "",
          "",
          "",
          "",
          "USD",
          "CURRENCY",
          "F",
          "F",
          "T",
        ].join(","),
        [
          "BANK",
          "Assets:Checking",
          "Checking",
          "1000",
          '"Main ""operating"", account"',
          "#2563eb",
          '"Line one\nLine two"',
          "USD",
          "CURRENCY",
          "T",
          "T",
          "F",
        ].join(","),
      ].join("\n") + "\n",
    );
  });

  it("omits the structural ROOT account and quotes commas/quotes/newlines", () => {
    const document = fixtureDocument();
    const root = document.accounts().find((account) => account.type === "ROOT");
    if (!root) throw new Error("missing root account");
    document.createAccount(
      {
        name: "A, B",
        type: "ASSET",
        parentGuid: root.guid,
        commodity: { space: "NASDAQ", id: "ACME" },
      },
      newGuid(),
    );
    const csv = serializeAccountTreeCsv(document.accounts());
    expect(csv).not.toContain("ROOT");
    expect(csv.trimEnd().split("\n")[1]).toBe(
      [
        "ASSET",
        '"A, B"',
        '"A, B"',
        "",
        "",
        "",
        "",
        "ACME",
        "NASDAQ",
        "F",
        "F",
        "F",
      ].join(","),
    );
  });
});
