// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";

import { type BookSnapshot, parseGnuCashXml } from "./book-file.ts";
import { money } from "./money.ts";
import { writeGnuCashXml } from "./xml-writer.ts";

function snapshot(overrides: Partial<BookSnapshot> = {}): BookSnapshot {
  return {
    bookGuid: "a".repeat(32),
    currencyCode: null,
    fraction: null,
    accounts: [
      {
        guid: "1".repeat(32),
        name: "Root",
        type: "ROOT",
        parentGuid: "9".repeat(32),
        commodityCode: null,
        code: "",
        description: "",
      },
      {
        guid: "2".repeat(32),
        name: "Checking",
        type: "BANK",
        parentGuid: "1".repeat(32),
        commodityCode: null,
        code: "",
        description: "",
      },
    ],
    transactions: [],
    ...overrides,
  };
}

describe("writeGnuCashXml edge cases", () => {
  it("uses defaults and falls back when transaction currency or split id is absent", () => {
    const xml = writeGnuCashXml({
      bookGuid: "a".repeat(32),
      currencyCode: null,
      fraction: null,
      accounts: [
        {
          guid: "2".repeat(32),
          name: "Checking",
          type: "BANK",
          parentGuid: null,
          commodityCode: "EUR",
          code: "",
          description: "",
        },
      ],
      transactions: [
        {
          guid: "3".repeat(32),
          date: "2026-01-01",
          description: "<Memo>",
          currencyCode: null,
          splits: [
            { accountGuid: "2".repeat(32), value: money(5n, 100n) },
            {
              guid: "not-a-guid",
              accountGuid: "2".repeat(32),
              value: money(-5n, 100n),
            },
          ],
        },
      ],
    });
    expect(xml).toContain("<cmdty:id>USD</cmdty:id>");
    expect(xml).toContain("<act:commodity-scu>100</act:commodity-scu>");
    expect(xml).toContain(
      "<act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>EUR</cmdty:id></act:commodity>",
    );
    expect(xml).toContain("&lt;Memo&gt;");
    expect(xml).toMatch(/<split:id type="guid">[0-9a-f]{32}<\/split:id>/);
    const parsed = parseGnuCashXml(xml);
    expect(parsed.currencyCode).toBe("USD");
    expect(parsed.transactions[0]?.currencyCode).toBe("USD");
  });

  it("drops the template subtree and reparents dangling or self-referential accounts", () => {
    const templateGuid = "8".repeat(32);
    const xml = writeGnuCashXml({
      bookGuid: "a".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      templateRootGuid: templateGuid,
      accounts: [
        {
          guid: templateGuid,
          name: "Template Root",
          type: "ROOT",
          parentGuid: null,
          commodityCode: null,
          code: "",
          description: "",
        },
        {
          guid: `${"8".repeat(31)}1`,
          name: "Template Child",
          type: "BANK",
          parentGuid: templateGuid,
          commodityCode: null,
          code: "",
          description: "",
        },
        {
          guid: "2".repeat(32),
          name: "Dangling",
          type: "BANK",
          parentGuid: "f".repeat(32),
          commodityCode: "USD",
          code: "",
          description: "",
        },
        {
          guid: "3".repeat(32),
          name: "Self",
          type: "BANK",
          parentGuid: "3".repeat(32),
          commodityCode: "USD",
          code: "",
          description: "",
        },
      ],
      transactions: [],
    });
    expect(xml).not.toContain("Template Child");
    const parsed = parseGnuCashXml(xml);
    const root = parsed.accounts.find((account) => account.type === "ROOT");
    expect(root).toBeDefined();
    expect(
      parsed.accounts.find((account) => account.name === "Dangling")?.parentGuid,
    ).toBe(root?.guid);
    expect(parsed.accounts.find((account) => account.name === "Self")?.parentGuid).toBe(
      root?.guid,
    );
  });

  it("finds an implicit Template Root by name, sorts equal-named siblings and orders parents first", () => {
    const xml = writeGnuCashXml(
      snapshot({
        accounts: [
          {
            guid: "5".repeat(32),
            name: "Template Root",
            type: "ROOT",
            parentGuid: null,
            commodityCode: null,
            code: "",
            description: "",
          },
          {
            guid: "6".repeat(32),
            name: "Hidden Child",
            type: "BANK",
            parentGuid: "5".repeat(32),
            commodityCode: null,
            code: "",
            description: "",
          },
          {
            guid: "7".repeat(32),
            name: "Same",
            type: "BANK",
            parentGuid: "1".repeat(32),
            commodityCode: null,
            code: "",
            description: "",
          },
          {
            guid: "8".repeat(32),
            name: "Same",
            type: "BANK",
            parentGuid: "1".repeat(32),
            commodityCode: null,
            code: "",
            description: "",
          },
          {
            guid: "9".repeat(32),
            name: "Zed",
            type: "BANK",
            parentGuid: "1".repeat(32),
            commodityCode: null,
            code: "",
            description: "",
          },
        ],
      }),
    );
    expect(xml).not.toContain("Hidden Child");
    const parsed = parseGnuCashXml(xml);
    expect(
      parsed.accounts.filter((account) => account.type === "BANK").map((a) => a.guid),
    ).toEqual(["7".repeat(32), "8".repeat(32), "9".repeat(32)]);
  });

  it("keeps a tax-related account's tax-US frame entries", () => {
    const xml = writeGnuCashXml(
      snapshot({
        accounts: [
          {
            guid: "1".repeat(32),
            name: "Root",
            type: "ROOT",
            parentGuid: null,
            commodityCode: null,
            code: "",
            description: "",
          },
          {
            guid: "2".repeat(32),
            name: "Tax",
            type: "EXPENSE",
            parentGuid: "1".repeat(32),
            commodityCode: "USD",
            code: "",
            description: "",
            taxRelated: true,
            taxUs: [{ key: "code", type: "string", text: "N293" }],
          },
        ],
      }),
    );
    const parsed = parseGnuCashXml(xml);
    const tax = parsed.accounts.find((account) => account.name === "Tax");
    expect(tax?.taxRelated).toBe(true);
    expect(tax?.taxUs).toEqual([{ key: "code", type: "string", text: "N293" }]);
  });
});
