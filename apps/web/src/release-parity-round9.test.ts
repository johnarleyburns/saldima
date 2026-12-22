// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { ownerReport } from "./business-reports.ts";
import {
  toolGetTransaction,
  toolRegisterReport,
  toolSearchTransactions,
} from "./mcp-tools.ts";
import {
  toolAddInvoiceLine,
  toolCreateBill,
  toolCreateBillTerm,
  toolCreateCustomer,
  toolCreateEmployee,
  toolCreateInvoice,
  toolCreateJob,
  toolCreateScheduledTransaction,
  toolCreateTaxTable,
  toolCreateTransaction,
  toolPostBill,
  toolPostInvoice,
  toolUpdateBookOptions,
  toolUpdateTransaction,
} from "./mcp-write-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };

function fixture() {
  const document = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "f".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = document.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("missing root");
  const make = (name: string, type: string, placeholder = false) =>
    document.createAccount(
      { name, type, parentGuid: root.guid, commodity: USD, placeholder },
      newGuid(),
    );
  const bank = make("Checking", "BANK");
  const sales = make("Sales", "INCOME");
  const grouped = make("Assets", "ASSET", true);
  const rows = document.accounts().map((account) => ({
    guid: account.guid,
    account_type: account.type,
    placeholder: account.placeholder,
  }));
  return { document, bank, sales, grouped, rows };
}

