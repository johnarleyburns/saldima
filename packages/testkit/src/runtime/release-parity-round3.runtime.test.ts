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

async function callTool(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
  // biome-ignore lint/suspicious/noExplicitAny: each tool's result shape differs; callers narrow it.
): Promise<any> {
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
  expect(body.result.isError, JSON.stringify(body)).toBeUndefined();
  return JSON.parse(body.result.content[0]?.text ?? "null");
}

async function callToolIsError(
  stub: BookStubLike,
  accessToken: string,
  name: string,
  args: Record<string, unknown>,
): Promise<boolean> {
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
  return body.result.isError === true;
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

function accountGuid(html: string, name: string): string {
  const match = new RegExp(
    `data-account-guid="([0-9a-f]{32})" data-account-name="${name}"`,
  ).exec(html);
  if (!match?.[1]) throw new Error(`missing account ${name}`);
  return match[1];
}

describe("release parity round 3 (workerd)", () => {
  it("serves all advertised chart kinds, owner kinds, saved report types, account properties and lot workflows through MCP and web", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-parity-round3"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round3@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checking = accountGuid(accountsHtml, "Checking");
    const salary = accountGuid(accountsHtml, "Salary");

    // Every advertised chart kind works through MCP dispatch.
    for (const kind of [
      "income",
      "expense",
      "assets",
      "liabilities",
      "net-worth",
      "income-expense",
      "cash-flow",
      "income-by-weekday",
      "expense-by-weekday",
    ]) {
      expect(
        await callTool(stub, accessToken, "chart_report", {
          kind,
          from: "2026-01-01",
          to: "2026-12-31",
        }),
      ).toMatchObject({ kind });
    }

    // Customer/vendor/employee/job owner reports all dispatch.
    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Round 3 Client",
    });
    const employee = await callTool(stub, accessToken, "create_employee", {
      username: "round3employee",
      employee_number: "E-3",
    });
    const job = await callTool(stub, accessToken, "create_job", {
      job_number: "J-3",
      name: "Round 3 Job",
      owner_id: customer.customer_id,
      owner_type: "gncCustomer",
    });
    for (const [kind, ownerId] of [
      ["customer", customer.customer_id],
      ["employee", employee.employee_id],
      ["job", job.job_id],
    ] as const) {
      expect(
        await callTool(stub, accessToken, "owner_report", {
          kind,
          owner_id: ownerId,
          as_of: "2026-12-31",
        }),
      ).toMatchObject({ kind });
    }

    // Every saved-report type accepted by the web page works over MCP, and
    // the 2000-character parameter guard matches the web.
    for (const reportType of [
      "advanced-portfolio",
      "investment-lots",
      "ifrs-cost-basis",
      "price-scatter",
      "balance-forecast",
      "transaction-breakdown",
    ]) {
      expect(
        await callTool(stub, accessToken, "save_report", {
          name: `Saved ${reportType}`,
          report_type: reportType,
          dry_run: true,
        }),
      ).toMatchObject({ report_type: reportType, dry_run: true });
    }
    expect(
      await callToolIsError(stub, accessToken, "save_report", {
        name: "Huge params",
        report_type: "trial-balance",
        params: `as_of=2026-01-01&pad=${"x".repeat(2010)}`,
        dry_run: true,
      }),
    ).toBe(true);
    const saved = await callTool(stub, accessToken, "save_report", {
      name: "Advanced portfolio saved",
      report_type: "advanced-portfolio",
      params: "as_of=2026-12-31&currency=USD",
    });
    expect(saved.report_type).toBe("advanced-portfolio");
    expect(await callTool(stub, accessToken, "list_saved_reports", {})).toMatchObject({
      saved_reports: expect.arrayContaining([
        expect.objectContaining({
          name: "Advanced portfolio saved",
          report_type: "advanced-portfolio",
        }),
      ]),
    });

    // GnuCash 5 account balance limits and auto-interest round-trip through
    // the web edit form, show a balance-limit warning and surface over MCP.
    const updatedChecking = await form(stub, `/app/accounts/${checking}`, cookie, {
      name: "Checking",
      type: "BANK",
      parent: "",
      code: "",
      description: "",
      notes: "",
      color: "",
      account_extras_form: "1",
      higher_balance_limit: "-1",
      lower_balance_limit: "",
      auto_interest_transfer: "on",
      tax_info: "1",
      tax_line: "",
      tax_us_payer_name_source: "",
      tax_us_copy_number: "",
    });
    expect(updatedChecking.status).toBe(302);
    expect(await callTool(stub, accessToken, "list_accounts", {})).toMatchObject({
      accounts: expect.arrayContaining([
        expect.objectContaining({
          guid: checking,
          higherBalanceLimit: "-1",
          lowerBalanceLimit: null,
          autoInterestTransfer: true,
        }),
      ]),
    });
    const accountsWithWarning = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    expect(accountsWithWarning).toContain('data-balance-limit-warning="above"');
    const clearedChecking = await form(stub, `/app/accounts/${checking}`, cookie, {
      name: "Checking",
      type: "BANK",
      parent: "",
      code: "",
      description: "",
      notes: "",
      color: "",
      account_extras_form: "1",
      higher_balance_limit: "",
      lower_balance_limit: "",
      tax_info: "1",
      tax_line: "",
      tax_us_payer_name_source: "",
      tax_us_copy_number: "",
    });
    expect(clearedChecking.status).toBe(302);

    // Lots editor: create on web, assign/unassign via MCP, delete on web.
    const createLot = await form(stub, "/app/lots", cookie, {
      account: checking,
      title: "Round 3 lot",
      notes: "web-created",
    });
    expect(createLot.status).toBe(302);
    const lotPath = createLot.headers.get("location") ?? "";
    const lotId = /\/app\/lots\/([0-9a-f]{32})\/edit/.exec(lotPath)?.[1];
    expect(lotId).toBeTruthy();
    const lotPage = await request(stub, `/app/lots/${lotId}/edit`, {
      headers: { cookie },
    });
    expect(lotPage.status).toBe(200);
    expect(await lotPage.text()).toContain("Splits free on this account");

    const tx = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-04-01",
      description: "Lot funding",
      currency: "USD",
      splits: [
        { account_id: checking, amount: "100.00" },
        { account_id: salary, amount: "-100.00" },
      ],
    });
    const fetchedTx = await callTool(stub, accessToken, "get_transaction", {
      transaction_id: tx.transaction_id,
    });
    const splitId = (
      fetchedTx.transaction.splits as Array<{ splitId: string; accountGuid: string }>
    ).find((split) => split.accountGuid === checking)?.splitId;
    expect(splitId).toBeTruthy();
    const assigned = await callTool(stub, accessToken, "assign_split_lot", {
      transaction_id: tx.transaction_id,
      split_id: splitId,
      lot_id: lotId,
    });
    expect(assigned).toMatchObject({ lot_id: lotId });
    expect(await callTool(stub, accessToken, "list_lots", {})).toMatchObject({
      lots: expect.arrayContaining([
        expect.objectContaining({ lot_id: lotId, title: "Round 3 lot" }),
      ]),
    });
    const deleteWithSplit = await form(stub, `/app/lots/${lotId}/delete`, cookie, {});
    expect(deleteWithSplit.status).toBe(200);
    expect(await deleteWithSplit.text()).toContain("still has splits assigned");
    const unlinked = await callTool(stub, accessToken, "assign_split_lot", {
      transaction_id: tx.transaction_id,
      split_id: splitId,
      lot_id: null,
    });
    expect(unlinked.lot_id).toBeNull();
    const deleted = await form(stub, `/app/lots/${lotId}/delete`, cookie, {});
    expect(deleted.status).toBe(302);
    expect(await callTool(stub, accessToken, "list_lots", {})).toMatchObject({
      lots: [],
    });
  });

  it("reconciles a second statement, preserves frozen splits and keeps split metadata visible", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-round3-reconcile"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round3-reconcile@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checking = accountGuid(accountsHtml, "Checking");
    const salary = accountGuid(accountsHtml, "Salary");

    const createTx = async (date: string, description: string, amount: string) => {
      const created = await callTool(stub, accessToken, "create_transaction", {
        date,
        description,
        currency: "USD",
        num: `N-${description}`,
        notes: `Notes for ${description}`,
        splits: [
          { account_id: checking, amount, memo: "split memo", action: "Deposit" },
          { account_id: salary, amount: `-${amount}` },
        ],
      });
      const fetched = await callTool(stub, accessToken, "get_transaction", {
        transaction_id: created.transaction_id,
      });
      const split = (
        fetched.transaction.splits as Array<{
          splitId: string;
          accountGuid: string;
          reconcileState: string;
        }>
      ).find((entry) => entry.accountGuid === checking);
      if (!split) throw new Error("missing checking split");
      return {
        transactionId: created.transaction_id as string,
        splitId: split.splitId,
      };
    };
    const splitState = async (transactionId: string) => {
      const fetched = await callTool(stub, accessToken, "get_transaction", {
        transaction_id: transactionId,
      });
      return (
        fetched.transaction.splits as Array<{
          accountGuid: string;
          reconcileState: string;
        }>
      ).find((entry) => entry.accountGuid === checking)?.reconcileState;
    };

    const first = await createTx("2026-01-10", "January deposit", "100.00");
    const firstReconcile = await form(
      stub,
      `/app/accounts/${checking}/reconcile`,
      cookie,
      {
        statement_date: "2026-01-31",
        statement_balance: "100.00",
        action: "finish",
        [`cleared_${first.splitId}`]: "on",
      },
    );
    expect(firstReconcile.status).toBe(302);
    expect(await splitState(first.transactionId)).toBe("y");

    const second = await createTx("2026-02-10", "February deposit", "50.00");
    const secondReconcile = await form(
      stub,
      `/app/accounts/${checking}/reconcile`,
      cookie,
      {
        statement_date: "2026-02-28",
        statement_balance: "150.00",
        action: "finish",
        [`cleared_${second.splitId}`]: "on",
      },
    );
    expect(secondReconcile.status).toBe(302);
    expect(await splitState(second.transactionId)).toBe("y");

    const frozen = await createTx("2026-03-05", "Frozen deposit", "25.00");
    await callTool(stub, accessToken, "reconcile_split", {
      transaction_id: frozen.transactionId,
      account_id: checking,
      state: "f",
      reconcile_date: "2026-03-10",
    });
    const march = await createTx("2026-03-06", "March deposit", "25.00");
    const reconcilePage = await (
      await request(stub, `/app/accounts/${checking}/reconcile`, {
        headers: { cookie },
      })
    ).text();
    expect(reconcilePage).toContain(`cleared_${march.splitId}`);
    expect(reconcilePage).not.toContain(`cleared_${frozen.splitId}`);
    const thirdReconcile = await form(
      stub,
      `/app/accounts/${checking}/reconcile`,
      cookie,
      {
        statement_date: "2026-03-31",
        statement_balance: "200.00",
        action: "finish",
        [`cleared_${march.splitId}`]: "on",
      },
    );
    expect(thirdReconcile.status).toBe(302);
    expect(await splitState(frozen.transactionId)).toBe("f");
    expect(await splitState(march.transactionId)).toBe("y");

    // Transaction detail shows the claimed metadata.
    const detail = await (
      await request(stub, `/app/journal/${march.transactionId}`, {
        headers: { cookie },
      })
    ).text();
    expect(detail).toContain("N-March deposit");
    expect(detail).toContain("Currency USD");
    expect(detail).toContain("Notes for March deposit");
    expect(detail).toContain("memo: split memo");
    expect(detail).toContain("action: Deposit");
    expect(detail).toContain("quantity:");
    expect(detail).toContain("reconcile: reconciled");
  });

  it("tags/reconciles web statement imports, keeps exact prices, document currency, guards, employee fields and receipts filtering", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-release-round3-extra"));
    const cookie = await setUpVerifiedOwner(
      stub,
      "release-round3-extra@example.test",
      Date.now(),
    );
    const accessToken = await mintAccessTokenForExistingOwner(stub, cookie);
    const accountsHtml = await (
      await request(stub, "/app/accounts", { headers: { cookie } })
    ).text();
    const checking = accountGuid(accountsHtml, "Checking");
    const salary = accountGuid(accountsHtml, "Salary");

    // Web-imported statement transactions are tagged to the recorded
    // statement covering their date and reconcile when completed.
    const statement = await callTool(stub, accessToken, "create_statement", {
      account_id: checking,
      period_start: "2026-05-01",
      period_end: "2026-05-31",
      beginning_balance: "0.00",
      ending_balance: "-75.00",
    });
    const uploadData = new FormData();
    uploadData.set("target", checking);
    uploadData.set(
      "file",
      new File(
        [
          "Date,Description,Amount,Category\n2026-05-10,Web statement expense,-75.00,Salary\n",
        ],
        "bank.csv",
        { type: "text/csv" },
      ),
    );
    const uploaded = await request(stub, "/app/import/transactions", {
      method: "POST",
      headers: { cookie },
      body: uploadData,
    });
    expect(uploaded.status).toBe(302);
    const importId = /\/app\/import\/transactions\/([0-9a-f]{32})$/.exec(
      uploaded.headers.get("location") ?? "",
    )?.[1];
    expect(importId).toBeTruthy();
    const committed = await form(stub, `/app/import/transactions/${importId}`, cookie, {
      default_account: salary,
      category_0: salary,
    });
    expect(committed.status).toBe(302);
    const found = await callTool(stub, accessToken, "search_transactions", {
      query: "Web statement expense",
    });
    const imported = await callTool(stub, accessToken, "get_transaction", {
      transaction_id: found.transactions[0].guid,
    });
    expect(
      (
        imported.transaction.splits as Array<{
          accountGuid: string;
          reconcileState: string;
        }>
      ).find((split) => split.accountGuid === checking)?.reconcileState,
    ).toBe("n");
    const completed = await form(
      stub,
      `/app/statements/${statement.statement_id}/complete`,
      cookie,
      {},
    );
    expect(completed.status).toBe(302);
    const afterComplete = await callTool(stub, accessToken, "get_transaction", {
      transaction_id: imported.transaction.guid,
    });
    const afterSplits = afterComplete.transaction.splits as Array<{
      accountGuid: string;
      reconcileState: string;
      reconcileDate: string | null;
    }>;
    const completedChecking = afterSplits.find(
      (split) => split.accountGuid === checking,
    );
    expect(completedChecking?.reconcileState).toBe("y");
    expect(completedChecking?.reconcileDate).toContain(" +0000");
    // The counter-split on the other account is not part of this statement.
    expect(
      afterSplits.find((split) => split.accountGuid === salary)?.reconcileState,
    ).toBe("n");

    // Statement edit locks the account (no misleading select) and can clear
    // reconciled_at, matching MCP update_statement.
    const statementEdit = await request(
      stub,
      `/app/statements/${statement.statement_id}/edit`,
      { headers: { cookie } },
    );
    expect(statementEdit.status).toBe(200);
    const statementEditHtml = await statementEdit.text();
    expect(statementEditHtml).not.toContain('<select id="account"');
    expect(statementEditHtml).toContain(`name="account" value="${checking}"`);
    expect(statementEditHtml).toContain('name="reconciled_at"');
    const changeAccount = await form(
      stub,
      `/app/statements/${statement.statement_id}`,
      cookie,
      {
        account: salary,
        period_start: "2026-05-01",
        period_end: "2026-05-31",
        beginning_balance: "0.00",
        ending_balance: "-75.00",
        source: "web",
        reconciled_at: "",
      },
    );
    expect(changeAccount.status).toBe(200);
    expect(await changeAccount.text()).toContain("cannot be changed");
    const stillChecking = await callTool(stub, accessToken, "get_statement", {
      statement_id: statement.statement_id,
    });
    expect(stillChecking.account_id).toBe(checking);
    expect(stillChecking.reconciled_at).not.toBeNull();
    const clearedStatement = await form(
      stub,
      `/app/statements/${statement.statement_id}`,
      cookie,
      {
        account: checking,
        period_start: "2026-05-01",
        period_end: "2026-05-31",
        beginning_balance: "0.00",
        ending_balance: "-75.00",
        source: "web",
        reconciled_at: "",
      },
    );
    expect(clearedStatement.status).toBe(302);
    const cleared = await callTool(stub, accessToken, "get_statement", {
      statement_id: statement.statement_id,
    });
    expect(cleared.reconciled_at).toBeNull();

    // MCP price tools keep full rational precision through dispatch.
    const price = await callTool(stub, accessToken, "create_price", {
      commodity_space: "CURRENCY",
      commodity_id: "EUR",
      currency_space: "CURRENCY",
      currency_id: "USD",
      time: "2026-01-01",
      value: "1.23456789",
    });
    expect(price.price_id).toBeTruthy();
    expect(
      (await callTool(stub, accessToken, "list_prices", {})).prices.find(
        (entry: { price_id: string }) => entry.price_id === price.price_id,
      )?.value,
    ).toBe("1.23456789");
    await callTool(stub, accessToken, "update_price", {
      price_id: price.price_id,
      value: "0.00012345",
    });
    expect(
      (await callTool(stub, accessToken, "list_prices", {})).prices.find(
        (entry: { price_id: string }) => entry.price_id === price.price_id,
      )?.value,
    ).toBe("0.00012345");

    // Report-currency controls are reachable and preserved in print links on
    // the web Transaction Report, Multicolumn and Portfolio reports.
    const transactionEur = await request(
      stub,
      "/app/reports/transaction?from=2026-01-01&to=2026-12-31&currency=EUR",
      { headers: { cookie } },
    );
    expect(transactionEur.status).toBe(200);
    const transactionEurHtml = await transactionEur.text();
    expect(transactionEurHtml).toContain('name="currency"');
    expect(transactionEurHtml).toContain("converted to EUR");
    expect(transactionEurHtml).toContain("currency=EUR");
    const multiEur = await request(
      stub,
      "/app/reports/multicolumn?report=income&year=2026&currency=EUR",
      { headers: { cookie } },
    );
    expect(multiEur.status).toBe(200);
    const multiEurHtml = await multiEur.text();
    expect(multiEurHtml).toContain('name="currency"');
    expect(multiEurHtml).toContain("currency=EUR");
    const portfolioEur = await request(
      stub,
      "/app/reports/portfolio?as_of=2026-12-31&currency=EUR",
      { headers: { cookie } },
    );
    expect(portfolioEur.status).toBe(200);
    const portfolioEurHtml = await portfolioEur.text();
    expect(portfolioEurHtml).toContain("Nearest price (EUR)");
    expect(portfolioEurHtml).toContain("currency=EUR");

    // Web invoice and bill document currency, plus MCP draft currency edit.
    const customer = await callTool(stub, accessToken, "create_customer", {
      name: "Euro Client",
    });
    const invoiceCreated = await form(stub, "/app/invoices", cookie, {
      customer: customer.customer_id,
      invoice_number: "INV-EUR-1",
      date_opened: "2026-06-01",
      currency: "EUR",
      billing_id: "",
      terms: "",
      notes: "",
    });
    expect(invoiceCreated.status).toBe(302);
    const invoiceId = /\/app\/invoices\/([0-9a-f]{32})$/.exec(
      invoiceCreated.headers.get("location") ?? "",
    )?.[1];
    expect(invoiceId).toBeTruthy();
    expect(
      await callTool(stub, accessToken, "get_invoice", { invoice_id: invoiceId }),
    ).toMatchObject({ currency: "EUR" });
    expect(
      await callTool(stub, accessToken, "update_invoice", {
        invoice_id: invoiceId,
        currency: "CAD",
      }),
    ).toMatchObject({ currency: "CAD" });
    const invoiceEdited = await form(stub, `/app/invoices/${invoiceId}`, cookie, {
      customer: customer.customer_id,
      credit_note: "",
      invoice_number: "INV-EUR-1",
      date_opened: "2026-06-01",
      billing_id: "",
      terms: "",
      notes: "",
      currency: "GBP",
    });
    expect(invoiceEdited.status).toBe(302);
    expect(
      await callTool(stub, accessToken, "get_invoice", { invoice_id: invoiceId }),
    ).toMatchObject({ currency: "GBP" });

    const vendor = await callTool(stub, accessToken, "create_vendor", {
      name: "Euro Vendor",
    });
    const billCreated = await form(stub, "/app/bills", cookie, {
      vendor: vendor.vendor_id,
      bill_number: "BILL-EUR-1",
      date_opened: "2026-06-02",
      currency: "EUR",
      billing_id: "",
      terms: "",
      notes: "",
    });
    expect(billCreated.status).toBe(302);
    const billId = /\/app\/bills\/([0-9a-f]{32})$/.exec(
      billCreated.headers.get("location") ?? "",
    )?.[1];
    expect(billId).toBeTruthy();
    expect(
      await callTool(stub, accessToken, "get_bill", { bill_id: billId }),
    ).toMatchObject({ currency: "EUR" });

    // Account deletion guard on web matches MCP.
    const guardedDelete = await form(
      stub,
      `/app/accounts/${checking}/delete`,
      cookie,
      {},
    );
    expect(guardedDelete.status).toBe(200);
    expect(await guardedDelete.text()).toContain("has transactions");

    // Employee address lines 3/4 and fax, check printing for CHECKING, and
    // receipts list filtering out ordinary document links.
    const employee = await callTool(stub, accessToken, "create_employee", {
      username: "folded-employee",
      address_line1: "1 Main",
      address_line2: "Suite 2",
      address_line3: "Floor 3",
      address_line4: "Unit 4",
      fax: "+1 555 0100",
    });
    const employeePage = await (
      await request(stub, `/app/employees/${employee.employee_id}/edit`, {
        headers: { cookie },
      })
    ).text();
    expect(employeePage).toContain('value="Floor 3"');
    expect(employeePage).toContain('value="Unit 4"');
    expect(employeePage).toContain('value="+1 555 0100"');

    const checking2 = await callTool(stub, accessToken, "create_account", {
      name: "Checks Account",
      type: "CHECKING",
    });
    const checkTx = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-06-03",
      description: "Check payment",
      splits: [
        { account_id: checking2.account_id, amount: "-15.00" },
        { account_id: salary, amount: "15.00" },
      ],
    });
    const checkPage = await request(
      stub,
      `/app/journal/${checkTx.transaction_id}/print-check`,
      { headers: { cookie } },
    );
    expect(checkPage.status).toBe(200);
    expect(await checkPage.text()).toContain("15.00");

    const docLinkTx = await callTool(stub, accessToken, "create_transaction", {
      date: "2026-06-04",
      description: "External doc link only",
      doc_link: "https://example.test/invoice.pdf",
      splits: [
        { account_id: checking2.account_id, amount: "-2.00" },
        { account_id: salary, amount: "2.00" },
      ],
    });
    expect(docLinkTx.transaction_id).toBeTruthy();
    const receipts = await (
      await request(stub, "/app/receipts", { headers: { cookie } })
    ).text();
    expect(receipts).not.toContain("External doc link only");
    const receiptDetail = await request(
      stub,
      `/app/receipts/${docLinkTx.transaction_id}`,
      { headers: { cookie } },
    );
    expect(receiptDetail.status).toBe(404);
  });
});
