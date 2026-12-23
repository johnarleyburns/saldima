// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
  addMoney,
  equalsMoney,
  GncXmlDocument,
  type Money,
  money,
  negateMoney,
  newGuid,
  writeGnuCashXml,
} from "./index.ts";

const USD = { space: "CURRENCY", id: "USD" };
const NASDAQ = { space: "NASDAQ", id: "ACME" };

function fixture() {
  const doc = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "a".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = doc.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("missing root");
  const make = (name: string, type: string, commodity = USD) =>
    doc.createAccount({ name, type, parentGuid: root.guid, commodity }, newGuid());
  const bank = make("Checking", "BANK");
  const sales = make("Sales", "INCOME");
  return { doc, root, bank, sales };
}

describe("GnuCash release parity round 4 engine", () => {
  it("reads and writes full GnuCash Book Options and preserves unknown slots", () => {
    const { doc } = fixture();
    const taxTable = doc.createTaxTable(
      {
        name: "State 7%",
        entries: [
          {
            accountGuid: doc.accounts().find((a) => a.type === "ROOT")!.guid,
            amount: money(7n),
            type: "PERCENT",
          },
        ],
      },
      newGuid(),
    );
    doc.updateBookOptions({
      useTradingAccounts: true,
      autoReadOnlyDays: 30,
      useSplitActionForNumber: true,
      defaultCustomerTaxTableGuid: taxTable.guid,
      defaultVendorTaxTableGuid: taxTable.guid,
      taxNumber: "TX-12345",
      fancyDateFormat: {
        format: "custom",
        months: "abbrev",
        years: false,
        custom: "%d %b %y",
      },
    });
    doc.updateBookCounter("invoice", { value: 9, format: "INV-%05li" });
    // Preserve an unrelated option already in the file.
    const xml = doc.serialize();
    expect(xml).toContain("<slot:key>Use Trading Accounts</slot:key>");
    expect(xml).toContain('<slot:value type="string">t</slot:value>');
    expect(xml).toContain(
      "<slot:key>Day Threshold for Read-Only Transactions (red line)</slot:key>",
    );
    expect(xml).toContain("<slot:key>Use Split Action Field for Number</slot:key>");
    expect(xml).toContain("<slot:key>Default Customer Tax Table</slot:key>");
    expect(xml).toContain("<slot:key>Default Vendor Tax Table</slot:key>");
    expect(xml).toContain("<slot:key>Fancy Date Format</slot:key>");
    expect(xml).toContain("<slot:key>Tax Number</slot:key>");
    expect(xml).toContain("<slot:key>counters</slot:key>");
    expect(xml).toContain("<slot:key>gncInvoice</slot:key>");
    expect(xml).toContain("<slot:key>counter_formats</slot:key>");

    const reparsed = GncXmlDocument.parse(xml);
    expect(reparsed.bookOptions()).toEqual({
      useTradingAccounts: true,
      autoReadOnlyDays: 30,
      useSplitActionForNumber: true,
      defaultCustomerTaxTableGuid: taxTable.guid,
      defaultVendorTaxTableGuid: taxTable.guid,
      fancyDateFormat: {
        format: "custom",
        months: "abbrev",
        years: false,
        custom: "%d %b %y",
      },
      taxNumber: "TX-12345",
      taxName: "",
      taxType: "",
      counters: expect.objectContaining({
        invoice: { value: 9, format: "INV-%05li" },
      }),
    });
    expect(reparsed.formatFancyDate("2026-03-04")).toBe("04 Mar 26");

    // Clearing an option removes only that entry; other options remain.
    reparsed.updateBookOptions({ defaultCustomerTaxTableGuid: null });
    expect(reparsed.bookOptions().defaultCustomerTaxTableGuid).toBeNull();
    expect(reparsed.bookOptions().defaultVendorTaxTableGuid).toBe(taxTable.guid);

    // Invalid values are rejected atomically.
    expect(() => reparsed.updateBookOptions({ autoReadOnlyDays: 4000 })).toThrow();
    expect(() =>
      reparsed.updateBookOptions({
        defaultCustomerTaxTableGuid: "b".repeat(32),
      }),
    ).toThrow(/unknown default customer tax table/);
  });

  it("increments and formats GnuCash document counters", () => {
    const { doc } = fixture();
    expect(doc.nextCounterFormatted("customer")).toBe("1");
    expect(doc.bookOptions().counters.customer.value).toBe(1);
    doc.updateBookCounter("invoice", { value: 9, format: "INV-%05li" });
    expect(doc.nextCounterFormatted("invoice")).toBe("INV-00010");
    expect(doc.nextCounterFormatted("invoice")).toBe("INV-00011");
    doc.updateBookCounter("bill", { value: 0, format: "B-%I64i" });
    expect(doc.nextCounterFormatted("bill")).toBe("B-1");
    doc.updateBookCounter("job", { value: 4 });
    expect(doc.nextCounterFormatted("job")).toBe("5");
    expect(() => doc.updateBookCounter("customer", { value: -1 })).toThrow();
    expect(() => doc.updateBookCounter("customer", { value: 1.5 })).toThrow();
  });

  it("round-trips Security Editor fields: CUSIP/xcode, quote source, timezone, get quotes and display symbol", () => {
    const { doc } = fixture();
    const created = doc.createCommodity({
      space: "NASDAQ",
      id: "ACME",
      name: "Acme Corp",
      fraction: 100,
      cusip: "123456789",
      getQuotes: true,
      quoteSource: "yahoo_json",
      quoteTimezone: "America/New_York",
      displaySymbol: "ACME*",
    });
    expect(created).toMatchObject({
      cusip: "123456789",
      getQuotes: true,
      quoteSource: "yahoo_json",
      quoteTimezone: "America/New_York",
      displaySymbol: "ACME*",
    });
    const xml = doc.serialize();
    expect(xml).toContain("<cmdty:xcode>123456789</cmdty:xcode>");
    expect(xml).toContain("<cmdty:get_quotes/>");
    expect(xml).toContain("<cmdty:quote_source>yahoo_json</cmdty:quote_source>");
    expect(xml).toContain("<cmdty:quote_tz>America/New_York</cmdty:quote_tz>");
    expect(xml).toContain("<slot:key>user_symbol</slot:key>");
    expect(xml).toContain("ACME*");
    const reparsed = GncXmlDocument.parse(xml);
    expect(
      reparsed.commodities().find((c) => c.space === "NASDAQ" && c.id === "ACME"),
    ).toMatchObject({
      name: "Acme Corp",
      fraction: 100,
      cusip: "123456789",
      getQuotes: true,
      quoteSource: "yahoo_json",
      quoteTimezone: "America/New_York",
      displaySymbol: "ACME*",
    });
    const updated = reparsed.updateCommodity("NASDAQ", "ACME", {
      cusip: "987654321",
      getQuotes: false,
      quoteSource: null,
      quoteTimezone: null,
      displaySymbol: null,
    });
    expect(updated).toMatchObject({
      cusip: "987654321",
      getQuotes: false,
      quoteSource: null,
      quoteTimezone: null,
      displaySymbol: null,
    });
    const updatedXml = reparsed.serialize();
    const acmeBlock = updatedXml.slice(
      updatedXml.indexOf("<cmdty:space>NASDAQ</cmdty:space>"),
      updatedXml.indexOf(
        "</gnc:commodity>",
        updatedXml.indexOf("<cmdty:space>NASDAQ</cmdty:space>"),
      ),
    );
    expect(acmeBlock).not.toContain("cmdty:get_quotes");
    expect(acmeBlock).not.toContain("user_symbol");
    expect(acmeBlock).toContain("<cmdty:xcode>987654321</cmdty:xcode>");
  });

  it("adds GnuCash Trading account splits when Use Trading Accounts is enabled", () => {
    const { doc, bank, root } = fixture();
    const stock = doc.createAccount(
      { name: "ACME", type: "STOCK", parentGuid: root.guid, commodity: NASDAQ },
      newGuid(),
    );
    doc.updateBookOptions({ useTradingAccounts: true });
    const tx = doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-02-01 00:00:00 +0000",
        dateEntered: "2026-02-01 00:00:00 +0000",
        description: "Buy ACME",
        splits: [
          { accountGuid: bank.guid, value: money(-100000n, 100n) },
          {
            accountGuid: stock.guid,
            value: money(100000n, 100n),
            quantity: money(10n),
          },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    expect(tx.splits).toHaveLength(4);
    const byAccount = new Map(tx.splits.map((split) => [split.accountGuid, split]));
    const stockTrading = doc
      .accounts()
      .find(
        (account) =>
          account.type === "TRADING" && account.name === "ACME" && !account.placeholder,
      );
    const usdTrading = doc
      .accounts()
      .find(
        (account) =>
          account.type === "TRADING" && account.name === "USD" && !account.placeholder,
      );
    expect(stockTrading).toBeDefined();
    expect(usdTrading).toBeDefined();
    expect(byAccount.get(stockTrading!.guid)?.quantity).toEqual(money(-10n));
    expect(byAccount.get(stockTrading!.guid)?.value).toEqual(money(-100000n, 100n));
    expect(byAccount.get(usdTrading!.guid)?.quantity).toEqual(money(100000n, 100n));
    // Reparse preserves the Trading accounts/transaction unchanged.
    const reparsed = GncXmlDocument.parse(doc.serialize());
    expect(reparsed.transaction(tx.guid)?.splits).toHaveLength(4);
    // With the option off no extra splits are created.
    const { doc: plain, bank: bank2, root: root2 } = fixture();
    const stock2 = plain.createAccount(
      { name: "ACME", type: "STOCK", parentGuid: root2.guid, commodity: NASDAQ },
      newGuid(),
    );
    const tx2 = plain.postTransaction(
      {
        currency: USD,
        datePosted: "2026-02-01 00:00:00 +0000",
        dateEntered: "2026-02-01 00:00:00 +0000",
        description: "Buy ACME",
        splits: [
          { accountGuid: bank2.guid, value: money(-100000n, 100n) },
          {
            accountGuid: stock2.guid,
            value: money(100000n, 100n),
            quantity: money(10n),
          },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    expect(tx2.splits).toHaveLength(2);
  });

  it("applies Book Options default customer/vendor tax tables and GnuCash default budget option", () => {
    const { doc } = fixture();
    const taxTable = doc.createTaxTable(
      {
        name: "Default Tax",
        entries: [
          {
            accountGuid: doc.accounts().find((a) => a.type === "ROOT")!.guid,
            amount: money(5n),
            type: "PERCENT",
          },
        ],
      },
      newGuid(),
    );
    doc.updateBookOptions({
      defaultCustomerTaxTableGuid: taxTable.guid,
      defaultVendorTaxTableGuid: taxTable.guid,
    });
    const customer = doc.createCustomer({ name: "Acme", currency: USD }, newGuid());
    const explicitCustomer = doc.createCustomer(
      { name: "Plain", currency: USD, taxTableGuid: null },
      newGuid(),
    );
    const vendor = doc.createVendor({ name: "Supplier", currency: USD }, newGuid());
    expect(customer.taxTableGuid).toBe(taxTable.guid);
    expect(explicitCustomer.taxTableGuid).toBeNull();
    expect(vendor.taxTableGuid).toBe(taxTable.guid);

    const budget = doc.createBudget(
      {
        name: "2026",
        description: "",
        recurrence: {
          multiplier: 1,
          periodType: "year",
          start: "2026-01-01",
          weekendAdjust: "none",
        },
        periodCount: 1,
      },
      newGuid(),
    );
    doc.setDefaultBudget(budget.guid);
    expect(doc.defaultBudgetGuid()).toBe(budget.guid);
    const xml = doc.serialize();
    expect(xml).toContain("<slot:key>Budgeting</slot:key>");
    expect(xml).toContain("<slot:key>Default Budget</slot:key>");
    expect(GncXmlDocument.parse(xml).defaultBudgetGuid()).toBe(budget.guid);
  });

  it("supports billable bill entries, chargeback projects and pulling them into an invoice", () => {
    const { doc, root } = fixture();
    const expense = doc.createAccount(
      { name: "Travel", type: "EXPENSE", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const income = doc.createAccount(
      { name: "Reimbursements", type: "INCOME", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const vendor = doc.createVendor({ name: "Airline", currency: USD }, newGuid());
    const customer = doc.createCustomer({ name: "Client", currency: USD }, newGuid());
    const job = doc.createJob(
      {
        jobNumber: "J-1",
        name: "Project",
        ownerType: "gncCustomer",
        ownerGuid: customer.guid,
      },
      newGuid(),
    );
    const bill = doc.createBill(
      {
        vendorGuid: vendor.guid,
        billNumber: "B-1",
        dateOpened: "2026-03-01",
        currency: USD,
        chargebackOwnerType: "gncCustomer",
        chargebackOwnerGuid: customer.guid,
        chargeAmount: money(12500n, 100n),
      },
      newGuid(),
    );
    expect(bill).toMatchObject({
      chargebackOwnerType: "gncCustomer",
      chargebackOwnerGuid: customer.guid,
      chargeAmount: money(12500n, 100n),
    });
    const billable = doc.addBillEntry(
      {
        billGuid: bill.guid,
        date: "2026-03-01",
        description: "Flight",
        quantity: money(1n),
        unitPrice: money(12500n, 100n),
        expenseAccountGuid: expense.guid,
        billable: true,
        billToOwnerType: "gncCustomer",
        billToOwnerGuid: customer.guid,
      },
      newGuid(),
    );
    const nonBillable = doc.addBillEntry(
      {
        billGuid: bill.guid,
        date: "2026-03-01",
        description: "Snack",
        quantity: money(1n),
        unitPrice: money(500n, 100n),
        expenseAccountGuid: expense.guid,
      },
      newGuid(),
    );
    expect(billable).toMatchObject({
      billable: true,
      billToOwnerType: "gncCustomer",
      billToOwnerGuid: customer.guid,
      pulledInvoiceGuid: null,
    });
    expect(nonBillable.billable).toBe(false);
    const updated = doc.updateBillEntry(nonBillable.guid, {
      billable: true,
      billToOwnerType: "gncJob",
      billToOwnerGuid: job.guid,
    });
    expect(updated).toMatchObject({
      billable: true,
      billToOwnerType: "gncJob",
      billToOwnerGuid: job.guid,
    });
    expect(
      doc.billableBillEntries({ ownerType: "gncCustomer", ownerGuid: customer.guid }),
    ).toHaveLength(1);
    const invoice = doc.createInvoice(
      {
        customerGuid: customer.guid,
        invoiceNumber: "INV-1",
        dateOpened: "2026-03-02",
        currency: USD,
      },
      newGuid(),
    );
    const pulled = doc.pullBillableEntries(invoice.guid, [billable.guid], {
      incomeAccountGuid: income.guid,
    });
    expect(pulled.pulled).toHaveLength(1);
    expect(pulled.pulled[0]).toMatchObject({
      description: "Flight",
      incomeAccountGuid: income.guid,
      quantity: money(1n),
      unitPrice: money(12500n, 100n),
    });
    expect(
      doc.billEntries(bill.guid).find((e) => e.guid === billable.guid)
        ?.pulledInvoiceGuid,
    ).toBe(invoice.guid);
    expect(() => doc.pullBillableEntries(invoice.guid, [billable.guid])).toThrow(
      /already pulled/,
    );
    expect(() => doc.pullBillableEntries(invoice.guid, [updated.guid])).toThrow(
      /different customer\/job/,
    );
    expect(doc.bill(bill.guid)?.chargeAmount).toEqual(money(12500n, 100n));
    const xml = doc.serialize();
    expect(xml).toContain("<entry:billable>1</entry:billable>");
    expect(xml).toContain("<slot:key>saldima/billable-invoice</slot:key>");
    const reparsed = GncXmlDocument.parse(xml);
    expect(
      reparsed.billEntries(bill.guid).find((e) => e.guid === billable.guid)?.billable,
    ).toBe(true);
    expect(reparsed.bill(bill.guid)?.chargebackOwnerGuid).toBe(customer.guid);
  });

  it("scrubs FIFO lots, splits a cross-lot sale, posts capital gains and is idempotent", () => {
    const { doc, bank, root } = fixture();
    const stock = doc.createAccount(
      { name: "ACME", type: "STOCK", parentGuid: root.guid, commodity: NASDAQ },
      newGuid(),
    );
    const gain = doc.createAccount(
      { name: "Capital Gains", type: "INCOME", parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
    const buy = (date: string, value: Money, quantity: Money) =>
      doc.postTransaction(
        {
          currency: USD,
          datePosted: `${date} 10:00:00 +0000`,
          dateEntered: `${date} 10:00:00 +0000`,
          description: `Buy ${quantity.num}/${quantity.denom}`,
          splits: [
            { accountGuid: bank.guid, value: negateMoney(value) },
            { accountGuid: stock.guid, value, quantity },
          ],
        },
        { transaction: newGuid(), splits: [newGuid(), newGuid()] },
      );
    buy("2026-01-10", money(10000n, 100n), money(10n));
    buy("2026-02-10", money(12000n, 100n), money(10n));
    const sale = doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-03-10 10:00:00 +0000",
        dateEntered: "2026-03-10 10:00:00 +0000",
        description: "Sell 15 shares",
        splits: [
          { accountGuid: bank.guid, value: money(22500n, 100n) },
          {
            accountGuid: stock.guid,
            value: money(-22500n, 100n),
            quantity: money(-15n),
          },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    const gainAccount = gain.guid;
    const result = doc.scrubAccount(stock.guid, { gainAccountGuid: gainAccount });
    expect(result).toMatchObject({
      account_id: stock.guid,
      lots_created: 2,
      sales_linked: 1,
      splits_added: 1,
      gains_posted: 2,
      unlinked_sales: 0,
    });
    expect(equalsMoney(result.total_gain, money(6500n, 100n))).toBe(true);
    expect(result.created_lot_ids).toHaveLength(2);
    expect(result.created_transaction_ids).toHaveLength(2);
    const afterSale = doc.transaction(sale.guid);
    expect(afterSale?.splits).toHaveLength(3);
    const stockSplits =
      afterSale?.splits.filter((split) => split.accountGuid === stock.guid) ?? [];
    expect(stockSplits).toHaveLength(2);
    expect(stockSplits.every((split) => split.lotGuid !== null)).toBe(true);
    expect(
      equalsMoney(
        stockSplits.reduce((sum, split) => addMoney(sum, split.value), money(0n)),
        money(-22500n, 100n),
      ),
    ).toBe(true);
    expect(
      stockSplits.reduce((sum, split) => addMoney(sum, split.quantity), money(0n)),
    ).toEqual(money(-15n));
    const gainTxs = result.created_transaction_ids.map((guid) => doc.transaction(guid));
    expect(
      equalsMoney(
        gainTxs.reduce(
          (sum, tx) =>
            addMoney(
              sum,
              tx?.splits.find((split) => split.accountGuid === gain.guid)?.value ??
                money(0n),
            ),
          money(0n),
        ),
        money(-6500n, 100n),
      ),
    ).toBe(true);
    const xml = doc.serialize();
    const reparsed = GncXmlDocument.parse(xml);
    expect(
      reparsed
        .transaction(sale.guid)
        ?.splits.filter((s) => s.accountGuid === stock.guid),
    ).toHaveLength(2);
    const again = reparsed.scrubAccount(stock.guid, { gainAccountGuid: gain.guid });
    expect(again).toMatchObject({
      lots_created: 0,
      sales_linked: 0,
      gains_posted: 0,
      total_gain: expect.anything(),
    });
  });
});
