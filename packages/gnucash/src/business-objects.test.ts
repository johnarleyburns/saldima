// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { guidFrom } from "./guid.ts";
import { equalsMoney, money } from "./money.ts";
import { GncXmlDocument } from "./xml-document.ts";

async function fidelityXml(): Promise<string> {
  const bytes = await readFile(
    new URL("../../../fixtures/books/sqlite-fidelity.gnucash", import.meta.url),
  );
  return gunzipSync(bytes).toString("utf8");
}

const guid = (char: string) => guidFrom(char.repeat(32));

describe("GnuCash business objects", () => {
  it("reads lots, invoice terms and post lots, bill terms, tax tables, employees and jobs from a real book", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    expect(doc.lots().map((lot) => lot.guid)).toEqual(
      expect.arrayContaining([
        "d76e1804287d4901bc2fde2bcf70ac23",
        "b8c9f7f44559471f96e4f21eea710733",
        "08dbddb15df64e6f9c4681814c040d8b",
      ]),
    );
    expect(doc.lot("b8c9f7f44559471f96e4f21eea710733")).toMatchObject({
      title: "Invoice INV-1",
      invoiceGuid: "c285d60e62d14ffb8ba59ed06f556075",
      accountGuid: "73c3f853fba74363afa5212ab910f302",
    });
    const invoice = doc.invoice("c285d60e62d14ffb8ba59ed06f556075");
    expect(invoice).toMatchObject({
      termsGuid: "5bfc92ee31014ded9f1f82517a68d911",
      billingId: "REF-1",
      postLotGuid: "b8c9f7f44559471f96e4f21eea710733",
    });
    const bill = doc.bill("e5246c955bcf4f6a9d07fa29ddcc9ec7");
    expect(bill).toMatchObject({
      postLotGuid: "08dbddb15df64e6f9c4681814c040d8b",
    });
    expect(doc.billTerms()).toHaveLength(3);
    expect(doc.billTerm("5bfc92ee31014ded9f1f82517a68d911")).toMatchObject({
      name: "Net 30",
      dueDays: 30,
      discountDays: 10,
      discount: { num: 2n, denom: 1n },
    });
    expect(doc.billTerm("dc1ab6d7c89c47e5bb23a587c8e13a5d")).toMatchObject({
      name: "EOM+",
      cutoffDay: 25,
      dueDay: 15,
    });
    expect(doc.taxTables()).toHaveLength(3);
    expect(doc.taxTable("3bf3286020314ba29d0c02eb9c6a7671")).toMatchObject({
      name: "State 7%",
      entries: [
        {
          accountGuid: "89705b07daf548a39e11b84ecd79c81f",
          amount: { num: 700000n, denom: 100000n },
          type: "PERCENT",
        },
      ],
    });
    expect(doc.employees()).toHaveLength(1);
    expect(doc.employee("853dbf8f547c48f9913352aba61aaf66")).toMatchObject({
      username: "rel",
      employeeId: "E001",
      active: true,
      workday: { num: 8n, denom: 1n },
      rate: { num: 2500n, denom: 100n },
    });
    expect(doc.jobs()).toHaveLength(1);
    expect(doc.job("2c5e2ca09b2745f49833305be12a7b8c")).toMatchObject({
      jobNumber: "J001",
      name: "Website build",
      reference: "PO-99",
      ownerType: "gncCustomer",
      ownerGuid: "d2fcdb93bf7c4dbe9600109d6e6ace35",
    });

    // A no-op serialize still preserves every lot and business object.
    const reparsed = GncXmlDocument.parse(doc.serialize());
    expect(reparsed.billTerms()).toHaveLength(3);
    expect(reparsed.taxTables()).toHaveLength(3);
    expect(reparsed.lots()).toHaveLength(3);
  });

  it("creates, updates and deletes billing terms, tax tables, employees and jobs", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const term = doc.createBillTerm(
      { name: "Net 15", dueDays: 15, discountDays: 5, discount: money(1n) },
      guid("a"),
    );
    expect(doc.billTerm(term.guid)).toMatchObject({ dueDays: 15, discountDays: 5 });
    expect(doc.updateBillTerm(term.guid, { dueDay: 2, cutoffDay: 25 })).toMatchObject({
      dueDay: 2,
      cutoffDay: 25,
      dueDays: null,
    });
    expect(doc.serialize()).toContain("bt-prox:cutoff-day");
    doc.deleteBillTerm(term.guid);
    expect(doc.billTerm(term.guid)).toBeUndefined();

    const table = doc.createTaxTable(
      {
        name: "Local 1%",
        entries: [
          {
            accountGuid: "89705b07daf548a39e11b84ecd79c81f",
            amount: money(1n),
            type: "PERCENT",
          },
        ],
      },
      guid("b"),
    );
    expect(doc.taxTable(table.guid)?.entries[0]?.amount).toEqual(money(1n));
    const updatedTable = doc.updateTaxTable(table.guid, {
      name: "Local 2%",
      entries: [
        {
          accountGuid: "89705b07daf548a39e11b84ecd79c81f",
          amount: money(2n),
          type: "PERCENT",
        },
      ],
    });
    expect(updatedTable.name).toBe("Local 2%");
    expect(updatedTable.entries[0]?.amount).toEqual(money(2n));
    doc.deleteTaxTable(table.guid);

    const employee = doc.createEmployee(
      {
        username: "newhire",
        employeeId: "E002",
        rate: money(3000n, 100n),
        currency: { space: "CURRENCY", id: "USD" },
      },
      guid("c"),
    );
    expect(employee).toMatchObject({ username: "newhire", active: true });
    expect(
      doc.updateEmployee(employee.guid, {
        username: "newhire2",
        active: false,
        addressName: "New Hire",
      }),
    ).toMatchObject({ username: "newhire2", active: false, addressName: "New Hire" });
    doc.deleteEmployee(employee.guid);
    expect(doc.employee(employee.guid)).toBeUndefined();

    const job = doc.createJob(
      {
        jobNumber: "J002",
        name: "Tax prep",
        ownerGuid: "d2fcdb93bf7c4dbe9600109d6e6ace35",
      },
      guid("d"),
    );
    expect(job).toMatchObject({ jobNumber: "J002", ownerType: "gncCustomer" });
    expect(
      doc.updateJob(job.guid, { reference: "PO-100", active: false }),
    ).toMatchObject({
      reference: "PO-100",
      active: false,
    });
    doc.deleteJob(job.guid);

    const reparsed = GncXmlDocument.parse(doc.serialize());
    expect(reparsed.billTerms()).toHaveLength(3);
    expect(reparsed.employees()).toHaveLength(1);
    expect(reparsed.jobs()).toHaveLength(1);
  });

  it("creates invoice lots, assigns them to posting/payment splits and tracks the open balance", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const invoiceId = guid("e");
    const customerId = "d2fcdb93bf7c4dbe9600109d6e6ace35";
    const receivable = "73c3f853fba74363afa5212ab910f302";
    const bank = "07aa90d7739245edb10c933f635d95cb";
    doc.createInvoice(
      {
        customerGuid: customerId,
        invoiceNumber: "INV-TEST",
        dateOpened: "2025-04-01",
        termsGuid: "5bfc92ee31014ded9f1f82517a68d911",
        billingId: "PO-1",
        currency: { space: "CURRENCY", id: "USD" },
      },
      invoiceId,
    );
    const txId = guid("f");
    doc.postTransaction(
      {
        currency: { space: "CURRENCY", id: "USD" },
        datePosted: "2025-04-01 12:00:00 +0000",
        dateEntered: "2025-04-01 12:00:00 +0000",
        description: "Invoice INV-TEST",
        splits: [
          { accountGuid: receivable, value: money(10000n, 100n) },
          {
            accountGuid: "e3cd074731414f0d912165ffc0b8f74d",
            value: money(-10000n, 100n),
          },
        ],
      },
      { transaction: txId, splits: [guid("1"), guid("2")] },
    );
    const lotId = guid("3");
    doc.markInvoicePosted(invoiceId, "2025-04-01", txId, receivable, {
      lotGuid: lotId,
    });
    const posted = doc.invoice(invoiceId);
    expect(posted).toMatchObject({
      datePosted: "2025-04-01",
      termsGuid: "5bfc92ee31014ded9f1f82517a68d911",
      billingId: "PO-1",
      postLotGuid: lotId,
    });
    expect(doc.lot(lotId)).toMatchObject({
      title: "Invoice INV-TEST",
      invoiceGuid: invoiceId,
      accountGuid: receivable,
    });
    expect(doc.transaction(txId)?.splits[0]?.lotGuid).toBe(lotId);
    expect(equalsMoney(doc.lotBalance(receivable, lotId), money(10000n, 100n))).toBe(
      true,
    );

    // A payment split assigned to the same lot reduces the invoice's balance.
    const paymentTx = guid("4");
    doc.postTransaction(
      {
        currency: { space: "CURRENCY", id: "USD" },
        datePosted: "2025-04-10 12:00:00 +0000",
        dateEntered: "2025-04-10 12:00:00 +0000",
        description: "Payment INV-TEST",
        splits: [
          { accountGuid: bank, value: money(4000n, 100n) },
          { accountGuid: receivable, value: money(-4000n, 100n), lotGuid: lotId },
        ],
      },
      { transaction: paymentTx, splits: [guid("5"), guid("6")] },
    );
    expect(equalsMoney(doc.lotBalance(receivable, lotId), money(6000n, 100n))).toBe(
      true,
    );

    // Re-parse of serialized XML keeps the lot and split assignment.
    const reparsed = GncXmlDocument.parse(doc.serialize());
    expect(reparsed.lot(lotId)?.invoiceGuid).toBe(invoiceId);
    expect(reparsed.transaction(paymentTx)?.splits[1]?.lotGuid).toBe(lotId);
    expect(reparsed.invoice(invoiceId)?.postLotGuid).toBe(lotId);
  });
});

