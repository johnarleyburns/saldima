// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
  cascadeAccountProperties,
  checkAndRepairDocument,
  renumberSubaccounts,
} from "./book-maintenance.ts";
import { guidFrom } from "./guid.ts";
import { addMoney, equalsMoney, money } from "./money.ts";
import { GncXmlDocument } from "./xml-document.ts";
import { writeGnuCashXml } from "./xml-writer.ts";

const USD = { space: "CURRENCY", id: "USD" };

function blankBook() {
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
  if (!root) throw new Error("missing root");
  return { document, root };
}

describe("GnuCash account maintenance tools", () => {
  it("renumbers immediate sub-accounts with prefix, interval and digit width", () => {
    const { document, root } = blankBook();
    const parent = document.createAccount(
      {
        name: "Colors",
        type: "ASSET",
        parentGuid: root.guid,
        commodity: USD,
        code: "10",
      },
      guidFrom("1".repeat(32)),
    );
    const red = document.createAccount(
      {
        name: "Red",
        type: "ASSET",
        parentGuid: parent.guid,
        commodity: USD,
        code: "10-1",
      },
      guidFrom("2".repeat(32)),
    );
    const orange = document.createAccount(
      {
        name: "Orange",
        type: "ASSET",
        parentGuid: parent.guid,
        commodity: USD,
        code: "10-2",
      },
      guidFrom("3".repeat(32)),
    );
    const blue = document.createAccount(
      {
        name: "Blue",
        type: "ASSET",
        parentGuid: parent.guid,
        commodity: USD,
        code: "10-4",
      },
      guidFrom("4".repeat(32)),
    );
    const grandchild = document.createAccount(
      {
        name: "Crimson",
        type: "ASSET",
        parentGuid: red.guid,
        commodity: USD,
        code: "KEEP",
      },
      guidFrom("5".repeat(32)),
    );
    const result = renumberSubaccounts(document, {
      accountGuid: parent.guid,
      prefix: "10",
      interval: 5,
      digits: 2,
    });
    expect(result.changes).toEqual([
      { account_id: red.guid, name: "Red", old_code: "10-1", new_code: "10-05" },
      { account_id: orange.guid, name: "Orange", old_code: "10-2", new_code: "10-10" },
      { account_id: blue.guid, name: "Blue", old_code: "10-4", new_code: "10-15" },
    ]);
    expect(document.account(orange.guid)?.code).toBe("10-10");
    // Immediate sub-accounts only, matching GnuCash's dialog wording.
    expect(document.account(grandchild.guid)?.code).toBe("KEEP");
    expect(() => renumberSubaccounts(document, { accountGuid: orange.guid })).toThrow(
      /no sub-accounts/,
    );
  });

  it("cascades color, placeholder and hidden to descendants, preserving existing colors unless asked", () => {
    const { document, root } = blankBook();
    const source = document.createAccount(
      {
        name: "Assets",
        type: "ASSET",
        parentGuid: root.guid,
        commodity: USD,
        color: "#112233",
        hidden: true,
        placeholder: true,
      },
      guidFrom("a".repeat(32)),
    );
    const child = document.createAccount(
      {
        name: "Bank",
        type: "BANK",
        parentGuid: source.guid,
        commodity: USD,
        color: "#abcdef",
      },
      guidFrom("b".repeat(32)),
    );
    const grandchild = document.createAccount(
      { name: "Checking", type: "BANK", parentGuid: child.guid, commodity: USD },
      guidFrom("c".repeat(32)),
    );
    const first = cascadeAccountProperties(document, {
      accountGuid: source.guid,
    });
    expect(first.updated_accounts).toEqual([
      { account_id: child.guid, name: "Bank" },
      { account_id: grandchild.guid, name: "Checking" },
    ]);
    expect(document.account(child.guid)).toMatchObject({
      color: "#abcdef",
      hidden: true,
      placeholder: true,
    });
    expect(document.account(grandchild.guid)).toMatchObject({
      color: "#112233",
      hidden: true,
      placeholder: true,
    });
    const replaced = cascadeAccountProperties(document, {
      accountGuid: source.guid,
      properties: ["color"],
      replaceExistingColor: true,
    });
    expect(replaced.updated_accounts.map((item) => item.account_id)).toEqual([
      child.guid,
    ]);
    expect(document.account(child.guid)?.color).toBe("#112233");
    expect(() =>
      cascadeAccountProperties(document, {
        accountGuid: source.guid,
        properties: ["notes" as "hidden"],
      }),
    ).toThrow(/unknown cascade property/);
  });

  it("checks and repairs an unbalanced transaction by creating Imbalance-USD and balancing the transaction", () => {
    const { document, root } = blankBook();
    const bank = document.createAccount(
      { name: "Bank", type: "BANK", parentGuid: root.guid, commodity: USD },
      guidFrom("1".repeat(32)),
    );
    const sales = document.createAccount(
      { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
      guidFrom("2".repeat(32)),
    );
    const txId = guidFrom("3".repeat(32));
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-05 10:59:00 +0000",
        dateEntered: "2026-01-05 10:59:00 +0000",
        description: "Balanced sale",
        splits: [
          { accountGuid: bank.guid, value: money(10000n, 100n) },
          { accountGuid: sales.guid, value: money(-10000n, 100n) },
        ],
      },
      {
        transaction: txId,
        splits: [guidFrom("4".repeat(32)), guidFrom("5".repeat(32))],
      },
    );
    // Simulate a hand-edited/imported GnuCash file where one split was
    // changed and no longer balances.
    const xml = document
      .serialize()
      .replace(
        "<split:value>10000/100</split:value>",
        "<split:value>9000/100</split:value>",
      );
    const broken = GncXmlDocument.parse(xml);
    expect(broken.transaction(txId)?.splits.map((split) => split.value)).toEqual([
      money(9000n, 100n),
      money(-10000n, 100n),
    ]);
    const preview = checkAndRepairDocument(broken, { repair: false });
    expect(preview).toMatchObject({
      balanced: false,
      repaired: false,
      findings: [
        expect.objectContaining({
          transaction_id: txId,
          currency: "USD",
          imbalance: "10",
          added_imbalance_split: true,
        }),
      ],
    });
    expect(broken.accounts().some((account) => account.name === "Imbalance-USD")).toBe(
      false,
    );
    const repaired = checkAndRepairDocument(broken, {
      repair: true,
      nextAccountGuid: () => guidFrom("6".repeat(32)),
      nextSplitGuid: () => guidFrom("7".repeat(32)),
    });
    expect(repaired).toMatchObject({ balanced: false, repaired: true });
    expect(repaired.created_accounts).toEqual([
      {
        account_id: guidFrom("6".repeat(32)),
        name: "Imbalance-USD",
        type: "BANK",
        currency: "USD",
      },
    ]);
    const fixed = broken.transaction(txId);
    expect(fixed?.splits).toHaveLength(3);
    expect(
      fixed?.splits.reduce((sum, split) => addMoney(sum, split.value), money(0n)),
    ).toEqual(money(0n));
    const imbalance = broken.account(guidFrom("6".repeat(32)));
    expect(imbalance).toMatchObject({
      name: "Imbalance-USD",
      type: "BANK",
      parentGuid: root.guid,
    });
    expect(
      equalsMoney(broken.accountBalanceAsOf(imbalance?.guid ?? ""), money(10n)),
    ).toBe(true);
    const again = checkAndRepairDocument(broken, { repair: false });
    expect(again).toMatchObject({ balanced: true, findings: [] });
  });

  it("scopes Check & Repair to one account or its subaccounts", () => {
    const { document, root } = blankBook();
    const assets = document.createAccount(
      { name: "Assets", type: "ASSET", parentGuid: root.guid, commodity: USD },
      guidFrom("1".repeat(32)),
    );
    const bank = document.createAccount(
      { name: "Bank", type: "BANK", parentGuid: assets.guid, commodity: USD },
      guidFrom("2".repeat(32)),
    );
    const otherBank = document.createAccount(
      { name: "Other", type: "BANK", parentGuid: root.guid, commodity: USD },
      guidFrom("3".repeat(32)),
    );
    const sales = document.createAccount(
      { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
      guidFrom("4".repeat(32)),
    );
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-05 10:59:00 +0000",
        dateEntered: "2026-01-05 10:59:00 +0000",
        description: "Sale",
        splits: [
          { accountGuid: bank.guid, value: money(500n, 100n) },
          { accountGuid: sales.guid, value: money(-500n, 100n) },
        ],
      },
      {
        transaction: guidFrom("5".repeat(32)),
        splits: [guidFrom("6".repeat(32)), guidFrom("7".repeat(32))],
      },
    );
    const broken = GncXmlDocument.parse(
      document
        .serialize()
        .replace(
          "<split:value>500/100</split:value>",
          "<split:value>400/100</split:value>",
        ),
    );
    expect(
      checkAndRepairDocument(broken, { accountGuid: otherBank.guid, repair: false }),
    ).toMatchObject({ checked_transactions: 0, findings: [] });
    expect(
      checkAndRepairDocument(broken, {
        accountGuid: assets.guid,
        includeSubaccounts: true,
        repair: false,
      }),
    ).toMatchObject({
      checked_transactions: 1,
      findings: [expect.objectContaining({})],
    });
    expect(() =>
      checkAndRepairDocument(broken, { accountGuid: "missing", repair: false }),
    ).toThrow(/unknown account/);
  });

  it("edits a lot's title and notes while preserving other lot slots", () => {
    const { document, root } = blankBook();
    const bank = document.createAccount(
      { name: "Bank", type: "BANK", parentGuid: root.guid, commodity: USD },
      guidFrom("a".repeat(32)),
    );
    const lot = document.createLot(bank.guid, guidFrom("b".repeat(32)), {
      title: "Original",
      notes: "Old note",
    });
    const updated = document.updateLot(lot.guid, {
      title: "Renamed",
      notes: "New note",
    });
    expect(updated).toMatchObject({
      guid: lot.guid,
      title: "Renamed",
      notes: "New note",
    });
    expect(() => document.updateLot("f".repeat(32), { title: "x" })).toThrow(
      /unknown lot/,
    );
  });
});
