// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  accountPath,
  accountPathOrGuid,
  accountRowPaths,
  hasDuplicateAccountPath,
  toAccountView,
} from "./account-view.ts";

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

  it("includes a manually-created top-level account's own name in its children's paths -- not just a template-seeded one's", () => {
    // A top-level account can be parented two different ways in this app:
    // a book template parents it under the real ROOT account (like
    // `buildDocument`'s "Assets" above, found via a null **ancestor's**
    // parent only once the walk reaches the real ROOT); the "New account"
    // form's "No parent (top level)" choice stores `parentGuid: null`
    // directly, with nothing pointing at ROOT at all. `accountPath` must
    // recognize the real ROOT by its `type`, not by "has no parent" -- the
    // latter would also match this manually-created top-level account and
    // wrongly drop its own name from "Federal"'s path below.
    const document = buildDocument();
    const taxes = document.createAccount(
      { name: "Taxes", type: "EXPENSE", parentGuid: null, commodity: USD },
      newGuid(),
    );
    const federal = document.createAccount(
      { name: "Federal", type: "EXPENSE", parentGuid: taxes.guid, commodity: USD },
      newGuid(),
    );
    expect(accountPath(document, taxes)).toBe("Taxes");
    expect(accountPath(document, federal)).toBe("Taxes:Federal");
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
      notes: "",
      color: null,
      placeholder: false,
      hidden: false,
      currency: "USD",
      equityType: null,
      taxRelated: false,
      taxUsCode: null,
      taxUsPayerNameSource: null,
      taxUsCopyNumber: null,
      higherBalanceLimit: null,
      lowerBalanceLimit: null,
      balanceLimitIncludesSubaccounts: false,
      autoInterestTransfer: false,
    });
  });
});

describe("accountRowPaths", () => {
  it("disambiguates two accounts that share a leaf name under different parents -- the real collision a book-template-seeded 'Assets:Bank:Checking' and a second, manually-created top-level 'Checking' account produce in a flat picker", () => {
    // Plain AccountRow-shaped rows (book.ts's own shape), not a real
    // GncXmlDocument -- `accountRowPaths` is meant to work from exactly
    // what `visibleAccountRows` already returns.
    const rows = [
      { guid: "assets".padEnd(32, "0"), name: "Assets", parent_guid: null },
      {
        guid: "bank".padEnd(32, "0"),
        name: "Bank",
        parent_guid: "assets".padEnd(32, "0"),
      },
      {
        guid: "nested-checking".padEnd(32, "0"),
        name: "Checking",
        parent_guid: "bank".padEnd(32, "0"),
      },
      { guid: "top-checking".padEnd(32, "0"), name: "Checking", parent_guid: null },
    ];
    const paths = accountRowPaths(rows);
    expect(paths.get("nested-checking".padEnd(32, "0"))).toBe("Assets:Bank:Checking");
    expect(paths.get("top-checking".padEnd(32, "0"))).toBe("Checking");
    // The two "Checking" accounts' paths must differ -- that's the whole
    // point: a dropdown rendering these two guids must not show the same
    // label twice.
    expect(paths.get("nested-checking".padEnd(32, "0"))).not.toBe(
      paths.get("top-checking".padEnd(32, "0")),
    );
  });

  it("still resolves a full path when an ancestor is a placeholder excluded from the rendered option list", () => {
    // `importAccounts`/`bankLinkTargetAccounts` filter out placeholders
    // before building <option>s, but `accountRowPaths` must still be given
    // the *full* visible row list (placeholders included) to walk the
    // ancestor chain -- otherwise a placeholder parent like "Bank" would be
    // invisible to the lookup and the path would be truncated.
    const assets = "assets".padEnd(32, "0");
    const bank = "bank".padEnd(32, "0");
    const checking = "checking".padEnd(32, "0");
    const rows = [
      { guid: assets, name: "Assets", parent_guid: null },
      { guid: bank, name: "Bank", parent_guid: assets },
      { guid: checking, name: "Checking", parent_guid: bank },
    ];
    const paths = accountRowPaths(rows);
    expect(paths.get(checking)).toBe("Assets:Bank:Checking");
  });

  it("returns a top-level account's bare name", () => {
    const rows = [{ guid: "top".padEnd(32, "0"), name: "Savings", parent_guid: null }];
    expect(accountRowPaths(rows).get("top".padEnd(32, "0"))).toBe("Savings");
  });
});

describe("hasDuplicateAccountPath", () => {
  it("is true for a second account with the same name under the same real parent", () => {
    const document = buildDocument();
    const bank = document.accounts().find((account) => account.name === "Bank");
    if (!bank) throw new Error("missing fixture account");
    expect(hasDuplicateAccountPath(document, bank.guid, "Checking")).toBe(true);
    // Case/whitespace-insensitive, same convention as `ensureImportsAccount`.
    expect(hasDuplicateAccountPath(document, bank.guid, "  checking  ")).toBe(true);
  });

  it("is false for the same leaf name under a different parent -- two different 'Checking' accounts in different categories is legitimate accounting, not a duplicate", () => {
    const document = buildDocument();
    const assets = document.accounts().find((account) => account.name === "Assets");
    if (!assets) throw new Error("missing fixture account");
    // "Checking" already exists under Assets:Bank, not directly under Assets.
    expect(hasDuplicateAccountPath(document, assets.guid, "Checking")).toBe(false);
  });

  it("treats a null parent and the structural ROOT's own guid as the same top-level slot", () => {
    const document = buildDocument();
    const root = document.accounts().find((account) => account.type === "ROOT");
    if (!root) throw new Error("missing root account");
    // Simulates a template-seeded top-level account (parented directly
    // under the real ROOT, the way `seedAccounts` does it) colliding with a
    // manually-created top-level account (the "New account" form's "No
    // parent" choice stores `parentGuid: null`, never the ROOT's guid).
    document.createAccount(
      { name: "Taxes", type: "EXPENSE", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    expect(hasDuplicateAccountPath(document, null, "Taxes")).toBe(true);
    expect(hasDuplicateAccountPath(document, root.guid, "Taxes")).toBe(true);
  });

  it("excludes the account being edited, so renaming it to its own current name/parent is not flagged as a duplicate of itself", () => {
    const document = buildDocument();
    const checking = document.accounts().find((account) => account.name === "Checking");
    const bank = document.accounts().find((account) => account.name === "Bank");
    if (!checking || !bank) throw new Error("missing fixture account");
    expect(hasDuplicateAccountPath(document, bank.guid, "Checking")).toBe(true);
    expect(
      hasDuplicateAccountPath(document, bank.guid, "Checking", checking.guid),
    ).toBe(false);
  });
});
