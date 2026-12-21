// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  financialCalculator,
  formatDecimal,
  loanRepaymentSchedule,
  periodicRateFromAnnualPercent,
} from "./finance.ts";
import { addMoney, equalsMoney, formatMoney, money, parseDecimal } from "./money.ts";

describe("financial calculator", () => {
  it("computes future value with a periodic rate and payment", () => {
    const result = financialCalculator({
      solveFor: "future_value",
      presentValue: parseDecimal("1000"),
      payment: parseDecimal("-100"),
      periodicRate: parseDecimal("0.01"),
      periods: 12,
    });
    // 1000*1.01^12 - 100*((1.01^12-1)/0.01)
    expect(result.futureValue).toBe("-141.425271");
    expect(result.formula).toContain("FV = PV*(1+r)^n");
  });

  it("computes present value as the exact inverse", () => {
    const future = financialCalculator({
      solveFor: "future_value",
      presentValue: parseDecimal("1000"),
      payment: parseDecimal("-100"),
      periodicRate: parseDecimal("0.005"),
      periods: 24,
    });
    const back = financialCalculator({
      solveFor: "present_value",
      futureValue: parseDecimal(future.futureValue),
      payment: parseDecimal("-100"),
      periodicRate: parseDecimal("0.005"),
      periods: 24,
    });
    expect(Number(back.presentValue)).toBeCloseTo(1000, 4);
  });

  it("computes the payment for a loan", () => {
    const result = financialCalculator({
      solveFor: "payment",
      presentValue: parseDecimal("10000"),
      futureValue: parseDecimal("0"),
      periodicRate: parseDecimal("0.005"),
      periods: 60,
    });
    // 10000 * 0.005 / (1 - 1.005^-60) = -193.33...
    expect(result.payment).toBe("-193.328015");
  });

  it("handles zero interest rates", () => {
    expect(
      financialCalculator({
        solveFor: "future_value",
        presentValue: parseDecimal("100"),
        payment: parseDecimal("25"),
        periodicRate: parseDecimal("0"),
        periods: 4,
      }).futureValue,
    ).toBe("200.000000");
    expect(
      financialCalculator({
        solveFor: "periods",
        presentValue: parseDecimal("0"),
        futureValue: parseDecimal("100"),
        payment: parseDecimal("25"),
        periodicRate: parseDecimal("0"),
      }).periods,
    ).toBe("4");
  });

  it("solves for periods and rate", () => {
    const periods = financialCalculator({
      solveFor: "periods",
      presentValue: parseDecimal("1000"),
      futureValue: parseDecimal("1210"),
      payment: parseDecimal("0"),
      periodicRate: parseDecimal("0.1"),
    });
    expect(periods.periods).toBe("2");
    const solved = financialCalculator({
      solveFor: "periodic_rate",
      presentValue: parseDecimal("1000"),
      futureValue: parseDecimal("1210"),
      payment: parseDecimal("0"),
      periods: 2,
    });
    expect(Number(solved.periodicRate)).toBeCloseTo(0.1, 6);
  });

  it("computes periodic rate from annual percent and formats decimals", () => {
    expect(equalsMoney(periodicRateFromAnnualPercent("6", 12), money(5n, 1000n))).toBe(
      true,
    );
    expect(formatDecimal(parseDecimal("1.235"), 2)).toBe("1.24");
  });
});

describe("loan repayment schedule", () => {
  it("amortises a fixed-rate loan to exactly zero", () => {
    const schedule = loanRepaymentSchedule({
      principal: parseDecimal("10000"),
      annualRatePercent: "6",
      termMonths: 12,
      firstPaymentDate: "2025-01-15",
    });
    expect(formatMoney(schedule.scheduledPayment, 100n)).toBe("860.66");
    expect(schedule.rows).toHaveLength(12);
    const firstRow = schedule.rows[0];
    const lastRow = schedule.rows.at(-1);
    expect(firstRow).toMatchObject({
      paymentNumber: 1,
      date: "2025-01-15",
    });
    if (!firstRow || !lastRow) throw new Error("expected loan schedule rows");
    expect(formatMoney(firstRow.interest, 100n)).toBe("50.00");
    expect(formatMoney(lastRow.balance, 100n)).toBe("0.00");
    // Every row decomposes into interest + principal, and totals add up.
    let paid = money(0n);
    let interest = money(0n);
    for (const row of schedule.rows) {
      expect(equalsMoney(addMoney(row.interest, row.principal), row.payment)).toBe(
        true,
      );
      paid = addMoney(paid, row.payment);
      interest = addMoney(interest, row.interest);
    }
    expect(equalsMoney(paid, schedule.totalPaid)).toBe(true);
    expect(equalsMoney(interest, schedule.totalInterest)).toBe(true);
  });

  it("supports zero-interest loans and extra monthly payments", () => {
    const schedule = loanRepaymentSchedule(
      {
        principal: parseDecimal("1200"),
        annualRatePercent: "0",
        termMonths: 12,
        firstPaymentDate: "2025-01-31",
        extraMonthly: parseDecimal("50"),
      },
      100n,
    );
    expect(formatMoney(schedule.scheduledPayment, 100n)).toBe("100.00");
    expect(schedule.rows.at(-1)?.balance.num).toBe(0n);
    expect(schedule.rows.length).toBeLessThan(12);
    expect(schedule.rows[1]?.date).toBe("2025-02-28");
  });
});
