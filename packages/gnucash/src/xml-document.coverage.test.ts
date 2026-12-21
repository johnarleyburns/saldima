// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";

import { BookFormatError } from "./book-file.ts";
import { guidFrom } from "./guid.ts";
import { money } from "./money.ts";
import { GncXmlDocument, GncXmlError } from "./xml-document.ts";

const ROOT = "1".repeat(32);
const BANK = "2".repeat(32);
const INCOME = "3".repeat(32);
const BOOK = "0".repeat(32);
const USD = { space: "CURRENCY", id: "USD" };
const guid = (hex: string) => guidFrom(hex.padStart(32, "0").slice(-32));

function accountXml(
  guidValue: string,
  name: string,
  type: string,
  parent: string | null,
  extra = "",
): string {
  return `<gnc:account version="2.0.0">
  <act:name>${name}</act:name>
  <act:id type="guid">${guidValue}</act:id>
  <act:type>${type}</act:type>
  <act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity>
  <act:commodity-scu>100</act:commodity-scu>
  ${parent ? `<act:parent type="guid">${parent}</act:parent>` : ""}
  <act:code/>
  <act:description/>
  ${extra}
</gnc:account>`;
}

function minimalXml(
  options: {
    readonly commodities?: string;
    readonly accounts?: string;
    readonly extra?: string;
    readonly transactions?: string;
    readonly v2Extra?: string;
    readonly rootExtra?: string;
    readonly bookAttrs?: string;
  } = {},
): string {
  return `<?xml version="1.0" encoding="utf-8" ?>
${options.rootExtra ?? ""}
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:act="http://www.gnucash.org/XML/act" xmlns:book="http://www.gnucash.org/XML/book" xmlns:cmdty="http://www.gnucash.org/XML/cmdty" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:split="http://www.gnucash.org/XML/split" xmlns:slot="http://www.gnucash.org/XML/slot" xmlns:ts="http://www.gnucash.org/XML/ts" xmlns:sx="http://www.gnucash.org/XML/sx" xmlns:lot="http://www.gnucash.org/XML/lot" xmlns:bgt="http://www.gnucash.org/XML/bgt" xmlns:price="http://www.gnucash.org/XML/price" xmlns:invoice="http://www.gnucash.org/XML/invoice" xmlns:cust="http://www.gnucash.org/XML/cust" xmlns:vendor="http://www.gnucash.org/XML/vendor" xmlns:employee="http://www.gnucash.org/XML/employee" xmlns:job="http://www.gnucash.org/XML/job" xmlns:entry="http://www.gnucash.org/XML/entry" xmlns:billterm="http://www.gnucash.org/XML/billterm" xmlns:taxtable="http://www.gnucash.org/XML/taxtable" xmlns:owner="http://www.gnucash.org/XML/owner">
${options.v2Extra ?? ""}
<gnc:book${options.bookAttrs ?? ' version="2.0.0"'}>
<book:id type="guid">${BOOK}</book:id>
${options.commodities ?? `<gnc:commodity version="2.0.0"><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id><cmdty:fraction>100</cmdty:fraction></gnc:commodity>`}
${options.accounts ?? `${accountXml(ROOT, "Root", "ROOT", null)}${accountXml(BANK, "Bank", "BANK", ROOT)}${accountXml(INCOME, "Income", "INCOME", ROOT)}`}
${options.extra ?? ""}
${options.transactions ?? ""}
</gnc:book>
</gnc-v2>`;
}

function parsed(options: Parameters<typeof minimalXml>[0] = {}): GncXmlDocument {
  return GncXmlDocument.parse(minimalXml(options));
}

function splitNode(id: string, value: string, account = BANK, extra = ""): string {
  return `<trn:split>
  <split:id type="guid">${id}</split:id>
  <split:reconciled-state>n</split:reconciled-state>
  <split:value>${value}</split:value>
  <split:quantity>${value}</split:quantity>
  <split:account type="guid">${account}</split:account>
  ${extra}
</trn:split>`;
}

