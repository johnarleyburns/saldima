// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Desktop GnuCash's financial calculator and loan-repayment assistant, kept
 * pure and exact like the rest of `@saldima/gnucash`: amounts and rates are
 * rational `Money` values (never JavaScript `number`s), dates are ISO
 * `YYYY-MM-DD` strings, and every result can be reproduced bit-for-bit.
 *
 * The time-value-of-money identities are the standard ones GnuCash's
 * calculator exposes (`PV`, `FV`, `PMT`, `N`, `I/Y`):
 *
 *   FV = PV * (1 + r)^n + PMT * (1 + r * due) * ((1 + r)^n - 1) / r
 *
 * where `r` is the periodic rate, `n` the number of periods and `due` is
 * `1` for payments at the beginning of each period, `0` for the end. When
 * `r` is zero the annuity term reduces to `n`. Solving for `FV`, `PV` and
 * `PMT` is direct; solving for `periods` or `periodic_rate` uses exact
 * rational search/bisection so no floating-point approximation can sneak
 * into a displayed financial figure.
 */

import {
  addMoney,
  divideMoney,
  type Money,
  money,
  multiplyMoney,
  normalizeMoney,
  parseDecimal,
  roundToFractionHalfUp,
  subtractMoney,
} from "./money.ts";

const ZERO = money(0n);

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function powMoney(value: Money, exponent: number): Money {
  if (!Number.isInteger(exponent) || exponent < 0) {
    throw new RangeError("exponent must be a whole number of 0 or more");
  }
  return normalizeMoney({
    num: value.num ** BigInt(exponent),
    denom: value.denom ** BigInt(exponent),
  });
}

/** Formats a rational as a decimal string with `places` fractional digits, half-up. */
export function formatDecimal(value: Money, places: number): string {
  if (!Number.isInteger(places) || places < 0) {
    throw new RangeError("places must be a non-negative whole number");
  }
  const fraction = 10n ** BigInt(places);
  const rounded = roundToFractionHalfUp(value, fraction);
  const negative = rounded.num < 0n;
  const digits = (rounded.num < 0n ? -rounded.num : rounded.num)
    .toString()
    .padStart(places + 1, "0");
  if (places === 0) return `${negative ? "-" : ""}${digits}`;
  return `${negative ? "-" : ""}${digits.slice(0, digits.length - places)}.${digits.slice(-places)}`;
}

/** Parses a decimal string (e.g. `"0.065"` or `"6.5"`) as an exact rational. */
export function parseRateDecimal(text: string): Money {
  return parseDecimal(text.trim());
}

/** Periodic rate from an annual nominal rate expressed as a percent (e.g. `"6.5"` means 6.5%). */
export function periodicRateFromAnnualPercent(
  annualRatePercent: string,
  periodsPerYear: number,
): Money {
  if (!Number.isInteger(periodsPerYear) || periodsPerYear < 1) {
    throw new RangeError("periodsPerYear must be a whole number of 1 or more");
  }
  const annual = parseRateDecimal(annualRatePercent);
  return divideMoney(divideMoney(annual, money(100n)), money(BigInt(periodsPerYear)));
}

function growthFactor(periodicRate: Money, periods: number): Money {
  return powMoney(addMoney(money(1n), periodicRate), periods);
}

function annuityFactor(periodicRate: Money, periods: number, due: boolean): Money {
  if (periodicRate.num === 0n) return money(BigInt(periods));
  const factor = growthFactor(periodicRate, periods);
  const base = divideMoney(subtractMoney(factor, money(1n)), periodicRate);
  return due ? multiplyMoney(base, addMoney(money(1n), periodicRate)) : base;
}

export type FinancialSolveFor =
  | "future_value"
  | "present_value"
  | "payment"
  | "periods"
  | "periodic_rate";

export interface FinancialCalculationInput {
  readonly solveFor: FinancialSolveFor;
  /** Present value (a positive number for a lump sum received today, negative for one paid today). */
  readonly presentValue?: Money;
  readonly futureValue?: Money;
  /** Payment each period, using the calculator's own sign convention. */
  readonly payment?: Money;
  /** Periodic rate as a decimal fraction (0.005 = 0.5% per period). */
  readonly periodicRate?: Money;
  readonly periods?: number;
  readonly dueAtBeginning?: boolean;
}

