// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Exact-rational invoice/bill line pricing, matching GnuCash's `GncEntry`
 * fields: quantity x unit price, optional discount (percent or amount,
 * applied before or after tax), optional tax table (percentage/value
 * entries) with tax-excluded or tax-included pricing. Shared by web, MCP
 * and reports so every surface computes the same line total and posting
 * splits.
 */

import type { Money } from "./money.ts";
import {
  addMoney,
  divideMoney,
  money,
  multiplyMoney,
  negateMoney,
  subtractMoney,
} from "./money.ts";

export type BusinessEntryDiscountType = "PERCENT" | "AMOUNT";
export type BusinessEntryDiscountHow = "PRETAX" | "POSTTAX";

export interface BusinessEntryPricingFields {
  readonly quantity: Money;
  readonly unitPrice: Money;
  readonly discount?: Money;
  readonly discountType?: BusinessEntryDiscountType;
  readonly discountHow?: BusinessEntryDiscountHow;
  readonly taxable?: boolean;
  readonly taxIncluded?: boolean;
  readonly taxTableGuid?: string | null;
}

export interface BusinessEntryTaxTableEntry {
  readonly accountGuid: string;
  /** Percent value for PERCENT (7/1 = 7%), fixed amount for VALUE. */
  readonly amount: Money;
  readonly type: "PERCENT" | "VALUE";
}

export interface BusinessEntryTaxTableLike {
  readonly entries: readonly BusinessEntryTaxTableEntry[];
}

export interface BusinessEntryTaxComponent {
  readonly accountGuid: string;
  readonly amount: Money;
}

export interface BusinessEntryTotals {
  readonly extended: Money;
  readonly discount: Money;
  /** Net revenue/expense posted to the line's income or expense account. */
  readonly net: Money;
  readonly tax: Money;
  /** Customer/vendor-facing line total: net + tax. */
  readonly total: Money;
  readonly taxComponents: readonly BusinessEntryTaxComponent[];
}

const ZERO = money(0n);
const ONE = money(1n);
const HUNDRED = money(100n);

function percentRate(amount: Money): Money {
  return divideMoney(amount, HUNDRED);
}

function discountFor(
  extended: Money,
  discount: Money,
  type: BusinessEntryDiscountType,
): Money {
  if (discount.num <= 0n) return ZERO;
  if (type === "AMOUNT") return discount;
  return divideMoney(multiplyMoney(extended, discount), HUNDRED);
}

function addedTax(
  base: Money,
  entries: readonly BusinessEntryTaxTableEntry[],
): BusinessEntryTaxComponent[] {
  return entries.map((entry) => ({
    accountGuid: entry.accountGuid,
    amount:
      entry.type === "PERCENT"
        ? divideMoney(multiplyMoney(base, entry.amount), HUNDRED)
        : entry.amount,
  }));
}

function includedTax(
  gross: Money,
  entries: readonly BusinessEntryTaxTableEntry[],
): BusinessEntryTaxComponent[] {
  let percentSum = ZERO;
  let fixedSum = ZERO;
  for (const entry of entries) {
    if (entry.type === "PERCENT")
      percentSum = addMoney(percentSum, percentRate(entry.amount));
    else fixedSum = addMoney(fixedSum, entry.amount);
  }
  const divisor = addMoney(ONE, percentSum);
  if (divisor.num <= 0n) {
    // Degenerate negative/zero divisor: never divide by zero; treat no tax.
    return entries.map((entry) => ({ accountGuid: entry.accountGuid, amount: ZERO }));
  }
  const netBase = divideMoney(subtractMoney(gross, fixedSum), divisor);
  return entries.map((entry) => ({
    accountGuid: entry.accountGuid,
    amount:
      entry.type === "PERCENT"
        ? divideMoney(multiplyMoney(netBase, entry.amount), HUNDRED)
        : entry.amount,
  }));
}

/** Computes one invoice/bill line's exact net, tax components and total. */
export function calculateBusinessEntry(
  fields: BusinessEntryPricingFields,
  taxTable: BusinessEntryTaxTableLike | null | undefined,
): BusinessEntryTotals {
  const extended = multiplyMoney(fields.quantity, fields.unitPrice);
  const rawDiscount = fields.discount ?? ZERO;
  const discountType = fields.discountType ?? "PERCENT";
  const discountHow = fields.discountHow ?? "PRETAX";
  const discount = discountFor(extended, rawDiscount, discountType);
  const entries =
    fields.taxable && taxTable && taxTable.entries.length > 0 ? taxTable.entries : [];
  if (fields.taxIncluded) {
    const total = subtractMoney(extended, discount);
    const gross = discountHow === "PRETAX" ? total : extended;
    const taxComponents = includedTax(gross, entries);
    const tax = taxComponents.reduce((sum, item) => addMoney(sum, item.amount), ZERO);
    return {
      extended,
      discount,
      net: subtractMoney(total, tax),
      tax,
      total,
      taxComponents,
    };
  }
  const net = subtractMoney(extended, discount);
  const base = discountHow === "PRETAX" ? net : extended;
  const taxComponents = addedTax(base, entries);
  const tax = taxComponents.reduce((sum, item) => addMoney(sum, item.amount), ZERO);
  return {
    extended,
    discount,
    net,
    tax,
    total: addMoney(net, tax),
    taxComponents,
  };
}

/**
 * Groups the tax components of several entries by tax account, so posting
 * produces one clean split per tax account instead of one per line.
 */