function txNode(
  id: string,
  options: {
    readonly attrs?: string;
    readonly currency?: boolean;
    readonly extra?: string;
  } = {},
): string {
  const prefix = id.slice(0, 1);
  return `<gnc:transaction${options.attrs ?? ' version="2.0.0"'}>
<trn:id type="guid">${id}</trn:id>
${options.currency === false ? "" : `<trn:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></trn:currency>`}
<trn:date-posted><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-posted>
<trn:date-entered><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-entered>
<trn:description>Test</trn:description>
${options.extra ?? `<trn:splits>${splitNode(`${prefix}${"9".repeat(31)}`, "100/100")}${splitNode(`${prefix}${"8".repeat(31)}`, "-100/100", INCOME)}</trn:splits>`}
</gnc:transaction>`;
}

describe("xml-document stream parsing coverage", () => {
  it("parses duplicate/unknown fields, malformed entities and preserves extras through serialization", () => {
    const idClient = "c".repeat(32);
    const idLot = "d".repeat(32);
    const xml = `<?xml version="1.0" encoding="utf-8" ?>
<extra-root a="1">before</extra-root>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:act="http://www.gnucash.org/XML/act" xmlns:book="http://www.gnucash.org/XML/book" xmlns:cmdty="http://www.gnucash.org/XML/cmdty" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:split="http://www.gnucash.org/XML/split" xmlns:slot="http://www.gnucash.org/XML/slot" xmlns:ts="http://www.gnucash.org/XML/ts" xmlns:sx="http://www.gnucash.org/XML/sx" xmlns:bgt="http://www.gnucash.org/XML/bgt" xmlns:price="http://www.gnucash.org/XML/price">
<gnc:extra-v2/>
<gnc:book version="2.0.0">
<book:id type="guid">${BOOK}</book:id>
${accountXml(ROOT, "Root", "ROOT", null)}
<gnc:account version="2.0.0"><act:name>No Id</act:name></gnc:account>
${accountXml(BANK, "Bank", "BANK", ROOT)}
${accountXml(INCOME, "Income", "INCOME", ROOT)}
<gnc:GncCustomer><cust:name>No guid customer</cust:name></gnc:GncCustomer>
<gnc:GncBillTerm><billterm:name>No guid term</billterm:name></gnc:GncBillTerm>
<gnc:GncTaxTable><taxtable:name>No guid table</taxtable:name></gnc:GncTaxTable>
<gnc:GncEmployee><employee:username>none</employee:username></gnc:GncEmployee>
<gnc:GncJob><job:name>none</job:name></gnc:GncJob>
<gnc:GncInvoice><invoice:id>none</invoice:id></gnc:GncInvoice>
<gnc:GncVendor><vendor:name>none</vendor:name></gnc:GncVendor>
<gnc:schedxaction><sx:name>No id</sx:name></gnc:schedxaction>
<gnc:budget><bgt:name>No id</bgt:name></gnc:budget>
<gnc:pricedb version="1"><price><price:value>1/1</price:value></price></gnc:pricedb>
<gnc:transaction version="1.0.0" custom="x" id="tx-${idClient}">
  <trn:id type="guid">${idClient}</trn:id>
  <trn:id type="guid">${idClient}dup</trn:id>
  <trn:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:space>DUP</cmdty:space><cmdty:id>USD</cmdty:id><cmdty:id>DUP</cmdty:id></trn:currency>
  <trn:date-posted><ts:date>2026-01-02 00:00:00 +0000</ts:date><ts:date>2026-01-03 00:00:00 +0000</ts:date></trn:date-posted>
  <trn:date-entered><ts:date>2026-01-02 00:00:00 +0000</ts:date><ts:date>2026-01-03 00:00:00 +0000</ts:date></trn:date-entered>
  <trn:description><nested>ignored</nested>Desc</trn:description>
  <trn:num>42</trn:num>
  <trn:num>43</trn:num>
  <trn:splits>
    ${splitNode(idLot, "100/100", BANK, `<split:lot>${idLot}</split:lot><split:slots><slot><slot:key>custom</slot:key><slot:value type="string">v</slot:value></slot></split:slots><split:unknown>kept</split:unknown>`)}
    ${splitNode("e".repeat(32), "-100/100", INCOME, `<split:reconcile-date><ts:date>2026-01-02 00:00:00 +0000</ts:date><ts:date>2026-02-02 00:00:00 +0000</ts:date></split:reconcile-date>`)}
  </trn:splits>
  <trn:split><split:id>${"f".repeat(32)}</split:id><split:value>1/1</split:value><split:account>${BANK}</split:account></trn:split>
  <trn:unknown>tx-extra</trn:unknown>
</gnc:transaction>
<gnc:transaction version="2.0.0">
  <trn:description>No guid transaction</trn:description>
</gnc:transaction>
</gnc:book>
<gnc:after-v2/>
</gnc-v2>
<after-root>tail</after-root>`;
    const doc = GncXmlDocument.parseChunks(
      (function* () {
        for (let i = 0; i < xml.length; i += 11) yield xml.slice(i, i + 11);
      })(),
    );
    expect(doc.accounts().some((account) => account.name === "No Id")).toBe(false);
    expect(doc.customers()).toEqual([]);
    expect(doc.billTerms()).toEqual([]);
    expect(doc.taxTables()).toEqual([]);
    expect(doc.employees()).toEqual([]);
    expect(doc.jobs()).toEqual([]);
    expect(doc.invoices()).toEqual([]);
    expect(doc.vendors()).toEqual([]);
    expect(doc.scheduledTransactions()).toEqual([]);
    expect(doc.budgets()).toEqual([]);
    expect(doc.prices()).toEqual([]);
    const tx = doc.transaction(idClient);
    expect(tx?.guid).toBe(idClient);
    expect(tx?.num).toBe("42");
    expect(tx?.currency).toEqual(USD);
    expect(tx?.splits).toHaveLength(2);
    expect(tx?.splits[0]?.lotGuid).toBe(idLot);
    expect(tx?.splits[1]?.reconcileDate).toBe("2026-01-02 00:00:00 +0000");
    expect(doc.transactions()).toHaveLength(1);

    const serialized = doc.serialize();
    expect(serialized).toContain('custom="x"');
    expect(serialized).toContain("tx-extra");
    expect(serialized).toContain("kept");
    expect(serialized).toContain("after-root");
    expect(serialized).toContain("before");
  });

  it("decodes numeric entities and default document fields", () => {
    const doc = parsed({
      accounts: `${accountXml(ROOT, "Root", "ROOT", null)}<gnc:account version="2.0.0"><act:name>A&#66;C &#x44;</act:name><act:id type="guid">${BANK}</act:id><act:type>BANK</act:type></gnc:account>`,
    });
    expect(doc.account(BANK)?.name).toBe("ABC D");
    expect(doc.account(BANK)?.commodityScu).toBeNull();
    expect(doc.account(BANK)?.code).toBe("");
  });

  it("rejects a document without a book and reads an empty book", () => {
    expect(() => GncXmlDocument.parse("<gnc-v2></gnc-v2>")).toThrow(BookFormatError);
    const emptyBook = GncXmlDocument.parse(
      `<gnc-v2><gnc:book version="2.0.0"></gnc:book></gnc-v2>`,
    );
    expect(emptyBook.bookGuid()).toBe("");
    expect(emptyBook.serialize()).toContain("<gnc:book");
  });

  it("serializes deleted transactions, large accounts and unmodelled extras", () => {
    const id1 = "a".repeat(32);
    const id2 = "b".repeat(32);
    const doc = parsed({
      transactions: txNode(id1) + txNode(id2),
      extra: `<gnc:keep-me>book-extra</gnc:keep-me>`,
    });
    doc.deleteTransaction(id1);
    expect(doc.serialize()).not.toContain(id1);
    const big = parsed();
    const bigGuid = guid("aa");
    big.createAccount(
      {
        name: "Big",
        type: "BANK",
        parentGuid: ROOT,
        commodity: USD,
        description: "x".repeat(70_000),
      },
      bigGuid,
    );
    expect([...big.serializeChunks()].length).toBeGreaterThan(1);
    expect(big.serialize()).toContain("x".repeat(100));
  });
});

