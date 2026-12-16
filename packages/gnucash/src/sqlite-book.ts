// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Reads a GnuCash SQLite book (the `sqlite3://` backend desktop GnuCash
 * writes) into the same {@linkcode GncXmlDocument} an XML upload produces.
 *
 * There is deliberately one canonical model after parsing: every table is
 * rendered into the GnuCash XML that desktop GnuCash itself writes for the
 * same book, and that text goes through {@linkcode GncXmlDocument.parse} --
 * so nothing downstream knows or cares which format was uploaded.
 *
 * The schema and load semantics were read (never copied) from GnuCash's own
 * source, at tag 5.5, and the table versions are identical in 4.14 and 5.x:
 *  - SQL backend: https://github.com/Gnucash/gnucash/tree/5.5/libgnucash/backend/sql
 *    (`gnc-*-sql.cpp`: column tables, how `slots` rebuilds nested KVP frames
 *    and lists, which columns become KVP such as an account's `hidden` and
 *    `placeholder`, and budget amounts);
 *  - XML backend: https://github.com/Gnucash/gnucash/tree/5.5/libgnucash/backend/xml
 *    (`gnc-*-xml-v2.cpp`, `io-gncxml-v2.cpp`, `sixtp-dom-generators.cpp`:
 *    element names and order, which elements are optional, how values are
 *    formatted).
 * The output is checked against GnuCash's own SQLite-to-XML conversion of a
 * feature-rich fixture in `sqlite-book.test.ts`.
 *
 * Anything this reader could not carry across losslessly is refused with a
 * {@linkcode BookFormatError} rather than dropped: a GnuCash release outside
 * the tested matrix, a table version or column it does not know, a non-empty
 * table it does not know, an unknown KVP slot type, price slots (GnuCash's
 * XML has nowhere to keep them), or a broken account tree. What it *does*
 * drop is exactly what desktop GnuCash itself never loads from SQLite:
 * orphaned rows (slots or splits whose owner row is gone), dangling
 * references, business objects with an empty ID and entries attached to
 * nothing.
 */

import {
  BookFormatError,
  BookTooLargeError,
  type ReadBookOptions,
  utf8ByteLength,
} from "./book-file.ts";
import {
  openSqliteDatabase,
  type SqliteDatabase,
  type SqliteRow,
  type SqliteValue,
} from "./sqlite-engine.ts";
import { isTestedGnuCashRelease } from "./versions.ts";
import { GncXmlDocument } from "./xml-document.ts";

/** Every GnuCash table this reader understands: table version and columns. */
const KNOWN_TABLES: Readonly<Record<string, readonly [number, string]>> = {
  accounts: [
    1,
    "guid name account_type commodity_guid commodity_scu non_std_scu parent_guid code description hidden placeholder",
  ],
  billterms: [
    2,
    "guid name description refcount invisible parent type duedays discountdays discount_num discount_denom cutoff",
  ],
  books: [1, "guid root_account_guid root_template_guid"],
  budget_amounts: [1, "id budget_guid account_guid period_num amount_num amount_denom"],
  budgets: [1, "guid name description num_periods"],
  commodities: [
    1,
    "guid namespace mnemonic fullname cusip fraction quote_flag quote_source quote_tz",
  ],
  customers: [
    2,
    "guid name id notes active discount_num discount_denom credit_num credit_denom currency tax_override addr_name addr_addr1 addr_addr2 addr_addr3 addr_addr4 addr_phone addr_fax addr_email shipaddr_name shipaddr_addr1 shipaddr_addr2 shipaddr_addr3 shipaddr_addr4 shipaddr_phone shipaddr_fax shipaddr_email terms tax_included taxtable",
  ],
  employees: [
    2,
    "guid username id language acl active currency ccard_guid workday_num workday_denom rate_num rate_denom addr_name addr_addr1 addr_addr2 addr_addr3 addr_addr4 addr_phone addr_fax addr_email",
  ],
  entries: [
    4,
    "guid date date_entered description action notes quantity_num quantity_denom i_acct i_price_num i_price_denom i_discount_num i_discount_denom invoice i_disc_type i_disc_how i_taxable i_taxincluded i_taxtable b_acct b_price_num b_price_denom bill b_taxable b_taxincluded b_taxtable b_paytype billable billto_type billto_guid order_guid",
  ],
  invoices: [
    4,
    "guid id date_opened date_posted notes active currency owner_type owner_guid terms billing_id post_txn post_lot post_acc billto_type billto_guid charge_amt_num charge_amt_denom",
  ],
  jobs: [1, "guid id name reference active owner_type owner_guid"],
  lots: [2, "guid account_guid is_closed"],
  orders: [
    1,
    "guid id notes reference active date_opened date_closed owner_type owner_guid",
  ],
  prices: [
    3,
    "guid commodity_guid currency_guid date source type value_num value_denom",
  ],
  recurrences: [
    2,
    "id obj_guid recurrence_mult recurrence_period_type recurrence_period_start recurrence_weekend_adjust",
  ],
  schedxactions: [
    1,
    "guid name enabled start_date end_date last_occur num_occur rem_occur auto_create auto_notify adv_creation adv_notify instance_count template_act_guid",
  ],
  slots: [
    4,
    "id obj_guid name slot_type int64_val string_val double_val timespec_val guid_val numeric_val_num numeric_val_denom gdate_val",
  ],
  splits: [
    5,
    "guid tx_guid account_guid memo action reconcile_state reconcile_date value_num value_denom quantity_num quantity_denom lot_guid",
  ],
  taxtable_entries: [3, "id taxtable account amount_num amount_denom type"],
  taxtables: [2, "guid name refcount invisible parent"],
  transactions: [4, "guid currency_guid num post_date enter_date description"],
  vendors: [
    1,
    "guid name id notes currency active tax_override addr_name addr_addr1 addr_addr2 addr_addr3 addr_addr4 addr_phone addr_fax addr_email terms tax_inc tax_table",
  ],
};

/** GnuCash's own bookkeeping tables, which carry nothing a book needs. */
const BOOKKEEPING_TABLES = new Set(["versions", "gnclock"]);

const EPOCH = "1970-01-01 00:00:00";

const RECURRENCE_PERIODS = new Set([
  "once",
  "day",
  "week",
  "month",
  "end of month",
  "nth weekday",
  "last weekday",
  "year",
]);
const WEEKEND_ADJUSTS = new Set(["none", "back", "forward"]);
const RECONCILE_STATES = new Set(["n", "c", "y", "f", "v"]);
/** gncOwner.h GncOwnerType -> the type name GnuCash's XML writes. */
const OWNER_TYPES: Readonly<Record<string, string>> = {
  "2": "gncCustomer",
  "3": "gncJob",
  "4": "gncVendor",
  "5": "gncEmployee",
};
/** gncTaxTable.h GncTaxIncluded, stored as an integer for customers. */
const TAX_INCLUDED: Readonly<Record<string, string>> = {
  "1": "YES",
  "2": "NO",
  "3": "USEGLOBAL",
};
const TAX_INCLUDED_NAMES = new Set(["YES", "NO", "USEGLOBAL"]);
/** gncTaxTable.h GncAmountType, stored as an integer for tax-table entries. */
const AMOUNT_TYPES: Readonly<Record<string, string>> = { "1": "VALUE", "2": "PERCENT" };
const AMOUNT_TYPE_NAMES = new Set(["VALUE", "PERCENT"]);
const DISCOUNT_HOWS = new Set(["PRETAX", "SAMETIME", "POSTTAX"]);
/** gncEntry.h GncEntryPaymentType. */
const PAYMENT_TYPES: Readonly<Record<string, string>> = { "1": "CASH", "2": "CARD" };

function refuse(message: string): never {
  throw new BookFormatError(message);
}

// ---------------------------------------------------------------- values

