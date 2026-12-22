// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { equalsMoney, money } from "./money.ts";
import { newGuid } from "./new-guid.ts";
import { GncXmlDocument } from "./xml-document.ts";
import { writeGnuCashXml } from "./xml-writer.ts";

const USD = { space: "CURRENCY", id: "USD" };

function fixture() {
  const document = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "c".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = document.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("missing root");
  const account = (name: string, type: string) =>
    document.createAccount(
      { name, type, parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
  const income = account("Sales", "INCOME");
  const expense = account("Supplies", "EXPENSE");
  const customer = document.createCustomer(
    { name: "Round 8 Client", currency: USD },
    newGuid(),
  );
  const vendor = document.createVendor(
    { name: "Round 8 Vendor", currency: USD },
    newGuid(),
  );
  return { document, income, expense, customer, vendor };
}

describe("GnuCash release parity round 8 engine", () => {
  it("round-trips invoice/bill document links, active state, chargeback and line fields", () => {
    const { document, income, expense, customer, vendor } = fixture();
    const invoice = document.createInvoice(
      {
        customerGuid: customer.guid,
        invoiceNumber: "R8-INV-1",
        dateOpened: "2026-04-01",
        currency: USD,
        active: false,
        docLink: "https://example.test/invoice-1.pdf",
        chargebackOwnerType: "gncCustomer",
        chargebackOwnerGuid: customer.guid,
        chargeAmount: money(1250n, 100n),
      },
      newGuid(),
    );
    expect(invoice).toMatchObject({
      active: false,
      docLink: "https://example.test/invoice-1.pdf",
      chargebackOwnerType: "gncCustomer",
      chargebackOwnerGuid: customer.guid,
      chargeAmount: money(1250n, 100n),
    });
    const invoiceLine = document.addInvoiceEntry(
      {
        invoiceGuid: invoice.guid,
        date: "2026-04-01",
        description: "Consulting",
        action: "Hours",
        notes: "April retainer",
        quantity: money(1n),
        unitPrice: money(10000n, 100n),
        incomeAccountGuid: income.guid,
      },
      newGuid(),
    );
    expect(invoiceLine).toMatchObject({
      action: "Hours",
      notes: "April retainer",
    });

    const bill = document.createBill(
      {
        vendorGuid: vendor.guid,
        billNumber: "R8-BILL-1",
        dateOpened: "2026-04-02",
        currency: USD,
        active: false,
        docLink: "receipts/bill-scan.jpg",
      },
      newGuid(),
    );
    expect(bill).toMatchObject({
      active: false,
      docLink: "receipts/bill-scan.jpg",
    });
    const billLine = document.addBillEntry(
      {
        billGuid: bill.guid,
        date: "2026-04-02",
        description: "Paper",
        action: "Buy",
        notes: "Office supplies",
        quantity: money(1n),
        unitPrice: money(2500n, 100n),
        expenseAccountGuid: expense.guid,
        paymentType: "CASH",
      },
      newGuid(),
    );
    expect(billLine).toMatchObject({
      action: "Buy",
      notes: "Office supplies",
      paymentType: "CASH",
    });

    const xml = document.serialize();
    expect(xml).toContain("<slot:key>assoc_uri</slot:key>");
    expect(xml).toContain(
      '<slot:value type="string">https://example.test/invoice-1.pdf</slot:value>',
    );
    expect(xml).toContain("<entry:action>Hours</entry:action>");
    expect(xml).toContain("<entry:notes>April retainer</entry:notes>");
    expect(xml).toContain("<entry:b-pay>CASH</entry:b-pay>");
    expect(xml).toContain("<invoice:active>0</invoice:active>");

    const reparsed = GncXmlDocument.parse(xml);
    expect(reparsed.invoice(invoice.guid)).toMatchObject({
      active: false,
      docLink: "https://example.test/invoice-1.pdf",
      chargebackOwnerGuid: customer.guid,
      chargeAmount: money(1250n, 100n),
    });
    expect(reparsed.invoiceEntries(invoice.guid)[0]).toMatchObject({
      action: "Hours",
      notes: "April retainer",
    });
    expect(reparsed.bill(bill.guid)).toMatchObject({
      active: false,
      docLink: "receipts/bill-scan.jpg",
    });
    expect(reparsed.billEntries(bill.guid)[0]).toMatchObject({
      action: "Buy",
      notes: "Office supplies",
      paymentType: "CASH",
    });

    const updatedInvoice = reparsed.updateInvoice(invoice.guid, {
      active: true,
      docLink: null,
    });
    expect(updatedInvoice).toMatchObject({ active: true, docLink: null });
    const updatedLine = reparsed.updateInvoiceEntry(invoiceLine.guid, {
      action: "Services",
      notes: "",
    });
    expect(updatedLine).toMatchObject({ action: "Services", notes: "" });
    const updatedBill = reparsed.updateBill(bill.guid, {
      active: true,
      docLink: "file:///tmp/bill.pdf",
    });
    expect(updatedBill).toMatchObject({
      active: true,
      docLink: "file:///tmp/bill.pdf",
    });
    const updatedBillLine = reparsed.updateBillEntry(billLine.guid, {
      action: "Purchase",
      notes: "Updated note",
      paymentType: "CARD",
    });
    expect(updatedBillLine).toMatchObject({
      action: "Purchase",
      notes: "Updated note",
      paymentType: "CARD",
    });
    expect(
      reparsed.updateBillEntry(billLine.guid, { paymentType: null }),
    ).toMatchObject({
      paymentType: null,
    });
  });

  it("round-trips a GnuCash job rate in the real job-rate KVP slot", () => {
    const { document, customer } = fixture();
    const job = document.createJob(
      {
        jobNumber: "R8-JOB-1",
        name: "Website build",
        reference: "PO-8",
        ownerGuid: customer.guid,
        ownerType: "gncCustomer",
        rate: money(12550n, 100n),
      },
      newGuid(),
    );
    expect(equalsMoney(job.rate, money(12550n, 100n))).toBe(true);

    const xml = document.serialize();
    expect(xml).toContain("<slot:key>job-rate</slot:key>");
    expect(xml).toContain('<slot:value type="numeric">12550/100</slot:value>');

    const reparsed = GncXmlDocument.parse(xml);
    const loaded = reparsed.job(job.guid);
    expect(loaded).toBeDefined();
    expect(equalsMoney(loaded?.rate ?? money(0n), money(12550n, 100n))).toBe(true);

    const updated = reparsed.updateJob(job.guid, { rate: money(20000n, 100n) });
    expect(equalsMoney(updated.rate, money(20000n, 100n))).toBe(true);
    expect(reparsed.updateJob(job.guid, { rate: money(0n) }).rate).toEqual(money(0n));
    expect(reparsed.serialize()).not.toContain("<slot:key>job-rate</slot:key>");
  });
});
