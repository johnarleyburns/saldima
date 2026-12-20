// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
  ACCOUNT_TYPES,
  accountTypeLabel,
  isAssetAccountType,
  isCashAccountType,
  isLiabilityAccountType,
} from "./account-types.ts";

describe("GnuCash account type vocabulary", () => {
  it("includes every non-structural GnuCash account type, including legacy aliases", () => {
    expect([...ACCOUNT_TYPES].sort()).toEqual(
      [
        "ASSET",
        "BANK",
        "CASH",
        "CHECKING",
        "SAVINGS",
        "MONEYMRKT",
        "CREDIT",
        "CREDITLINE",
        "LIABILITY",
        "RECEIVABLE",
        "PAYABLE",
        "STOCK",
        "MUTUAL",
        "CURRENCY",
        "EQUITY",
        "INCOME",
        "EXPENSE",
        "TRADING",
      ].sort(),
    );
    expect(ACCOUNT_TYPES).not.toContain("ROOT");
  });

  it("labels every type with desktop GnuCash's display wording", () => {
    expect(accountTypeLabel("CHECKING")).toBe("Checking");
    expect(accountTypeLabel("SAVINGS")).toBe("Savings");
    expect(accountTypeLabel("MONEYMRKT")).toBe("Money Market");
    expect(accountTypeLabel("CREDITLINE")).toBe("Credit Line");
    expect(accountTypeLabel("RECEIVABLE")).toBe("A/Receivable");
    expect(accountTypeLabel("PAYABLE")).toBe("A/Payable");
    expect(accountTypeLabel("ROOT")).toBe("Root");
    expect(accountTypeLabel("UNKNOWN_FUTURE_TYPE")).toBe("UNKNOWN_FUTURE_TYPE");
  });

  it("classifies asset, liability and cash types like GnuCash reports", () => {
    for (const type of [
      "ASSET",
      "BANK",
      "CASH",
      "CHECKING",
      "SAVINGS",
      "MONEYMRKT",
      "RECEIVABLE",
      "STOCK",
      "MUTUAL",
      "CURRENCY",
    ]) {
      expect(isAssetAccountType(type), type).toBe(true);
      expect(isLiabilityAccountType(type), type).toBe(false);
    }
    for (const type of ["LIABILITY", "CREDIT", "CREDITLINE", "PAYABLE"]) {
      expect(isLiabilityAccountType(type), type).toBe(true);
      expect(isAssetAccountType(type), type).toBe(false);
    }
    for (const type of ["BANK", "CASH", "CHECKING", "SAVINGS", "MONEYMRKT"]) {
      expect(isCashAccountType(type), type).toBe(true);
    }
    expect(isCashAccountType("ASSET")).toBe(false);
    expect(isCashAccountType("TRADING")).toBe(false);
  });
});
