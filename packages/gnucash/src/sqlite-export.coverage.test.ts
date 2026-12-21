// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";

import { openSqliteDatabase } from "./sqlite-engine.ts";
import { serializeSqliteBook } from "./sqlite-export.ts";
import { GncXmlDocument } from "./xml-document.ts";

const require = createRequire(import.meta.url);
let wasm: WebAssembly.Module;

beforeAll(async () => {
  wasm = new WebAssembly.Module(
    await readFile(require.resolve("sql.js/dist/sql-wasm.wasm")),
  );
});

const ROOT = "1".repeat(32);
const BANK = "2".repeat(32);
const INCOME = "3".repeat(32);
const BOOK = "0".repeat(32);
const TEMPLATE_ROOT = "4".repeat(32);
const TX1 = "a1".repeat(16);
const TX2 = "a2".repeat(16);
const SP1 = "b1".repeat(16);
const NS =
  'xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:act="http://www.gnucash.org/XML/act" xmlns:book="http://www.gnucash.org/XML/book" xmlns:cmdty="http://www.gnucash.org/XML/cmdty" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:split="http://www.gnucash.org/XML/split" xmlns:slot="http://www.gnucash.org/XML/slot" xmlns:ts="http://www.gnucash.org/XML/ts" xmlns:sx="http://www.gnucash.org/XML/sx" xmlns:recurrence="http://www.gnucash.org/XML/recurrence" xmlns:lot="http://www.gnucash.org/XML/lot" xmlns:bgt="http://www.gnucash.org/XML/bgt" xmlns:price="http://www.gnucash.org/XML/price" xmlns:invoice="http://www.gnucash.org/XML/invoice" xmlns:cust="http://www.gnucash.org/XML/cust" xmlns:vendor="http://www.gnucash.org/XML/vendor" xmlns:employee="http://www.gnucash.org/XML/employee" xmlns:job="http://www.gnucash.org/XML/job" xmlns:entry="http://www.gnucash.org/XML/entry" xmlns:billterm="http://www.gnucash.org/XML/billterm" xmlns:bt-days="http://www.gnucash.org/XML/bt/days" xmlns:bt-prox="http://www.gnucash.org/XML/bt/prox" xmlns:taxtable="http://www.gnucash.org/XML/taxtable" xmlns:tte="http://www.gnucash.org/XML/tte" xmlns:owner="http://www.gnucash.org/XML/owner" xmlns:addr="http://www.gnucash.org/XML/addr"';

class RawXmlDocument extends GncXmlDocument {
  constructor(private readonly raw: string) {
    super();
  }
  override serialize(): string {
    return this.raw;
  }
}

