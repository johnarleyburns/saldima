// SPDX-License-Identifier: AGPL-3.0-only

import { equalsMoney, money } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  accountRegisterLink,
  formatReportMoney,
  indentClass,
  reportSectionRows,
  resolveDateRange,
  resolveReportView,
  viewToggleLinks,
} from "./book.ts";
import { accountSummary, type ReportAccount, type ReportSplit } from "./reports.ts";

// `resolveDateRange`/`resolveReportView` take the query values and an
// already-known `today` directly rather than a request/Hono context -- the
// same "pure calendar-string math over a known date" shape this module's
// other period helpers (`monthRange`/`quarterRange`/`yearRange`) already
// use, and exactly as testable as a manually-clocked `today` without
// needing a `Clock` fake or a real Hono `Context`: freezing the `today`
// argument *is* freezing the clock for this pure function.
describe("resolveDateRange", () => {
  const today = "2026-12-06";

  it("defaults to year-to-date when from and to are both absent (a fresh visit, no query string)", () => {
    expect(resolveDateRange(undefined, undefined, today)).toEqual({
      from: "2026-01-01",
      to: "2026-12-06",
    });
  });

  it("an explicit from/to always overrides the year-to-date default", () => {
    expect(resolveDateRange("2025-06-01", "2025-06-30", today)).toEqual({
      from: "2025-06-01",
      to: "2025-06-30",
    });
    // Only one of the two given still counts as "explicit": no default is
    // injected into the other side either.
    expect(resolveDateRange("2025-06-01", undefined, today)).toEqual({
      from: "2025-06-01",
      to: "",
    });
  });

  it("an explicit empty from/to (the 'All time' preset link's own from=&to=) stays all-time, not year-to-date", () => {
    expect(resolveDateRange("", "", today)).toEqual({ from: "", to: "" });
  });
});

describe("resolveReportView", () => {
  it("defaults to detailed -- today's existing, only behaviour -- for anything but exactly 'summary'", () => {
    expect(resolveReportView(undefined)).toBe("detailed");
    expect(resolveReportView("")).toBe("detailed");
    expect(resolveReportView("Summary")).toBe("detailed");
    expect(resolveReportView("bogus")).toBe("detailed");
  });

  it("resolves 'summary' only from the exact literal", () => {
    expect(resolveReportView("summary")).toBe("summary");
  });
});

describe("viewToggleLinks", () => {
  it("renders two links, marking the current view active and preserving extra params", () => {
    const html = viewToggleLinks("/app/reports/balance-sheet", "summary", {
      as_of: "2026-12-06",
    });
    expect(html).toContain(
      'href="/app/reports/balance-sheet?as_of=2026-12-06&view=summary"',
    );
    expect(html).toContain(
      'href="/app/reports/balance-sheet?as_of=2026-12-06&view=detailed"',
    );
    // The active view's link carries the "active" class; the other doesn't.
    const summaryLink = /<a class="([^"]*)"[^>]*view=summary"/.exec(html)?.[1] ?? "";
    const detailedLink = /<a class="([^"]*)"[^>]*view=detailed"/.exec(html)?.[1] ?? "";
    expect(summaryLink).toContain("active");
    expect(detailedLink).not.toContain("active");
  });
});

describe("indentClass", () => {
  it("is empty at depth 0 and an indent-N class for each depth, capped at 4", () => {
    expect(indentClass(0)).toBe("");
    expect(indentClass(1)).toBe(' class="indent-1"');
    expect(indentClass(4)).toBe(' class="indent-4"');
    expect(indentClass(9)).toBe(' class="indent-4"');
  });
});

// GAAP financial-statement presentation convention (see the Reports PR
// description for the sources consulted): a negative amount is
// parenthesized, e.g. "(1,234.56)", never shown with a bare minus sign.
// `formatMoney` itself stays sign-agnostic since it's also used outside a
// statement (the register, forms, the API); this wrapper is report-table-only.
describe("formatReportMoney", () => {
  it("parenthesizes a negative amount instead of using a minus sign", () => {
    expect(formatReportMoney(money(-123456n, 100n))).toBe("(1234.56)");
  });

  it("leaves a positive or zero amount unparenthesized", () => {
    expect(formatReportMoney(money(123456n, 100n))).toBe("1234.56");
    expect(formatReportMoney(money(0n))).toBe("0.00");
  });
});

