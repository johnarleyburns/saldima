// SPDX-License-Identifier: AGPL-3.0-only

import {
  equalsMoney,
  GncXmlDocument,
  money,
  newGuid,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { toolChartReport, toolGetBookOptions } from "./mcp-tools.ts";
import { toolUpdateBookOptions } from "./mcp-write-tools.ts";
import { cashFlowBarchartReport } from "./parity-reports.ts";

function blankBook(): GncXmlDocument {
  return GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "a".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
}

describe("GnuCash round 11 release parity", () => {
  it("round-trips GnuCash Income Tax Identity at tax_US/name and tax_US/type", () => {
    const document = blankBook();
    document.updateBookOptions({
      taxName: "Acme Partners",
      taxType: "F1065",
    });
    const xml = document.serialize();
    expect(xml).toContain("<slot:key>tax_US</slot:key>");
    expect(xml).toContain("<slot:key>name</slot:key>");
    expect(xml).toContain("<slot:key>type</slot:key>");
    expect(xml).toContain('<slot:value type="string">Acme Partners</slot:value>');
    expect(xml).toContain('<slot:value type="string">F1065</slot:value>');

    const reparsed = GncXmlDocument.parse(xml);
    expect(reparsed.bookOptions()).toMatchObject({
      taxName: "Acme Partners",
      taxType: "F1065",
    });
    expect(toolGetBookOptions(reparsed)).toMatchObject({
      tax_name: "Acme Partners",
      tax_type: "F1065",
    });

    reparsed.updateBookOptions({ taxName: null, taxType: "" });
    expect(reparsed.bookOptions()).toMatchObject({
      taxName: "",
      taxType: "",
    });
    expect(reparsed.serialize()).not.toContain("<slot:key>tax_US</slot:key>");
  });

  it("reads the legacy book/tax_US identity frame and rejects invalid types", () => {
    const legacy = `<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:act="http://www.gnucash.org/XML/act" xmlns:book="http://www.gnucash.org/XML/book" xmlns:slot="http://www.gnucash.org/XML/slot">
  <gnc:count-data cd:type="book">1</gnc:count-data>
  <gnc:book version="2.0.0">
    <book:id type="guid">aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</book:id>
    <book:slots>
      <slot>
        <slot:key>book</slot:key>
        <slot:value type="frame">
          <slot>
            <slot:key>tax_US</slot:key>
            <slot:value type="frame">
              <slot><slot:key>name</slot:key><slot:value type="string">Legacy Taxpayer</slot:value></slot>
              <slot><slot:key>type</slot:key><slot:value type="string">F1040</slot:value></slot>
            </slot:value>
          </slot>
        </slot:value>
      </slot>
    </book:slots>
  </gnc:book>
</gnc-v2>`;
    const document = GncXmlDocument.parse(legacy);
    expect(document.bookOptions()).toMatchObject({
      taxName: "Legacy Taxpayer",
      taxType: "F1040",
    });
    expect(() => document.updateBookOptions({ taxType: "F9999" as never })).toThrow(
      /taxType/i,
    );
  });

  it("updates tax identity through update_book_options without disturbing other options", () => {
    const document = blankBook();
    toolUpdateBookOptions(document, {
      company_name: "Acme Ltd",
      use_trading_accounts: true,
      tax_number: "TX-9",
      tax_name: "Acme Taxpayer",
      tax_type: "F1120S",
      counters: { invoice: { value: 12, format: "INV-%03d" } },
    });
    expect(toolGetBookOptions(document)).toMatchObject({
      company_name: "Acme Ltd",
      use_trading_accounts: true,
      tax_number: "TX-9",
      tax_name: "Acme Taxpayer",
      tax_type: "F1120S",
      counters: { invoice: { value: 12, format: "INV-%03d" } },
    });
    expect(() => toolUpdateBookOptions(document, { tax_type: "not-a-type" })).toThrow();
    expect(toolGetBookOptions(document).tax_type).toBe("F1120S");
    expect(newGuid()).toHaveLength(32);
  });
});

describe("GnuCash Cash Flow Barchart", () => {
  it("computes Money In, Money Out and Net Flow for external flows of selected asset accounts", () => {
    const accounts = [
      { guid: "bank", name: "Checking", account_type: "BANK" },
      { guid: "stock", name: "ACME", account_type: "STOCK" },
      { guid: "sales", name: "Sales", account_type: "INCOME" },
      { guid: "rent", name: "Rent", account_type: "EXPENSE" },
      { guid: "card", name: "Card", account_type: "LIABILITY" },
    ];
    const splits = [
      // External inflow into Checking from Sales (1000).
      { accountGuid: "bank", value: money(100000n, 100n), date: "2026-01-05" },
      { accountGuid: "sales", value: money(-100000n, 100n), date: "2026-01-05" },
      // External outflow from Checking to Rent (250).
      { accountGuid: "bank", value: money(-25000n, 100n), date: "2026-01-10" },
      { accountGuid: "rent", value: money(25000n, 100n), date: "2026-01-10" },
      // Internal transfer Checking -> Stock is not external money in/out.
      { accountGuid: "bank", value: money(-50000n, 100n), date: "2026-01-15" },
      { accountGuid: "stock", value: money(50000n, 100n), date: "2026-01-15" },
      // February external outflow with a liability account (not selected).
      { accountGuid: "bank", value: money(-20000n, 100n), date: "2026-02-01" },
      { accountGuid: "card", value: money(20000n, 100n), date: "2026-02-01" },
      // Voided transaction is ignored.
      {
        accountGuid: "bank",
        value: money(99900n, 100n),
        date: "2026-02-05",
        voided: true,
      },
      {
        accountGuid: "sales",
        value: money(-99900n, 100n),
        date: "2026-02-05",
        voided: true,
      },
    ].map((split, index) => ({
      ...split,
      transactionGuid: `t${Math.floor(index / 2)}`,
    }));
    const report = cashFlowBarchartReport(accounts, splits, {
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(report.kind).toBe("cash-flow-barchart");
    expect(
      report.points.map((point) => ({
        period: point.period,
        in: point.moneyIn,
        out: point.moneyOut,
        net: point.net,
      })),
    ).toEqual([
      {
        period: "2026-01",
        in: money(1000n),
        out: money(250n),
        net: money(750n),
      },
      {
        period: "2026-02",
        in: money(0n),
        out: money(200n),
        net: money(-200n),
      },
    ]);
    expect(equalsMoney(report.totalIn, money(100000n, 100n))).toBe(true);
    expect(equalsMoney(report.totalOut, money(45000n, 100n))).toBe(true);
    expect(equalsMoney(report.totalNet, money(55000n, 100n))).toBe(true);
  });

  it("returns the same data through MCP chart_report", () => {
    const accounts = [
      { guid: "bank", name: "Checking", account_type: "BANK" },
      { guid: "sales", name: "Sales", account_type: "INCOME" },
    ];
    const splits = [
      {
        accountGuid: "bank",
        value: money(10000n, 100n),
        date: "2026-01-05",
        transactionGuid: "t1",
      },
      {
        accountGuid: "sales",
        value: money(-10000n, 100n),
        date: "2026-01-05",
        transactionGuid: "t1",
      },
    ];
    expect(
      toolChartReport(accounts, splits, {
        kind: "cash-flow-barchart",
        from: "2026-01-01",
        to: "2026-01-31",
      }),
    ).toEqual({
      kind: "cash-flow-barchart",
      from: "2026-01-01",
      to: "2026-01-31",
      points: [
        {
          period: "2026-01",
          start: "2026-01-01",
          end: "2026-01-31",
          money_in: "100.00",
          money_out: "0.00",
          net: "100.00",
        },
      ],
      total_in: "100.00",
      total_out: "0.00",
      total_net: "100.00",
    });
  });
});
