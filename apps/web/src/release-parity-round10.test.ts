// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, money, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { MCP_TOOL_DEFINITIONS } from "./mcp-tools.ts";
import {
  toolAddBillLine,
  toolAddInvoiceLine,
  toolCreateBill,
  toolCreateCustomer,
  toolCreateInvoice,
  toolCreateTaxTable,
  toolCreateVendor,
  toolPostBill,
  toolPostInvoice,
} from "./mcp-write-tools.ts";
import { chartReport } from "./parity-reports.ts";
import { pieChartReport } from "./report-suite.ts";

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
  const table = toolCreateTaxTable(document, {
    name: "VAT 10%",
    entries: [{ account_id: tax.guid, type: "PERCENT", amount: "10" }],
  });
  return { document, bank, sales, rent, ar, ap, tax, table };
}

describe("GnuCash business preferences and counter safety", () => {
  it("applies GnuCash's default tax-included preference to USEGLOBAL parties and honors overrides", () => {
    const data = fixture();
    const customer = toolCreateCustomer(data.document, "USD", {
      name: "Global Client",
      tax_table_id: data.table.tax_table_id,
    });
    const vendor = toolCreateVendor(data.document, "USD", {
      name: "Global Vendor",
      tax_table_id: data.table.tax_table_id,
    });
    const invoice = toolCreateInvoice(data.document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "INV-GLOBAL",
      date_opened: "2026-05-01",
    });
    const line = toolAddInvoiceLine(data.document, {
      invoice_id: invoice.invoice_id,
      date: "2026-05-01",
      description: "Global tax line",
      quantity: "1",
      unit_price: "110.00",
      income_account_id: data.sales.guid,
      taxable: true,
      tax_table_id: data.table.tax_table_id,
    });
    expect(line).toMatchObject({
      tax_included: true,
      amount: "110.00",
      net_amount: "100.00",
      tax: "10.00",
    });

    const bill = toolCreateBill(data.document, "USD", {
      vendor_id: vendor.vendor_id,
      bill_number: "BILL-GLOBAL",
      date_opened: "2026-05-01",
    });
    const billLine = toolAddBillLine(data.document, {
      bill_id: bill.bill_id,
      date: "2026-05-01",
      description: "Global bill tax line",
      quantity: "1",
      unit_price: "110.00",
      expense_account_id: data.rent.guid,
      taxable: true,
      tax_table_id: data.table.tax_table_id,
    });
    expect(billLine).toMatchObject({
      tax_included: true,
      amount: "110.00",
      net_amount: "100.00",
      tax: "10.00",
    });

    // A saved preference turns USEGLOBAL default pricing tax-exclusive.
    const excludedInvoice = toolCreateInvoice(
      data.document,
      "USD",
      {
        customer_id: customer.customer_id,
        invoice_number: "INV-EXCL",
        date_opened: "2026-05-02",
      },
      {
        invoiceTaxIncluded: false,
        billTaxIncluded: true,
        accumulateSplits: true,
      },
    );
    const excludedLine = toolAddInvoiceLine(
      data.document,
      {
        invoice_id: excludedInvoice.invoice_id,
        date: "2026-05-02",
        description: "Excluded tax line",
        quantity: "1",
        unit_price: "100.00",
        income_account_id: data.sales.guid,
        taxable: true,
        tax_table_id: data.table.tax_table_id,
      },
      {
        invoiceTaxIncluded: false,
        billTaxIncluded: true,
        accumulateSplits: true,
      },
    );
    expect(excludedLine).toMatchObject({
      tax_included: false,
      amount: "110.00",
      net_amount: "100.00",
      tax: "10.00",
    });

    // Explicit party overrides beat the global preference.
    const explicitNo = toolCreateCustomer(data.document, "USD", {
      name: "Explicit Excluded",
      tax_included: "NO",
    });
    const explicitYes = toolCreateCustomer(data.document, "USD", {
      name: "Explicit Included",
      tax_included: "YES",
    });
    const noInvoice = toolCreateInvoice(
      data.document,
      "USD",
      {
        customer_id: explicitNo.customer_id,
        invoice_number: "INV-NO",
        date_opened: "2026-05-03",
      },
      {
        invoiceTaxIncluded: true,
        billTaxIncluded: true,
        accumulateSplits: true,
      },
    );
    const noLine = toolAddInvoiceLine(
      data.document,
      {
        invoice_id: noInvoice.invoice_id,
        date: "2026-05-03",
        description: "Explicit excluded",
        quantity: "1",
        unit_price: "100.00",
        income_account_id: data.sales.guid,
        taxable: true,
        tax_table_id: data.table.tax_table_id,
      },
      {
        invoiceTaxIncluded: true,
        billTaxIncluded: true,
        accumulateSplits: true,
      },
    );
    expect(noLine.tax_included).toBe(false);
    const yesInvoice = toolCreateInvoice(
      data.document,
      "USD",
      {
        customer_id: explicitYes.customer_id,
        invoice_number: "INV-YES",
        date_opened: "2026-05-03",
      },
      {
        invoiceTaxIncluded: false,
        billTaxIncluded: false,
        accumulateSplits: true,
      },
    );
    const yesLine = toolAddInvoiceLine(
      data.document,
      {
        invoice_id: yesInvoice.invoice_id,
        date: "2026-05-03",
        description: "Explicit included",
        quantity: "1",
        unit_price: "110.00",
        income_account_id: data.sales.guid,
        taxable: true,
        tax_table_id: data.table.tax_table_id,
      },
      {
        invoiceTaxIncluded: false,
        billTaxIncluded: false,
        accumulateSplits: true,
      },
    );
    expect(yesLine.tax_included).toBe(true);
  });

  it("accumulates same-account posting splits by default and honors the per-post override", () => {
    const data = fixture();
    const customer = toolCreateCustomer(data.document, "USD", {
      name: "Split Client",
      tax_included: "NO",
    });
    const invoice = toolCreateInvoice(data.document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "INV-SPLIT",
      date_opened: "2026-05-01",
    });
    for (const [description, price] of [
      ["Line A", "100.00"],
      ["Line B", "50.00"],
    ] as const) {
      toolAddInvoiceLine(data.document, {
        invoice_id: invoice.invoice_id,
        date: "2026-05-01",
        description,
        quantity: "1",
        unit_price: price,
        income_account_id: data.sales.guid,
      });
    }
    const posted = toolPostInvoice(
      data.document,
      {
        invoice_id: invoice.invoice_id,
        receivable_account_id: data.ar.guid,
        posted_date: "2026-05-02",
      },
      "USD",
    );
    const merged = data.document.transaction(posted.transaction_id)?.splits ?? [];
    expect(merged).toHaveLength(2);
    expect(
      merged.filter((split) => split.accountGuid === data.sales.guid),
    ).toHaveLength(1);

    const separateInvoice = toolCreateInvoice(data.document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "INV-SPLIT-SEPARATE",
      date_opened: "2026-05-01",
    });
    for (const [description, price] of [
      ["Line A", "100.00"],
      ["Line B", "50.00"],
    ] as const) {
      toolAddInvoiceLine(data.document, {
        invoice_id: separateInvoice.invoice_id,
        date: "2026-05-01",
        description,
        quantity: "1",
        unit_price: price,
        income_account_id: data.sales.guid,
      });
    }
    const postedSeparate = toolPostInvoice(
      data.document,
      {
        invoice_id: separateInvoice.invoice_id,
        receivable_account_id: data.ar.guid,
        posted_date: "2026-05-02",
        accumulate_splits: false,
      },
      "USD",
    );
    expect(
      data.document.transaction(postedSeparate.transaction_id)?.splits,
    ).toHaveLength(3);

    const vendor = toolCreateVendor(data.document, "USD", {
      name: "Split Vendor",
      tax_included: "NO",
    });
    const bill = toolCreateBill(data.document, "USD", {
      vendor_id: vendor.vendor_id,
      bill_number: "BILL-SPLIT",
      date_opened: "2026-05-01",
    });
    for (const [description, price] of [
      ["Bill A", "40.00"],
      ["Bill B", "60.00"],
    ] as const) {
      toolAddBillLine(data.document, {
        bill_id: bill.bill_id,
        date: "2026-05-01",
        description,
        quantity: "1",
        unit_price: price,
        expense_account_id: data.rent.guid,
      });
    }
    const postedBill = toolPostBill(
      data.document,
      {
        bill_id: bill.bill_id,
        payable_account_id: data.ap.guid,
        posted_date: "2026-05-02",
      },
      "USD",
    );
    expect(data.document.transaction(postedBill.transaction_id)?.splits).toHaveLength(
      2,
    );
  });

  it("exposes GnuCash barchart/linechart variants and day-of-week pie charts", () => {
    const accounts = [
      {
        guid: "sales",
        name: "Sales",
        account_type: "INCOME",
      },
      {
        guid: "expenses",
        name: "Expenses",
        account_type: "EXPENSE",
      },
    ];
    const splits = [
      {
        accountGuid: "sales",
        value: money(-10000n, 100n),
        date: "2026-01-05 00:00:00 +0000",
        transactionGuid: "t1",
        description: "Monday sale",
      },
      {
        accountGuid: "expenses",
        value: money(4000n, 100n),
        date: "2026-01-06 00:00:00 +0000",
        transactionGuid: "t2",
        description: "Tuesday expense",
      },
    ];
    for (const [variant, base] of [
      ["net-worth-barchart", "net-worth"],
      ["net-worth-linechart", "net-worth"],
      ["income-expense-barchart", "income-expense"],
      ["income-expense-linechart", "income-expense"],
    ] as const) {
      const expected = chartReport(accounts, splits, {
        kind: base,
        from: "2026-01-01",
        to: "2026-03-31",
      });
      const actual = chartReport(accounts, splits, {
        kind: variant,
        from: "2026-01-01",
        to: "2026-03-31",
      });
      expect(actual.kind).toBe(variant);
      expect(actual.points).toEqual(expected.points);
      expect(actual.total).toEqual(expected.total);
    }
    const incomeWeekdayPie = pieChartReport(accounts, splits, {
      kind: "income-by-weekday-pie",
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(incomeWeekdayPie.kind).toBe("income-by-weekday-pie");
    expect(incomeWeekdayPie.slices).toEqual([
      { label: "Mon", accountGuid: "", value: money(100n) },
    ]);
    const expenseWeekdayPie = pieChartReport(accounts, splits, {
      kind: "expense-by-weekday-pie",
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(expenseWeekdayPie.slices).toEqual([
      { label: "Tue", accountGuid: "", value: money(40n) },
    ]);

    const chartTool = MCP_TOOL_DEFINITIONS.find((tool) => tool.name === "chart_report");
    const chartSchema = chartTool?.inputSchema.properties as
      | { kind?: { enum?: string[] } }
      | undefined;
    for (const kind of [
      "net-worth-barchart",
      "net-worth-linechart",
      "income-expense-barchart",
      "income-expense-linechart",
      "income-by-weekday-pie",
      "expense-by-weekday-pie",
    ]) {
      expect(chartSchema?.kind?.enum, kind).toContain(kind);
    }
  });
});