describe("xml-document commodity and account coverage", () => {
  it("creates, updates and deletes commodities across edge cases", () => {
    const doc = parsed();
    expect(() => doc.createCommodity({ space: " ", id: "X" })).toThrow(GncXmlError);
    expect(() =>
      doc.createCommodity({ space: "CURRENCY", id: "X", fraction: 0 }),
    ).toThrow(GncXmlError);
    expect(() => doc.createCommodity({ space: "CURRENCY", id: "USD" })).toThrow(
      GncXmlError,
    );
    const eur = doc.createCommodity({
      space: " STOCK ",
      id: " EUR ",
      name: "   ",
    });
    expect(eur).toMatchObject({ space: "STOCK", id: "EUR", name: null, fraction: 100 });
    const named = doc.createCommodity({
      space: "STOCK",
      id: "ABC",
      name: "Alpha",
      fraction: 1000,
    });
    expect(named.name).toBe("Alpha");
    expect(() => doc.updateCommodity("CURRENCY", "NOPE", { name: "x" })).toThrow(
      GncXmlError,
    );
    expect(() => doc.updateCommodity("STOCK", "ABC", { fraction: -1 })).toThrow(
      GncXmlError,
    );
    expect(doc.updateCommodity("STOCK", "ABC", { fraction: 100 })).toMatchObject({
      fraction: 100,
    });
    expect(
      doc.updateCommodity("STOCK", "ABC", { fraction: null, name: "" }),
    ).toMatchObject({
      fraction: null,
      name: null,
    });
    expect(doc.updateCommodity("STOCK", "ABC", { name: "Alpha 2" }).name).toBe(
      "Alpha 2",
    );
    expect(doc.updateCommodity("STOCK", "ABC", { name: "Alpha 3" }).name).toBe(
      "Alpha 3",
    );
    doc.deleteCommodity("STOCK", "EUR");
    expect(doc.commodities().some((commodity) => commodity.id === "EUR")).toBe(false);
    doc.deleteCommodity("STOCK", "MISSING");
    expect(() => doc.deleteCommodity("CURRENCY", "USD")).toThrow(GncXmlError);
    expect(doc.commodities().map((commodity) => commodity.id)).toContain("USD");
  });

  it("handles commodities without fraction order and commodity references from customers/vendors", () => {
    const xml = minimalXml({
      commodities: `<gnc:commodity version="2.0.0"><cmdty:space>STOCK</cmdty:space><cmdty:id>XYZ</cmdty:id></gnc:commodity>`,
      extra: `
<gnc:GncCustomer version="2.0.0"><cust:guid type="guid">${"4".repeat(32)}</cust:guid><cust:name>C</cust:name><cust:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>CUST</cmdty:id></cust:currency></gnc:GncCustomer>
<gnc:GncVendor version="2.0.0"><vendor:guid type="guid">${"5".repeat(32)}</vendor:guid><vendor:name>V</vendor:name><vendor:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>VEND</cmdty:id></vendor:currency></gnc:GncVendor>
<gnc:GncVendor version="2.0.0"><vendor:guid type="guid">${"6".repeat(32)}</vendor:guid><vendor:name>NoCur</vendor:name></gnc:GncVendor>`,
    });
    const doc = GncXmlDocument.parse(xml);
    doc.updateCommodity("STOCK", "XYZ", { name: "XYZ Corp" });
    expect(doc.updateCommodity("STOCK", "XYZ", { name: "XYZ Inc" }).name).toBe(
      "XYZ Inc",
    );
    expect(doc.commodityInUse("CURRENCY", "CUST")).toBe(true);
    expect(doc.commodityInUse("CURRENCY", "VEND")).toBe(true);
  });

  it("creates accounts before transactions and supports all update fields", () => {
    const id = guid("10");
    const txId = "a".repeat(32);
    const doc = parsed({ transactions: txNode(txId) });
    const created = doc.createAccount(
      {
        name: "Wallet",
        type: "CASH",
        parentGuid: ROOT,
        commodity: USD,
        commodityScu: 1000,
        code: "W1",
        description: "Cash on hand",
        hidden: true,
        placeholder: true,
      },
      id,
    );
    expect(created).toMatchObject({
      name: "Wallet",
      code: "W1",
      description: "Cash on hand",
      hidden: true,
      placeholder: true,
      commodityScu: 1000,
    });
    expect(doc.serialize()).toContain("Wallet");
    expect(doc.transaction(txId)).toBeDefined();
    expect(
      doc.updateAccount(id, {
        name: "Wallet 2",
        type: "BANK",
        code: "W2",
        description: "changed",
        parentGuid: INCOME,
        placeholder: false,
        hidden: false,
      }),
    ).toMatchObject({
      name: "Wallet 2",
      type: "BANK",
      code: "W2",
      description: "changed",
      parentGuid: INCOME,
      hidden: false,
      placeholder: false,
    });
    expect(doc.updateAccount(id, { parentGuid: null }).parentGuid).toBeNull();
    expect(doc.updateAccount(BANK, { taxUsCode: null }).taxUsCode).toBeNull();
  });

  it("rebuilds a malformed tax-US frame and preserves unrelated tax frame entries", () => {
    const malformed = parsed({
      accounts: `${accountXml(ROOT, "Root", "ROOT", null)}<gnc:account version="2.0.0">
<act:name>Tax</act:name><act:id type="guid">${BANK}</act:id><act:type>EXPENSE</act:type>
<act:slots><slot><slot:key>tax-US</slot:key></slot></act:slots>
</gnc:account>`,
    });
    expect(malformed.updateAccount(BANK, { taxUsCode: "N1" }).taxUsCode).toBe("N1");
    expect(malformed.serialize()).toContain("N1");

    const withOther = parsed({
      accounts: `${accountXml(ROOT, "Root", "ROOT", null)}<gnc:account version="2.0.0">
<act:name>Tax</act:name><act:id type="guid">${BANK}</act:id><act:type>EXPENSE</act:type>
<act:slots><slot><slot:key>tax-US</slot:key><slot:value type="frame"><slot><slot:key>payer-name-source</slot:key><slot:value type="string">parent</slot:value></slot></slot:value></slot></act:slots>
</gnc:account>`,
    });
    expect(withOther.updateAccount(BANK, { taxUsCode: null }).taxUsCode).toBeNull();
    expect(withOther.serialize()).toContain("payer-name-source");
  });
});

