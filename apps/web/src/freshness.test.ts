// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { type BankSource, freshness, freshnessLine, NEVER } from "./freshness.ts";

const link = (accountGuid: string, at: string | null): BankSource => ({
  accountGuid,
  at,
  by: "simplefin",
});
const statement = (accountGuid: string, at: string | null): BankSource => ({
  accountGuid,
  at,
  by: "statement",
});

describe("freshness", () => {
  it("takes the newer of the bank link and the statement import, for each account", () => {
    const { byAccount, book } = freshness(
      [
        link("a", "2026-12-20T10:00:00.000Z"),
        statement("a", "2026-12-22T09:00:00.000Z"),
        statement("a", "2026-11-01T09:00:00.000Z"),
        link("b", "2026-12-21T10:00:00.000Z"),
        statement("b", "2026-12-01T09:00:00.000Z"),
        statement("c", null),
      ],
      new Map([
        ["a", "2026-10-31"],
        ["c", "2026-11-30"],
      ]),
      new Map([
        ["a", "2026-12-19"],
        ["b", "2026-12-23"],
      ]),
      new Map([["a", "2026-12-05"]]),
    );
    expect(byAccount.get("a")).toEqual({
      bank_updated_at: "2026-12-22T09:00:00.000Z",
      bank_updated_by: "statement",
      reconciled_on: "2026-10-31",
      latest_transaction_on: "2026-12-19",
      waiting_since: "2026-12-05",
    });
    expect(byAccount.get("b")).toEqual({
      bank_updated_at: "2026-12-21T10:00:00.000Z",
      bank_updated_by: "simplefin",
      reconciled_on: null,
      latest_transaction_on: "2026-12-23",
      waiting_since: null,
    });
    // Uploaded but never imported is not an update.
    expect(byAccount.get("c")).toEqual({
      bank_updated_at: null,
      bank_updated_by: null,
      reconciled_on: "2026-11-30",
      latest_transaction_on: null,
      waiting_since: null,
    });
    // The book as a whole: its newest of each, but the longest wait.
    expect(book).toEqual({
      bank_updated_at: "2026-12-22T09:00:00.000Z",
      bank_updated_by: "statement",
      reconciled_on: "2026-11-30",
      latest_transaction_on: "2026-12-23",
      waiting_since: "2026-12-05",
    });
  });

  const now = "2026-12-24T19:31:00.000Z";
  const never = { ...NEVER, changed_at: null, closed_through: null };

  it("says never, not nothing, for a new book", () => {
    expect(freshness([], new Map(), new Map(), new Map()).book).toEqual(NEVER);
    const line = freshnessLine(never, now);
    expect(line).toContain("Last bank update: never");
    expect(line).toContain("Last reconciled: never");
    // These two only mean something once they have happened.
    expect(line).not.toContain("waiting");
    expect(line).not.toContain("closed");
  });

  it("writes times the browser can turn into local ones, and dates it must not", () => {
    const line = freshnessLine(
      {
        bank_updated_at: "2026-12-22T09:05:00.000Z",
        bank_updated_by: "statement",
        reconciled_on: "2026-11-30",
        latest_transaction_on: "2026-12-21",
        waiting_since: "2026-12-05",
        changed_at: "2026-12-23T08:00:00.000Z",
        closed_through: "2025-12-31",
      },
      now,
    );
    expect(line).toContain(
      '<time datetime="2026-12-24T19:31:00.000Z" data-local>Dec 24, 2026, 19:31 UTC</time>',
    );
    expect(line).toContain("Dec 22, 2026, 09:05 UTC</time> (statement)");
    expect(line).toContain('<time datetime="2026-11-30">Nov 30, 2026</time>');
    for (const text of [
      "Last change: ",
      'Newest transaction: <time datetime="2026-12-21">',
      'Bank items waiting since: <time datetime="2026-12-05">',
      'Books closed through: <time datetime="2025-12-31">',
    ]) {
      expect(line).toContain(text);
    }
  });
});
