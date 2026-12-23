// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { toolGetBill, toolGetInvoice } from "./mcp-tools.ts";
import {
  toolAddBillLine,
  toolAddInvoiceLine,
  toolCreateBill,
  toolCreateBillTerm,
  toolCreateCustomer,
  toolCreateEmployee,
  toolCreateInvoice,
  toolCreateJob,
  toolCreateTaxTable,
  toolCreateVendor,
  toolPayBill,
  toolPayInvoice,
  toolPostBill,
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
  const ap = make("Accounts Payable", "PAYABLE");
  const tax = make("Sales Tax Payable", "LIABILITY");
  const customer = toolCreateCustomer(document, "USD", {
    name: "Acme",
    tax_included: "NO",
  });
  const secondCustomer = toolCreateCustomer(document, "USD", {
    name: "Beta",
    tax_included: "NO",
  });
  const vendor = toolCreateVendor(document, "USD", {
    name: "Landlord",
    tax_included: "NO",
  });
  const secondVendor = toolCreateVendor(document, "USD", {
    name: "Utility Co",
    tax_included: "NO",
  });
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
    payableGuid: ap.guid,
    taxGuid: tax.guid,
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
  it("updates draft invoice and bill owners across customer, vendor, employee and job types", () => {
    const data = fixture();
    const customerJob = toolCreateJob(data.document, {
      job_number: "CJ-1",
      name: "Customer Job",
      owner_id: data.customerId,
      owner_type: "gncCustomer",
    });
    const vendorJob = toolCreateJob(data.document, {
      job_number: "VJ-1",
      name: "Vendor Job",
      owner_id: data.vendorId,
      owner_type: "gncVendor",
    });
    const employee = toolCreateEmployee(data.document, "USD", {
      username: "job-worker",
      employee_number: "E-9",
    });
    expect(
      toolUpdateInvoice(data.document, {
        invoice_id: data.invoiceId,
        owner_type: "gncJob",
        customer_id: customerJob.job_id,
      }),
    ).toMatchObject({ owner_type: "gncJob", owner_id: customerJob.job_id });
    expect(
      toolUpdateBill(data.document, {
        bill_id: data.billId,
        owner_type: "gncEmployee",
        vendor_id: employee.employee_id,
      }),
    ).toMatchObject({
      owner_type: "gncEmployee",
      owner_id: employee.employee_id,
    });
    expect(
      toolUpdateBill(data.document, {
        bill_id: data.billId,
        owner_type: "gncJob",
        vendor_id: vendorJob.job_id,
      }),
    ).toMatchObject({ owner_type: "gncJob", owner_id: vendorJob.job_id });
  });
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

describe("invoice/bill tax tables, discounts and foreign-currency posting", () => {
  it("applies tax and discounts to line views and posts precise tax splits", () => {
    const data = fixture();
    const table = toolCreateTaxTable(data.document, {
      name: "VAT 10%",
      entries: [{ account_id: data.taxGuid, type: "PERCENT", amount: "10" }],
    });
    const foreignInvoice = toolCreateInvoice(data.document, "USD", {
      customer_id: data.customerId,
      invoice_number: "INV-EUR",
      date_opened: "2026-03-01",
      currency: "EUR",
      notes: "Euro invoice",
    });
    const discounted = toolAddInvoiceLine(data.document, {
      invoice_id: foreignInvoice.invoice_id,
      date: "2026-03-01",
      description: "Taxed discounted line",
      quantity: "2",
      unit_price: "50.00",
      income_account_id: data.salesGuid,
      tax_table_id: table.tax_table_id,
      taxable: true,
      discount: "10",
      discount_type: "PERCENT",
      discount_how: "PRETAX",
    });
    expect(discounted).toMatchObject({
      amount: "99.00",
      net_amount: "90.00",
      tax: "9.00",
      discount_amount: "10.00",
      discount: "10",
      discount_type: "PERCENT",
      discount_how: "PRETAX",
      taxable: true,
      tax_included: false,
      tax_table_id: table.tax_table_id,
    });

    const included = toolAddInvoiceLine(data.document, {
      invoice_id: foreignInvoice.invoice_id,
      date: "2026-03-01",
      description: "Tax-included line",
      quantity: "1",
      unit_price: "110.00",
      income_account_id: data.salesGuid,
      tax_table_id: table.tax_table_id,
      taxable: true,
      tax_included: true,
    });
    expect(included).toMatchObject({
      amount: "110.00",
      net_amount: "100.00",
      tax: "10.00",
    });
    const invoiceView = toolGetInvoice(data.document, {
      invoice_id: foreignInvoice.invoice_id,
    });
    expect(invoiceView).toMatchObject({
      currency: "EUR",
      total: "209.00",
    });
    expect(invoiceView.lines).toHaveLength(2);
    expect(invoiceView.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          line_id: discounted.line_id,
          discount_type: "PERCENT",
        }),
        expect.objectContaining({
          line_id: included.line_id,
          tax_included: true,
        }),
      ]),
    );

    const root = data.document.accounts().find((account) => account.type === "ROOT");
    if (!root) throw new Error("missing root");
    const eurReceivable = data.document.createAccount(
      {
        name: "Accounts Receivable EUR",
        type: "RECEIVABLE",
        parentGuid: root.guid,
        commodity: { space: "CURRENCY", id: "EUR" },
      },
      newGuid(),
    );
    const postedInvoice = toolPostInvoice(
      data.document,
      {
        invoice_id: foreignInvoice.invoice_id,
        receivable_account_id: eurReceivable.guid,
        posted_date: "2026-03-02",
      },
      "USD",
    );
    expect(postedInvoice.total).toBe("209.00");
    const invoiceTx = data.document.transaction(postedInvoice.transaction_id);
    expect(invoiceTx?.currency?.id).toBe("EUR");
    const invoiceSplitPairs = invoiceTx?.splits.map((split) => ({
      accountGuid: split.accountGuid,
      value: split.value,
    }));
    expect(invoiceSplitPairs).toHaveLength(3);
    expect(invoiceSplitPairs).toEqual(
      expect.arrayContaining([
        { accountGuid: data.salesGuid, value: { num: -190n, denom: 1n } },
        { accountGuid: data.taxGuid, value: { num: -19n, denom: 1n } },
        { accountGuid: eurReceivable.guid, value: { num: 209n, denom: 1n } },
      ]),
    );

    const foreignBill = toolCreateBill(data.document, "USD", {
      vendor_id: data.vendorId,
      bill_number: "BILL-GBP",
      date_opened: "2026-03-03",
      currency: "GBP",
    });
    const billLine = toolAddBillLine(data.document, {
      bill_id: foreignBill.bill_id,
      date: "2026-03-03",
      description: "Taxed bill line",
      quantity: "1",
      unit_price: "100.00",
      expense_account_id: data.rentGuid,
      tax_table_id: table.tax_table_id,
      taxable: true,
      discount: "5",
      discount_type: "AMOUNT",
      discount_how: "PRETAX",
    });
    expect(billLine).toMatchObject({
      amount: "104.50",
      net_amount: "95.00",
      tax: "9.50",
      discount_amount: "5.00",
    });
    expect(toolGetBill(data.document, { bill_id: foreignBill.bill_id })).toMatchObject({
      currency: "GBP",
      total: "104.50",
    });
    const gbpPayable = data.document.createAccount(
      {
        name: "Accounts Payable GBP",
        type: "PAYABLE",
        parentGuid: root.guid,
        commodity: { space: "CURRENCY", id: "GBP" },
      },
      newGuid(),
    );
    const postedBill = toolPostBill(
      data.document,
      {
        bill_id: foreignBill.bill_id,
        payable_account_id: gbpPayable.guid,
        posted_date: "2026-03-04",
      },
      "USD",
    );
    expect(postedBill.total).toBe("104.50");
    const billTx = data.document.transaction(postedBill.transaction_id);
    expect(billTx?.currency?.id).toBe("GBP");
    expect(
      billTx?.splits.map((split) => ({
        accountGuid: split.accountGuid,
        value: split.value,
      })),
    ).toEqual([
      { accountGuid: data.rentGuid, value: { num: 95n, denom: 1n } },
      { accountGuid: data.taxGuid, value: { num: 19n, denom: 2n } },
      { accountGuid: gbpPayable.guid, value: { num: -209n, denom: 2n } },
    ]);

    // Payments use the document's own currency, not the book currency.
    const paidInvoice = toolPayInvoice(data.document, "USD", {
      invoice_id: foreignInvoice.invoice_id,
      account_id: data.bankGuid,
      amount: "209.00",
      date: "2026-03-05",
    });
    expect(data.document.transaction(paidInvoice.transaction_id)?.currency?.id).toBe(
      "EUR",
    );
    const paidBill = toolPayBill(data.document, "USD", {
      bill_id: foreignBill.bill_id,
      account_id: data.bankGuid,
      amount: "104.50",
      date: "2026-03-06",
    });
    expect(data.document.transaction(paidBill.transaction_id)?.currency?.id).toBe(
      "GBP",
    );

    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: data.invoiceLineId,
        discount_type: "BOGUS" as never,
      }),
    ).toThrow(/discount type/);
    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: data.invoiceLineId,
        discount: "150",
        discount_type: "PERCENT",
      }),
    ).toThrow(/cannot exceed 100/);
    expect(() =>
      toolUpdateInvoiceLine(data.document, {
        invoice_id: data.invoiceId,
        line_id: data.invoiceLineId,
        tax_table_id: "f".repeat(32),
      }),
    ).toThrow(/tax table/);
    expect(() =>
      toolUpdateBillLine(data.document, {
        bill_id: data.billId,
        line_id: data.billLineId,
        discount: "-1",
        discount_type: "AMOUNT",
      }),
    ).toThrow(/negative/);
  });
});