export interface FinancialCalculationResult {
  readonly solveFor: FinancialSolveFor;
  readonly presentValue: string;
  readonly futureValue: string;
  readonly payment: string;
  readonly periodicRate: string;
  readonly periods: string;
  readonly dueAtBeginning: boolean;
  readonly formula: string;
}

function requireMoney(value: Money | undefined, label: string): Money {
  if (value === undefined) throw new RangeError(`${label} is required`);
  return value;
}

function requirePeriods(value: number | undefined, label = "periods"): number {
  if (value === undefined) throw new RangeError(`${label} is required`);
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a whole number of 0 or more`);
  }
  return value;
}

function residual(
  presentValue: Money,
  futureValue: Money,
  payment: Money,
  periodicRate: Money,
  periods: number,
  due: boolean,
): Money {
  const future = addMoney(
    multiplyMoney(presentValue, growthFactor(periodicRate, periods)),
    multiplyMoney(payment, annuityFactor(periodicRate, periods, due)),
  );
  return subtractMoney(future, futureValue);
}

/** Rounds a rate to 12 decimal places for exact rational bisection comparisons. */
function roundRate(value: Money): Money {
  return roundToFractionHalfUp(value, 10n ** 12n);
}

/**
 * Solves the classic five-variable time-value-of-money equation for one
 * unknown. Amounts and rates use the same sign convention as GnuCash's
 * calculator (cash received positive, cash paid negative; a loan's present
 * value is positive and its payments are negative).
 */
export function financialCalculator(
  input: FinancialCalculationInput,
): FinancialCalculationResult {
  const due = Boolean(input.dueAtBeginning);
  let presentValue = input.presentValue;
  let futureValue = input.futureValue;
  let payment = input.payment;
  let periodicRate = input.periodicRate;
  let periods = input.periods;

  switch (input.solveFor) {
    case "future_value": {
      presentValue = requireMoney(presentValue, "presentValue");
      payment = requireMoney(payment, "payment");
      periodicRate = requireMoney(periodicRate, "periodicRate");
      periods = requirePeriods(periods);
      futureValue = addMoney(
        multiplyMoney(presentValue, growthFactor(periodicRate, periods)),
        multiplyMoney(payment, annuityFactor(periodicRate, periods, due)),
      );
      break;
    }
    case "present_value": {
      futureValue = requireMoney(futureValue, "futureValue");
      payment = requireMoney(payment, "payment");
      periodicRate = requireMoney(periodicRate, "periodicRate");
      periods = requirePeriods(periods);
      const factor = growthFactor(periodicRate, periods);
      if (factor.num === 0n) throw new RangeError("growth factor is zero");
      presentValue = divideMoney(
        subtractMoney(
          futureValue,
          multiplyMoney(payment, annuityFactor(periodicRate, periods, due)),
        ),
        factor,
      );
      break;
    }
    case "payment": {
      presentValue = requireMoney(presentValue, "presentValue");
      futureValue = requireMoney(futureValue, "futureValue");
      periodicRate = requireMoney(periodicRate, "periodicRate");
      periods = requirePeriods(periods);
      const annuity = annuityFactor(periodicRate, periods, due);
      if (annuity.num === 0n) {
        throw new RangeError("payment is undefined when the annuity factor is zero");
      }
      payment = divideMoney(
        subtractMoney(
          futureValue,
          multiplyMoney(presentValue, growthFactor(periodicRate, periods)),
        ),
        annuity,
      );
      break;
    }
    case "periods": {
      presentValue = requireMoney(presentValue, "presentValue");
      futureValue = requireMoney(futureValue, "futureValue");
      payment = requireMoney(payment, "payment");
      periodicRate = requireMoney(periodicRate, "periodicRate");
      if (payment.num === 0n && periodicRate.num === 0n) {
        throw new RangeError(
          "periods is undefined when both payment and rate are zero",
        );
      }
      if (presentValue.num === 0n && payment.num === 0n) {
        throw new RangeError(
          "periods is undefined when present value and payment are zero",
        );
      }
      // Zero-rate case is a direct division.
      if (periodicRate.num === 0n) {
        const numerator = subtractMoney(futureValue, presentValue);
        const raw = divideMoney(numerator, payment);
        const n = Number(raw.num / raw.denom);
        if (Number.isInteger(n) && n >= 0 && raw.num % raw.denom === 0n) {
          periods = n;
        } else {
          throw new RangeError("periods is not a whole number for these inputs");
        }
        break;
      }
      // Bracket the integer period where the residual changes sign; cap at a
      // generous 600 periods so a pathological input can't exhaust bigints.
      let previous = residual(presentValue, futureValue, payment, periodicRate, 0, due);
      let found: number | undefined;
      if (previous.num === 0n) found = 0;
      for (let n = 1; n <= 600 && found === undefined; n += 1) {
        const current = residual(
          presentValue,
          futureValue,
          payment,
          periodicRate,
          n,
          due,
        );
        if (current.num === 0n) found = n;
        else if (
          (previous.num < 0n && current.num > 0n) ||
          (previous.num > 0n && current.num < 0n)
        ) {
          found = absBigInt(current.num) < absBigInt(previous.num) ? n : n - 1;
        }
        previous = current;
      }
      if (found === undefined) {
        throw new RangeError("could not solve for a whole number of periods");
      }
      periods = found;
      break;
    }
    case "periodic_rate": {
      presentValue = requireMoney(presentValue, "presentValue");
      futureValue = requireMoney(futureValue, "futureValue");
      payment = requireMoney(payment, "payment");
      periods = requirePeriods(periods);
      if (periods === 0)
        throw new RangeError("periods must be at least 1 to solve for a rate");
      let low = money(-999999n, 1000000n); // -0.999999
      let high = money(100n);
      let lowValue = residual(presentValue, futureValue, payment, low, periods, due);
      const highValue = residual(
        presentValue,
        futureValue,
        payment,
        high,
        periods,
        due,
      );
      if (lowValue.num !== 0n && highValue.num !== 0n) {
        if (lowValue.num < 0n === highValue.num < 0n) {
          throw new RangeError("could not bracket a periodic rate for these inputs");
        }
      }
      for (let iteration = 0; iteration < 60; iteration += 1) {
        const mid = roundRate(divideMoney(addMoney(low, high), money(2n)));
        const midValue = residual(
          presentValue,
          futureValue,
          payment,
          mid,
          periods,
          due,
        );
        if (midValue.num === 0n) {
          low = mid;
          high = mid;
          lowValue = midValue;
          break;
        }
        if (lowValue.num < 0n === midValue.num < 0n) {
          low = mid;
          lowValue = midValue;
        } else {
          high = mid;
        }
      }
      periodicRate = roundRate(divideMoney(addMoney(low, high), money(2n)));
      break;
    }
  }

  const finalPresent = requireMoney(presentValue, "presentValue");
  const finalFuture = requireMoney(futureValue, "futureValue");
  const finalPayment = requireMoney(payment, "payment");
  const finalRate = requireMoney(periodicRate, "periodicRate");
  const finalPeriods = requirePeriods(periods);
  const rateLabel =
    formatDecimal(finalRate, 12).replace(/0+$/, "").replace(/\.$/, "") || "0";
  const formulaSummary =
    input.solveFor === "periodic_rate"
      ? `FV = PV*(1+r)^${finalPeriods} + PMT*${due ? "(1+r)" : ""}((1+r)^${finalPeriods}-1)/r`
      : `FV = PV*(1+r)^n + PMT*${due ? "(1+r)" : ""}((1+r)^n-1)/r`;
  return {
    solveFor: input.solveFor,
    presentValue: formatDecimal(finalPresent, 6),
    futureValue: formatDecimal(finalFuture, 6),
    payment: formatDecimal(finalPayment, 6),
    periodicRate: rateLabel,
    periods: String(finalPeriods),
    dueAtBeginning: due,
    formula: formulaSummary,
  };
}

export interface LoanScheduleInput {
  readonly principal: Money;
  /** Nominal annual interest rate as a percent, e.g. `"6.5"` for 6.5%. */
  readonly annualRatePercent: string;
  readonly termMonths: number;
  /** `YYYY-MM-DD` date of the first payment. */
  readonly firstPaymentDate: string;
  readonly extraMonthly?: Money;
}

export interface LoanScheduleRow {
  readonly paymentNumber: number;
  readonly date: string;
  readonly payment: Money;
  readonly interest: Money;
  readonly principal: Money;
  readonly balance: Money;
}

export interface LoanScheduleResult {
  readonly principal: Money;
  readonly annualRatePercent: string;
  readonly monthlyRate: string;
  readonly termMonths: number;
  readonly scheduledPayment: Money;
  readonly totalInterest: Money;
  readonly totalPaid: Money;
  readonly rows: readonly LoanScheduleRow[];
}

function daysInCalendarMonth(year: number, month: number): number {
  const lengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month === 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) {
    return 29;
  }
  return lengths[month - 1] ?? 30;
}

function addMonths(date: string, months: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new RangeError(`invalid date: ${date}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const total = year * 12 + (month - 1) + months;
  const newYear = Math.floor(total / 12);
  const newMonth = (total % 12) + 1;
  const newDay = Math.min(day, daysInCalendarMonth(newYear, newMonth));
  return `${String(newYear).padStart(4, "0")}-${String(newMonth).padStart(2, "0")}-${String(newDay).padStart(2, "0")}`;
}