describe("xml-document transaction and void/reverse coverage", () => {
  it("handles standard streamed transactions without retained extra nodes", () => {
    const txId = "a".repeat(32);
    const doc = parsed({ transactions: txNode(txId) });
    doc.deleteTransaction("f".repeat(32));
    expect(doc.transactionsWithDocLink()).toEqual([]);
    expect(doc.transactionsForStatement("missing")).toEqual([]);
    expect(doc.transactionIsClosing(txId)).toBe(false);
    expect(doc.transactionIsClosing("unknown")).toBe(false);

    const nonStandard = parsed({
      transactions: txNode(txId, { attrs: ' version="1.0.0"' }),
    });
    expect(nonStandard.transactionsWithDocLink()).toEqual([]);
    expect(nonStandard.transactionIsClosing(txId)).toBe(false);
    nonStandard.setTransactionClosing(txId, false);
    expect(nonStandard.transactionIsClosing(txId)).toBe(false);

    const withSlots = parsed({
      transactions: txNode(txId, {
        extra: `<trn:splits>${splitNode("b".repeat(32), "100/100")}${splitNode("c".repeat(32), "-100/100", INCOME)}</trn:splits><trn:slots><slot><slot:key>other</slot:key><slot:value type="string">x</slot:value></slot></trn:slots>`,
      }),
    });
    expect(withSlots.transactionIsClosing(txId)).toBe(false);
    withSlots.setTransactionClosing(txId, true);
    expect(withSlots.transactionIsClosing(txId)).toBe(true);
    withSlots.setTransactionClosing(txId, false);
    expect(withSlots.transactionIsClosing(txId)).toBe(false);
    expect(withSlots.serialize()).not.toContain("book_closing");
    expect(withSlots.transaction(txId)?.voided).toBe(false);

    const plain = parsed({ transactions: txNode(txId) });
    plain.setTransactionSimplefinId(txId, null);
    plain.setTransactionStatementGuid(txId, null);
    expect(plain.transaction(txId)?.simplefinId).toBeNull();
    plain.deleteTransaction(txId);
    expect(plain.transaction(txId)).toBeUndefined();
  });

  it("rejects missing split ids, duplicate ids and unknown targets", () => {
    const doc = parsed();
    const txId = guid("20");
    const splitA = guid("21");
    const splitB = guid("22");
    const base = {
      currency: USD,
      datePosted: "2026-01-01 00:00:00 +0000",
      dateEntered: "2026-01-01 00:00:00 +0000",
      description: "x",
      splits: [
        {
          accountGuid: BANK,
          value: money(1n),
          memo: "m",
          action: "a",
          quantity: money(1n),
          reconcileState: "c",
          lotGuid: "lot",
        },
        { accountGuid: INCOME, value: money(-1n) },
      ],
    };
    expect(() =>
      doc.postTransaction(base, {
        transaction: txId,
        splits: [splitA, undefined as unknown as ReturnType<typeof guidFrom>],
      }),
    ).toThrow(/missing split id/);
    expect(
      doc.postTransaction(base, { transaction: txId, splits: [splitA, splitB] }),
    ).toMatchObject({
      num: "",
      splits: expect.arrayContaining([
        expect.objectContaining({ memo: "m", action: "a", lotGuid: "lot" }),
      ]),
    });
    expect(() => doc.setSplitReconcileState(txId, "nope", "n")).toThrow(GncXmlError);
    expect(() => doc.setTransactionDocLink("nope", "x")).toThrow(GncXmlError);
    expect(() => doc.voidTransaction("nope", "why", "2026-01-01")).toThrow(GncXmlError);
  });

  it("voids/unvoids crafted transactions and preserves split slots", () => {
    const txId = "a".repeat(32);
    const s1 = "b".repeat(32);
    const s2 = "c".repeat(32);
    const crafted = parsed({
      transactions: `<gnc:transaction version="2.0.0">
<trn:id type="guid">${txId}</trn:id>
<trn:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></trn:currency>
<trn:date-posted><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-posted>
<trn:date-entered><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-entered>
<trn:description>D</trn:description>
<trn:slots><slot><slot:key>notes</slot:key><slot:value type="string">hello</slot:value></slot></trn:slots>
<trn:splits>
${splitNode(s1, "100/100", BANK, `<split:slots><slot><slot:key>void-former-value</slot:key><slot:value type="numeric">1/1</slot:value></slot></split:slots>`)}
${splitNode(s2, "-100/100", INCOME)}
</trn:splits>
</gnc:transaction>`,
    });
    crafted.voidTransaction(txId, "mistake", "2026-01-03 00:00:00 +0000");
    expect(crafted.transaction(txId)?.voided).toBe(true);
    crafted.unvoidTransaction(txId);
    expect(crafted.transaction(txId)?.voided).toBe(false);
    expect(crafted.transaction(txId)?.splits[0]?.value).toEqual(money(100n, 100n));

    // A voided transaction missing former value slots: unvoid restores nothing.
    const missingFormer = parsed({
      transactions: `<gnc:transaction version="2.0.0">
<trn:id type="guid">${txId}</trn:id>
<trn:date-posted><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-posted>
<trn:date-entered><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-entered>
<trn:description>D</trn:description>
<trn:slots><slot><slot:key>void-time</slot:key><slot:value type="string">2026-01-03 00:00:00 +0000</slot:value></slot><slot><slot:key>void-former-value</slot:key><slot:value type="string">x</slot:value></slot></trn:slots>
<trn:splits>${splitNode(s1, "100/100")}${splitNode(s2, "-100/100", INCOME)}</trn:splits>
</gnc:transaction>`,
    });
    missingFormer.unvoidTransaction(txId);
    expect(missingFormer.transaction(txId)?.voided).toBe(false);

    // A split with a malformed numeric slot (no value node) survives unvoid.
    const malformedSlot = parsed({
      transactions: `<gnc:transaction version="2.0.0">
<trn:id type="guid">${txId}</trn:id>
<trn:slots><slot><slot:key>void-time</slot:key><slot:value type="string">t</slot:value></slot></trn:slots>
<trn:splits>${splitNode(s1, "100/100", BANK, `<split:slots><slot><slot:key>void-former-value</slot:key></slot><slot><slot:key>void-former-amount</slot:key><slot:value type="numeric">1/1</slot:value></slot></split:slots>`)}${splitNode(s2, "-100/100", INCOME)}</trn:splits>
</gnc:transaction>`,
    });
    malformedSlot.unvoidTransaction(txId);
    expect(malformedSlot.transaction(txId)?.voided).toBe(false);

    const noSlots = parsed({
      transactions: `<gnc:transaction version="2.0.0">
<trn:id type="guid">${txId}</trn:id>
<trn:slots><slot><slot:key>void-time</slot:key><slot:value type="string">t</slot:value></slot></trn:slots>
<trn:splits>${splitNode(s1, "100/100")}${splitNode(s2, "-100/100", INCOME)}</trn:splits>
</gnc:transaction>`,
    });
    noSlots.unvoidTransaction(txId);
    expect(noSlots.transaction(txId)?.voided).toBe(false);
  });

  it("reverses a transaction with notes, updates reversed-by, and refuses missing currency", () => {
    const txId = "a".repeat(32);
    const withNotes = parsed({
      transactions: `<gnc:transaction version="2.0.0">
<trn:id type="guid">${txId}</trn:id>
<trn:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></trn:currency>
<trn:date-posted><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-posted>
<trn:date-entered><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-entered>
<trn:description>D</trn:description>
<trn:slots><slot><slot:key>notes</slot:key><slot:value type="string">keep</slot:value></slot></trn:slots>
<trn:splits>${splitNode("b".repeat(32), "100/100")}${splitNode("c".repeat(32), "-100/100", INCOME)}</trn:splits>
</gnc:transaction>`,
    });
    const first = withNotes.reverseTransaction(
      txId,
      {},
      {
        transaction: guid("30"),
        splits: [guid("31"), guid("32")],
      },
    );
    expect(first.splits.map((split) => split.value)).toEqual([
      money(-100n, 100n),
      money(100n, 100n),
    ]);
    // Reversing again exercises updating the existing reversed-by slot.
    withNotes.reverseTransaction(
      txId,
      {},
      {
        transaction: guid("33"),
        splits: [guid("34"), guid("35")],
      },
    );
    expect(withNotes.transaction(txId)?.reversedBy).toBe(guid("33"));

    const noCurrency = parsed({
      transactions: `<gnc:transaction version="2.0.0">
<trn:id type="guid">${txId}</trn:id>
<trn:splits>${splitNode("b".repeat(32), "100/100")}${splitNode("c".repeat(32), "-100/100", INCOME)}</trn:splits>
</gnc:transaction>`,
    });
    expect(() =>
      noCurrency.reverseTransaction(
        txId,
        {},
        {
          transaction: guid("36"),
          splits: [guid("37"), guid("38")],
        },
      ),
    ).toThrow(/has no currency/);
  });
});
