// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { guidFrom } from "./guid.ts";
import { equalsMoney, money } from "./money.ts";
import { GncXmlDocument, GncXmlError } from "./xml-document.ts";

const USD = { space: "CURRENCY", id: "USD" };
const guid = (char: string) => guidFrom(char.repeat(32));

async function fidelityXml(): Promise<string> {
  const bytes = await readFile(
    new URL("../../../fixtures/books/sqlite-fidelity.gnucash", import.meta.url),
  );
  return gunzipSync(bytes).toString("utf8");
}

describe("GnuCash parity gaps", () => {
  it("round-trips account notes/color and transaction notes through GnuCash slots", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const account = doc.accounts().find((entry) => entry.type !== "ROOT");
    if (!account) throw new Error("fixture missing account");
    const updated = doc.updateAccount(account.guid, {
      notes: "Primary operating account",
      color: "#2563eb",
    });
    expect(updated).toMatchObject({
      notes: "Primary operating account",
      color: "#2563eb",
    });
    const cleared = doc.updateAccount(account.guid, { notes: null, color: null });
    expect(cleared).toMatchObject({ notes: "", color: null });
    doc.updateAccount(account.guid, { notes: "Keep me", color: "#ff0000" });
    const reparsedAccount = GncXmlDocument.parse(doc.serialize()).account(account.guid);
    expect(reparsedAccount).toMatchObject({
      notes: "Keep me",
      color: "#ff0000",
    });

    const tx = doc.transactions()[0];
    if (!tx) throw new Error("fixture missing transaction");
    doc.updateTransaction(tx.guid, { notes: "Reviewed with the owner" });
    expect(doc.transaction(tx.guid)?.notes).toBe("Reviewed with the owner");
    const reparsedTx = GncXmlDocument.parse(doc.serialize()).transaction(tx.guid);
    expect(reparsedTx?.notes).toBe("Reviewed with the owner");
    doc.updateTransaction(tx.guid, { notes: "" });
    expect(doc.transaction(tx.guid)?.notes).toBe("");
  });

  it("writes and preserves the frozen reconcile state (f) with its reconcile date", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const tx = doc.transactions()[0];
    const split = tx?.splits[0];
    if (!tx || !split) throw new Error("fixture missing transaction");
    expect(() => doc.setSplitReconcileState(tx.guid, split.guid, "f")).toThrow(
      /reconcile date/,
    );
    doc.setSplitReconcileState(tx.guid, split.guid, "f", "2026-01-31 00:00:00 +0000");
    expect(doc.transaction(tx.guid)?.splits[0]).toMatchObject({
      reconcileState: "f",
      reconcileDate: "2026-01-31 00:00:00 +0000",
    });
    // Editing the transaction must preserve the frozen date.
    doc.updateTransaction(tx.guid, { description: "Edited frozen" });
    expect(doc.transaction(tx.guid)?.splits[0]).toMatchObject({
      reconcileState: "f",
      reconcileDate: "2026-01-31 00:00:00 +0000",
    });
    const reparsed = GncXmlDocument.parse(doc.serialize());
    expect(reparsed.transaction(tx.guid)?.splits[0]).toMatchObject({
      reconcileState: "f",
      reconcileDate: "2026-01-31 00:00:00 +0000",
    });
  });

  it("reads and round-trips full customer and vendor GnuCash fields", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const customer = doc.customer("d2fcdb93bf7c4dbe9600109d6e6ace35");
    expect(customer).toMatchObject({
      termsGuid: "5fd9ae45771e4e26b89769e2bd69bd3a",
      taxIncluded: "NO",
      taxOverride: true,
      taxTableGuid: "3bf3286020314ba29d0c02eb9c6a7671",
      discount: { num: 5n, denom: 1n },
      creditLimit: { num: 100000n, denom: 100n },
      shippingAddressName: "Warehouse",
      shippingAddressLine1: "9 Dock road",
      shippingAddressLine2: "",
    });
    expect(doc.customer("4ffe9ec3bdc0433589d975d76632a484")).toMatchObject({
      taxIncluded: "USEGLOBAL",
      taxOverride: false,
      discount: { num: 0n, denom: 1n },
      creditLimit: { num: 0n, denom: 1n },
    });
    const updated = doc.updateCustomer("d2fcdb93bf7c4dbe9600109d6e6ace35", {
      termsGuid: null,
      taxIncluded: "YES",
      taxOverride: false,
      taxTableGuid: null,
      discount: money(7n, 1n),
      creditLimit: money(250000n, 100n),
      shippingAddressName: "New Warehouse",
      shippingAddressLine3: "Line 3",
      shippingFax: "555-0199",
    });
    expect(updated).toMatchObject({
      termsGuid: null,
      taxIncluded: "YES",
      taxOverride: false,
      taxTableGuid: null,
      discount: { num: 7n, denom: 1n },
      creditLimit: { num: 250000n, denom: 100n },
      shippingAddressName: "New Warehouse",
      shippingAddressLine3: "Line 3",
      shippingFax: "555-0199",
    });

    const vendor = doc.vendor("302d4647ee00404bac62a9f797ef98e3");
    expect(vendor).toMatchObject({
      termsGuid: "dc1ab6d7c89c47e5bb23a587c8e13a5d",
      taxIncluded: "YES",
      taxOverride: true,
      taxTableGuid: "3bf3286020314ba29d0c02eb9c6a7671",
    });
    doc.updateVendor("302d4647ee00404bac62a9f797ef98e3", {
      termsGuid: "5bfc92ee31014ded9f1f82517a68d911",
      taxIncluded: "NO",
      taxOverride: false,
      taxTableGuid: null,
      addressLine3: "Building 2",
    });
    const created = doc.createCustomer(
      {
        name: "Full Fields LLC",
        currency: USD,
        termsGuid: "5bfc92ee31014ded9f1f82517a68d911",
        taxIncluded: "NO",
        taxOverride: true,
        taxTableGuid: "3bf3286020314ba29d0c02eb9c6a7671",
        discount: money(10n, 1n),
        creditLimit: money(100000n, 100n),
        shippingAddressName: "Receiving",
        shippingAddressLine1: "1 Dock",
        fax: "555-0101",
      },
      guid("1"),
    );
    expect(created).toMatchObject({
      termsGuid: "5bfc92ee31014ded9f1f82517a68d911",
      taxIncluded: "NO",
      taxOverride: true,
      taxTableGuid: "3bf3286020314ba29d0c02eb9c6a7671",
      discount: { num: 10n, denom: 1n },
      creditLimit: { num: 100000n, denom: 100n },
      shippingAddressName: "Receiving",
      shippingAddressLine1: "1 Dock",
      fax: "555-0101",
    });
    const reparsed = GncXmlDocument.parse(doc.serialize());
    expect(reparsed.customer("d2fcdb93bf7c4dbe9600109d6e6ace35")).toEqual(updated);
    expect(reparsed.vendor("302d4647ee00404bac62a9f797ef98e3")).toMatchObject({
      termsGuid: "5bfc92ee31014ded9f1f82517a68d911",
      taxIncluded: "NO",
      taxOverride: false,
      taxTableGuid: null,
      addressLine3: "Building 2",
    });
    expect(reparsed.customer(created.guid)).toEqual(created);
  });

  it("classifies customer/job invoices and vendor/employee bills with owner types", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const jobInvoice = doc.invoice("c19cf39506a84f6d932590259bd026f4");
    expect(jobInvoice).toMatchObject({
      ownerType: "gncJob",
      ownerGuid: "2c5e2ca09b2745f49833305be12a7b8c",
    });
    const voucher = doc.bill("91046a6303fb4351b86d5da08cb928e1");
    expect(voucher).toMatchObject({
      ownerType: "gncEmployee",
      ownerGuid: "853dbf8f547c48f9913352aba61aaf66",
      isCreditNote: false,
    });
    expect(doc.invoice("91046a6303fb4351b86d5da08cb928e1")).toBeUndefined();

    const created = doc.createInvoice(
      {
        customerGuid: "d2fcdb93bf7c4dbe9600109d6e6ace35",
        invoiceNumber: "JOB-1",
        dateOpened: "2026-02-01",
        currency: USD,
        ownerType: "gncJob",
      },
      guid("2"),
    );
    expect(created.ownerType).toBe("gncJob");
    const createdBill = doc.createBill(
      {
        vendorGuid: "853dbf8f547c48f9913352aba61aaf66",
        billNumber: "VOUCHER-1",
        dateOpened: "2026-02-01",
        currency: USD,
        ownerType: "gncEmployee",
      },
      guid("3"),
    );
    expect(createdBill.ownerType).toBe("gncEmployee");
    const reparsed = GncXmlDocument.parse(doc.serialize());
    expect(reparsed.invoice(created.guid)?.ownerType).toBe("gncJob");
    expect(reparsed.bill(createdBill.guid)?.ownerType).toBe("gncEmployee");
  });

  it("creates, posts and round-trips customer/vendor credit notes with the GnuCash feature flag", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const invoice = doc.createInvoice(
      {
        customerGuid: "d2fcdb93bf7c4dbe9600109d6e6ace35",
        invoiceNumber: "CN-1",
        dateOpened: "2026-02-01",
        currency: USD,
        creditNote: true,
      },
      guid("4"),
    );
    expect(invoice.isCreditNote).toBe(true);
    const xml = doc.serialize();
    expect(xml).toContain("<slot:key>credit_note</slot:key>");
    expect(xml).toContain("<slot:key>Credit Notes</slot:key>");
    const reparsed = GncXmlDocument.parse(xml);
    expect(reparsed.invoice(invoice.guid)?.isCreditNote).toBe(true);

    doc.updateInvoice(invoice.guid, { creditNote: false });
    expect(doc.invoice(invoice.guid)?.isCreditNote).toBe(false);
    expect(doc.serialize()).not.toContain("<slot:key>credit_note</slot:key>");

    const bill = doc.createBill(
      {
        vendorGuid: "302d4647ee00404bac62a9f797ef98e3",
        billNumber: "VCN-1",
        dateOpened: "2026-02-01",
        currency: USD,
        creditNote: true,
      },
      guid("5"),
    );
    expect(bill.isCreditNote).toBe(true);
    expect(GncXmlDocument.parse(doc.serialize()).bill(bill.guid)?.isCreditNote).toBe(
      true,
    );
    doc.updateBill(bill.guid, { creditNote: false });
    expect(doc.bill(bill.guid)?.isCreditNote).toBe(false);
  });

  it("unposts a posted invoice and bill back to drafts without touching lines", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    const receivable = "73c3f853fba74363afa5212ab910f302";
    const income = "e3cd074731414f0d912165ffc0b8f74d";
    const invoiceId = guid("6");
    doc.createInvoice(
      {
        customerGuid: "d2fcdb93bf7c4dbe9600109d6e6ace35",
        invoiceNumber: "INV-UNPOST",
        dateOpened: "2026-03-01",
        currency: USD,
      },
      invoiceId,
    );
    doc.addInvoiceEntry(
      {
        invoiceGuid: invoiceId,
        date: "2026-03-01",
        description: "Services",
        quantity: money(1n),
        unitPrice: money(10000n, 100n),
        incomeAccountGuid: income,
      },
      guid("7"),
    );
    const txId = guid("8");
    doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-03-01 00:00:00 +0000",
        dateEntered: "2026-03-01 00:00:00 +0000",
        description: "Invoice INV-UNPOST",
        splits: [
          { accountGuid: receivable, value: money(10000n, 100n) },
          { accountGuid: income, value: money(-10000n, 100n) },
        ],
      },
      { transaction: txId, splits: [guid("9"), guid("a")] },
    );
    const lotId = guid("b");
    doc.markInvoicePosted(invoiceId, "2026-03-01", txId, receivable, {
      lotGuid: lotId,
    });
    expect(() => doc.deleteInvoice(invoiceId)).toThrow(/unpost/);

    // A payment applied to the lot blocks unposting.
    doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-03-02 00:00:00 +0000",
        dateEntered: "2026-03-02 00:00:00 +0000",
        description: "Payment",
        splits: [
          {
            accountGuid: "07aa90d7739245edb10c933f635d95cb",
            value: money(1000n, 100n),
          },
          {
            accountGuid: receivable,
            value: money(-1000n, 100n),
            lotGuid: lotId,
          },
        ],
      },
      { transaction: guid("c"), splits: [guid("d"), guid("e")] },
    );
    expect(() => doc.unpostInvoice(invoiceId)).toThrow(/payments or credits/);
    doc.deleteTransaction(guid("c"));

    const unposted = doc.unpostInvoice(invoiceId);
    expect(unposted).toMatchObject({
      datePosted: null,
      postedTransactionGuid: null,
      receivableAccountGuid: null,
      postLotGuid: null,
    });
    expect(doc.transaction(txId)).toBeUndefined();
    expect(doc.lot(lotId)).toBeUndefined();
    expect(doc.invoiceEntries(invoiceId)).toHaveLength(1);
    expect(() => doc.unpostInvoice(invoiceId)).toThrow(/not posted/);

    // Same lifecycle for a vendor bill.
    const payable = "4ddfda6d88a8423e8d78821ad4f0d65f";
    const expense = "89705b07daf548a39e11b84ecd79c81f";
    const billId = guid("f");
    doc.createBill(
      {
        vendorGuid: "302d4647ee00404bac62a9f797ef98e3",
        billNumber: "BILL-UNPOST",
        dateOpened: "2026-03-01",
        currency: USD,
      },
      billId,
    );
    doc.addBillEntry(
      {
        billGuid: billId,
        date: "2026-03-01",
        description: "Supplies",
        quantity: money(1n),
        unitPrice: money(5000n, 100n),
        expenseAccountGuid: expense,
      },
      guid("0"),
    );
    const billTx = guid("1");
    doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-03-01 00:00:00 +0000",
        dateEntered: "2026-03-01 00:00:00 +0000",
        description: "Bill BILL-UNPOST",
        splits: [
          { accountGuid: expense, value: money(5000n, 100n) },
          { accountGuid: payable, value: money(-5000n, 100n) },
        ],
      },
      { transaction: billTx, splits: [guid("2"), guid("3")] },
    );
    doc.markBillPosted(billId, "2026-03-01", billTx, payable, { lotGuid: guid("4") });
    expect(() => doc.deleteBill(billId)).toThrow(/unpost/);
    const unpostedBill = doc.unpostBill(billId);
    expect(unpostedBill).toMatchObject({
      datePosted: null,
      postedTransactionGuid: null,
      payableAccountGuid: null,
      postLotGuid: null,
    });
    expect(doc.transaction(billTx)).toBeUndefined();
    expect(doc.billEntries(billId)).toHaveLength(1);
    expect(equalsMoney(doc.lotBalance(payable, guid("4")), money(0n))).toBe(true);
  });

  it("rejects unpost/delete misuse with GncXmlError", async () => {
    const doc = GncXmlDocument.parse(await fidelityXml());
    expect(() => doc.unpostInvoice(guid("a"))).toThrow(GncXmlError);
    expect(() => doc.unpostBill(guid("b"))).toThrow(GncXmlError);
    const invoiceId = guid("c");
    doc.createInvoice(
      {
        customerGuid: "d2fcdb93bf7c4dbe9600109d6e6ace35",
        invoiceNumber: "DRAFT-ONLY",
        dateOpened: "2026-03-01",
        currency: USD,
      },
      invoiceId,
    );
    expect(() => doc.unpostInvoice(invoiceId)).toThrow(/not posted/);
  });
});
