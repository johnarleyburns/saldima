// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Exports a live {@linkcode GncXmlDocument} as a real GnuCash SQLite book
 * (`sqlite3://` backend), the inverse of `sqlite-book.ts`'s reader.
 *
 * It works from the serialized XML tree rather than the columnar tables so
 * that every business object, lot, scheduled transaction, budget and KVP
 * slot GnuCash wrote survives into the SQLite tables. Table names, column
 * order and table versions mirror the schema `sqlite-book.ts` reads and
 * `fixtures/books/sqlite-fidelity.sqlite.gnucash` was written with. The
 * output is exercised through `openSqliteDatabase` + `gnucashSqliteToXml`
 * in tests, so it is guaranteed to round-trip through this project's own
 * SQLite reader and can be opened by desktop GnuCash.
 */

import {
  BookFormatError,
  children,
  findNode,
  first,
  parseXml,
  text,
  type XmlNode,
} from "./book-file.ts";
import {
  createSqliteWriter,
  type SqliteValue,
  type SqliteWriter,
} from "./sqlite-engine.ts";
import type { GncXmlDocument } from "./xml-document.ts";

const SCHEMA_SQL = `
CREATE TABLE accounts(guid text(32) PRIMARY KEY NOT NULL, name text(2048) NOT NULL, account_type text(2048) NOT NULL, commodity_guid text(32), commodity_scu integer NOT NULL, non_std_scu integer NOT NULL, parent_guid text(32), code text(2048), description text(2048), hidden integer, placeholder integer);
CREATE TABLE billterms(guid text(32) PRIMARY KEY NOT NULL, name text(2048) NOT NULL, description text(2048) NOT NULL, refcount integer NOT NULL, invisible integer NOT NULL, parent text(32), type text(2048) NOT NULL, duedays integer, discountdays integer, discount_num bigint, discount_denom bigint, cutoff integer);
CREATE TABLE books(guid text(32) PRIMARY KEY NOT NULL, root_account_guid text(32) NOT NULL, root_template_guid text(32) NOT NULL);
CREATE TABLE budget_amounts(id integer PRIMARY KEY AUTOINCREMENT NOT NULL, budget_guid text(32) NOT NULL, account_guid text(32) NOT NULL, period_num integer NOT NULL, amount_num bigint NOT NULL, amount_denom bigint NOT NULL);
CREATE TABLE budgets(guid text(32) PRIMARY KEY NOT NULL, name text(2048) NOT NULL, description text(2048), num_periods integer NOT NULL);
CREATE TABLE commodities(guid text(32) PRIMARY KEY NOT NULL, namespace text(2048) NOT NULL, mnemonic text(2048) NOT NULL, fullname text(2048), cusip text(2048), fraction integer NOT NULL, quote_flag integer NOT NULL, quote_source text(2048), quote_tz text(2048));
CREATE TABLE customers(guid text(32) PRIMARY KEY NOT NULL, name text(2048) NOT NULL, id text(2048) NOT NULL, notes text(2048) NOT NULL, active integer NOT NULL, discount_num bigint NOT NULL, discount_denom bigint NOT NULL, credit_num bigint NOT NULL, credit_denom bigint NOT NULL, currency text(32) NOT NULL, tax_override integer NOT NULL, addr_name text(1024), addr_addr1 text(1024), addr_addr2 text(1024), addr_addr3 text(1024), addr_addr4 text(1024), addr_phone text(128), addr_fax text(128), addr_email text(256), shipaddr_name text(1024), shipaddr_addr1 text(1024), shipaddr_addr2 text(1024), shipaddr_addr3 text(1024), shipaddr_addr4 text(1024), shipaddr_phone text(128), shipaddr_fax text(128), shipaddr_email text(256), terms text(32), tax_included integer, taxtable text(32));
CREATE TABLE employees(guid text(32) PRIMARY KEY NOT NULL, username text(2048) NOT NULL, id text(2048) NOT NULL, language text(2048) NOT NULL, acl text(2048) NOT NULL, active integer NOT NULL, currency text(32) NOT NULL, ccard_guid text(32), workday_num bigint NOT NULL, workday_denom bigint NOT NULL, rate_num bigint NOT NULL, rate_denom bigint NOT NULL, addr_name text(1024), addr_addr1 text(1024), addr_addr2 text(1024), addr_addr3 text(1024), addr_addr4 text(1024), addr_phone text(128), addr_fax text(128), addr_email text(256));
CREATE TABLE entries(guid text(32) PRIMARY KEY NOT NULL, date text(19) NOT NULL, date_entered text(19), description text(2048), action text(2048), notes text(2048), quantity_num bigint, quantity_denom bigint, i_acct text(32), i_price_num bigint, i_price_denom bigint, i_discount_num bigint, i_discount_denom bigint, invoice text(32), i_disc_type text(2048), i_disc_how text(2048), i_taxable integer, i_taxincluded integer, i_taxtable text(32), b_acct text(32), b_price_num bigint, b_price_denom bigint, bill text(32), b_taxable integer, b_taxincluded integer, b_taxtable text(32), b_paytype integer, billable integer, billto_type integer, billto_guid text(32), order_guid text(32));
CREATE TABLE gnclock ( Hostname varchar(255), PID int );
CREATE TABLE invoices(guid text(32) PRIMARY KEY NOT NULL, id text(2048) NOT NULL, date_opened text(19), date_posted text(19), notes text(2048) NOT NULL, active integer NOT NULL, currency text(32) NOT NULL, owner_type integer, owner_guid text(32), terms text(32), billing_id text(2048), post_txn text(32), post_lot text(32), post_acc text(32), billto_type integer, billto_guid text(32), charge_amt_num bigint, charge_amt_denom bigint);
CREATE TABLE jobs(guid text(32) PRIMARY KEY NOT NULL, id text(2048) NOT NULL, name text(2048) NOT NULL, reference text(2048) NOT NULL, active integer NOT NULL, owner_type integer, owner_guid text(32));
CREATE TABLE lots(guid text(32) PRIMARY KEY NOT NULL, account_guid text(32), is_closed integer NOT NULL);
CREATE TABLE orders(guid text(32) PRIMARY KEY NOT NULL, id text(2048) NOT NULL, notes text(2048) NOT NULL, reference text(2048) NOT NULL, active integer NOT NULL, date_opened text(19) NOT NULL, date_closed text(19) NOT NULL, owner_type integer NOT NULL, owner_guid text(32) NOT NULL);
CREATE TABLE prices(guid text(32) PRIMARY KEY NOT NULL, commodity_guid text(32) NOT NULL, currency_guid text(32) NOT NULL, date text(19) NOT NULL, source text(2048), type text(2048), value_num bigint NOT NULL, value_denom bigint NOT NULL);
CREATE TABLE recurrences(id integer PRIMARY KEY AUTOINCREMENT NOT NULL, obj_guid text(32) NOT NULL, recurrence_mult integer NOT NULL, recurrence_period_type text(2048) NOT NULL, recurrence_period_start text(8) NOT NULL, recurrence_weekend_adjust text(2048) NOT NULL);
CREATE TABLE schedxactions(guid text(32) PRIMARY KEY NOT NULL, name text(2048), enabled integer NOT NULL, start_date text(8), end_date text(8), last_occur text(8), num_occur integer NOT NULL, rem_occur integer NOT NULL, auto_create integer NOT NULL, auto_notify integer NOT NULL, adv_creation integer NOT NULL, adv_notify integer NOT NULL, instance_count integer NOT NULL, template_act_guid text(32) NOT NULL);
CREATE TABLE slots(id integer PRIMARY KEY AUTOINCREMENT NOT NULL, obj_guid text(32) NOT NULL, name text(4096) NOT NULL, slot_type integer NOT NULL, int64_val bigint, string_val text(4096), double_val float8, timespec_val text(19), guid_val text(32), numeric_val_num bigint, numeric_val_denom bigint, gdate_val text(8));
CREATE TABLE splits(guid text(32) PRIMARY KEY NOT NULL, tx_guid text(32) NOT NULL, account_guid text(32) NOT NULL, memo text(2048) NOT NULL, action text(2048) NOT NULL, reconcile_state text(1) NOT NULL, reconcile_date text(19), value_num bigint NOT NULL, value_denom bigint NOT NULL, quantity_num bigint NOT NULL, quantity_denom bigint NOT NULL, lot_guid text(32));
CREATE TABLE taxtable_entries(id integer PRIMARY KEY AUTOINCREMENT NOT NULL, taxtable text(32) NOT NULL, account text(32) NOT NULL, amount_num bigint NOT NULL, amount_denom bigint NOT NULL, type integer NOT NULL);
CREATE TABLE taxtables(guid text(32) PRIMARY KEY NOT NULL, name text(50) NOT NULL, refcount bigint NOT NULL, invisible integer NOT NULL, parent text(32));
CREATE TABLE transactions(guid text(32) PRIMARY KEY NOT NULL, currency_guid text(32) NOT NULL, num text(2048) NOT NULL, post_date text(19), enter_date text(19), description text(2048));
CREATE TABLE vendors(guid text(32) PRIMARY KEY NOT NULL, name text(2048) NOT NULL, id text(2048) NOT NULL, notes text(2048) NOT NULL, currency text(32) NOT NULL, active integer NOT NULL, tax_override integer NOT NULL, addr_name text(1024), addr_addr1 text(1024), addr_addr2 text(1024), addr_addr3 text(1024), addr_addr4 text(1024), addr_phone text(128), addr_fax text(128), addr_email text(256), terms text(32), tax_inc text(2048), tax_table text(32));
CREATE TABLE versions(table_name text(50) PRIMARY KEY NOT NULL, table_version integer NOT NULL);
`;