// A real two-level hierarchy -- a placeholder "Assets" parent (depth 0, no
// child breakdown of its own) over two bank children (depth 1) -- the same
// shape a real chart of accounts has (Assets > Bank > Checking/Savings).
const hierarchyAccounts: ReportAccount[] = [
  { guid: "assets", name: "Assets", account_type: "ASSET", parent_guid: null },
  { guid: "checking", name: "Checking", account_type: "BANK", parent_guid: "assets" },
  { guid: "savings", name: "Savings", account_type: "BANK", parent_guid: "assets" },
];
const hierarchySplits: ReportSplit[] = [
  { accountGuid: "checking", value: money(30_000n, 100n), date: "2026-01-01" },
  { accountGuid: "savings", value: money(70_000n, 100n), date: "2026-01-01" },
];

describe("reportSectionRows", () => {
  it("detailed view shows every matching account at its own indented depth", () => {
    const summary = accountSummary(hierarchyAccounts, hierarchySplits);
    const html = reportSectionRows(
      summary.rows,
      new Set(["ASSET", "BANK", "CASH", "RECEIVABLE"]),
      "detailed",
    );
    expect(html).toContain("Assets");
    expect(html).toContain("Checking");
    expect(html).toContain("Savings");
    // The parent is at depth 0 (no indent class); its children are indented.
    // Every name is a real account with a guid and isn't a placeholder, so
    // each cell's name is wrapped in a register drill-down link (see the
    // dedicated "register drill-down link" describe block below for the
    // href itself).
    expect(html).toContain('<td><a href="/app/journal?account=assets">Assets</a></td>');
    expect(html).toContain(
      '<td class="indent-1"><a href="/app/journal?account=checking">Checking</a></td>',
    );
    expect(html).toContain(
      '<td class="indent-1"><a href="/app/journal?account=savings">Savings</a></td>',
    );
    // Every amount is right-aligned in its own "amount" column.
    expect(html.match(/class="amount"/g)?.length).toBe(3);
    // The parent's own total already rolls up both children (100000.00).
    expect(html).toContain("1000.00");
  });

  it("summary view collapses to just the top-level account and its full rolled-up total -- no child breakdown", () => {
    const summary = accountSummary(hierarchyAccounts, hierarchySplits);
    const html = reportSectionRows(
      summary.rows,
      new Set(["ASSET", "BANK", "CASH", "RECEIVABLE"]),
      "summary",
    );
    expect(html).toContain("Assets");
    expect(html).not.toContain("Checking");
    expect(html).not.toContain("Savings");
    // Exactly one row, carrying the full rolled-up total of itself plus every child.
    expect(html.match(/<tr>/g)?.length).toBe(1);
    expect(html).toContain("1000.00");
  });

  it("negate flips the stored credit-normal sign to the natural-positive display sign", () => {
    const liabilityAccounts: ReportAccount[] = [
      { guid: "card", name: "Credit Card", account_type: "CREDIT", parent_guid: null },
    ];
    // A liability increasing (more owed) stores as a credit, i.e. negative.
    const liabilitySplits: ReportSplit[] = [
      { accountGuid: "card", value: money(-50000n, 100n), date: "2026-01-01" },
    ];
    const summary = accountSummary(liabilityAccounts, liabilitySplits);
    const withoutNegate = reportSectionRows(
      summary.rows,
      new Set(["CREDIT"]),
      "detailed",
      false,
    );
    const withNegate = reportSectionRows(
      summary.rows,
      new Set(["CREDIT"]),
      "detailed",
      true,
    );
    // Without the sign flip, a $500 liability shows parenthesized (wrong --
    // it doesn't match the balance sheet's own positive "Total liabilities").
    expect(withoutNegate).toContain("(500.00)");
    // With it, the row matches the natural-positive convention the total uses.
    expect(withNegate).toContain(">500.00<");
    expect(withNegate).not.toContain("(500.00)");
  });

  it("an account type with no row at all renders no rows (caller supplies its own empty-state fallback)", () => {
    const summary = accountSummary(hierarchyAccounts, hierarchySplits);
    expect(reportSectionRows(summary.rows, new Set(["EQUITY"]), "detailed")).toBe("");
  });

  it("drops an account whose rolled-up total is zero (itself and every descendant inactive), so an unused account isn't new noise on a statement", () => {
    // "Investments" has never been posted to; "Interest" has never been
    // posted to either, but "Salary" has -- a real chart's typical shape
    // (an income statement shouldn't suddenly list every unused account
    // just because it now shows hierarchy depth).
    const incomeAccounts: ReportAccount[] = [
      { guid: "income", name: "Income", account_type: "INCOME", parent_guid: null },
      { guid: "salary", name: "Salary", account_type: "INCOME", parent_guid: "income" },
      {
        guid: "interest",
        name: "Interest",
        account_type: "INCOME",
        parent_guid: "income",
      },
    ];
    const incomeSplits: ReportSplit[] = [
      { accountGuid: "salary", value: money(-10000n, 100n), date: "2026-01-01" },
    ];
    const summary = accountSummary(incomeAccounts, incomeSplits);
    const html = reportSectionRows(summary.rows, new Set(["INCOME"]), "detailed", true);
    expect(html).toContain("Salary");
    expect(html).not.toContain("Interest");
    // The placeholder "Income" still shows: its own total rolls up Salary's
    // nonzero activity even though its own balance is zero.
    expect(html).toContain("Income");
  });

  it("threads the report's own period through to each row's register drill-down link", () => {
    const summary = accountSummary(hierarchyAccounts, hierarchySplits);
    const html = reportSectionRows(
      summary.rows,
      new Set(["ASSET", "BANK", "CASH", "RECEIVABLE"]),
      "detailed",
      false,
      { from: "2026-01-01", to: "2026-01-31" },
    );
    expect(html).toContain(
      'href="/app/journal?account=checking&from=2026-01-01&to=2026-01-31"',
    );
    expect(html).toContain(
      'href="/app/journal?account=savings&from=2026-01-01&to=2026-01-31"',
    );
  });

  it("a placeholder account's row is never a register link -- it can never receive a posting, so its register is always empty", () => {
    const placeholderAccounts: ReportAccount[] = [
      {
        guid: "assets",
        name: "Assets",
        account_type: "ASSET",
        parent_guid: null,
        placeholder: true,
      },
      {
        guid: "checking",
        name: "Checking",
        account_type: "BANK",
        parent_guid: "assets",
      },
    ];
    const summary = accountSummary(placeholderAccounts, hierarchySplits);
    const html = reportSectionRows(
      summary.rows,
      new Set(["ASSET", "BANK", "CASH", "RECEIVABLE"]),
      "detailed",
    );
    // The placeholder parent's name renders plain, with no link at all.
    expect(html).toContain("<td>Assets</td>");
    expect(html).not.toContain("journal?account=assets");
    // Its non-placeholder child still links normally.
    expect(html).toContain('<a href="/app/journal?account=checking">Checking</a>');
  });
});