describe("scheduled transaction formulas", () => {
  it("stores arithmetic formulas and evaluates them when an instance posts", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const created = doc.createScheduledTransaction(
      {
        name: "Formula rent",
        description: "Formula rent",
        currency: { space: "CURRENCY", id: "USD" },
        start: "2025-05-01",
        recurrence: {
          periodType: "month",
          multiplier: 1,
          start: "2025-05-01",
          weekendAdjust: "none",
        },
        templateSplits: [
          {
            accountGuid: "0bf92cc5de994e20a036a76ffabfcb87",
            value: money(120000n, 100n),
            formula: "1000 + 200",
          },
          {
            accountGuid: "07aa90d7739245edb10c933f635d95cb",
            value: money(-120000n, 100n),
            formula: "1000 + 200",
          },
        ],
      },
      {
        scheduledTransaction: guid("a"),
        templateAccount: guid("b"),
        templateTransaction: guid("c"),
        templateSplits: [guid("d"), guid("e")],
        templateRoot: guid("0"),
      },
    );
    expect(created.templateSplits[0]?.formula).toBe("1000 + 200");
    expect(
      equalsMoney(created.templateSplits[0]?.value ?? money(0n), money(120000n, 100n)),
    ).toBe(true);
    expect(
      equalsMoney(created.templateSplits[1]?.value ?? money(0n), money(-120000n, 100n)),
    ).toBe(true);
    expect(doc.serialize()).toContain("1000 + 200");
    const posted = doc.postScheduledInstance(created.guid, "2025-05-01", {
      transaction: guid("f"),
      splits: [guid("1"), guid("2")],
    });
    expect(
      equalsMoney(posted.splits[0]?.value ?? money(0n), money(120000n, 100n)),
    ).toBe(true);
  });
});

