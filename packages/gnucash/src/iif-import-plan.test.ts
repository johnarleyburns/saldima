// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";
import type { ParsedIif, ParsedIifAccountRow, ParsedIifTransaction } from "./iif.ts";
import {
  buildIifImportPlan,
  existingIifAccountPaths,
  inferGnucashAccountType,
  isCreatableAccountType,
  normalizeIifAccountPathKey,
  trimIifPathSegments,
} from "./iif-import-plan.ts";
import { money } from "./money.ts";
import { GncXmlDocument } from "./xml-document.ts";

const fixturePath = fileURLToPath(
  new URL("../../../fixtures/books/oracle-mini.gnucash", import.meta.url),
);

async function loadFixtureDocument(): Promise<GncXmlDocument> {
  const xml = gunzipSync(await readFile(fixturePath)).toString("utf8");
  return GncXmlDocument.parse(xml);
}

function accountRow(
  name: string,
  type: string,
  overrides: Partial<ParsedIifAccountRow> = {},
): ParsedIifAccountRow {
  return { line: 1, name, type, description: "", code: "", ...overrides };
}

function transaction(
  date: string,
  splits: readonly { accountPath: string; amount: string; memo?: string }[],
  overrides: Partial<ParsedIifTransaction> = {},
): ParsedIifTransaction {
  return {
    line: 1,
    date,
    num: "",
    description: splits[0]?.memo ?? "",
    splits: splits.map((split, index) => ({
      line: index + 1,
      accountPath: split.accountPath,
      amount: parseAmount(split.amount),
      memo: split.memo ?? "",
      clear: "N",
    })),
    ...overrides,
  };
}

function parseAmount(text: string): ReturnType<typeof money> {
  const negative = text.startsWith("-");
  const [whole, decimals = "00"] = text.replace("-", "").split(".");
  const cents = BigInt(`${whole}${decimals.padEnd(2, "0").slice(0, 2)}`);
  return money(negative ? -cents : cents, 100n);
}

function emptyParsed(overrides: Partial<ParsedIif> = {}): ParsedIif {
  return { accounts: [], transactions: [], skippedSections: [], ...overrides };
}

describe("inferGnucashAccountType", () => {
  it("maps every exact-inverse keyword with confidence", () => {
    const exact: Record<string, string> = {
      AP: "PAYABLE",
      AR: "RECEIVABLE",
      BANK: "BANK",
      CCARD: "CREDIT",
      EQUITY: "EQUITY",
      EXP: "EXPENSE",
      INC: "INCOME",
      OASSET: "ASSET",
      OCLIAB: "LIABILITY",
    };
    for (const [iifType, expected] of Object.entries(exact)) {
      expect(inferGnucashAccountType(iifType)).toEqual({
        type: expected,
        confident: true,
      });
    }
  });

  it("is case-insensitive", () => {
    expect(inferGnucashAccountType("bank")).toEqual({ type: "BANK", confident: true });
  });

  it("gives every documented-ambiguous QuickBooks-only keyword a sensible but unconfident default", () => {
    const ambiguous: Record<string, string> = {
      COGS: "EXPENSE",
      EXEXP: "EXPENSE",
      EXINC: "INCOME",
      FIXASSET: "ASSET",
      LTLIAB: "LIABILITY",
      OCASSET: "ASSET",
      NONPOSTING: "ASSET",
    };
    for (const [iifType, expected] of Object.entries(ambiguous)) {
      expect(inferGnucashAccountType(iifType)).toEqual({
        type: expected,
        confident: false,
      });
    }
  });

  it("falls back to an unconfident ASSET for a blank or wholly unrecognised ACCNTTYPE", () => {
    expect(inferGnucashAccountType("")).toEqual({ type: "ASSET", confident: false });
    expect(inferGnucashAccountType("SOME_FUTURE_TYPE")).toEqual({
      type: "ASSET",
      confident: false,
    });
  });

  it("every inferred type is one this app's own 'Add account' form can create", () => {
    for (const iifType of [
      "AP",
      "AR",
      "BANK",
      "CCARD",
      "COGS",
      "EQUITY",
      "EXEXP",
      "EXINC",
      "EXP",
      "FIXASSET",
      "INC",
      "LTLIAB",
      "NONPOSTING",
      "OASSET",
      "OCASSET",
      "OCLIAB",
      "",
      "GARBAGE",
    ]) {
      expect(isCreatableAccountType(inferGnucashAccountType(iifType).type)).toBe(true);
    }
  });
});

