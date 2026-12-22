// SPDX-License-Identifier: AGPL-3.0-only

import {
  ACCOUNT_TYPES,
  GncXmlDocument,
  money,
  newGuid,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { toAccountView } from "./account-view.ts";
import { documentAgingReport } from "./business-reports.ts";
import { balanceForecastReport } from "./forecast-reports.ts";
import { MCP_TOOL_DEFINITIONS } from "./mcp-tools.ts";
import {
  toolAssignSplitLot,
  toolConvertMoney,
  toolCreateAccount,
  toolCreateLot,
  toolCreatePrice,
  toolDeleteLot,
  toolUpdateAccount,
  toolUpdatePrice,
} from "./mcp-write-tools.ts";
import { futureScheduledTransactionsSummary } from "./report-extras.ts";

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
      {
        name,
        type,
        parentGuid: root.guid,
        commodity: USD,
      },
      newGuid(),
    );
  const bank = make("Checking", "BANK");
  const income = make("Sales", "INCOME");
  const ar = make("A/R", "RECEIVABLE");
  return { document, root, bank, income, ar };
}

function accountRows(document: GncXmlDocument) {
  return document.accounts().map((account) => ({
    guid: account.guid,
    name: account.name,
    account_type: account.type,
    parent_guid: account.parentGuid,
    placeholder: account.placeholder,
  }));
}

