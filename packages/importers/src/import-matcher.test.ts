// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
  normalizePayee,
  normalizePayeeRules,
  suggestAccountForRow,
} from "./import-matcher.ts";

describe("import map payee rules and naive-Bayes history suggestions", () => {
  it("normalizes payees and rules", () => {
    expect(normalizePayee("  ACME  Store #42 ")).toBe("acme store 42");
    expect(
      normalizePayeeRules([
        { payee: "Acme Store", account_id: "groceries" },
        { payee: "", account_id: "bad" },
        { payee: "No Account" },
      ]),
    ).toEqual([{ payee: "Acme Store", accountId: "groceries" }]);
  });

  it("prefers an exact normalized per-payee rule", () => {
    const suggestion = suggestAccountForRow(
      { payee: "ACME STORE #42", memo: "card" },
      [{ payee: "acme store 42", accountId: "groceries" }],
      [{ description: "Acme Store", accountId: "other" }],
    );
    expect(suggestion).toMatchObject({
      accountId: "groceries",
      source: "rule",
      confidence: 1,
    });
  });

  it("scores history by matching tokens and returns none without evidence", () => {
    const history = [
      { description: "PAYROLL DIRECT DEP ACME CORP", accountId: "income-salary" },
      { description: "ACME CORP PAYROLL", accountId: "income-salary" },
      { description: "WHOLE FOODS MARKET", accountId: "groceries" },
    ];
    expect(
      suggestAccountForRow({ payee: "ACME CORP PAYROLL" }, [], history),
    ).toMatchObject({
      accountId: "income-salary",
      source: "history",
    });
    const confidence = suggestAccountForRow(
      { payee: "ACME CORP PAYROLL" },
      [],
      history,
    ).confidence;
    expect(confidence).toBeGreaterThan(0);
    expect(confidence).toBeLessThanOrEqual(1);
    expect(suggestAccountForRow({ payee: "UNKNOWN VENDOR XYZ" }, [], history)).toEqual({
      accountId: null,
      source: "none",
      confidence: 0,
    });
    expect(suggestAccountForRow({ payee: "" }, [], history)).toEqual({
      accountId: null,
      source: "none",
      confidence: 0,
    });
  });
});