function textOf(value: SqliteValue | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array)
    return refuse("unexpected binary value in a text column");
  return String(value);
}

function intOf(value: SqliteValue | undefined): bigint {
  if (value === null || value === undefined) return 0n;
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  return refuse(`expected an integer, found ${JSON.stringify(String(value))}`);
}

function numericOf(
  num: SqliteValue | undefined,
  denom: SqliteValue | undefined,
): string {
  const denominator = denom === null || denom === undefined ? 1n : intOf(denom);
  return `${intOf(num)}/${denominator}`;
}

function isZeroNumeric(value: string): boolean {
  return value.startsWith("0/");
}

function guidOf(value: SqliteValue | undefined): string | null {
  const raw = textOf(value);
  if (raw === null || raw === "") return null;
  if (!/^[0-9a-fA-F]{32}$/.test(raw))
    return refuse(`not a GnuCash GUID: ${JSON.stringify(raw)}`);
  return raw.toLowerCase();
}

/** A stored UTC timestamp, ISO (2.6.20+) or the legacy YYYYMMDDHHMMSS form. */
function timestampOf(value: SqliteValue | undefined): string | null {
  const raw = textOf(value);
  if (raw === null || raw === "") return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(raw);
  const legacy = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(raw);
  const parts = iso ?? legacy;
  if (!parts) return refuse(`not a GnuCash timestamp: ${JSON.stringify(raw)}`);
  const [, y, mo, d, h, mi, s] = parts;
  return `${y}-${mo}-${d} ${h}:${mi}:${s}`;
}

/** A stored calendar date, YYYYMMDD (GnuCash's form) or YYYY-MM-DD. */
function gdateOf(value: SqliteValue | undefined): string | null {
  const raw = textOf(value);
  if (raw === null || raw === "") return null;
  const parts = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(raw);
  if (!parts) return refuse(`not a GnuCash date: ${JSON.stringify(raw)}`);
  return `${parts[1]}-${parts[2]}-${parts[3]}`;
}

/** C's `%.18g`, which GnuCash uses for a KVP double (then strips blanks). */
export function formatKvpDouble(value: number): string {
  if (Number.isNaN(value)) return "nan";
  if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
  if (value === 0) return Object.is(value, -0) ? "-0" : "0";
  const stripZeros = (digits: string): string =>
    digits.includes(".") ? digits.replace(/0+$/, "").replace(/\.$/, "") : digits;
  const [mantissa = "", exponentText = "0"] = value.toExponential(17).split("e");
  const exponent = Number(exponentText);
  if (exponent < -4 || exponent >= 18) {
    const sign = exponent < 0 ? "-" : "+";
    return `${stripZeros(mantissa)}e${sign}${String(Math.abs(exponent)).padStart(2, "0")}`;
  }
  return stripZeros(value.toFixed(17 - exponent));
}

/** C0 controls other than tab, newline and carriage return, plus U+FFFE/U+FFFF. */
const XML_UNSAFE = new RegExp(
  `[${[
    [0x00, 0x08],
    [0x0b, 0x0c],
    [0x0e, 0x1f],
    [0xfffe, 0xffff],
  ]
    .map(
      ([from, to]) =>
        `${String.fromCharCode(from as number)}-${String.fromCharCode(to as number)}`,
    )
    .join("")}]`,
  "g",
);

/**
 * GnuCash's `checked_char_cast`: control characters XML cannot carry become
 * `?`; then the text is escaped the way libxml2 escapes element content.
 */
function esc(value: string): string {
  return value
    .replace(XML_UNSAFE, "?")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#13;");
}