describe("release parity round 9 MCP tools", () => {
  it("refuses placeholder accounts on create, update and scheduled transactions even in dry runs", () => {
    const { document, bank, sales, grouped, rows } = fixture();
    const splits = [
      { account_id: bank.guid, amount: "-10.00" },
      { account_id: grouped.guid, amount: "10.00" },
    ];
    expect(() =>
      toolCreateTransaction(
        document,
        rows,
        "USD",
        { date: "2026-04-01", description: "Bad", splits },
        true,
      ),
    ).toThrow(/placeholder/i);
    expect(() =>
      toolCreateTransaction(
        document,
        rows,
        "USD",
        { date: "2026-04-01", description: "Bad", splits },
        false,
      ),
    ).toThrow(/placeholder/i);
    expect(document.transactions()).toHaveLength(0);

    const created = toolCreateTransaction(
      document,
      rows,
      "USD",
      {
        date: "2026-04-01",
        description: "Good",
        splits: [
          { account_id: bank.guid, amount: "-10.00" },
          { account_id: sales.guid, amount: "10.00" },
        ],
      },
      false,
    );
    if (!("transaction_id" in created)) throw new Error("not posted");
    expect(() =>
      toolUpdateTransaction(
        document,
        rows,
        "USD",
        {
          transaction_id: created.transaction_id,
          splits,
        },
        false,
      ),
    ).toThrow(/placeholder/i);
    expect(
      document
        .transaction(created.transaction_id)
        ?.splits.map((split) => split.accountGuid),
    ).toEqual([bank.guid, sales.guid]);

    expect(() =>
      toolCreateScheduledTransaction(document, rows, "USD", {
        name: "Bad schedule",
        description: "Bad",
        start: "2026-04-01",
        period_type: "month",
        splits,
      }),
    ).toThrow(/placeholder/i);
  });

  it("uses split Actions as Num in get/search/register when Book Options enable it", () => {
    const { document, bank, sales, rows } = fixture();
    const created = toolCreateTransaction(
      document,
      rows,
      "USD",
      {
        date: "2026-04-02",
        description: "Acted sale",
        num: "CHK-200",
        splits: [
          { account_id: bank.guid, amount: "25.00", action: "BANK-NUM" },
          { account_id: sales.guid, amount: "-25.00", action: "SALES-NUM" },
        ],
      },
      false,
    );
    if (!("transaction_id" in created)) throw new Error("not posted");
    expect(
      toolGetTransaction(document, { transaction_id: created.transaction_id })
        .transaction.num,
    ).toBe("CHK-200");
    toolUpdateBookOptions(document, { use_split_action_for_number: true });
    expect(
      toolGetTransaction(document, { transaction_id: created.transaction_id })
        .transaction,
    ).toMatchObject({
      num: "BANK-NUM",
      transaction_num: "CHK-200",
    });
    expect(
      toolSearchTransactions(document, { account_id: bank.guid }).transactions[0],
    ).toMatchObject({ num: "BANK-NUM" });
    expect(
      toolSearchTransactions(document, { account_id: sales.guid }).transactions[0],
    ).toMatchObject({ num: "SALES-NUM" });
    expect(
      toolRegisterReport(document, { account_id: bank.guid }).rows[0],
    ).toMatchObject({ num: "BANK-NUM" });
    expect(
      toolRegisterReport(document, { account_id: sales.guid }).rows[0],
    ).toMatchObject({ num: "SALES-NUM" });
  });

  it("applies party defaults on invoices/bills/lines and enforces receivable/payable type and currency", () => {
    const { document, bank, sales } = fixture();
    const root = document.accounts().find((account) => account.type === "ROOT");
    if (!root) throw new Error("missing root");
    const make = (name: string, type: string, currency = "USD") =>
      document.createAccount(
        {
          name,
          type,
          parentGuid: root.guid,
          commodity: { space: "CURRENCY", id: currency },
        },
        newGuid(),
      );
    const taxAccount = make("Tax Payable", "LIABILITY");
    const eurReceivable = make("A/R EUR", "RECEIVABLE", "EUR");
    const taxTable = toolCreateTaxTable(document, {
      name: "VAT 10%",
      entries: [{ account_id: taxAccount.guid, type: "PERCENT", amount: "10" }],
    });
    const term = toolCreateBillTerm(document, { name: "Net 15", due_days: 15 });
    const customer = toolCreateCustomer(document, "USD", {
      name: "Default Client",
      currency: "EUR",
      terms_id: term.billing_term_id,
      tax_table_id: taxTable.tax_table_id,
      tax_included: "YES",
      discount: "10",
    });
    const job = toolCreateJob(document, {
      job_number: "J-1",
      name: "Client job",
      owner_type: "gncCustomer",
      owner_id: customer.customer_id,
      reference: "PO-JOB-1",
    });
    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: job.job_id,
      owner_type: "gncJob",
      date_opened: "2026-04-01",
    });
    expect(invoice).toMatchObject({
      currency: "EUR",
      terms_id: term.billing_term_id,
      billing_id: "PO-JOB-1",
    });
    const line = toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-04-01",
      description: "Defaulted line",
      quantity: "1",
      unit_price: "110.00",
      income_account_id: sales.guid,
    });
    expect(line).toMatchObject({
      tax_table_id: taxTable.tax_table_id,
      taxable: true,
      tax_included: true,
      discount: "10",
      discount_type: "PERCENT",
    });
    expect(() =>
      toolPostInvoice(
        document,
        {
          invoice_id: invoice.invoice_id,
          receivable_account_id: bank.guid,
          posted_date: "2026-04-02",
        },
        "USD",
      ),
    ).toThrow(/RECEIVABLE/);
    const usdReceivable = make("A/R USD", "RECEIVABLE");
    expect(() =>
      toolPostInvoice(
        document,
        {
          invoice_id: invoice.invoice_id,
          receivable_account_id: usdReceivable.guid,
          posted_date: "2026-04-02",
        },
        "USD",
      ),
    ).toThrow(/currency/);
    expect(
      toolPostInvoice(
        document,
        {
          invoice_id: invoice.invoice_id,
          receivable_account_id: eurReceivable.guid,
          posted_date: "2026-04-02",
        },
        "USD",
      ).total,
    ).toBe("99.00");

    const payable = make("A/P USD", "PAYABLE");
    const employee = toolCreateEmployee(document, "USD", {
      username: "Employee",
      terms_id: term.billing_term_id,
    });
    const bill = toolCreateBill(document, "USD", {
      vendor_id: employee.employee_id,
      owner_type: "gncEmployee",
      date_opened: "2026-04-03",
    });
    expect(bill.terms_id).toBe(term.billing_term_id);
    expect(() =>
      toolPostBill(
        document,
        {
          bill_id: bill.bill_id,
          payable_account_id: bank.guid,
          posted_date: "2026-04-04",
        },
        "USD",
      ),
    ).toThrow(/PAYABLE/);
    expect(() =>
      toolPostBill(
        document,
        {
          bill_id: bill.bill_id,
          payable_account_id: payable.guid,
          posted_date: "2026-04-04",
        },
        "USD",
      ),
    ).toThrow(/at least one line/i);

    // Owner report & aging fall back to the party's terms when a draft
    // invoice has no explicit terms.
    const term30 = toolCreateBillTerm(document, { name: "Net 30", due_days: 30 });
    const fallbackCustomer = toolCreateCustomer(document, "USD", {
      name: "Terms Fallback",
      terms_id: term30.billing_term_id,
    });
    const fallbackInvoice = toolCreateInvoice(document, "USD", {
      customer_id: fallbackCustomer.customer_id,
      date_opened: "2026-04-01",
    });
    expect(fallbackInvoice.terms_id).toBe(term30.billing_term_id);
    toolAddInvoiceLine(document, {
      invoice_id: fallbackInvoice.invoice_id,
      date: "2026-04-01",
      description: "Terms line",
      quantity: "1",
      unit_price: "25.00",
      income_account_id: sales.guid,
    });
    toolPostInvoice(
      document,
      {
        invoice_id: fallbackInvoice.invoice_id,
        receivable_account_id: usdReceivable.guid,
        posted_date: "2026-04-02",
      },
      "USD",
    );
    const fallbackReport = ownerReport(
      document,
      "customer",
      fallbackCustomer.customer_id,
      "2026-04-30",
    );
    expect(
      fallbackReport.aging.rows.find(
        (row) => row.number === fallbackInvoice.invoice_number,
      ),
    ).toMatchObject({ dueDate: "2026-05-02" });
  });
});
