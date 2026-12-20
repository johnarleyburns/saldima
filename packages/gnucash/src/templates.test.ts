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

const EXPECTED_TEMPLATE_IDS = [
  "personal",
  "small-business",
  "insurance-agency",
  "property-rental",
  "airbnb-host",
  "dropshipper",
  "tax-preparer",
  "freelancer",
  "restaurant",
  "contractor",
  "retail-storefront",
  "professional-services",
] as const;

describe("book templates", () => {
  it("exposes the P1 templates plus the industry templates (P2.md track 2, partial)", () => {
    expect(TEMPLATE_IDS).toEqual(EXPECTED_TEMPLATE_IDS);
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

  it("seeds a property-rental chart with security deposits and landlord expenses", () => {
    const paths = flattenTemplate(templateById("property-rental")).map(
      (row) => row.path,
    );
    expect(paths).toContain("Income/Rental Income");
    expect(paths).toContain("Liabilities/Security Deposits Held");
    expect(paths).toContain("Expenses/Property Tax");
    expect(paths).toContain("Expenses/Mortgage Interest");
    expect(paths).toContain("Expenses/Repairs & Maintenance");
    expect(paths).toContain("Expenses/Property Management Fees");
    expect(paths).toContain("Expenses/Depreciation");
    expect(paths).toContain("Expenses/HOA Fees");
    expect(paths).toContain("Expenses/Insurance");
    expect(paths).toContain("Expenses/Utilities");
  });

  it("seeds an airbnb-host chart with cleaning, platform fees and occupancy tax", () => {
    const paths = flattenTemplate(templateById("airbnb-host")).map((row) => row.path);
    expect(paths).toContain("Income/Guest Rental Income");
    expect(paths).toContain("Income/Cleaning Fees Income");
    expect(paths).toContain("Liabilities/Occupancy Tax Payable");
    expect(paths).toContain("Expenses/Platform Fees (Airbnb/VRBO)");
    expect(paths).toContain("Expenses/Guest Supplies");
    expect(paths).toContain("Expenses/Furnishings Depreciation");
  });

  it("seeds a dropshipper chart with processor/marketplace fees and no inventory", () => {
    const paths = flattenTemplate(templateById("dropshipper")).map((row) => row.path);
    expect(paths).toContain("Expenses/Cost of Goods Sold");
    expect(paths).toContain("Expenses/Payment Processor Fees");
    expect(paths).toContain("Expenses/Marketplace Fees");
    expect(paths).toContain("Income/Returns & Refunds");
    // Drop shippers never hold stock -- this must stay a reseller template,
    // not a copy of a warehousing retail template.
    expect(paths.some((path) => path.includes("Inventory"))).toBe(false);
  });

  it("seeds a tax-preparer chart with E&O insurance and client trust liability", () => {
    const paths = flattenTemplate(templateById("tax-preparer")).map((row) => row.path);
    expect(paths).toContain("Income/Tax Preparation Fees");
    expect(paths).toContain("Expenses/Professional Liability (E&O) Insurance");
    expect(paths).toContain("Expenses/Continuing Education");
    expect(paths).toContain("Expenses/Tax Software & Subscriptions");
    expect(paths).toContain("Liabilities/Client Trust Liability");
  });

  it("seeds a freelancer chart with estimated taxes and self-employment tax", () => {
    const paths = flattenTemplate(templateById("freelancer")).map((row) => row.path);
    expect(paths).toContain("Income/Consulting Income");
    expect(paths).toContain("Liabilities/Estimated Taxes Payable");
    expect(paths).toContain("Expenses/Self-Employment Tax");
    expect(paths).toContain("Expenses/Home Office");
  });

  it("seeds a restaurant chart with food/beverage COGS and tips payable", () => {
    const paths = flattenTemplate(templateById("restaurant")).map((row) => row.path);
    expect(paths).toContain("Income/Food Sales");
    expect(paths).toContain("Liabilities/Tips Payable");
    expect(paths).toContain("Expenses/Cost of Goods Sold - Food");
    expect(paths).toContain("Expenses/Cost of Goods Sold - Beverage");
  });

  it("seeds a contractor chart with retainage receivable/payable", () => {
    const paths = flattenTemplate(templateById("contractor")).map((row) => row.path);
    expect(paths).toContain("Income/Contract Income");
    expect(paths).toContain("Assets/Retainage Receivable");
    expect(paths).toContain("Liabilities/Retainage Payable");
    expect(paths).toContain("Expenses/Subcontractor Expense");
  });

  it("seeds a retail-storefront chart with inventory and COGS", () => {
    const paths = flattenTemplate(templateById("retail-storefront")).map(
      (row) => row.path,
    );
    expect(paths).toContain("Income/Merchandise Sales");
    expect(paths).toContain("Assets/Inventory");
    expect(paths).toContain("Expenses/Cost of Goods Sold");
  });

  it("seeds a professional-services chart with client trust liability", () => {
    const paths = flattenTemplate(templateById("professional-services")).map(
      (row) => row.path,
    );
    expect(paths).toContain("Income/Professional Fees");
    expect(paths).toContain("Liabilities/Client Trust Liability");
    expect(paths).toContain("Expenses/Professional Liability Insurance");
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
    expect(accountTypeLabel("CHECKING")).toBe("Checking");
    expect(accountTypeLabel("SAVINGS")).toBe("Savings");
    expect(accountTypeLabel("MONEYMRKT")).toBe("Money Market");
    expect(accountTypeLabel("CREDITLINE")).toBe("Credit Line");
    expect(accountTypeLabel("ROOT")).toBe("Root");
  });

  it("falls back to the raw code for an unrecognised account type", () => {
    expect(accountTypeLabel("FUTURETYPE")).toBe("FUTURETYPE");
    expect(accountTypeLabel("")).toBe("");
  });
});
