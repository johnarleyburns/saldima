// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";

import {
  financialCalculator,
  formatDecimal,
  loanRepaymentSchedule,
  parseRateDecimal,
  periodicRateFromAnnualPercent,
} from "./finance.ts";
import { money, parseDecimal } from "./money.ts";

describe("finance edge cases", () => {
  it("validates formatting, rate and calculator inputs", () => {
    expect(() => parseRateDecimal(" 6.5 ")).not.toThrow();
    expect(formatDecimal(parseDecimal("-1.5"), 0)).toBe("-2");
    expect(formatDecimal(parseDecimal("1.5"), 0)).toBe("2");
    expect(formatDecimal(parseDecimal("0.5"), 0)).toBe("1");
    expect(() => formatDecimal(parseDecimal("1"), -1)).toThrow(RangeError);
    expect(() => formatDecimal(parseDecimal("1"), 1.5)).toThrow(RangeError);
    expect(() => periodicRateFromAnnualPercent("6", 0)).toThrow(RangeError);
    expect(() => periodicRateFromAnnualPercent("6", 1.5)).toThrow(RangeError);

    expect(() =>
      financialCalculator({ solveFor: "future_value", payment: money(0n) }),
    ).toThrow(/presentValue is required/);
    expect(() =>
      financialCalculator({
        solveFor: "future_value",
        presentValue: money(0n),
        payment: money(0n),
      }),
    ).toThrow(/periodicRate is required/);
    expect(() =>
      financialCalculator({
        solveFor: "future_value",
        presentValue: money(0n),
        payment: money(0n),
        periodicRate: money(0n),
      }),
    ).toThrow(/periods is required/);
    expect(() =>
      financialCalculator({
        solveFor: "future_value",
        presentValue: money(0n),
        payment: money(0n),
        periodicRate: money(0n),
        periods: -1,
      }),
    ).toThrow(/whole number/);

    expect(() => financialCalculator({ solveFor: "present_value" })).toThrow(
      /futureValue is required/,
    );
    expect(() => financialCalculator({ solveFor: "payment" })).toThrow(
      /presentValue is required/,
    );
    expect(() => financialCalculator({ solveFor: "periods" })).toThrow(
      /presentValue is required/,
    );
    expect(() => financialCalculator({ solveFor: "periodic_rate" })).toThrow(
      /presentValue is required/,
    );
  });

  it("handles due-at-beginning formulas, zero factors and undefined solves", () => {
    const due = financialCalculator({
      solveFor: "future_value",
      presentValue: parseDecimal("1000"),
      payment: parseDecimal("-100"),
      periodicRate: parseDecimal("0.01"),
      periods: 12,
      dueAtBeginning: true,
    });
    expect(due.dueAtBeginning).toBe(true);
    expect(due.formula).toContain("PMT*(1+r)");

    const dueRate = financialCalculator({
      solveFor: "periodic_rate",
      presentValue: parseDecimal("1000"),
      futureValue: parseDecimal("1210"),
      payment: parseDecimal("0"),
      periods: 2,
      dueAtBeginning: true,
    });
    expect(dueRate.formula).toContain("^2");

    expect(() =>
      financialCalculator({
        solveFor: "present_value",
        futureValue: parseDecimal("100"),
        payment: parseDecimal("0"),
        periodicRate: parseDecimal("-1"),
        periods: 1,
      }),
    ).toThrow(/growth factor is zero/);
    expect(() =>
      financialCalculator({
        solveFor: "payment",
        presentValue: parseDecimal("100"),
        futureValue: parseDecimal("0"),
        periodicRate: parseDecimal("0.01"),
        periods: 0,
      }),
    ).toThrow(/annuity factor is zero/);
    expect(() =>
      financialCalculator({
        solveFor: "periods",
        presentValue: parseDecimal("0"),
        futureValue: parseDecimal("100"),
        payment: parseDecimal("0"),
        periodicRate: parseDecimal("0"),
      }),
    ).toThrow(/both payment and rate are zero/);
    expect(() =>
      financialCalculator({
        solveFor: "periods",
        presentValue: parseDecimal("0"),
        futureValue: parseDecimal("100"),
        payment: parseDecimal("0"),
        periodicRate: parseDecimal("0.01"),
      }),
    ).toThrow(/present value and payment are zero/);
    expect(() =>
      financialCalculator({
        solveFor: "periods",
        presentValue: parseDecimal("0"),
        futureValue: parseDecimal("10"),
        payment: parseDecimal("3"),
        periodicRate: parseDecimal("0"),
      }),
    ).toThrow(/not a whole number/);
    expect(() =>
      financialCalculator({
        solveFor: "periodic_rate",
        presentValue: parseDecimal("100"),
        futureValue: parseDecimal("100"),
        payment: parseDecimal("0"),
        periods: 0,
      }),
    ).toThrow(/at least 1/);
    expect(() =>
      financialCalculator({
        solveFor: "periodic_rate",
        presentValue: parseDecimal("100"),
        futureValue: parseDecimal("0"),
        payment: parseDecimal("0"),
        periods: 2,
      }),
    ).toThrow(/could not bracket/);
  });

  it("solves periods in exact, zero-crossing and unsolvable cases", () => {
    expect(
      financialCalculator({
        solveFor: "periods",
        presentValue: parseDecimal("1000"),
        futureValue: parseDecimal("1000"),
        payment: parseDecimal("100"),
        periodicRate: parseDecimal("0.01"),
      }).periods,
    ).toBe("0");

    // Residual crosses zero between whole periods in both directions.
    const increasing = financialCalculator({
      solveFor: "periods",
      presentValue: parseDecimal("1000"),
      futureValue: parseDecimal("1150"),
      payment: parseDecimal("0"),
      periodicRate: parseDecimal("0.1"),
    });
    expect(increasing.periods).toBe("1");

    const decreasing = financialCalculator({
      solveFor: "periods",
      presentValue: parseDecimal("-1000"),
      futureValue: parseDecimal("-1150"),
      payment: parseDecimal("0"),
      periodicRate: parseDecimal("0.1"),
    });
    expect(decreasing.periods).toBe("1");

    expect(() =>
      financialCalculator({
        solveFor: "periods",
        presentValue: parseDecimal("1"),
        futureValue: parseDecimal("0"),
        payment: parseDecimal("0"),
        periodicRate: parseDecimal("1"),
      }),
    ).toThrow(/could not solve/);

    // A zero residual everywhere brackets trivially and terminates at once.
    const zeroRate = financialCalculator({
      solveFor: "periodic_rate",
      presentValue: parseDecimal("0"),
      futureValue: parseDecimal("0"),
      payment: parseDecimal("0"),
      periods: 2,
    });
    expect(Number(zeroRate.periodicRate)).toBeCloseTo(49.5000005, 6);
  });

  it("validates loan schedule inputs and handles calendar quirks", () => {
    const base = {
      principal: parseDecimal("1000"),
      annualRatePercent: "0",
      termMonths: 1,
      firstPaymentDate: "2025-01-01",
    };
    expect(() =>
      loanRepaymentSchedule({ ...base, principal: parseDecimal("0") }),
    ).toThrow(/principal/);
    expect(() => loanRepaymentSchedule({ ...base, termMonths: 0 })).toThrow(
      /termMonths/,
    );
    expect(() =>
      loanRepaymentSchedule({ ...base, firstPaymentDate: "2025/01/01" }),
    ).toThrow(/firstPaymentDate/);
    expect(() =>
      loanRepaymentSchedule({ ...base, extraMonthly: parseDecimal("-1") }),
    ).toThrow(/extraMonthly/);

    // Leap-year February and century non-leap February are clamped correctly.
    const leap = loanRepaymentSchedule({
      principal: parseDecimal("1200"),
      annualRatePercent: "0",
      termMonths: 2,
      firstPaymentDate: "2024-01-31",
    });
    expect(leap.rows.map((row) => row.date)).toEqual(["2024-01-31", "2024-02-29"]);

    const centuryLeap = loanRepaymentSchedule({
      principal: parseDecimal("1200"),
      annualRatePercent: "0",
      termMonths: 2,
      firstPaymentDate: "2000-01-31",
    });
    expect(centuryLeap.rows[1]?.date).toBe("2000-02-29");

    const nonLeap = loanRepaymentSchedule({
      principal: parseDecimal("1200"),
      annualRatePercent: "0",
      termMonths: 2,
      firstPaymentDate: "2100-01-31",
    });
    expect(nonLeap.rows[1]?.date).toBe("2100-02-28");

    const clamped = loanRepaymentSchedule({
      principal: parseDecimal("1200"),
      annualRatePercent: "0",
      termMonths: 2,
      firstPaymentDate: "2025-01-31",
    });
    expect(clamped.rows[1]?.date).toBe("2025-02-28");
  });
});
