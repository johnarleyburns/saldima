// SPDX-License-Identifier: AGPL-3.0-only

import { money } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { toStatementView } from "./statement-view.ts";

describe("toStatementView", () => {
  it("formats a statement's balances at the app's fixed 100 fraction", () => {
    const view = toStatementView({
      guid: "b".repeat(32),
      accountGuid: "a".repeat(32),
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      beginningBalance: money(10_000n, 100n),
      endingBalance: money(12_345n, 100n),
      source: "mcp",
      createdAt: "2026-02-01T00:00:00.000Z",
      reconciledAt: null,
    });
    expect(view).toEqual({
      statement_id: "b".repeat(32),
      account_id: "a".repeat(32),
      period_start: "2026-01-01",
      period_end: "2026-01-31",
      beginning_balance: "100.00",
      ending_balance: "123.45",
      source: "mcp",
      created_at: "2026-02-01T00:00:00.000Z",
      reconciled_at: null,
    });
  });

  it("carries a non-null reconciled_at through unchanged", () => {
    const view = toStatementView({
      guid: "c".repeat(32),
      accountGuid: "a".repeat(32),
      periodStart: "2026-02-01",
      periodEnd: "2026-02-28",
      beginningBalance: money(0n),
      endingBalance: money(0n),
      source: "",
      createdAt: "2026-03-01T00:00:00.000Z",
      reconciledAt: "2026-03-02T00:00:00.000Z",
    });
    expect(view.reconciled_at).toBe("2026-03-02T00:00:00.000Z");
  });
});
