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
  toolAverageBalance,
  toolBudgetBalanceSheet,
  toolBudgetIncomeStatement,
  toolBusinessSummary,
  toolCapitalGains,
  toolChartReport,
  toolGeneralLedger,
  toolGetCustomer,
  toolGetTransaction,
  toolListCustomers,
  toolListLots,
  toolListVendors,
  toolSalesTaxSummary,
} from "./mcp-tools.ts";
import {
  toolAddBillLine,
  toolAddInvoiceLine,
  toolApplyCredit,
  toolCreateBill,
  toolCreateBudget,
  toolCreateCustomer,
  toolCreateEmployee,
  toolCreateInvoice,
  toolCreateJob,
  toolCreateTaxTable,
  toolCreateVendor,
  toolDeleteInvoice,
  toolDuplicateTransaction,
  toolPayInvoice,
  toolPostBill,
  toolPostInvoice,
  toolReconcileSplit,
  toolRecordExchange,
  toolRecordPrepayment,
  toolRefundPrepayment,
  toolSetBudgetAmount,
  toolStockSplit,
  toolUnpostBill,
  toolUnpostInvoice,
  toolUpdateCustomer,
  toolUpdateVendor,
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
  const ar = make("A/R", "RECEIVABLE");
  const ap = make("A/P", "PAYABLE");
  const taxPayable = make("Tax Payable", "LIABILITY");
  const transactionId = newGuid();
  const transaction = document.postTransaction(
    {
      currency: USD,
      datePosted: "2026-01-05 00:00:00 +0000",
      dateEntered: "2026-01-05 00:00:00 +0000",
      description: "Sale",
      splits: [
        { accountGuid: bank.guid, value: money(10000n, 100n) },
        { accountGuid: sales.guid, value: money(-10000n, 100n) },
      ],
    },
    { transaction: transactionId, splits: [newGuid(), newGuid()] },
  );
  return {
    document,
    bank,
    sales,
    rent,
    ar,
    ap,
    taxPayable,
    transaction,
    accounts: [bank, sales, rent, ar, ap, taxPayable].map((account) => ({
      guid: account.guid,
      name: account.name,
      account_type: account.type,
    })),
  };
}