describe("path helpers", () => {
  it("trims each colon segment but preserves case", () => {
    expect(trimIifPathSegments("  Assets : Bank :Checking  ")).toBe(
      "Assets:Bank:Checking",
    );
  });

  it("normalizes case and whitespace per segment for matching", () => {
    expect(normalizeIifAccountPathKey("Assets:Bank")).toBe(
      normalizeIifAccountPathKey("  assets : BANK "),
    );
  });
});

describe("existingIifAccountPaths", () => {
  it("maps every real account's full path to its guid, excluding ROOT", async () => {
    const doc = await loadFixtureDocument();
    const paths = existingIifAccountPaths(doc);
    expect([...paths.keys()].sort()).toEqual(
      ["assets", "assets:bank", "income", "income:salary"].sort(),
    );
    const bank = doc.accounts().find((account) => account.name === "Bank");
    expect(paths.get("assets:bank")).toBe(bank?.guid);
  });
});

describe("buildIifImportPlan", () => {
  it("matches an IIF account to an existing one by full path, case/whitespace-insensitively -- no new account staged", async () => {
    const doc = await loadFixtureDocument();
    const parsed = emptyParsed({
      accounts: [accountRow("  assets : BANK ", "BANK")],
    });
    const plan = buildIifImportPlan(parsed, doc);
    expect(plan.newAccounts).toEqual([]);
  });

  it("stages an account with no existing match as new, inferring its type", async () => {
    const doc = await loadFixtureDocument();
    const parsed = emptyParsed({
      accounts: [
        accountRow("Expenses:Office Supplies", "EXP", {
          description: "Office",
          code: "6100",
        }),
      ],
    });
    const plan = buildIifImportPlan(parsed, doc);
    // "Expenses" (undeclared parent) + "Expenses:Office Supplies" (declared leaf).
    expect(plan.newAccounts.map((account) => account.path)).toEqual([
      "Expenses",
      "Expenses:Office Supplies",
    ]);
    const [expenses, officeSupplies] = plan.newAccounts;
    expect(expenses?.parentPath).toBeNull();
    expect(expenses?.placeholder).toBe(true); // undeclared -> placeholder
    // Undeclared, so inferred from its declared child (an expense account),
    // never confidently -- the user still confirms it.
    expect(expenses?.inferredType).toBe("EXPENSE");
    expect(expenses?.typeConfident).toBe(false);

    expect(officeSupplies?.parentPath).toBe("Expenses");
    expect(officeSupplies?.inferredType).toBe("EXPENSE");
    expect(officeSupplies?.typeConfident).toBe(true);
    expect(officeSupplies?.placeholder).toBe(false);
    expect(officeSupplies?.description).toBe("Office");
    expect(officeSupplies?.code).toBe("6100");
  });

  it("keeps the first declaration when the same account path is declared twice, rather than silently overwriting it", async () => {
    const doc = await loadFixtureDocument();
    const parsed = emptyParsed({
      accounts: [
        accountRow("Expenses:Rent", "EXP", { description: "First", code: "1" }),
        accountRow("Expenses:Rent", "OCASSET", { description: "Second", code: "2" }),
      ],
    });
    const plan = buildIifImportPlan(parsed, doc);
    const rent = plan.newAccounts.find((account) => account.path === "Expenses:Rent");
    expect(rent?.inferredType).toBe("EXPENSE");
    expect(rent?.description).toBe("First");
    expect(rent?.code).toBe("1");
  });

  it("orders new accounts parents-before-children even when the file declares them out of order", async () => {
    const doc = await loadFixtureDocument();
    const parsed = emptyParsed({
      accounts: [
        accountRow("Liabilities:CreditCards:Visa", "CCARD"),
        accountRow("Liabilities", "OCLIAB"),
        accountRow("Liabilities:CreditCards", "OCLIAB"),
      ],
    });
    const plan = buildIifImportPlan(parsed, doc);
    expect(plan.newAccounts.map((account) => account.path)).toEqual([
      "Liabilities",
      "Liabilities:CreditCards",
      "Liabilities:CreditCards:Visa",
    ]);
  });

  it("flags an unconfident type inference but still stages the account for review, never silently", async () => {
    const doc = await loadFixtureDocument();
    const parsed = emptyParsed({
      accounts: [accountRow("Other Current Assets:Prepaid Insurance", "OCASSET")],
    });
    const plan = buildIifImportPlan(parsed, doc);
    const leaf = plan.newAccounts.find(
      (account) => account.path === "Other Current Assets:Prepaid Insurance",
    );
    expect(leaf?.inferredType).toBe("ASSET");
    expect(leaf?.typeConfident).toBe(false);
  });

  it("stages an account referenced only by a transaction split (never declared) as new, type-unconfident", async () => {
    const doc = await loadFixtureDocument();
    const parsed = emptyParsed({
      transactions: [
        transaction("2026-01-01", [
          { accountPath: "Assets:Bank", amount: "10.00" },
          { accountPath: "Expenses:Undeclared", amount: "-10.00" },
        ]),
      ],
    });
    const plan = buildIifImportPlan(parsed, doc);
    const undeclared = plan.newAccounts.find(
      (account) => account.path === "Expenses:Undeclared",
    );
    expect(undeclared).toBeDefined();
    expect(undeclared?.typeConfident).toBe(false);
    // No ACCNT row of its own, but a split posts to it directly, so it
    // must stay postable -- a placeholder can never receive a posting.
    expect(undeclared?.placeholder).toBe(false);
    expect(plan.transactions).toHaveLength(1);
  });

  it("never stages an account a split posts to directly as a placeholder, even when undeclared", async () => {
    const doc = await loadFixtureDocument();
    const parsed = emptyParsed({
      transactions: [
        transaction("2026-01-01", [
          { accountPath: "Assets:Bank", amount: "10.00" },
          // Posts straight to "Expenses" *and* to a child of it: the parent
          // is undeclared, but it really receives a posting, so it can't
          // be a placeholder (placeholders never receive postings).
          { accountPath: "Expenses", amount: "-4.00" },
          { accountPath: "Expenses:Undeclared", amount: "-6.00" },
        ]),
      ],
    });
    const plan = buildIifImportPlan(parsed, doc);
    const byPath = new Map(plan.newAccounts.map((account) => [account.path, account]));
    expect(byPath.get("Expenses")?.placeholder).toBe(false);
    expect(byPath.get("Expenses:Undeclared")?.placeholder).toBe(false);
    expect(plan.transactions).toHaveLength(1);
  });

  it("infers an undeclared parent-only account's type from its declared children, still flagged for review", async () => {
    const doc = await loadFixtureDocument();
    const parsed = emptyParsed({
      accounts: [
        accountRow("Liabilities:Loans:Car", "LTLIAB"),
        accountRow("Liabilities:Loans:House", "OCLIAB"),
      ],
    });
    const plan = buildIifImportPlan(parsed, doc);
    const byPath = new Map(plan.newAccounts.map((account) => [account.path, account]));
    for (const parent of ["Liabilities", "Liabilities:Loans"]) {
      expect(byPath.get(parent)).toMatchObject({
        inferredType: "LIABILITY",
        typeConfident: false,
        placeholder: true,
      });
    }
  });

  it("rejects a transaction that posts to an existing placeholder account, but still imports the rest", async () => {
    const doc = await loadFixtureDocument();
    const assets = doc.accounts().find((account) => account.name === "Assets");
    if (!assets) throw new Error("fixture is missing Assets");
    doc.updateAccount(assets.guid, { placeholder: true });
    const parsed = emptyParsed({
      transactions: [
        transaction(
          "2026-01-01",
          [
            { accountPath: "assets", amount: "10.00", memo: "Into a placeholder" },
            { accountPath: "Income:Salary", amount: "-10.00" },
          ],
          { line: 7 },
        ),
        transaction("2026-01-02", [
          { accountPath: "Assets:Bank", amount: "5.00", memo: "Fine" },
          { accountPath: "Income:Salary", amount: "-5.00" },
        ]),
      ],
    });
    const plan = buildIifImportPlan(parsed, doc);
    expect(plan.transactions.map((planned) => planned.description)).toEqual(["Fine"]);
    expect(plan.rejectedTransactions).toEqual([
      {
        line: 7,
        date: "2026-01-01",
        description: "Into a placeholder",
        reason:
          'posts to "Assets", a placeholder account -- placeholder accounts only group other accounts and cannot receive postings',
      },
    ]);
  });

  it("resolves a planned transaction's split account paths to the file's own declared casing", async () => {
    const doc = await loadFixtureDocument();
    const parsed = emptyParsed({
      accounts: [accountRow("Expenses:Rent", "EXP")],
      transactions: [
        transaction("2026-02-01", [
          { accountPath: "assets:bank", amount: "-50.00" },
          { accountPath: "EXPENSES:RENT", amount: "50.00", memo: "Rent" },
        ]),
      ],
    });
    const plan = buildIifImportPlan(parsed, doc);
    expect(plan.transactions[0]?.splits.map((split) => split.accountPath)).toEqual([
      "Assets:Bank", // existing account's own real casing
      "Expenses:Rent", // the file's own ACCNT-declared casing
    ]);
  });

  describe("balance validation rejects a bad transaction without blocking the rest of the file", () => {
    it("rejects a transaction whose splits don't sum to zero, with a clear reason, and still plans the good ones", async () => {
      const doc = await loadFixtureDocument();
      const parsed = emptyParsed({
        transactions: [
          transaction(
            "2026-01-01",
            [
              { accountPath: "Assets:Bank", amount: "10.00" },
              { accountPath: "Income:Salary", amount: "-9.00" },
            ],
            { line: 42, description: "Out of balance" },
          ),
          transaction("2026-01-02", [
            { accountPath: "Assets:Bank", amount: "20.00" },
            { accountPath: "Income:Salary", amount: "-20.00" },
          ]),
        ],
      });
      const plan = buildIifImportPlan(parsed, doc);
      expect(plan.transactions).toHaveLength(1);
      expect(plan.rejectedTransactions).toEqual([
        {
          line: 42,
          date: "2026-01-01",
          description: "Out of balance",
          reason: "splits sum to +1.00 instead of 0.00",
        },
      ]);
    });

    it("rejects a transaction with fewer than two splits", async () => {
      const doc = await loadFixtureDocument();
      const parsed = emptyParsed({
        transactions: [
          transaction("2026-01-01", [{ accountPath: "Assets:Bank", amount: "10.00" }]),
        ],
      });
      const plan = buildIifImportPlan(parsed, doc);
      expect(plan.transactions).toHaveLength(0);
      expect(plan.rejectedTransactions[0]?.reason).toMatch(/only 1 split/);
    });

    it("pluralises the 'split(s)' wording for zero splits too", async () => {
      const doc = await loadFixtureDocument();
      const parsed = emptyParsed({
        transactions: [{ ...transaction("2026-01-01", []), splits: [] }],
      });
      const plan = buildIifImportPlan(parsed, doc);
      expect(plan.rejectedTransactions[0]?.reason).toMatch(/only 0 splits/);
    });

    it("reports a shortfall (no leading '+') when splits sum to a negative amount", async () => {
      const doc = await loadFixtureDocument();
      const parsed = emptyParsed({
        transactions: [
          transaction("2026-01-01", [
            { accountPath: "Assets:Bank", amount: "10.00" },
            { accountPath: "Income:Salary", amount: "-11.00" },
          ]),
        ],
      });
      const plan = buildIifImportPlan(parsed, doc);
      expect(plan.rejectedTransactions[0]?.reason).toBe(
        "splits sum to -1.00 instead of 0.00",
      );
    });

    it("never drops a rejected transaction's accounts from the plan even though the transaction itself is rejected", async () => {
      const doc = await loadFixtureDocument();
      const parsed = emptyParsed({
        transactions: [
          transaction("2026-01-01", [
            { accountPath: "Assets:Bank", amount: "10.00" },
            { accountPath: "Expenses:Mystery", amount: "-9.00" },
          ]),
        ],
      });
      const plan = buildIifImportPlan(parsed, doc);
      expect(plan.rejectedTransactions).toHaveLength(1);
      expect(plan.newAccounts.map((account) => account.path)).toContain(
        "Expenses:Mystery",
      );
    });
  });

  it("passes skipped (unsupported-section) counts straight through", async () => {
    const doc = await loadFixtureDocument();
    const parsed = emptyParsed({
      skippedSections: [{ keyword: "CLASS", rowCount: 3 }],
    });
    const plan = buildIifImportPlan(parsed, doc);
    expect(plan.skippedSections).toEqual([{ keyword: "CLASS", rowCount: 3 }]);
  });

  it("never stages a second account at a path that already exists (PR #198's invariant), even for a different file casing", async () => {
    const doc = await loadFixtureDocument();
    const parsed = emptyParsed({
      accounts: [accountRow("ASSETS", "OASSET"), accountRow("assets:bank", "BANK")],
      transactions: [
        transaction("2026-01-01", [
          { accountPath: "Assets:Bank", amount: "1.00" },
          { accountPath: "Income:Salary", amount: "-1.00" },
        ]),
      ],
    });
    const plan = buildIifImportPlan(parsed, doc);
    expect(plan.newAccounts).toEqual([]);
    expect(plan.transactions[0]?.splits.map((split) => split.accountPath)).toEqual([
      "Assets:Bank",
      "Income:Salary",
    ]);
  });
});