describe("budget notes, default budget and security editor", () => {
  it("stores budget notes at the GnuCash notes/<account>/<period> path and a default budget book slot", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const budget = doc.budgets()[0];
    if (!budget) throw new Error("expected fixture budget");
    const account = "05725eff89c74d088966f5abaf687a2b";
    expect(doc.budgetNote(budget.guid, account, 0)).toBeNull();
    doc.setBudgetNote(budget.guid, account, 0, "First month plan");
    expect(doc.budgetNote(budget.guid, account, 0)).toBe("First month plan");
    doc.setBudgetNote(budget.guid, account, 0, "Updated plan");
    expect(doc.budgetNote(budget.guid, account, 0)).toBe("Updated plan");
    const serialized = doc.serialize();
    const reparsed = GncXmlDocument.parse(serialized);
    expect(reparsed.budgetNote(budget.guid, account, 0)).toBe("Updated plan");
    expect(serialized).toContain("<slot:key>notes</slot:key>");
    doc.setBudgetNote(budget.guid, account, 0, null);
    expect(doc.budgetNote(budget.guid, account, 0)).toBeNull();

    expect(doc.defaultBudgetGuid()).toBeNull();
    doc.setDefaultBudget(budget.guid);
    expect(GncXmlDocument.parse(doc.serialize()).defaultBudgetGuid()).toBe(budget.guid);
    doc.setDefaultBudget(null);
    expect(doc.defaultBudgetGuid()).toBeNull();
  });

  it("creates, updates and deletes an unused commodity/security", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const created = doc.createCommodity({
      space: "NYSE",
      id: "TEST",
      name: "Test Corp",
      fraction: 1000,
    });
    expect(created).toMatchObject({ space: "NYSE", id: "TEST", fraction: 1000 });
    expect(doc.serialize()).toContain("<cmdty:id>TEST</cmdty:id>");
    expect(
      doc.updateCommodity("NYSE", "TEST", { name: "Test Corp 2", fraction: 100 }),
    ).toMatchObject({ name: "Test Corp 2", fraction: 100 });
    const reparsed = GncXmlDocument.parse(doc.serialize());
    expect(reparsed.commodities().find((c) => c.id === "TEST")).toMatchObject({
      name: "Test Corp 2",
      fraction: 100,
    });
    doc.deleteCommodity("NYSE", "TEST");
    expect(doc.commodities().some((c) => c.id === "TEST")).toBe(false);
    expect(() => doc.deleteCommodity("NASDAQ", "ACME")).toThrow(/in use/);
    expect(() => doc.createCommodity({ space: "CURRENCY", id: "USD" })).toThrow(
      /already exists/,
    );
  });
});

