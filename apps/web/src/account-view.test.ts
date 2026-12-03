// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { accountPath, accountPathOrGuid, toAccountView } from "./account-view.ts";

const USD = { space: "CURRENCY", id: "USD" };

function buildDocument(): GncXmlDocument {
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
  if (!root) throw new Error("bootstrap document has no root account");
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
  const bank = document.createAccount(
    {
      name: "Bank",
      type: "ASSET",
      parentGuid: assets.guid,
      commodity: USD,
      placeholder: true,
    },
    newGuid(),
  );
  document.createAccount(
    {
      name: "Checking",
      type: "BANK",
      parentGuid: bank.guid,
      commodity: USD,
      code: "101",
      description: "Primary checking account",
    },
    newGuid(),
  );
  return document;
}

describe("accountPath", () => {
  it("joins ancestor names with ':', excluding the structural ROOT", () => {
    const document = buildDocument();
    const checking = document.accounts().find((account) => account.name === "Checking");
    if (!checking) throw new Error("missing fixture account");
    expect(accountPath(document, checking)).toBe("Assets:Bank:Checking");
  });

  it("returns a top-level account's bare name", () => {
    const document = buildDocument();
    const assets = document.accounts().find((account) => account.name === "Assets");
    if (!assets) throw new Error("missing fixture account");
    expect(accountPath(document, assets)).toBe("Assets");
  });
});

describe("accountPathOrGuid", () => {
  it("falls back to the bare guid for an unknown account", () => {
    const document = buildDocument();
    expect(accountPathOrGuid(document, "f".repeat(32))).toBe("f".repeat(32));
  });
});

describe("toAccountView", () => {
  it("shapes an XmlAccount with its full path, code, description and currency", () => {
    const document = buildDocument();
    const checking = document.accounts().find((account) => account.name === "Checking");
    if (!checking) throw new Error("missing fixture account");
    expect(toAccountView(document, checking)).toEqual({
      guid: checking.guid,
      name: "Checking",
      path: "Assets:Bank:Checking",
      type: "BANK",
      code: "101",
      description: "Primary checking account",
      placeholder: false,
      hidden: false,
      currency: "USD",
    });
  });
});