const TABLE_VERSIONS: ReadonlyArray<readonly [string, number]> = [
  ["Gnucash", 5000005],
  ["Gnucash-Resave", 19920],
  ["books", 1],
  ["commodities", 1],
  ["accounts", 1],
  ["budgets", 1],
  ["budget_amounts", 1],
  ["prices", 3],
  ["transactions", 4],
  ["splits", 5],
  ["slots", 4],
  ["recurrences", 2],
  ["schedxactions", 1],
  ["lots", 2],
  ["billterms", 2],
  ["customers", 2],
  ["employees", 2],
  ["entries", 4],
  ["invoices", 4],
  ["jobs", 1],
  ["orders", 1],
  ["taxtables", 2],
  ["taxtable_entries", 3],
  ["vendors", 1],
];

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

function decode(raw: string): string {
  return raw.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (match, body) => {
    if (match in ENTITIES) return ENTITIES[match] as string;
    if (body.startsWith("#x") || body.startsWith("#X")) {
      return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    }
    if (body.startsWith("#")) {
      return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    }
    return match;
  });
}

function childText(node: XmlNode | undefined, tag: string): string {
  return node ? decode(text(first(node, tag))) : "";
}

function childTextOrNull(node: XmlNode | undefined, tag: string): string | null {
  if (!node) return null;
  const child = first(node, tag);
  return child ? decode(text(child)) : null;
}

function nestedText(node: XmlNode | undefined, outer: string, inner: string): string {
  if (!node) return "";
  const wrapper = first(node, outer);
  return wrapper ? decode(text(first(wrapper, inner))) : "";
}

function guidAttr(node: XmlNode | undefined): string | null {
  if (!node) return null;
  const value = node.attributes.guid || decode(text(node));
  return value || null;
}

function childGuid(node: XmlNode | undefined, tag: string): string | null {
  return guidAttr(node ? first(node, tag) : undefined);
}

function timestamp(raw: string): string {
  const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/.exec(raw);
  return match ? (match[1] as string) : raw;
}

function timestampOf(node: XmlNode | undefined, outer: string, inner = "date"): string {
  return timestamp(nestedText(node, outer, inner));
}

function gdateCompact(raw: string): string {
  return raw.replaceAll("-", "");
}

function childGdate(node: XmlNode | undefined, tag: string): string | null {
  if (!node) return null;
  const wrapper = first(node, tag);
  if (!wrapper) return null;
  const inner = first(wrapper, "gdate");
  const raw = inner ? decode(text(inner)) : "";
  return raw ? gdateCompact(raw) : null;
}

