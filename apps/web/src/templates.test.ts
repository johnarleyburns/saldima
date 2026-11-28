// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import {
  accountTypeLabel,
  flattenTemplate,
  isTemplateId,
  TEMPLATE_IDS,
  templateById,
  templateLabel,
} from "./templates.ts";

const ALLOWED = new Set([
  "ASSET",
  "BANK",
  "CASH",
  "CREDIT",
  "LIABILITY",
  "INCOME",
  "EXPENSE",
  "EQUITY",
  "RECEIVABLE",
  "PAYABLE",
]);

describe("book templates", () => {
  it("exposes the three P1 templates", () => {
    expect(TEMPLATE_IDS).toEqual(["personal", "small-business", "insurance-agency"]);
    for (const id of TEMPLATE_IDS) expect(isTemplateId(id)).toBe(true);
    expect(isTemplateId("nope")).toBe(false);
    expect(templateById(undefined).id).toBe("personal");
    expect(templateById("nope").id).toBe("personal");
    expect(templateLabel("small-business")).toBe("Small business");
    expect(templateLabel("imported")).toBe("Imported");
  });

  it("has unique paths and allowed account types in every template", () => {
    for (const id of TEMPLATE_IDS) {
      const rows = flattenTemplate(templateById(id));
      const paths = rows.map((row) => row.path);
      expect(new Set(paths).size).toBe(paths.length);
      for (const row of rows) {
        expect(ALLOWED.has(row.type)).toBe(true);
        expect(row.name.length).toBeGreaterThan(0);
      }
    }
  });

  it("seeds an agency chart with trust and commission accounts", () => {
    const rows = flattenTemplate(templateById("insurance-agency"));
    const paths = rows.map((row) => row.path);
    expect(paths).toContain("Assets/Trust/Premium Trust");
    expect(paths).toContain("Assets/Trust/Operating");
    expect(paths).toContain("Liabilities/Commissions Payable");
    expect(paths).toContain("Income/Commissions");
    expect(paths).toContain("Expenses/E&O Insurance");
  });

  it("keeps the personal template small and recognisable", () => {
    const paths = flattenTemplate(templateById("personal")).map((row) => row.path);
    expect(paths).toContain("Assets/Bank/Checking");
    expect(paths).toContain("Expenses/Groceries");
    expect(paths).not.toContain("Assets/Trust/Premium Trust");
  });

  it("labels account type codes the way desktop GnuCash does", () => {
    // Exact strings from desktop GnuCash's own xaccAccountGetTypeStr
    // (account_type_name in libgnucash/engine/Account.cpp). Never the wire
    // code itself — that stays untouched wherever it's stored or submitted.
    expect(accountTypeLabel("BANK")).toBe("Bank");
    expect(accountTypeLabel("CASH")).toBe("Cash");
    expect(accountTypeLabel("ASSET")).toBe("Asset");
    expect(accountTypeLabel("CREDIT")).toBe("Credit Card");
    expect(accountTypeLabel("LIABILITY")).toBe("Liability");
    expect(accountTypeLabel("STOCK")).toBe("Stock");
    expect(accountTypeLabel("MUTUAL")).toBe("Mutual Fund");
    expect(accountTypeLabel("CURRENCY")).toBe("Currency");
    expect(accountTypeLabel("INCOME")).toBe("Income");
    expect(accountTypeLabel("EXPENSE")).toBe("Expense");
    expect(accountTypeLabel("EQUITY")).toBe("Equity");
    expect(accountTypeLabel("RECEIVABLE")).toBe("A/Receivable");
    expect(accountTypeLabel("PAYABLE")).toBe("A/Payable");
    expect(accountTypeLabel("TRADING")).toBe("Trading");
    expect(accountTypeLabel("ROOT")).toBe("Root");
  });

  it("falls back to the raw code for an unrecognised account type", () => {
    expect(accountTypeLabel("FUTURETYPE")).toBe("FUTURETYPE");
    expect(accountTypeLabel("")).toBe("");
  });
});