describe("release parity round 3 MCP tools and web data", () => {
  it("registers the new lot tools with annotations (174 tools total)", () => {
    expect(MCP_TOOL_DEFINITIONS).toHaveLength(174);
    const byName = new Map(
      MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool] as const),
    );
    for (const name of ["create_lot", "delete_lot", "assign_split_lot"]) {
      const tool = byName.get(name);
      expect(tool, name).toBeDefined();
      expect(tool?.title.length).toBeGreaterThan(0);
      expect(typeof tool?.annotations.readOnlyHint).toBe("boolean");
      expect(typeof tool?.annotations.destructiveHint).toBe("boolean");
      expect(typeof tool?.annotations.openWorldHint).toBe("boolean");
    }
    expect(byName.get("update_book_options")?.annotations.destructiveHint).toBe(true);
    expect(byName.get("check_and_repair")?.annotations.destructiveHint).toBe(true);
    expect(byName.get("renumber_subaccounts")?.annotations.destructiveHint).toBe(true);
    expect(byName.get("cascade_account_properties")?.annotations.destructiveHint).toBe(
      true,
    );
    expect(byName.get("update_lot")?.annotations.destructiveHint).toBe(true);
  });

  it("save_report advertises every report type the web saved-report page supports", () => {
    const saveReport = MCP_TOOL_DEFINITIONS.find((tool) => tool.name === "save_report");
    const schema = saveReport?.inputSchema.properties as
      | { report_type?: { enum?: string[] } }
      | undefined;
    for (const reportType of [
      "advanced-portfolio",
      "investment-lots",
      "ifrs-cost-basis",
      "price-scatter",
      "balance-forecast",
      "transaction-breakdown",
    ]) {
      expect(schema?.report_type?.enum).toContain(reportType);
    }
  });

  it("creates, links, unlinks and deletes GnuCash lots on a fresh book", () => {
    const { document, bank, income, ar } = fixture();
    const rows = accountRows(document);
    const lot = toolCreateLot(document, rows, {
      account_id: ar.guid,
      title: "Invoice 100",
      notes: "customer lot",
    });
    expect(lot).toMatchObject({
      account_id: ar.guid,
      title: "Invoice 100",
      notes: "customer lot",
    });
    expect(document.lot(lot.lot_id)).toMatchObject({ title: "Invoice 100" });

    const tx = document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-03-01 10:59:00 +0000",
        dateEntered: "2026-03-01 10:59:00 +0000",
        description: "Sale",
        splits: [
          { accountGuid: ar.guid, value: money(2500n, 100n) },
          { accountGuid: income.guid, value: money(-2500n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    const splitId = tx.splits[0]?.guid as string;
    const assigned = toolAssignSplitLot(document, {
      transaction_id: tx.guid,
      split_id: splitId,
      lot_id: lot.lot_id,
    });
    expect(assigned).toMatchObject({
      transaction_id: tx.guid,
      split_id: splitId,
      lot_id: lot.lot_id,
    });
    expect(document.transaction(tx.guid)?.splits[0]?.lotGuid).toBe(lot.lot_id);
    const cleared = toolAssignSplitLot(document, {
      transaction_id: tx.guid,
      split_id: splitId,
      lot_id: null,
    });
    expect(cleared.lot_id).toBeNull();
    expect(document.transaction(tx.guid)?.splits[0]?.lotGuid).toBeNull();
    expect(toolDeleteLot(document, { lot_id: lot.lot_id })).toMatchObject({
      lot_id: lot.lot_id,
      account_id: ar.guid,
    });
    expect(document.lot(lot.lot_id)).toBeUndefined();

    // A lot with splits assigned cannot be deleted, and a lot must match the
    // split's account.
    const second = toolCreateLot(document, rows, {
      account_id: ar.guid,
      title: "Invoice 101",
    });
    toolAssignSplitLot(document, {
      transaction_id: tx.guid,
      split_id: splitId,
      lot_id: second.lot_id,
    });
    expect(() => toolDeleteLot(document, { lot_id: second.lot_id })).toThrow();
    const bankLot = toolCreateLot(document, rows, { account_id: bank.guid });
    expect(() =>
      toolAssignSplitLot(document, {
        transaction_id: tx.guid,
        split_id: splitId,
        lot_id: bankLot.lot_id,
      }),
    ).toThrow();
  });

  it("exposes GnuCash 5 balance limits and auto-interest through account tools", () => {
    const { document, bank } = fixture();
    const rows = accountRows(document);
    const created = toolCreateAccount(document, rows, ACCOUNT_TYPES, "USD", {
      name: "Savings",
      type: "SAVINGS",
      higher_balance_limit: "5000.00",
      lower_balance_limit: "-100.00",
      balance_limit_includes_subaccounts: true,
      auto_interest_transfer: true,
    });
    const createdAccount = document.account(created.account_id);
    expect(createdAccount).toMatchObject({
      higherBalanceLimit: money(500000n, 100n),
      lowerBalanceLimit: money(-10000n, 100n),
      balanceLimitIncludesSubaccounts: true,
      autoInterestTransfer: true,
    });
    expect(
      toAccountView(document, createdAccount as NonNullable<typeof createdAccount>),
    ).toMatchObject({
      higherBalanceLimit: "5000",
      lowerBalanceLimit: "-100",
      balanceLimitIncludesSubaccounts: true,
      autoInterestTransfer: true,
    });

    toolUpdateAccount(document, accountRows(document), ACCOUNT_TYPES, {
      account_id: bank.guid,
      higher_balance_limit: "100",
      lower_balance_limit: null,
      auto_interest_transfer: false,
    });
    expect(document.account(bank.guid)).toMatchObject({
      higherBalanceLimit: money(100n),
      lowerBalanceLimit: null,
      balanceLimitIncludesSubaccounts: false,
      autoInterestTransfer: false,
    });
  });

  it("keeps exact rational precision for prices and conversions in MCP utilities", () => {
    const { document } = fixture();
    const created = toolCreatePrice(document, {
      commodity_space: "CURRENCY",
      commodity_id: "EUR",
      currency_space: "CURRENCY",
      currency_id: "USD",
      time: "2026-01-01",
      value: "1.23456789",
    });
    expect(document.price(created.price_id)?.value).toEqual(
      money(123456789n, 100000000n),
    );
    toolUpdatePrice(document, {
      price_id: created.price_id,
      value: "0.00012345",
    });
    expect(document.price(created.price_id)?.value).toEqual(money(12345n, 100000000n));
    const converted = toolConvertMoney(document, {
      amount: "1.5",
      from_space: "CURRENCY",
      from_id: "EUR",
      to_space: "CURRENCY",
      to_id: "USD",
      as_of: "2026-01-01",
    });
    expect(converted.amount).toBe("0.000185175");
  });

  it("evaluates scheduled split formulas in the Future Scheduled and Balance Forecast reports", () => {
    const { document, bank, income } = fixture();
    document.createScheduledTransaction(
      {
        name: "Formula income",
        description: "Formula income",
        currency: USD,
        start: "2026-03-01",
        recurrence: {
          periodType: "month",
          multiplier: 1,
          start: "2026-03-01",
          weekendAdjust: "none",
        },
        templateSplits: [
          { accountGuid: bank.guid, value: money(10000n, 100n), formula: "100 / 3" },
          { accountGuid: income.guid, value: money(-10000n, 100n), formula: "100 / 3" },
        ],
      },
      {
        scheduledTransaction: newGuid(),
        templateAccount: newGuid(),
        templateTransaction: newGuid(),
        templateRoot: newGuid(),
        templateSplits: [newGuid(), newGuid()],
      },
    );
    const reportAccounts = document.accounts().map((account) => ({
      guid: account.guid,
      name: account.name,
      account_type: account.type,
      parent_guid: account.parentGuid,
      placeholder: account.placeholder,
    }));
    const summary = futureScheduledTransactionsSummary(
      reportAccounts,
      document.scheduledTransactions(),
      { from: "2026-03-01", to: "2026-03-31" },
    );
    expect(summary.occurrences).toHaveLength(1);
    expect(summary.occurrences[0]?.splits[0]?.amount).toEqual(money(100n, 3n));

    const forecast = balanceForecastReport(document, reportAccounts, {
      accountGuids: [bank.guid],
      from: "2026-03-01",
      to: "2026-03-31",
      interval: "month",
      currency: "USD",
    });
    expect(forecast.endingBalance).toEqual(money(100n, 3n));
  });

  it("computes aging as of the selected date, ignoring future documents and later payments", () => {
    const { document, ar, income } = fixture();
    const customer = document.createCustomer(
      { name: "Aging Client", currency: USD },
      newGuid(),
    );
    const invoice = document.createInvoice(
      {
        customerGuid: customer.guid,
        invoiceNumber: "INV-AGING",
        dateOpened: "2026-01-15",
        currency: USD,
      },
      newGuid(),
    );
    document.addInvoiceEntry(
      {
        invoiceGuid: invoice.guid,
        date: "2026-01-15",
        description: "Services",
        quantity: money(1n),
        unitPrice: money(10000n, 100n),
        incomeAccountGuid: income.guid,
      },
      newGuid(),
    );
    const postedTx = document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-15 00:00:00 +0000",
        dateEntered: "2026-01-15 00:00:00 +0000",
        description: "Invoice INV-AGING",
        splits: [
          { accountGuid: ar.guid, value: money(10000n, 100n) },
          { accountGuid: income.guid, value: money(-10000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    const lotId = newGuid();
    document.markInvoicePosted(invoice.guid, "2026-01-15", postedTx.guid, ar.guid, {
      lotGuid: lotId,
    });
    // A later payment and a later invoice must not affect January 31 aging.
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-02-20 00:00:00 +0000",
        dateEntered: "2026-02-20 00:00:00 +0000",
        description: "Later payment",
        splits: [
          { accountGuid: ar.guid, value: money(-4000n, 100n), lotGuid: lotId },
          { accountGuid: income.guid, value: money(4000n, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
    document.createInvoice(
      {
        customerGuid: customer.guid,
        invoiceNumber: "INV-FUTURE",
        dateOpened: "2026-02-01",
        currency: USD,
      },
      newGuid(),
    );
    const jan = documentAgingReport(document, "receivable", "2026-01-31");
    expect(jan.rows).toHaveLength(1);
    expect(jan.rows[0]?.number).toBe("INV-AGING");
    expect(jan.rows[0]?.outstanding).toEqual(money(100n));
    const feb = documentAgingReport(document, "receivable", "2026-02-28");
    expect(feb.rows.find((row) => row.number === "INV-AGING")?.outstanding).toEqual(
      money(60n),
    );
  });
});
