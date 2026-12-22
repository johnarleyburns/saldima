// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlDocument, money, newGuid, writeGnuCashXml } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { MCP_TOOL_DEFINITIONS, toolSearchTransactions } from "./mcp-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };

function fixture() {
  const document = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "b".repeat(32),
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
  const post = (description: string, amount: bigint) =>
    document.postTransaction(
      {
        currency: USD,
        datePosted: "2026-02-01 10:00:00 +0000",
        dateEntered: "2026-02-01 10:00:00 +0000",
        description,
        splits: [
          { accountGuid: bank.guid, value: money(amount, 100n) },
          { accountGuid: sales.guid, value: money(-amount, 100n) },
        ],
      },
      { transaction: newGuid(), splits: [newGuid(), newGuid()] },
    );
  return { document, post };
}

describe("desktop GnuCash Transaction Linked Documents view", () => {
  it("exposes a has_doc_link filter on search_transactions", () => {
    const search = MCP_TOOL_DEFINITIONS.find(
      (tool) => tool.name === "search_transactions",
    );
    const properties = search?.inputSchema.properties as
      | Record<string, { type?: string }>
      | undefined;
    expect(properties?.has_doc_link?.type).toBe("boolean");
  });

  it("filters transactions with and without a linked file or URL", () => {
    const { document, post } = fixture();
    const linked = post("Linked receipt", 4200n);
    post("Plain entry", 1000n);
    document.setTransactionDocLink(linked.guid, "https://example.com/receipt.pdf");
    expect(
      toolSearchTransactions(document, {
        has_doc_link: true,
        limit: 50,
      }).transactions.map((tx) => tx.description),
    ).toEqual(["Linked receipt"]);
    expect(
      toolSearchTransactions(document, {
        has_doc_link: false,
        limit: 50,
      }).transactions.map((tx) => tx.description),
    ).toEqual(["Plain entry"]);
  });
});
