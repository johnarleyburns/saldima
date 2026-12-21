// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  toolAddBillLine,
  toolAddInvoiceLine,
  toolCreateBill,
  toolCreateBillTerm,
  toolCreateCustomer,
  toolCreateInvoice,
  toolCreateVendor,
  toolPostInvoice,
  toolUpdateBill,
  toolUpdateBillLine,
  toolUpdateInvoice,
  toolUpdateInvoiceLine,
} from "./mcp-write-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };

function fixture() {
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
  const make = (name: string, type: string) =>
    document.createAccount(
      { name, type, parentGuid: root.guid, commodity: USD },
      newGuid(),
    );
  const bank = make("Checking", "BANK");
  const sales = make("Sales", "INCOME");
  const rent = make("Rent", "EXPENSE");
  const ar = make("Accounts Receivable", "RECEIVABLE");
  const customer = toolCreateCustomer(document, "USD", { name: "Acme" });
  const secondCustomer = toolCreateCustomer(document, "USD", { name: "Beta" });
  const vendor = toolCreateVendor(document, "USD", { name: "Landlord" });
  const secondVendor = toolCreateVendor(document, "USD", { name: "Utility Co" });
  const term = toolCreateBillTerm(document, {
    name: "Net 15",
    due_days: 15,
  });
  const invoice = toolCreateInvoice(document, "USD", {
    customer_id: customer.customer_id,
    invoice_number: "INV-D",
    date_opened: "2026-01-01",
  });
  const invoiceLine = toolAddInvoiceLine(document, {
    invoice_id: invoice.invoice_id,
    date: "2026-01-01",
    description: "Old line",
    quantity: "1",
    unit_price: "50.00",
    income_account_id: sales.guid,
  });
  const bill = toolCreateBill(document, "USD", {
    vendor_id: vendor.vendor_id,
    bill_number: "BILL-D",
    date_opened: "2026-01-01",
  });
  const billLine = toolAddBillLine(document, {
    bill_id: bill.bill_id,
    date: "2026-01-01",
    description: "Old bill line",
    quantity: "1",
    unit_price: "30.00",
    expense_account_id: rent.guid,
  });
  return {
    document,
    bankGuid: bank.guid,
    salesGuid: sales.guid,
    rentGuid: rent.guid,
    receivableGuid: ar.guid,
    customerId: customer.customer_id,
    secondCustomerId: secondCustomer.customer_id,
    vendorId: vendor.vendor_id,
    secondVendorId: secondVendor.vendor_id,
    termId: term.billing_term_id,
    invoiceId: invoice.invoice_id,
    invoiceLineId: invoiceLine.line_id,
    billId: bill.bill_id,
    billLineId: billLine.line_id,
  };
}