function denseXml(): string {
  return `<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 ${NS}>
<gnc:book version="2.0.0">
<book:id type="guid">${BOOK}</book:id>
<gnc:commodity version="2.0.0"><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id><cmdty:fraction>100</cmdty:fraction><cmdty:get_quotes/></gnc:commodity>
<gnc:commodity version="2.0.0"><cmdty:space>STOCK</cmdty:space><cmdty:id>XYZ</cmdty:id><cmdty:name>XY&amp;Z</cmdty:name><cmdty:xcode>XC</cmdty:xcode><cmdty:fraction>1000</cmdty:fraction><cmdty:get_quotes/><cmdty:quote_source>yahoo</cmdty:quote_source><cmdty:quote_tz>UTC</cmdty:quote_tz></gnc:commodity>
<gnc:commodity version="2.0.0"><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></gnc:commodity>
<gnc:commodity version="2.0.0"><cmdty:space>CURRENCY</cmdty:space></gnc:commodity>
<gnc:commodity version="2.0.0"><cmdty:space>STOCK</cmdty:space><cmdty:id>BADF</cmdty:id><cmdty:fraction>oops</cmdty:fraction></gnc:commodity>
<gnc:commodity version="2.0.0"><cmdty:space>STOCK</cmdty:space><cmdty:id>EMPTYF</cmdty:id><cmdty:fraction/></gnc:commodity>

<gnc:account version="2.0.0"><act:name>Root</act:name><act:id type="guid">${ROOT}</act:id><act:type>ROOT</act:type></gnc:account>
<gnc:account version="2.0.0"><act:name>Skip</act:name></gnc:account>
<gnc:account version="2.0.0">
  <act:name>Bank</act:name><act:id type="guid">${BANK}</act:id><act:type>BANK</act:type>
  <act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity>
  <act:commodity-scu>100</act:commodity-scu><act:parent type="guid">${ROOT}</act:parent>
  <act:lots>
    <gnc:lot version="2.0.0"><lot:id/></gnc:lot>
    <gnc:lot version="2.0.0"><lot:id type="guid">LOT1</lot:id><lot:slots><slot><slot:key>title</slot:key><slot:value type="string">t</slot:value></slot></lot:slots></gnc:lot>
  </act:lots>
  <act:slots>
    <slot><slot:key>placeholder</slot:key></slot>
    <slot><slot:key>hidden</slot:key><slot:value type="string">false</slot:value></slot>
    <slot><slot:key>empty</slot:key></slot>
    <slot><slot:key>frame</slot:key><slot:value type="frame"><slot><slot:key>child</slot:key></slot></slot:value></slot>
    <slot><slot:key>int&amp;&#65;&#x42;</slot:key><slot:value type="integer"></slot:value></slot>
    <slot><slot:key>double-empty</slot:key><slot:value type="double"></slot:value></slot>
    <slot><slot:key>double-val</slot:key><slot:value type="double">1.5</slot:value></slot>
    <slot><slot:key>num-dec</slot:key><slot:value type="numeric">1.25</slot:value></slot>
    <slot><slot:key>num-neg</slot:key><slot:value type="numeric">-1.5</slot:value></slot>
    <slot><slot:key>num-int</slot:key><slot:value type="numeric">12</slot:value></slot>
    <slot><slot:key>str</slot:key><slot:value type="string">&amp; &#65; &#x42;</slot:value></slot>
    <slot><slot:key>guid</slot:key><slot:value type="guid">G1</slot:value></slot>
    <slot><slot:key>ts-raw</slot:key><slot:value type="timespec">2025-01-02 03:04:05 +0000</slot:value></slot>
    <slot><slot:key>gd-raw</slot:key><slot:value type="gdate"><gdate/></slot:value></slot>
    <slot><slot:key>gd-missing</slot:key><slot:value type="gdate">2025-01-03</slot:value></slot>
    <slot><slot:key>list</slot:key><slot:value type="list">
      <slot:value>plain</slot:value>
      <slot:value type="integer">3</slot:value>
      <slot:value type="frame"><slot><slot:key>inner</slot:key><slot:value type="string">v</slot:value></slot></slot:value>
      <slot:value type="list"><slot:value type="string">nested</slot:value></slot:value>
    </slot:value></slot>
    <slot><slot:key>no-type</slot:key><slot:value>defaultstr</slot:value></slot>
  </act:slots>
</gnc:account>
<gnc:account version="2.0.0"><act:name>Bare</act:name><act:id type="guid">${INCOME}</act:id><act:type>BANK</act:type><act:commodity><cmdty:space/></act:commodity></gnc:account>

<gnc:template-transactions version="2.0.0">
  <gnc:account version="2.0.0"><act:name>Template Root</act:name><act:id type="guid">${TEMPLATE_ROOT}</act:id><act:type>ROOT</act:type></gnc:account>
  <gnc:transaction version="2.0.0"><trn:id type="guid">TXT</trn:id><trn:description>Template tx</trn:description></gnc:transaction>
</gnc:template-transactions>

<gnc:transaction version="2.0.0"><trn:description>No id transaction</trn:description></gnc:transaction>
<gnc:transaction version="2.0.0"><trn:id type="guid">${TX1}</trn:id><trn:description>Sparse</trn:description></gnc:transaction>
<gnc:transaction version="2.0.0">
  <trn:id type="guid">${TX2}</trn:id>
  <trn:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></trn:currency>
  <trn:date-posted><ts:date>2026-01-01 10:00:00 +0000</ts:date></trn:date-posted>
  <trn:description>Direct splits</trn:description>
  <trn:split>
    <split:id type="guid">${SP1}</split:id>
    <split:value>0/1</split:value><split:quantity>0/1</split:quantity>
    <split:account type="guid">${INCOME}</split:account>
    <split:slots><slot><slot:key>empty</slot:key></slot></split:slots>
  </trn:split>
</gnc:transaction>

<gnc:pricedb version="1">
  <price><price:id/></price>
  <price><price:id>P1</price:id></price>
</gnc:pricedb>

<gnc:schedxaction version="2.0.0"><sx:id/></gnc:schedxaction>
<gnc:schedxaction version="2.0.0"><sx:id type="guid">SX1</sx:id></gnc:schedxaction>
<gnc:schedxaction version="2.0.0">
  <sx:id type="guid">SX2</sx:id>
  <sx:start><gdate>2026-01-01</gdate></sx:start>
  <sx:last><gdate>2026-01-02</gdate></sx:last>
  <sx:end><gdate>2026-12-31</gdate></sx:end>
  <sx:num-occur>3</sx:num-occur><sx:rem-occur>2</sx:rem-occur>
  <sx:templ-acct type="guid">TA</sx:templ-acct>
  <sx:schedule><gnc:recurrence/></sx:schedule>
</gnc:schedxaction>

<gnc:budget version="2.0.0"><bgt:id/></gnc:budget>
<gnc:budget version="2.0.0"><bgt:id type="guid">B1</bgt:id><bgt:name>B1</bgt:name></gnc:budget>
<gnc:budget version="2.0.0">
  <bgt:id type="guid">B2</bgt:id><bgt:name>B2</bgt:name><bgt:num-periods>2</bgt:num-periods>
  <bgt:recurrence><recurrence:mult>1</recurrence:mult><recurrence:period_type>month</recurrence:period_type></bgt:recurrence>
  <bgt:slots>
    <slot><slot:key>not-hex</slot:key><slot:value type="frame"/></slot>
    <slot><slot:key>${BANK}</slot:key></slot>
    <slot><slot:key>${INCOME}</slot:key><slot:value type="string">notframe</slot:value></slot>
    <slot><slot:key>${ROOT}</slot:key><slot:value type="frame">
      <slot><slot:key>abc</slot:key><slot:value type="numeric">1/1</slot:value></slot>
      <slot><slot:key>0</slot:key></slot>
      <slot><slot:key>1</slot:key><slot:value type="string">x</slot:value></slot>
      <slot><slot:key>2</slot:key><slot:value type="numeric">5.5</slot:value></slot>
    </slot:value></slot>
  </bgt:slots>
</gnc:budget>

<gnc:GncBillTerm version="2.0.0"><billterm:name>NoGuid</billterm:name></gnc:GncBillTerm>
<gnc:GncBillTerm version="2.0.0"><billterm:guid type="guid">BT1</billterm:guid><billterm:name>Sparse</billterm:name></gnc:GncBillTerm>
<gnc:GncBillTerm version="2.0.0"><billterm:guid type="guid">BT2</billterm:guid><billterm:name>DiscDays</billterm:name><billterm:invisible>1</billterm:invisible><billterm:days><bt-days:disc-days>5</bt-days:disc-days><bt-days:discount>2/1</bt-days:discount></billterm:days></gnc:GncBillTerm>
<gnc:GncBillTerm version="2.0.0"><billterm:guid type="guid">BT3</billterm:guid><billterm:name>DueDays</billterm:name><billterm:days><bt-days:due-days>10</bt-days:due-days></billterm:days></gnc:GncBillTerm>
<gnc:GncBillTerm version="2.0.0"><billterm:guid type="guid">BT4</billterm:guid><billterm:name>ProxDisc</billterm:name><billterm:proximo><bt-prox:disc-day>4</bt-prox:disc-day></billterm:proximo></gnc:GncBillTerm>
<gnc:GncBillTerm version="2.0.0"><billterm:guid type="guid">BT5</billterm:guid><billterm:name>ProxDue</billterm:name><billterm:proximo><bt-prox:due-day>15</bt-prox:due-day></billterm:proximo></gnc:GncBillTerm>

<gnc:GncCustomer version="2.0.0"><cust:name>NoGuid</cust:name></gnc:GncCustomer>
<gnc:GncCustomer version="2.0.0"><cust:guid type="guid">C1</cust:guid><cust:name>C1</cust:name><cust:active>0</cust:active><cust:taxincluded>NO</cust:taxincluded></gnc:GncCustomer>
<gnc:GncCustomer version="2.0.0"><cust:guid type="guid">C2</cust:guid><cust:name>C2</cust:name><cust:active>1</cust:active><cust:taxincluded>BOGUS</cust:taxincluded><cust:discount>1/1</cust:discount><cust:credit>2/1</cust:credit><cust:addr><addr:name>Addr</addr:name></cust:addr><cust:shipaddr><addr:name>Ship</addr:name><addr:email>s@x</addr:email></cust:shipaddr></gnc:GncCustomer>

<gnc:GncVendor version="2.0.0"><vendor:name>NoGuid</vendor:name></gnc:GncVendor>
<gnc:GncVendor version="2.0.0"><vendor:guid type="guid">V1</vendor:guid><vendor:name>V1</vendor:name><vendor:active>0</vendor:active><vendor:taxincluded>NO</vendor:taxincluded></gnc:GncVendor>
<gnc:GncVendor version="2.0.0"><vendor:guid type="guid">V2</vendor:guid><vendor:name>V2</vendor:name><vendor:taxincluded>BOGUS</vendor:taxincluded><vendor:addr><addr:name>VAddr</addr:name></vendor:addr></gnc:GncVendor>

<gnc:GncEmployee version="2.0.0"><employee:username>NoGuid</employee:username></gnc:GncEmployee>
<gnc:GncEmployee version="2.0.0"><employee:guid type="guid">E1</employee:guid><employee:username>E1</employee:username><employee:active>0</employee:active></gnc:GncEmployee>
<gnc:GncEmployee version="2.0.0"><employee:guid type="guid">E2</employee:guid><employee:username>E2</employee:username><employee:language>fr</employee:language><employee:acl>full</employee:acl><employee:active>1</employee:active><employee:workday>7/1</employee:workday><employee:rate>20/1</employee:rate><employee:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></employee:currency><employee:ccard type="guid">CC</employee:ccard><employee:addr><addr:name>A</addr:name></employee:addr></gnc:GncEmployee>

<gnc:GncJob version="2.0.0"><job:name>NoGuid</job:name></gnc:GncJob>
<gnc:GncJob version="2.0.0"><job:guid type="guid">J1</job:guid><job:name>J1</job:name><job:active>0</job:active></gnc:GncJob>
<gnc:GncJob version="2.0.0"><job:guid type="guid">J2</job:guid><job:name>J2</job:name><job:owner><owner:type>gncOther</owner:type></job:owner></gnc:GncJob>
<gnc:GncJob version="2.0.0"><job:guid type="guid">J3</job:guid><job:id>JN</job:id><job:name>J3</job:name><job:active>1</job:active><job:owner><owner:type>gncCustomer</owner:type><owner:id type="guid">JOBC</owner:id></job:owner></gnc:GncJob>

<gnc:GncTaxTable version="2.0.0"><taxtable:name>NoGuid</taxtable:name></gnc:GncTaxTable>
<gnc:GncTaxTable version="2.0.0"><taxtable:guid type="guid">TT1</taxtable:guid><taxtable:name>TT1</taxtable:name></gnc:GncTaxTable>
<gnc:GncTaxTable version="2.0.0"><taxtable:guid type="guid">TT2</taxtable:guid><taxtable:name>TT2</taxtable:name><taxtable:invisible>1</taxtable:invisible>
  <taxtable:entries>
    <gnc:GncTaxTableEntry><tte:amount>1/1</tte:amount></gnc:GncTaxTableEntry>
    <gnc:GncTaxTableEntry><tte:acct type="guid">${INCOME}</tte:acct><tte:amount>1/1</tte:amount></gnc:GncTaxTableEntry>
    <gnc:GncTaxTableEntry><tte:acct type="guid">${INCOME}</tte:acct><tte:amount>2/1</tte:amount><tte:type>VALUE</tte:type></gnc:GncTaxTableEntry>
  </taxtable:entries>
</gnc:GncTaxTable>

<gnc:GncInvoice version="2.0.0"><invoice:id>NoGuid</invoice:id></gnc:GncInvoice>
<gnc:GncInvoice version="2.0.0"><invoice:guid type="guid">I1</invoice:guid><invoice:id>I1</invoice:id><invoice:active>0</invoice:active></gnc:GncInvoice>
<gnc:GncInvoice version="2.0.0">
  <invoice:guid type="guid">I2</invoice:guid><invoice:id>I2</invoice:id>
  <invoice:owner><owner:type>gncCustomer</owner:type><owner:id type="guid">C1</owner:id></invoice:owner>
  <invoice:billto><owner:type>gncVendor</owner:type><owner:id type="guid">V1</owner:id></invoice:billto>
  <invoice:terms type="guid">TERM1</invoice:terms>
  <invoice:opened><ts:date>2026-01-01 00:00:00 +0000</ts:date></invoice:opened>
  <invoice:posted/>
  <invoice:billing_id>BID</invoice:billing_id>
  <invoice:posttxn type="guid">PTX</invoice:posttxn>
  <invoice:postlot type="guid">PLOT</invoice:postlot>
  <invoice:postacc type="guid">PACC</invoice:postacc>
</gnc:GncInvoice>

<gnc:GncOrder version="2.0.0"><order:id>NoGuid</order:id></gnc:GncOrder>
<gnc:GncOrder version="2.0.0"><order:guid type="guid">O1</order:guid><order:id>O1</order:id><order:active>0</order:active></gnc:GncOrder>
<gnc:GncOrder version="2.0.0">
  <order:guid type="guid">O2</order:guid><order:id>O2</order:id><order:notes>n</order:notes><order:reference>r</order:reference><order:active>1</order:active>
  <order:owner><owner:type>gncCustomer</owner:type><owner:id type="guid">C1</owner:id></order:owner>
  <order:opened><ts:date>2026-01-01 00:00:00 +0000</ts:date></order:opened>
  <order:closed><ts:date>2026-02-01 00:00:00 +0000</ts:date></order:closed>
</gnc:GncOrder>

<gnc:GncEntry version="2.0.0"><entry:description>NoGuid</entry:description></gnc:GncEntry>
<gnc:GncEntry version="2.0.0"><entry:guid type="guid">E-ORPHAN</entry:guid><entry:description>orphan</entry:description></gnc:GncEntry>
<gnc:GncEntry version="2.0.0"><entry:guid type="guid">E1</entry:guid><entry:invoice type="guid">I1</entry:invoice><entry:i-acct type="guid">${INCOME}</entry:i-acct><entry:date><ts:date>2026-01-01 00:00:00 +0000</ts:date></entry:date></gnc:GncEntry>
<gnc:GncEntry version="2.0.0">
  <entry:guid type="guid">E2</entry:guid><entry:bill type="guid">I2</entry:bill><entry:b-acct type="guid">${BANK}</entry:b-acct>
  <entry:date><ts:date>2026-03-03 00:00:00 +0000</ts:date></entry:date>
  <entry:entered><ts:date>2026-03-04 00:00:00 +0000</ts:date></entry:entered>
  <entry:description>D</entry:description><entry:action>A</entry:action><entry:notes>N</entry:notes>
  <entry:qty>2/1</entry:qty><entry:i-price>3/1</entry:i-price><entry:i-discount>1/100</entry:i-discount>
  <entry:b-price>4/1</entry:b-price><entry:i-disc-type>AMOUNT</entry:i-disc-type><entry:i-disc-how>POSTTAX</entry:i-disc-how>
  <entry:i-taxable>1</entry:i-taxable><entry:i-taxincluded>true</entry:i-taxincluded>
  <entry:b-taxable>y</entry:b-taxable><entry:b-taxincluded>1</entry:b-taxincluded><entry:billable>1</entry:billable>
  <entry:b-pay>CASH</entry:b-pay>
  <entry:billto><owner:type>gncCustomer</owner:type><owner:id type="guid">C1</owner:id></entry:billto>
  <entry:order type="guid">O1</entry:order>
</gnc:GncEntry>
</gnc:book>
</gnc-v2>`;
}

