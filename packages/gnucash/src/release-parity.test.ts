// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { guidFrom } from "./guid.ts";
import { equalsMoney, money, parseDecimal } from "./money.ts";
import { createOpeningBalance } from "./opening-balance.ts";
import {
  parseYahooQuoteResponse,
  quoteFetchUrl,
  validateQuoteSymbol,
} from "./quotes.ts";
import { GncXmlDocument } from "./xml-document.ts";

const USD = { space: "CURRENCY", id: "USD" };
const guid = (char: string) => guidFrom(char.repeat(32));

async function fidelityXml(): Promise<string> {
  const bytes = await readFile(
    new URL("../../../fixtures/books/sqlite-fidelity.gnucash", import.meta.url),
  );
  return gunzipSync(bytes).toString("utf8");
}

async function importFidelityXml(): Promise<string> {
  const bytes = await readFile(
    new URL("../../../fixtures/books/import-fidelity.gnucash", import.meta.url),
  );
  return bytes[0] === 0x1f && bytes[1] === 0x8b
    ? gunzipSync(bytes).toString("utf8")
    : bytes.toString("utf8");
}

describe("GnuCash release parity engine additions", () => {
  it("reads and updates all GnuCash income-tax info fields without dropping extras", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const salesGuid = "e3cd074731414f0d912165ffc0b8f74d";
    const sales = doc.account(salesGuid);
    expect(sales).toMatchObject({
      taxRelated: true,
      taxUsCode: "N293",
      taxUsPayerNameSource: "current",
      taxUsCopyNumber: "2",
    });

    expect(sales).toBeDefined();
    const updated = doc.updateAccount(salesGuid, {
      taxUsPayerNameSource: "parent",
      taxUsCopyNumber: "4",
    });
    expect(updated).toMatchObject({
      taxUsCode: "N293",
      taxUsPayerNameSource: "parent",
      taxUsCopyNumber: "4",
    });
    const xml = doc.serialize();
    expect(xml).toContain("<slot:key>payer-name-source</slot:key>");
    expect(xml).toContain('<slot:value type="string">parent</slot:value>');
    expect(xml).toMatch(
      /<slot:key>copy-number<\/slot:key>\s*<slot:value type="integer">4<\/slot:value>/,
    );
    const reparsed = GncXmlDocument.parse(xml);
    expect(reparsed.account(salesGuid)).toMatchObject({
      taxRelated: true,
      taxUsCode: "N293",
      taxUsPayerNameSource: "parent",
      taxUsCopyNumber: "4",
    });

    // A tax-related account can exist without a tax code, and clearing a
    // code leaves the flag and the other tax-US entries intact when asked.
    const codeOnly = GncXmlDocument.parse(await fidelityXml());
    codeOnly.updateAccount(salesGuid, { taxUsCode: null });
    expect(codeOnly.account(salesGuid)).toMatchObject({
      taxRelated: true,
      taxUsCode: null,
      taxUsPayerNameSource: "current",
      taxUsCopyNumber: "2",
    });
    const cleared = codeOnly.updateAccount(salesGuid, {
      taxUsPayerNameSource: null,
      taxUsCopyNumber: null,
      taxRelated: false,
    });
    expect(cleared).toMatchObject({
      taxRelated: false,
      taxUsCode: null,
      taxUsPayerNameSource: null,
      taxUsCopyNumber: null,
    });
    expect(codeOnly.serialize()).not.toContain("<slot:key>tax-US</slot:key>");
    expect(codeOnly.serialize()).not.toContain("<slot:key>tax-related</slot:key>");
  });

  it("reads and writes the equity-type opening-balance slot", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const opening = doc.account("e1cb7c41bce744d5bb992eb33b723d11");
    expect(opening?.equityType).toBe("opening-balance");

    const created = doc.createAccount(
      {
        name: "Opening Balances - EUR",
        type: "EQUITY",
        parentGuid: null,
        commodity: { space: "CURRENCY", id: "EUR" },
        equityType: "opening-balance",
      },
      guid("e"),
    );
    expect(created.equityType).toBe("opening-balance");
    const xml = doc.serialize();
    expect(xml).toContain("<slot:key>equity-type</slot:key>");
    expect(GncXmlDocument.parse(xml).account(created.guid)?.equityType).toBe(
      "opening-balance",
    );
    expect(doc.updateAccount(created.guid, { equityType: null }).equityType).toBeNull();
  });

  it("creates and reuses GnuCash's equity opening-balance account and posts a balanced transaction", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const bank = doc.accounts().find((account) => account.type === "BANK");
    if (!bank) throw new Error("fixture missing bank");
    const existingOpening = "e1cb7c41bce744d5bb992eb33b723d11";

    const result = createOpeningBalance(
      doc,
      {
        accountGuid: bank.guid,
        date: "2025-01-01",
        amount: money(250000n, 100n),
        description: "Opening balance",
      },
      {
        transaction: guid("1"),
        targetSplit: guid("2"),
        equitySplit: guid("3"),
        equityAccount: guid("4"),
      },
    );
    expect(result).toMatchObject({
      equityAccountGuid: existingOpening,
      createdEquityAccount: false,
    });
    const tx = doc.transaction(result.transactionGuid);
    expect(tx).toMatchObject({
      datePosted: "2025-01-01 10:59:00 +0000",
      description: "Opening balance",
    });
    expect(tx?.splits).toEqual([
      expect.objectContaining({
        accountGuid: bank.guid,
        value: { num: 250000n, denom: 100n },
      }),
      expect.objectContaining({
        accountGuid: existingOpening,
        value: { num: -250000n, denom: 100n },
      }),
    ]);

    // A second currency gets its own opening-balance equity account, named
    // like GnuCash's helper ("Opening Balances - EUR").
    const eur = doc.createAccount(
      {
        name: "Euro Bank",
        type: "BANK",
        parentGuid: null,
        commodity: { space: "CURRENCY", id: "EUR" },
      },
      guid("5"),
    );
    const second = createOpeningBalance(
      doc,
      {
        accountGuid: eur.guid,
        date: "2025-01-02",
        amount: money(12500n, 100n),
      },
      {
        transaction: guid("6"),
        targetSplit: guid("7"),
        equitySplit: guid("8"),
        equityAccount: guid("9"),
      },
    );
    expect(second.createdEquityAccount).toBe(true);
    const createdEquity = doc.account(second.equityAccountGuid);
    expect(createdEquity).toMatchObject({
      name: "Opening Balances - EUR",
      type: "EQUITY",
      equityType: "opening-balance",
      commodity: { space: "CURRENCY", id: "EUR" },
    });
    const reparsed = GncXmlDocument.parse(doc.serialize());
    expect(reparsed.transaction(result.transactionGuid)?.splits).toHaveLength(2);
    expect(
      equalsMoney(
        reparsed.transaction(result.transactionGuid)?.splits.reduce(
          (sum, split) => ({
            num: sum.num * split.value.denom + split.value.num * sum.denom,
            denom: sum.denom * split.value.denom,
          }),
          money(0n),
        ) ?? money(1n),
        money(0n),
      ),
    ).toBe(true);

    // Non-currency accounts are refused, matching GnuCash's helper.
    const stock = doc.createAccount(
      {
        name: "ACME",
        type: "STOCK",
        parentGuid: null,
        commodity: { space: "NASDAQ", id: "ACME" },
      },
      guid("a"),
    );
    expect(() =>
      createOpeningBalance(
        doc,
        { accountGuid: stock.guid, date: "2025-01-03", amount: money(100n, 100n) },
        {
          transaction: guid("b"),
          targetSplit: guid("c"),
          equitySplit: guid("d"),
          equityAccount: guid("0"),
        },
      ),
    ).toThrow(/currency/i);
  });

  it("reads and writes GnuCash book Business options at the real book-slots/options/Business path", async () => {
    const doc = GncXmlDocument.parse(await importFidelityXml());
    expect(doc.bookBusinessInfo()).toMatchObject({
      companyName: "Fidelity Test Co",
      companyAddress: "",
      companyId: "",
      companyPhone: "",
      companyFax: "",
      companyWebsiteUrl: "",
      companyEmail: "",
      companyContactPerson: "",
      invoiceStyle: "classic",
      invoiceFooter: "",
    });

    doc.updateBookBusinessInfo({
      companyName: "Acme Ltd",
      companyAddress: "1 Main St\nHouston, TX",
      companyId: "ACME-42",
      companyPhone: "555-0100",
      companyEmail: "billing@acme.example",
      companyWebsiteUrl: "https://acme.example",
      companyContactPerson: "Sam Lee",
      invoiceStyle: "formal",
      invoiceFooter: "Thank you for your business.",
    });
    const xml = doc.serialize();
    expect(xml).toContain("<slot:key>options</slot:key>");
    expect(xml).toContain("<slot:key>Business</slot:key>");
    expect(xml).toContain("<slot:key>Company Name</slot:key>");
    expect(xml).toContain("<slot:key>Company Phone Number</slot:key>");
    expect(xml).toContain("<slot:key>Company Website URL</slot:key>");
    expect(xml).toContain("<slot:key>Invoice Style</slot:key>");
    const reparsed = GncXmlDocument.parse(xml);
    expect(reparsed.bookBusinessInfo()).toMatchObject({
      companyName: "Acme Ltd",
      companyAddress: "1 Main St\nHouston, TX",
      companyId: "ACME-42",
      companyPhone: "555-0100",
      companyFax: "",
      companyWebsiteUrl: "https://acme.example",
      companyEmail: "billing@acme.example",
      companyContactPerson: "Sam Lee",
      invoiceStyle: "formal",
      invoiceFooter: "Thank you for your business.",
    });
    expect(() =>
      reparsed.updateBookBusinessInfo({ invoiceStyle: "invented" as never }),
    ).toThrow(/invoice style/i);
    reparsed.updateBookBusinessInfo({
      companyName: null,
      invoiceStyle: null,
      invoiceFooter: null,
    });
    expect(reparsed.bookBusinessInfo().companyName).toBe("");
    expect(reparsed.bookBusinessInfo().invoiceStyle).toBe("classic");
  });

  it("records the quote source on created prices and round-trips it", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const price = doc.createPrice(
      {
        commodity: { space: "NASDAQ", id: "ACME" },
        currency: USD,
        time: "2026-02-01 10:59:00 +0000",
        type: "last",
        value: parseDecimal("151.25"),
        source: "yahoo",
      },
      guid("f"),
    );
    expect(price.source).toBe("yahoo");
    expect(GncXmlDocument.parse(doc.serialize()).price(price.guid)?.source).toBe(
      "yahoo",
    );
  });

  it("validates quote symbols, builds a fixed Yahoo Finance chart URL and parses quotes exactly", () => {
    expect(validateQuoteSymbol(" aapl ")).toBe("AAPL");
    expect(validateQuoteSymbol("BRK-B")).toBe("BRK-B");
    expect(validateQuoteSymbol("^GSPC")).toBe("^GSPC");
    expect(() => validateQuoteSymbol("")).toThrow(/symbol/i);
    expect(() => validateQuoteSymbol("AAPL&x=1")).toThrow(/symbol/i);
    expect(() => validateQuoteSymbol("https://evil.example")).toThrow(/symbol/i);
    expect(quoteFetchUrl("BRK-B")).toBe(
      "https://query1.finance.yahoo.com/v8/finance/chart/BRK-B?range=1d&interval=1d",
    );

    const body = JSON.stringify({
      chart: {
        result: [
          {
            meta: {
              currency: "USD",
              symbol: "AAPL",
              regularMarketPrice: 182.64,
              regularMarketTime: 1767225540,
            },
          },
        ],
        error: null,
      },
    });
    const quote = parseYahooQuoteResponse("AAPL", body);
    expect(quote).toMatchObject({
      symbol: "AAPL",
      currency: "USD",
      price: { num: 18264n, denom: 100n },
      marketTimeSeconds: 1767225540,
    });
    expect(() =>
      parseYahooQuoteResponse("AAPL", '{"chart":{"error":{"code":"Not Found"}}}'),
    ).toThrow(/quote/i);
  });
});
