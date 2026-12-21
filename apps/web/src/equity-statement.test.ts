// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, guidFrom, money, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { toolEquityStatement } from "./mcp-tools.ts";
import { equityStatement } from "./report-extras.ts";
import type { ReportAccount, ReportSplit } from "./reports.ts";

const BANK = guidFrom("b".repeat(32));
const CAPITAL = guidFrom("c".repeat(32));
const accounts: ReportAccount[] = [
  { guid: BANK, name: "Checking", account_type: "BANK" },
  { guid: CAPITAL, name: "Owner Capital", account_type: "EQUITY" },
];

describe("toolEquityStatement", () => {
  it("formats rows, retained earnings and totals for MCP", () => {
    const document = GncXmlDocument.parse(
      writeGnuCashXml({
        bookGuid: "a".repeat(32),
        currencyCode: "USD",
        fraction: 100,
        accounts: [],
        transactions: [],
      }),
    );
    document.createAccount(
      {
        name: "Owner Capital",
        type: "EQUITY",
        parentGuid: null,
        commodity: { space: "CURRENCY", id: "USD" },
      },
      CAPITAL,
    );
    const report = equityStatement(accounts, {
      from: "2026-01-01",
      to: "2026-01-31",
      beginningBalances: new Map([[CAPITAL, money(0n)]]),
      endingBalances: new Map([
        [CAPITAL, money(-100n)],
        [BANK, money(100n)],
      ]),
      periodSplits: [
        { accountGuid: BANK, value: money(100n), date: "2026-01-02" },
        { accountGuid: CAPITAL, value: money(-100n), date: "2026-01-02" },
      ] as ReportSplit[],
    });
    const result = toolEquityStatement(document, report);
    expect(result).toMatchObject({
      from: "2026-01-01",
      to: "2026-01-31",
      balanced: true,
      totals: {
        beginning: "0.00",
        contributions: "100.00",
        withdrawals: "0.00",
        net_income: "0.00",
        other: "0.00",
        ending: "100.00",
      },
    });
    expect(result.rows[0]).toMatchObject({
      account_id: CAPITAL,
      account_path: "Owner Capital",
      beginning: "0.00",
      contributions: "100.00",
      ending: "100.00",
    });
    expect(result.retained_earnings).toMatchObject({
      account_path: "Retained earnings",
      beginning: "0.00",
      ending: "0.00",
    });
  });
});