describe("MCP parity writes", () => {
  it("reconciles a split to frozen (f) with a date and preserves it in get_transaction", () => {
    const { document, transaction } = fixture();
    const split = transaction.splits[0];
    if (!split) throw new Error("missing split");
    expect(() =>
      toolReconcileSplit(document, {
        transaction_id: transaction.guid,
        account_id: split.accountGuid,
        state: "f",
      }),
    ).toThrow(/reconcile date/);
    expect(
      toolReconcileSplit(document, {
        transaction_id: transaction.guid,
        account_id: split.accountGuid,
        state: "f",
        reconcile_date: "2026-01-31",
      }),
    ).toMatchObject({ state: "f" });
    expect(
      toolReconcileSplit(document, {
        transaction_id: transaction.guid,
        account_id: split.accountGuid,
        state: "c",
      }),
    ).toMatchObject({ state: "c" });
    expect(
      toolGetTransaction(document, { transaction_id: transaction.guid }),
    ).toMatchObject({
      transaction: {
        splits: expect.arrayContaining([
          expect.objectContaining({
            accountGuid: split.accountGuid,
            reconcileState: "c",
            reconcileDate: null,
          }),
        ]),
      },
    });
  });

  it("supports full customer and vendor fields through create/update/list/get views", () => {
    const { document, bank, sales, rent, ar, ap } = fixture();
    const term = document.createBillTerm({ name: "Net 30", dueDays: 30 }, newGuid());
    const realTaxTable = toolCreateTaxTable(document, {
      name: "State 7%",
      entries: [
        {
          account_id:
            document.accounts().find((a) => a.type === "LIABILITY")?.guid ?? bank.guid,
          amount: "7",
          type: "PERCENT",
        },
      ],
    });
    const customer = toolCreateCustomer(document, "USD", {
      name: "Full Client",
      address_line3: "Floor 3",
      address_line4: "East Wing",
      fax: "555-0111",
      shipping_address_name: "Warehouse",
      shipping_address_line1: "1 Dock",
      shipping_address_line2: "Bay 2",
      shipping_phone: "555-0122",
      shipping_email: "ship@client.test",
      terms_id: term.guid,
      tax_included: "NO",
      tax_override: true,
      tax_table_id: realTaxTable.tax_table_id,
      discount: "5",
      credit_limit: "1000.00",
    });
    expect(customer).toMatchObject({
      name: "Full Client",
      address_line3: "Floor 3",
      address_line4: "East Wing",
      fax: "555-0111",
      shipping_address_name: "Warehouse",
      shipping_address_line1: "1 Dock",
      shipping_phone: "555-0122",
      shipping_email: "ship@client.test",
      terms_id: term.guid,
      tax_included: "NO",
      tax_override: true,
      tax_table_id: realTaxTable.tax_table_id,
      discount: "5.00",
      credit_limit: "1000.00",
    });
    expect(toolGetCustomer(document, { customer_id: customer.customer_id })).toEqual(
      customer,
    );
    expect(toolListCustomers(document).customers).toHaveLength(1);
    expect(
      toolUpdateCustomer(document, {
        customer_id: customer.customer_id,
        terms_id: null,
        tax_included: "USEGLOBAL",
        tax_override: false,
        tax_table_id: null,
        discount: "10",
        credit_limit: "2500.00",
        shipping_address_name: "New Warehouse",
      }),
    ).toMatchObject({
      terms_id: null,
      tax_included: "USEGLOBAL",
      tax_override: false,
      tax_table_id: null,
      discount: "10.00",
      credit_limit: "2500.00",
      shipping_address_name: "New Warehouse",
    });
    expect(() =>
      toolCreateCustomer(document, "USD", {
        name: "Bad",
        terms_id: "f".repeat(32),
      }),
    ).toThrow(/billing term/);
    expect(() =>
      toolCreateCustomer(document, "USD", { name: "Bad", discount: "101" }),
    ).toThrow(/between 0 and 100/);
    expect(() =>
      toolCreateCustomer(document, "USD", { name: "Bad", credit_limit: "-1" }),
    ).toThrow(/negative/);

    const vendor = toolCreateVendor(document, "USD", {
      name: "Full Vendor",
      address_line3: "Suite 9",
      fax: "555-0133",
      terms_id: term.guid,
      tax_included: "YES",
      tax_override: true,
      tax_table_id: realTaxTable.tax_table_id,
    });
    expect(vendor).toMatchObject({
      address_line3: "Suite 9",
      fax: "555-0133",
      terms_id: term.guid,
      tax_included: "YES",
      tax_override: true,
      tax_table_id: realTaxTable.tax_table_id,
    });
    expect(
      toolUpdateVendor(document, {
        vendor_id: vendor.vendor_id,
        terms_id: null,
        tax_included: "NO",
        tax_override: false,
        tax_table_id: null,
      }),
    ).toMatchObject({
      terms_id: null,
      tax_included: "NO",
      tax_override: false,
      tax_table_id: null,
    });
    expect(toolListVendors(document).vendors).toHaveLength(1);
    // untouched accounts used by fixture
    void sales;
    void rent;
    void ar;
    void ap;
  });

  it("creates job invoices and employee vouchers, credit notes, and unposts them", () => {
    const { document, sales, rent, ar, ap, bank } = fixture();
    const customer = toolCreateCustomer(document, "USD", { name: "Client" });
    const vendor = toolCreateVendor(document, "USD", { name: "Vendor" });
    const job = toolCreateJob(document, {
      job_number: "J-1",
      name: "Job One",
      owner_type: "gncCustomer",
      owner_id: customer.customer_id,
    });
    const employee = toolCreateEmployee(document, "USD", {
      username: "employee1",
      employee_number: "E-1",
    });
    const jobInvoice = toolCreateInvoice(document, "USD", {
      customer_id: job.job_id,
      owner_type: "gncJob",
      invoice_number: "JINV-1",
      date_opened: "2026-01-02",
    });
    expect(jobInvoice).toMatchObject({
      owner_type: "gncJob",
      owner_id: job.job_id,
      is_credit_note: false,
    });
    toolAddInvoiceLine(document, {
      invoice_id: jobInvoice.invoice_id,
      date: "2026-01-02",
      description: "Job work",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: sales.guid,
    });
    toolPostInvoice(
      document,
      {
        invoice_id: jobInvoice.invoice_id,
        receivable_account_id: ar.guid,
        posted_date: "2026-01-03",
      },
      "USD",
    );
    expect(
      toolUnpostInvoice(document, { invoice_id: jobInvoice.invoice_id }),
    ).toMatchObject({
      invoice_id: jobInvoice.invoice_id,
      date_posted: null,
      posted_transaction_id: null,
      unposted: true,
    });

    const creditNote = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "CN-1",
      date_opened: "2026-01-04",
      credit_note: true,
    });
    expect(creditNote.is_credit_note).toBe(true);
    toolAddInvoiceLine(document, {
      invoice_id: creditNote.invoice_id,
      date: "2026-01-04",
      description: "Returned item",
      quantity: "1",
      unit_price: "40.00",
      income_account_id: sales.guid,
    });
    const postedCredit = toolPostInvoice(
      document,
      {
        invoice_id: creditNote.invoice_id,
        receivable_account_id: ar.guid,
        posted_date: "2026-01-05",
      },
      "USD",
    );
    const postedTx = document.transaction(postedCredit.transaction_id);
    const arSplit = postedTx?.splits.find((split) => split.accountGuid === ar.guid);
    const salesSplit = postedTx?.splits.find(
      (split) => split.accountGuid === sales.guid,
    );
    expect(equalsMoney(arSplit?.value ?? money(0n), money(-4000n, 100n))).toBe(true);
    expect(equalsMoney(salesSplit?.value ?? money(0n), money(4000n, 100n))).toBe(true);
    expect(() =>
      toolDeleteInvoice(document, { invoice_id: creditNote.invoice_id }),
    ).toThrow(/posted invoice/);

    const voucher = toolCreateBill(document, "USD", {
      vendor_id: employee.employee_id,
      owner_type: "gncEmployee",
      bill_number: "V-1",
      date_opened: "2026-01-06",
    });
    expect(voucher).toMatchObject({
      owner_type: "gncEmployee",
      owner_id: employee.employee_id,
      is_credit_note: false,
    });
    toolAddBillLine(document, {
      bill_id: voucher.bill_id,
      date: "2026-01-06",
      description: "Travel",
      quantity: "1",
      unit_price: "25.00",
      expense_account_id: rent.guid,
    });
    toolPostBill(
      document,
      {
        bill_id: voucher.bill_id,
        payable_account_id: ap.guid,
        posted_date: "2026-01-07",
      },
      "USD",
    );
    expect(toolUnpostBill(document, { bill_id: voucher.bill_id })).toMatchObject({
      bill_id: voucher.bill_id,
      date_posted: null,
      unposted: true,
    });

    const vendorCredit = toolCreateBill(document, "USD", {
      vendor_id: vendor.vendor_id,
      bill_number: "VCN-1",
      date_opened: "2026-01-08",
      credit_note: true,
    });
    expect(vendorCredit.is_credit_note).toBe(true);
    toolAddBillLine(document, {
      bill_id: vendorCredit.bill_id,
      date: "2026-01-08",
      description: "Credit",
      quantity: "1",
      unit_price: "15.00",
      expense_account_id: rent.guid,
    });
    const postedVendorCredit = toolPostBill(
      document,
      {
        bill_id: vendorCredit.bill_id,
        payable_account_id: ap.guid,
        posted_date: "2026-01-09",
      },
      "USD",
    );
    const apSplit = document
      .transaction(postedVendorCredit.transaction_id)
      ?.splits.find((split) => split.accountGuid === ap.guid);
    expect(equalsMoney(apSplit?.value ?? money(0n), money(1500n, 100n))).toBe(true);
    expect(() =>
      toolUnpostBill(document, { bill_id: vendorCredit.bill_id }),
    ).not.toThrow();

    // Unpost refuses when a payment has been applied.
    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "INV-PAY",
      date_opened: "2026-01-10",
    });
    toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-01-10",
      description: "Work",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: sales.guid,
    });
    toolPostInvoice(
      document,
      {
        invoice_id: invoice.invoice_id,
        receivable_account_id: ar.guid,
        posted_date: "2026-01-11",
      },
      "USD",
    );
    toolPayInvoice(document, "USD", {
      invoice_id: invoice.invoice_id,
      account_id: bank.guid,
      amount: "10.00",
      date: "2026-01-12",
    });
    expect(() =>
      toolUnpostInvoice(document, { invoice_id: invoice.invoice_id }),
    ).toThrow(/payments or credits/);
  });

  it("records prepayments/overpayments, applies credit notes and prepayments, and refunds them", () => {
    const { document, sales, rent, ar, ap, bank } = fixture();
    const customer = toolCreateCustomer(document, "USD", { name: "Credit Client" });
    const vendor = toolCreateVendor(document, "USD", { name: "Credit Vendor" });
    const makeInvoice = (number: string, amount: string) => {
      const invoice = toolCreateInvoice(document, "USD", {
        customer_id: customer.customer_id,
        invoice_number: number,
        date_opened: "2026-02-01",
      });
      toolAddInvoiceLine(document, {
        invoice_id: invoice.invoice_id,
        date: "2026-02-01",
        description: "Work",
        quantity: "1",
        unit_price: amount,
        income_account_id: sales.guid,
      });
      toolPostInvoice(
        document,
        {
          invoice_id: invoice.invoice_id,
          receivable_account_id: ar.guid,
          posted_date: "2026-02-02",
        },
        "USD",
      );
      return invoice;
    };
    const invoice = makeInvoice("INV-PRE", "100.00");
    const prepayment = toolRecordPrepayment(document, "USD", {
      kind: "customer",
      party_id: customer.customer_id,
      account_id: bank.guid,
      control_account_id: ar.guid,
      amount: "150.00",
      date: "2026-02-01",
      description: "Upfront deposit",
    });
    expect(prepayment).toMatchObject({ kind: "customer", amount: "150.00" });
    expect(
      equalsMoney(
        document.lotBalance(ar.guid, prepayment.lot_id),
        money(-15000n, 100n),
      ),
    ).toBe(true);
    expect(
      toolListLots(document, { account_id: ar.guid, open_only: true }).lots,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          lot_id: prepayment.lot_id,
          balance: "-150.00",
        }),
      ]),
    );
    const applied = toolApplyCredit(document, "USD", {
      target_kind: "invoice",
      target_id: invoice.invoice_id,
      credit_lot_id: prepayment.lot_id,
      date: "2026-02-03",
    });
    expect(applied).toMatchObject({
      applied: "100.00",
      remaining_credit: "-50.00",
      remaining_outstanding: "0.00",
    });
    expect(() =>
      toolApplyCredit(document, "USD", {
        target_kind: "invoice",
        target_id: invoice.invoice_id,
        credit_lot_id: prepayment.lot_id,
        date: "2026-02-03",
      }),
    ).toThrow(/no outstanding balance/);
    const refunded = toolRefundPrepayment(document, "USD", {
      lot_id: prepayment.lot_id,
      account_id: bank.guid,
      amount: "20.00",
      date: "2026-02-04",
    });
    expect(refunded).toMatchObject({
      amount: "20.00",
      remaining_credit: "-30.00",
    });
    toolRefundPrepayment(document, "USD", {
      lot_id: prepayment.lot_id,
      account_id: bank.guid,
      date: "2026-02-05",
    });
    expect(
      equalsMoney(document.lotBalance(ar.guid, prepayment.lot_id), money(0n)),
    ).toBe(true);

    // Credit note applied to an invoice.
    const invoice2 = makeInvoice("INV-CN", "40.00");
    const creditNote = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "CN-APPLY",
      date_opened: "2026-02-06",
      credit_note: true,
    });
    toolAddInvoiceLine(document, {
      invoice_id: creditNote.invoice_id,
      date: "2026-02-06",
      description: "Return",
      quantity: "1",
      unit_price: "40.00",
      income_account_id: sales.guid,
    });
    toolPostInvoice(
      document,
      {
        invoice_id: creditNote.invoice_id,
        receivable_account_id: ar.guid,
        posted_date: "2026-02-07",
      },
      "USD",
    );
    const creditApplied = toolApplyCredit(document, "USD", {
      target_kind: "invoice",
      target_id: invoice2.invoice_id,
      credit_note_id: creditNote.invoice_id,
      date: "2026-02-08",
    });
    expect(creditApplied).toMatchObject({
      applied: "40.00",
      remaining_credit: "0.00",
      remaining_outstanding: "0.00",
    });

    // Invoice overpayment becomes a prepayment lot.
    const invoice3 = makeInvoice("INV-OVER", "30.00");
    const overpaid = toolPayInvoice(document, "USD", {
      invoice_id: invoice3.invoice_id,
      account_id: bank.guid,
      amount: "50.00",
      date: "2026-02-09",
      allow_overpayment: true,
    });
    expect(overpaid).toMatchObject({
      amount: "50.00",
      outstanding: "0.00",
      overpayment: "20.00",
    });
    const overLot = overpaid.overpayment_lot_id as string;
    expect(
      equalsMoney(document.lotBalance(ar.guid, overLot), money(-2000n, 100n)),
    ).toBe(true);
    expect(() =>
      toolPayInvoice(document, "USD", {
        invoice_id: invoice2.invoice_id,
        account_id: bank.guid,
        amount: "1.00",
        date: "2026-02-10",
      }),
    ).toThrow(/no more than the outstanding balance/);
    const invoice4 = makeInvoice("INV-NEXT", "20.00");
    toolApplyCredit(document, "USD", {
      target_kind: "invoice",
      target_id: invoice4.invoice_id,
      credit_lot_id: overLot,
      date: "2026-02-10",
    });
    expect(equalsMoney(document.lotBalance(ar.guid, overLot), money(0n))).toBe(true);

    // Vendor prepayment applied to a bill, then refunded.
    const bill = toolCreateBill(document, "USD", {
      vendor_id: vendor.vendor_id,
      bill_number: "BILL-PRE",
      date_opened: "2026-02-01",
    });
    toolAddBillLine(document, {
      bill_id: bill.bill_id,
      date: "2026-02-01",
      description: "Rent",
      quantity: "1",
      unit_price: "80.00",
      expense_account_id: rent.guid,
    });
    toolPostBill(
      document,
      {
        bill_id: bill.bill_id,
        payable_account_id: ap.guid,
        posted_date: "2026-02-02",
      },
      "USD",
    );
    const vendorPrepay = toolRecordPrepayment(document, "USD", {
      kind: "vendor",
      party_id: vendor.vendor_id,
      account_id: bank.guid,
      control_account_id: ap.guid,
      amount: "100.00",
      date: "2026-02-01",
    });
    expect(
      equalsMoney(
        document.lotBalance(ap.guid, vendorPrepay.lot_id),
        money(10000n, 100n),
      ),
    ).toBe(true);
    const vendorApplied = toolApplyCredit(document, "USD", {
      target_kind: "bill",
      target_id: bill.bill_id,
      credit_lot_id: vendorPrepay.lot_id,
      date: "2026-02-03",
    });
    expect(vendorApplied).toMatchObject({
      applied: "80.00",
      remaining_credit: "20.00",
      remaining_outstanding: "0.00",
    });
    const vendorRefund = toolRefundPrepayment(document, "USD", {
      lot_id: vendorPrepay.lot_id,
      account_id: bank.guid,
      date: "2026-02-04",
    });
    expect(vendorRefund).toMatchObject({
      amount: "20.00",
      remaining_credit: "0.00",
    });
  });

  it("records a stock split and reports lot-based capital gains", () => {
    const { document, bank } = fixture();
    const stock = document.createAccount(
      {
        name: "Brokerage",
        type: "STOCK",
        parentGuid: document.accounts().find((a) => a.type === "ROOT")?.guid ?? null,
        commodity: { space: "NASDAQ", id: "ACME" },
        commodityScu: 10000,
      },
      newGuid(),
    );
    const lotId = newGuid();
    document.createLot(stock.guid, lotId, { title: "ACME lot" });
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-05 00:00:00 +0000",
        dateEntered: "2026-01-05 00:00:00 +0000",
        description: "Buy ACME",
        splits: [
          {
            accountGuid: stock.guid,
            value: money(151234n, 100n),
            quantity: money(10n),
            lotGuid: lotId,
          },
          { accountGuid: bank.guid, value: money(-151234n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-02-20 00:00:00 +0000",
        dateEntered: "2026-02-20 00:00:00 +0000",
        description: "Sell ACME",
        splits: [
          {
            accountGuid: stock.guid,
            value: money(-80000n, 100n),
            quantity: money(-4n),
            lotGuid: lotId,
          },
          { accountGuid: bank.guid, value: money(80000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    const beforeSplit = toolCapitalGains(document, {
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(beforeSplit.rows[0]).toMatchObject({
      account_id: stock.guid,
      symbol: "ACME",
      lot_id: lotId,
      acquired_quantity: "10",
      sold_quantity: "4",
      remaining_quantity: "6",
      proceeds: "800.00",
      realized_gain: "195.06", // display rounds 195.064
    });
    expect(beforeSplit.totals.proceeds).toBe("800.00");

    const split = toolStockSplit(document, "USD", {
      account_id: stock.guid,
      date: "2026-03-01",
      ratio: "2",
    });
    expect(split).toMatchObject({
      ratio: "2",
      shares_before: "6",
      shares_after: "12",
      splits_created: 1,
    });
    const afterSplit = toolCapitalGains(document, {
      from: "2026-03-01",
      to: "2026-03-31",
    });
    // No sale in March: the lot is still open with 12 shares.
    expect(afterSplit.rows).toHaveLength(1);
    expect(afterSplit.rows[0]).toMatchObject({
      remaining_quantity: "12",
      sold_quantity: "0",
    });
    expect(afterSplit.totals.realized_gain).toBe("0.00");
    expect(() =>
      toolStockSplit(document, "USD", {
        account_id: bank.guid,
        date: "2026-03-01",
        ratio: "2",
      }),
    ).toThrow(/STOCK or MUTUAL/);
    expect(() =>
      toolStockSplit(document, "USD", {
        account_id: stock.guid,
        date: "2026-03-01",
        ratio: "1",
      }),
    ).toThrow(/must not be 1/);
  });

  it("posts a multi-commodity exchange through GnuCash-style Trading accounts", () => {
    const { document, bank } = fixture();
    const root = document.accounts().find((account) => account.type === "ROOT");
    if (!root) throw new Error("missing root");
    const eur = document.createAccount(
      {
        name: "EUR Savings",
        type: "BANK",
        parentGuid: root.guid,
        commodity: { space: "CURRENCY", id: "EUR" },
      },
      newGuid(),
    );
    const result = toolRecordExchange(document, "USD", {
      from_account_id: bank.guid,
      to_account_id: eur.guid,
      from_amount: "108",
      to_amount: "100",
      date: "2026-02-01",
      description: "Buy euros",
    });
    expect(result).toMatchObject({
      from_account_id: bank.guid,
      to_account_id: eur.guid,
      from_amount: "108.000000",
      to_amount: "100.000000",
      value: "108.00",
    });
    const tx = document.transaction(result.transaction_id);
    expect(tx?.splits).toHaveLength(4);
    expect(tx?.splits.reduce((sum, split) => sum + split.value.num, 0n)).toBe(0n);
    // EUR quantity cancels between the EUR account and its Trading account,
    // and likewise for USD.
    const quantityByCommodity = new Map<string, bigint>();
    for (const split of tx?.splits ?? []) {
      const account = document.account(split.accountGuid);
      const commodity = account?.commodity?.id ?? "USD";
      quantityByCommodity.set(
        commodity,
        (quantityByCommodity.get(commodity) ?? 0n) + split.quantity.num,
      );
    }
    expect(quantityByCommodity.get("EUR")).toBe(0n);
    expect(quantityByCommodity.get("USD")).toBe(0n);
    const tradingAccounts = document
      .accounts()
      .filter((account) => account.type === "TRADING" && !account.placeholder);
    expect(tradingAccounts.map((account) => account.commodity?.id).sort()).toEqual([
      "EUR",
      "USD",
    ]);
    expect(() =>
      toolRecordExchange(document, "USD", {
        from_account_id: bank.guid,
        to_account_id: bank.guid,
        from_amount: "1",
        to_amount: "1",
        date: "2026-02-01",
      }),
    ).toThrow(/different/);
  });

  it("serves the new report tools with exact formatted values", () => {
    const { document, accounts, sales, ar, bank } = fixture();
    const fromSplits = document.transactions().flatMap((transaction) =>
      transaction.splits.map((split) => ({
        accountGuid: split.accountGuid,
        value: split.value,
        date: transaction.datePosted,
        transactionGuid: transaction.guid,
        description: transaction.description,
      })),
    );
    const ledger = toolGeneralLedger(document, accounts, fromSplits, {
      from: "2026-01-01",
      to: "2026-01-31",
      account_id: bank.guid,
    });
    expect(ledger.accounts).toHaveLength(1);
    expect(ledger.accounts[0]).toMatchObject({
      account_id: bank.guid,
      opening_balance: "0.00",
      ending_balance: "100.00",
      total_debits: "100.00",
    });
    expect(ledger.accounts[0]?.rows[0]?.transfer_account).toBe("Sales");

    const average = toolAverageBalance(document, accounts, fromSplits, {
      from: "2026-01-01",
      to: "2026-01-10",
      account_id: bank.guid,
    });
    expect(average.days).toBe(10);
    // 4 days at 0 and 6 days at 100 -> 60 average
    expect(average.rows[0]?.average_balance).toBe("60.00");

    const customer = toolCreateCustomer(document, "USD", {
      name: "Report Client",
      tax_included: "NO",
    });
    const taxAccount = document.accounts().find((a) => a.type === "LIABILITY");
    if (!taxAccount) throw new Error("missing liability");
    const table = toolCreateTaxTable(document, {
      name: "VAT 10%",
      entries: [{ account_id: taxAccount.guid, amount: "10", type: "PERCENT" }],
    });
    const invoice = toolCreateInvoice(document, "USD", {
      customer_id: customer.customer_id,
      invoice_number: "TAX-1",
      date_opened: "2026-01-02",
    });
    toolAddInvoiceLine(document, {
      invoice_id: invoice.invoice_id,
      date: "2026-01-02",
      description: "Taxed sale",
      quantity: "1",
      unit_price: "100.00",
      income_account_id: sales.guid,
      taxable: true,
      tax_table_id: table.tax_table_id,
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
    const tax = toolSalesTaxSummary(document, {
      from: "2026-01-01",
      to: "2026-12-31",
    });
    expect(tax.rows).toHaveLength(1);
    expect(tax.rows[0]).toMatchObject({
      tax_table_name: "VAT 10%",
      taxable_sales: "100.00",
      sales_tax: "10.00",
      net_tax_payable: "10.00",
    });
    expect(tax.totals.net_tax_payable).toBe("10.00");

    const summary = toolBusinessSummary(document, { kind: "customer" });
    expect(summary.rows[0]).toMatchObject({
      name: "Report Client",
      document_count: 1,
      total: "110.00",
      outstanding: "110.00",
    });

    const budget = toolCreateBudget(document, {
      name: "Plan",
      start: "2026-01-01",
      period_type: "month",
      period_count: 1,
    });
    toolSetBudgetAmount(document, {
      budget_id: budget.budget_id,
      account_id: sales.guid,
      period_index: 0,
      amount: "-200.00",
    });
    toolSetBudgetAmount(document, {
      budget_id: budget.budget_id,
      account_id: bank.guid,
      period_index: 0,
      amount: "0.00",
    });
    const incomeStatement = toolBudgetIncomeStatement(document, accounts, {
      budget_id: budget.budget_id,
    });
    expect(incomeStatement.actual.revenue).toBe("200.00");
    expect(incomeStatement.budgeted.revenue).toBe("200.00");
    const balanceSheet = toolBudgetBalanceSheet(document, accounts, {
      budget_id: budget.budget_id,
    });
    expect(balanceSheet.actual.assets).toBe("210.00");
    expect(balanceSheet.actual.balanced).toBe(true);

    const chart = toolChartReport(accounts, fromSplits, {
      kind: "income",
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(chart.points).toHaveLength(1);
    expect(chart.points[0]?.value).toBe("100.00");
    expect(chart.total).toBe("100.00");
    expect(
      toolChartReport(accounts, fromSplits, {
        kind: "net-worth",
        from: "2026-01-01",
        to: "2026-01-31",
      }).points[0]?.value,
    ).toBe("100.00");
  });
});

describe("MCP duplicate transaction", () => {
  it("duplicates with fresh guids, clears reconcile/lot metadata and applies overrides", () => {
    const { document, bank, sales, transaction } = fixture();
    const [bankSplit, salesSplit] = transaction.splits;
    if (!bankSplit || !salesSplit) throw new Error("missing splits");
    document.updateTransaction(transaction.guid, {
      num: "100",
      description: "Original sale",
      splits: [
        {
          splitGuid: bankSplit.guid as ReturnType<typeof newGuid>,
          accountGuid: bank.guid,
          value: money(10000n, 100n),
          memo: "Deposit",
          action: "DEP",
          reconcileState: "y",
          reconcileDate: "2026-01-31 00:00:00 +0000",
        },
        {
          splitGuid: salesSplit.guid as ReturnType<typeof newGuid>,
          accountGuid: sales.guid,
          value: money(-10000n, 100n),
          memo: "Revenue",
          action: "SALE",
          reconcileState: "n",
        },
      ],
    });
    const copied = toolDuplicateTransaction(document, "USD", {
      transaction_id: transaction.guid,
      date: "2026-02-05",
      num: "101",
      description: "Copied sale",
    });
    expect(copied).toMatchObject({
      duplicated_from: transaction.guid,
      date: "2026-02-05",
      num: "101",
      description: "Copied sale",
    });
    expect(copied.transaction_id).not.toBe(transaction.guid);
    const duplicate = document.transaction(copied.transaction_id);
    expect(duplicate).toMatchObject({
      num: "101",
      description: "Copied sale",
    });
    expect(duplicate?.datePosted.slice(0, 10)).toBe("2026-02-05");
    expect(duplicate?.splits).toHaveLength(2);
    expect(duplicate?.splits[0]).toMatchObject({
      accountGuid: bank.guid,
      value: money(10000n, 100n),
      memo: "Deposit",
      action: "DEP",
      reconcileState: "n",
      reconcileDate: null,
      lotGuid: null,
    });
    expect(duplicate?.splits[1]).toMatchObject({
      accountGuid: sales.guid,
      value: money(-10000n, 100n),
      memo: "Revenue",
      action: "SALE",
    });
    expect(duplicate?.splits[0]?.guid).not.toBe(bankSplit.guid);
    expect(() =>
      toolDuplicateTransaction(document, "USD", { transaction_id: "f".repeat(32) }),
    ).toThrow(/unknown transaction_id/);
  });
});

function accountRows(document: GncXmlDocument) {
  return document.accounts().map((account) => ({
    guid: account.guid,
    account_type: account.type,
  }));
}

describe("MCP account and transaction extra fields", () => {
  it("creates/updates account notes and color and returns them in list_accounts views", async () => {
    const { document } = fixture();
    const { toolCreateAccount, toolUpdateAccount } = await import(
      "./mcp-write-tools.ts"
    );
    const { toolListAccounts } = await import("./mcp-tools.ts");
    const created = toolCreateAccount(
      document,
      accountRows(document),
      ["BANK", "EXPENSE"],
      "USD",
      {
        name: "Notes Account",
        type: "BANK",
        notes: "Opened for payroll",
        color: "#2563eb",
      },
    );
    const view = toolListAccounts(document, accountRows(document), {}).accounts.find(
      (account) => account.guid === created.account_id,
    );
    expect(view).toMatchObject({ notes: "Opened for payroll", color: "#2563eb" });
    toolUpdateAccount(document, accountRows(document), ["BANK", "EXPENSE"], {
      account_id: created.account_id,
      notes: null,
      color: null,
    });
    expect(document.account(created.account_id)).toMatchObject({
      notes: "",
      color: null,
    });
  });

  it("passes split memo/action and transaction notes through create/update transactions", async () => {
    const { document, bank, sales } = fixture();
    const { toolCreateTransaction, toolUpdateTransaction } = await import(
      "./mcp-write-tools.ts"
    );
    const { toolGetTransaction } = await import("./mcp-tools.ts");
    const created = toolCreateTransaction(
      document,
      accountRows(document),
      "USD",
      {
        date: "2026-03-01",
        description: "Actioned sale",
        notes: "Invoice 42",
        splits: [
          { account_id: bank.guid, amount: "25.00", memo: "Deposit", action: "DEP" },
          { account_id: sales.guid, amount: "-25.00", memo: "Revenue", action: "SALE" },
        ],
      },
      false,
    );
    if (!("transaction_id" in created)) throw new Error("expected posted transaction");
    expect(
      toolGetTransaction(document, { transaction_id: created.transaction_id }),
    ).toMatchObject({
      transaction: {
        notes: "Invoice 42",
        splits: expect.arrayContaining([
          expect.objectContaining({
            accountGuid: bank.guid,
            memo: "Deposit",
            action: "DEP",
          }),
          expect.objectContaining({
            accountGuid: sales.guid,
            memo: "Revenue",
            action: "SALE",
          }),
        ]),
      },
    });
    toolUpdateTransaction(
      document,
      accountRows(document),
      "USD",
      {
        transaction_id: created.transaction_id,
        notes: "Updated note",
        splits: [
          { account_id: bank.guid, amount: "30.00", memo: "Deposit2", action: "DEP2" },
          {
            account_id: sales.guid,
            amount: "-30.00",
            memo: "Revenue2",
            action: "SALE2",
          },
        ],
      },
      false,
    );
    expect(
      toolGetTransaction(document, { transaction_id: created.transaction_id }),
    ).toMatchObject({
      transaction: {
        notes: "Updated note",
        splits: expect.arrayContaining([
          expect.objectContaining({
            accountGuid: bank.guid,
            memo: "Deposit2",
            action: "DEP2",
          }),
          expect.objectContaining({
            accountGuid: sales.guid,
            memo: "Revenue2",
            action: "SALE2",
          }),
        ]),
      },
    });
  });
});