describe("accountRegisterLink", () => {
  it("links a real account's name to its register, scoped to the account and the given period", () => {
    expect(
      accountRegisterLink("Checking", "abc123", false, {
        from: "2026-01-01",
        to: "2026-01-31",
      }),
    ).toBe(
      '<a href="/app/journal?account=abc123&from=2026-01-01&to=2026-01-31">Checking</a>',
    );
  });

  it("omits an empty from/to bound from the href instead of sending it as a blank param", () => {
    expect(accountRegisterLink("Checking", "abc123", false, { to: "2026-01-31" })).toBe(
      '<a href="/app/journal?account=abc123&to=2026-01-31">Checking</a>',
    );
    expect(accountRegisterLink("Checking", "abc123", false)).toBe(
      '<a href="/app/journal?account=abc123">Checking</a>',
    );
  });

  it("renders plain, escaped text with no link for a placeholder account", () => {
    expect(accountRegisterLink("Assets", "abc123", true)).toBe("Assets");
  });

  it("renders plain text with no link when there's no guid at all (e.g. a 'Split transaction' cash-flow row)", () => {
    expect(accountRegisterLink("Split transaction", undefined, undefined)).toBe(
      "Split transaction",
    );
  });

  it("escapes the name whether or not it links", () => {
    expect(accountRegisterLink("<script>", undefined, undefined)).toBe(
      "&lt;script&gt;",
    );
    expect(accountRegisterLink("<script>", "abc123", false)).toBe(
      '<a href="/app/journal?account=abc123">&lt;script&gt;</a>',
    );
  });
});

// Sanity check the fixture's own total math so the "1000.00" assertions
// above are legible: 30000 + 70000 (in 1/100ths) = 100000, i.e. 1000.00.
describe("fixture sanity", () => {
  it("rolls Checking and Savings up into Assets' total", () => {
    const summary = accountSummary(hierarchyAccounts, hierarchySplits);
    const assets = summary.rows.find((row) => row.guid === "assets");
    expect(equalsMoney(assets?.total ?? money(-1n), money(100_000n, 100n))).toBe(true);
  });
});
