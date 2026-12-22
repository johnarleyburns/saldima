// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { autoClearAccount, solveAutoClear } from "./autoclear.ts";
import { money } from "./money.ts";
import { newGuid } from "./new-guid.ts";
import { GncXmlDocument } from "./xml-document.ts";
import { writeGnuCashXml } from "./xml-writer.ts";

const USD = { space: "CURRENCY", id: "USD" };

function fixture() {
  const document = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "a".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = document.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("missing root");
  const bank = document.createAccount(
    { name: "Checking", type: "BANK", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  const sales = document.createAccount(
    { name: "Sales", type: "INCOME", parentGuid: root.guid, commodity: USD },
    newGuid(),
  );
  return { document, bank, sales };
}

function post(
  document: GncXmlDocument,
  bankGuid: string,
  salesGuid: string,
  date: string,
  description: string,
  amount: bigint,
): string {
  const txId = newGuid();
  const tx = document.postTransaction(
    {
      currency: USD,
      datePosted: `${date} 10:00:00 +0000`,
      dateEntered: `${date} 10:00:00 +0000`,
      description,
      splits: [
        { accountGuid: bankGuid, value: money(amount, 100n) },
        { accountGuid: salesGuid, value: money(-amount, 100n) },
      ],
    },
    { transaction: txId, splits: [newGuid(), newGuid()] },
  );
  return tx.guid;
}

describe("auto-clear (GnuCash Actions -> Auto clear)", () => {
  it("clears the unique subset of uncleared splits reaching the ending balance", () => {
    const { document, bank, sales } = fixture();
    const tx1 = post(
      document,
      bank.guid,
      sales.guid,
      "2026-01-02",
      "Deposit 1",
      10000n,
    );
    const tx2 = post(document, bank.guid, sales.guid, "2026-01-03", "Deposit 2", 5000n);
    const tx3 = post(document, bank.guid, sales.guid, "2026-01-04", "Deposit 3", 2500n);
    const tx4 = post(
      document,
      bank.guid,
      sales.guid,
      "2026-01-05",
      "Reconciled",
      7500n,
    );
    const reconciled = document.transaction(tx4);
    const reconciledSplit = reconciled?.splits.find(
      (split) => split.accountGuid === bank.guid,
    );
    if (!reconciledSplit) throw new Error("missing fixture split");
    document.setSplitReconcileState(
      tx4,
      reconciledSplit.guid,
      "y",
      "2026-01-31 00:00:00 +0000",
    );

    const result = autoClearAccount(document, bank.guid, money(20000n, 100n));
    expect(result.cleared.map((entry) => entry.transactionGuid).sort()).toEqual(
      [tx1, tx3].sort(),
    );
    expect(result.count).toBe(2);
    expect(result.alreadyCleared).toBe("75.00");
    const states = document
      .transactions()
      .flatMap((tx) =>
        tx.splits
          .filter((split) => split.accountGuid === bank.guid)
          .map((split) => [tx.guid, split.reconcileState] as const),
      );
    expect(new Map(states).get(tx1)).toBe("c");
    expect(new Map(states).get(tx2)).toBe("n");
    expect(new Map(states).get(tx3)).toBe("c");
    expect(new Map(states).get(tx4)).toBe("y");
  });

  it("refuses ambiguous and unreachable targets without changing reconcile states", () => {
    const { document, bank, sales } = fixture();
    const tx1 = post(document, bank.guid, sales.guid, "2026-01-02", "Same 1", 5000n);
    const tx2 = post(document, bank.guid, sales.guid, "2026-01-03", "Same 2", 5000n);
    expect(() => autoClearAccount(document, bank.guid, money(5000n, 100n))).toThrow(
      /Cannot uniquely clear splits/,
    );
    for (const tx of [tx1, tx2]) {
      const split = document
        .transaction(tx)
        ?.splits.find((entry) => entry.accountGuid === bank.guid);
      expect(split?.reconcileState).toBe("n");
    }
    expect(() => autoClearAccount(document, bank.guid, money(2500n, 100n))).toThrow(
      /cannot be cleared/,
    );
  });

  it("reports an account already at its auto-clear balance and skips zero splits", () => {
    const { document, bank, sales } = fixture();
    const tx1 = post(document, bank.guid, sales.guid, "2026-01-02", "Cleared", 10000n);
    const split = document
      .transaction(tx1)
      ?.splits.find((entry) => entry.accountGuid === bank.guid);
    if (!split) throw new Error("missing fixture split");
    document.setSplitReconcileState(tx1, split.guid, "c");
    expect(() => autoClearAccount(document, bank.guid, money(10000n, 100n))).toThrow(
      /already at Auto-Clear Balance/,
    );
    const result = solveAutoClear(
      [
        {
          splitGuid: "a",
          transactionGuid: "t1",
          date: "2026-01-02",
          amount: money(0n),
          reconcileState: "n",
        },
        {
          splitGuid: "b",
          transactionGuid: "t2",
          date: "2026-01-03",
          amount: money(1000n, 100n),
          reconcileState: "n",
        },
      ],
      money(1000n, 100n),
    );
    expect(result.cleared.map((entry) => entry.splitGuid)).toEqual(["b"]);
  });

  it("stops after a bounded search when there are too many combinations", () => {
    const splits = Array.from({ length: 24 }, (_, index) => ({
      splitGuid: `s${index}`,
      transactionGuid: `t${index}`,
      date: "2026-01-02",
      amount: money(BigInt((index + 1) * 100), 100n),
      reconcileState: "n",
    }));
    expect(() =>
      solveAutoClear(splits, money(12345n, 100n), { maxNodes: 100 }),
    ).toThrow(/search limit/);
  });

  it("rejects unknown accounts and splits lists beyond the safe bound", () => {
    const { document } = fixture();
    expect(() => autoClearAccount(document, "f".repeat(32), money(100n, 100n))).toThrow(
      /unknown account/,
    );
    const many = Array.from({ length: 501 }, (_, index) => ({
      splitGuid: `s${index}`,
      transactionGuid: `t${index}`,
      date: "2026-01-02",
      amount: money(100n, 100n),
      reconcileState: "n",
    }));
    expect(() => solveAutoClear(many, money(100n, 100n))).toThrow(/limited to 500/);
  });

  it("handles negative targets, equal-magnitude ties and default descriptions", () => {
    const { document } = fixture();
    expect(() =>
      solveAutoClear(
        [
          {
            splitGuid: "a",
            transactionGuid: "ta",
            date: "2026-01-02",
            amount: money(100n, 100n),
            reconcileState: "n",
          },
        ],
        money(-100n, 100n),
      ),
    ).toThrow(/cannot be cleared/);
    const tied = solveAutoClear(
      [
        {
          splitGuid: "neg",
          transactionGuid: "tn",
          date: "2026-01-02",
          amount: money(-100n, 100n),
          reconcileState: "n",
        },
        {
          splitGuid: "pos",
          transactionGuid: "tp",
          date: "2026-01-03",
          amount: money(100n, 100n),
          reconcileState: "n",
        },
        {
          splitGuid: "other",
          transactionGuid: "to",
          date: "2026-01-04",
          amount: money(50n, 100n),
          reconcileState: "n",
        },
      ],
      money(150n, 100n),
    );
    expect(tied.cleared.map((entry) => entry.splitGuid).sort()).toEqual([
      "other",
      "pos",
    ]);
    expect(tied.cleared.every((entry) => entry.description === "")).toBe(true);
    expect(() => autoClearAccount(document, "f".repeat(32), money(100n, 100n))).toThrow(
      /unknown account/,
    );
  });
});