function rationalParts(raw: string | null | undefined): [bigint, bigint] {
  const value = (raw ?? "").trim();
  if (!value) return [0n, 1n];
  const slash = value.indexOf("/");
  if (slash !== -1) {
    return [BigInt(value.slice(0, slash)), BigInt(value.slice(slash + 1))];
  }
  // A decimal outside the usual n/d form.
  const [whole = "0", fraction = ""] = value.split(".");
  const denom = 10n ** BigInt(fraction.length);
  const sign = whole.startsWith("-") ? -1n : 1n;
  const digits = whole.replace("-", "") || "0";
  return [sign * (BigInt(digits) * denom + BigInt(fraction || "0")), denom];
}

function childRational(
  node: XmlNode | undefined,
  tag: string,
): [bigint, bigint] | null {
  if (!node) return null;
  const child = first(node, tag);
  return child ? rationalParts(decode(text(child))) : null;
}

function intOf(raw: string | null | undefined, fallback = 0): number {
  const value = Number((raw ?? "").trim() || String(fallback));
  return Number.isFinite(value) ? value : fallback;
}

function flagOf(raw: string | null | undefined, trueValue: string): number {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === trueValue || value === "1" || value === "y" || value === "true")
    return 1;
  return 0;
}

const OWNER_TYPES: Readonly<Record<string, number>> = {
  gncCustomer: 2,
  gncJob: 3,
  gncVendor: 4,
  gncEmployee: 5,
};

const TAX_INCLUDED_CODES: Readonly<Record<string, number>> = {
  YES: 1,
  NO: 2,
  USEGLOBAL: 3,
};

const PAYMENT_TYPES: Readonly<Record<string, number>> = { CASH: 1, CARD: 2 };

const SLOT_TYPES: Readonly<Record<string, number>> = {
  integer: 1,
  double: 2,
  numeric: 3,
  string: 4,
  guid: 5,
  timespec: 6,
  list: 8,
  frame: 9,
  gdate: 10,
};

const EPOCH = "1970-01-01 00:00:00";

class SqliteBookBuilder {
  private readonly db: SqliteWriter;
  private syntheticCounter = 1;
  private readonly commodities = new Map<string, string>(); // "space:id" -> guid
  private readonly accountGuids = new Set<string>();

  constructor(db: SqliteWriter) {
    this.db = db;
  }

  private syntheticGuid(): string {
    const suffix = this.syntheticCounter.toString(16).padStart(30, "0");
    this.syntheticCounter += 1;
    return `fa${suffix}`;
  }

  private insert(
    table: string,
    columns: readonly string[],
    values: readonly SqliteValue[],
  ): void {
    this.db.run(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      values,
    );
  }

  private commodityFor(space: string, id: string): string {
    const key = `${space}:${id}`;
    const existing = this.commodities.get(key);
    if (existing) return existing;
    const guid = this.syntheticGuid();
    this.commodities.set(key, guid);
    this.insert(
      "commodities",
      [
        "guid",
        "namespace",
        "mnemonic",
        "fullname",
        "cusip",
        "fraction",
        "quote_flag",
        "quote_source",
        "quote_tz",
      ],
      [guid, space, id, null, null, 100, 0, null, null],
    );
    return guid;
  }

  private commodityRefGuid(parent: XmlNode | undefined, tag: string): string | null {
    if (!parent) return null;
    const ref = first(parent, tag);
    if (!ref) return null;
    const space = childText(ref, "space").trim();
    const id = childText(ref, "id").trim();
    if (!space || !id) return null;
    return this.commodityFor(space, id);
  }

  private slotRow(
    ownerGuid: string,
    path: string,
    type: number,
    fields: {
      int64?: bigint;
      string?: string;
      double?: number;
      timespec?: string;
      guid?: string;
      numericNum?: bigint;
      numericDenom?: bigint;
      gdate?: string;
    },
  ): void {
    this.insert(
      "slots",
      [
        "obj_guid",
        "name",
        "slot_type",
        "int64_val",
        "string_val",
        "double_val",
        "timespec_val",
        "guid_val",
        "numeric_val_num",
        "numeric_val_denom",
        "gdate_val",
      ],
      [
        ownerGuid,
        path,
        type,
        fields.int64 ?? 0n,
        fields.string ?? null,
        fields.double ?? null,
        fields.timespec ?? EPOCH,
        fields.guid ?? null,
        fields.numericNum ?? 0n,
        fields.numericDenom ?? 1n,
        fields.gdate ?? null,
      ],
    );
  }

  private writeSlotValue(ownerGuid: string, path: string, valueNode: XmlNode): void {
    const typeName = valueNode.attributes.type || "string";
    const type = SLOT_TYPES[typeName];
    if (type === undefined) {
      throw new Error(`unknown KVP slot type "${typeName}" during SQLite export`);
    }
    if (typeName === "frame" || typeName === "list") {
      const synthetic = this.syntheticGuid();
      this.slotRow(ownerGuid, path, type, { guid: synthetic });
      if (typeName === "frame") {
        for (const childSlot of children(valueNode, "slot")) {
          const key = childText(childSlot, "key");
          const childValue = first(childSlot, "value");
          if (!childValue) continue;
          this.writeSlotValue(synthetic, `${path}/${key}`, childValue);
        }
      } else {
        for (const item of children(valueNode, "value")) {
          // Every list item shares the parent's `<path>/` name; nested
          // containers add their own key after that marker.
          this.writeListItem(synthetic, `${path}/`, item);
        }
      }
      return;
    }
    const raw = decode(text(valueNode));
    switch (typeName) {
      case "integer":
        this.slotRow(ownerGuid, path, type, { int64: BigInt(raw || "0") });
        break;
      case "double":
        this.slotRow(ownerGuid, path, type, { double: Number(raw || "0") });
        break;
      case "numeric": {
        const [num, denom] = rationalParts(raw);
        this.slotRow(ownerGuid, path, type, {
          numericNum: num,
          numericDenom: denom,
        });
        break;
      }
      case "string":
        this.slotRow(ownerGuid, path, type, { string: raw });
        break;
      case "guid":
        this.slotRow(ownerGuid, path, type, { guid: raw });
        break;
      case "timespec": {
        const inner = first(valueNode, "date");
        const date = inner ? decode(text(inner)) : raw;
        this.slotRow(ownerGuid, path, type, { timespec: timestamp(date) });
        break;
      }
      case "gdate": {
        const inner = first(valueNode, "gdate");
        const date = inner ? decode(text(inner)) : raw;
        this.slotRow(ownerGuid, path, type, { gdate: gdateCompact(date) });
        break;
      }
      default:
        throw new Error(`unsupported KVP slot type "${typeName}"`);
    }
  }

