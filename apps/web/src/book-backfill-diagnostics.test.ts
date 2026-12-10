// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import {
  buildZeroResultBackfillDiagnostics,
  ZERO_RESULT_BACKFILL_DIAGNOSTIC_TAG,
} from "./book.ts";

// Real incident, round 2: PR #171's `backfillLeadingHistoryGapCaveat`
// shipped an honest *caveat* for "0 transactions, no explanation" months,
// but no real diagnostic surface for a future investigation to start from
// -- just the same conclusion asserted again. This covers the one that
// replaces that gap: `fetchBackfillMonthRows` now calls
// `console.error(ZERO_RESULT_BACKFILL_DIAGNOSTIC_TAG, JSON.stringify(
// buildZeroResultBackfillDiagnostics(...)))` for exactly that shape, so a
// real raw response (not just "0 found") reaches `wrangler tail`. Tested
// here as a pure function -- not through a runtime test driving the real
// route -- because a Durable Object's own `console` binding is a separate
// object from a workerd runtime test file's; `vi.spyOn(console, "error")`
// in that kind of test observed zero calls even when the DO's code
// definitely ran `console.error(...)`, confirmed directly while building
// this (a direct `console.error()` call made from the test file's own
// scope *was* observed by the same spy in the same test run). This keeps
// the payload-shape contract testable without depending on that boundary.
describe("buildZeroResultBackfillDiagnostics", () => {
  const link = { id: "link-1", simplefinAccountId: "acct-checking" };

  it("reports the real window bounds as UTC ISO instants, exclusive end included", () => {
    const diagnostics = buildZeroResultBackfillDiagnostics(
      link,
      Date.UTC(2026, 2, 1, 0, 0, 0) / 1000,
      Date.UTC(2026, 3, 1, 0, 0, 0) / 1000,
      {
        id: "acct-checking",
        name: "Business Checking",
        balance: "100.00",
        transactions: [],
      },
      { errlist: [], connections: [] },
    );
    expect(diagnostics.windowStart).toBe("2026-03-01T00:00:00.000Z");
    expect(diagnostics.windowEnd).toBe("2026-04-01T00:00:00.000Z");
    expect(diagnostics.linkId).toBe("link-1");
    expect(diagnostics.simplefinAccountId).toBe("acct-checking");
  });

  it("reports an empty transactions array distinctly from a wholly absent transactions field", () => {
    const withEmptyArray = buildZeroResultBackfillDiagnostics(
      link,
      0,
      86400,
      { id: "acct-checking", name: "Checking", balance: "0.00", transactions: [] },
      { errlist: [], connections: [] },
    );
    expect(withEmptyArray.transactionsField).toBe("array of 0");

    const withAbsentField = buildZeroResultBackfillDiagnostics(
      link,
      0,
      86400,
      { id: "acct-checking", name: "Checking", balance: "0.00" } as never,
      { errlist: [], connections: [] },
    );
    expect(withAbsentField.transactionsField).toBe("absent");
  });

  // The real reason this exists: the protocol spec's own sample response
  // shows fields this app never read anywhere -- `balance-date`,
  // `available-balance`, and `extra` (whose only documented key is
  // `account-open-date`). A real bridge may or may not send any of these,
  // but if it does, this is now the one place that surfaces them instead
  // of silently dropping them along with the rest of the unused account
  // shape -- as *whether* each was sent, plus the dates, never the money
  // (see the next test).
  it("surfaces balance-date, account-open-date and which balance/extra fields were sent, even though SimplefinAccount's own type doesn't declare them", () => {
    const accountWithRealProtocolExtras = {
      id: "acct-checking",
      name: "Checking",
      balance: "1000.00",
      "balance-date": 1765000000,
      "available-balance": "950.00",
      extra: { "account-open-date": 1738368000, "routing-hint": "x" },
      transactions: [],
    } as never;
    const diagnostics = buildZeroResultBackfillDiagnostics(
      link,
      0,
      86400,
      accountWithRealProtocolExtras,
      { errlist: [], connections: [] },
    );
    expect(diagnostics.balance).toBe("present");
    expect(diagnostics.balanceDate).toBe(1765000000);
    expect(diagnostics.availableBalance).toBe("present");
    expect(diagnostics.extraKeys).toEqual(["account-open-date", "routing-hint"]);
    expect(diagnostics.accountOpenDate).toBe(1738368000);
  });

  it("reports absent balance/extra fields as absent rather than undefined", () => {
    const diagnostics = buildZeroResultBackfillDiagnostics(
      link,
      0,
      86400,
      { id: "acct-checking", name: "Checking", transactions: [] } as never,
      { errlist: [], connections: [] },
    );
    expect(diagnostics.balance).toBe("absent");
    expect(diagnostics.availableBalance).toBe("absent");
    expect(diagnostics.extraKeys).toBe("absent");
    expect(diagnostics.accountOpenDate).toBeUndefined();
  });

  // TECHNICAL-DESIGN.md §18.2 ("Never log: ... account balances"): this
  // payload goes to `console.error`, which with `observability.enabled`
  // in wrangler.jsonc is persisted to Workers Logs, not just streamed to
  // `wrangler tail`. A real customer's real bank balance must never land
  // there -- whether it arrives as `balance`, `available-balance`, or an
  // arbitrary server-defined key inside `extra`.
  it("never includes a balance amount, available-balance amount, extra value or account name in the logged payload", () => {
    const diagnostics = buildZeroResultBackfillDiagnostics(
      link,
      0,
      86400,
      {
        id: "acct-checking",
        name: "Private Name Checking",
        balance: "12345.67",
        "available-balance": "7654.32",
        extra: { "account-open-date": 1738368000, "credit-limit": "5555.55" },
        transactions: [],
      } as never,
      { errlist: [], connections: [] },
    );
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("12345.67");
    expect(serialized).not.toContain("7654.32");
    expect(serialized).not.toContain("5555.55");
    expect(serialized).not.toContain("Private Name Checking");
  });

  it("includes the real errlist and connections arrays verbatim, for a future investigation to actually read", () => {
    const diagnostics = buildZeroResultBackfillDiagnostics(
      link,
      0,
      86400,
      { id: "acct-checking", name: "Checking", balance: "0.00", transactions: [] },
      {
        errlist: [{ code: "act.missingdata", msg: "Incomplete transaction listing." }],
        connections: [{ name: "Example Bank", connId: "conn-1" }],
      },
    );
    expect(diagnostics.errlist).toEqual([
      { code: "act.missingdata", msg: "Incomplete transaction listing." },
    ]);
    expect(diagnostics.connections).toEqual([
      { name: "Example Bank", connId: "conn-1" },
    ]);
  });

  it("never includes an Access URL or credential field -- only credential-free account/response shape", () => {
    const diagnostics = buildZeroResultBackfillDiagnostics(
      link,
      0,
      86400,
      { id: "acct-checking", name: "Checking", balance: "0.00", transactions: [] },
      { errlist: [], connections: [] },
    );
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("accessUrl");
    expect(serialized.toLowerCase()).not.toContain("authorization");
    expect(serialized.toLowerCase()).not.toContain("password");
  });

  it("uses a stable, greppable console tag matching this app's other simplefin_* diagnostics", () => {
    expect(ZERO_RESULT_BACKFILL_DIAGNOSTIC_TAG).toBe(
      "simplefin_backfill_month_zero_result",
    );
  });
});