export function aggregateTaxComponents(
  entries: readonly { readonly taxComponents: readonly BusinessEntryTaxComponent[] }[],
): BusinessEntryTaxComponent[] {
  const byAccount = new Map<string, Money>();
  for (const entry of entries) {
    for (const component of entry.taxComponents) {
      byAccount.set(
        component.accountGuid,
        addMoney(byAccount.get(component.accountGuid) ?? ZERO, component.amount),
      );
    }
  }
  return [...byAccount.entries()].map(([accountGuid, amount]) => ({
    accountGuid,
    amount,
  }));
}

export interface BusinessPostingInput {
  readonly accountGuid: string;
  readonly net: Money;
  readonly total: Money;
  readonly taxComponents: readonly BusinessEntryTaxComponent[];
}

export interface BusinessPostingSplit {
  readonly accountGuid: string;
  readonly value: Money;
}

/**
 * Turns invoice/bill lines into balanced ledger splits: line net amounts to
 * the income/expense accounts, tax components grouped by tax account, and
 * one receivable/payable control split for the grand total. Invoice splits
 * follow GnuCash's signs (debit receivable, credit income/tax); bill splits
 * debit expense/tax and credit payable.
 */
export function businessPostingSplits(
  lines: readonly BusinessPostingInput[],
  kind: "invoice" | "bill",
  controlAccountGuid: string,
  options: { readonly creditNote?: boolean; readonly accumulate?: boolean } = {},
): { readonly total: Money; readonly splits: BusinessPostingSplit[] } {
  const sign = (value: Money, invoiceSign: 1 | -1): Money => {
    const base = invoiceSign === 1 ? value : negateMoney(value);
    return options.creditNote ? negateMoney(base) : base;
  };
  let total = money(0n);
  const accumulated = new Map<string, Money>();
  const lineSplits: BusinessPostingSplit[] = [];
  const accumulate = options.accumulate === true;
  for (const line of lines) {
    total = addMoney(total, line.total);
    if (line.net.num !== 0n) {
      const value = sign(line.net, kind === "invoice" ? -1 : 1);
      if (accumulate) {
        accumulated.set(
          line.accountGuid,
          addMoney(accumulated.get(line.accountGuid) ?? money(0n), value),
        );
      } else {
        lineSplits.push({ accountGuid: line.accountGuid, value });
      }
    }
  }
  if (accumulate) {
    for (const [accountGuid, value] of accumulated) {
      if (value.num !== 0n) lineSplits.push({ accountGuid, value });
    }
  }
  const splits: BusinessPostingSplit[] = [...lineSplits];
  for (const tax of aggregateTaxComponents(
    lines.map((line) => ({ taxComponents: line.taxComponents })),
  )) {
    if (tax.amount.num === 0n) continue;
    splits.push({
      accountGuid: tax.accountGuid,
      value: sign(tax.amount, kind === "invoice" ? -1 : 1),
    });
  }
  if (total.num !== 0n) {
    splits.push({
      accountGuid: controlAccountGuid,
      value: sign(total, kind === "invoice" ? 1 : -1),
    });
  }
  return { total, splits };
}

export interface BusinessPaymentTerms {
  readonly dueDays?: number | null;
  readonly dueDay?: number | null;
  readonly cutoffDay?: number | null;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function shiftMonth(year: number, month: number, delta: number): [number, number] {
  const total = year * 12 + (month - 1) + delta;
  return [Math.floor(total / 12), (total % 12) + 1];
}

function isoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Computes an invoice/bill due date from GnuCash billing terms. Day terms
 * add `dueDays` to the document date. Proximo terms are due on `dueDay` of
 * the following month, or the month after that when the document date is
 * after `cutoffDay` (negative cutoff counts back from month end); the day
 * is clamped to the target month's length.
 */
export function businessDueDate(
  terms: BusinessPaymentTerms | null | undefined,
  documentDate: string,
): string {
  if (!terms) return documentDate;
  if (terms.dueDays !== null && terms.dueDays !== undefined) {
    let year = Number(documentDate.slice(0, 4));
    let month = Number(documentDate.slice(5, 7));
    let day = Number(documentDate.slice(8, 10)) + terms.dueDays;
    while (true) {
      const length = daysInMonth(year, month);
      if (day <= length) break;
      day -= length;
      [year, month] = shiftMonth(year, month, 1);
    }
    while (day < 1) {
      [year, month] = shiftMonth(year, month, -1);
      day += daysInMonth(year, month);
    }
    return isoDate(year, month, day);
  }
  if (terms.dueDay === null || terms.dueDay === undefined) return documentDate;
  const year = Number(documentDate.slice(0, 4));
  const month = Number(documentDate.slice(5, 7));
  const day = Number(documentDate.slice(8, 10));
  let [targetYear, targetMonth] = shiftMonth(year, month, 1);
  if (terms.cutoffDay !== null && terms.cutoffDay !== undefined) {
    const cutoff =
      terms.cutoffDay < 0
        ? daysInMonth(year, month) + 1 + terms.cutoffDay
        : terms.cutoffDay;
    if (day > cutoff) [targetYear, targetMonth] = shiftMonth(year, month, 2);
  }
  const dueDay = Math.min(
    Math.max(1, terms.dueDay),
    daysInMonth(targetYear, targetMonth),
  );
  return isoDate(targetYear, targetMonth, dueDay);
}
