// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";

import { formatMoney, money } from "./money.ts";
import {
  DEFAULT_MAPPED_TEMPLATE_IDS,
  defaultTaxLineForAccount,
  defaultTaxLineMapEntries,
  splitForQjv,
  taxLineByCode,
  taxLinesForSchedule,
  templateAccountNames,
} from "./tax-lines.ts";

describe("tax line catalog", () => {
  it("looks up a real Schedule C and a real Schedule E code", () => {
    expect(taxLineByCode("N293")).toMatchObject({
      schedule: "C",
      kind: "income",
      label: "Gross receipts or sales",
    });
    expect(taxLineByCode("N334")).toMatchObject({
      schedule: "E",
      kind: "expense",
      label: "Mortgage interest expense",
    });
  });

  it("returns null for an unknown or missing code, never throwing", () => {
    expect(taxLineByCode("N999999")).toBeNull();
    expect(taxLineByCode(null)).toBeNull();
    expect(taxLineByCode(undefined)).toBeNull();
    expect(taxLineByCode("")).toBeNull();
  });

  it("splits lines by schedule", () => {
    const scheduleC = taxLinesForSchedule("C");
    const scheduleE = taxLinesForSchedule("E");
    expect(scheduleC.every((line) => line.schedule === "C")).toBe(true);
    expect(scheduleE.every((line) => line.schedule === "E")).toBe(true);
    expect(scheduleC.length).toBeGreaterThan(0);
    expect(scheduleE.length).toBeGreaterThan(0);
  });
});

describe("default mapping heuristic, drift-checked against templates.ts", () => {
  it("never hand-maintains a name templates.ts does not actually have", () => {
    for (const entry of defaultTaxLineMapEntries()) {
      const names = templateAccountNames(entry.templateId);
      expect(
        names,
        `expected "${entry.accountName}" to be a real account in the "${entry.templateId}" template`,
      ).toContain(entry.accountName);
      expect(taxLineByCode(entry.code)).not.toBeNull();
    }
  });

  it("covers every template the default map claims to", () => {
    const covered = new Set(defaultTaxLineMapEntries().map((e) => e.templateId));
    for (const id of DEFAULT_MAPPED_TEMPLATE_IDS) expect(covered.has(id)).toBe(true);
  });

  it("maps the property-rental template's clean Schedule E accounts", () => {
    expect(defaultTaxLineForAccount("property-rental", "Rental Income")).toMatchObject({
      code: "N326",
      schedule: "E",
    });
    expect(
      defaultTaxLineForAccount("property-rental", "Mortgage Interest"),
    ).toMatchObject({ code: "N334", schedule: "E" });
    expect(defaultTaxLineForAccount("property-rental", "Utilities")).toMatchObject({
      code: "N339",
      schedule: "E",
    });
  });

  it("maps the airbnb-host template's clean Schedule E accounts", () => {
    expect(
      defaultTaxLineForAccount("airbnb-host", "Guest Rental Income"),
    ).toMatchObject({ code: "N326", schedule: "E" });
    expect(defaultTaxLineForAccount("airbnb-host", "Insurance")).toMatchObject({
      code: "N332",
      schedule: "E",
    });
  });

  it("maps the freelancer template's clean Schedule C accounts", () => {
    expect(defaultTaxLineForAccount("freelancer", "Consulting Income")).toMatchObject({
      code: "N293",
      schedule: "C",
    });
    expect(defaultTaxLineForAccount("freelancer", "Travel")).toMatchObject({
      code: "N317",
      schedule: "C",
    });
    expect(defaultTaxLineForAccount("freelancer", "Office Supplies")).toMatchObject({
      code: "N301",
      schedule: "C",
    });
  });

  it("leaves accounts with no clean real-world match unmapped, never guessing", () => {
    // Depreciation needs Form 4562's asset detail, not a flat TXF dollar
    // line, for both schedules -- a real GnuCash export would have no
    // category for it either.
    expect(defaultTaxLineForAccount("property-rental", "Depreciation")).toBeNull();
    expect(
      defaultTaxLineForAccount("airbnb-host", "Furnishings Depreciation"),
    ).toBeNull();
    // HOA fees / cleaning fee income have no single clean Schedule E line.
    expect(defaultTaxLineForAccount("property-rental", "HOA Fees")).toBeNull();
    expect(defaultTaxLineForAccount("airbnb-host", "Cleaning Fees Income")).toBeNull();
    // Self-employed health insurance and SE tax are not Schedule C lines at
    // all (Schedule 1 and Schedule SE, respectively).
    expect(defaultTaxLineForAccount("freelancer", "Health Insurance")).toBeNull();
    expect(defaultTaxLineForAccount("freelancer", "Self-Employment Tax")).toBeNull();
  });

  it("never maps a template with no default table, or a name from the wrong template", () => {
    expect(defaultTaxLineForAccount("personal", "Utilities")).toBeNull();
    expect(defaultTaxLineForAccount(undefined, "Utilities")).toBeNull();
    expect(defaultTaxLineForAccount(null, "Rental Income")).toBeNull();
    // "Utilities" exists in `personal` too, but a personal book's utilities
    // bill is not rental activity -- the lookup must be template-scoped.
    expect(defaultTaxLineForAccount("personal", "Rental Income")).toBeNull();
  });

  it("leaves an unrecognised account name unmapped entirely", () => {
    expect(
      defaultTaxLineForAccount("freelancer", "Miscellaneous Woodworking Supplies"),
    ).toBeNull();
  });
});

