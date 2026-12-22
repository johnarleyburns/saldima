// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { importBillsInvoicesCsv } from "./business-csv-import.ts";

const USD = { space: "CURRENCY", id: "USD" };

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
  const make = (name: string, type: string) =>
    doc.createAccount({ name, type, parentGuid: root.guid, commodity: USD }, newGuid());
  const sales = make("Sales", "INCOME");
  const office = make("Office", "EXPENSE");
  const customer = doc.createCustomer({ name: "Acme", currency: USD }, newGuid());
  const vendor = doc.createVendor({ name: "Supply Co", currency: USD }, newGuid());
  const taxTable = doc.createTaxTable(
    {
      name: "GST 5%",
      entries: [
        { accountGuid: root.guid, amount: { num: 5n, denom: 1n }, type: "PERCENT" },
      ],
    },
    newGuid(),
  );
  return { doc, customer, vendor, sales, office, taxTable };
}

describe("Import Bills and Invoices from CSV", () => {
  it("imports draft invoices and bills with multiple lines, owners, terms and tax fields", () => {
    const { doc, customer, vendor, sales, office, taxTable } = fixture();
    const csv = `Type,Number,Date Opened,Owner,Currency,Billing ID,Notes,Line Date,Description,Quantity,Unit Price,Account,Taxable,Tax Included,Tax Table
Invoice,INV-CSV-1,2026-03-01,Acme,USD,PO-9,Imported invoice,2026-03-01,Consulting,2,150.00,Sales,YES,NO,GST 5%
Invoice,INV-CSV-1,,,,,,2026-03-01,Support,1,50.00,Sales,NO,NO,
Bill,BILL-CSV-1,2026-03-02,Supply Co,USD,,Imported bill,2026-03-02,Pens,5,2.00,Office,YES,NO,GST 5%
`;
    const result = importBillsInvoicesCsv(doc, csv, { defaultCurrency: "USD" });
    expect(result.created).toHaveLength(2);
    expect(result.created[0]).toMatchObject({
      document_type: "invoice",
      number: "INV-CSV-1",
      lines: 2,
    });
    const invoice = doc.invoices().find((item) => item.invoiceNumber === "INV-CSV-1");
    expect(invoice).toMatchObject({
      customerGuid: customer.guid,
      billingId: "PO-9",
      notes: "Imported invoice",
    });
    const lines = doc.invoiceEntries(invoice!.guid);
    expect(lines).toHaveLength(2);
    const consulting = lines.find((line) => line.description === "Consulting");
    const support = lines.find((line) => line.description === "Support");
    expect(consulting).toMatchObject({
      description: "Consulting",
      incomeAccountGuid: sales.guid,
      taxable: true,
      taxTableGuid: taxTable.guid,
    });
    expect(support).toMatchObject({ description: "Support", taxable: false });
    expect(support?.taxTableGuid).toBeNull();
    expect(result.created[1]).toMatchObject({
      document_type: "bill",
      number: "BILL-CSV-1",
      lines: 1,
    });
    const bill = doc.bills().find((item) => item.billNumber === "BILL-CSV-1");
    expect(bill).toMatchObject({ vendorGuid: vendor.guid, notes: "Imported bill" });
    expect(doc.billEntries(bill!.guid)[0]).toMatchObject({
      description: "Pens",
      expenseAccountGuid: office.guid,
      taxable: true,
      taxTableGuid: taxTable.guid,
    });
    expect(doc.serialize()).toContain("INV-CSV-1");
  });

  it("reports bad rows without partially importing a document and skips duplicate numbers", () => {
    const { doc } = fixture();
    const csv = `Type,Number,Date Opened,Owner,Description,Quantity,Unit Price,Account
Invoice,INV-OK,2026-03-01,Acme,Good line,1,10.00,Sales
Invoice,INV-BAD,2026-03-01,Nobody,Bad owner,1,10.00,Sales
Invoice,INV-BAD2,2026-03-01,Acme,Bad account,1,10.00,Missing
Invoice,INV-OK,2026-03-05,Acme,Duplicate number,1,5.00,Sales
`;
    const result = importBillsInvoicesCsv(doc, csv, { defaultCurrency: "USD" });
    expect(result.created).toEqual([
      expect.objectContaining({ document_type: "invoice", number: "INV-OK", lines: 2 }),
    ]);
    expect(result.skipped_rows).toHaveLength(2);
    expect(doc.invoices()).toHaveLength(1);
    expect(doc.invoices()[0]?.invoiceNumber).toBe("INV-OK");
    const reimport = importBillsInvoicesCsv(doc, csv, { defaultCurrency: "USD" });
    expect(reimport.created).toEqual([]);
    expect(reimport.skipped_rows.some((row) => /already exists/.test(row.reason))).toBe(
      true,
    );
    expect(doc.invoices()).toHaveLength(1);
  });
});
