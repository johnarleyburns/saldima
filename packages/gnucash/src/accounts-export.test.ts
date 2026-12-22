// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { money } from "./money.ts";
import { newGuid } from "./new-guid.ts";
import { GncXmlDocument } from "./xml-document.ts";
import { writeGnuCashXml } from "./xml-writer.ts";

const USD = { space: "CURRENCY", id: "USD" };

describe("Export Accounts (GnuCash File -> Export -> Export Accounts)", () => {
  it("exports only the chart of accounts and commodities, preserving account slots", () => {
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
    const bank = document.createAccount(
      {
        name: "Checking",
        type: "BANK",
        parentGuid: root.guid,
        commodity: USD,
        code: "101",
        description: "Operating cash",
        notes: "Primary account",
        color: "#2563eb",
        taxRelated: true,
        taxUsCode: "N293",
      },
      newGuid(),
    );
    document.createLot(bank.guid, newGuid(), { title: "Exported lot" });
    const sales = document.createAccount(
      { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-02 10:00:00 +0000",
        dateEntered: "2026-01-02 10:00:00 +0000",
        description: "Widget purchase",
        splits: [
          { accountGuid: bank.guid, value: money(10000n, 100n) },
          { accountGuid: sales.guid, value: money(-10000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    document.createBudget(
      {
        name: "2026",
        periodCount: 12,
        recurrence: {
          periodType: "month",
          multiplier: 1,
          start: "2026-01-01",
          weekendAdjust: "none",
        },
      },
      newGuid(),
    );
    const exported = GncXmlDocument.parse(document.exportAccountsXml());
    expect(exported.transactions()).toEqual([]);
    expect(exported.budgets()).toEqual([]);
    expect(exported.scheduledTransactions()).toEqual([]);
    expect(exported.prices()).toEqual([]);
    expect(exported.lots()).toEqual([]);
    expect(exported.commodities().map((item) => `${item.space}:${item.id}`)).toEqual(
      document.commodities().map((item) => `${item.space}:${item.id}`),
    );
    expect(
      exported
        .accounts()
        .map((account) => ({
          guid: account.guid,
          name: account.name,
          type: account.type,
          parentGuid: account.parentGuid,
          code: account.code,
          description: account.description,
          notes: account.notes,
          color: account.color,
          taxRelated: account.taxRelated,
          taxUsCode: account.taxUsCode,
          placeholder: account.placeholder,
          hidden: account.hidden,
        }))
        .sort((left, right) => left.guid.localeCompare(right.guid)),
    ).toEqual(
      document
        .accounts()
        .map((account) => ({
          guid: account.guid,
          name: account.name,
          type: account.type,
          parentGuid: account.parentGuid,
          code: account.code,
          description: account.description,
          notes: account.notes,
          color: account.color,
          taxRelated: account.taxRelated,
          taxUsCode: account.taxUsCode,
          placeholder: account.placeholder,
          hidden: account.hidden,
        }))
        .sort((left, right) => left.guid.localeCompare(right.guid)),
    );
    const xml = exported.serialize();
    expect(xml).toContain('<gnc:count-data cd:type="transaction">0</gnc:count-data>');
    expect(xml).toContain("<book:id");
    expect(xml).not.toContain("Widget purchase");

    const withUnknownCount = GncXmlDocument.parse(
      writeGnuCashXml({
        bookGuid: "b".repeat(32),
        currencyCode: "USD",
        fraction: 100,
        accounts: [],
        transactions: [],
      }).replace(
        "</gnc:book>",
        '<gnc:count-data cd:type="budget">1</gnc:count-data></gnc:book>',
      ),
    );
    expect(withUnknownCount.exportAccountsXml()).not.toContain('cd:type="budget"');
  });
});
