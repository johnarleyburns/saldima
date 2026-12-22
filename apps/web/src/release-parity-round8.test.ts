// SPDX-License-Identifier: AGPL-3.0-only

import {
  equalsMoney,
  GncXmlDocument,
  money,
  newGuid,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  MCP_TOOL_DEFINITIONS,
  toolGetBill,
  toolGetInvoice,
  toolListJobs,
} from "./mcp-tools.ts";
import {
  toolAddBillLine,
  toolAddInvoiceLine,
  toolCreateBill,
  toolCreateCustomer,
  toolCreateInvoice,
  toolCreateJob,
  toolCreateVendor,
  toolUpdateBill,
  toolUpdateBillLine,
  toolUpdateInvoice,
  toolUpdateInvoiceLine,
  toolUpdateJob,
} from "./mcp-write-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };

function fixture() {
  const document = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "d".repeat(32),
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
  const income = make("Sales", "INCOME");
  const expense = make("Supplies", "EXPENSE");
  const customer = toolCreateCustomer(document, "USD", { name: "R8 Client" });
  const vendor = toolCreateVendor(document, "USD", { name: "R8 Vendor" });
  return { document, income, expense, customer, vendor };
}

describe("release parity round 8 MCP tools", () => {
  it("advertises the new business-document and job fields on existing tools", () => {
    expect(MCP_TOOL_DEFINITIONS).toHaveLength(176);
    const byName = new Map(MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
    const props = (name: string) =>
      byName.get(name)?.inputSchema.properties as
        | Record<string, { type?: unknown; enum?: unknown[] }>
        | undefined;
    for (const name of ["create_invoice", "update_invoice"]) {
      expect(props(name), name).toHaveProperty("doc_link");
      expect(props(name), name).toHaveProperty("active");
      expect(props(name), name).toHaveProperty("chargeback_owner_id");
      expect(props(name), name).toHaveProperty("charge_amount");
    }
    for (const name of ["create_bill", "update_bill"]) {
      expect(props(name), name).toHaveProperty("doc_link");
      expect(props(name), name).toHaveProperty("active");
    }
    for (const name of ["create_job", "update_job"]) {
      expect(props(name), name).toHaveProperty("rate");
    }
    for (const name of ["add_invoice_line", "update_invoice_line"]) {
      expect(props(name), name).toHaveProperty("action");
      expect(props(name), name).toHaveProperty("notes");
    }
    for (const name of ["add_bill_line", "update_bill_line"]) {
      expect(props(name), name).toHaveProperty("action");
      expect(props(name), name).toHaveProperty("notes");
      expect(props(name), name).toHaveProperty("payment_type");
    }
    const saveReport = props("save_report");
    expect(saveReport?.report_type?.enum).toEqual(
      expect.arrayContaining([
        "dashboard",
        "general-journal",
        "income-gst",
        "custom-multicolumn",
      ]),
    );
  });

  it("creates and updates full invoice and bill headers and lines", () => {
    const { document, income, expense, customer, vendor } = fixture();
    const job = toolCreateJob(document, {
      job_number: "R8-JOB-1",
      name: "Website",
      owner_id: customer.customer_id,
      owner_type: "gncCustomer",
      rate: "125.50",
    });
    const listed = toolListJobs(document).jobs.find((row) => row.job_id === job.job_id);
    expect(listed?.rate).toBe("125.50");
    toolUpdateJob(document, { job_id: job.job_id, rate: "200" });
    expect(equalsMoney(document.job(job.job_id)?.rate ?? money(0n), money(200n))).toBe(
      true,
    );

    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "R8-INV-1",
      date_opened: "2026-04-01",
      doc_link: "https://example.test/invoice.pdf",
      active: false,
      chargeback_owner_type: "gncCustomer",
      chargeback_owner_id: customer.customer_id,
      charge_amount: "12.50",
    });
    expect(invoice).toMatchObject({
      invoice_id: invoice.invoice_id,
      doc_link: "https://example.test/invoice.pdf",
      active: false,
      chargeback_owner_type: "gncCustomer",
      chargeback_owner_id: customer.customer_id,
      charge_amount: "12.50",
    });
    const line = toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-04-01",
      description: "Consulting",
      action: "Hours",
      notes: "April retainer",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: income.guid,
    });
    expect(line).toMatchObject({ action: "Hours", notes: "April retainer" });
    const editedLine = toolUpdateInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      line_id: line.line_id,
      action: "Services",
      notes: "Updated",
    });
    expect(editedLine).toMatchObject({ action: "Services", notes: "Updated" });
    const editedInvoice = toolUpdateInvoice(document, {
      invoice_id: invoice.invoice_id,
      doc_link: null,
      active: true,
      chargeback_owner_id: null,
      charge_amount: null,
    });
    expect(editedInvoice).toMatchObject({
      doc_link: null,
      active: true,
      chargeback_owner_id: null,
      charge_amount: "0.00",
    });
    expect(
      toolGetInvoice(document, { invoice_id: invoice.invoice_id }).lines[0],
    ).toMatchObject({ action: "Services", notes: "Updated" });

    const bill = toolCreateBill(document, "USD", {
      vendor_id: vendor.vendor_id,
      bill_number: "R8-BILL-1",
      date_opened: "2026-04-02",
      doc_link: "https://example.test/bill.pdf",
      active: false,
    });
    expect(bill).toMatchObject({
      bill_id: bill.bill_id,
      doc_link: "https://example.test/bill.pdf",
      active: false,
    });
    const billLine = toolAddBillLine(document, {
      bill_id: bill.bill_id,
      date: "2026-04-02",
      description: "Paper",
      action: "Buy",
      notes: "Office",
      quantity: "1",
      unit_price: "25.00",
      expense_account_id: expense.guid,
      payment_type: "CASH",
    });
    expect(billLine).toMatchObject({
      action: "Buy",
      notes: "Office",
      payment_type: "CASH",
    });
    const editedBillLine = toolUpdateBillLine(document, {
      bill_id: bill.bill_id,
      line_id: billLine.line_id,
      action: "Purchase",
      notes: "Updated",
      payment_type: "CARD",
    });
    expect(editedBillLine).toMatchObject({
      action: "Purchase",
      notes: "Updated",
      payment_type: "CARD",
    });
    expect(
      toolUpdateBillLine(document, {
        bill_id: bill.bill_id,
        line_id: billLine.line_id,
        payment_type: null,
      }),
    ).toMatchObject({ payment_type: null });
    const editedBill = toolUpdateBill(document, {
      bill_id: bill.bill_id,
      doc_link: null,
      active: true,
    });
    expect(editedBill).toMatchObject({ doc_link: null, active: true });
    expect(toolGetBill(document, { bill_id: bill.bill_id }).lines[0]).toMatchObject({
      action: "Purchase",
      notes: "Updated",
    });
  });
});
