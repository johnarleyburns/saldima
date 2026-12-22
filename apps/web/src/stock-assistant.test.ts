// SPDX-License-Identifier: AGPL-3.0-only

import {
  addMoney,
  equalsMoney,
  GncXmlDocument,
  money,
  newGuid,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { toolStockTransactionAssistant } from "./mcp-write-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };
const NASDAQ = { space: "NASDAQ", id: "ACME" };

function fixture() {
  const doc = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "a".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = doc.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("missing root");
  const make = (name: string, type: string, commodity = USD) =>
    doc.createAccount({ name, type, parentGuid: root.guid, commodity }, newGuid());
  const cash = make("Checking", "BANK");
  const stock = make("ACME", "STOCK", NASDAQ);
  const fees = make("Brokerage Fees", "EXPENSE");
  const income = make("Dividend Income", "INCOME");
  const gains = make("Capital Gains", "INCOME");
  return { doc, cash, stock, fees, income, gains };
}

describe("Stock Transaction Assistant", () => {
  it("posts buys with expensed or capitalized fees and sells with capital gain", () => {
    const { doc, cash, stock, fees, income, gains } = fixture();
    const buy = toolStockTransactionAssistant(doc, "USD", {
      account_id: stock.guid,
      type: "buy",
      date: "2026-01-05",
      shares: "10",
      price: "100",
      cash_account_id: cash.guid,
      fee_account_id: fees.guid,
      fee_amount: "10",
      memo: "first buy",
    });
    expect(buy).toMatchObject({
      account_id: stock.guid,
      type: "buy",
      splits_created: 3,
      shares: "10",
      amount: "1000.00",
      fee: "10.00",
      capital_gain_transaction_id: null,
    });
    const buyTx = doc.transaction(buy.transaction_ids[0] as string);
    expect(buyTx?.splits).toHaveLength(3);
    expect(
      equalsMoney(
        buyTx?.splits.reduce((sum, split) => addMoney(sum, split.value), money(0n)) ??
          money(1n),
        money(0n),
      ),
    ).toBe(true);
    expect(
      equalsMoney(
        buyTx?.splits.find((split) => split.accountGuid === stock.guid)?.value ??
          money(0n),
        money(1000n),
      ),
    ).toBe(true);

    const sell = toolStockTransactionAssistant(doc, "USD", {
      account_id: stock.guid,
      type: "sell",
      date: "2026-02-05",
      shares: "5",
      price: "120",
      cash_account_id: cash.guid,
      fee_account_id: fees.guid,
      fee_amount: "5",
      income_account_id: income.guid,
      capital_gain_account_id: gains.guid,
      capital_gain: "95",
    });
    expect(sell).toMatchObject({
      type: "sell",
      splits_created: 3,
      shares: "5",
      amount: "600.00",
      fee: "5.00",
    });
    expect(sell.capital_gain_transaction_id).toBeTruthy();
    expect(sell.transaction_ids).toHaveLength(2);
    const gainTx = doc.transaction(sell.capital_gain_transaction_id as string);
    expect(gainTx?.splits).toHaveLength(2);
    expect(
      equalsMoney(
        gainTx?.splits.find((split) => split.accountGuid === gains.guid)?.value ??
          money(0n),
        money(-95n),
      ),
    ).toBe(true);

    const dividend = toolStockTransactionAssistant(doc, "USD", {
      account_id: stock.guid,
      type: "dividend",
      date: "2026-03-01",
      amount: "12.50",
      cash_account_id: cash.guid,
      income_account_id: income.guid,
    });
    expect(dividend).toMatchObject({ splits_created: 2, amount: "12.50" });
    const roc = toolStockTransactionAssistant(doc, "USD", {
      account_id: stock.guid,
      type: "return-of-capital",
      date: "2026-03-02",
      amount: "2.00",
      cash_account_id: cash.guid,
    });
    expect(roc).toMatchObject({ splits_created: 2, amount: "2.00" });
    const split = toolStockTransactionAssistant(doc, "USD", {
      account_id: stock.guid,
      type: "stock-split",
      date: "2026-03-10",
      ratio: "2",
    });
    expect(split).toMatchObject({ shares: "10", splits_created: 1 });
    const reverse = toolStockTransactionAssistant(doc, "USD", {
      account_id: stock.guid,
      type: "reverse-split",
      date: "2026-03-11",
      ratio: "2",
    });
    expect(reverse).toMatchObject({ shares: "5" });
    expect(() =>
      toolStockTransactionAssistant(doc, "USD", {
        account_id: stock.guid,
        type: "sell",
        date: "2026-03-12",
        shares: "1",
        price: "1",
      }),
    ).toThrow(/cash account/);
  });
});
