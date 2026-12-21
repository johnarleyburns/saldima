// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { guidFrom } from "./guid.ts";
import { money } from "./money.ts";
import { GncXmlDocument } from "./xml-document.ts";

const guid = (char: string) => guidFrom(char.repeat(32));
const USD = { space: "CURRENCY", id: "USD" };

async function fidelityDocument(): Promise<GncXmlDocument> {
  const bytes = await readFile(
    new URL("../../../fixtures/books/sqlite-fidelity.gnucash", import.meta.url),
  );
  return GncXmlDocument.parse(gunzipSync(bytes).toString("utf8"));
}

describe("draft invoice and bill editing", () => {
  it("updates draft invoice headers and lines and preserves them through XML round-trip", async () => {
    const doc = await fidelityDocument();
    const customer = doc.customers()[0];
    const income = doc
      .accounts()
      .find((account) => account.type === "INCOME" && !account.placeholder);
    if (!customer || !income) throw new Error("fixture missing business data");
    const secondCustomer = doc.createCustomer(
      { name: "Second Client", currency: USD },
      guid("a"),
    );
    const invoiceId = guid("b");
    doc.createInvoice(
      {
        customerGuid: customer.guid,
        invoiceNumber: "DRAFT-1",
        dateOpened: "2026-01-01",
        termsGuid: doc.billTerms()[0]?.guid ?? null,
        billingId: "OLD-PO",
        currency: USD,
      },
      invoiceId,
    );
    const line = doc.addInvoiceEntry(
      {
        invoiceGuid: invoiceId,
        date: "2026-01-01",
        description: "Old line",
        quantity: money(1n),
        unitPrice: money(100n),
        incomeAccountGuid: income.guid,
      },
      guid("c"),
    );

    const updated = doc.updateInvoice(invoiceId, {
      invoiceNumber: "DRAFT-2",
      customerGuid: secondCustomer.guid,
      dateOpened: "2026-01-05",
      notes: "Updated notes",
      termsGuid: null,
      billingId: "NEW-PO",
    });
    expect(updated).toMatchObject({
      guid: invoiceId,
      invoiceNumber: "DRAFT-2",
      customerGuid: secondCustomer.guid,
      dateOpened: "2026-01-05",
      notes: "Updated notes",
      termsGuid: null,
      billingId: "NEW-PO",
    });

    const updatedLine = doc.updateInvoiceEntry(line.guid, {
      date: "2026-01-06",
      description: "New line",
      quantity: money(2n),
      unitPrice: money(50n),
      discount: money(10n),
      discountType: "PERCENT",
      discountHow: "POSTTAX",
      taxable: true,
      taxIncluded: false,
      taxTableGuid: "tt-1",
    });
    expect(updatedLine).toMatchObject({
      guid: line.guid,
      date: "2026-01-06",
      description: "New line",
      quantity: { num: 2n, denom: 1n },
      unitPrice: { num: 50n, denom: 1n },
      discount: { num: 10n, denom: 1n },
      discountType: "PERCENT",
      discountHow: "POSTTAX",
      taxable: true,
      taxIncluded: false,
      taxTableGuid: "tt-1",
    });
    doc.updateInvoiceEntry(line.guid, { taxTableGuid: null, discount: money(0n) });
    expect(doc.invoiceEntries(invoiceId)[0]?.taxTableGuid).toBeNull();
    doc.updateInvoiceEntry(line.guid, {
      taxTableGuid: "tt-1",
      discount: money(10n),
      taxable: true,
    });

    const termsGuid = doc.billTerms()[0]?.guid;
    if (termsGuid) {
      expect(doc.updateInvoice(invoiceId, { termsGuid }).termsGuid).toBe(termsGuid);
    }
    const reparsed = GncXmlDocument.parse(doc.serialize());
    expect(reparsed.invoice(invoiceId)).toMatchObject({
      invoiceNumber: "DRAFT-2",
      customerGuid: secondCustomer.guid,
      dateOpened: "2026-01-05",
      notes: "Updated notes",
      termsGuid: termsGuid ?? null,
      billingId: "NEW-PO",
    });
    expect(reparsed.invoiceEntries(invoiceId)[0]).toMatchObject({
      description: "New line",
      date: "2026-01-06",
      quantity: { num: 2n, denom: 1n },
      unitPrice: { num: 50n, denom: 1n },
      discount: { num: 10n, denom: 1n },
      discountType: "PERCENT",
      discountHow: "POSTTAX",
      taxable: true,
      taxTableGuid: "tt-1",
    });
  });

  it("updates draft bill headers and lines and rejects posted or unknown edits", async () => {
    const doc = await fidelityDocument();
    const vendor = doc.vendors()[0];
    const expense = doc
      .accounts()
      .find((account) => account.type === "EXPENSE" && !account.placeholder);
    if (!vendor || !expense) throw new Error("fixture missing business data");
    const secondVendor = doc.createVendor(
      { name: "Second Vendor", currency: USD },
      guid("d"),
    );
    const billId = guid("e");
    doc.createBill(
      {
        vendorGuid: vendor.guid,
        billNumber: "BILL-D1",
        dateOpened: "2026-02-01",
        currency: USD,
      },
      billId,
    );
    const line = doc.addBillEntry(
      {
        billGuid: billId,
        date: "2026-02-01",
        description: "Old expense",
        quantity: money(1n),
        unitPrice: money(20n),
        expenseAccountGuid: expense.guid,
      },
      guid("f"),
    );
    expect(
      doc.updateBill(billId, {
        billNumber: "BILL-D2",
        vendorGuid: secondVendor.guid,
        dateOpened: "2026-02-02",
        notes: "Bill notes",
        billingId: "VPO-1",
      }),
    ).toMatchObject({
      billNumber: "BILL-D2",
      vendorGuid: secondVendor.guid,
      dateOpened: "2026-02-02",
      notes: "Bill notes",
      billingId: "VPO-1",
    });
    expect(
      doc.updateBillEntry(line.guid, {
        date: "2026-02-03",
        description: "New expense",
        quantity: money(3n),
        unitPrice: money(10n),
        discount: money(5n),
        discountType: "AMOUNT",
        discountHow: "PRETAX",
        taxable: true,
        taxIncluded: true,
        taxTableGuid: "tt-2",
      }),
    ).toMatchObject({
      date: "2026-02-03",
      description: "New expense",
      quantity: { num: 3n, denom: 1n },
      unitPrice: { num: 10n, denom: 1n },
      discount: { num: 5n, denom: 1n },
      discountType: "AMOUNT",
      discountHow: "PRETAX",
      taxable: true,
      taxIncluded: true,
      taxTableGuid: "tt-2",
    });

    const receivable = doc
      .accounts()
      .find((account) => account.type === "ASSET" || account.type === "BANK");
    if (!receivable) throw new Error("fixture missing receivable account");
    doc.markInvoicePosted(billId, "2026-02-04", guid("1"), receivable.guid, {
      lotGuid: guid("2"),
    });
    expect(() => doc.updateBill(billId, { notes: "late" })).toThrow(/posted bill/);
    expect(() => doc.updateBillEntry(line.guid, { description: "late" })).toThrow(
      /posted bill/,
    );
    expect(() => doc.updateBill(guid("3"), { notes: "missing" })).toThrow(
      /unknown bill/,
    );
    expect(() => doc.updateBillEntry(guid("3"), { description: "missing" })).toThrow(
      /unknown bill line/,
    );
  });

  it("rejects invoice edits after posting and unknown ids", async () => {
    const doc = await fidelityDocument();
    const customer = doc.customers()[0];
    const income = doc
      .accounts()
      .find((account) => account.type === "INCOME" && !account.placeholder);
    const receivable = doc
      .accounts()
      .find((account) => account.type === "ASSET" || account.type === "BANK");
    if (!customer || !income || !receivable) throw new Error("fixture missing data");
    const invoiceId = guid("4");
    doc.createInvoice(
      {
        customerGuid: customer.guid,
        invoiceNumber: "POST-1",
        dateOpened: "2026-03-01",
        currency: USD,
      },
      invoiceId,
    );
    const line = doc.addInvoiceEntry(
      {
        invoiceGuid: invoiceId,
        date: "2026-03-01",
        description: "Line",
        quantity: money(1n),
        unitPrice: money(10n),
        incomeAccountGuid: income.guid,
      },
      guid("5"),
    );
    doc.markInvoicePosted(invoiceId, "2026-03-02", guid("6"), receivable.guid, {
      lotGuid: guid("7"),
    });
    expect(() => doc.updateInvoice(invoiceId, { notes: "late" })).toThrow(
      /posted invoice/,
    );
    expect(() => doc.updateInvoiceEntry(line.guid, { description: "late" })).toThrow(
      /posted invoice/,
    );
    expect(() => doc.updateInvoice(guid("8"), { notes: "missing" })).toThrow(
      /unknown invoice/,
    );
    expect(() => doc.updateInvoiceEntry(guid("8"), { description: "missing" })).toThrow(
      /unknown invoice line/,
    );
  });
});