describe("MCP draft invoice and bill editing tools", () => {
  it("updates draft invoice headers and lines with validation", () => {
    const data = fixture();
    const updated = toolUpdateInvoice(data.document, {
      invoice_id: data.invoiceId,
      invoice_number: "INV-D2",
      customer_id: data.secondCustomerId,
      date_opened: "2026-01-05",
      notes: "Updated",
      terms_id: data.termId,
      billing_id: "PO-9",
    });
    expect(updated).toMatchObject({
      invoice_number: "INV-D2",
      customer_id: data.secondCustomerId,
      date_opened: "2026-01-05",
      notes: "Updated",
      terms_id: data.termId,
      billing_id: "PO-9",
    });
    expect(
      toolUpdateInvoice(data.document, {
        invoice_id: data.invoiceId,
        terms_id: null,
      }).terms_id,
    ).toBeNull();

    const line = toolUpdateInvoiceLine(data.document, {
      invoice_id: data.invoiceId,
      line_id: data.invoiceLineId,
      date: "2026-01-06",
      description: "New line",
      quantity: "2",
      unit_price: "25.00",
      income_account_id: data.salesGuid,
    });
    expect(line).toMatchObject({
      line_id: data.invoiceLineId,
      description: "New line",
      quantity: "2",
      unit_price: "25.00",
      amount: "50.00",
    });

    expect(() =>
      toolUpdateInvoice(data.document, { invoice_id: data.invoiceId }),
    ).toThrow(/at least one field/);
    expect(() =>
      toolUpdateInvoice(data.document, {
        invoice_id: data.invoiceId,
        invoice_number: " ",
      }),
    ).toThrow(/invoice number/);
    expect(() =>
      toolUpdateInvoice(data.document, {
        invoice_id: data.invoiceId,
        customer_id: "f".repeat(32),
      }),
    ).toThrow(/unknown customer_id/);
    expect(() =>
      toolUpdateInvoice(data.document, {
        invoice_id: data.invoiceId,
        date_opened: "bad",
      }),
    ).toThrow(/YYYY-MM-DD/);
    expect(() =>
      toolUpdateInvoice(data.document, {
        invoice_id: data.invoiceId,
        terms_id: "f".repeat(32),
      }),
    ).toThrow(/billing term/);
    expect(() =>
      toolUpdateInvoice(data.document, { invoice_id: "f".repeat(32), notes: "x" }),
    ).toThrow(/unknown invoice_id/);

    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: data.invoiceLineId,
      }),
    ).toThrow(/at least one field/);
    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: data.invoiceLineId,
        quantity: "0",
      }),
    ).toThrow(/must not be zero/);
    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: data.invoiceLineId,
        unit_price: "0",
      }),
    ).toThrow(/must not be zero/);
    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: data.invoiceLineId,
        bottle: "x",
      } as never),
    ).toThrow(/at least one field/);
    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: data.invoiceLineId,
        description: " ",
      }),
    ).toThrow(/description/);
    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: data.invoiceLineId,
        date: "bad",
      }),
    ).toThrow(/YYYY-MM-DD/);
    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: data.invoiceLineId,
        income_account_id: data.rentGuid,
      }),
    ).toThrow(/income account/);
    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: "f".repeat(32),
        description: "x",
      }),
    ).toThrow(/unknown invoice line/);
    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: "f".repeat(32),
        line_id: data.invoiceLineId,
        description: "x",
      }),
    ).toThrow(/unknown invoice_id/);

    toolPostInvoice(
      data.document,
      {
        invoice_id: data.invoiceId,
        receivable_account_id: data.receivableGuid,
        posted_date: "2026-01-10",
      },
      "USD",
    );
    expect(() =>
      toolUpdateInvoice(data.document, { invoice_id: data.invoiceId, notes: "x" }),
    ).toThrow(/posted invoice/);
    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: data.invoiceLineId,
        description: "x",
      }),
    ).toThrow(/posted invoice/);
  });

  it("updates draft bill headers and lines with validation", () => {
    const data = fixture();
    expect(
      toolUpdateBill(data.document, {
        bill_id: data.billId,
        bill_number: "BILL-D2",
        vendor_id: data.secondVendorId,
        date_opened: "2026-02-02",
        notes: "Bill notes",
        terms_id: data.termId,
        billing_id: "VPO-2",
      }),
    ).toMatchObject({
      bill_number: "BILL-D2",
      vendor_id: data.secondVendorId,
      date_opened: "2026-02-02",
      notes: "Bill notes",
      terms_id: data.termId,
      billing_id: "VPO-2",
    });
    expect(
      toolUpdateBill(data.document, {
        bill_id: data.billId,
        terms_id: null,
      }).terms_id,
    ).toBeNull();
    expect(
      toolUpdateBillLine(data.document, {
        bill_id: data.billId,
        line_id: data.billLineId,
        date: "2026-02-03",
        description: "New bill line",
        quantity: "3",
        unit_price: "10.00",
        expense_account_id: data.rentGuid,
      }),
    ).toMatchObject({
      line_id: data.billLineId,
      description: "New bill line",
      quantity: "3",
      unit_price: "10.00",
      amount: "30.00",
    });

    expect(() => toolUpdateBill(data.document, { bill_id: data.billId })).toThrow(
      /at least one field/,
    );
    expect(() =>
      toolUpdateBill(data.document, { bill_id: data.billId, bill_number: " " }),
    ).toThrow(/bill number/);
    expect(() =>
      toolUpdateBill(data.document, {
        bill_id: data.billId,
        vendor_id: "f".repeat(32),
      }),
    ).toThrow(/unknown vendor_id/);
    expect(() =>
      toolUpdateBill(data.document, {
        bill_id: data.billId,
        date_opened: "bad",
      }),
    ).toThrow(/YYYY-MM-DD/);
    expect(() =>
      toolUpdateBill(data.document, {
        bill_id: data.billId,
        terms_id: "f".repeat(32),
      }),
    ).toThrow(/billing term/);
    expect(() =>
      toolUpdateBill(data.document, { bill_id: "f".repeat(32), notes: "x" }),
    ).toThrow(/unknown bill_id/);

    expect(() =>
      toolUpdateBillLine(data.document, {
        bill_id: data.billId,
        line_id: data.billLineId,
      }),
    ).toThrow(/at least one field/);
    expect(() =>
      toolUpdateBillLine(data.document, {
        bill_id: data.billId,
        line_id: data.billLineId,
        description: " ",
      }),
    ).toThrow(/description/);
    expect(() =>
      toolUpdateBillLine(data.document, {
        bill_id: data.billId,
        line_id: data.billLineId,
        date: "bad",
      }),
    ).toThrow(/YYYY-MM-DD/);
    expect(() =>
      toolUpdateBillLine(data.document, {
        bill_id: data.billId,
        line_id: data.billLineId,
        quantity: "0",
      }),
    ).toThrow(/must not be zero/);
    expect(() =>
      toolUpdateBillLine(data.document, {
        bill_id: data.billId,
        line_id: data.billLineId,
        unit_price: "0",
      }),
    ).toThrow(/must not be zero/);
    expect(() =>
      toolUpdateBillLine(data.document, {
        bill_id: data.billId,
        line_id: data.billLineId,
        expense_account_id: data.salesGuid,
      }),
    ).toThrow(/expense account/);
    expect(() =>
      toolUpdateBillLine(data.document, {
        bill_id: data.billId,
        line_id: "f".repeat(32),
        description: "x",
      }),
    ).toThrow(/unknown bill line/);
    expect(() =>
      toolUpdateBillLine(data.document, {
        bill_id: "f".repeat(32),
        line_id: data.billLineId,
        description: "x",
      }),
    ).toThrow(/unknown bill_id/);
  });
});