describe("splitForQjv", () => {
  it("defaults to an even 50/50 split that sums exactly to the total", () => {
    const total = money(10000n, 100n); // $100.00
    const { filerA, filerB } = splitForQjv(total);
    expect(formatMoney(filerA, 100n)).toBe("50.00");
    expect(formatMoney(filerB, 100n)).toBe("50.00");
  });

  it("splits by an editable percentage and still sums exactly, with remainder going to filer B", () => {
    // $0.01 split 50/50: filer A's rounded share takes the odd cent, filer
    // B is whatever is left -- never a double-rounded, lossy split.
    const total = money(1n, 100n); // $0.01
    const { filerA, filerB } = splitForQjv(total, money(50n));
    expect(formatMoney(filerA, 100n)).toBe("0.01");
    expect(formatMoney(filerB, 100n)).toBe("0.00");
    expect(sumsExactly(filerA, filerB, total)).toBe(true);
  });

  it("handles a total not evenly divisible by the chosen percentage", () => {
    const total = money(10000n, 100n); // $100.00
    const { filerA, filerB } = splitForQjv(total, money(3333n, 100n)); // 33.33%
    expect(formatMoney(filerA, 100n)).toBe("33.33");
    expect(formatMoney(filerB, 100n)).toBe("66.67");
    expect(sumsExactly(filerA, filerB, total)).toBe(true);
  });

  it("sums exactly for an odd-cent total across a sweep of percentages", () => {
    const total = money(123_457n, 100n); // $1234.57
    for (const pct of [0n, 1n, 25n, 33n, 50n, 67n, 99n, 100n]) {
      const { filerA, filerB } = splitForQjv(total, money(pct));
      expect(sumsExactly(filerA, filerB, total)).toBe(true);
    }
  });

  it("handles a negative total (a net loss line) the same way", () => {
    const total = money(-10001n, 100n); // -$100.01
    const { filerA, filerB } = splitForQjv(total, money(50n));
    expect(sumsExactly(filerA, filerB, total)).toBe(true);
  });
});

function sumsExactly(
  a: ReturnType<typeof money>,
  b: ReturnType<typeof money>,
  total: ReturnType<typeof money>,
): boolean {
  // Compare as exact rationals, not just formatted strings.
  const sumNum = a.num * b.denom + b.num * a.denom;
  const sumDenom = a.denom * b.denom;
  return sumNum * total.denom === total.num * sumDenom;
}