describe("deep GnuCash business parity fixes", () => {
  it("round-trips Proximo discounts, customer/vendor currency, tax-table usage and scheduled formula/memo/action", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());

    // Proximo terms may carry GnuCash's discount-days and discount fields.
    const prox = doc.createBillTerm(
      {
        name: "Proximo 2/10",
        cutoffDay: 25,
        dueDay: 15,
        discountDays: 5,
        discount: money(2n),
      },
      guid("9"),
    );
    expect(prox).toMatchObject({
      cutoffDay: 25,
      dueDay: 15,
      discountDays: 5,
      discount: money(2n),
      dueDays: null,
    });
    const updatedProx = doc.updateBillTerm(prox.guid, { discount: money(3n) });
    expect(updatedProx).toMatchObject({
      cutoffDay: 25,
      dueDay: 15,
      discountDays: 5,
      discount: money(3n),
      dueDays: null,
    });
    expect(doc.serialize()).toContain("bt-prox:discount");

    // Customer and vendor currency can be updated and survives round-trip.
    const customer = doc.customers()[0];
    const vendor = doc.vendors()[0];
    if (!customer || !vendor) throw new Error("fixture missing business owner");
    doc.updateCustomer(customer.guid, {
      currency: { space: "CURRENCY", id: "EUR" },
    });
    doc.updateVendor(vendor.guid, {
      currency: { space: "CURRENCY", id: "GBP" },
    });
    expect(doc.customer(customer.guid)?.currency).toEqual({
      space: "CURRENCY",
      id: "EUR",
    });
    expect(doc.vendor(vendor.guid)?.currency).toEqual({
      space: "CURRENCY",
      id: "GBP",
    });

    // A tax table referenced by an invoice line is reported in use.
    const usedTableGuid = doc
      .invoices()
      .flatMap((invoice) => doc.invoiceEntries(invoice.guid))
      .map((entry) => entry.taxTableGuid)
      .find((value): value is string => value !== null);
    if (!usedTableGuid) throw new Error("fixture has no taxed invoice line");
    expect(doc.taxTableInUse(usedTableGuid)).toBe(true);
    const unused = doc.createTaxTable({ name: "Unused table", entries: [] }, guid("8"));
    expect(doc.taxTableInUse(unused.guid)).toBe(false);

    // Scheduled template formulas evaluate when posted, and memo/action carry over.
    const schedule = doc.createScheduledTransaction(
      {
        name: "Formula rent with memo",
        description: "Formula rent with memo",
        currency: { space: "CURRENCY", id: "USD" },
        start: "2025-06-01",
        recurrence: {
          periodType: "month",
          multiplier: 1,
          start: "2025-06-01",
          weekendAdjust: "none",
        },
        templateSplits: [
          {
            accountGuid: "0bf92cc5de994e20a036a76ffabfcb87",
            value: money(1n),
            formula: "100/3",
            memo: "Rent memo",
            action: "Rent",
          },
          {
            accountGuid: "07aa90d7739245edb10c933f635d95cb",
            value: money(-1n),
            formula: "100/3",
            memo: "Bank memo",
            action: "Withdraw",
          },
        ],
      },
      {
        scheduledTransaction: guid("7"),
        templateAccount: guid("6"),
        templateTransaction: guid("5"),
        templateSplits: [guid("4"), guid("3")],
        templateRoot: guid("2"),
      },
    );
    expect(schedule.templateSplits[0]).toMatchObject({
      formula: "100/3",
      memo: "Rent memo",
      action: "Rent",
    });
    expect(
      equalsMoney(schedule.templateSplits[0]?.value ?? money(0n), money(100n, 3n)),
    ).toBe(true);
    expect(
      equalsMoney(schedule.templateSplits[1]?.value ?? money(0n), money(-100n, 3n)),
    ).toBe(true);

    const reparsedBeforePost = GncXmlDocument.parse(doc.serialize());
    expect(reparsedBeforePost.customer(customer.guid)?.currency?.id).toBe("EUR");
    expect(reparsedBeforePost.vendor(vendor.guid)?.currency?.id).toBe("GBP");
    expect(reparsedBeforePost.billTerm(prox.guid)).toMatchObject({
      cutoffDay: 25,
      dueDay: 15,
      discountDays: 5,
      discount: money(3n),
    });
    expect(
      reparsedBeforePost.scheduledTransaction(schedule.guid)?.templateSplits[0],
    ).toMatchObject({
      formula: "100/3",
      memo: "Rent memo",
      action: "Rent",
    });

    const posted = reparsedBeforePost.postScheduledInstance(
      schedule.guid,
      "2025-06-01",
      {
        transaction: guid("1"),
        splits: [guid("a"), guid("b")],
      },
    );
    expect(equalsMoney(posted.splits[0]?.value ?? money(0n), money(100n, 3n))).toBe(
      true,
    );
    expect(equalsMoney(posted.splits[1]?.value ?? money(0n), money(-100n, 3n))).toBe(
      true,
    );
    expect(posted.splits[0]).toMatchObject({ memo: "Rent memo", action: "Rent" });
    expect(posted.splits[1]).toMatchObject({ memo: "Bank memo", action: "Withdraw" });
  });
});
