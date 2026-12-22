// SPDX-License-Identifier: AGPL-3.0-only

import {
  equalsMoney,
  GncXmlDocument,
  guidFrom,
  money,
  serializeAccountTreeCsv,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  importAccountsCsv,
  importCustomersVendorsCsv,
  importPricesCsv,
} from "./csv-imports.ts";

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

function guidSource() {
  let next = 1;
  return () => {
    const guid = guidFrom(next.toString(16).padStart(32, "0"));
    next += 1;
    return guid;
  };
}

describe("GnuCash CSV import assistants", () => {
  it("round-trips GnuCash's account-tree CSV export into a blank book additively", () => {
    const { document: source, root } = blankBook();
    const assets = source.createAccount(
      {
        name: "Assets",
        type: "ASSET",
        parentGuid: root.guid,
        commodity: USD,
        code: "1000",
        hidden: true,
        placeholder: true,
        color: "#123456",
        notes: "Group",
      },
      guidFrom("1".repeat(32)),
    );
    source.createAccount(
      {
        name: "Checking",
        type: "BANK",
        parentGuid: assets.guid,
        commodity: USD,
        code: "1010",
        description: "Main bank",
        taxRelated: true,
      },
      guidFrom("2".repeat(32)),
    );
    const csv = serializeAccountTreeCsv(source.accounts());
    const { document: target, root: targetRoot } = blankBook();
    const result = importAccountsCsv(target, csv, {
      nextGuid: guidSource(),
      defaultCurrency: "USD",
    });
    expect(result.skipped_rows).toEqual([]);
    expect(result.created.map((item) => item.path)).toEqual([
      "Assets",
      "Assets:Checking",
    ]);
    const importedAssets = target
      .accounts()
      .find((account) => (account.parentGuid ?? null) === targetRoot.guid);
    expect(importedAssets).toMatchObject({
      name: "Assets",
      type: "ASSET",
      code: "1000",
      hidden: true,
      placeholder: true,
      color: "#123456",
      notes: "Group",
    });
    const checking = target.accounts().find((account) => account.name === "Checking");
    expect(checking).toMatchObject({
      type: "BANK",
      code: "1010",
      description: "Main bank",
      taxRelated: true,
      parentGuid: importedAssets?.guid,
    });
    const again = importAccountsCsv(target, csv, {
      nextGuid: guidSource(),
      defaultCurrency: "USD",
    });
    expect(again.created).toEqual([]);
    expect(again.skipped_existing).toEqual(["Assets", "Assets:Checking"]);
    const bad = importAccountsCsv(
      target,
      "Type,Full Account Name,Account Name\nBANK,Missing:Child,Child\nWAT,Assets:Odd,Odd\n",
      { nextGuid: guidSource() },
    );
    expect(bad.skipped_rows).toEqual([
      { line: 2, reason: 'parent account "Missing" not found' },
      { line: 3, reason: 'unknown account type "WAT"' },
    ]);
  });

  it("imports prices from CSV with commodity creation and duplicate skipping", () => {
    const { document } = blankBook();
    const csv = [
      "Date,Namespace,Symbol,Currency,Price,Type,Source",
      "2026-01-31,NASDAQ,ACME,USD,123.45,last,user:price-import",
      "2026-01-31,NASDAQ,ACME,USD,123.45,last,user:price-import",
      "2026-02-28,NASDAQ,ACME,USD,130.00,last,user:price-import",
    ].join("\n");
    const ids = guidSource();
    const result = importPricesCsv(document, csv, { nextGuid: ids });
    expect(result.created).toHaveLength(2);
    expect(result.skipped_duplicates).toBe(1);
    expect(result.created[0]).toMatchObject({
      commodity: "NASDAQ:ACME",
      currency: "CURRENCY:USD",
      date: "2026-01-31",
      price: "123.45",
    });
    expect(
      document
        .commodities()
        .some((item) => item.space === "NASDAQ" && item.id === "ACME"),
    ).toBe(true);
    const bad = importPricesCsv(
      document,
      "Date,Symbol,Price\nnot-a-date,ACME,10\n2026-01-01,ACME,-5\n2026-01-01,,10\n",
      { nextGuid: guidSource() },
    );
    expect(bad.created).toEqual([]);
    expect(bad.skipped_rows.map((row) => row.line)).toEqual([2, 3, 4]);
    expect(() => importPricesCsv(document, "Date,Symbol\n2026-01-01,ACME")).toThrow(
      /needs Date/,
    );
  });

  it("imports customers and vendors from CSV, resolving terms and tax tables and skipping duplicates", () => {
    const { document } = blankBook();
    const term = document.createBillTerm(
      { name: "Net 30", dueDays: 30 },
      guidFrom("a".repeat(32)),
    );
    const taxAccount = document.createAccount(
      { name: "Tax", type: "LIABILITY", parentGuid: null, commodity: USD },
      guidFrom("b".repeat(32)),
    );
    const taxTable = document.createTaxTable(
      {
        name: "Sales 7%",
        entries: [{ accountGuid: taxAccount.guid, amount: money(7n), type: "PERCENT" }],
      },
      guidFrom("c".repeat(32)),
    );
    const customerCsv = [
      "Id,Name,Currency,Active,Email,Phone,Address Name,Address Line 1,Shipping Address Line 1,Terms,Tax Included,Tax Table,Tax Override,Discount,Credit Limit,Notes",
      "C1,Acme Co,USD,true,a@example.test,555-1,HQ,1 Main St,Dock 2,Net 30,NO,Sales 7%,true,5,1000.00,VIP",
    ].join("\n");
    const customers = importCustomersVendorsCsv(document, "customer", customerCsv, {
      nextGuid: guidSource(),
      defaultCurrency: "USD",
    });
    expect(customers.skipped_rows).toEqual([]);
    const customer = document.customers()[0];
    expect(customer).toMatchObject({
      name: "Acme Co",
      customerNumber: "C1",
      email: "a@example.test",
      phone: "555-1",
      addressName: "HQ",
      addressLine1: "1 Main St",
      shippingAddressLine1: "Dock 2",
      termsGuid: term.guid,
      taxIncluded: "NO",
      taxTableGuid: taxTable.guid,
      taxOverride: true,
      active: true,
    });
    expect(customer?.discount.num).toBe(5n);
    expect(equalsMoney(customer?.creditLimit ?? money(0n), money(1000n))).toBe(true);
    const again = importCustomersVendorsCsv(document, "customer", customerCsv, {
      nextGuid: guidSource(),
      defaultCurrency: "USD",
    });
    expect(again.created).toEqual([]);
    expect(again.skipped_existing).toEqual(["C1"]);

    const vendorCsv = [
      "Vendor Number,Vendor Name,Currency,Active,Email,Terms,Tax Table",
      "V1,Supply Inc,USD,false,s@example.test,Net 30,Sales 7%",
      "V2,Bad Terms,USD,true,,Missing,,",
    ].join("\n");
    const vendors = importCustomersVendorsCsv(document, "vendor", vendorCsv, {
      nextGuid: guidSource(),
      defaultCurrency: "USD",
    });
    expect(vendors.created).toHaveLength(1);
    expect(vendors.skipped_rows).toEqual([{ line: 3, reason: "unknown billing term" }]);
    expect(document.vendors()[0]).toMatchObject({
      name: "Supply Inc",
      vendorNumber: "V1",
      active: false,
      termsGuid: term.guid,
      taxTableGuid: taxTable.guid,
    });
    expect(() =>
      importCustomersVendorsCsv(document, "vendor", "Id,Email\n1,x"),
    ).toThrow(/needs a Name/);
  });
});