  private writeListItem(ownerGuid: string, path: string, valueNode: XmlNode): void {
    const typeName = valueNode.attributes.type || "string";
    if (typeName === "frame" || typeName === "list") {
      this.writeSlotValue(ownerGuid, path, valueNode);
      return;
    }
    // A scalar list item needs the same wrapping shape as a normal value.
    const wrapper: XmlNode = {
      name: "slot:value",
      attributes: valueNode.attributes,
      children: valueNode.children,
      text: valueNode.text,
    };
    this.writeSlotValue(ownerGuid, path, wrapper);
  }

  private writeSlots(ownerGuid: string, slotsNode: XmlNode | undefined): void {
    if (!slotsNode) return;
    for (const slot of children(slotsNode, "slot")) {
      const key = childText(slot, "key");
      const value = first(slot, "value");
      if (!value) continue;
      this.writeSlotValue(ownerGuid, key, value);
    }
  }

  private booleanSlot(slotsNode: XmlNode | undefined, key: string): boolean {
    if (!slotsNode) return false;
    for (const slot of children(slotsNode, "slot")) {
      if (childText(slot, "key") !== key) continue;
      const value = first(slot, "value");
      return value ? decode(text(value)).trim().toLowerCase() === "true" : false;
    }
    return false;
  }

  export(book: XmlNode): void {
    const bookGuid = childText(book, "id");
    if (!bookGuid) throw new Error("book has no id");
    this.insertBooks(bookGuid, book);
    const templateNode = first(book, "template-transactions");
    const templateAccounts = templateNode ? children(templateNode, "account") : [];
    const bookAccounts = children(book, "account");
    this.writeCommodities(book);
    this.writeAccounts(bookAccounts, false, templateAccounts);
    this.writeAccounts(templateAccounts, true, templateAccounts);
    this.writeSlots(bookGuid, first(book, "slots"));
    this.writePrices(book);
    this.writeTransactions(book, templateNode);
    this.writeLots(bookAccounts);
    this.writeScheduled(book);
    this.writeBudgets(book);
    this.writeBusiness(book);
  }

  private insertBooks(bookGuid: string, book: XmlNode): void {
    const bookAccounts = children(book, "account");
    const rootAccount = bookAccounts.find(
      (account) => childText(account, "type") === "ROOT",
    );
    if (!rootAccount) throw new Error("book has no ROOT account");
    const rootGuid = childText(rootAccount, "id");
    const templateNode = first(book, "template-transactions");
    const templateAccounts = templateNode ? children(templateNode, "account") : [];
    const templateRoot = templateAccounts.find(
      (account) => childText(account, "type") === "ROOT",
    );
    let templateGuid: string;
    if (templateRoot) {
      templateGuid = childText(templateRoot, "id");
    } else {
      templateGuid = this.syntheticGuid();
      this.insert(
        "accounts",
        [
          "guid",
          "name",
          "account_type",
          "commodity_guid",
          "commodity_scu",
          "non_std_scu",
          "parent_guid",
          "code",
          "description",
          "hidden",
          "placeholder",
        ],
        [templateGuid, "Template Root", "ROOT", null, 0, 0, null, "", "", 0, 0],
      );
    }
    this.insert(
      "books",
      ["guid", "root_account_guid", "root_template_guid"],
      [bookGuid, rootGuid, templateGuid],
    );
  }

  private writeCommodities(book: XmlNode): void {
    // Register XML commodities in document order. Currency XML nodes often
    // omit name/fraction (desktop resolves those from its built-in table);
    // the XML reader ignores those fields for currencies anyway.
    for (const commodity of children(book, "commodity")) {
      const space = childText(commodity, "space");
      const id = childText(commodity, "id");
      if (!space || !id) continue;
      const key = `${space}:${id}`;
      if (this.commodities.has(key)) continue;
      const guid = this.syntheticGuid();
      this.commodities.set(key, guid);
      const currency = space === "CURRENCY";
      const name = childTextOrNull(commodity, "name");
      const xcode = childTextOrNull(commodity, "xcode");
      const fractionRaw = childTextOrNull(commodity, "fraction");
      const fraction = fractionRaw !== null ? intOf(fractionRaw, 100) : 100;
      const quoted = first(commodity, "get_quotes") !== undefined;
      const quoteSource = childTextOrNull(commodity, "quote_source");
      const quoteTz = childTextOrNull(commodity, "quote_tz");
      this.insert(
        "commodities",
        [
          "guid",
          "namespace",
          "mnemonic",
          "fullname",
          "cusip",
          "fraction",
          "quote_flag",
          "quote_source",
          "quote_tz",
        ],
        [
          guid,
          space,
          id,
          currency ? null : name,
          currency ? null : xcode,
          fraction,
          quoted ? 1 : 0,
          quoteSource ?? (quoted && currency ? "currency" : null),
          quoteTz && quoteTz !== "" ? quoteTz : null,
        ],
      );
    }
  }

  private writeAccounts(
    accountNodes: readonly XmlNode[],
    _template: boolean,
    _templateAccounts: readonly XmlNode[],
  ): void {
    for (const accountNode of accountNodes) {
      const guid = childText(accountNode, "id");
      if (!guid) continue;
      this.accountGuids.add(guid);
      const slots = first(accountNode, "slots");
      const placeholder = this.booleanSlot(slots, "placeholder");
      const hidden = this.booleanSlot(slots, "hidden");
      const commodityGuid = this.commodityRefGuid(accountNode, "commodity");
      const scuRaw = childTextOrNull(accountNode, "commodity-scu");
      const scu = scuRaw !== null ? intOf(scuRaw, 0) : 0;
      const nonStd = first(accountNode, "non-standard-scu") !== undefined ? 1 : 0;
      this.insert(
        "accounts",
        [
          "guid",
          "name",
          "account_type",
          "commodity_guid",
          "commodity_scu",
          "non_std_scu",
          "parent_guid",
          "code",
          "description",
          "hidden",
          "placeholder",
        ],
        [
          guid,
          childText(accountNode, "name"),
          childText(accountNode, "type"),
          commodityGuid,
          scu,
          nonStd,
          childGuid(accountNode, "parent"),
          childText(accountNode, "code"),
          childText(accountNode, "description"),
          hidden ? 1 : 0,
          placeholder ? 1 : 0,
        ],
      );
      this.writeSlots(guid, slots);
    }
  }