/** strcmp order on UTF-8 bytes, which is code-point order. */
function compareBytes(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const difference =
      (left[index]?.codePointAt(0) ?? 0) - (right[index]?.codePointAt(0) ?? 0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

// ---------------------------------------------------------------- XML bits

function element(tag: string, content: string): string {
  return content === "" ? `<${tag}/>` : `<${tag}>${content}</${tag}>`;
}

/** text_to_dom_tree: omitted entirely when the value is NULL. */
function textElement(tag: string, value: string | null): string {
  return value === null ? "" : element(tag, esc(value));
}

/** maybe_add_string: omitted when NULL or empty. */
function optionalText(tag: string, value: string | null): string {
  return value ? element(tag, esc(value)) : "";
}

function guidElement(tag: string, guid: string | null): string {
  return guid === null ? "" : `<${tag} type="guid">${guid}</${tag}>`;
}

function timeElement(tag: string, timestamp: string): string {
  return `<${tag}><ts:date>${timestamp} +0000</ts:date></${tag}>`;
}

function dateElement(tag: string, date: string): string {
  return `<${tag}><gdate>${date}</gdate></${tag}>`;
}

/** maybe_add_numeric: omitted when zero. */
function optionalNumeric(tag: string, value: string): string {
  return isZeroNumeric(value) ? "" : `<${tag}>${value}</${tag}>`;
}

/** maybe_add_int: omitted when zero. */
function optionalInt(tag: string, value: bigint): string {
  return value === 0n ? "" : `<${tag}>${value}</${tag}>`;
}

// ---------------------------------------------------------------- KVP

type KvpValue =
  | {
      readonly type: "integer" | "double" | "numeric" | "string" | "guid";
      readonly text: string;
    }
  | { readonly type: "timespec"; readonly time: string }
  | { readonly type: "gdate"; readonly date: string }
  | { readonly type: "list"; readonly items: readonly KvpValue[] }
  | { readonly type: "frame"; readonly frame: KvpFrame };

type KvpFrame = Map<string, KvpValue>;

function slotXml(frame: KvpFrame): string {
  return [...frame.keys()]
    .sort(compareBytes)
    .map((key) => {
      const value = frame.get(key) as KvpValue;
      return `<slot><slot:key>${esc(key)}</slot:key>${slotValueXml(value)}</slot>`;
    })
    .join("");
}

function slotValueXml(value: KvpValue): string {
  switch (value.type) {
    case "timespec":
      return `<slot:value type="timespec"><ts:date>${value.time} +0000</ts:date></slot:value>`;
    case "gdate":
      return `<slot:value type="gdate"><gdate>${value.date}</gdate></slot:value>`;
    case "list": {
      const items = value.items.map(slotValueXml).join("");
      return items === ""
        ? `<slot:value type="list"/>`
        : `<slot:value type="list">${items}</slot:value>`;
    }
    case "frame": {
      const slots = slotXml(value.frame);
      return slots === ""
        ? `<slot:value type="frame"/>`
        : `<slot:value type="frame">${slots}</slot:value>`;
    }
    default:
      return `<slot:value type="${value.type}">${esc(value.text)}</slot:value>`;
  }
}

/** qof_instance_slots_to_dom_tree: omitted when the frame is empty. */
function slotsElement(tag: string, frame: KvpFrame): string {
  return frame.size === 0 ? "" : `<${tag}>${slotXml(frame)}</${tag}>`;
}

/**
 * Rebuilds KVP from the `slots` table the way gnc-slots-sql.cpp does: rows
 * hang off an object (or a nested frame or list) by `obj_guid`; a child's
 * key is its `name` minus the parent's name and "/" (or the whole name when
 * it does not start with that); frames and lists point at their children
 * through `guid_val`.
 */
class SlotStore {
  private readonly byOwner = new Map<string, SqliteRow[]>();
  private readonly loading = new Set<string>();

  constructor(rows: readonly SqliteRow[]) {
    for (const row of rows) {
      const owner = guidOf(row.obj_guid);
      if (owner === null) continue;
      const list = this.byOwner.get(owner);
      if (list) list.push(row);
      else this.byOwner.set(owner, [row]);
    }
  }

  has(owner: string): boolean {
    return this.byOwner.has(owner);
  }

  frame(owner: string, into: KvpFrame = new Map()): KvpFrame {
    for (const [key, value] of this.children(owner, "")) into.set(key, value);
    return into;
  }

  private children(owner: string, parentPath: string): [string, KvpValue][] {
    if (this.loading.has(owner)) refuse("KVP slots refer to themselves in a loop");
    this.loading.add(owner);
    const entries: [string, KvpValue][] = [];
    for (const row of this.byOwner.get(owner) ?? []) {
      const path = textOf(row.name) ?? "";
      const key = path.startsWith(parentPath) ? path.slice(parentPath.length) : path;
      const value = this.value(row, path);
      if (value) entries.push([key, value]);
    }
    this.loading.delete(owner);
    return entries;
  }

  private value(row: SqliteRow, path: string): KvpValue | undefined {
    const type = intOf(row.slot_type);
    switch (type) {
      case 1n:
        return { type: "integer", text: String(intOf(row.int64_val)) };
      case 2n: {
        const raw = row.double_val;
        if (raw === null || raw === undefined) return undefined;
        const number = typeof raw === "number" ? raw : Number(intOf(raw));
        return { type: "double", text: formatKvpDouble(number) };
      }
      case 3n:
        return {
          type: "numeric",
          text: numericOf(row.numeric_val_num, row.numeric_val_denom),
        };
      case 4n: {
        const text = textOf(row.string_val);
        return text === null ? undefined : { type: "string", text };
      }
      case 5n: {
        const guid = guidOf(row.guid_val);
        return guid === null ? undefined : { type: "guid", text: guid };
      }
      case 6n:
        return { type: "timespec", time: timestampOf(row.timespec_val) ?? EPOCH };
      case 8n: {
        const guid = guidOf(row.guid_val);
        if (guid === null) return undefined;
        return {
          type: "list",
          items: this.children(guid, `${path}/`).map(([, value]) => value),
        };
      }
      case 9n: {
        const guid = guidOf(row.guid_val);
        if (guid === null) return undefined;
        return { type: "frame", frame: new Map(this.children(guid, `${path}/`)) };
      }
      case 10n: {
        const date = gdateOf(row.gdate_val);
        return date === null ? undefined : { type: "gdate", date };
      }
      default:
        return refuse(`unknown KVP slot type ${type} at ${JSON.stringify(path)}`);
    }
  }
}

// ---------------------------------------------------------------- schema

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Refuses anything this reader does not fully understand, before reading a
 * single row: the GnuCash release, every table's version and columns, and
 * any other table that holds data.
 */
function checkSchema(db: SqliteDatabase): Set<string> {
  const tables = new Set(
    db
      .all("SELECT name FROM sqlite_master WHERE type = 'table'")
      .map((row) => textOf(row.name) ?? ""),
  );
  if (!tables.has("versions")) refuse("not a GnuCash SQLite book (no versions table)");
  const versions = new Map<string, bigint>();
  for (const row of db.all("SELECT table_name, table_version FROM versions")) {
    versions.set(textOf(row.table_name) ?? "", intOf(row.table_version));
  }
  const release = versions.get("Gnucash");
  if (release === undefined) refuse("not a GnuCash SQLite book (no GnuCash version)");
  const major = Number(release / 1_000_000n);
  const minor = Number(release % 1_000_000n);
  if (!isTestedGnuCashRelease(major, minor)) {
    refuse(
      `GnuCash ${major}.${minor} books are outside the tested releases (4.14 and 5.x)`,
    );
  }
  for (const table of tables) {
    if (table.startsWith("sqlite_") || BOOKKEEPING_TABLES.has(table)) continue;
    const known = KNOWN_TABLES[table];
    if (!known) {
      if (db.all(`SELECT 1 FROM ${quoteIdentifier(table)} LIMIT 1`).length > 0) {
        refuse(`the book has a table this importer does not know: ${table}`);
      }
      continue;
    }
    const [expectedVersion, expectedColumns] = known;
    const version = versions.get(table);
    if (version !== BigInt(expectedVersion)) {
      refuse(
        `table ${table} is version ${version ?? "unknown"}; this importer reads version ${expectedVersion}`,
      );
    }
    const columns = db
      .all(`PRAGMA table_info(${quoteIdentifier(table)})`)
      .map((row) => textOf(row.name) ?? "")
      .join(" ");
    if (columns !== expectedColumns) {
      refuse(`table ${table} has columns this importer does not know: ${columns}`);
    }
  }
  return tables;
}

// ---------------------------------------------------------------- book

interface Commodity {
  readonly space: string;
  readonly id: string;
}

interface AccountNode {
  readonly row: SqliteRow;
  readonly guid: string;
  readonly children: AccountNode[];
  parent: AccountNode | null;
}

const XML_HEADER = `<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2
     xmlns:gnc="http://www.gnucash.org/XML/gnc"
     xmlns:act="http://www.gnucash.org/XML/act"
     xmlns:book="http://www.gnucash.org/XML/book"
     xmlns:cd="http://www.gnucash.org/XML/cd"
     xmlns:cmdty="http://www.gnucash.org/XML/cmdty"
     xmlns:price="http://www.gnucash.org/XML/price"
     xmlns:slot="http://www.gnucash.org/XML/slot"
     xmlns:split="http://www.gnucash.org/XML/split"
     xmlns:sx="http://www.gnucash.org/XML/sx"
     xmlns:trn="http://www.gnucash.org/XML/trn"
     xmlns:ts="http://www.gnucash.org/XML/ts"
     xmlns:fs="http://www.gnucash.org/XML/fs"
     xmlns:bgt="http://www.gnucash.org/XML/bgt"
     xmlns:recurrence="http://www.gnucash.org/XML/recurrence"
     xmlns:lot="http://www.gnucash.org/XML/lot"
     xmlns:addr="http://www.gnucash.org/XML/addr"
     xmlns:billterm="http://www.gnucash.org/XML/billterm"
     xmlns:bt-days="http://www.gnucash.org/XML/bt-days"
     xmlns:bt-prox="http://www.gnucash.org/XML/bt-prox"
     xmlns:cust="http://www.gnucash.org/XML/cust"
     xmlns:employee="http://www.gnucash.org/XML/employee"
     xmlns:entry="http://www.gnucash.org/XML/entry"
     xmlns:invoice="http://www.gnucash.org/XML/invoice"
     xmlns:job="http://www.gnucash.org/XML/job"
     xmlns:order="http://www.gnucash.org/XML/order"
     xmlns:owner="http://www.gnucash.org/XML/owner"
     xmlns:taxtable="http://www.gnucash.org/XML/taxtable"
     xmlns:tte="http://www.gnucash.org/XML/tte"
     xmlns:vendor="http://www.gnucash.org/XML/vendor">
<gnc:count-data cd:type="book">1</gnc:count-data>
`;

class SqliteBookReader {
  private readonly tables: Set<string>;
  private readonly slots: SlotStore;
  private readonly commodities = new Map<string, Commodity>();
  private readonly accounts = new Map<string, AccountNode>();
  private readonly guids = new Map<string, Set<string>>();

  constructor(private readonly db: SqliteDatabase) {
    this.tables = checkSchema(db);
    this.slots = new SlotStore(this.rows("slots", "id"));
  }

  /** Every row of a known table in storage order (empty when absent). */
  private rows(table: string, order = "rowid"): SqliteRow[] {
    if (!this.tables.has(table)) return [];
    return this.db.all(`SELECT * FROM ${table} ORDER BY ${order}`);
  }

  /** Remembers which GUIDs a table holds, to drop dangling references. */
  private index(kind: string, rows: readonly SqliteRow[]): void {
    this.guids.set(kind, new Set(rows.map((row) => guidOf(row.guid) ?? "")));
  }

  /** A reference GnuCash would resolve on load -- or null when dangling. */
  private ref(kind: string, value: SqliteValue | undefined): string | null {
    const guid = guidOf(value);
    return guid !== null && this.guids.get(kind)?.has(guid) ? guid : null;
  }

  private commodityRef(tag: string, value: SqliteValue | undefined): string {
    const guid = guidOf(value);
    const commodity = guid === null ? undefined : this.commodities.get(guid);
    if (!commodity) return "";
    return `<${tag}><cmdty:space>${esc(commodity.space)}</cmdty:space><cmdty:id>${esc(commodity.id)}</cmdty:id></${tag}>`;
  }

  private requiredCommodityRef(
    tag: string,
    value: SqliteValue | undefined,
    what: string,
  ): string {
    return this.commodityRef(tag, value) || refuse(`${what} has no known commodity`);
  }

  read(): string {
    const books = this.rows("books");
    if (books.length !== 1) refuse(`expected exactly one book, found ${books.length}`);
    const book = books[0] as SqliteRow;
    const bookGuid = guidOf(book.guid) ?? refuse("the book has no GUID");

    const commodityXml = this.readCommodities();
    const { accountOrder, templateOrder } = this.readAccounts(book);
    const lotsByAccount = this.readLots();
    const accountXml = accountOrder.map((node) => this.accountXml(node, lotsByAccount));
    const templateAccountXml = templateOrder.map((node) =>
      this.accountXml(node, lotsByAccount),
    );
    const templateAccounts = new Set(templateOrder.map((node) => node.guid));
    const { bookTransactions, templateTransactions } =
      this.readTransactions(templateAccounts);
    const priceXml = this.readPrices();
    const recurrences = this.recurrences();
    const sxXml = this.readScheduledTransactions(templateAccounts, recurrences);
    const budgetXml = this.readBudgets(recurrences);
    const business = this.readBusiness();

    const nonCurrencies = [...this.commodities.values()].filter(
      (commodity) => commodity.space !== "CURRENCY",
    ).length;
    const counts: [string, number][] = [
      ["commodity", nonCurrencies],
      ["account", accountOrder.length],
      ["transaction", bookTransactions.length],
      ["schedxaction", sxXml.length],
      ["budget", budgetXml.length],
      ["price", priceXml.length],
      ...business.map(([type, items]): [string, number] => [
        `gnc:${type}`,
        items.length,
      ]),
    ];
    const parts: string[] = [XML_HEADER, `<gnc:book version="2.0.0">\n`];
    parts.push(guidElement("book:id", bookGuid), "\n");
    parts.push(slotsElement("book:slots", this.slots.frame(bookGuid)), "\n");
    for (const [type, count] of counts) {
      if (count !== 0)
        parts.push(`<gnc:count-data cd:type="${type}">${count}</gnc:count-data>\n`);
    }
    for (const xml of commodityXml) parts.push(xml, "\n");
    if (priceXml.length > 0) {
      parts.push(`<gnc:pricedb version="1">\n`);
      for (const xml of priceXml) parts.push(xml, "\n");
      parts.push("</gnc:pricedb>\n");
    }
    for (const xml of accountXml) parts.push(xml, "\n");
    for (const xml of bookTransactions) parts.push(xml, "\n");
    if (templateOrder.length > 1) {
      parts.push("<gnc:template-transactions>\n");
      for (const xml of templateAccountXml) parts.push(xml, "\n");
      for (const xml of templateTransactions) parts.push(xml, "\n");
      parts.push("</gnc:template-transactions>\n");
    }
    for (const xml of sxXml) parts.push(xml, "\n");
    for (const xml of budgetXml) parts.push(xml, "\n");
    for (const [, items] of business) for (const xml of items) parts.push(xml, "\n");
    parts.push("</gnc:book>\n</gnc-v2>\n");
    return parts.join("");
  }

  private readCommodities(): string[] {
    const rows = this.rows("commodities");
    const entries: { space: string; id: string; xml: string }[] = [];
    for (const row of rows) {
      const guid = guidOf(row.guid) ?? refuse("a commodity has no GUID");
      const space = textOf(row.namespace) || refuse("a commodity has no namespace");
      const id = textOf(row.mnemonic) || refuse("a commodity has no symbol");
      this.commodities.set(guid, { space, id });
      const currency = space === "CURRENCY";
      const slots = this.slots.frame(guid);
      const quoted = intOf(row.quote_flag) !== 0n;
      if (currency && !quoted && slots.size === 0) continue;
      let xml = `<gnc:commodity version="2.0.0"><cmdty:space>${esc(space)}</cmdty:space><cmdty:id>${esc(id)}</cmdty:id>`;
      if (!currency) {
        xml += textElement("cmdty:name", textOf(row.fullname));
        xml += optionalText("cmdty:xcode", textOf(row.cusip));
        xml += `<cmdty:fraction>${intOf(row.fraction)}</cmdty:fraction>`;
      }
      if (quoted) {
        xml += "<cmdty:get_quotes/>";
        const source = textOf(row.quote_source) ?? (currency ? "currency" : null);
        xml += textElement("cmdty:quote_source", source);
        xml += textElement("cmdty:quote_tz", textOf(row.quote_tz));
      }
      xml += slotsElement("cmdty:slots", slots);
      entries.push({ space, id, xml: `${xml}</gnc:commodity>` });
    }
    entries.sort((a, b) => compareBytes(a.space, b.space) || compareBytes(a.id, b.id));
    return entries.map((entry) => entry.xml);
  }

  private readAccounts(book: SqliteRow): {
    accountOrder: AccountNode[];
    templateOrder: AccountNode[];
  } {
    const rows = this.rows("accounts");
    for (const row of rows) {
      const guid = guidOf(row.guid) ?? refuse("an account has no GUID");
      this.accounts.set(guid, { row, guid, children: [], parent: null });
    }
    this.index("account", rows);
    const rootGuid =
      guidOf(book.root_account_guid) ?? refuse("the book has no root account");
    const templateGuid = guidOf(book.root_template_guid);
    const roots = new Set([rootGuid, templateGuid]);
    for (const guid of roots) {
      if (guid !== null && !this.accounts.has(guid))
        refuse(`root account ${guid} is missing`);
    }
    for (const node of this.accounts.values()) {
      if (roots.has(node.guid)) continue;
      const parentGuid = guidOf(node.row.parent_guid);
      const parent = parentGuid === null ? undefined : this.accounts.get(parentGuid);
      if (!parent) refuse(`account ${node.guid} has no parent account`);
      node.parent = parent;
      parent.children.push(node);
    }
    const walk = (guid: string | null): AccountNode[] => {
      if (guid === null) return [];
      const root = this.accounts.get(guid) as AccountNode;
      const order: AccountNode[] = [];
      const visit = (node: AccountNode): void => {
        order.push(node);
        for (const child of node.children) visit(child);
      };
      visit(root);
      return order;
    };
    const accountOrder = walk(rootGuid);
    const templateOrder = walk(templateGuid);
    if (accountOrder.length + templateOrder.length !== this.accounts.size) {
      refuse("some accounts are not under the book's root account");
    }
    return { accountOrder, templateOrder };
  }

  private readLots(): Map<string, SqliteRow[]> {
    const rows = this.rows("lots");
    this.index("lot", rows);
    const byAccount = new Map<string, SqliteRow[]>();
    for (const row of rows) {
      const account = this.ref("account", row.account_guid);
      if (account === null) refuse(`lot ${textOf(row.guid)} belongs to no account`);
      const list = byAccount.get(account);
      if (list) list.push(row);
      else byAccount.set(account, [row]);
    }
    return byAccount;
  }

  private accountXml(
    node: AccountNode,
    lotsByAccount: Map<string, SqliteRow[]>,
  ): string {
    const { row, guid } = node;
    let xml = `<gnc:account version="2.0.0">${textElement("act:name", textOf(row.name))}`;
    xml += guidElement("act:id", guid);
    xml += element(
      "act:type",
      esc(textOf(row.account_type) || refuse(`account ${guid} has no type`)),
    );
    const commodity = this.commodityRef("act:commodity", row.commodity_guid);
    if (commodity) {
      xml += `${commodity}<act:commodity-scu>${intOf(row.commodity_scu)}</act:commodity-scu>`;
      if (intOf(row.non_std_scu) !== 0n) xml += "<act:non-standard-scu/>";
    }
    xml += optionalText("act:code", textOf(row.code));
    xml += optionalText("act:description", textOf(row.description));
    // gnc-account-sql.cpp loads the hidden/placeholder columns first (as
    // the "hidden"/"placeholder" KVP flags), then the slots table on top.
    const frame: KvpFrame = new Map();
    if (intOf(row.hidden) !== 0n) frame.set("hidden", { type: "string", text: "true" });
    if (intOf(row.placeholder) !== 0n)
      frame.set("placeholder", { type: "string", text: "true" });
    xml += slotsElement("act:slots", this.slots.frame(guid, frame));
    if (node.parent) xml += guidElement("act:parent", node.parent.guid);
    const lots = lotsByAccount.get(guid);
    if (lots) {
      const lotXml = lots
        .map((lot) => guidOf(lot.guid) as string)
        .sort()
        .map(
          (lotGuid) =>
            `<gnc:lot version="2.0.0">${guidElement("lot:id", lotGuid)}${slotsElement("lot:slots", this.slots.frame(lotGuid))}</gnc:lot>`,
        );
      xml += `<act:lots>${lotXml.join("")}</act:lots>`;
    }
    return `${xml}</gnc:account>`;
  }

  private readTransactions(templateAccounts: Set<string>): {
    bookTransactions: string[];
    templateTransactions: string[];
  } {
    const transactions = this.rows("transactions");
    this.index("transaction", transactions);
    const splitsByTransaction = new Map<string, SqliteRow[]>();
    for (const split of this.rows("splits")) {
      const owner = guidOf(split.tx_guid);
      if (owner === null) continue;
      const list = splitsByTransaction.get(owner);
      if (list) list.push(split);
      else splitsByTransaction.set(owner, [split]);
    }
    const bookTransactions: string[] = [];
    const templateTransactions: string[] = [];
    for (const row of transactions) {
      const guid = guidOf(row.guid) ?? refuse("a transaction has no GUID");
      const splits = splitsByTransaction.get(guid) ?? [];
      let templates = 0;
      const splitXml = splits.map((split) => {
        const account = this.ref("account", split.account_guid);
        if (account === null) refuse(`a split of transaction ${guid} has no account`);
        if (templateAccounts.has(account)) templates++;
        return this.splitXml(split);
      });
      if (templates !== 0 && templates !== splits.length) {
        refuse(`transaction ${guid} mixes template and real accounts`);
      }
      let xml = `<gnc:transaction version="2.0.0">${guidElement("trn:id", guid)}`;
      xml += this.requiredCommodityRef(
        "trn:currency",
        row.currency_guid,
        `transaction ${guid}`,
      );
      xml += optionalText("trn:num", textOf(row.num));
      xml += timeElement("trn:date-posted", timestampOf(row.post_date) ?? EPOCH);
      xml += timeElement("trn:date-entered", timestampOf(row.enter_date) ?? EPOCH);
      xml += textElement("trn:description", textOf(row.description));
      xml += slotsElement("trn:slots", this.slots.frame(guid));
      xml += element("trn:splits", splitXml.join(""));
      (templates === 0 ? bookTransactions : templateTransactions).push(
        `${xml}</gnc:transaction>`,
      );
    }
    return { bookTransactions, templateTransactions };
  }

  private splitXml(split: SqliteRow): string {
    const guid = guidOf(split.guid) ?? refuse("a split has no GUID");
    let xml = `<trn:split>${guidElement("split:id", guid)}`;
    xml += optionalText("split:memo", textOf(split.memo));
    xml += optionalText("split:action", textOf(split.action));
    const state = (textOf(split.reconcile_state) ?? "").charAt(0);
    xml += `<split:reconciled-state>${RECONCILE_STATES.has(state) ? state : "n"}</split:reconciled-state>`;
    const reconciled = timestampOf(split.reconcile_date);
    if (reconciled !== null && reconciled !== EPOCH) {
      xml += timeElement("split:reconcile-date", reconciled);
    }
    xml += `<split:value>${numericOf(split.value_num, split.value_denom)}</split:value>`;
    xml += `<split:quantity>${numericOf(split.quantity_num, split.quantity_denom)}</split:quantity>`;
    xml += guidElement("split:account", guidOf(split.account_guid));
    const lot = guidOf(split.lot_guid);
    if (lot !== null) {
      if (!this.guids.get("lot")?.has(lot))
        refuse(`split ${guid} refers to a missing lot`);
      xml += guidElement("split:lot", lot);
    }
    xml += slotsElement("split:slots", this.slots.frame(guid));
    return `${xml}</trn:split>`;
  }

  private readPrices(): string[] {
    return this.rows("prices").map((row) => {
      const guid = guidOf(row.guid) ?? refuse("a price has no GUID");
      if (this.slots.has(guid))
        refuse(`price ${guid} has KVP slots GnuCash's XML cannot hold`);
      let xml = `<price>${guidElement("price:id", guid)}`;
      xml += this.requiredCommodityRef(
        "price:commodity",
        row.commodity_guid,
        `price ${guid}`,
      );
      xml += this.requiredCommodityRef(
        "price:currency",
        row.currency_guid,
        `price ${guid}`,
      );
      xml += timeElement("price:time", timestampOf(row.date) ?? EPOCH);
      xml += optionalText("price:source", textOf(row.source));
      xml += optionalText("price:type", textOf(row.type));
      xml += `<price:value>${numericOf(row.value_num, row.value_denom)}</price:value>`;
      return `${xml}</price>`;
    });
  }

  private recurrences(): Map<string, string[]> {
    const byOwner = new Map<string, string[]>();
    for (const row of this.rows("recurrences", "id")) {
      const owner = guidOf(row.obj_guid);
      if (owner === null) continue;
      const period = textOf(row.recurrence_period_type) ?? "";
      if (!RECURRENCE_PERIODS.has(period))
        refuse(`unknown recurrence period ${JSON.stringify(period)}`);
      const adjust = textOf(row.recurrence_weekend_adjust) ?? "none";
      if (!WEEKEND_ADJUSTS.has(adjust))
        refuse(`unknown weekend adjustment ${JSON.stringify(adjust)}`);
      const start =
        gdateOf(row.recurrence_period_start) ??
        refuse("a recurrence has no start date");
      let xml = `<recurrence:mult>${intOf(row.recurrence_mult)}</recurrence:mult>`;
      xml += `<recurrence:period_type>${esc(period)}</recurrence:period_type>`;
      xml += dateElement("recurrence:start", start);
      if (adjust !== "none")
        xml += `<recurrence:weekend_adj>${adjust}</recurrence:weekend_adj>`;
      const list = byOwner.get(owner);
      if (list) list.push(xml);
      else byOwner.set(owner, [xml]);
    }
    return byOwner;
  }

  private readScheduledTransactions(
    templateAccounts: Set<string>,
    recurrences: Map<string, string[]>,
  ): string[] {
    return this.rows("schedxactions").map((row) => {
      const guid = guidOf(row.guid) ?? refuse("a scheduled transaction has no GUID");
      const flag = (value: SqliteValue | undefined): string =>
        intOf(value) !== 0n ? "y" : "n";
      let xml = `<gnc:schedxaction version="2.0.0">${guidElement("sx:id", guid)}`;
      xml += element("sx:name", esc(textOf(row.name) ?? ""));
      xml += `<sx:enabled>${flag(row.enabled)}</sx:enabled>`;
      xml += `<sx:autoCreate>${flag(row.auto_create)}</sx:autoCreate>`;
      xml += `<sx:autoCreateNotify>${flag(row.auto_notify)}</sx:autoCreateNotify>`;
      xml += `<sx:advanceCreateDays>${intOf(row.adv_creation)}</sx:advanceCreateDays>`;
      xml += `<sx:advanceRemindDays>${intOf(row.adv_notify)}</sx:advanceRemindDays>`;
      xml += `<sx:instanceCount>${intOf(row.instance_count)}</sx:instanceCount>`;
      xml += dateElement(
        "sx:start",
        gdateOf(row.start_date) ??
          refuse(`scheduled transaction ${guid} has no start date`),
      );
      const last = gdateOf(row.last_occur);
      if (last !== null) xml += dateElement("sx:last", last);
      const occurrences = intOf(row.num_occur);
      const end = gdateOf(row.end_date);
      if (occurrences !== 0n) {
        xml += `<sx:num-occur>${occurrences}</sx:num-occur><sx:rem-occur>${intOf(row.rem_occur)}</sx:rem-occur>`;
      } else if (end !== null) {
        xml += dateElement("sx:end", end);
      }
      const template = guidOf(row.template_act_guid);
      if (template === null || !templateAccounts.has(template)) {
        refuse(`scheduled transaction ${guid} has no template account`);
      }
      xml += guidElement("sx:templ-acct", template);
      const schedule = (recurrences.get(guid) ?? [])
        .map(
          (recurrence) =>
            `<gnc:recurrence version="1.0.0">${recurrence}</gnc:recurrence>`,
        )
        .join("");
      xml += element("sx:schedule", schedule);
      xml += slotsElement("sx:slots", this.slots.frame(guid));
      return `${xml}</gnc:schedxaction>`;
    });
  }

  private readBudgets(recurrences: Map<string, string[]>): string[] {
    const budgets = this.rows("budgets");
    const amounts = new Map<string, KvpFrame>();
    const periods = new Map<string, bigint>();
    for (const row of budgets) {
      const guid = guidOf(row.guid) ?? refuse("a budget has no GUID");
      amounts.set(guid, new Map());
      periods.set(guid, intOf(row.num_periods));
    }
    // gnc-budget-sql.cpp loads budget_amounts first (as KVP under the
    // account GUID, then the period number); the slots table then overlays.
    for (const row of this.rows("budget_amounts", "id")) {
      const budget = guidOf(row.budget_guid);
      const frame = budget === null ? undefined : amounts.get(budget);
      const account = this.ref("account", row.account_guid);
      const period = intOf(row.period_num);
      if (!frame || account === null) continue;
      if (period < 0n || period >= (periods.get(budget as string) ?? 0n)) continue;
      const existing = frame.get(account);
      const accountFrame =
        existing?.type === "frame" ? existing.frame : new Map<string, KvpValue>();
      accountFrame.set(String(period), {
        type: "numeric",
        text: numericOf(row.amount_num, row.amount_denom),
      });
      frame.set(account, { type: "frame", frame: accountFrame });
    }
    return budgets.map((row) => {
      const guid = guidOf(row.guid) as string;
      const recurrence =
        recurrences.get(guid)?.[0] ?? refuse(`budget ${guid} has no recurrence`);
      let xml = `<gnc:budget version="2.0.0">${guidElement("bgt:id", guid)}`;
      xml += textElement("bgt:name", textOf(row.name));
      xml += textElement("bgt:description", textOf(row.description));
      xml += `<bgt:num-periods>${intOf(row.num_periods)}</bgt:num-periods>`;
      xml += `<bgt:recurrence version="1.0.0">${recurrence}</bgt:recurrence>`;
      xml += slotsElement("bgt:slots", this.slots.frame(guid, amounts.get(guid)));
      return `${xml}</gnc:budget>`;
    });
  }

  // ------------------------------------------------------------ business

  private owner(
    tag: string,
    type: SqliteValue | undefined,
    guid: SqliteValue | undefined,
  ): string {
    const typeName = OWNER_TYPES[String(intOf(type))];
    if (!typeName) return "";
    const target = this.ref(typeName, guid);
    if (target === null) return "";
    return `<${tag} version="2.0.0"><owner:type>${typeName}</owner:type>${guidElement("owner:id", target)}</${tag}>`;
  }

  private address(tag: string, row: SqliteRow, prefix: string): string {
    const fields = [
      "name",
      "addr1",
      "addr2",
      "addr3",
      "addr4",
      "phone",
      "fax",
      "email",
    ];
    const content = fields
      .map((field) => optionalText(`addr:${field}`, textOf(row[`${prefix}_${field}`])))
      .join("");
    return content === ""
      ? `<${tag} version="2.0.0"/>`
      : `<${tag} version="2.0.0">${content}</${tag}>`;
  }

  /** Sorted by GUID, as qof_object_foreach_sorted writes them. */
  private sorted(rows: readonly SqliteRow[]): SqliteRow[] {
    return [...rows].sort((a, b) =>
      compareBytes(guidOf(a.guid) ?? "", guidOf(b.guid) ?? ""),
    );
  }

  private readBusiness(): [string, string[]][] {
    const billterms = this.rows("billterms");
    const customers = this.rows("customers");
    const employees = this.rows("employees");
    const entries = this.rows("entries");
    const invoices = this.rows("invoices");
    const jobs = this.rows("jobs");
    const orders = this.rows("orders");
    const taxtables = this.rows("taxtables");
    const vendors = this.rows("vendors");
    const hasId = (row: SqliteRow): boolean => (textOf(row.id) ?? "") !== "";
    this.index("billterm", billterms);
    this.index("gncCustomer", customers.filter(hasId));
    this.index("gncEmployee", employees.filter(hasId));
    this.index("invoice", invoices.filter(hasId));
    this.index("gncJob", jobs.filter(hasId));
    this.index("order", orders.filter(hasId));
    this.index("taxtable", taxtables);
    this.index("gncVendor", vendors.filter(hasId));
    return [
      ["GncBillTerm", this.billTerms(billterms)],
      [
        "GncCustomer",
        this.sorted(customers.filter(hasId)).map((row) => this.customer(row)),
      ],
      [
        "GncEmployee",
        this.sorted(employees.filter(hasId)).map((row) => this.employee(row)),
      ],
      ["GncEntry", this.entries(entries)],
      [
        "GncInvoice",
        this.sorted(invoices.filter(hasId)).map((row) => this.invoice(row)),
      ],
      ["GncJob", this.sorted(jobs.filter(hasId)).map((row) => this.job(row))],
      ["GncOrder", this.sorted(orders.filter(hasId)).map((row) => this.order(row))],
      ["GncTaxTable", this.taxTables(taxtables)],
      ["GncVendor", this.sorted(vendors.filter(hasId)).map((row) => this.vendor(row))],
    ];
  }

  private billTerms(rows: readonly SqliteRow[]): string[] {
    // A term's child is derived on load: the (last) term naming it as parent.
    const childOf = new Map<string, string>();
    for (const row of rows) {
      const parent = this.ref("billterm", row.parent);
      if (parent !== null) childOf.set(parent, guidOf(row.guid) as string);
    }
    return this.sorted(rows).map((row) => {
      const guid = guidOf(row.guid) ?? refuse("a billing term has no GUID");
      let xml = `<gnc:GncBillTerm version="2.0.0">${guidElement("billterm:guid", guid)}`;
      xml += textElement("billterm:name", textOf(row.name));
      xml += textElement("billterm:desc", textOf(row.description));
      xml += `<billterm:refcount>${intOf(row.refcount)}</billterm:refcount>`;
      xml += `<billterm:invisible>${intOf(row.invisible)}</billterm:invisible>`;
      xml += slotsElement("billterm:slots", this.slots.frame(guid));
      const child = childOf.get(guid);
      if (child && child !== guid) xml += guidElement("billterm:child", child);
      xml += guidElement("billterm:parent", this.ref("billterm", row.parent));
      const discount = numericOf(row.discount_num, row.discount_denom);
      const type = textOf(row.type);
      if (type === "GNC_TERM_TYPE_DAYS") {
        xml += `<billterm:days>${optionalInt("bt-days:due-days", intOf(row.duedays))}${optionalInt("bt-days:disc-days", intOf(row.discountdays))}${optionalNumeric("bt-days:discount", discount)}</billterm:days>`;
      } else if (type === "GNC_TERM_TYPE_PROXIMO") {
        xml += `<billterm:proximo>${optionalInt("bt-prox:due-day", intOf(row.duedays))}${optionalInt("bt-prox:disc-day", intOf(row.discountdays))}${optionalNumeric("bt-prox:discount", discount)}${optionalInt("bt-prox:cutoff-day", intOf(row.cutoff))}</billterm:proximo>`;
      }
      return `${xml}</gnc:GncBillTerm>`;
    });
  }

  private customer(row: SqliteRow): string {
    const guid = guidOf(row.guid) as string;
    const taxIncluded =
      TAX_INCLUDED[String(intOf(row.tax_included))] ??
      refuse(`customer ${guid} has an unknown tax-included setting`);
    let xml = `<gnc:GncCustomer version="2.0.0">${guidElement("cust:guid", guid)}`;
    xml += textElement("cust:name", textOf(row.name));
    xml += textElement("cust:id", textOf(row.id));
    xml += this.address("cust:addr", row, "addr");
    xml += this.address("cust:shipaddr", row, "shipaddr");
    xml += optionalText("cust:notes", textOf(row.notes));
    xml += guidElement("cust:terms", this.ref("billterm", row.terms));
    xml += `<cust:taxincluded>${taxIncluded}</cust:taxincluded>`;
    xml += `<cust:active>${intOf(row.active)}</cust:active>`;
    xml += `<cust:discount>${numericOf(row.discount_num, row.discount_denom)}</cust:discount>`;
    xml += `<cust:credit>${numericOf(row.credit_num, row.credit_denom)}</cust:credit>`;
    xml += this.commodityRef("cust:currency", row.currency);
    xml += `<cust:use-tt>${intOf(row.tax_override)}</cust:use-tt>`;
    xml += guidElement("cust:taxtable", this.ref("taxtable", row.taxtable));
    xml += slotsElement("cust:slots", this.slots.frame(guid));
    return `${xml}</gnc:GncCustomer>`;
  }

  private employee(row: SqliteRow): string {
    const guid = guidOf(row.guid) as string;
    let xml = `<gnc:GncEmployee version="2.0.0">${guidElement("employee:guid", guid)}`;
    xml += textElement("employee:username", textOf(row.username));
    xml += textElement("employee:id", textOf(row.id));
    xml += this.address("employee:addr", row, "addr");
    xml += optionalText("employee:language", textOf(row.language));
    xml += optionalText("employee:acl", textOf(row.acl));
    xml += `<employee:active>${intOf(row.active)}</employee:active>`;
    xml += `<employee:workday>${numericOf(row.workday_num, row.workday_denom)}</employee:workday>`;
    xml += `<employee:rate>${numericOf(row.rate_num, row.rate_denom)}</employee:rate>`;
    xml += this.commodityRef("employee:currency", row.currency);
    xml += guidElement("employee:ccard", this.ref("account", row.ccard_guid));
    xml += slotsElement("employee:slots", this.slots.frame(guid));
    return `${xml}</gnc:GncEmployee>`;
  }

  private entries(rows: readonly SqliteRow[]): string[] {
    const saved: string[] = [];
    for (const row of this.sorted(rows)) {
      const guid = guidOf(row.guid) ?? refuse("an invoice entry has no GUID");
      const invoice = this.ref("invoice", row.invoice);
      const bill = this.ref("invoice", row.bill);
      const order = this.ref("order", row.order_guid);
      if (invoice === null && bill === null && order === null) continue;
      let xml = `<gnc:GncEntry version="2.0.0">${guidElement("entry:guid", guid)}`;
      xml += timeElement("entry:date", timestampOf(row.date) ?? EPOCH);
      xml += timeElement("entry:entered", timestampOf(row.date_entered) ?? EPOCH);
      xml += optionalText("entry:description", textOf(row.description));
      xml += optionalText("entry:action", textOf(row.action));
      xml += optionalText("entry:notes", textOf(row.notes));
      xml += optionalNumeric(
        "entry:qty",
        numericOf(row.quantity_num, row.quantity_denom),
      );
      xml += guidElement("entry:i-acct", this.ref("account", row.i_acct));
      xml += optionalNumeric(
        "entry:i-price",
        numericOf(row.i_price_num, row.i_price_denom),
      );
      xml += optionalNumeric(
        "entry:i-discount",
        numericOf(row.i_discount_num, row.i_discount_denom),
      );
      if (invoice !== null) {
        const discountType = textOf(row.i_disc_type) ?? "";
        const discountHow = textOf(row.i_disc_how) ?? "";
        if (!AMOUNT_TYPE_NAMES.has(discountType) || !DISCOUNT_HOWS.has(discountHow)) {
          refuse(`invoice entry ${guid} has an unknown discount setting`);
        }
        xml += guidElement("entry:invoice", invoice);
        xml += `<entry:i-disc-type>${discountType}</entry:i-disc-type>`;
        xml += `<entry:i-disc-how>${discountHow}</entry:i-disc-how>`;
        xml += `<entry:i-taxable>${intOf(row.i_taxable)}</entry:i-taxable>`;
        xml += `<entry:i-taxincluded>${intOf(row.i_taxincluded)}</entry:i-taxincluded>`;
      }
      xml += guidElement("entry:i-taxtable", this.ref("taxtable", row.i_taxtable));
      xml += guidElement("entry:b-acct", this.ref("account", row.b_acct));
      xml += optionalNumeric(
        "entry:b-price",
        numericOf(row.b_price_num, row.b_price_denom),
      );
      if (bill !== null) {
        xml += guidElement("entry:bill", bill);
        xml += `<entry:billable>${intOf(row.billable)}</entry:billable>`;
        xml += this.owner("entry:billto", row.billto_type, row.billto_guid);
        xml += `<entry:b-taxable>${intOf(row.b_taxable)}</entry:b-taxable>`;
        xml += `<entry:b-taxincluded>${intOf(row.b_taxincluded)}</entry:b-taxincluded>`;
        const payment = PAYMENT_TYPES[String(intOf(row.b_paytype))] ?? null;
        xml += optionalText("entry:b-pay", payment);
      }
      xml += guidElement("entry:b-taxtable", this.ref("taxtable", row.b_taxtable));
      xml += guidElement("entry:order", order);
      xml += slotsElement("entry:slots", this.slots.frame(guid));
      saved.push(`${xml}</gnc:GncEntry>`);
    }
    return saved;
  }

  private invoice(row: SqliteRow): string {
    const guid = guidOf(row.guid) as string;
    let xml = `<gnc:GncInvoice version="2.0.0">${guidElement("invoice:guid", guid)}`;
    xml += textElement("invoice:id", textOf(row.id));
    xml += this.owner("invoice:owner", row.owner_type, row.owner_guid);
    xml += timeElement("invoice:opened", timestampOf(row.date_opened) ?? EPOCH);
    // An unposted invoice has no date_posted (NULL); GnuCash's XML omits it.
    const posted = timestampOf(row.date_posted);
    if (posted !== null) xml += timeElement("invoice:posted", posted);
    xml += guidElement("invoice:terms", this.ref("billterm", row.terms));
    xml += optionalText("invoice:billing_id", textOf(row.billing_id));
    xml += optionalText("invoice:notes", textOf(row.notes));
    xml += `<invoice:active>${intOf(row.active)}</invoice:active>`;
    xml += guidElement("invoice:posttxn", this.ref("transaction", row.post_txn));
    xml += guidElement("invoice:postlot", this.ref("lot", row.post_lot));
    xml += guidElement("invoice:postacc", this.ref("account", row.post_acc));
    xml += this.commodityRef("invoice:currency", row.currency);
    xml += this.owner("invoice:billto", row.billto_type, row.billto_guid);
    xml += optionalNumeric(
      "invoice:charge-amt",
      numericOf(row.charge_amt_num, row.charge_amt_denom),
    );
    xml += slotsElement("invoice:slots", this.slots.frame(guid));
    return `${xml}</gnc:GncInvoice>`;
  }

  private job(row: SqliteRow): string {
    const guid = guidOf(row.guid) as string;
    let xml = `<gnc:GncJob version="2.0.0">${guidElement("job:guid", guid)}`;
    xml += textElement("job:id", textOf(row.id));
    xml += textElement("job:name", textOf(row.name));
    xml += optionalText("job:reference", textOf(row.reference));
    xml += this.owner("job:owner", row.owner_type, row.owner_guid);
    xml += `<job:active>${intOf(row.active)}</job:active>`;
    xml += slotsElement("job:slots", this.slots.frame(guid));
    return `${xml}</gnc:GncJob>`;
  }

  private order(row: SqliteRow): string {
    const guid = guidOf(row.guid) as string;
    let xml = `<gnc:GncOrder version="2.0.0">${guidElement("order:guid", guid)}`;
    xml += textElement("order:id", textOf(row.id));
    xml += this.owner("order:owner", row.owner_type, row.owner_guid);
    xml += timeElement("order:opened", timestampOf(row.date_opened) ?? EPOCH);
    const closed = timestampOf(row.date_closed);
    if (closed !== null) xml += timeElement("order:closed", closed);
    xml += optionalText("order:notes", textOf(row.notes));
    xml += optionalText("order:reference", textOf(row.reference));
    xml += `<order:active>${intOf(row.active)}</order:active>`;
    xml += slotsElement("order:slots", this.slots.frame(guid));
    return `${xml}</gnc:GncOrder>`;
  }

  /** An account's colon-separated full name, for ordering tax-table lines. */
  private fullName(guid: string | null): string {
    const names: string[] = [];
    let node = guid === null ? undefined : this.accounts.get(guid);
    while (node?.parent) {
      names.unshift(textOf(node.row.name) ?? "");
      node = node.parent;
    }
    return names.join(":");
  }

  private taxTables(rows: readonly SqliteRow[]): string[] {
    const childOf = new Map<string, string>();
    for (const row of rows) {
      const parent = this.ref("taxtable", row.parent);
      if (parent !== null) childOf.set(parent, guidOf(row.guid) as string);
    }
    const linesByTable = new Map<string, { name: string; xml: string }[]>();
    for (const line of this.rows("taxtable_entries", "id")) {
      const table = this.ref("taxtable", line.taxtable);
      if (table === null) continue;
      const accountGuid = guidOf(line.account);
      const account = this.ref("account", line.account);
      if (accountGuid !== null && account === null)
        refuse("a tax-table line refers to a missing account");
      const type =
        AMOUNT_TYPES[String(intOf(line.type))] ??
        refuse("a tax-table line has an unknown amount type");
      const xml = `<gnc:GncTaxTableEntry>${guidElement("tte:acct", account)}<tte:amount>${numericOf(line.amount_num, line.amount_denom)}</tte:amount><tte:type>${type}</tte:type></gnc:GncTaxTableEntry>`;
      const list = linesByTable.get(table) ?? [];
      list.push({ name: this.fullName(account), xml });
      linesByTable.set(table, list);
    }
    return this.sorted(rows).map((row) => {
      const guid = guidOf(row.guid) ?? refuse("a tax table has no GUID");
      let xml = `<gnc:GncTaxTable version="2.0.0">${guidElement("taxtable:guid", guid)}`;
      xml += textElement("taxtable:name", textOf(row.name));
      xml += `<taxtable:refcount>${intOf(row.refcount)}</taxtable:refcount>`;
      xml += `<taxtable:invisible>${intOf(row.invisible)}</taxtable:invisible>`;
      const child = childOf.get(guid);
      if (child && child !== guid) xml += guidElement("taxtable:child", child);
      xml += guidElement("taxtable:parent", this.ref("taxtable", row.parent));
      // gncTaxTableAddEntry keeps lines sorted by account full name.
      const lines = [...(linesByTable.get(guid) ?? [])].sort((a, b) =>
        compareBytes(a.name, b.name),
      );
      xml += element("taxtable:entries", lines.map((line) => line.xml).join(""));
      xml += slotsElement("taxtable:slots", this.slots.frame(guid));
      return `${xml}</gnc:GncTaxTable>`;
    });
  }

  private vendor(row: SqliteRow): string {
    const guid = guidOf(row.guid) as string;
    const taxIncluded = textOf(row.tax_inc) ?? "";
    if (!TAX_INCLUDED_NAMES.has(taxIncluded))
      refuse(`vendor ${guid} has an unknown tax-included setting`);
    let xml = `<gnc:GncVendor version="2.0.0">${guidElement("vendor:guid", guid)}`;
    xml += textElement("vendor:name", textOf(row.name));
    xml += textElement("vendor:id", textOf(row.id));
    xml += this.address("vendor:addr", row, "addr");
    xml += optionalText("vendor:notes", textOf(row.notes));
    xml += guidElement("vendor:terms", this.ref("billterm", row.terms));
    xml += `<vendor:taxincluded>${taxIncluded}</vendor:taxincluded>`;
    xml += `<vendor:active>${intOf(row.active)}</vendor:active>`;
    xml += this.commodityRef("vendor:currency", row.currency);
    xml += `<vendor:use-tt>${intOf(row.tax_override)}</vendor:use-tt>`;
    xml += guidElement("vendor:taxtable", this.ref("taxtable", row.tax_table));
    xml += slotsElement("vendor:slots", this.slots.frame(guid));
    return `${xml}</gnc:GncVendor>`;
  }
}

/**
 * Renders an open GnuCash SQLite book as the GnuCash XML desktop GnuCash
 * would write for it. Throws {@linkcode BookFormatError} for anything it
 * cannot carry across losslessly (see the module comment).
 */
export function gnucashSqliteToXml(db: SqliteDatabase): string {
  return new SqliteBookReader(db).read();
}

/**
 * Reads GnuCash SQLite book bytes into a {@linkcode GncXmlDocument}, the
 * same model {@linkcode readBookDocument} returns for an XML book. With
 * `options.maxXmlBytes`, a book whose converted XML text is larger is
 * refused with {@linkcode BookTooLargeError} before it is parsed -- the
 * same bound an XML upload gets, since the parsed document's memory
 * follows the XML text's size, whichever file format it came from.
 */
export async function readSqliteBookDocument(
  bytes: Uint8Array,
  wasm: WebAssembly.Module,
  options: ReadBookOptions = {},
): Promise<GncXmlDocument> {
  const db = await openSqliteDatabase(bytes, wasm);
  let xml: string;
  try {
    xml = gnucashSqliteToXml(db);
  } finally {
    db.close();
  }
  const limit = options.maxXmlBytes;
  if (limit !== undefined && utf8ByteLength(xml) > limit) {
    throw new BookTooLargeError(limit);
  }
  const document = GncXmlDocument.parse(xml);
  document.accounts();
  document.transactions();
  return document;
}