describe("sqlite export coverage edge cases", () => {
  it("exports sparse and malformed fields for every GnuCash table", async () => {
    const doc = GncXmlDocument.parse(denseXml());
    const bytes = await serializeSqliteBook(doc, wasm);
    const db = await openSqliteDatabase(bytes, wasm);
    try {
      const commodities = db.all("SELECT * FROM commodities ORDER BY guid");
      const xyz = commodities.find((row) => row.mnemonic === "XYZ");
      expect(xyz).toMatchObject({
        namespace: "STOCK",
        fullname: "XY&Z",
        cusip: "XC",
        fraction: 1000n,
        quote_flag: 1n,
        quote_source: "yahoo",
        quote_tz: "UTC",
      });
      expect(commodities.find((row) => row.mnemonic === "USD")).toMatchObject({
        quote_source: "currency",
        fullname: null,
      });
      expect(commodities.find((row) => row.mnemonic === "BADF")?.fraction).toBe(100n);
      expect(commodities.find((row) => row.mnemonic === "EMPTYF")?.fraction).toBe(0n);
      expect(commodities.filter((row) => row.mnemonic === "USD")).toHaveLength(1);
      expect(commodities.some((row) => row.mnemonic === "")).toBe(false);

      const accounts = db.all("SELECT * FROM accounts");
      expect(accounts).toHaveLength(4); // book accounts + template account
      expect(accounts.find((row) => row.guid === INCOME)).toMatchObject({
        commodity_guid: null,
        commodity_scu: 0n,
        placeholder: 0n,
        hidden: 0n,
      });
      expect(accounts.some((row) => row.guid === "Skip")).toBe(false);

      const slots = db.all("SELECT * FROM slots");
      const byName = (name: string) => slots.find((row) => row.name === name);
      expect(byName("int&AB")).toMatchObject({ slot_type: 1n, int64_val: 0n });
      expect(byName("double-empty")).toMatchObject({ slot_type: 2n, double_val: 0 });
      expect(byName("num-dec")).toMatchObject({
        numeric_val_num: 125n,
        numeric_val_denom: 100n,
      });
      expect(byName("num-neg")).toMatchObject({
        numeric_val_num: -15n,
        numeric_val_denom: 10n,
      });
      expect(byName("num-int")).toMatchObject({
        numeric_val_num: 12n,
        numeric_val_denom: 1n,
      });
      expect(byName("str")?.string_val).toBe("& A B");
      expect(byName("ts-raw")?.timespec_val).toBe("2025-01-02 03:04:05");
      expect(byName("gd-raw")?.gdate_val).toBe("");
      expect(byName("gd-missing")?.gdate_val).toBe("20250103");
      expect(slots.some((row) => row.name === "list/")).toBe(true);
      expect(
        slots.filter((row) => String(row.name).startsWith("list/")).length,
      ).toBeGreaterThanOrEqual(4);

      const transactions = db.all("SELECT * FROM transactions");
      expect(transactions).toHaveLength(3); // book TX1, TX2, template TXT
      expect(transactions.find((row) => row.guid === TX1)).toMatchObject({
        currency_guid: "",
        post_date: null,
        enter_date: null,
      });
      expect(transactions.find((row) => row.guid === TX2)?.enter_date).toBe(
        "2026-01-01 10:00:00",
      );
      const split = db.all("SELECT * FROM splits")[0];
      expect(split).toMatchObject({
        guid: SP1,
        tx_guid: TX2,
        account_guid: INCOME,
        reconcile_state: "n",
        reconcile_date: "1970-01-01 00:00:00",
        value_num: 0n,
        value_denom: 1n,
        quantity_num: 0n,
        quantity_denom: 1n,
        lot_guid: null,
      });
      expect(db.all("SELECT * FROM lots")).toEqual([
        expect.objectContaining({ guid: "LOT1", account_guid: BANK }),
      ]);

      const prices = db.all("SELECT * FROM prices");
      expect(prices).toEqual([
        expect.objectContaining({
          guid: "P1",
          commodity_guid: "",
          currency_guid: "",
          date: "",
          source: null,
          type: null,
          value_num: 0n,
          value_denom: 1n,
        }),
      ]);

      const sx = db.all("SELECT * FROM schedxactions");
      expect(sx.find((row) => row.guid === "SX1")).toMatchObject({
        name: null,
        enabled: 0n,
        start_date: null,
        template_act_guid: "",
      });
      expect(sx.find((row) => row.guid === "SX2")).toMatchObject({
        start_date: "20260101",
        end_date: "20261231",
        last_occur: "20260102",
        num_occur: 3n,
        rem_occur: 2n,
        template_act_guid: "TA",
      });
      const recurrences = db.all("SELECT * FROM recurrences");
      expect(recurrences).toContainEqual(
        expect.objectContaining({
          obj_guid: "SX2",
          recurrence_mult: 1n,
          recurrence_period_type: "once",
          recurrence_period_start: "19700101",
          recurrence_weekend_adjust: "none",
        }),
      );

      const budgets = db.all("SELECT * FROM budgets");
      expect(budgets.find((row) => row.guid === "B1")).toMatchObject({
        description: null,
        num_periods: 0n,
      });
      expect(budgets.find((row) => row.guid === "B2")?.num_periods).toBe(2n);
      expect(db.all("SELECT * FROM budget_amounts")).toEqual([
        expect.objectContaining({
          budget_guid: "B2",
          account_guid: ROOT,
          period_num: 2n,
          amount_num: 55n,
          amount_denom: 10n,
        }),
      ]);

      const terms = db.all("SELECT * FROM billterms");
      expect(terms.find((row) => row.guid === "BT1")).toMatchObject({
        type: "GNC_TERM_TYPE_DAYS",
        duedays: null,
        discountdays: null,
        discount_num: 0n,
        cutoff: 0n,
      });
      expect(terms.find((row) => row.guid === "BT2")).toMatchObject({
        invisible: 1n,
        duedays: null,
        discountdays: 5n,
        discount_num: 2n,
        discount_denom: 1n,
      });
      expect(terms.find((row) => row.guid === "BT3")).toMatchObject({
        duedays: 10n,
        discountdays: null,
      });
      expect(terms.find((row) => row.guid === "BT4")).toMatchObject({
        type: "GNC_TERM_TYPE_PROXIMO",
        duedays: null,
        discountdays: 4n,
      });
      expect(terms.find((row) => row.guid === "BT5")).toMatchObject({
        type: "GNC_TERM_TYPE_PROXIMO",
        duedays: 15n,
        discountdays: null,
      });

      const customers = db.all("SELECT * FROM customers");
      expect(customers.find((row) => row.guid === "C1")).toMatchObject({
        active: 0n,
        tax_included: 2n,
        addr_name: "",
        discount_num: 0n,
        discount_denom: 1n,
        credit_num: 0n,
        credit_denom: 1n,
      });
      expect(customers.find((row) => row.guid === "C2")).toMatchObject({
        active: 1n,
        tax_included: 3n,
        addr_name: "Addr",
        shipaddr_email: "s@x",
        discount_num: 1n,
        credit_num: 2n,
      });

      const vendors = db.all("SELECT * FROM vendors");
      expect(vendors.find((row) => row.guid === "V1")).toMatchObject({
        active: 0n,
        tax_inc: "NO",
        addr_name: "",
      });
      expect(vendors.find((row) => row.guid === "V2")).toMatchObject({
        active: 1n,
        tax_inc: "YES",
        addr_name: "VAddr",
      });

      const employees = db.all("SELECT * FROM employees");
      expect(employees.find((row) => row.guid === "E1")).toMatchObject({
        language: "en",
        acl: "all",
        active: 0n,
        workday_num: 8n,
        workday_denom: 1n,
        rate_num: 0n,
        rate_denom: 1n,
        ccard_guid: null,
      });
      expect(employees.find((row) => row.guid === "E2")).toMatchObject({
        language: "fr",
        acl: "full",
        active: 1n,
        ccard_guid: "CC",
      });

      const jobs = db.all("SELECT * FROM jobs");
      expect(jobs.find((row) => row.guid === "J1")).toMatchObject({
        active: 0n,
        owner_type: null,
        owner_guid: null,
      });
      expect(jobs.find((row) => row.guid === "J2")).toMatchObject({
        active: 1n,
        owner_type: null,
        owner_guid: null,
      });
      expect(jobs.find((row) => row.guid === "J3")).toMatchObject({
        owner_type: 2n,
        owner_guid: "JOBC",
      });

      const taxtables = db.all("SELECT * FROM taxtables");
      expect(taxtables.find((row) => row.guid === "TT1")).toMatchObject({
        refcount: 0n,
        invisible: 0n,
      });
      expect(taxtables.find((row) => row.guid === "TT2")?.invisible).toBe(1n);
      const taxEntries = db.all("SELECT * FROM taxtable_entries");
      expect(taxEntries).toHaveLength(2);
      expect(taxEntries.map((row) => row.type).sort()).toEqual([1n, 2n]);

      const invoices = db.all("SELECT * FROM invoices");
      expect(invoices.find((row) => row.guid === "I1")).toMatchObject({
        active: 0n,
        date_opened: null,
        date_posted: null,
        owner_type: null,
        owner_guid: null,
        currency: "",
        charge_amt_num: 0n,
        charge_amt_denom: 1n,
      });
      expect(invoices.find((row) => row.guid === "I2")).toMatchObject({
        active: 1n,
        date_posted: "",
        owner_type: 2n,
        owner_guid: "C1",
        billto_type: 4n,
        billto_guid: "V1",
        terms: "TERM1",
        billing_id: "BID",
        post_txn: "PTX",
        post_lot: "PLOT",
        post_acc: "PACC",
      });

      const entries = db.all("SELECT * FROM entries");
      expect(entries).toHaveLength(2);
      expect(entries.find((row) => row.guid === "E1")).toMatchObject({
        invoice: "I1",
        bill: null,
        date: "2026-01-01 00:00:00",
        date_entered: null,
        quantity_num: 0n,
        i_price_num: 0n,
        i_price_denom: 1n,
        i_discount_num: 0n,
        i_discount_denom: 1n,
        i_disc_type: "PERCENT",
        i_disc_how: "PRETAX",
        i_taxable: 0n,
        i_taxincluded: 0n,
        b_price_num: 0n,
        b_price_denom: 1n,
        b_paytype: 0n,
      });
      expect(entries.find((row) => row.guid === "E2")).toMatchObject({
        invoice: null,
        bill: "I2",
        date: "2026-03-03 00:00:00",
        date_entered: "2026-03-04 00:00:00",
        quantity_num: 2n,
        i_price_num: 3n,
        i_discount_num: 1n,
        i_discount_denom: 100n,
        b_price_num: 4n,
        i_disc_type: "AMOUNT",
        i_disc_how: "POSTTAX",
        i_taxable: 1n,
        i_taxincluded: 1n,
        b_taxable: 1n,
        b_taxincluded: 1n,
        billable: 1n,
        b_paytype: 1n,
        billto_type: 2n,
        billto_guid: "C1",
        order_guid: "O1",
      });

      const orders = db.all("SELECT * FROM orders");
      expect(orders.find((row) => row.guid === "O1")).toMatchObject({
        active: 0n,
        date_opened: "1970-01-01 00:00:00",
        date_closed: "1970-01-01 00:00:00",
        owner_type: 2n,
        owner_guid: "",
      });
      expect(orders.find((row) => row.guid === "O2")).toMatchObject({
        active: 1n,
        date_opened: "2026-01-01 00:00:00",
        date_closed: "2026-02-01 00:00:00",
        owner_type: 2n,
        owner_guid: "C1",
      });
    } finally {
      db.close();
    }
  });

  it("rejects malformed books and unknown slot types", async () => {
    const unknownSlot = GncXmlDocument.parse(
      `<?xml version="1.0"?><gnc-v2 ${NS}><gnc:book version="2.0.0"><book:id type="guid">${BOOK}</book:id>
      <gnc:account version="2.0.0"><act:name>Root</act:name><act:id type="guid">${ROOT}</act:id><act:type>ROOT</act:type>
      <act:slots><slot><slot:key>x</slot:key><slot:value type="weird">1</slot:value></slot></act:slots></gnc:account></gnc:book></gnc-v2>`,
    );
    await expect(serializeSqliteBook(unknownSlot, wasm)).rejects.toThrow(
      /unknown KVP slot type/,
    );

    const noId = GncXmlDocument.parse(
      `<?xml version="1.0"?><gnc-v2 ${NS}><gnc:book version="2.0.0">
      <gnc:account version="2.0.0"><act:name>Root</act:name><act:id type="guid">${ROOT}</act:id><act:type>ROOT</act:type></gnc:account>
      </gnc:book></gnc-v2>`,
    );
    await expect(serializeSqliteBook(noId, wasm)).rejects.toThrow(/book has no id/);

    const noRoot = GncXmlDocument.parse(
      `<?xml version="1.0"?><gnc-v2 ${NS}><gnc:book version="2.0.0"><book:id type="guid">${BOOK}</book:id>
      <gnc:account version="2.0.0"><act:name>Bank</act:name><act:id type="guid">${BANK}</act:id><act:type>BANK</act:type></gnc:account>
      </gnc:book></gnc-v2>`,
    );
    await expect(serializeSqliteBook(noRoot, wasm)).rejects.toThrow(
      /book has no ROOT account/,
    );

    await expect(
      serializeSqliteBook(new RawXmlDocument("<gnc-v2></gnc-v2>"), wasm),
    ).rejects.toThrow(/no gnc:book/);
  });

  it("exports raw malformed XML with missing transaction, split and commodity fields", async () => {
    const malformed = `<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 ${NS}><gnc:book version="2.0.0">
<book:id type="guid">${BOOK}</book:id>
<gnc:commodity version="2.0.0"><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id><cmdty:fraction/></gnc:commodity>
<gnc:account version="2.0.0"><act:name>Root</act:name><act:id type="guid">${ROOT}</act:id><act:type>ROOT</act:type></gnc:account>
<gnc:account version="2.0.0"><act:name>A</act:name><act:id type="guid">${BANK}</act:id><act:type>BANK</act:type><act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>ZZZ</cmdty:id></act:commodity></gnc:account>
<gnc:account version="2.0.0"><act:name>B</act:name><act:id type="guid">${INCOME}</act:id><act:type>BANK</act:type><act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>ZZZ</cmdty:id></act:commodity></gnc:account>
<gnc:transaction version="2.0.0"><trn:description>No id</trn:description></gnc:transaction>
<gnc:transaction version="2.0.0"><trn:id type="guid">TX</trn:id>
  <trn:splits>
    <trn:split><split:id/></trn:split>
    <trn:split><split:id>SP</split:id></trn:split>
    <trn:split><split:id>SP2</split:id><split:lot/></trn:split>
    <trn:split><split:id>SP3</split:id><split:lot guid="LG"/></trn:split>
  </trn:splits>
</gnc:transaction>
<gnc:schedxaction version="2.0.0"><sx:id>SX</sx:id><sx:schedule>
  <gnc:recurrence><recurrence:start/></gnc:recurrence>
  <gnc:recurrence><recurrence:start><gdate/></recurrence:start></gnc:recurrence>
</sx:schedule></gnc:schedxaction>
<gnc:GncCustomer version="2.0.0"><cust:guid>C</cust:guid><cust:name>A&#66; &#x43;</cust:name></gnc:GncCustomer>
<gnc:GncTaxTable version="2.0.0"><taxtable:guid>TT</taxtable:guid><taxtable:name>T</taxtable:name>
  <taxtable:entries><gnc:GncTaxTableEntry><tte:acct type="guid">${INCOME}</tte:acct></gnc:GncTaxTableEntry></taxtable:entries>
</gnc:GncTaxTable>
</gnc:book></gnc-v2>`;
    const bytes = await serializeSqliteBook(new RawXmlDocument(malformed), wasm);
    const db = await openSqliteDatabase(bytes, wasm);
    try {
      expect(
        db.all("SELECT * FROM commodities WHERE mnemonic = 'USD'")[0],
      ).toMatchObject({
        fraction: 100n,
      });
      expect(db.all("SELECT * FROM commodities WHERE mnemonic = 'ZZZ'")).toHaveLength(
        1,
      );
      expect(db.all("SELECT * FROM transactions")).toHaveLength(1);
      const splits = db.all("SELECT * FROM splits ORDER BY guid");
      expect(splits.find((row) => row.guid === "SP")).toMatchObject({
        account_guid: "",
        value_num: 0n,
        value_denom: 1n,
        quantity_num: 0n,
        quantity_denom: 1n,
        reconcile_state: "n",
        lot_guid: null,
      });
      expect(splits.find((row) => row.guid === "SP2")?.lot_guid).toBeNull();
      expect(splits.find((row) => row.guid === "SP3")?.lot_guid).toBe("LG");
      expect(db.all("SELECT * FROM customers")[0]).toMatchObject({
        name: "AB C",
        tax_included: 3n,
      });
      expect(db.all("SELECT * FROM recurrences")).toEqual([
        expect.objectContaining({ obj_guid: "SX" }),
        expect.objectContaining({ obj_guid: "SX" }),
      ]);
      expect(db.all("SELECT * FROM taxtable_entries")[0]).toMatchObject({
        account: INCOME,
        amount_num: 0n,
        amount_denom: 1n,
        type: 2n,
      });
    } finally {
      db.close();
    }
  });

  it("fails cleanly on an entry missing its required date", async () => {
    const missingDate = `<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 ${NS}><gnc:book version="2.0.0">
<book:id type="guid">${BOOK}</book:id>
<gnc:account version="2.0.0"><act:name>Root</act:name><act:id type="guid">${ROOT}</act:id><act:type>ROOT</act:type></gnc:account>
<gnc:GncInvoice version="2.0.0"><invoice:guid>I</invoice:guid><invoice:id>I</invoice:id></gnc:GncInvoice>
<gnc:GncEntry version="2.0.0"><entry:guid>E</entry:guid><entry:invoice>I</entry:invoice><entry:i-acct type="guid">${INCOME}</entry:i-acct></gnc:GncEntry>
</gnc:book></gnc-v2>`;
    await expect(
      serializeSqliteBook(new RawXmlDocument(missingDate), wasm),
    ).rejects.toThrow(/GncEntry "E" is missing its required date/);
  });
});