  private writeTransactions(book: XmlNode, templateNode: XmlNode | undefined): void {
    for (const container of [book, templateNode]) {
      if (!container) continue;
      for (const transaction of children(container, "transaction")) {
        const guid = childText(transaction, "id");
        if (!guid) continue;
        const currencyGuid = this.commodityRefGuid(transaction, "currency") ?? "";
        const postDate = timestampOf(transaction, "date-posted", "date");
        const enterDate = timestampOf(transaction, "date-entered", "date") || postDate;
        this.insert(
          "transactions",
          ["guid", "currency_guid", "num", "post_date", "enter_date", "description"],
          [
            guid,
            currencyGuid,
            childText(transaction, "num"),
            postDate || null,
            enterDate || null,
            childText(transaction, "description"),
          ],
        );
        this.writeSlots(guid, first(transaction, "slots"));
        const splitContainer = first(transaction, "splits");
        const splits = children(splitContainer ?? transaction, "split");
        for (const split of splits) {
          const splitGuid = childText(split, "id");
          if (!splitGuid) continue;
          const accountGuid = childGuid(split, "account") ?? "";
          const value = childRational(split, "value") ?? [0n, 1n];
          const quantity = childRational(split, "quantity") ?? value;
          const reconcileDate = timestampOf(split, "reconcile-date", "date");
          this.insert(
            "splits",
            [
              "guid",
              "tx_guid",
              "account_guid",
              "memo",
              "action",
              "reconcile_state",
              "reconcile_date",
              "value_num",
              "value_denom",
              "quantity_num",
              "quantity_denom",
              "lot_guid",
            ],
            [
              splitGuid,
              guid,
              accountGuid,
              childText(split, "memo"),
              childText(split, "action"),
              childText(split, "reconciled-state") || "n",
              reconcileDate || EPOCH,
              value[0],
              value[1],
              quantity[0],
              quantity[1],
              childGuid(split, "lot"),
            ],
          );
          this.writeSlots(splitGuid, first(split, "slots"));
        }
      }
    }
  }

  private writeLots(accountNodes: readonly XmlNode[]): void {
    for (const accountNode of accountNodes) {
      const guid = childText(accountNode, "id");
      if (!guid) continue;
      const lotsNode = first(accountNode, "lots");
      if (!lotsNode) continue;
      for (const lot of children(lotsNode, "lot")) {
        const lotGuid = childText(lot, "id");
        if (!lotGuid) continue;
        this.insert("lots", ["guid", "account_guid", "is_closed"], [lotGuid, guid, -1]);
        this.writeSlots(lotGuid, first(lot, "slots"));
      }
    }
  }

  private writePrices(book: XmlNode): void {
    const pricedb = first(book, "pricedb");
    if (!pricedb) return;
    for (const price of children(pricedb, "price")) {
      const guid = childText(price, "id");
      if (!guid) continue;
      const commodityGuid = this.commodityRefGuid(price, "commodity") ?? "";
      const currencyGuid = this.commodityRefGuid(price, "currency") ?? "";
      const value = childRational(price, "value") ?? [0n, 1n];
      this.insert(
        "prices",
        [
          "guid",
          "commodity_guid",
          "currency_guid",
          "date",
          "source",
          "type",
          "value_num",
          "value_denom",
        ],
        [
          guid,
          commodityGuid,
          currencyGuid,
          timestampOf(price, "time", "date"),
          childTextOrNull(price, "source"),
          childTextOrNull(price, "type"),
          value[0],
          value[1],
        ],
      );
    }
  }

  private writeRecurrence(ownerGuid: string, recurrenceNode: XmlNode): void {
    const mult = intOf(childText(recurrenceNode, "mult"), 1);
    const periodType = childText(recurrenceNode, "period_type") || "once";
    const start =
      childGdate(recurrenceNode, "start")?.replaceAll("-", "") ?? "19700101";
    const adjust = childText(recurrenceNode, "weekend_adj") || "none";
    this.insert(
      "recurrences",
      [
        "obj_guid",
        "recurrence_mult",
        "recurrence_period_type",
        "recurrence_period_start",
        "recurrence_weekend_adjust",
      ],
      [ownerGuid, mult, periodType, start, adjust],
    );
  }

  private writeScheduled(book: XmlNode): void {
    for (const sx of children(book, "schedxaction")) {
      const guid = childText(sx, "id");
      if (!guid) continue;
      const flag = (tag: string): number => (childText(sx, tag) === "y" ? 1 : 0);
      const start = childGdate(sx, "start");
      const last = childGdate(sx, "last");
      const end = childGdate(sx, "end");
      const numOccur =
        childTextOrNull(sx, "num-occur") !== null
          ? intOf(childText(sx, "num-occur"))
          : 0;
      const remOccur =
        childTextOrNull(sx, "rem-occur") !== null
          ? intOf(childText(sx, "rem-occur"))
          : 0;
      this.insert(
        "schedxactions",
        [
          "guid",
          "name",
          "enabled",
          "start_date",
          "end_date",
          "last_occur",
          "num_occur",
          "rem_occur",
          "auto_create",
          "auto_notify",
          "adv_creation",
          "adv_notify",
          "instance_count",
          "template_act_guid",
        ],
        [
          guid,
          childTextOrNull(sx, "name"),
          flag("enabled"),
          start,
          end,
          last,
          numOccur,
          remOccur,
          flag("autoCreate"),
          flag("autoCreateNotify"),
          intOf(childText(sx, "advanceCreateDays")),
          intOf(childText(sx, "advanceRemindDays")),
          intOf(childText(sx, "instanceCount")),
          childGuid(sx, "templ-acct") ?? "",
        ],
      );
      const schedule = first(sx, "schedule");
      if (schedule) {
        for (const recurrence of children(schedule, "recurrence")) {
          this.writeRecurrence(guid, recurrence);
        }
      }
      this.writeSlots(guid, first(sx, "slots"));
    }
  }

