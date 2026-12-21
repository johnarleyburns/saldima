// SPDX-License-Identifier: AGPL-3.0-only

import {
  equalsMoney,
  GncXmlDocument,
  money,
  newGuid,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { ownerReport } from "./business-reports.ts";
import { toolOwnerReport } from "./mcp-tools.ts";
import {
  toolAddBillLine,
  toolAddInvoiceLine,
  toolCreateBill,
  toolCreateCustomer,
  toolCreateEmployee,
  toolCreateInvoice,
  toolCreateJob,
  toolCreateVendor,
  toolPayBill,
  toolPayInvoice,
  toolPostBill,
  toolPostInvoice,
} from "./mcp-write-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };

function buildBusinessFixture() {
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
  const customer = toolCreateCustomer(document, "USD", {
    name: "Acme Client",
    customer_number: "C-1",
    email: "billing@acme.test",
    address_line1: "1 Main St",
  });
  const vendor = toolCreateVendor(document, "USD", {
    name: "Landlord LLC",
    vendor_number: "V-1",
    address_line1: "9 Rent Rd",
  });
  const invoice = toolCreateInvoice(document, "USD", {
    customer_id: customer.customer_id,
    invoice_number: "INV-1",
    date_opened: "2026-01-02",
  });
  toolAddInvoiceLine(document, {
    invoice_id: invoice.invoice_id,
    date: "2026-01-02",
    description: "Consulting",
    quantity: "2",
    unit_price: "100.00",
    income_account_id: sales.guid,
  });
  toolPostInvoice(
    document,
    {
      invoice_id: invoice.invoice_id,
      receivable_account_id: ar.guid,
      posted_date: "2026-01-03",
    },
    "USD",
  );
  toolPayInvoice(document, "USD", {
    invoice_id: invoice.invoice_id,
    account_id: bank.guid,
    amount: "60.00",
    date: "2026-01-10",
  });
  const bill = toolCreateBill(document, "USD", {
    vendor_id: vendor.vendor_id,
    bill_number: "BILL-9",
    date_opened: "2026-01-04",
  });
  toolAddBillLine(document, {
    bill_id: bill.bill_id,
    date: "2026-01-04",
    description: "January rent",
    quantity: "1",
    unit_price: "500.00",
    expense_account_id: rent.guid,
  });
  toolPostBill(
    document,
    {
      bill_id: bill.bill_id,
      payable_account_id: ap.guid,
      posted_date: "2026-01-05",
    },
    "USD",
  );
  toolPayBill(document, "USD", {
    bill_id: bill.bill_id,
    account_id: bank.guid,
    amount: "200.00",
    date: "2026-01-12",
  });
  return {
    document,
    customerId: customer.customer_id,
    vendorId: vendor.vendor_id,
    invoiceId: invoice.invoice_id,
    billId: bill.bill_id,
  };
}

describe("ownerReport", () => {
  it("lists customer invoices and payments with running balance and aging as of a date", () => {
    const { document, customerId, invoiceId } = buildBusinessFixture();
    const beforePayment = ownerReport(document, "customer", customerId, "2026-01-09");
    expect(beforePayment.owner).toMatchObject({
      name: "Acme Client",
      number: "C-1",
      email: "billing@acme.test",
      address: "1 Main St",
    });
    expect(beforePayment.events).toHaveLength(1);
    expect(beforePayment.events[0]).toMatchObject({
      date: "2026-01-03",
      type: "Invoice",
      number: "INV-1",
      amount: money(200n),
      runningBalance: money(200n),
      documentGuid: invoiceId,
    });
    expect(equalsMoney(beforePayment.totals.charged, money(200n))).toBe(true);
    expect(equalsMoney(beforePayment.totals.paid, money(0n))).toBe(true);
    expect(equalsMoney(beforePayment.totals.outstanding, money(200n))).toBe(true);
    const agingRow = beforePayment.aging.rows[0];
    if (!agingRow) throw new Error("missing aging row");
    expect(equalsMoney(agingRow.outstanding, money(200n))).toBe(true);

    const afterPayment = ownerReport(document, "customer", customerId, "2026-01-31");
    expect(afterPayment.events.map((event) => event.type)).toEqual([
      "Invoice",
      "Payment",
    ]);
    const [invoiceEvent, paymentEvent] = afterPayment.events;
    if (!invoiceEvent || !paymentEvent) throw new Error("missing owner events");
    expect(equalsMoney(invoiceEvent.amount, money(200n))).toBe(true);
    expect(equalsMoney(paymentEvent.amount, money(-60n))).toBe(true);
    expect(equalsMoney(paymentEvent.runningBalance, money(140n))).toBe(true);
    expect(equalsMoney(afterPayment.totals.charged, money(200n))).toBe(true);
    expect(equalsMoney(afterPayment.totals.paid, money(60n))).toBe(true);
    expect(equalsMoney(afterPayment.totals.outstanding, money(140n))).toBe(true);
    expect(equalsMoney(afterPayment.aging.totals.outstanding, money(140n))).toBe(true);
  });

  it("lists vendor bills and payments and exposes the same shape over MCP", () => {
    const { document, vendorId } = buildBusinessFixture();
    const report = ownerReport(document, "vendor", vendorId, "2026-01-31");
    expect(report.events.map((event) => event.type)).toEqual(["Bill", "Payment"]);
    const [billEvent, paymentEvent] = report.events;
    if (!billEvent || !paymentEvent) throw new Error("missing bill events");
    expect(equalsMoney(billEvent.amount, money(500n))).toBe(true);
    expect(equalsMoney(paymentEvent.amount, money(-200n))).toBe(true);
    expect(equalsMoney(paymentEvent.runningBalance, money(300n))).toBe(true);
    expect(equalsMoney(report.totals.charged, money(500n))).toBe(true);
    expect(equalsMoney(report.totals.paid, money(200n))).toBe(true);
    expect(equalsMoney(report.totals.outstanding, money(300n))).toBe(true);
    expect(report.aging.kind).toBe("payable");

    const tool = toolOwnerReport(document, {
      kind: "vendor",
      owner_id: vendorId,
      as_of: "2026-01-31",
    });
    expect(tool.owner).toMatchObject({ name: "Landlord LLC", number: "V-1" });
    expect(tool.totals).toEqual({
      charged: "500.00",
      paid: "200.00",
      outstanding: "300.00",
    });
    expect(tool.aging.totals.outstanding).toBe("300.00");
  });

  it("supports employee expense vouchers and job documents in the same owner report", () => {
    const { document } = buildBusinessFixture();
    const root = document.accounts().find((account) => account.type === "ROOT");
    if (!root) throw new Error("missing root");
    const bank = document.accounts().find((account) => account.name === "Checking");
    const rent = document.accounts().find((account) => account.name === "Rent");
    const sales = document.accounts().find((account) => account.name === "Sales");
    const ar = document
      .accounts()
      .find((account) => account.name === "Accounts Receivable");
    const ap = document
      .accounts()
      .find((account) => account.name === "Accounts Payable");
    if (!bank || !rent || !sales || !ar || !ap) throw new Error("fixture accounts");
    const employee = toolCreateEmployee(document, "USD", {
      username: "Jordan Employee",
      employee_number: "E-1",
      email: "jordan@example.test",
    });
    const voucher = toolCreateBill(document, "USD", {
      vendor_id: employee.employee_id,
      owner_type: "gncEmployee",
      bill_number: "VOUCH-1",
      date_opened: "2026-02-01",
    });
    toolAddBillLine(document, {
      bill_id: voucher.bill_id,
      date: "2026-02-01",
      description: "Travel",
      quantity: "1",
      unit_price: "75.00",
      expense_account_id: rent.guid,
    });
    toolPostBill(
      document,
      {
        bill_id: voucher.bill_id,
        payable_account_id: ap.guid,
        posted_date: "2026-02-02",
      },
      "USD",
    );
    const employeeReport = ownerReport(
      document,
      "employee",
      employee.employee_id,
      "2026-02-28",
    );
    expect(employeeReport.owner).toMatchObject({
      name: "Jordan Employee",
      number: "E-1",
      email: "jordan@example.test",
    });
    expect(employeeReport.events.map((event) => event.type)).toEqual(["Bill"]);
    expect(equalsMoney(employeeReport.totals.outstanding, money(75n))).toBe(true);
    const employeeTool = toolOwnerReport(document, {
      kind: "employee",
      owner_id: employee.employee_id,
      as_of: "2026-02-28",
    });
    expect(employeeTool.totals.outstanding).toBe("75.00");

    const customer = toolCreateCustomer(document, "USD", { name: "Job Client" });
    const job = toolCreateJob(document, {
      job_number: "JOB-1",
      name: "Remodel",
      owner_id: customer.customer_id,
      owner_type: "gncCustomer",
    });
    const jobInvoice = toolCreateInvoice(document, "USD", {
      customer_id: job.job_id,
      owner_type: "gncJob",
      invoice_number: "JINV-1",
      date_opened: "2026-02-03",
    });
    toolAddInvoiceLine(document, {
      invoice_id: jobInvoice.invoice_id,
      date: "2026-02-03",
      description: "Design",
      quantity: "1",
      unit_price: "40.00",
      income_account_id: sales.guid,
    });
    toolPostInvoice(
      document,
      {
        invoice_id: jobInvoice.invoice_id,
        receivable_account_id: ar.guid,
        posted_date: "2026-02-04",
      },
      "USD",
    );
    const jobReport = ownerReport(document, "job", job.job_id, "2026-02-28");
    expect(jobReport.owner).toMatchObject({ name: "Remodel", number: "JOB-1" });
    expect(jobReport.events.map((event) => event.type)).toEqual(["Invoice"]);
    expect(equalsMoney(jobReport.totals.outstanding, money(40n))).toBe(true);
  });

  it("rejects unknown owners and malformed dates", () => {
    const { document } = buildBusinessFixture();
    expect(() =>
      ownerReport(document, "customer", "f".repeat(32), "2026-01-31"),
    ).toThrow(/unknown customer_id/);
    expect(() => ownerReport(document, "vendor", "f".repeat(32), "2026-01-31")).toThrow(
      /unknown vendor_id/,
    );
    const { customerId } = buildBusinessFixture();
    expect(() => ownerReport(document, "customer", customerId, "bad-date")).toThrow(
      /YYYY-MM-DD/,
    );
  });
});
