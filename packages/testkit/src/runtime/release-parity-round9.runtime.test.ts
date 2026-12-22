// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  type BookStubLike,
  mintAccessTokenForExistingOwner,
  request,
  setUpVerifiedOwner,
} from "./mcp-oauth-helpers.ts";

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): BookStubLike;
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

interface ToolCallResult {
  readonly result: {
    readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
    readonly isError?: boolean;
  };
}

async function callToolRaw(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string }> {
  const response = await request(stub, "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as ToolCallResult;
  return {
    isError: Boolean(body.result.isError),
    text: body.result.content[0]?.text ?? "",
  };
}

async function callTool(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
  // biome-ignore lint/suspicious/noExplicitAny: each tool returns a different shape.
): Promise<any> {
  const raw = await callToolRaw(stub, accessToken, name, args);
  expect(raw.isError, raw.text).toBe(false);
  return JSON.parse(raw.text);
}

function form(
  stub: BookStubLike,
  path: string,
  cookie: string,
  values: Record<string, string>,
): Promise<Response> {
  return request(stub, path, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values),
  });
}

describe("release parity round 9 (workerd)", () => {
  it("enforces placeholder postings, read-only day threshold and split-action Num across web and MCP", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-parity-round9"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round9@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const bank = await callTool(stub, accessToken, "create_account", {
      name: "Round 9 Checking",
      type: "BANK",
    });
    const sales = await callTool(stub, accessToken, "create_account", {
      name: "Round 9 Sales",
      type: "INCOME",
    });
    const grouped = await callTool(stub, accessToken, "create_account", {
      name: "Round 9 Group",
      type: "ASSET",
      placeholder: true,
    });

    const badSplits = [
      { account_id: bank.account_id, amount: "-10.00" },
      { account_id: grouped.account_id, amount: "10.00" },
    ];
    for (const dry_run of [true, false]) {
      const result = await callToolRaw(stub, accessToken, "create_transaction", {
        date: "2026-04-01",
        description: "Bad placeholder posting",
        splits: badSplits,
        dry_run,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/placeholder/i);
    }
    const badWeb = await form(stub, "/app/journal", cookie, {
      date: "2026-04-01",
      description: "Bad web placeholder posting",
      currency: "USD",
      "split-account-0": bank.account_id,
      "split-amount-0": "-10.00",
      "split-account-1": grouped.account_id,
      "split-amount-1": "10.00",
    });
    expect(badWeb.status).toBe(200);
    expect(await badWeb.text()).toMatch(/placeholder/i);

    const old = await callTool(stub, accessToken, "create_transaction", {
      date: "2020-01-02",
      description: "Old locked entry",
      num: "CHK-OLD",
      splits: [
        { account_id: bank.account_id, amount: "-10.00", action: "OLD-REG" },
        { account_id: sales.account_id, amount: "10.00" },
      ],
    });
    await callTool(stub, accessToken, "update_book_options", {
      auto_read_only_days: 30,
      use_split_action_for_number: true,
      fancy_date_format: "uk",
      fancy_date_years: true,
    });
    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Round 9 Client",
    });
    const invoice = await callTool(stub, accessToken, "create_invoice", {
      customer_id: customer.customer_id,
      invoice_number: "R9-INV-1",
      date_opened: "2026-04-01",
    });
    const invoicePrint = await request(
      stub,
      `/app/invoices/${invoice.invoice_id}/print`,
      { headers: { cookie } },
    );
    expect(invoicePrint.status).toBe(200);
    expect(await invoicePrint.text()).toContain("01/04/2026");

    for (const [name, args] of [
      [
        "update_transaction",
        { transaction_id: old.transaction_id, description: "Changed" },
      ],
      ["delete_transaction", { transaction_id: old.transaction_id }],
      [
        "void_transaction",
        { transaction_id: old.transaction_id, reason: "Should fail" },
      ],
      ["unvoid_transaction", { transaction_id: old.transaction_id }],
      ["reverse_transaction", { transaction_id: old.transaction_id }],
      ["duplicate_transaction", { transaction_id: old.transaction_id }],
    ] as const) {
      const result = await callToolRaw(stub, accessToken, name, args);
      expect(result.isError, name).toBe(true);
      expect(result.text, name).toMatch(/read-only/i);
    }
    const oldAfter = await callTool(stub, accessToken, "get_transaction", {
      transaction_id: old.transaction_id,
    });
    expect(oldAfter.transaction).toMatchObject({
      description: "Old locked entry",
      num: "OLD-REG",
      transaction_num: "CHK-OLD",
      voided: false,
    });

    const editPage = await request(stub, `/app/journal/${old.transaction_id}/edit`, {
      headers: { cookie },
    });
    expect(editPage.status).toBe(400);
    expect(await editPage.text()).toMatch(/read-only/i);
    const webUpdate = await form(stub, `/app/journal/${old.transaction_id}`, cookie, {
      date: "2020-01-02",
      description: "Changed by web",
      currency: "USD",
    });
    expect(webUpdate.status).toBe(400);
    const webDelete = await form(
      stub,
      `/app/journal/${old.transaction_id}/delete`,
      cookie,
      {},
    );
    expect(webDelete.status).toBe(400);
    const webVoid = await form(
      stub,
      `/app/journal/${old.transaction_id}/void`,
      cookie,
      { reason: "Nope" },
    );
    expect(webVoid.status).toBe(400);
    const webReverse = await form(
      stub,
      `/app/journal/${old.transaction_id}/reverse`,
      cookie,
      {},
    );
    expect(webReverse.status).toBe(400);

    const journal = await request(stub, `/app/journal?account=${bank.account_id}`, {
      headers: { cookie },
    });
    expect(journal.status).toBe(200);
    const journalText = await journal.text();
    expect(journalText).toContain("Read-only");
    expect(journalText).toContain("OLD-REG");
    expect(journalText).toContain("T-Num CHK-OLD");

    const recent = await callTool(stub, accessToken, "create_transaction", {
      date: "2999-01-02",
      description: "Future editable entry",
      num: "CHK-NEW",
      splits: [
        { account_id: bank.account_id, amount: "25.00", action: "BANK-NEW" },
        { account_id: sales.account_id, amount: "-25.00", action: "SALES-NEW" },
      ],
    });
    const updatedRecent = await callTool(stub, accessToken, "update_transaction", {
      transaction_id: recent.transaction_id,
      description: "Future edited",
    });
    expect(updatedRecent).toMatchObject({ transaction_id: recent.transaction_id });
    const moveToPlaceholder = await callToolRaw(
      stub,
      accessToken,
      "update_transaction",
      {
        transaction_id: recent.transaction_id,
        splits: [
          { account_id: grouped.account_id, amount: "25.00" },
          { account_id: sales.account_id, amount: "-25.00" },
        ],
      },
    );
    expect(moveToPlaceholder.isError).toBe(true);
    expect(moveToPlaceholder.text).toMatch(/placeholder/i);

    const register = await callTool(stub, accessToken, "register_report", {
      account_id: bank.account_id,
      from: "2999-01-01",
      to: "2999-12-31",
    });
    expect(register.rows[0]).toMatchObject({
      transaction_id: recent.transaction_id,
      num: "BANK-NEW",
      description: "Future edited",
    });
    const ledger = await callTool(stub, accessToken, "general_ledger", {
      from: "2999-01-01",
      to: "2999-12-31",
    });
    expect(JSON.stringify(ledger)).toContain("BANK-NEW");
    expect(JSON.stringify(ledger)).toContain("SALES-NEW");

    const qifExport = await request(
      stub,
      `/app/accounts/${bank.account_id}/export/qif`,
      { headers: { cookie } },
    );
    expect(qifExport.status).toBe(200);
    expect(await qifExport.text()).toContain("NBANK-NEW");

    const ledgerPage = await request(
      stub,
      "/app/reports/general-ledger?from=2999-01-01&to=2999-12-31",
      { headers: { cookie } },
    );
    expect(ledgerPage.status).toBe(200);
    const ledgerText = await ledgerPage.text();
    expect(ledgerText).toContain("BANK-NEW");
    expect(ledgerText).toContain("SALES-NEW");
  }, 20_000);
});