  private writeBudgets(book: XmlNode): void {
    for (const budget of children(book, "budget")) {
      const guid = childText(budget, "id");
      if (!guid) continue;
      this.insert(
        "budgets",
        ["guid", "name", "description", "num_periods"],
        [
          guid,
          childText(budget, "name"),
          childTextOrNull(budget, "description"),
          intOf(childText(budget, "num-periods"), 0),
        ],
      );
      const recurrence = first(budget, "recurrence");
      if (recurrence) this.writeRecurrence(guid, recurrence);
      const slots = first(budget, "slots");
      this.writeSlots(guid, slots);
      // GnuCash's SQL backend mirrors each account frame's numeric period
      // entries into `budget_amounts` in addition to retaining the KVP rows.
      if (slots) {
        for (const slot of children(slots, "slot")) {
          const accountGuid = childText(slot, "key");
          if (!/^[0-9a-fA-F]{32}$/.test(accountGuid)) continue;
          const frameValue = first(slot, "value");
          if (!frameValue || frameValue.attributes.type !== "frame") continue;
          for (const periodSlot of children(frameValue, "slot")) {
            const periodKey = childText(periodSlot, "key");
            if (!/^\d+$/.test(periodKey)) continue;
            const periodValue = first(periodSlot, "value");
            if (!periodValue || periodValue.attributes.type !== "numeric") continue;
            const [num, denom] = rationalParts(decode(text(periodValue)));
            this.insert(
              "budget_amounts",
              [
                "budget_guid",
                "account_guid",
                "period_num",
                "amount_num",
                "amount_denom",
              ],
              [guid, accountGuid, Number(periodKey), num, denom],
            );
          }
        }
      }
    }
  }

  private writeBusiness(book: XmlNode): void {
    this.writeBillTerms(book);
    this.writeCustomers(book);
    this.writeVendors(book);
    this.writeEmployees(book);
    this.writeJobs(book);
    this.writeTaxTables(book);
    this.writeInvoices(book);
    this.writeEntries(book);
    this.writeOrders(book);
  }

  private writeBillTerms(book: XmlNode): void {
    for (const term of children(book, "GncBillTerm")) {
      const guid = childText(term, "guid");
      if (!guid) continue;
      const days = first(term, "days");
      const proximo = first(term, "proximo");
      const type = proximo
        ? "GNC_TERM_TYPE_PROXIMO"
        : days
          ? "GNC_TERM_TYPE_DAYS"
          : "GNC_TERM_TYPE_DAYS";
      const dueDays = days
        ? childTextOrNull(days, "due-days") !== null
          ? intOf(childText(days, "due-days"))
          : null
        : proximo
          ? childTextOrNull(proximo, "due-day") !== null
            ? intOf(childText(proximo, "due-day"))
            : null
          : null;
      const discDays = days
        ? childTextOrNull(days, "disc-days") !== null
          ? intOf(childText(days, "disc-days"))
          : null
        : proximo
          ? childTextOrNull(proximo, "disc-day") !== null
            ? intOf(childText(proximo, "disc-day"))
            : null
          : null;
      const discountSource = days
        ? first(days, "discount")
        : proximo
          ? first(proximo, "discount")
          : undefined;
      const [discNum, discDenom] = discountSource
        ? rationalParts(decode(text(discountSource)))
        : [0n, 1n];
      const cutoff = proximo ? intOf(childText(proximo, "cutoff-day")) : 0;
      this.insert(
        "billterms",
        [
          "guid",
          "name",
          "description",
          "refcount",
          "invisible",
          "parent",
          "type",
          "duedays",
          "discountdays",
          "discount_num",
          "discount_denom",
          "cutoff",
        ],
        [
          guid,
          childText(term, "name"),
          childText(term, "desc"),
          intOf(childText(term, "refcount")),
          childText(term, "invisible") === "1" ? 1 : 0,
          childGuid(term, "parent"),
          type,
          dueDays,
          discDays,
          discNum,
          discDenom,
          cutoff,
        ],
      );
      this.writeSlots(guid, first(term, "slots"));
    }
  }

  private writeAddressFields(
    prefix: string,
    address: XmlNode | undefined,
  ): Record<string, string | null> {
    const fields: Record<string, string | null> = {};
    for (const field of [
      "name",
      "addr1",
      "addr2",
      "addr3",
      "addr4",
      "phone",
      "fax",
      "email",
    ]) {
      fields[`${prefix}_${field}`] = address ? childText(address, field) || "" : "";
    }
    return fields;
  }

  private writeCustomers(book: XmlNode): void {
    for (const customer of children(book, "GncCustomer")) {
      const guid = childText(customer, "guid");
      if (!guid) continue;
      const currencyGuid = this.commodityRefGuid(customer, "currency") ?? "";
      const address = first(customer, "addr");
      const ship = first(customer, "shipaddr");
      const addrFields = this.writeAddressFields("addr", address);
      const shipFields = this.writeAddressFields("shipaddr", ship);
      const [discNum, discDenom] = childRational(customer, "discount") ?? [0n, 1n];
      const [creditNum, creditDenom] = childRational(customer, "credit") ?? [0n, 1n];
      const taxIncludedText = childText(customer, "taxincluded") || "USEGLOBAL";
      const taxIncluded = TAX_INCLUDED_CODES[taxIncludedText] ?? 3;
      this.insert(
        "customers",
        [
          "guid",
          "name",
          "id",
          "notes",
          "active",
          "discount_num",
          "discount_denom",
          "credit_num",
          "credit_denom",
          "currency",
          "tax_override",
          "addr_name",
          "addr_addr1",
          "addr_addr2",
          "addr_addr3",
          "addr_addr4",
          "addr_phone",
          "addr_fax",
          "addr_email",
          "shipaddr_name",
          "shipaddr_addr1",
          "shipaddr_addr2",
          "shipaddr_addr3",
          "shipaddr_addr4",
          "shipaddr_phone",
          "shipaddr_fax",
          "shipaddr_email",
          "terms",
          "tax_included",
          "taxtable",
        ],
        [
          guid,
          childText(customer, "name"),
          childText(customer, "id"),
          childText(customer, "notes"),
          childText(customer, "active") === "0" ? 0 : 1,
          discNum,
          discDenom,
          creditNum,
          creditDenom,
          currencyGuid,
          intOf(childText(customer, "use-tt")),
          ...Object.values(addrFields),
          ...Object.values(shipFields),
          childGuid(customer, "terms"),
          taxIncluded,
          childGuid(customer, "taxtable"),
        ],
      );
      this.writeSlots(guid, first(customer, "slots"));
    }
  }