/**
 * Amortisation schedule for a fixed-rate loan or mortgage, matching desktop
 * GnuCash's Loan Repayment Calculator: the monthly payment is computed
 * exactly, rounded to `fraction` half-up, and each month's interest/principal
 * split is built from the remaining balance with a final payment adjusted so
 * the balance lands exactly on zero.
 */
export function loanRepaymentSchedule(
  input: LoanScheduleInput,
  fraction = 100n,
): LoanScheduleResult {
  if (input.principal.num <= 0n) {
    throw new RangeError("loan principal must be greater than zero");
  }
  if (!Number.isInteger(input.termMonths) || input.termMonths < 1) {
    throw new RangeError("termMonths must be a whole number of 1 or more");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.firstPaymentDate)) {
    throw new RangeError("firstPaymentDate must be YYYY-MM-DD");
  }
  const monthlyRate = periodicRateFromAnnualPercent(input.annualRatePercent, 12);
  const factor = growthFactor(monthlyRate, input.termMonths);
  let scheduledPayment: Money;
  if (monthlyRate.num === 0n) {
    scheduledPayment = divideMoney(input.principal, money(BigInt(input.termMonths)));
  } else {
    const numerator = multiplyMoney(
      multiplyMoney(input.principal, monthlyRate),
      factor,
    );
    const denominator = subtractMoney(factor, money(1n));
    scheduledPayment = divideMoney(numerator, denominator);
  }
  scheduledPayment = roundToFractionHalfUp(scheduledPayment, fraction);

  const extra = input.extraMonthly ?? ZERO;
  if (extra.num < 0n) throw new RangeError("extraMonthly cannot be negative");
  let balance = roundToFractionHalfUp(input.principal, fraction);
  let totalInterest = ZERO;
  let totalPaid = ZERO;
  const rows: LoanScheduleRow[] = [];
  for (let month = 0; month < input.termMonths && balance.num > 0n; month += 1) {
    const interest = roundToFractionHalfUp(
      multiplyMoney(balance, monthlyRate),
      fraction,
    );
    let payment = addMoney(scheduledPayment, extra);
    let principalPart = subtractMoney(payment, interest);
    if (principalPart.num <= 0n) {
      // Negative amortisation is not useful in a repayment schedule.
      throw new RangeError(
        "scheduled payment does not cover monthly interest; increase payment or reduce term",
      );
    }
    if (principalPart.num > balance.num || month === input.termMonths - 1) {
      principalPart = balance;
      payment = addMoney(principalPart, interest);
    }
    balance = subtractMoney(balance, principalPart);
    totalInterest = addMoney(totalInterest, interest);
    totalPaid = addMoney(totalPaid, payment);
    rows.push({
      paymentNumber: month + 1,
      date: addMonths(input.firstPaymentDate, month),
      payment,
      interest,
      principal: principalPart,
      balance,
    });
  }
  return {
    principal: roundToFractionHalfUp(input.principal, fraction),
    annualRatePercent: input.annualRatePercent,
    monthlyRate: formatDecimal(monthlyRate, 10),
    termMonths: input.termMonths,
    scheduledPayment,
    totalInterest,
    totalPaid,
    rows,
  };
}