describe("release parity round 9 owner defaults and report guards (workerd)", () => {
  it("applies owner defaults, validates posting accounts, filters doc links, converts as-of balances and guards tax tables", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-parity-round9-b"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round9b@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);

    const bank = await callTool(stub, accessToken, "create_account", {
      name: "Round 9B Bank",
      type: "BANK",
    });
    const sales = await callTool(stub, accessToken, "create_account", {
      name: "Round 9B Sales",
      type: "INCOME",
    });
    const taxAccount = await callTool(stub, accessToken, "create_account", {
      name: "Round 9B Tax",
      type: "LIABILITY",
    });
    const arEur = await callTool(stub, accessToken, "create_account", {
      name: "Round 9B A/R EUR",
      type: "RECEIVABLE",
      currency: "EUR",
    });
    const term = await callTool(stub, accessToken, "create_billing_term", {
      name: "Round 9B Net 15",
      due_days: 15,
    });
    const table = await callTool(stub, accessToken, "create_tax_table", {
      name: "Round 9B VAT",
      entries: [{ account_id: taxAccount.account_id, type: "PERCENT", amount: "10" }],
    });
    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Round 9B Client",
      currency: "EUR",
      terms_id: term.billing_term_id,
      tax_table_id: table.tax_table_id,
      tax_included: "YES",
      discount: "10",
    });
    const job = await callTool(stub, accessToken, "create_job", {
      job_number: "R9B-JOB",
      name: "Round 9B Job",
      reference: "PO-R9B",
      owner_id: customer.customer_id,
      owner_type: "gncCustomer",
    });
    const invoice = await callTool(stub, accessToken, "create_invoice", {
      customer_id: job.job_id,
      owner_type: "gncJob",
      date_opened: "2026-04-01",
    });
    expect(invoice).toMatchObject({
      currency: "EUR",
      terms_id: term.billing_term_id,
      billing_id: "PO-R9B",
    });
    const line = await callTool(stub, accessToken, "add_invoice_line", {
      invoice_id: invoice.invoice_id,
      date: "2026-04-01",
      description: "Defaulted line",
      quantity: "1",
      unit_price: "110.00",
      income_account_id: sales.account_id,
    });
    expect(line).toMatchObject({
      tax_table_id: table.tax_table_id,
      taxable: true,
      tax_included: true,
      discount: "10",
    });
    const wrongType = await callToolRaw(stub, accessToken, "post_invoice", {
      invoice_id: invoice.invoice_id,
      receivable_account_id: bank.account_id,
      posted_date: "2026-04-02",
    });
    expect(wrongType.isError).toBe(true);
    expect(wrongType.text).toMatch(/RECEIVABLE/);
    const posted = await callTool(stub, accessToken, "post_invoice", {
      invoice_id: invoice.invoice_id,
      receivable_account_id: arEur.account_id,
      posted_date: "2026-04-02",
    });
    expect(posted.total).toBe("99.00");

    const deleteTable = await callToolRaw(stub, accessToken, "delete_tax_table", {
      tax_table_id: table.tax_table_id,
    });
    expect(deleteTable.isError).toBe(true);
    expect(deleteTable.text).toMatch(/cannot be deleted/);

    const linked = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-04-03",
      description: "Linked entry",
      doc_link: "https://example.test/doc.pdf",
      splits: [
        { account_id: bank.account_id, amount: "10.00" },
        { account_id: sales.account_id, amount: "-10.00" },
      ],
    });
    await callTool(stub, accessToken, "create_transaction", {
      date: "2026-04-04",
      description: "Unlinked entry",
      splits: [
        { account_id: bank.account_id, amount: "5.00" },
        { account_id: sales.account_id, amount: "-5.00" },
      ],
    });
    const withLink = await callTool(stub, accessToken, "search_transactions", {
      has_doc_link: true,
    });
    expect(withLink.transactions.map((tx: { guid: string }) => tx.guid)).toEqual([
      linked.transaction_id,
    ]);
    const withoutLink = await callTool(stub, accessToken, "search_transactions", {
      has_doc_link: false,
    });
    expect(
      withoutLink.transactions.some(
        (tx: { guid: string }) => tx.guid === linked.transaction_id,
      ),
    ).toBe(false);

    const eurAsset = await callTool(stub, accessToken, "create_account", {
      name: "Round 9B EUR Asset",
      type: "BANK",
      currency: "EUR",
    });
    const eurIncome = await callTool(stub, accessToken, "create_account", {
      name: "Round 9B EUR Income",
      type: "INCOME",
      currency: "EUR",
    });
    for (const date of ["2026-01-15", "2026-03-15"]) {
      await callTool(stub, accessToken, "create_transaction", {
        date,
        description: `EUR entry ${date}`,
        currency: "EUR",
        splits: [
          { account_id: eurAsset.account_id, amount: "100.00" },
          { account_id: eurIncome.account_id, amount: "-100.00" },
        ],
      });
    }
    await callTool(stub, accessToken, "create_price", {
      commodity_space: "CURRENCY",
      commodity_id: "EUR",
      currency_space: "CURRENCY",
      currency_id: "USD",
      time: "2026-02-28",
      type: "last",
      value: "1.10",
    });
    await callTool(stub, accessToken, "create_price", {
      commodity_space: "CURRENCY",
      commodity_id: "EUR",
      currency_space: "CURRENCY",
      currency_id: "USD",
      time: "2026-03-31",
      type: "last",
      value: "1.20",
    });
    const trial = await callTool(stub, accessToken, "trial_balance", {
      as_of: "2026-02-28",
      currency: "USD",
    });
    const eurRow = trial.rows.find(
      (row: { account_id: string }) => row.account_id === eurAsset.account_id,
    );
    expect(eurRow).toMatchObject({ debit: "110.00", credit: "0.00" });
  }, 20_000);
});