  private writeVendors(book: XmlNode): void {
    for (const vendor of children(book, "GncVendor")) {
      const guid = childText(vendor, "guid");
      if (!guid) continue;
      const currencyGuid = this.commodityRefGuid(vendor, "currency") ?? "";
      const address = first(vendor, "addr");
      const addrFields = this.writeAddressFields("addr", address);
      const taxIncRaw = childText(vendor, "taxincluded");
      const taxInc = taxIncRaw in TAX_INCLUDED_CODES ? taxIncRaw : "YES";
      this.insert(
        "vendors",
        [
          "guid",
          "name",
          "id",
          "notes",
          "currency",
          "active",
          "tax_override",
          "addr_name",
          "addr_addr1",
          "addr_addr2",
          "addr_addr3",
          "addr_addr4",
          "addr_phone",
          "addr_fax",
          "addr_email",
          "terms",
          "tax_inc",
          "tax_table",
        ],
        [
          guid,
          childText(vendor, "name"),
          childText(vendor, "id"),
          childText(vendor, "notes"),
          currencyGuid,
          childText(vendor, "active") === "0" ? 0 : 1,
          intOf(childText(vendor, "use-tt")),
          ...Object.values(addrFields),
          childGuid(vendor, "terms"),
          taxInc,
          childGuid(vendor, "taxtable"),
        ],
      );
      this.writeSlots(guid, first(vendor, "slots"));
    }
  }

  private writeEmployees(book: XmlNode): void {
    for (const employee of children(book, "GncEmployee")) {
      const guid = childText(employee, "guid");
      if (!guid) continue;
      const currencyGuid = this.commodityRefGuid(employee, "currency") ?? "";
      const address = first(employee, "addr");
      const addrFields = this.writeAddressFields("addr", address);
      const [workNum, workDenom] = childRational(employee, "workday") ?? [8n, 1n];
      const [rateNum, rateDenom] = childRational(employee, "rate") ?? [0n, 1n];
      this.insert(
        "employees",
        [
          "guid",
          "username",
          "id",
          "language",
          "acl",
          "active",
          "currency",
          "ccard_guid",
          "workday_num",
          "workday_denom",
          "rate_num",
          "rate_denom",
          "addr_name",
          "addr_addr1",
          "addr_addr2",
          "addr_addr3",
          "addr_addr4",
          "addr_phone",
          "addr_fax",
          "addr_email",
        ],
        [
          guid,
          childText(employee, "username"),
          childText(employee, "id"),
          childText(employee, "language") || "en",
          childText(employee, "acl") || "all",
          childText(employee, "active") === "0" ? 0 : 1,
          currencyGuid,
          childGuid(employee, "ccard"),
          workNum,
          workDenom,
          rateNum,
          rateDenom,
          ...Object.values(addrFields),
        ],
      );
      this.writeSlots(guid, first(employee, "slots"));
    }
  }

  private ownerColumns(owner: XmlNode | undefined): {
    type: number | null;
    guid: string | null;
  } {
    if (!owner) return { type: null, guid: null };
    const typeName = childText(owner, "type");
    const type = OWNER_TYPES[typeName] ?? null;
    const guid = childGuid(owner, "id");
    return { type, guid };
  }

  private writeJobs(book: XmlNode): void {
    for (const job of children(book, "GncJob")) {
      const guid = childText(job, "guid");
      if (!guid) continue;
      const owner = this.ownerColumns(first(job, "owner"));
      this.insert(
        "jobs",
        ["guid", "id", "name", "reference", "active", "owner_type", "owner_guid"],
        [
          guid,
          childText(job, "id"),
          childText(job, "name"),
          childText(job, "reference"),
          childText(job, "active") === "0" ? 0 : 1,
          owner.type,
          owner.guid,
        ],
      );
      this.writeSlots(guid, first(job, "slots"));
    }
  }

  private writeTaxTables(book: XmlNode): void {
    for (const table of children(book, "GncTaxTable")) {
      const guid = childText(table, "guid");
      if (!guid) continue;
      this.insert(
        "taxtables",
        ["guid", "name", "refcount", "invisible", "parent"],
        [
          guid,
          childText(table, "name"),
          BigInt(intOf(childText(table, "refcount"))),
          childText(table, "invisible") === "1" ? 1 : 0,
          childGuid(table, "parent"),
        ],
      );
      const entries = first(table, "entries");
      if (entries) {
        for (const entry of children(entries, "GncTaxTableEntry")) {
          const accountGuid = childGuid(entry, "acct");
          const [num, denom] = childRational(entry, "amount") ?? [0n, 1n];
          const typeName = childText(entry, "type") || "PERCENT";
          if (!accountGuid) continue;
          this.insert(
            "taxtable_entries",
            ["taxtable", "account", "amount_num", "amount_denom", "type"],
            [guid, accountGuid, num, denom, typeName === "VALUE" ? 1 : 2],
          );
        }
      }
      this.writeSlots(guid, first(table, "slots"));
    }
  }

