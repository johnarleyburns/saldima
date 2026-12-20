// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { evaluateScheduledFormula } from "./formula.ts";
import { equalsMoney, money } from "./money.ts";

describe("scheduled transaction formulas", () => {
  it("evaluates exact decimal arithmetic with precedence, parentheses and powers", () => {
    expect(equalsMoney(evaluateScheduledFormula("1200.00"), money(120000n, 100n))).toBe(
      true,
    );
    expect(equalsMoney(evaluateScheduledFormula("10 + 2 * 3"), money(16n))).toBe(true);
    expect(equalsMoney(evaluateScheduledFormula("(10 + 2) * 3 / 4"), money(9n))).toBe(
      true,
    );
    expect(equalsMoney(evaluateScheduledFormula("-5 + 2^3"), money(3n))).toBe(true);
  });

  it("rejects malformed or unsupported formulas", () => {
    expect(() => evaluateScheduledFormula("")).toThrow(/empty/);
    expect(() => evaluateScheduledFormula("1 / 0")).toThrow(/division by zero/);
    expect(() => evaluateScheduledFormula("foo + 1")).toThrow(/unsupported/);
    expect(() => evaluateScheduledFormula("(1 + 2")).toThrow(/closing|unexpected end/);
  });
});
