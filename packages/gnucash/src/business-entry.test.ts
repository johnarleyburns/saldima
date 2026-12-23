// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
  businessDueDate,
  businessPostingSplits,
  calculateBusinessEntry,
} from "./business-entry.ts";
import { money } from "./money.ts";

const TAX_LIABILITY = "1".repeat(32);
const TAX_TABLE = {
  entries: [
    { accountGuid: TAX_LIABILITY, amount: money(10n), type: "PERCENT" as const },
  ],
};

describe("businessEntry pricing", () => {
  it("applies percentage and fixed tax tables, tax-included prices and discounts", () => {
    expect(
      calculateBusinessEntry(
        {
          quantity: money(2n),
          unitPrice: money(100n),
          taxable: true,
          taxTableGuid: "t",
        },
        TAX_TABLE,
      ),
    ).toMatchObject({
      extended: money(200n),
      net: money(200n),
      tax: money(20n),
      total: money(220n),
    });

    const preTax = calculateBusinessEntry(
      {
        quantity: money(1n),
        unitPrice: money(100n),
        discount: money(10n),
        discountType: "PERCENT",
        discountHow: "PRETAX",
        taxable: true,
      },
      TAX_TABLE,
    );
    expect(preTax).toMatchObject({
      discount: money(10n),
      net: money(90n),
      tax: money(9n),
      total: money(99n),
    });

    const postTax = calculateBusinessEntry(
      {
        quantity: money(1n),
        unitPrice: money(100n),
        discount: money(10n),
        discountType: "PERCENT",
        discountHow: "POSTTAX",
        taxable: true,
      },
      TAX_TABLE,
    );
    expect(postTax).toMatchObject({
      net: money(90n),
      tax: money(10n),
      total: money(100n),
    });

    expect(
      calculateBusinessEntry(
        {
          quantity: money(1n),
          unitPrice: money(110n),
          taxable: true,
          taxIncluded: true,
        },
        TAX_TABLE,
      ),
    ).toMatchObject({
      net: money(100n),
      tax: money(10n),
      total: money(110n),
    });

    expect(
      calculateBusinessEntry(
        {
          quantity: money(1n),
          unitPrice: money(110n),
          taxable: true,
          taxIncluded: true,
          discount: money(10n),
          discountType: "PERCENT",
          discountHow: "PRETAX",
        },
        TAX_TABLE,
      ),
    ).toMatchObject({
      total: money(99n),
      tax: money(9n),
      net: money(90n),
    });

    expect(
      calculateBusinessEntry(
        {
          quantity: money(1n),
          unitPrice: money(110n),
          taxable: true,
          taxIncluded: true,
          discount: money(10n),
          discountType: "PERCENT",
          discountHow: "POSTTAX",
        },
        TAX_TABLE,
      ),
    ).toMatchObject({
      total: money(99n),
      tax: money(10n),
      net: money(89n),
    });

    expect(
      calculateBusinessEntry(
        { quantity: money(1n), unitPrice: money(100n), taxable: true },
        {
          entries: [{ accountGuid: TAX_LIABILITY, amount: money(5n), type: "VALUE" }],
        },
      ),
    ).toMatchObject({ net: money(100n), tax: money(5n), total: money(105n) });

    expect(
      calculateBusinessEntry(
        { quantity: money(1n), unitPrice: money(100n) },
        TAX_TABLE,
      ),
    ).toMatchObject({ tax: money(0n), total: money(100n) });
  });

  it("builds balanced invoice/bill posting splits with tax accounts and discounts", () => {
    const totals = calculateBusinessEntry(
      {
        quantity: money(1n),
        unitPrice: money(100n),
        discount: money(10n),
        discountType: "AMOUNT",
        taxIncluded: false,
        taxable: true,
      },
      TAX_TABLE,
    );
    const invoice = businessPostingSplits(
      [
        {
          accountGuid: "sales",
          net: totals.net,
          total: totals.total,
          taxComponents: totals.taxComponents,
        },
      ],
      "invoice",
      "receivable",
    );
    expect(invoice.total).toEqual(money(99n));
    expect(invoice.splits).toEqual([
      { accountGuid: "sales", value: money(-90n) },
      { accountGuid: TAX_LIABILITY, value: money(-9n) },
      { accountGuid: "receivable", value: money(99n) },
    ]);
    expect(invoice.splits.reduce((sum, split) => sum + split.value.num, 0n)).toBe(0n);

    const bill = businessPostingSplits(
      [
        {
          accountGuid: "rent",
          net: totals.net,
          total: totals.total,
          taxComponents: totals.taxComponents,
        },
      ],
      "bill",
      "payable",
    );
    expect(bill.splits).toEqual([
      { accountGuid: "rent", value: money(90n) },
      { accountGuid: TAX_LIABILITY, value: money(9n) },
      { accountGuid: "payable", value: money(-99n) },
    ]);
  });

  it("accumulates same-account posting splits when requested, matching GnuCash's Accumulate Splits option", () => {
    const line = (net: number, total: number) => ({
      accountGuid: "sales",
      net: money(BigInt(net)),
      total: money(BigInt(total)),
      taxComponents: [],
    });
    const separate = businessPostingSplits(
      [line(100, 150), line(50, 50)],
      "invoice",
      "receivable",
    );
    expect(separate.total).toEqual(money(200n));
    expect(separate.splits).toEqual([
      { accountGuid: "sales", value: money(-100n) },
      { accountGuid: "sales", value: money(-50n) },
      { accountGuid: "receivable", value: money(200n) },
    ]);
    const accumulated = businessPostingSplits(
      [line(100, 150), line(50, 50)],
      "invoice",
      "receivable",
      { accumulate: true },
    );
    expect(accumulated.splits).toEqual([
      { accountGuid: "sales", value: money(-150n) },
      { accountGuid: "receivable", value: money(200n) },
    ]);
  });

  it("calculates day and Proximo billing-term due dates", () => {
    expect(businessDueDate(null, "2026-01-31")).toBe("2026-01-31");
    expect(businessDueDate({ dueDays: 30 }, "2026-01-31")).toBe("2026-03-02");
    expect(businessDueDate({ dueDays: -2 }, "2026-03-01")).toBe("2026-02-27");
    expect(businessDueDate({ dueDay: 15, cutoffDay: 25 }, "2026-01-10")).toBe(
      "2026-02-15",
    );
    expect(businessDueDate({ dueDay: 15, cutoffDay: 25 }, "2026-01-26")).toBe(
      "2026-03-15",
    );
    expect(businessDueDate({ dueDay: 31, cutoffDay: 25 }, "2026-01-10")).toBe(
      "2026-02-28",
    );
    expect(businessDueDate({ dueDay: 15, cutoffDay: -1 }, "2026-01-31")).toBe(
      "2026-02-15",
    );
  });
});