  private writeInvoices(book: XmlNode): void {
    for (const invoice of children(book, "GncInvoice")) {
      const guid = childText(invoice, "guid");
      if (!guid) continue;
      const owner = this.ownerColumns(first(invoice, "owner"));
      const billto = this.ownerColumns(first(invoice, "billto"));
      const currencyGuid = this.commodityRefGuid(invoice, "currency") ?? "";
      const charge = childRational(invoice, "charge-amt") ?? [0n, 1n];
      this.insert(
        "invoices",
        [
          "guid",
          "id",
          "date_opened",
          "date_posted",
          "notes",
          "active",
          "currency",
          "owner_type",
          "owner_guid",
          "terms",
          "billing_id",
          "post_txn",
          "post_lot",
          "post_acc",
          "billto_type",
          "billto_guid",
          "charge_amt_num",
          "charge_amt_denom",
        ],
        [
          guid,
          childText(invoice, "id"),
          timestampOf(invoice, "opened", "date") || null,
          first(invoice, "posted") ? timestampOf(invoice, "posted", "date") : null,
          childText(invoice, "notes"),
          childText(invoice, "active") === "0" ? 0 : 1,
          currencyGuid,
          owner.type,
          owner.guid,
          childGuid(invoice, "terms"),
          childText(invoice, "billing_id"),
          childGuid(invoice, "posttxn"),
          childGuid(invoice, "postlot"),
          childGuid(invoice, "postacc"),
          billto.type,
          billto.guid,
          charge[0],
          charge[1],
        ],
      );
      this.writeSlots(guid, first(invoice, "slots"));
    }
  }

  private writeEntries(book: XmlNode): void {
    for (const entry of children(book, "GncEntry")) {
      const guid = childText(entry, "guid");
      if (!guid) continue;
      const invoiceGuid = childGuid(entry, "invoice");
      const billGuid = childGuid(entry, "bill");
      // Entries attached to nothing are not loaded by desktop GnuCash.
      if (!invoiceGuid && !billGuid) continue;
      const entryDate = timestampOf(entry, "date", "date");
      if (!entryDate) {
        throw new BookFormatError(`GncEntry "${guid}" is missing its required date`);
      }
      const [qtyNum, qtyDenom] = childRational(entry, "qty") ?? [0n, 1n];
      const iPrice = childRational(entry, "i-price");
      const iDiscount = childRational(entry, "i-discount");
      const bPrice = childRational(entry, "b-price");
      const billto = this.ownerColumns(first(entry, "billto"));
      const pay = childText(entry, "b-pay");
      this.insert(
        "entries",
        [
          "guid",
          "date",
          "date_entered",
          "description",
          "action",
          "notes",
          "quantity_num",
          "quantity_denom",
          "i_acct",
          "i_price_num",
          "i_price_denom",
          "i_discount_num",
          "i_discount_denom",
          "invoice",
          "i_disc_type",
          "i_disc_how",
          "i_taxable",
          "i_taxincluded",
          "i_taxtable",
          "b_acct",
          "b_price_num",
          "b_price_denom",
          "bill",
          "b_taxable",
          "b_taxincluded",
          "b_taxtable",
          "b_paytype",
          "billable",
          "billto_type",
          "billto_guid",
          "order_guid",
        ],
        [
          guid,
          entryDate,
          timestampOf(entry, "entered", "date") || null,
          childText(entry, "description"),
          childText(entry, "action"),
          childText(entry, "notes"),
          qtyNum,
          qtyDenom,
          childGuid(entry, "i-acct"),
          iPrice ? iPrice[0] : 0n,
          iPrice ? iPrice[1] : 1n,
          iDiscount ? iDiscount[0] : 0n,
          iDiscount ? iDiscount[1] : 1n,
          invoiceGuid,
          childText(entry, "i-disc-type") || "PERCENT",
          childText(entry, "i-disc-how") || "PRETAX",
          flagOf(childText(entry, "i-taxable"), "1"),
          flagOf(childText(entry, "i-taxincluded"), "1"),
          childGuid(entry, "i-taxtable"),
          childGuid(entry, "b-acct"),
          bPrice ? bPrice[0] : 0n,
          bPrice ? bPrice[1] : 1n,
          billGuid,
          flagOf(childText(entry, "b-taxable"), "1"),
          flagOf(childText(entry, "b-taxincluded"), "1"),
          childGuid(entry, "b-taxtable"),
          PAYMENT_TYPES[pay] ?? 0,
          flagOf(childText(entry, "billable"), "1"),
          billto.type,
          billto.guid,
          childGuid(entry, "order"),
        ],
      );
      this.writeSlots(guid, first(entry, "slots"));
    }
  }

  private writeOrders(book: XmlNode): void {
    for (const order of children(book, "GncOrder")) {
      const guid = childText(order, "guid");
      if (!guid) continue;
      const owner = this.ownerColumns(first(order, "owner"));
      this.insert(
        "orders",
        [
          "guid",
          "id",
          "notes",
          "reference",
          "active",
          "date_opened",
          "date_closed",
          "owner_type",
          "owner_guid",
        ],
        [
          guid,
          childText(order, "id"),
          childText(order, "notes"),
          childText(order, "reference"),
          childText(order, "active") === "0" ? 0 : 1,
          timestampOf(order, "opened", "date") || EPOCH,
          timestampOf(order, "closed", "date") || EPOCH,
          owner.type ?? 2,
          owner.guid ?? "",
        ],
      );
      this.writeSlots(guid, first(order, "slots"));
    }
  }
}

/**
 * Exports `document` as a GnuCash SQLite book file (`.gnucash`). The bytes
 * open in desktop GnuCash's SQLite backend and round-trip through
 * {@linkcode readSqliteBookDocument} back to the same XML model.
 */
export async function serializeSqliteBook(
  document: GncXmlDocument,
  wasm: WebAssembly.Module,
): Promise<Uint8Array> {
  const root = parseXml(document.serialize());
  const book = findNode(root.children, "book");
  if (!book) throw new Error("serialized document has no gnc:book");
  const db = await createSqliteWriter(wasm);
  try {
    for (const statement of SCHEMA_SQL.split(";")) {
      const trimmed = statement.trim();
      if (trimmed) db.run(trimmed);
    }
    for (const [table, version] of TABLE_VERSIONS) {
      db.run("INSERT INTO versions (table_name, table_version) VALUES (?, ?)", [
        table,
        version,
      ]);
    }
    new SqliteBookBuilder(db).export(book);
    return db.export();
  } finally {
    db.close();
  }
}
