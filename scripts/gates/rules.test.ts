// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { scanSource } from "./rules.mjs";

const file = (name: string): string => `packages/gnucash/src/${name}`;

describe("no JS numbers for money", () => {
  it("flags a number-typed money variable", () => {
    const findings = scanSource(file("ledger.ts"), "const totalAmount: number = 10;");
    expect(findings.map((f) => f.rule)).toEqual(["money-number"]);
  });

  it("flags a money property typed number", () => {
    const findings = scanSource(
      file("ledger.ts"),
      "interface Split { readonly debit: number }",
    );
    expect(findings[0]?.rule).toBe("money-number");
  });

  it("allows bigint money and plain numbers that are not money", () => {
    expect(
      scanSource(
        file("ledger.ts"),
        "const amountNum: bigint = 1n; const rowIndex: number = 0;",
      ),
    ).toEqual([]);
  });

  it("does not police test files", () => {
    expect(scanSource(file("ledger.test.ts"), "const amount: number = 1;")).toEqual([]);
  });
});

describe("seams for randomness and time", () => {
  it("flags Math.random in product code", () => {
    expect(scanSource(file("ids.ts"), "Math.random();")[0]?.rule).toBe("math-random");
  });

  // The gate used to match only the literal `Math.random()` call shape, so
  // any of these reached the same non-cryptographic RNG without tripping it.
  it.each([
    ["aliased reference", "const r = Math.random; r();"],
    ["element access", 'Math["random"]();'],
    ["template-literal element access", "Math[`random`]();"],
    ["parenthesised receiver", "(Math).random();"],
    ["globalThis receiver", "globalThis.Math.random();"],
    ["window receiver", "window.Math.random();"],
    ["self receiver", "self.Math.random();"],
    ["optional call", "Math.random?.();"],
    ["passed as a callback", "Array.from({ length: 4 }, Math.random);"],
    ["destructured", "const { random } = Math; random();"],
    ["destructured with rename", "const { random: rng } = Math; rng();"],
  ])("flags Math.random via %s", (_label, source) => {
    expect(scanSource(file("ids.ts"), source).map((f) => f.rule)).toContain(
      "math-random",
    );
  });

  it("does not flag unrelated `random` names or other Math members", () => {
    expect(
      scanSource(
        file("ids.ts"),
        "const random = crypto.getRandomValues(new Uint8Array(4)); Math.floor(1.5); rng.random(); const { floor } = Math;",
      ),
    ).toEqual([]);
  });

  it("flags direct clock reads in product code", () => {
    expect(scanSource(file("lease.ts"), "Date.now();")[0]?.rule).toBe("direct-clock");
    expect(scanSource(file("lease.ts"), "new Date();")[0]?.rule).toBe("direct-clock");
  });

  it("allows clock reads inside the clock adapter", () => {
    expect(
      scanSource("packages/testkit/src/time/system-clock.ts", "Date.now();"),
    ).toEqual([]);
  });

  it("allows clock reads in a shared e2e helper module, not just *.spec.ts", () => {
    expect(scanSource("e2e/helpers.ts", "Date.now();")).toEqual([]);
  });
});

describe("raw deletes", () => {
  it("flags DELETE FROM outside the data-access module", () => {
    expect(scanSource(file("ui.ts"), 'db.run("DELETE FROM splits")')[0]?.rule).toBe(
      "raw-delete",
    );
  });

  it("allows DELETE FROM in the data-access module", () => {
    expect(
      scanSource(
        "packages/gnucash/src/data-access/delete.ts",
        'db.run("DELETE FROM splits")',
      ),
    ).toEqual([]);
  });
});
