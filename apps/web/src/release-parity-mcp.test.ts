// SPDX-License-Identifier: AGPL-3.0-only

import {
  ACCOUNT_TYPES,
  GncXmlDocument,
  money,
  newGuid,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  toolAdvancedPortfolioReport,
  toolGetBookOptions,
  toolIfrsCostBasisReport,
  toolInvestmentLotsReport,
  toolListAccounts,
  toolPriceScatterReport,
} from "./mcp-tools.ts";
import {
  toolCreateAccount,
  toolCreateOpeningBalance,
  toolCreatePrice,
  toolUpdateAccount,
  toolUpdateBookOptions,
} from "./mcp-write-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };
const ACME = { space: "NASDAQ", id: "ACME" };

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

describe("release parity MCP tools", () => {
  it("creates and updates full GnuCash income-tax info and exposes it on account views", () => {
    const { document } = blankBook();
    const created = toolCreateAccount(document, [], ACCOUNT_TYPES, "USD", {
      name: "Sales",
      type: "INCOME",
      tax_related: true,
      tax_us_code: "N293",
      tax_us_payer_name_source: "parent",
      tax_us_copy_number: "3",
    });
    const account = document.account(created.account_id);
    expect(account).toMatchObject({
      taxRelated: true,
      taxUsCode: "N293",
      taxUsPayerNameSource: "parent",
      taxUsCopyNumber: "3",
    });
    const view = toolListAccounts(
      document,
      [{ guid: created.account_id, account_type: "INCOME" }],
      {},
    ).accounts[0];
    expect(view).toMatchObject({
      taxRelated: true,
      taxUsCode: "N293",
      taxUsPayerNameSource: "parent",
      taxUsCopyNumber: "3",
      equityType: null,
    });
    toolUpdateAccount(
      document,
      [{ guid: created.account_id, account_type: "INCOME" }],
      ACCOUNT_TYPES,
      {
        account_id: created.account_id,
        tax_us_code: null,
        tax_us_payer_name_source: null,
        tax_us_copy_number: null,
        tax_related: false,
      },
    );
    const updated = document.account(created.account_id);
    expect(updated).toMatchObject({
      taxRelated: false,
      taxUsCode: null,
      taxUsPayerNameSource: null,
      taxUsCopyNumber: null,
    });
    expect(() =>
      toolUpdateAccount(
        document,
        [{ guid: created.account_id, account_type: "INCOME" }],
        ACCOUNT_TYPES,
        { account_id: created.account_id, tax_us_copy_number: "abc" },
      ),
    ).toThrow(/whole number/i);
  });

  it("posts an opening balance through MCP and rejects non-currency accounts", () => {
    const { document, root } = blankBook();
    const bank = document.createAccount(
      { name: "Checking", type: "BANK", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const visible = [{ guid: bank.guid, account_type: "BANK" }];
    const result = toolCreateOpeningBalance(document, visible, {
      account_id: bank.guid,
      date: "2026-01-01",
      amount: "1250.00",
    });
    expect(result).toMatchObject({
      account_id: bank.guid,
      equity_account_name: "Opening Balances",
      created_equity_account: true,
      date: "2026-01-01",
      amount: "1250.00",
    });
    const tx = document.transaction(result.transaction_id);
    expect(tx?.splits).toHaveLength(2);
    expect(tx?.description).toBe("Opening Balance");

    const stock = document.createAccount(
      { name: "ACME", type: "STOCK", parentGuid: root.guid, commodity: ACME },
      newGuid(),
    );
    expect(() =>
      toolCreateOpeningBalance(
        document,
        [{ guid: stock.guid, account_type: "STOCK" }],
        { account_id: stock.guid, date: "2026-01-02", amount: "10.00" },
      ),
    ).toThrow(/currency/i);
  });

  it("reads and updates GnuCash book Business options and invoice print style", () => {
    const { document } = blankBook();
    expect(toolGetBookOptions(document).company_name).toBe("");
    const updated = toolUpdateBookOptions(document, {
      company_name: "Acme Ltd",
      company_address: "1 Main St",
      company_id: "ACME-1",
      company_phone: "555-0100",
      company_website_url: "https://acme.example",
      company_email: "billing@acme.example",
      company_contact_person: "Sam Lee",
      invoice_style: "formal",
      invoice_footer: "Thanks!",
    });
    expect(updated).toMatchObject({
      companyName: "Acme Ltd",
      invoiceStyle: "formal",
      invoiceFooter: "Thanks!",
    });
    expect(toolGetBookOptions(document)).toMatchObject({
      company_name: "Acme Ltd",
      company_id: "ACME-1",
      invoice_style: "formal",
      invoice_footer: "Thanks!",
    });
    expect(() =>
      toolUpdateBookOptions(document, { invoice_style: "invented" }),
    ).toThrow(/invoice_style/i);
  });

  it("shapes the new investment reports and quote source into MCP JSON", () => {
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
      { name: "Bank", type: "BANK", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const brokerage = document.createAccount(
      {
        name: "Brokerage",
        type: "STOCK",
        parentGuid: root.guid,
        commodity: ACME,
        commodityScu: 10000,
      },
      newGuid(),
    );
    const post = (
      date: string,
      description: string,
      splits: Array<{
        accountGuid: string;
        value: ReturnType<typeof money>;
        quantity?: ReturnType<typeof money>;
        lotGuid?: string;
      }>,
    ) =>
      document.postTransaction(
        {
          currency: USD,
          datePosted: `${date} 10:59:00 +0000`,
          dateEntered: `${date} 10:59:00 +0000`,
          description,
          splits,
        },
        { transaction: newGuid(), splits: splits.map(() => newGuid()) },
      );
    const lot = document.createLot(brokerage.guid, "b".repeat(32), {
      title: "Lot A",
    });
    post("2025-01-10", "Buy ACME", [
      {
        accountGuid: brokerage.guid,
        value: money(100000n, 100n),
        quantity: money(10n),
        lotGuid: lot.guid,
      },
      { accountGuid: bank.guid, value: money(-100000n, 100n) },
    ]);
    post("2025-06-10", "Sell ACME", [
      {
        accountGuid: brokerage.guid,
        value: money(-60000n, 100n),
        quantity: money(-4n),
        lotGuid: lot.guid,
      },
      { accountGuid: bank.guid, value: money(60000n, 100n) },
    ]);
    document.createPrice(
      {
        commodity: ACME,
        currency: USD,
        time: "2025-08-31 10:59:00 +0000",
        type: "last",
        value: money(150n),
      },
      newGuid(),
    );
    const advanced = toolAdvancedPortfolioReport(document, {
      as_of: "2025-08-31",
      currency: "USD",
      basis_method: "average",
    });
    expect(advanced.holdings).toHaveLength(1);
    expect(advanced.holdings[0]).toMatchObject({
      account_id: brokerage.guid,
      symbol: "ACME",
      units: "6",
      basis: "600.00",
      realized_gain: "200.00",
      unrealized_gain: "300.00",
      total_gain: "500.00",
    });
    expect(advanced.totals.total_gain).toBe("500.00");

    const lots = toolInvestmentLotsReport(document, {
      as_of: "2025-08-31",
      currency: "USD",
    });
    expect(lots.rows[0]).toMatchObject({
      lot_id: lot.guid,
      title: "Lot A",
      end_units: "6",
      end_value: "900.00",
      realized_gain: "200.00",
    });

    const ifrs = toolIfrsCostBasisReport(document, {
      from: "2025-01-01",
      to: "2025-12-31",
      account_id: brokerage.guid,
      currency: "USD",
    });
    expect(ifrs.rows.map((row) => row.type)).toEqual(["Open Long", "Sell"]);
    expect(ifrs.rows[1]).toMatchObject({
      average_cost_basis_of_sale: "400.00",
      gain_post_commission: "200.00",
    });

    const scatter = toolPriceScatterReport(document, {
      commodity_space: "NASDAQ",
      commodity_id: "ACME",
      currency: "USD",
      from: "2025-01-01",
      to: "2025-12-31",
      source: "pricedb",
    });
    expect(scatter.points).toHaveLength(1);
    expect(scatter.points[0]).toMatchObject({ date: "2025-08-31", value: "150" });

    const price = toolCreatePrice(document, {
      commodity_space: "NASDAQ",
      commodity_id: "ACME",
      currency_space: "CURRENCY",
      currency_id: "USD",
      time: "2025-09-01",
      value: "151.25",
      source: "yahoo",
    });
    expect(document.price(price.price_id)?.source).toBe("yahoo");
  });
});
