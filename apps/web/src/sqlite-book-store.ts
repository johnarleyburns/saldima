// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Solution B: a Durable Object SQLite-backed large-book store for plain
 * GnuCash ledgers (commodities, accounts, transactions, splits, prices,
 * statements).
 *
 * The DO already runs SQLite (`new_sqlite_classes: ["Book"]`). Large plain
 * ledgers are streamed from uploaded XML chunks directly into `gcw_lb_*`
 * tables without ever building a full GncXmlDocument, and read back through
 * `SqliteBookDocument` (a GncXmlDocument-compatible facade whose queries are
 * bounded by the page/report being rendered). Rich books (lots, business
 * objects, scheduled transactions, budgets, template transactions, any
 * unmodelled KVP slots, or a price database on import) are detected while
 * streaming and fall back to the in-memory compact document (Solution A);
 * the fallback never touches the live book because staging rows are
 * discarded before promotion.
 */

import {
  addDays,
  addMoney,
  type CommodityRef,
  type CreateAccountInput,
  type CreateCommodityInput,
  type CreatePriceInput,
  type CreateStatementInput,
  equalsMoney,
  GncXmlDocument,
  GncXmlError,
  type Guid,
  isStandardTransactionVersion,
  type Money,
  money,
  negateMoney,
  normalizeMoney,
  type PostTransactionIds,
  type PostTransactionInput,
  parseXmlAttributes,
  type ReverseTransactionInput,
  rational,
  StreamingXmlParser,
  subtractMoney,
  type TransactionQueryOptions,
  type TransactionQueryPage,
  type UpdateAccountInput,
  type UpdateCommodityInput,
  type UpdatePriceInput,
  type UpdateStatementInput,
  type UpdateTransactionInput,
  type UpdateTransactionSplitInput,
  type XmlAccount,
  type XmlCommodity,
  type XmlPrice,
  type XmlSplit,
  type XmlStatement,
  type XmlTransaction,
} from "@saldima/gnucash";
import {
  deleteLargeBookAccount,
  deleteLargeBookBook,
  deleteLargeBookCommodity,
  deleteLargeBookPrice,
  deleteLargeBookRows,
  deleteLargeBookSplit,
  deleteLargeBookStatement,
  deleteLargeBookTransaction,
  dropLargeBookIndexes,
  ensureLargeBookIndexes,
  promoteStagedLargeBook,
} from "./data-access/sqlite-books.ts";

export interface BookSqlCursor {
  toArray(): Array<Record<string, unknown>>;
  [Symbol.iterator]?(): Iterator<Record<string, unknown>>;
}

export interface BookSqlLike {
  exec(query: string, ...bindings: Array<string | number | null>): BookSqlCursor;
  /** Encrypts text for storage (`sealed-sql.ts`); reads come back opened. */
  seal(text: string): string;
  /**
   * Durable Object SQLite forbids raw BEGIN/COMMIT; `Book` supplies its
   * storage's transactionSync here so multi-statement writes stay atomic
   * (and roll back on any thrown error) without nested SQL transactions.
   */
  transactionSync?<T>(closure: () => T): T;
  /** Blocks other events on this DO while a large import swaps indexes. */
  blockConcurrencyWhile?<T>(closure: () => Promise<T>): Promise<T>;
}

export class UnsupportedLargeBookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedLargeBookError";
  }
}

/** Decompressed XML above this size is stored in DO SQLite large-book mode. */
export const SQLITE_BOOK_THRESHOLD_BYTES = 16 * 1024 * 1024;

/** Uncompressed XML byte estimate: gzip's trailing ISIZE for gzip, raw length otherwise. */
export function bookXmlByteLength(bytes: Uint8Array): number {
  if (bytes.byteLength >= 18 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + bytes.byteLength - 4, 4);
    return view.getUint32(0, true);
  }
  return bytes.byteLength;
}

export function ensureSqliteBookSchema(sql: BookSqlLike): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS gcw_lb_meta (
    book_id TEXT PRIMARY KEY,
    book_guid TEXT NOT NULL,
    v2_attributes TEXT NOT NULL,
    book_attributes TEXT NOT NULL,
    store_id TEXT NOT NULL DEFAULT ''
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS gcw_lb_commodities (
    book_id TEXT NOT NULL,
    ord INTEGER NOT NULL,
    space TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT,
    fraction INTEGER,
    xcode TEXT,
    quote_source TEXT,
    quote_tz TEXT,
    get_quotes INTEGER NOT NULL DEFAULT 0,
    field_order TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (book_id, ord),
    UNIQUE (book_id, space, id)
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS gcw_lb_accounts (
    book_id TEXT NOT NULL,
    ord INTEGER NOT NULL,
    guid TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    parent_guid TEXT,
    commodity_space TEXT,
    commodity_id TEXT,
    commodity_scu INTEGER,
    code TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    notes TEXT,
    color TEXT,
    hidden INTEGER NOT NULL DEFAULT 0,
    placeholder INTEGER NOT NULL DEFAULT 0,
    tax_related INTEGER NOT NULL DEFAULT 0,
    tax_us_code TEXT,
    tax_us_payer_name_source TEXT,
    tax_us_copy_number TEXT,
    equity_type TEXT,
    field_order TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (book_id, guid)
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS gcw_lb_transactions (
    book_id TEXT NOT NULL,
    ord INTEGER NOT NULL,
    guid TEXT NOT NULL,
    currency_space TEXT,
    currency_id TEXT,
    num TEXT NOT NULL DEFAULT '',
    date_posted TEXT NOT NULL,
    date_entered TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    notes TEXT,
    doc_link TEXT,
    statement_guid TEXT,
    simplefin_id TEXT,
    closing INTEGER NOT NULL DEFAULT 0,
    voided INTEGER NOT NULL DEFAULT 0,
    void_reason TEXT,
    void_time TEXT,
    void_former_notes TEXT,
    reversed_by TEXT,
    splits_wrapped INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (book_id, ord)
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS gcw_lb_splits (
    book_id TEXT NOT NULL,
    ord INTEGER NOT NULL,
    guid TEXT NOT NULL,
    tx_guid TEXT NOT NULL,
    account_guid TEXT NOT NULL,
    memo TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL DEFAULT '',
    reconcile_state TEXT NOT NULL DEFAULT 'n',
    reconcile_date TEXT,
    value_num TEXT NOT NULL,
    value_den TEXT NOT NULL,
    quantity_num TEXT NOT NULL,
    quantity_den TEXT NOT NULL,
    lot_guid TEXT,
    void_former_value_num TEXT,
    void_former_value_den TEXT,
    void_former_quantity_num TEXT,
    void_former_quantity_den TEXT,
    PRIMARY KEY (book_id, ord)
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS gcw_lb_daily_balances (
    book_id TEXT NOT NULL,
    account_guid TEXT NOT NULL,
    day TEXT NOT NULL,
    value_num TEXT NOT NULL,
    value_den TEXT NOT NULL,
    PRIMARY KEY (book_id, account_guid, day)
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS gcw_lb_prices (
    book_id TEXT NOT NULL,
    ord INTEGER NOT NULL,
    guid TEXT NOT NULL,
    commodity_space TEXT NOT NULL,
    commodity_id TEXT NOT NULL,
    currency_space TEXT NOT NULL,
    currency_id TEXT NOT NULL,
    time TEXT NOT NULL,
    source TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT '',
    value_num TEXT NOT NULL,
    value_den TEXT NOT NULL,
    PRIMARY KEY (book_id, guid)
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS gcw_lb_statements (
    book_id TEXT NOT NULL,
    ord INTEGER NOT NULL,
    guid TEXT NOT NULL,
    account_guid TEXT NOT NULL,
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    beginning_num TEXT NOT NULL,
    beginning_den TEXT NOT NULL,
    ending_num TEXT NOT NULL,
    ending_den TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    reconciled_at TEXT,
    PRIMARY KEY (book_id, guid)
  )`);
  ensureLargeBookIndexes(sql);
  ensureAccountColumns(sql);
}

/** Additive migration for existing large-book SQLite workspaces (preserves every row). */
function ensureAccountColumns(sql: BookSqlLike): void {
  const columns = rowsOf<{ name: string }>(
    sql,
    "PRAGMA table_info(gcw_lb_accounts)",
  ).map((row) => String(row.name));
  if (!columns.includes("notes")) {
    sql.exec("ALTER TABLE gcw_lb_accounts ADD COLUMN notes TEXT");
  }
  if (!columns.includes("color")) {
    sql.exec("ALTER TABLE gcw_lb_accounts ADD COLUMN color TEXT");
  }
  if (!columns.includes("tax_us_payer_name_source")) {
    sql.exec("ALTER TABLE gcw_lb_accounts ADD COLUMN tax_us_payer_name_source TEXT");
  }
  if (!columns.includes("tax_us_copy_number")) {
    sql.exec("ALTER TABLE gcw_lb_accounts ADD COLUMN tax_us_copy_number TEXT");
  }
  if (!columns.includes("equity_type")) {
    sql.exec("ALTER TABLE gcw_lb_accounts ADD COLUMN equity_type TEXT");
  }
}

const MAX_SQL_PARAMS = 90;

type SqlValue = string | number | null;

function insertRows(
  sql: BookSqlLike,
  table: string,
  columns: readonly string[],
  rows: ReadonlyArray<readonly SqlValue[]>,
): void {
  if (rows.length === 0) return;
  const rowsPerStatement = Math.max(1, Math.floor(MAX_SQL_PARAMS / columns.length));
  const placeholders = `(${columns.map(() => "?").join(", ")})`;
  const prefix = `INSERT INTO ${table} (${columns.join(", ")}) VALUES `;
  for (let start = 0; start < rows.length; start += rowsPerStatement) {
    const chunk = rows.slice(start, start + rowsPerStatement);
    const bindings: SqlValue[] = [];
    for (const row of chunk) bindings.push(...row);
    sql.exec(`${prefix}${chunk.map(() => placeholders).join(", ")}`, ...bindings);
  }
}

function sqlLiteral(value: SqlValue): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Bulk-insert path for the streaming importer. Durable Object SQLite caps
 * bound parameters per statement (100), so multi-row bound INSERTs are
 * limited to ~9-11 rows at a time and 350k+ rows would mean tens of
 * thousands of round trips. Import values are plain XML text/numeric
 * fields, so SQLite string literals (with `'` doubled, the only escape)
 * let one statement carry hundreds of rows without touching bind limits;
 * every table/column name here is a hard-coded constant.
 */
function insertProjectedRows(
  sql: BookSqlLike,
  table: string,
  columns: ReadonlyArray<readonly [number, string]>,
  rows: ReadonlyArray<readonly SqlValue[]>,
): void {
  if (rows.length === 0) return;
  const projected = rows.map((row) => columns.map(([index]) => row[index] ?? null));
  const names = columns.map(([, name]) => name);
  const prefix = `INSERT INTO ${table} (${names.join(", ")}) VALUES `;
  // Keep each SQL statement well under workerd's statement-size limit; long
  // descriptions/memos shorten a batch while ordinary ledger rows still pack
  // ~100 rows per statement.
  const MAX_STATEMENT_CHARS = 12 * 1024;
  let tuples: string[] = [];
  let length = 0;
  const flush = (): void => {
    if (tuples.length === 0) return;
    sql.exec(`${prefix}${tuples.join(", ")}`);
    tuples = [];
    length = 0;
  };
  for (const row of projected) {
    const tuple = `(${row.map((value) => sqlLiteral(value)).join(", ")})`;
    if (tuples.length > 0 && length + tuple.length + 2 > MAX_STATEMENT_CHARS) {
      flush();
    }
    tuples.push(tuple);
    length += tuple.length + 2;
  }
  flush();
}

function inTransaction<T>(sql: BookSqlLike, fn: () => T): T {
  return sql.transactionSync ? sql.transactionSync(fn) : fn();
}

function rowsOf<T>(sql: BookSqlLike, query: string, ...bindings: SqlValue[]): T[] {
  return sql
    .exec(query, ...bindings)
    .toArray()
    .map(withQuantity) as unknown as T[];
}

function* iterateCursor(cursor: BookSqlCursor): Generator<Record<string, unknown>> {
  if (typeof cursor[Symbol.iterator] === "function") {
    for (const row of cursor as Iterable<Record<string, unknown>>) {
      yield withQuantity(row);
    }
    return;
  }
  for (const row of cursor.toArray()) yield withQuantity(row);
}

/**
 * A split's quantity nearly always equals its value. Sealing it twice would
 * double the work on every row, so an equal one is stored as this mark.
 */
const SAME_AS_VALUE = "=";

function withQuantity(row: Record<string, unknown>): Record<string, unknown> {
  if (row.quantity_num === SAME_AS_VALUE) row.quantity_num = row.value_num;
  if (row.s_quantity_num === SAME_AS_VALUE) row.s_quantity_num = row.s_value_num;
  if (row.void_former_quantity_num === SAME_AS_VALUE) {
    row.void_former_quantity_num = row.void_former_value_num;
  }
  if (row.s_void_former_quantity_num === SAME_AS_VALUE) {
    row.s_void_former_quantity_num = row.s_void_former_value_num;
  }
  return row;
}

function sealOrNull(sql: BookSqlLike, text: string | null): string | null {
  return text === null ? null : sql.seal(text);
}

/** `value_num, value_den, quantity_num, quantity_den` as stored. */
function sealedAmounts(
  sql: BookSqlLike,
  value: Money,
  quantity: Money,
): [string, string, string, string] {
  return [
    sql.seal(value.num.toString()),
    value.denom.toString(),
    quantity.num === value.num ? SAME_AS_VALUE : sql.seal(quantity.num.toString()),
    quantity.denom.toString(),
  ];
}

function asString(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function asNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function asNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function asBool(value: unknown): boolean {
  return Number(value ?? 0) !== 0;
}

function xmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function xmlLeaf(name: string, value: string): string {
  const escaped = xmlEscape(value);
  return escaped === "" ? `<${name}/>` : `<${name}>${escaped}</${name}>`;
}

function parseAttributes(raw: string): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const attributes: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") attributes[key] = value;
    }
    return attributes;
  } catch {
    return {};
  }
}

function serializeAttributes(attributes: Readonly<Record<string, string>>): string {
  let out = "";
  for (const [key, value] of Object.entries(attributes)) {
    out += ` ${key}="${value}"`;
  }
  return out;
}

function readMoney(num: unknown, denom: unknown): Money {
  return money(BigInt(asString(num) || "0"), BigInt(asString(denom) || "1"));
}

function orderList(fieldOrder: string): string[] {
  return fieldOrder
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function addOrderField(order: string[], field: string): string[] {
  return order.includes(field) ? order : [...order, field];
}

function removeOrderField(order: string[], field: string): string[] {
  return order.filter((entry) => entry !== field);
}

function orderText(order: readonly string[]): string {
  return order.join(",");
}

const DEFAULT_V2_ATTRIBUTES: Record<string, string> = {
  "xmlns:gnc": "http://www.gnucash.org/XML/gnc",
  "xmlns:act": "http://www.gnucash.org/XML/act",
  "xmlns:book": "http://www.gnucash.org/XML/book",
  "xmlns:cd": "http://www.gnucash.org/XML/cd",
  "xmlns:cmdty": "http://www.gnucash.org/XML/cmdty",
  "xmlns:slot": "http://www.gnucash.org/XML/slot",
  "xmlns:split": "http://www.gnucash.org/XML/split",
  "xmlns:trn": "http://www.gnucash.org/XML/trn",
  "xmlns:ts": "http://www.gnucash.org/XML/ts",
};

/** Decodes the same XML text entities as `GncXmlDocument` (`&amp;`, numeric refs, etc.). */
function decodeText(raw: string): string {
  const entities: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&apos;": "'",
  };
  return raw.replace(
    /&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g,
    (match, body: string) => {
      if (match in entities) return entities[match] as string;
      if (body.startsWith("#x") || body.startsWith("#X")) {
        return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
      }
      if (body.startsWith("#")) {
        return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
      }
      return match;
    },
  );
}

interface CapturedNode {
  name: string;
  attributes: Record<string, string>;
  children: CapturedNode[];
  text: string;
}

function localName(name: string): string {
  const colon = name.lastIndexOf(":");
  return colon === -1 ? name : name.slice(colon + 1);
}

function firstChild(node: CapturedNode, name: string): CapturedNode | undefined {
  return node.children.find((child) => localName(child.name) === name);
}

function childText(node: CapturedNode | undefined, name: string): string {
  if (!node) return "";
  return decodeText((firstChild(node, name)?.text ?? "").trim());
}

interface DailyAccumulator {
  num: bigint;
  den: bigint;
}

function addDaily(
  map: Map<string, DailyAccumulator>,
  accountGuid: string,
  day: string,
  value: Money,
): void {
  const key = `${accountGuid}\u0000${day}`;
  const existing = map.get(key);
  if (!existing) {
    map.set(key, { num: value.num, den: value.denom });
    return;
  }
  const sum = addMoney(money(existing.num, existing.den), value);
  map.set(key, { num: sum.num, den: sum.denom });
}

function dayOf(timestamp: string): string {
  return timestamp.slice(0, 10);
}

interface PendingSplit {
  readonly guid: string;
  readonly accountGuid: string;
  readonly memo: string;
  readonly action: string;
  readonly reconcileState: string;
  readonly reconcileDate: string | null;
  readonly value: Money;
  readonly quantity: Money;
}

/**
 * Streams a plain GnuCash XML ledger into `gcw_lb_*` staging rows, then
 * atomically promotes it over the target book on success. Throws
 * `UnsupportedLargeBookError` before promoting if the book contains any
 * feature outside the plain-ledger schema so the caller can fall back to the
 * compact in-memory document without touching the live book.
 */
export async function importPlainXmlToSqlite(
  sql: BookSqlLike,
  bookId: string,
  chunks: AsyncIterable<string>,
): Promise<void> {
  ensureSqliteBookSchema(sql);
  const stagingId = `${bookId}#__large_import__`;
  deleteLargeBookRows(sql, stagingId);
  inTransaction(sql, () => dropLargeBookIndexes(sql));

  const commodityRows: SqlValue[][] = [];
  const accountRows: SqlValue[][] = [];
  const daily = new Map<string, DailyAccumulator>();
  let commodityOrd = 0;
  let accountOrd = 0;
  let txOrd = 0;
  let splitOrd = 0;
  let metaGuid = "";
  let v2Attributes = "";
  let bookAttributes = "";

  let txRows: SqlValue[][] = [];
  let splitRows: SqlValue[][] = [];

  let atRoot = true;
  let inV2 = false;
  let inBook = false;
  let inTx = false;
  let inSplit = false;
  let inSplitsWrapper = false;
  let splitWrapped = false;
  let sawSplitWrapper = false;
  let pendingField: string | null = null;
  let pendingText = "";
  let captureStack: CapturedNode[] = [];
  let captureTarget: "commodity" | "account" | null = null;

  let txGuid = "";
  let txCurrencySpace = "";
  let txCurrencyId = "";
  let txHasCurrency = false;
  let txNum = "";
  let txDatePosted = "";
  let txDateEntered = "";
  let txDescription = "";
  let txContainer: "currency" | "date-posted" | "date-entered" | null = null;
  const txSeen = new Set<string>();
  let currentSplits: PendingSplit[] = [];

  let splitGuid = "";
  let splitAccountGuid = "";
  let splitMemo = "";
  let splitAction = "";
  let splitState = "";
  let splitReconcileDate: string | null = null;
  let splitValue = "";
  let splitQuantity = "";
  let splitContainer: "reconcile-date" | null = null;
  const splitSeen = new Set<string>();

  const unsupported = (what: string): never => {
    throw new UnsupportedLargeBookError(
      `large-book SQLite mode does not support ${what}`,
    );
  };

  const requireStandardVersion = (attributes: Record<string, string>): void => {
    const keys = Object.keys(attributes);
    if (keys.length > 1 || (keys.length === 1 && keys[0] !== "version")) {
      unsupported(`non-standard attributes (${keys.join(", ")})`);
    }
    if (attributes.version !== "2.0.0") {
      unsupported(`version ${attributes.version ?? "(missing)"}`);
    }
  };

  const startCapture = (name: string, attributes: Record<string, string>): void => {
    captureStack = [{ name, attributes, children: [], text: "" }];
  };

  const finishCapture = (node: CapturedNode): void => {
    const target = captureTarget;
    captureTarget = null;
    if (target === "commodity") {
      requireStandardVersion(node.attributes);
      const allowed = new Set([
        "space",
        "id",
        "name",
        "xcode",
        "fraction",
        "get_quotes",
        "quote_source",
        "quote_tz",
      ]);
      const order: string[] = [];
      const seen = new Set<string>();
      for (const child of node.children) {
        if (child.children.length > 0) unsupported(`nested field ${child.name}`);
        const field = localName(child.name);
        if (!allowed.has(field)) unsupported(`commodity field ${child.name}`);
        if (seen.has(field)) unsupported(`duplicate commodity field ${child.name}`);
        seen.add(field);
        order.push(field);
      }
      if (!seen.has("space") || !seen.has("id")) {
        unsupported("commodity without space/id");
      }
      const space = childText(node, "space");
      const id = childText(node, "id");
      if (!space || !id) unsupported("commodity without space/id");
      const has = (field: string): boolean => firstChild(node, field) !== undefined;
      const optionalString = (field: string): string | null => {
        const child = firstChild(node, field);
        return child ? decodeText(child.text.trim()) : null;
      };
      let fraction: number | null = null;
      if (has("fraction")) {
        const raw = childText(node, "fraction");
        if (!/^-?\d+$/.test(raw)) unsupported("non-integer commodity fraction");
        fraction = Number(raw);
        if (!Number.isSafeInteger(fraction))
          unsupported("oversized commodity fraction");
      }
      commodityRows.push([
        stagingId,
        commodityOrd++,
        space,
        id,
        optionalString("name"),
        fraction,
        optionalString("xcode"),
        optionalString("quote_source"),
        optionalString("quote_tz"),
        has("get_quotes") ? 1 : 0,
        orderText(order),
      ]);
      return;
    }
    if (target === "account") {
      requireStandardVersion(node.attributes);
      const allowed = new Set([
        "name",
        "id",
        "type",
        "commodity",
        "commodity-scu",
        "parent",
        "code",
        "description",
      ]);
      const order: string[] = [];
      const seen = new Set<string>();
      for (const child of node.children) {
        const field = localName(child.name);
        if (!allowed.has(field)) unsupported(`account field ${child.name}`);
        if (seen.has(field)) unsupported(`duplicate account field ${child.name}`);
        if (field === "commodity") {
          const inner = child.children.map((entry) => localName(entry.name));
          if (
            inner.length === 0 ||
            inner.some((entry) => entry !== "space" && entry !== "id") ||
            new Set(inner).size !== inner.length
          ) {
            unsupported("non-standard account commodity");
          }
          for (const entry of child.children) {
            if (entry.children.length > 0) unsupported("nested commodity field");
          }
        } else if (child.children.length > 0) {
          unsupported(`nested account field ${child.name}`);
        }
        seen.add(field);
        order.push(field);
      }
      if (!seen.has("name") || !seen.has("id") || !seen.has("type")) {
        unsupported("account without name/id/type");
      }
      const guid = childText(node, "id");
      if (!guid) unsupported("account without id");
      const commodityNode = firstChild(node, "commodity");
      let commoditySpace: string | null = null;
      let commodityId: string | null = null;
      if (commodityNode) {
        commoditySpace = childText(commodityNode, "space");
        commodityId = childText(commodityNode, "id");
        if (!commoditySpace || !commodityId) unsupported("empty account commodity");
      }
      let commodityScu: number | null = null;
      if (seen.has("commodity-scu")) {
        const raw = childText(node, "commodity-scu");
        if (!/^-?\d+$/.test(raw)) unsupported("non-integer account commodity-scu");
        commodityScu = Number(raw);
        if (!Number.isSafeInteger(commodityScu))
          unsupported("oversized account commodity-scu");
      }
      accountRows.push([
        stagingId,
        accountOrd++,
        guid,
        sql.seal(childText(node, "name")),
        childText(node, "type"),
        seen.has("parent") && childText(node, "parent")
          ? childText(node, "parent")
          : null,
        commoditySpace,
        commodityId,
        commodityScu,
        sql.seal(childText(node, "code")),
        sql.seal(childText(node, "description")),
        null,
        null,
        0,
        0,
        0,
        null,
        null,
        null,
        null,
        orderText(order),
      ]);
      return;
    }
    unsupported(`element ${node.name}`);
  };

  const beginTx = (): void => {
    inTx = true;
    inSplit = false;
    inSplitsWrapper = false;
    splitWrapped = true;
    sawSplitWrapper = false;
    txGuid = "";
    txCurrencySpace = "";
    txCurrencyId = "";
    txHasCurrency = false;
    txNum = "";
    txDatePosted = "";
    txDateEntered = "";
    txDescription = "";
    txContainer = null;
    txSeen.clear();
    currentSplits = [];
  };

  const beginSplit = (): void => {
    inSplit = true;
    splitGuid = "";
    splitAccountGuid = "";
    splitMemo = "";
    splitAction = "";
    splitState = "";
    splitReconcileDate = null;
    splitValue = "";
    splitQuantity = "";
    splitContainer = null;
    splitSeen.clear();
  };

  const finishSplit = (): void => {
    if (splitSeen.size === 0) {
      inSplit = false;
      return;
    }
    if (!splitGuid) unsupported("split without id");
    if (!splitAccountGuid) unsupported("split without account");
    if (!splitValue) unsupported("split without value");
    const value = rational(splitValue);
    const quantity = splitQuantity ? rational(splitQuantity) : value;
    currentSplits.push({
      guid: splitGuid,
      accountGuid: splitAccountGuid,
      memo: splitMemo,
      action: splitAction,
      reconcileState: splitState || "n",
      reconcileDate: splitReconcileDate,
      value,
      quantity,
    });
    inSplit = false;
  };

  function flushTxRows(): void {
    if (txRows.length === 0) return;
    const columns: Array<readonly [number, string]> = [
      [0, "book_id"],
      [1, "ord"],
      [2, "guid"],
      [3, "currency_space"],
      [4, "currency_id"],
    ];
    if (txRows.some((row) => row[5] !== "")) columns.push([5, "num"]);
    columns.push([6, "date_posted"], [7, "date_entered"], [8, "description"]);
    if (txRows.some((row) => row[19] !== 1)) columns.push([19, "splits_wrapped"]);
    insertProjectedRows(sql, "gcw_lb_transactions", columns, txRows);
    txRows = [];
  }

  function flushSplitRows(): void {
    if (splitRows.length === 0) return;
    const columns: Array<readonly [number, string]> = [
      [0, "book_id"],
      [1, "ord"],
      [2, "guid"],
      [3, "tx_guid"],
      [4, "account_guid"],
    ];
    if (splitRows.some((row) => row[5] !== "")) columns.push([5, "memo"]);
    if (splitRows.some((row) => row[6] !== "")) columns.push([6, "action"]);
    if (splitRows.some((row) => row[7] !== "n")) {
      columns.push([7, "reconcile_state"]);
    }
    if (splitRows.some((row) => row[8] !== null)) {
      columns.push([8, "reconcile_date"]);
    }
    columns.push(
      [9, "value_num"],
      [10, "value_den"],
      [11, "quantity_num"],
      [12, "quantity_den"],
    );
    if (splitRows.some((row) => row[13] !== null)) columns.push([13, "lot_guid"]);
    if (
      splitRows.some(
        (row) =>
          row[14] !== null || row[15] !== null || row[16] !== null || row[17] !== null,
      )
    ) {
      columns.push(
        [14, "void_former_value_num"],
        [15, "void_former_value_den"],
        [16, "void_former_quantity_num"],
        [17, "void_former_quantity_den"],
      );
    }
    insertProjectedRows(sql, "gcw_lb_splits", columns, splitRows);
    splitRows = [];
  }

  const finishTx = (): void => {
    if (!txGuid) unsupported("transaction without id");
    if (!txDatePosted) unsupported("transaction without date-posted");
    if (!txDateEntered) txDateEntered = txDatePosted;
    txRows.push([
      stagingId,
      txOrd++,
      txGuid,
      txHasCurrency ? txCurrencySpace : null,
      txHasCurrency ? txCurrencyId : null,
      sql.seal(txNum),
      txDatePosted,
      txDateEntered,
      sql.seal(txDescription),
      null,
      null,
      null,
      null,
      0,
      0,
      null,
      null,
      null,
      null,
      splitWrapped ? 1 : 0,
    ]);
    const day = dayOf(txDatePosted);
    for (const split of currentSplits) {
      splitRows.push([
        stagingId,
        splitOrd++,
        split.guid,
        txGuid,
        split.accountGuid,
        sql.seal(split.memo),
        split.action,
        split.reconcileState,
        split.reconcileDate,
        ...sealedAmounts(sql, split.value, split.quantity),
        null,
        null,
        null,
        null,
        null,
      ]);
      addDaily(daily, split.accountGuid, day, split.value);
    }
    currentSplits = [];
    if (txRows.length >= 1000) flushTxRows();
    if (splitRows.length >= 1000) flushSplitRows();
    inTx = false;
    inSplit = false;
    inSplitsWrapper = false;
    txContainer = null;
  };

  const handler = {
    open: (
      name: string,
      xml: string,
      attributeStart: number,
      attributeEnd: number,
      selfClosing: boolean,
    ): void => {
      if (captureStack.length > 0) {
        const parent = captureStack[captureStack.length - 1] as CapturedNode;
        const child: CapturedNode = {
          name,
          attributes: parseXmlAttributes(xml, attributeStart, attributeEnd),
          children: [],
          text: "",
        };
        parent.children.push(child);
        captureStack.push(child);
        void selfClosing;
        return;
      }
      if (pendingField !== null) return;
      if (inSplit) {
        if (name === "split:reconcile-date") {
          splitContainer = "reconcile-date";
          return;
        }
        if (name === "split:lot" || name === "split:slots") unsupported(name);
        let field = "";
        switch (name) {
          case "split:id":
            field = "id";
            break;
          case "split:account":
            field = "account";
            break;
          case "split:memo":
            field = "memo";
            break;
          case "split:action":
            field = "action";
            break;
          case "split:reconciled-state":
            field = "reconciled-state";
            break;
          case "split:value":
            field = "value";
            break;
          case "split:quantity":
            field = "quantity";
            break;
          case "ts:date":
            if (splitContainer !== "reconcile-date") unsupported("ts:date in split");
            field = "reconcile-date";
            break;
          default:
            unsupported(`split field ${name}`);
        }
        if (splitSeen.has(field)) unsupported(`duplicate split field ${name}`);
        splitSeen.add(field);
        pendingField = field;
        pendingText = "";
        return;
      }
      if (inTx) {
        if (name === "trn:slots" || name === "trn:lot") unsupported(name);
        if (name === "trn:currency") {
          txHasCurrency = true;
          txContainer = "currency";
          return;
        }
        if (name === "trn:date-posted") {
          txContainer = "date-posted";
          return;
        }
        if (name === "trn:date-entered") {
          txContainer = "date-entered";
          return;
        }
        if (name === "trn:splits") {
          if (sawSplitWrapper) unsupported("duplicate trn:splits");
          sawSplitWrapper = true;
          splitWrapped = true;
          inSplitsWrapper = true;
          return;
        }
        if (name === "trn:split") {
          if (inSplitsWrapper) {
            // wrapped split, expected
          } else {
            if (sawSplitWrapper) unsupported("split outside trn:splits");
            splitWrapped = false;
          }
          beginSplit();
          return;
        }
        let field = "";
        if (name === "trn:id") field = "id";
        else if (name === "trn:num") field = "num";
        else if (name === "trn:description") field = "description";
        else if (name === "cmdty:space" || name === "cmdty:id") {
          if (txContainer !== "currency") unsupported(name);
          field = name === "cmdty:space" ? "currency-space" : "currency-id";
        } else if (name === "ts:date") {
          if (txContainer === "date-posted") field = "date-posted";
          else if (txContainer === "date-entered") field = "date-entered";
          else unsupported("ts:date in transaction");
        } else {
          unsupported(`transaction field ${name}`);
        }
        if (txSeen.has(field)) unsupported(`duplicate transaction field ${name}`);
        txSeen.add(field);
        pendingField = field;
        pendingText = "";
        return;
      }
      if (inBook) {
        if (name === "book:id") {
          if (pendingField !== null) unsupported("nested book:id");
          pendingField = "bookGuid";
          pendingText = "";
          return;
        }
        if (name === "gnc:count-data") return;
        if (name === "gnc:commodity") {
          captureTarget = "commodity";
          startCapture(name, parseXmlAttributes(xml, attributeStart, attributeEnd));
          return;
        }
        if (name === "gnc:account") {
          captureTarget = "account";
          startCapture(name, parseXmlAttributes(xml, attributeStart, attributeEnd));
          return;
        }
        if (name === "gnc:transaction") {
          if (!isStandardTransactionVersion(xml, attributeStart, attributeEnd)) {
            unsupported("non-standard transaction attributes");
          }
          beginTx();
          return;
        }
        unsupported(`book element ${name}`);
      }
      if (inV2) {
        if (name === "gnc:count-data") return;
        if (name === "gnc:book") {
          bookAttributes = JSON.stringify(
            parseXmlAttributes(xml, attributeStart, attributeEnd),
          );
          inBook = true;
          return;
        }
        unsupported(`element ${name} before gnc:book`);
      }
      if (name === "gnc-v2") {
        if (!atRoot) unsupported("duplicate gnc-v2");
        atRoot = false;
        v2Attributes = JSON.stringify(
          parseXmlAttributes(xml, attributeStart, attributeEnd),
        );
        inV2 = true;
        return;
      }
      unsupported(`root element ${name}`);
    },
    close: (name: string): void => {
      if (captureStack.length > 0) {
        const popped = captureStack.pop() as CapturedNode;
        if (captureStack.length === 0) {
          finishCapture(popped);
        }
        return;
      }
      if (pendingField !== null) {
        const value = decodeText(pendingText.trim());
        if (pendingField === "bookGuid") metaGuid = value;
        else if (pendingField === "id") {
          if (inSplit) splitGuid = value;
          else txGuid = value;
        } else if (pendingField === "account") splitAccountGuid = value;
        else if (pendingField === "memo") splitMemo = value;
        else if (pendingField === "action") splitAction = value;
        else if (pendingField === "reconciled-state") splitState = value;
        else if (pendingField === "reconcile-date") splitReconcileDate = value || null;
        else if (pendingField === "value") splitValue = value;
        else if (pendingField === "quantity") splitQuantity = value;
        else if (pendingField === "num") txNum = value;
        else if (pendingField === "description") txDescription = value;
        else if (pendingField === "currency-space") txCurrencySpace = value;
        else if (pendingField === "currency-id") txCurrencyId = value;
        else if (pendingField === "date-posted") txDatePosted = value;
        else if (pendingField === "date-entered") txDateEntered = value;
        pendingField = null;
        pendingText = "";
        return;
      }
      if (inSplit) {
        if (name === "split:reconcile-date") {
          splitContainer = null;
          return;
        }
        if (name === "trn:split") finishSplit();
        return;
      }
      if (inTx) {
        if (
          name === "trn:currency" ||
          name === "trn:date-posted" ||
          name === "trn:date-entered"
        ) {
          txContainer = null;
          return;
        }
        if (name === "trn:splits") {
          inSplitsWrapper = false;
          return;
        }
        if (name === "gnc:transaction") {
          finishTx();
          return;
        }
        return;
      }
      if (name === "gnc:book") {
        inBook = false;
        return;
      }
      if (name === "gnc-v2") {
        inV2 = false;
        return;
      }
    },
    text: (xml: string, start: number, end: number): void => {
      if (captureStack.length > 0) {
        const current = captureStack[captureStack.length - 1] as CapturedNode;
        current.text += xml.slice(start, end);
        return;
      }
      if (pendingField !== null) pendingText += xml.slice(start, end);
    },
  };

  const parser = new StreamingXmlParser(handler);
  try {
    let buffered = "";
    const feed = (text: string): void => {
      if (!text) return;
      inTransaction(sql, () => parser.feed(text));
    };
    for await (const chunk of chunks) {
      buffered += chunk;
      if (buffered.length >= 1024 * 1024) {
        feed(buffered);
        buffered = "";
      }
    }
    inTransaction(sql, () => {
      if (buffered) parser.feed(buffered);
      buffered = "";
      parser.end();
      flushTxRows();
      flushSplitRows();
      if (!metaGuid) unsupported("book without book:id");
      if (accountRows.length === 0) unsupported("book without accounts");
      insertRows(
        sql,
        "gcw_lb_commodities",
        [
          "book_id",
          "ord",
          "space",
          "id",
          "name",
          "fraction",
          "xcode",
          "quote_source",
          "quote_tz",
          "get_quotes",
          "field_order",
        ],
        commodityRows,
      );
      insertRows(
        sql,
        "gcw_lb_accounts",
        [
          "book_id",
          "ord",
          "guid",
          "name",
          "type",
          "parent_guid",
          "commodity_space",
          "commodity_id",
          "commodity_scu",
          "code",
          "description",
          "notes",
          "color",
          "hidden",
          "placeholder",
          "tax_related",
          "tax_us_code",
          "tax_us_payer_name_source",
          "tax_us_copy_number",
          "equity_type",
          "field_order",
        ],
        accountRows,
      );
      const dailyRows: SqlValue[][] = [];
      for (const [key, value] of daily) {
        const separator = key.indexOf("\u0000");
        const accountGuid = key.slice(0, separator);
        const day = key.slice(separator + 1);
        dailyRows.push([
          stagingId,
          accountGuid,
          day,
          sql.seal(value.num.toString()),
          value.den.toString(),
        ]);
      }
      insertRows(
        sql,
        "gcw_lb_daily_balances",
        ["book_id", "account_guid", "day", "value_num", "value_den"],
        dailyRows,
      );
      insertRows(
        sql,
        "gcw_lb_meta",
        ["book_id", "book_guid", "v2_attributes", "book_attributes", "store_id"],
        [[stagingId, metaGuid, v2Attributes, bookAttributes, ""]],
      );
    });
    inTransaction(sql, () => {
      promoteStagedLargeBook(sql, bookId, stagingId);
      ensureLargeBookIndexes(sql);
    });
  } catch (error) {
    deleteLargeBookRows(sql, stagingId);
    throw error;
  } finally {
    inTransaction(sql, () => ensureLargeBookIndexes(sql));
  }
}

export class SqliteBookStore {
  constructor(private readonly sql: BookSqlLike) {
    ensureSqliteBookSchema(sql);
  }

  has(bookId: string): boolean {
    return (
      (rowsOf<{ n: number }>(
        this.sql,
        "SELECT count(*) AS n FROM gcw_lb_meta WHERE book_id = ?",
        bookId,
      )[0]?.n ?? 0) > 0
    );
  }

  get(bookId: string): SqliteBookDocument | null {
    const row = rowsOf<{ store_id: string }>(
      this.sql,
      "SELECT store_id FROM gcw_lb_meta WHERE book_id = ? LIMIT 1",
      bookId,
    )[0];
    if (!row) return null;
    const storeId = asString(row.store_id) || bookId;
    return new SqliteBookDocument(this.sql, storeId, bookId);
  }

  async importXml(
    bookId: string,
    chunks: AsyncIterable<string>,
  ): Promise<SqliteBookDocument> {
    const run = async (): Promise<SqliteBookDocument> => {
      await importPlainXmlToSqlite(this.sql, bookId, chunks);
      return this.get(bookId) as SqliteBookDocument;
    };
    return this.sql.blockConcurrencyWhile ? this.sql.blockConcurrencyWhile(run) : run();
  }

  remove(bookId: string): void {
    deleteLargeBookBook(this.sql, bookId);
  }
}

interface AccountRow {
  guid: string;
  name: string;
  type: string;
  parent_guid: string | null;
  commodity_space: string | null;
  commodity_id: string | null;
  commodity_scu: number | null;
  code: string;
  description: string;
  notes: string | null;
  color: string | null;
  hidden: number;
  placeholder: number;
  tax_related: number;
  tax_us_code: string | null;
  tax_us_payer_name_source: string | null;
  tax_us_copy_number: string | null;
  equity_type: string | null;
  field_order: string;
}

interface TransactionRow {
  ord: number;
  guid: string;
  currency_space: string | null;
  currency_id: string | null;
  num: string;
  date_posted: string;
  date_entered: string;
  description: string;
  notes: string | null;
  doc_link: string | null;
  statement_guid: string | null;
  simplefin_id: string | null;
  closing: number;
  voided: number;
  void_reason: string | null;
  void_time: string | null;
  void_former_notes: string | null;
  reversed_by: string | null;
  splits_wrapped: number;
}

interface SplitRow {
  ord: number;
  guid: string;
  tx_guid: string;
  account_guid: string;
  memo: string;
  action: string;
  reconcile_state: string;
  reconcile_date: string | null;
  value_num: string;
  value_den: string;
  quantity_num: string;
  quantity_den: string;
  lot_guid: string | null;
  void_former_value_num: string | null;
  void_former_value_den: string | null;
  void_former_quantity_num: string | null;
  void_former_quantity_den: string | null;
}

interface PriceRow {
  guid: string;
  commodity_space: string;
  commodity_id: string;
  currency_space: string;
  currency_id: string;
  time: string;
  source: string;
  type: string;
  value_num: string;
  value_den: string;
}

interface StatementRow {
  guid: string;
  account_guid: string;
  period_start: string;
  period_end: string;
  beginning_num: string;
  beginning_den: string;
  ending_num: string;
  ending_den: string;
  source: string;
  created_at: string;
  reconciled_at: string | null;
}

const TRANSACTION_COLUMNS =
  "ord, guid, currency_space, currency_id, num, date_posted, date_entered, description, notes, doc_link, statement_guid, simplefin_id, closing, voided, void_reason, void_time, void_former_notes, reversed_by, splits_wrapped";

const SPLIT_COLUMNS =
  "ord, guid, tx_guid, account_guid, memo, action, reconcile_state, reconcile_date, value_num, value_den, quantity_num, quantity_den, lot_guid, void_former_value_num, void_former_value_den, void_former_quantity_num, void_former_quantity_den";

const ACCOUNT_COLUMNS =
  "guid, name, type, parent_guid, commodity_space, commodity_id, commodity_scu, code, description, notes, color, hidden, placeholder, tax_related, tax_us_code, tax_us_payer_name_source, tax_us_copy_number, equity_type, field_order";

const PRICE_COLUMNS =
  "guid, commodity_space, commodity_id, currency_space, currency_id, time, source, type, value_num, value_den";

const STATEMENT_COLUMNS =
  "guid, account_guid, period_start, period_end, beginning_num, beginning_den, ending_num, ending_den, source, created_at, reconciled_at";

export class SqliteBookDocument extends GncXmlDocument {
  /** Small book-level tables are cached for the DO/facade lifetime and invalidated on mutation. */
  private accountsCache: {
    list: XmlAccount[];
    byGuid: Map<string, XmlAccount>;
  } | null = null;
  private closingGuidCache: Set<string> | null = null;
  private bookGuidCache: string | null = null;
  /** Totals already added up, by account and day; emptied by any change. */
  private readonly balanceCache = new Map<string, Money>();
  private transactionDepth = 0;

  constructor(
    private readonly sql: BookSqlLike,
    /** Data-generation id stored in the `book_id` column of every `gcw_lb_*` data table. */
    private readonly bookId: string,
    /** Logical book id keying `gcw_lb_meta` (differs from `bookId` after a generation swap). */
    private readonly metaBookId: string = bookId,
  ) {
    super();
  }

  private inTransaction<T>(fn: () => T): T {
    if (this.transactionDepth > 0) return fn();
    const run = (): T => {
      this.transactionDepth += 1;
      try {
        return fn();
      } catch (error) {
        // The rows roll back, so nothing read meanwhile may be kept.
        this.accountsCache = null;
        this.closingGuidCache = null;
        this.balanceCache.clear();
        throw error;
      } finally {
        this.transactionDepth -= 1;
      }
    };
    return inTransaction(this.sql, run);
  }

  /**
   * Runs one multi-step MCP tool atomically. Nested per-method transactions
   * join this outer SQLite transaction instead of starting a second one, so
   * any later throw rolls the whole tool's writes back.
   */
  runAtomically<T>(fn: () => T): T {
    return this.inTransaction(fn);
  }

  protected override assertRichFeature(feature: string): void {
    throw new GncXmlError(
      `This is a large-book plain ledger stored in SQLite; ${feature} are not available in this book. Export it as XML and import it as a smaller book to edit ${feature}.`,
    );
  }

  private query<T>(queryText: string, ...bindings: SqlValue[]): T[] {
    return rowsOf<T>(this.sql, queryText, ...bindings);
  }

  private maxOrd(
    table:
      | "gcw_lb_commodities"
      | "gcw_lb_accounts"
      | "gcw_lb_transactions"
      | "gcw_lb_splits"
      | "gcw_lb_prices"
      | "gcw_lb_statements",
  ): number {
    const row = this.query<{ max_ord: number | null }>(
      `SELECT max(ord) AS max_ord FROM ${table} WHERE book_id = ?`,
      this.bookId,
    )[0];
    return row?.max_ord === null || row?.max_ord === undefined
      ? -1
      : Number(row.max_ord);
  }

  override bookGuid(): string {
    if (this.bookGuidCache === null) {
      this.bookGuidCache = asString(
        this.query<{ book_guid: string }>(
          "SELECT book_guid FROM gcw_lb_meta WHERE book_id = ?",
          this.metaBookId,
        )[0]?.book_guid,
      );
    }
    return this.bookGuidCache;
  }

  override commodities(): XmlCommodity[] {
    return this.query<{
      space: string;
      id: string;
      name: string | null;
      fraction: number | null;
    }>(
      "SELECT space, id, name, fraction FROM gcw_lb_commodities WHERE book_id = ? ORDER BY ord",
      this.bookId,
    ).map((row) => ({
      space: row.space,
      id: row.id,
      name: row.name === null ? null : row.name,
      fraction: row.fraction === null ? null : Number(row.fraction),
      cusip: null,
      getQuotes: false,
      quoteSource: null,
      quoteTimezone: null,
      displaySymbol: null,
    }));
  }

  override ensureCommodity(ref: CommodityRef, fraction = 100): void {
    const existing = this.query<{ n: number }>(
      "SELECT count(*) AS n FROM gcw_lb_commodities WHERE book_id = ? AND space = ? AND id = ?",
      this.bookId,
      ref.space,
      ref.id,
    )[0]?.n;
    if (Number(existing ?? 0) > 0) return;
    this.sql.exec(
      `INSERT INTO gcw_lb_commodities
       (book_id, ord, space, id, name, fraction, xcode, quote_source, quote_tz, get_quotes, field_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      this.bookId,
      this.maxOrd("gcw_lb_commodities") + 1,
      ref.space,
      ref.id,
      null,
      fraction,
      null,
      null,
      null,
      0,
      "space,id,fraction",
    );
  }

  override createCommodity(input: CreateCommodityInput): XmlCommodity {
    const space = input.space.trim();
    const id = input.id.trim();
    if (!space || !id) {
      throw new GncXmlError("Commodity namespace and symbol are required.");
    }
    const duplicate = this.query<{ n: number }>(
      "SELECT count(*) AS n FROM gcw_lb_commodities WHERE book_id = ? AND space = ? AND id = ?",
      this.bookId,
      space,
      id,
    )[0]?.n;
    if (Number(duplicate ?? 0) > 0) {
      throw new GncXmlError(`commodity ${space}:${id} already exists`);
    }
    const name = input.name?.trim() ? input.name.trim() : null;
    const fraction = input.fraction ?? 100;
    if (!Number.isInteger(fraction) || fraction < 1) {
      throw new GncXmlError("fraction must be a whole number of 1 or more");
    }
    const order = ["space", "id", ...(name !== null ? ["name"] : []), "fraction"];
    this.sql.exec(
      `INSERT INTO gcw_lb_commodities
       (book_id, ord, space, id, name, fraction, xcode, quote_source, quote_tz, get_quotes, field_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      this.bookId,
      this.maxOrd("gcw_lb_commodities") + 1,
      space,
      id,
      name,
      fraction,
      null,
      null,
      null,
      0,
      orderText(order),
    );
    return this.commodities().find(
      (commodity) => commodity.space === space && commodity.id === id,
    ) as XmlCommodity;
  }

  override updateCommodity(
    space: string,
    id: string,
    patch: UpdateCommodityInput,
  ): XmlCommodity {
    const row = this.query<{
      name: string | null;
      fraction: number | null;
      field_order: string;
    }>(
      "SELECT name, fraction, field_order FROM gcw_lb_commodities WHERE book_id = ? AND space = ? AND id = ? LIMIT 1",
      this.bookId,
      space,
      id,
    )[0];
    if (!row) throw new GncXmlError(`unknown commodity ${space}:${id}`);
    if (patch.fraction !== undefined && patch.fraction !== null) {
      if (!Number.isInteger(patch.fraction) || patch.fraction < 1) {
        throw new GncXmlError("fraction must be a whole number of 1 or more");
      }
    }
    let name = row.name;
    let order = orderList(row.field_order);
    if (patch.name !== undefined) {
      name = patch.name?.trim() ? patch.name.trim() : null;
      if (name !== null) order = addOrderField(order, "name");
      else order = removeOrderField(order, "name");
    }
    const fraction =
      patch.fraction === undefined
        ? row.fraction
        : patch.fraction === null
          ? null
          : patch.fraction;
    if (fraction !== null) order = addOrderField(order, "fraction");
    this.sql.exec(
      "UPDATE gcw_lb_commodities SET name = ?, fraction = ?, field_order = ? WHERE book_id = ? AND space = ? AND id = ?",
      name,
      fraction,
      orderText(order),
      this.bookId,
      space,
      id,
    );
    return this.commodities().find(
      (commodity) => commodity.space === space && commodity.id === id,
    ) as XmlCommodity;
  }

  override commodityInUse(space: string, id: string): boolean {
    const account =
      this.query<{ n: number }>(
        "SELECT count(*) AS n FROM gcw_lb_accounts WHERE book_id = ? AND commodity_space = ? AND commodity_id = ?",
        this.bookId,
        space,
        id,
      )[0]?.n ?? 0;
    if (Number(account) > 0) return true;
    const transaction =
      this.query<{ n: number }>(
        "SELECT count(*) AS n FROM gcw_lb_transactions WHERE book_id = ? AND currency_space = ? AND currency_id = ?",
        this.bookId,
        space,
        id,
      )[0]?.n ?? 0;
    if (Number(transaction) > 0) return true;
    const price =
      this.query<{ n: number }>(
        "SELECT count(*) AS n FROM gcw_lb_prices WHERE book_id = ? AND ((commodity_space = ? AND commodity_id = ?) OR (currency_space = ? AND currency_id = ?))",
        this.bookId,
        space,
        id,
        space,
        id,
      )[0]?.n ?? 0;
    return Number(price) > 0;
  }

  override deleteCommodity(space: string, id: string): void {
    const existing = this.query<{ n: number }>(
      "SELECT count(*) AS n FROM gcw_lb_commodities WHERE book_id = ? AND space = ? AND id = ?",
      this.bookId,
      space,
      id,
    )[0]?.n;
    if (Number(existing ?? 0) === 0) return;
    if (this.commodityInUse(space, id)) {
      throw new GncXmlError(`commodity ${space}:${id} is in use and cannot be deleted`);
    }
    deleteLargeBookCommodity(this.sql, this.bookId, space, id);
  }

  override accounts(): XmlAccount[] {
    if (this.accountsCache === null) {
      const list = this.query<AccountRow>(
        `SELECT ${ACCOUNT_COLUMNS} FROM gcw_lb_accounts WHERE book_id = ? ORDER BY ord`,
        this.bookId,
      ).map((row) => this.accountFromRow(row));
      this.accountsCache = {
        list,
        byGuid: new Map(list.map((account) => [account.guid, account])),
      };
    }
    return this.accountsCache.list;
  }

  override account(guid: string): XmlAccount | undefined {
    // Accounts are a small book-level table; loading it once avoids the
    // N+1 per-ancestor/per-row queries `accountPath`/MCP account views
    // otherwise issue against SQLite.
    return (
      this.accountsCache?.byGuid.get(guid) ??
      this.accounts().find((account) => account.guid === guid)
    );
  }

  private accountFromRow(row: AccountRow): XmlAccount {
    return {
      guid: asString(row.guid),
      name: asString(row.name),
      type: asString(row.type),
      parentGuid: asNullableString(row.parent_guid),
      commodity:
        row.commodity_space === null || row.commodity_id === null
          ? null
          : { space: row.commodity_space, id: row.commodity_id },
      commodityScu: asNullableNumber(row.commodity_scu),
      code: asString(row.code),
      description: asString(row.description),
      notes: asString(row.notes),
      color: asNullableString(row.color),
      hidden: asBool(row.hidden),
      placeholder: asBool(row.placeholder),
      taxRelated: asBool(row.tax_related),
      taxUsCode: asNullableString(row.tax_us_code),
      taxUsPayerNameSource: asNullableString(row.tax_us_payer_name_source),
      taxUsCopyNumber: asNullableString(row.tax_us_copy_number),
      equityType: asNullableString(row.equity_type),
      higherBalanceLimit: null,
      lowerBalanceLimit: null,
      balanceLimitIncludesSubaccounts: false,
      autoInterestTransfer: false,
    };
  }

  override createAccount(input: CreateAccountInput, guid: Guid): XmlAccount {
    if (this.account(guid)) throw new GncXmlError(`duplicate account ${guid}`);
    const order = [
      "name",
      "id",
      "type",
      "commodity",
      "commodity-scu",
      ...(input.parentGuid ? ["parent"] : []),
      "code",
      "description",
    ];
    const inputTaxCode =
      input.taxUsCode === undefined ||
      input.taxUsCode === null ||
      input.taxUsCode === ""
        ? null
        : input.taxUsCode;
    const inputPayer =
      input.taxUsPayerNameSource === undefined ||
      input.taxUsPayerNameSource === null ||
      input.taxUsPayerNameSource === ""
        ? null
        : input.taxUsPayerNameSource;
    const inputCopy =
      input.taxUsCopyNumber === undefined ||
      input.taxUsCopyNumber === null ||
      input.taxUsCopyNumber === ""
        ? null
        : input.taxUsCopyNumber;
    const inputTaxRelated =
      input.taxRelated !== undefined
        ? input.taxRelated
        : Boolean(inputTaxCode || inputPayer || inputCopy);
    this.sql.exec(
      `INSERT INTO gcw_lb_accounts
       (book_id, ord, guid, name, type, parent_guid, commodity_space, commodity_id, commodity_scu, code, description, notes, color, hidden, placeholder, tax_related, tax_us_code, tax_us_payer_name_source, tax_us_copy_number, equity_type, field_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      this.bookId,
      this.maxOrd("gcw_lb_accounts") + 1,
      guid,
      this.sql.seal(input.name),
      input.type,
      input.parentGuid,
      input.commodity.space,
      input.commodity.id,
      input.commodityScu ?? 100,
      this.sql.seal(input.code ?? ""),
      this.sql.seal(input.description ?? ""),
      sealOrNull(this.sql, input.notes ?? null),
      input.color ?? null,
      input.hidden ? 1 : 0,
      input.placeholder ? 1 : 0,
      inputTaxRelated ? 1 : 0,
      inputTaxCode,
      inputPayer,
      inputCopy,
      input.equityType ?? null,
      orderText(order),
    );
    this.accountsCache = null;
    return this.account(guid) as XmlAccount;
  }

  override updateAccount(guid: string, patch: UpdateAccountInput): XmlAccount {
    const row = this.query<AccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM gcw_lb_accounts WHERE book_id = ? AND guid = ? LIMIT 1`,
      this.bookId,
      guid,
    )[0];
    if (!row) throw new GncXmlError(`unknown account ${guid}`);
    const current = this.accountFromRow(row);
    let order = orderList(row.field_order);
    if (patch.name !== undefined) order = addOrderField(order, "name");
    if (patch.type !== undefined) order = addOrderField(order, "type");
    if (patch.parentGuid !== undefined) {
      order =
        patch.parentGuid === null
          ? removeOrderField(order, "parent")
          : addOrderField(order, "parent");
    }
    if (patch.code !== undefined) order = addOrderField(order, "code");
    if (patch.description !== undefined) {
      order = addOrderField(order, "description");
    }
    const taxUsCode =
      patch.taxUsCode !== undefined
        ? patch.taxUsCode === null || patch.taxUsCode === ""
          ? null
          : patch.taxUsCode
        : current.taxUsCode;
    const taxUsPayerNameSource =
      patch.taxUsPayerNameSource !== undefined
        ? patch.taxUsPayerNameSource === null || patch.taxUsPayerNameSource === ""
          ? null
          : patch.taxUsPayerNameSource
        : current.taxUsPayerNameSource;
    const taxUsCopyNumber =
      patch.taxUsCopyNumber !== undefined
        ? patch.taxUsCopyNumber === null || patch.taxUsCopyNumber === ""
          ? null
          : patch.taxUsCopyNumber
        : current.taxUsCopyNumber;
    const hasTaxEntries = Boolean(taxUsCode || taxUsPayerNameSource || taxUsCopyNumber);
    const taxRelated =
      patch.taxRelated !== undefined
        ? patch.taxRelated
        : patch.taxUsCode !== undefined
          ? taxUsCode !== null || hasTaxEntries
          : patch.taxUsPayerNameSource !== undefined ||
              patch.taxUsCopyNumber !== undefined
            ? hasTaxEntries
              ? true
              : current.taxRelated
            : current.taxRelated;
    const next: XmlAccount = {
      ...current,
      name: patch.name ?? current.name,
      type: patch.type ?? current.type,
      parentGuid:
        patch.parentGuid !== undefined ? patch.parentGuid : current.parentGuid,
      code: patch.code ?? current.code,
      description: patch.description ?? current.description,
      notes: patch.notes === undefined ? current.notes : (patch.notes ?? ""),
      color: patch.color === undefined ? current.color : patch.color || null,
      hidden: patch.hidden ?? current.hidden,
      placeholder: patch.placeholder ?? current.placeholder,
      taxUsCode,
      taxRelated,
      taxUsPayerNameSource,
      taxUsCopyNumber,
      equityType:
        patch.equityType === undefined
          ? current.equityType
          : patch.equityType === null || patch.equityType === ""
            ? null
            : patch.equityType,
    };
    this.sql.exec(
      `UPDATE gcw_lb_accounts
       SET name = ?, type = ?, parent_guid = ?, code = ?, description = ?, notes = ?, color = ?, hidden = ?, placeholder = ?, tax_related = ?, tax_us_code = ?, tax_us_payer_name_source = ?, tax_us_copy_number = ?, equity_type = ?, field_order = ?
       WHERE book_id = ? AND guid = ?`,
      this.sql.seal(next.name),
      next.type,
      next.parentGuid,
      this.sql.seal(next.code),
      this.sql.seal(next.description),
      sealOrNull(this.sql, next.notes || null),
      next.color,
      next.hidden ? 1 : 0,
      next.placeholder ? 1 : 0,
      next.taxRelated ? 1 : 0,
      next.taxUsCode,
      next.taxUsPayerNameSource,
      next.taxUsCopyNumber,
      next.equityType,
      orderText(order),
      this.bookId,
      guid,
    );
    this.accountsCache = null;
    return this.account(guid) as XmlAccount;
  }

  override deleteAccount(guid: string): void {
    if (!this.account(guid)) return;
    deleteLargeBookAccount(this.sql, this.bookId, guid);
    this.accountsCache = null;
  }

  override transaction(guid: string): XmlTransaction | undefined {
    const rows = this.query<TransactionRow>(
      `SELECT ${TRANSACTION_COLUMNS} FROM gcw_lb_transactions WHERE book_id = ? AND guid = ? LIMIT 1`,
      this.bookId,
      guid,
    );
    return this.transactionsFromRows(rows)[0];
  }

  override transactions(): XmlTransaction[] {
    const rows = this.query<TransactionRow>(
      `SELECT ${TRANSACTION_COLUMNS} FROM gcw_lb_transactions WHERE book_id = ? ORDER BY ord`,
      this.bookId,
    );
    return this.transactionsFromRows(rows);
  }

  private transactionsFromRows(rows: readonly TransactionRow[]): XmlTransaction[] {
    if (rows.length === 0) return [];
    const splitsByTx = new Map<string, XmlSplit[]>();
    for (let start = 0; start < rows.length; start += 80) {
      const guids = rows.slice(start, start + 80).map((row) => row.guid);
      const placeholders = guids.map(() => "?").join(", ");
      const splitRows = this.query<SplitRow>(
        `SELECT ${SPLIT_COLUMNS} FROM gcw_lb_splits WHERE book_id = ? AND tx_guid IN (${placeholders}) ORDER BY ord`,
        this.bookId,
        ...guids,
      );
      for (const split of splitRows) {
        const mapped: XmlSplit = {
          guid: split.guid,
          accountGuid: split.account_guid,
          memo: split.memo,
          action: split.action,
          reconcileState: split.reconcile_state,
          reconcileDate: split.reconcile_date,
          value: readMoney(split.value_num, split.value_den),
          quantity: readMoney(split.quantity_num, split.quantity_den),
          lotGuid: split.lot_guid,
          voidFormerValue:
            split.void_former_value_num === null
              ? null
              : readMoney(split.void_former_value_num, split.void_former_value_den),
          voidFormerQuantity:
            split.void_former_quantity_num === null
              ? null
              : readMoney(
                  split.void_former_quantity_num,
                  split.void_former_quantity_den,
                ),
        };
        const list = splitsByTx.get(split.tx_guid);
        if (list) list.push(mapped);
        else splitsByTx.set(split.tx_guid, [mapped]);
      }
    }
    return rows.map((row) => ({
      guid: row.guid,
      currency:
        row.currency_space === null || row.currency_id === null
          ? null
          : { space: row.currency_space, id: row.currency_id },
      datePosted: row.date_posted,
      dateEntered: row.date_entered,
      num: row.num,
      description: row.description,
      notes: row.notes ?? "",
      splits: splitsByTx.get(row.guid) ?? [],
      docLink: row.doc_link,
      statementGuid: row.statement_guid,
      simplefinId: row.simplefin_id,
      voided: asBool(row.voided),
      voidReason: row.void_reason,
      voidTime: row.void_time,
      reversedBy: row.reversed_by,
    }));
  }

  override transactionsMatching(
    options: TransactionQueryOptions = {},
  ): TransactionQueryPage {
    const filterParts = ["t.book_id = ?"];
    const filterBindings: SqlValue[] = [this.bookId];
    if (options.accountGuid !== undefined) {
      filterParts.push(
        "EXISTS (SELECT 1 FROM gcw_lb_splits s WHERE s.book_id = t.book_id AND s.account_guid = ? AND s.tx_guid = t.guid)",
      );
      filterBindings.push(options.accountGuid);
    }
    const accountOnly = filterParts.slice();
    const accountBindings = filterBindings.slice();
    const fromDay = options.from?.slice(0, 10);
    const toDay = options.to?.slice(0, 10);
    const toBound = toDay === undefined ? undefined : addDays(toDay, 1);
    if (fromDay !== undefined) {
      filterParts.push("t.date_posted >= ?");
      filterBindings.push(fromDay);
    }
    if (toBound !== undefined) {
      filterParts.push("t.date_posted < ?");
      filterBindings.push(toBound);
    }
    const lower =
      fromDay === undefined
        ? 0
        : Number(
            this.query<{ n: number }>(
              `SELECT count(*) AS n FROM gcw_lb_transactions t WHERE ${accountOnly.join(" AND ")} AND t.date_posted < ?`,
              ...accountBindings,
              fromDay,
            )[0]?.n ?? 0,
          );
    const upperExclusive = Number(
      this.query<{ n: number }>(
        toBound === undefined
          ? `SELECT count(*) AS n FROM gcw_lb_transactions t WHERE ${accountOnly.join(" AND ")}`
          : `SELECT count(*) AS n FROM gcw_lb_transactions t WHERE ${accountOnly.join(" AND ")} AND t.date_posted < ?`,
        ...(toBound === undefined ? accountBindings : [...accountBindings, toBound]),
      )[0]?.n ?? 0,
    );
    const totalMatched = Math.max(0, upperExclusive - lower);
    const effectiveUpper =
      options.cursor !== undefined
        ? Math.min(options.cursor, upperExclusive)
        : upperExclusive;
    const relativeUpper = Math.max(0, effectiveUpper - lower);
    const sliceStartRelative =
      options.limit === undefined ? 0 : Math.max(0, relativeUpper - options.limit);
    const count = relativeUpper - sliceStartRelative;
    let transactions: XmlTransaction[] = [];
    if (count > 0) {
      const offset = totalMatched - relativeUpper;
      const rows = this.query<TransactionRow>(
        `SELECT ${TRANSACTION_COLUMNS.split(", ")
          .map((column) => `t.${column}`)
          .join(", ")}
         FROM gcw_lb_transactions t
         WHERE ${filterParts.join(" AND ")}
         ORDER BY t.date_posted DESC, t.guid ASC
         LIMIT ? OFFSET ?`,
        ...filterBindings,
        count,
        offset,
      );
      transactions = this.transactionsFromRows(rows);
    }
    const nextCursorAbs = lower + sliceStartRelative;
    return {
      transactions,
      totalMatched,
      ...(sliceStartRelative > 0 ? { nextCursor: nextCursorAbs } : {}),
    };
  }

  searchTransactions(options: {
    readonly query: string;
    readonly accountGuid?: string;
    readonly from?: string;
    readonly to?: string;
    readonly limit?: number;
  }): { transactions: XmlTransaction[]; totalMatched: number } {
    const filterParts = ["t.book_id = ?"];
    const filterBindings: SqlValue[] = [this.bookId];
    if (options.accountGuid !== undefined) {
      filterParts.push(
        "EXISTS (SELECT 1 FROM gcw_lb_splits s WHERE s.book_id = t.book_id AND s.account_guid = ? AND s.tx_guid = t.guid)",
      );
      filterBindings.push(options.accountGuid);
    }
    const fromDay = options.from?.slice(0, 10);
    const toDay = options.to?.slice(0, 10);
    const toBound = toDay === undefined ? undefined : addDays(toDay, 1);
    if (fromDay !== undefined) {
      filterParts.push("t.date_posted >= ?");
      filterBindings.push(fromDay);
    }
    if (toBound !== undefined) {
      filterParts.push("t.date_posted < ?");
      filterBindings.push(toBound);
    }
    const needle = options.query.trim().toLowerCase();
    // The text is sealed in the database, so it is matched here, row by row.
    const bySplit = this.transactionsWithSplitText(needle);
    const rows: TransactionRow[] = [];
    let totalMatched = 0;
    for (const raw of iterateCursor(
      this.sql.exec(
        `SELECT ${TRANSACTION_COLUMNS.split(", ")
          .map((column) => `t.${column}`)
          .join(", ")}
         FROM gcw_lb_transactions t
         WHERE ${filterParts.join(" AND ")}
         ORDER BY t.date_posted DESC, t.guid ASC`,
        ...filterBindings,
      ),
    )) {
      const row = raw as unknown as TransactionRow;
      const matches =
        bySplit.has(row.guid) ||
        [row.description, row.num, row.notes].some((text) =>
          (text ?? "").toLowerCase().includes(needle),
        );
      if (!matches) continue;
      totalMatched += 1;
      if (options.limit === undefined || rows.length < options.limit) rows.push(row);
    }
    return { transactions: this.transactionsFromRows(rows), totalMatched };
  }

  /** Transactions with a split whose memo or account name contains `needle`. */
  private transactionsWithSplitText(needle: string): Set<string> {
    const accounts = new Set(
      this.accounts()
        .filter((account) => account.name.toLowerCase().includes(needle))
        .map((account) => account.guid),
    );
    const found = new Set<string>();
    for (const accountGuid of accounts) {
      for (const row of this.query<{ tx_guid: string }>(
        "SELECT DISTINCT tx_guid FROM gcw_lb_splits WHERE book_id = ? AND account_guid = ?",
        this.bookId,
        accountGuid,
      )) {
        found.add(row.tx_guid);
      }
    }
    for (const row of iterateCursor(
      this.sql.exec(
        "SELECT tx_guid, memo FROM gcw_lb_splits WHERE book_id = ? AND memo <> ''",
        this.bookId,
      ),
    )) {
      if (asString(row.memo).toLowerCase().includes(needle)) {
        found.add(asString(row.tx_guid));
      }
    }
    return found;
  }

  private closingGuids(): Set<string> {
    if (this.closingGuidCache === null) {
      const guids = new Set<string>();
      for (const row of this.query<{ guid: string }>(
        "SELECT guid FROM gcw_lb_transactions WHERE book_id = ? AND closing = 1",
        this.bookId,
      )) {
        guids.add(asString(row.guid));
      }
      this.closingGuidCache = guids;
    }
    return this.closingGuidCache;
  }

  override transactionIsClosing(guid: string): boolean {
    return this.closingGuids().has(guid);
  }

  override accountBalanceAsOf(accountGuid: string, asOf?: string): Money {
    const cacheKey = `${accountGuid} ${asOf?.slice(0, 10) ?? ""}`;
    const cached = this.balanceCache.get(cacheKey);
    if (cached) return cached;
    const rows =
      asOf === undefined
        ? this.query<{ value_num: string; value_den: string }>(
            "SELECT value_num, value_den FROM gcw_lb_daily_balances WHERE book_id = ? AND account_guid = ? ORDER BY day ASC",
            this.bookId,
            accountGuid,
          )
        : this.query<{ value_num: string; value_den: string }>(
            "SELECT value_num, value_den FROM gcw_lb_daily_balances WHERE book_id = ? AND account_guid = ? AND day <= ? ORDER BY day ASC",
            this.bookId,
            accountGuid,
            asOf.slice(0, 10),
          );
    let total = money(0n);
    for (const row of rows) {
      total = addMoney(total, readMoney(row.value_num, row.value_den));
    }
    this.balanceCache.set(cacheKey, total);
    return total;
  }

  override *transactionGuids(): Generator<string> {
    const cursor = this.sql.exec(
      "SELECT guid FROM gcw_lb_transactions WHERE book_id = ? ORDER BY ord",
      this.bookId,
    );
    for (const row of iterateCursor(cursor)) yield asString(row.guid);
  }

  private addDailyBalance(accountGuid: string, day: string, delta: Money): void {
    this.balanceCache.clear();
    const existing = this.query<{ value_num: string; value_den: string }>(
      "SELECT value_num, value_den FROM gcw_lb_daily_balances WHERE book_id = ? AND account_guid = ? AND day = ? LIMIT 1",
      this.bookId,
      accountGuid,
      day,
    )[0];
    const next = existing
      ? addMoney(readMoney(existing.value_num, existing.value_den), delta)
      : delta;
    if (existing) {
      this.sql.exec(
        "UPDATE gcw_lb_daily_balances SET value_num = ?, value_den = ? WHERE book_id = ? AND account_guid = ? AND day = ?",
        this.sql.seal(next.num.toString()),
        next.denom.toString(),
        this.bookId,
        accountGuid,
        day,
      );
    } else {
      this.sql.exec(
        "INSERT INTO gcw_lb_daily_balances (book_id, account_guid, day, value_num, value_den) VALUES (?, ?, ?, ?, ?)",
        this.bookId,
        accountGuid,
        day,
        this.sql.seal(next.num.toString()),
        next.denom.toString(),
      );
    }
  }

  private transactionExists(guid: string): boolean {
    return (
      Number(
        this.query<{ n: number }>(
          "SELECT count(*) AS n FROM gcw_lb_transactions WHERE book_id = ? AND guid = ?",
          this.bookId,
          guid,
        )[0]?.n ?? 0,
      ) > 0
    );
  }

  private splitExists(guid: string): boolean {
    return (
      Number(
        this.query<{ n: number }>(
          "SELECT count(*) AS n FROM gcw_lb_splits WHERE book_id = ? AND guid = ?",
          this.bookId,
          guid,
        )[0]?.n ?? 0,
      ) > 0
    );
  }

  override postTransaction(
    input: PostTransactionInput,
    ids: PostTransactionIds,
  ): XmlTransaction {
    if (this.transactionExists(ids.transaction)) {
      throw new GncXmlError(`duplicate transaction ${ids.transaction}`);
    }
    if (input.splits.length < 2) {
      throw new GncXmlError("a transaction needs at least two splits");
    }
    if (input.splits.length !== ids.splits.length) {
      throw new GncXmlError("one split id is required per split");
    }
    let total = money(0n);
    for (const split of input.splits) total = addMoney(total, split.value);
    if (!equalsMoney(total, money(0n))) {
      throw new GncXmlError("split values must sum to zero");
    }
    const seen = new Set<string>();
    for (const splitGuid of ids.splits) {
      if (!splitGuid || seen.has(splitGuid) || this.splitExists(splitGuid)) {
        throw new GncXmlError(`duplicate split ${splitGuid}`);
      }
      seen.add(splitGuid);
    }
    const day = input.datePosted.slice(0, 10);
    this.inTransaction(() => {
      this.sql.exec(
        `INSERT INTO gcw_lb_transactions
         (book_id, ${TRANSACTION_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        this.bookId,
        this.maxOrd("gcw_lb_transactions") + 1,
        ids.transaction,
        input.currency.space,
        input.currency.id,
        this.sql.seal(input.num ?? ""),
        input.datePosted,
        input.dateEntered,
        this.sql.seal(input.description),
        sealOrNull(this.sql, input.notes ?? null),
        null,
        null,
        null,
        0,
        0,
        null,
        null,
        null,
        null,
        1,
      );
      let splitOrd = this.maxOrd("gcw_lb_splits") + 1;
      for (let index = 0; index < input.splits.length; index++) {
        const split = input.splits[index];
        const splitGuid = ids.splits[index];
        if (!split || !splitGuid) throw new GncXmlError("missing split id");
        const quantity = split.quantity ?? split.value;
        this.sql.exec(
          `INSERT INTO gcw_lb_splits
           (book_id, ${SPLIT_COLUMNS})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          this.bookId,
          splitOrd++,
          splitGuid,
          ids.transaction,
          split.accountGuid,
          this.sql.seal(split.memo ?? ""),
          split.action ?? "",
          split.reconcileState ?? "n",
          null,
          ...sealedAmounts(this.sql, split.value, quantity),
          split.lotGuid ?? null,
          null,
          null,
          null,
          null,
        );
        this.addDailyBalance(split.accountGuid, day, split.value);
      }
    });
    return this.transaction(ids.transaction) as XmlTransaction;
  }

  override updateTransaction(
    transactionGuid: string,
    input: UpdateTransactionInput,
  ): XmlTransaction {
    const existing = this.transaction(transactionGuid);
    if (!existing) throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    if (existing.voided) {
      throw new GncXmlError("A voided transaction cannot be edited; unvoid it first.");
    }
    const currency = input.currency ?? existing.currency;
    if (!currency) {
      throw new GncXmlError("This transaction has no currency to preserve.");
    }
    const datePosted = input.datePosted ?? existing.datePosted;
    const dateEntered = input.dateEntered ?? existing.dateEntered;
    const description = input.description ?? existing.description;
    const num = input.num ?? existing.num;
    const oldByGuid = new Map(existing.splits.map((split) => [split.guid, split]));
    let finalSplits: readonly UpdateTransactionSplitInput[];
    if (input.splits !== undefined) {
      if (input.splits.length < 2) {
        throw new GncXmlError("a transaction needs at least two splits");
      }
      let total = money(0n);
      const seen = new Set<string>();
      for (const split of input.splits) {
        if (
          !split.splitGuid ||
          !/^[0-9a-f]{32}$/.test(split.splitGuid) ||
          seen.has(split.splitGuid)
        ) {
          throw new GncXmlError(`duplicate split ${split.splitGuid}`);
        }
        const row = this.query<{ tx_guid: string }>(
          "SELECT tx_guid FROM gcw_lb_splits WHERE book_id = ? AND guid = ? LIMIT 1",
          this.bookId,
          split.splitGuid,
        )[0];
        if (row && row.tx_guid !== transactionGuid) {
          throw new GncXmlError(`duplicate split ${split.splitGuid}`);
        }
        seen.add(split.splitGuid);
        total = addMoney(total, split.value);
      }
      if (!equalsMoney(total, money(0n))) {
        throw new GncXmlError("split values must sum to zero");
      }
      finalSplits = input.splits;
    } else {
      finalSplits = existing.splits.map((split) => ({
        splitGuid: split.guid as Guid,
        accountGuid: split.accountGuid,
        value: split.value,
        quantity: split.quantity,
        memo: split.memo,
        action: split.action,
        reconcileState: split.reconcileState,
        reconcileDate: split.reconcileDate,
        lotGuid: split.lotGuid,
      }));
    }
    const prepared = finalSplits.map((split) => {
      const old = oldByGuid.get(split.splitGuid);
      const reconcileState = split.reconcileState ?? old?.reconcileState ?? "n";
      const reconcileDate =
        split.reconcileDate !== undefined
          ? split.reconcileDate
          : (old?.reconcileDate ?? null);
      const lotGuid =
        split.lotGuid === undefined ? (old?.lotGuid ?? null) : split.lotGuid;
      return {
        splitGuid: split.splitGuid,
        accountGuid: split.accountGuid,
        value: split.value,
        quantity: split.quantity ?? split.value,
        memo: split.memo ?? "",
        action: split.action ?? "",
        reconcileState,
        reconcileDate: reconcileState === "y" ? reconcileDate : null,
        lotGuid,
      };
    });
    const oldOrdRows = this.query<{ ord: number; guid: string }>(
      "SELECT ord, guid FROM gcw_lb_splits WHERE book_id = ? AND tx_guid = ? ORDER BY ord",
      this.bookId,
      transactionGuid,
    );
    const oldOrds = oldOrdRows.map((row) => Number(row.ord));
    let nextOrd = this.maxOrd("gcw_lb_splits") + 1;
    const oldDay = existing.datePosted.slice(0, 10);
    const newDay = datePosted.slice(0, 10);
    this.inTransaction(() => {
      for (const old of oldOrdRows) {
        const split = oldByGuid.get(old.guid);
        if (!split) continue;
        this.addDailyBalance(split.accountGuid, oldDay, negateMoney(split.value));
        deleteLargeBookSplit(this.sql, this.bookId, old.guid);
      }
      this.sql.exec(
        `UPDATE gcw_lb_transactions
         SET currency_space = ?, currency_id = ?, num = ?, date_posted = ?, date_entered = ?, description = ?, notes = ?
         WHERE book_id = ? AND guid = ?`,
        currency.space,
        currency.id,
        this.sql.seal(num),
        datePosted,
        dateEntered,
        this.sql.seal(description),
        sealOrNull(this.sql, (input.notes ?? existing.notes) || null),
        this.bookId,
        transactionGuid,
      );
      for (let index = 0; index < prepared.length; index++) {
        const split = prepared[index];
        if (!split) continue;
        const ord = oldOrds[index] ?? nextOrd++;
        this.sql.exec(
          `INSERT INTO gcw_lb_splits (book_id, ${SPLIT_COLUMNS})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          this.bookId,
          ord,
          split.splitGuid,
          transactionGuid,
          split.accountGuid,
          this.sql.seal(split.memo),
          split.action,
          split.reconcileState,
          split.reconcileDate,
          ...sealedAmounts(this.sql, split.value, split.quantity),
          split.lotGuid,
          null,
          null,
          null,
          null,
        );
        this.addDailyBalance(split.accountGuid, newDay, split.value);
      }
    });
    return this.transaction(transactionGuid) as XmlTransaction;
  }

  override setSplitReconcileState(
    transactionGuid: string,
    splitGuid: string,
    state: "n" | "c" | "y",
    reconcileDate?: string,
  ): void {
    if (!this.transactionExists(transactionGuid)) {
      throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    }
    const split = this.query<{ guid: string }>(
      "SELECT guid FROM gcw_lb_splits WHERE book_id = ? AND guid = ? AND tx_guid = ? LIMIT 1",
      this.bookId,
      splitGuid,
      transactionGuid,
    )[0];
    if (!split) throw new GncXmlError(`unknown split ${splitGuid}`);
    if (state === "y" && !reconcileDate) {
      throw new GncXmlError("a reconcile date is required to mark a split reconciled");
    }
    this.sql.exec(
      "UPDATE gcw_lb_splits SET reconcile_state = ?, reconcile_date = ? WHERE book_id = ? AND guid = ?",
      state,
      state === "y" ? (reconcileDate ?? null) : null,
      this.bookId,
      splitGuid,
    );
  }

  override lastReconciled(): ReadonlyMap<string, string> {
    return new Map(
      this.query<{ account_guid: string; day: string }>(
        `SELECT account_guid, MAX(substr(reconcile_date, 1, 10)) AS day
         FROM gcw_lb_splits
         WHERE book_id = ? AND reconcile_state IN ('y', 'f')
           AND reconcile_date > '1970-01-02'
         GROUP BY account_guid`,
        this.bookId,
      ).map((row) => [row.account_guid, row.day]),
    );
  }

  override setTransactionClosing(transactionGuid: string, closing: boolean): void {
    if (!this.transactionExists(transactionGuid)) {
      throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    }
    this.sql.exec(
      "UPDATE gcw_lb_transactions SET closing = ? WHERE book_id = ? AND guid = ?",
      closing ? 1 : 0,
      this.bookId,
      transactionGuid,
    );
    if (this.closingGuidCache !== null) {
      if (closing) this.closingGuidCache.add(transactionGuid);
      else this.closingGuidCache.delete(transactionGuid);
    }
  }

  override setTransactionDocLink(transactionGuid: string, uri: string | null): void {
    this.updateTransactionColumn(
      transactionGuid,
      "doc_link",
      sealOrNull(this.sql, uri),
    );
  }

  override setTransactionStatementGuid(
    transactionGuid: string,
    statementGuid: string | null,
  ): void {
    this.updateTransactionColumn(transactionGuid, "statement_guid", statementGuid);
  }

  override setTransactionSimplefinId(
    transactionGuid: string,
    simplefinId: string | null,
  ): void {
    this.updateTransactionColumn(transactionGuid, "simplefin_id", simplefinId);
  }

  private updateTransactionColumn(
    transactionGuid: string,
    column: "doc_link" | "statement_guid" | "simplefin_id",
    value: string | null,
  ): void {
    if (!this.transactionExists(transactionGuid)) {
      throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    }
    this.sql.exec(
      `UPDATE gcw_lb_transactions SET ${column} = ? WHERE book_id = ? AND guid = ?`,
      value,
      this.bookId,
      transactionGuid,
    );
  }

  override transactionsWithDocLink(): XmlTransaction[] {
    return this.transactionsFromRows(
      this.query<TransactionRow>(
        `SELECT ${TRANSACTION_COLUMNS} FROM gcw_lb_transactions WHERE book_id = ? AND doc_link IS NOT NULL ORDER BY ord`,
        this.bookId,
      ),
    );
  }

  override transactionsForStatement(statementGuid: string): XmlTransaction[] {
    return this.transactionsFromRows(
      this.query<TransactionRow>(
        `SELECT ${TRANSACTION_COLUMNS} FROM gcw_lb_transactions WHERE book_id = ? AND statement_guid = ? ORDER BY ord`,
        this.bookId,
        statementGuid,
      ),
    );
  }

  override voidTransaction(
    transactionGuid: string,
    reason: string,
    voidTime: string,
  ): void {
    const row = this.query<TransactionRow>(
      `SELECT ${TRANSACTION_COLUMNS} FROM gcw_lb_transactions WHERE book_id = ? AND guid = ? LIMIT 1`,
      this.bookId,
      transactionGuid,
    )[0];
    if (!row) throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    if (!reason.trim())
      throw new GncXmlError("a reason is required to void a transaction");
    if (asBool(row.voided)) {
      throw new GncXmlError(`transaction ${transactionGuid} is already voided`);
    }
    const day = row.date_posted.slice(0, 10);
    const splitRows = this.query<SplitRow>(
      `SELECT ${SPLIT_COLUMNS} FROM gcw_lb_splits WHERE book_id = ? AND tx_guid = ? ORDER BY ord`,
      this.bookId,
      transactionGuid,
    );
    this.inTransaction(() => {
      for (const split of splitRows) {
        const value = readMoney(split.value_num, split.value_den);
        this.sql.exec(
          `UPDATE gcw_lb_splits
           SET value_num = ?, value_den = ?, quantity_num = ?, quantity_den = ?, reconcile_state = ?, void_former_value_num = ?, void_former_value_den = ?, void_former_quantity_num = ?, void_former_quantity_den = ?
           WHERE book_id = ? AND guid = ?`,
          this.sql.seal("0"),
          split.value_den,
          SAME_AS_VALUE,
          split.quantity_den,
          "v",
          ...sealedAmounts(
            this.sql,
            value,
            readMoney(split.quantity_num, split.quantity_den),
          ),
          this.bookId,
          split.guid,
        );
        this.addDailyBalance(split.account_guid, day, negateMoney(value));
      }
      this.sql.exec(
        `UPDATE gcw_lb_transactions
         SET voided = 1, notes = ?, void_reason = ?, void_time = ?, void_former_notes = ?
         WHERE book_id = ? AND guid = ?`,
        this.sql.seal("Voided transaction"),
        this.sql.seal(reason),
        voidTime,
        sealOrNull(this.sql, row.notes),
        this.bookId,
        transactionGuid,
      );
    });
  }

  override unvoidTransaction(transactionGuid: string): void {
    const row = this.query<TransactionRow>(
      `SELECT ${TRANSACTION_COLUMNS} FROM gcw_lb_transactions WHERE book_id = ? AND guid = ? LIMIT 1`,
      this.bookId,
      transactionGuid,
    )[0];
    if (!row) throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    if (!asBool(row.voided)) {
      throw new GncXmlError(`transaction ${transactionGuid} is not voided`);
    }
    const day = row.date_posted.slice(0, 10);
    const splitRows = this.query<SplitRow>(
      `SELECT ${SPLIT_COLUMNS} FROM gcw_lb_splits WHERE book_id = ? AND tx_guid = ? ORDER BY ord`,
      this.bookId,
      transactionGuid,
    );
    this.inTransaction(() => {
      for (const split of splitRows) {
        const currentValue = readMoney(split.value_num, split.value_den);
        const nextValue =
          split.void_former_value_num === null
            ? currentValue
            : readMoney(split.void_former_value_num, split.void_former_value_den);
        const nextQuantity =
          split.void_former_quantity_num === null
            ? readMoney(split.quantity_num, split.quantity_den)
            : readMoney(split.void_former_quantity_num, split.void_former_quantity_den);
        this.sql.exec(
          `UPDATE gcw_lb_splits
           SET value_num = ?, value_den = ?, quantity_num = ?, quantity_den = ?, reconcile_state = ?, void_former_value_num = NULL, void_former_value_den = NULL, void_former_quantity_num = NULL, void_former_quantity_den = NULL
           WHERE book_id = ? AND guid = ?`,
          ...sealedAmounts(this.sql, nextValue, nextQuantity),
          "n",
          this.bookId,
          split.guid,
        );
        if (split.void_former_value_num !== null) {
          this.addDailyBalance(
            split.account_guid,
            day,
            subtractMoney(nextValue, currentValue),
          );
        }
      }
      this.sql.exec(
        `UPDATE gcw_lb_transactions
         SET voided = 0, notes = ?, void_reason = NULL, void_time = NULL, void_former_notes = NULL
         WHERE book_id = ? AND guid = ?`,
        sealOrNull(this.sql, row.void_former_notes),
        this.bookId,
        transactionGuid,
      );
    });
  }

  override reverseTransaction(
    transactionGuid: string,
    overrides: ReverseTransactionInput,
    ids: PostTransactionIds,
  ): XmlTransaction {
    const original = this.transaction(transactionGuid);
    if (!original) throw new GncXmlError(`unknown transaction ${transactionGuid}`);
    if (original.voided) {
      throw new GncXmlError(
        `transaction ${transactionGuid} is voided and cannot be reversed`,
      );
    }
    if (!original.currency) {
      throw new GncXmlError(`transaction ${transactionGuid} has no currency`);
    }
    const originalRow = this.query<{ notes: string | null }>(
      "SELECT notes FROM gcw_lb_transactions WHERE book_id = ? AND guid = ? LIMIT 1",
      this.bookId,
      transactionGuid,
    )[0];
    const reversed = this.postTransaction(
      {
        currency: original.currency,
        datePosted: overrides.datePosted ?? original.datePosted,
        dateEntered: overrides.dateEntered ?? original.dateEntered,
        description: overrides.description ?? original.description,
        ...(original.num ? { num: original.num } : {}),
        splits: original.splits.map((split) => ({
          accountGuid: split.accountGuid,
          value: negateMoney(split.value),
          quantity: negateMoney(split.quantity),
          memo: split.memo,
          action: split.action,
          reconcileState: "n",
        })),
      },
      ids,
    );
    this.inTransaction(() => {
      this.sql.exec(
        "UPDATE gcw_lb_transactions SET reversed_by = ? WHERE book_id = ? AND guid = ?",
        reversed.guid,
        this.bookId,
        transactionGuid,
      );
      if (originalRow?.notes != null) {
        this.sql.exec(
          "UPDATE gcw_lb_transactions SET notes = ? WHERE book_id = ? AND guid = ?",
          this.sql.seal(originalRow.notes),
          this.bookId,
          reversed.guid,
        );
      }
    });
    return this.transaction(reversed.guid) as XmlTransaction;
  }

  override deleteTransaction(guid: string): void {
    const row = this.query<TransactionRow>(
      `SELECT ${TRANSACTION_COLUMNS} FROM gcw_lb_transactions WHERE book_id = ? AND guid = ? LIMIT 1`,
      this.bookId,
      guid,
    )[0];
    if (!row) return;
    const splitRows = this.query<SplitRow>(
      `SELECT ${SPLIT_COLUMNS} FROM gcw_lb_splits WHERE book_id = ? AND tx_guid = ? ORDER BY ord`,
      this.bookId,
      guid,
    );
    const day = row.date_posted.slice(0, 10);
    this.inTransaction(() => {
      for (const split of splitRows) {
        this.addDailyBalance(
          split.account_guid,
          day,
          negateMoney(readMoney(split.value_num, split.value_den)),
        );
        deleteLargeBookSplit(this.sql, this.bookId, split.guid);
      }
      deleteLargeBookTransaction(this.sql, this.bookId, guid);
    });
    this.closingGuidCache?.delete(guid);
  }

  override lotBalance(accountGuid: string, lotGuid: string): Money {
    const rows = this.query<{ value_num: string; value_den: string }>(
      "SELECT value_num, value_den FROM gcw_lb_splits WHERE book_id = ? AND account_guid = ? AND lot_guid = ?",
      this.bookId,
      accountGuid,
      lotGuid,
    );
    let total = money(0n);
    for (const row of rows) {
      total = addMoney(total, readMoney(row.value_num, row.value_den));
    }
    return total;
  }

  // MARK: prices

  private priceFromRow(row: PriceRow): XmlPrice {
    return {
      guid: row.guid,
      commodity: { space: row.commodity_space, id: row.commodity_id },
      currency: { space: row.currency_space, id: row.currency_id },
      time: row.time,
      source: row.source,
      type: row.type,
      value: readMoney(row.value_num, row.value_den),
    };
  }

  override createPrice(input: CreatePriceInput, guid: Guid): XmlPrice {
    const existing = this.query<{ n: number }>(
      "SELECT count(*) AS n FROM gcw_lb_prices WHERE book_id = ? AND guid = ?",
      this.bookId,
      guid,
    )[0]?.n;
    if (Number(existing ?? 0) > 0) {
      throw new GncXmlError(`duplicate price ${guid}`);
    }
    this.sql.exec(
      `INSERT INTO gcw_lb_prices
       (book_id, ord, guid, commodity_space, commodity_id, currency_space, currency_id, time, source, type, value_num, value_den)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      this.bookId,
      this.maxOrd("gcw_lb_prices") + 1,
      guid,
      input.commodity.space,
      input.commodity.id,
      input.currency.space,
      input.currency.id,
      input.time,
      "user:price-editor",
      input.type ?? "",
      this.sql.seal(input.value.num.toString()),
      input.value.denom.toString(),
    );
    return this.price(guid) as XmlPrice;
  }

  override prices(): XmlPrice[] {
    return this.query<PriceRow>(
      `SELECT ${PRICE_COLUMNS} FROM gcw_lb_prices WHERE book_id = ? ORDER BY ord`,
      this.bookId,
    ).map((row) => this.priceFromRow(row));
  }

  override price(guid: string): XmlPrice | undefined {
    const row = this.query<PriceRow>(
      `SELECT ${PRICE_COLUMNS} FROM gcw_lb_prices WHERE book_id = ? AND guid = ? LIMIT 1`,
      this.bookId,
      guid,
    )[0];
    return row ? this.priceFromRow(row) : undefined;
  }

  override updatePrice(guid: string, patch: UpdatePriceInput): XmlPrice {
    const row = this.query<PriceRow>(
      `SELECT ${PRICE_COLUMNS} FROM gcw_lb_prices WHERE book_id = ? AND guid = ? LIMIT 1`,
      this.bookId,
      guid,
    )[0];
    if (!row) throw new GncXmlError(`unknown price ${guid}`);
    const value =
      patch.value === undefined ? readMoney(row.value_num, row.value_den) : patch.value;
    this.sql.exec(
      "UPDATE gcw_lb_prices SET time = ?, type = ?, value_num = ?, value_den = ? WHERE book_id = ? AND guid = ?",
      patch.time ?? row.time,
      patch.type === undefined ? row.type : patch.type,
      this.sql.seal(value.num.toString()),
      value.denom.toString(),
      this.bookId,
      guid,
    );
    return this.price(guid) as XmlPrice;
  }

  override deletePrice(guid: string): void {
    deleteLargeBookPrice(this.sql, this.bookId, guid);
  }

  // MARK: Saldima statements

  private statementFromRow(row: StatementRow): XmlStatement {
    return {
      guid: row.guid,
      accountGuid: row.account_guid,
      periodStart: row.period_start,
      periodEnd: row.period_end,
      beginningBalance: readMoney(row.beginning_num, row.beginning_den),
      endingBalance: readMoney(row.ending_num, row.ending_den),
      source: row.source,
      createdAt: row.created_at,
      reconciledAt: row.reconciled_at,
    };
  }

  private assertStatementAmount(
    value: Money,
    accountGuid: string,
    label: string,
  ): void {
    const account = this.account(accountGuid);
    if (!account) throw new GncXmlError(`unknown account ${accountGuid}`);
    const fraction = BigInt(account.commodityScu ?? 100);
    const normalized = normalizeMoney(value);
    if (fraction % normalized.denom !== 0n) {
      throw new GncXmlError(
        `statement ${label} does not match account ${accountGuid}'s commodity fraction`,
      );
    }
  }

  override createStatement(input: CreateStatementInput, guid: Guid): XmlStatement {
    if (!this.account(input.accountGuid)) {
      throw new GncXmlError(`unknown account ${input.accountGuid}`);
    }
    const duplicate = this.query<{ n: number }>(
      "SELECT count(*) AS n FROM gcw_lb_statements WHERE book_id = ? AND guid = ?",
      this.bookId,
      guid,
    )[0]?.n;
    if (Number(duplicate ?? 0) > 0) {
      throw new GncXmlError(`duplicate statement ${guid}`);
    }
    if (input.periodEnd < input.periodStart) {
      throw new GncXmlError(
        "a statement's period end cannot be before its period start",
      );
    }
    this.assertStatementAmount(
      input.beginningBalance,
      input.accountGuid,
      "beginning balance",
    );
    this.assertStatementAmount(
      input.endingBalance,
      input.accountGuid,
      "ending balance",
    );
    this.sql.exec(
      `INSERT INTO gcw_lb_statements
       (book_id, ord, guid, account_guid, period_start, period_end, beginning_num, beginning_den, ending_num, ending_den, source, created_at, reconciled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      this.bookId,
      this.maxOrd("gcw_lb_statements") + 1,
      guid,
      input.accountGuid,
      input.periodStart,
      input.periodEnd,
      this.sql.seal(input.beginningBalance.num.toString()),
      input.beginningBalance.denom.toString(),
      this.sql.seal(input.endingBalance.num.toString()),
      input.endingBalance.denom.toString(),
      input.source ?? "",
      input.createdAt,
      null,
    );
    return this.statement(guid) as XmlStatement;
  }

  override statements(accountGuid?: string): XmlStatement[] {
    const rows =
      accountGuid === undefined
        ? this.query<StatementRow>(
            `SELECT ${STATEMENT_COLUMNS} FROM gcw_lb_statements WHERE book_id = ? ORDER BY ord`,
            this.bookId,
          )
        : this.query<StatementRow>(
            `SELECT ${STATEMENT_COLUMNS} FROM gcw_lb_statements WHERE book_id = ? AND account_guid = ? ORDER BY ord`,
            this.bookId,
            accountGuid,
          );
    return rows.map((row) => this.statementFromRow(row));
  }

  override statement(guid: string): XmlStatement | undefined {
    const row = this.query<StatementRow>(
      `SELECT ${STATEMENT_COLUMNS} FROM gcw_lb_statements WHERE book_id = ? AND guid = ? LIMIT 1`,
      this.bookId,
      guid,
    )[0];
    return row ? this.statementFromRow(row) : undefined;
  }

  override updateStatement(guid: string, patch: UpdateStatementInput): XmlStatement {
    const row = this.query<StatementRow>(
      `SELECT ${STATEMENT_COLUMNS} FROM gcw_lb_statements WHERE book_id = ? AND guid = ? LIMIT 1`,
      this.bookId,
      guid,
    )[0];
    if (!row) throw new GncXmlError(`unknown statement ${guid}`);
    const current = this.statementFromRow(row);
    const periodStart = patch.periodStart ?? current.periodStart;
    const periodEnd = patch.periodEnd ?? current.periodEnd;
    if (periodEnd < periodStart) {
      throw new GncXmlError(
        "a statement's period end cannot be before its period start",
      );
    }
    if (patch.beginningBalance !== undefined) {
      this.assertStatementAmount(
        patch.beginningBalance,
        current.accountGuid,
        "beginning balance",
      );
    }
    if (patch.endingBalance !== undefined) {
      this.assertStatementAmount(
        patch.endingBalance,
        current.accountGuid,
        "ending balance",
      );
    }
    const beginning = patch.beginningBalance ?? current.beginningBalance;
    const ending = patch.endingBalance ?? current.endingBalance;
    const reconciledAt =
      patch.reconciledAt === undefined ? current.reconciledAt : patch.reconciledAt;
    this.sql.exec(
      `UPDATE gcw_lb_statements
       SET period_start = ?, period_end = ?, beginning_num = ?, beginning_den = ?, ending_num = ?, ending_den = ?, source = ?, reconciled_at = ?
       WHERE book_id = ? AND guid = ?`,
      periodStart,
      periodEnd,
      this.sql.seal(beginning.num.toString()),
      beginning.denom.toString(),
      this.sql.seal(ending.num.toString()),
      ending.denom.toString(),
      patch.source ?? current.source,
      reconciledAt,
      this.bookId,
      guid,
    );
    return this.statement(guid) as XmlStatement;
  }

  override deleteStatement(guid: string): void {
    deleteLargeBookStatement(this.sql, this.bookId, guid);
  }

  // MARK: XML export

  private serializeStatementSlot(row: StatementRow): string {
    let out = `<slot><slot:key>saldima/statement/${xmlEscape(row.guid)}</slot:key><slot:value type="frame">`;
    const entry = (key: string, type: string, text: string): string =>
      `<slot><slot:key>${key}</slot:key><slot:value type="${type}">${xmlEscape(text)}</slot:value></slot>`;
    out += entry("accountGuid", "guid", row.account_guid);
    out += entry("periodStart", "string", row.period_start);
    out += entry("periodEnd", "string", row.period_end);
    out += entry(
      "beginningBalance",
      "numeric",
      `${row.beginning_num}/${row.beginning_den}`,
    );
    out += entry("endingBalance", "numeric", `${row.ending_num}/${row.ending_den}`);
    out += entry("source", "string", row.source);
    out += entry("createdAt", "string", row.created_at);
    if (row.reconciled_at !== null) {
      out += entry("reconciledAt", "string", row.reconciled_at);
    }
    out += "</slot:value></slot>";
    return out;
  }

  private serializeAccount(row: AccountRow): string {
    let out = `<gnc:account version="2.0.0">`;
    const order = orderList(row.field_order);
    const tokens =
      order.length > 0
        ? order
        : [
            "name",
            "id",
            "type",
            "commodity",
            "commodity-scu",
            ...(row.parent_guid !== null ? ["parent"] : []),
            "code",
            "description",
          ];
    for (const token of tokens) {
      switch (token) {
        case "name":
          out += xmlLeaf("act:name", asString(row.name));
          break;
        case "id":
          out += `<act:id type="guid">${xmlEscape(asString(row.guid))}</act:id>`;
          break;
        case "type":
          out += xmlLeaf("act:type", asString(row.type));
          break;
        case "commodity":
          if (row.commodity_space !== null && row.commodity_id !== null) {
            out += `<act:commodity>${xmlLeaf("cmdty:space", row.commodity_space)}${xmlLeaf("cmdty:id", row.commodity_id)}</act:commodity>`;
          }
          break;
        case "commodity-scu":
          if (row.commodity_scu !== null) {
            out += xmlLeaf("act:commodity-scu", String(row.commodity_scu));
          }
          break;
        case "parent":
          if (row.parent_guid !== null) {
            out += `<act:parent type="guid">${xmlEscape(row.parent_guid)}</act:parent>`;
          }
          break;
        case "code":
          out += xmlLeaf("act:code", asString(row.code));
          break;
        case "description":
          out += xmlLeaf("act:description", asString(row.description));
          break;
      }
    }
    const statementRows = this.query<StatementRow>(
      `SELECT ${STATEMENT_COLUMNS} FROM gcw_lb_statements WHERE book_id = ? AND account_guid = ? ORDER BY ord`,
      this.bookId,
      row.guid,
    );
    if (
      asBool(row.hidden) ||
      asBool(row.placeholder) ||
      asBool(row.tax_related) ||
      row.tax_us_code !== null ||
      row.tax_us_payer_name_source !== null ||
      row.tax_us_copy_number !== null ||
      row.equity_type !== null ||
      (row.notes !== null && row.notes !== "") ||
      (row.color !== null && row.color !== "") ||
      statementRows.length > 0
    ) {
      out += "<act:slots>";
      if (row.notes !== null && row.notes !== "") {
        out += `<slot><slot:key>notes</slot:key><slot:value type="string">${xmlEscape(row.notes)}</slot:value></slot>`;
      }
      if (row.color !== null && row.color !== "") {
        out += `<slot><slot:key>color</slot:key><slot:value type="string">${xmlEscape(row.color)}</slot:value></slot>`;
      }
      if (asBool(row.hidden)) {
        out +=
          '<slot><slot:key>hidden</slot:key><slot:value type="string">true</slot:value></slot>';
      }
      if (asBool(row.placeholder)) {
        out +=
          '<slot><slot:key>placeholder</slot:key><slot:value type="string">true</slot:value></slot>';
      }
      if (asBool(row.tax_related)) {
        out +=
          '<slot><slot:key>tax-related</slot:key><slot:value type="string">true</slot:value></slot>';
      }
      if (row.equity_type !== null) {
        out += `<slot><slot:key>equity-type</slot:key><slot:value type="string">${xmlEscape(row.equity_type)}</slot:value></slot>`;
      }
      if (
        row.tax_us_code !== null ||
        row.tax_us_payer_name_source !== null ||
        row.tax_us_copy_number !== null
      ) {
        out += '<slot><slot:key>tax-US</slot:key><slot:value type="frame">';
        if (row.tax_us_code !== null) {
          out += `<slot><slot:key>code</slot:key><slot:value type="string">${xmlEscape(row.tax_us_code)}</slot:value></slot>`;
        }
        if (row.tax_us_payer_name_source !== null) {
          out += `<slot><slot:key>payer-name-source</slot:key><slot:value type="string">${xmlEscape(row.tax_us_payer_name_source)}</slot:value></slot>`;
        }
        if (row.tax_us_copy_number !== null) {
          out += `<slot><slot:key>copy-number</slot:key><slot:value type="integer">${xmlEscape(row.tax_us_copy_number)}</slot:value></slot>`;
        }
        out += "</slot:value></slot>";
      }
      for (const statement of statementRows) {
        out += this.serializeStatementSlot(statement);
      }
      out += "</act:slots>";
    }
    out += "</gnc:account>\n";
    return out;
  }

  private serializeCommodity(row: {
    space: string;
    id: string;
    name: string | null;
    fraction: number | null;
    xcode: string | null;
    quote_source: string | null;
    quote_tz: string | null;
    get_quotes: number;
    field_order: string;
  }): string {
    let out = '<gnc:commodity version="2.0.0">';
    const order = orderList(row.field_order);
    const tokens =
      order.length > 0
        ? order
        : [
            "space",
            "id",
            ...(row.name !== null ? ["name"] : []),
            ...(row.xcode !== null ? ["xcode"] : []),
            ...(asBool(row.get_quotes) ? ["get_quotes"] : []),
            ...(row.quote_source !== null ? ["quote_source"] : []),
            ...(row.quote_tz !== null ? ["quote_tz"] : []),
            ...(row.fraction !== null ? ["fraction"] : []),
          ];
    for (const token of tokens) {
      switch (token) {
        case "space":
          out += xmlLeaf("cmdty:space", asString(row.space));
          break;
        case "id":
          out += xmlLeaf("cmdty:id", asString(row.id));
          break;
        case "name":
          if (row.name !== null) out += xmlLeaf("cmdty:name", row.name);
          break;
        case "xcode":
          if (row.xcode !== null) out += xmlLeaf("cmdty:xcode", row.xcode);
          break;
        case "get_quotes":
          if (asBool(row.get_quotes)) out += "<cmdty:get_quotes/>";
          break;
        case "quote_source":
          if (row.quote_source !== null) {
            out += xmlLeaf("cmdty:quote_source", row.quote_source);
          }
          break;
        case "quote_tz":
          if (row.quote_tz !== null) out += xmlLeaf("cmdty:quote_tz", row.quote_tz);
          break;
        case "fraction":
          if (row.fraction !== null) {
            out += xmlLeaf("cmdty:fraction", String(row.fraction));
          }
          break;
      }
    }
    out += "</gnc:commodity>\n";
    return out;
  }

  private transactionSlots(row: {
    notes: string | null;
    doc_link: string | null;
    statement_guid: string | null;
    simplefin_id: string | null;
    closing: number;
    voided: number;
    void_reason: string | null;
    void_time: string | null;
    void_former_notes: string | null;
    reversed_by: string | null;
  }): string {
    const slots: string[] = [];
    if (row.notes !== null) {
      slots.push(
        `<slot><slot:key>notes</slot:key><slot:value type="string">${xmlEscape(row.notes)}</slot:value></slot>`,
      );
    }
    if (row.void_former_notes !== null) {
      slots.push(
        `<slot><slot:key>void-former-notes</slot:key><slot:value type="string">${xmlEscape(row.void_former_notes)}</slot:value></slot>`,
      );
    }
    if (row.void_reason !== null) {
      slots.push(
        `<slot><slot:key>void-reason</slot:key><slot:value type="string">${xmlEscape(row.void_reason)}</slot:value></slot>`,
      );
    }
    if (row.void_time !== null) {
      slots.push(
        `<slot><slot:key>void-time</slot:key><slot:value type="string">${xmlEscape(row.void_time)}</slot:value></slot>`,
      );
    }
    if (asBool(row.voided)) {
      slots.push(
        '<slot><slot:key>trans-read-only</slot:key><slot:value type="string">Transaction Voided</slot:value></slot>',
      );
    }
    if (asBool(row.closing)) {
      slots.push(
        '<slot><slot:key>book_closing</slot:key><slot:value type="int64">1</slot:value></slot>',
      );
    }
    if (row.doc_link !== null) {
      slots.push(
        `<slot><slot:key>assoc_uri</slot:key><slot:value type="string">${xmlEscape(row.doc_link)}</slot:value></slot>`,
      );
    }
    if (row.statement_guid !== null) {
      slots.push(
        `<slot><slot:key>saldima/statement-guid</slot:key><slot:value type="string">${xmlEscape(row.statement_guid)}</slot:value></slot>`,
      );
    }
    if (row.simplefin_id !== null) {
      slots.push(
        `<slot><slot:key>saldima/simplefin-id</slot:key><slot:value type="string">${xmlEscape(row.simplefin_id)}</slot:value></slot>`,
      );
    }
    if (row.reversed_by !== null) {
      slots.push(
        `<slot><slot:key>reversed-by</slot:key><slot:value type="guid">${xmlEscape(row.reversed_by)}</slot:value></slot>`,
      );
    }
    return slots.length > 0 ? `<trn:slots>${slots.join("")}</trn:slots>` : "";
  }

  private renderSplit(row: Record<string, unknown>): string {
    let out = "<trn:split>";
    out += `<split:id type="guid">${xmlEscape(asString(row.s_guid))}</split:id>`;
    if (asString(row.s_memo)) out += xmlLeaf("split:memo", asString(row.s_memo));
    if (asString(row.s_action)) out += xmlLeaf("split:action", asString(row.s_action));
    out += xmlLeaf("split:reconciled-state", asString(row.s_reconcile_state) || "n");
    if (row.s_reconcile_date !== null && row.s_reconcile_date !== undefined) {
      out += `<split:reconcile-date><ts:date>${xmlEscape(asString(row.s_reconcile_date))}</ts:date></split:reconcile-date>`;
    }
    out += `<split:value>${xmlEscape(asString(row.s_value_num))}/${xmlEscape(asString(row.s_value_den))}</split:value>`;
    out += `<split:quantity>${xmlEscape(asString(row.s_quantity_num))}/${xmlEscape(asString(row.s_quantity_den))}</split:quantity>`;
    out += `<split:account type="guid">${xmlEscape(asString(row.s_account_guid))}</split:account>`;
    if (row.s_lot_guid !== null && row.s_lot_guid !== undefined) {
      out += `<split:lot type="guid">${xmlEscape(asString(row.s_lot_guid))}</split:lot>`;
    }
    if (
      (row.s_void_former_value_num !== null &&
        row.s_void_former_value_num !== undefined) ||
      (row.s_void_former_quantity_num !== null &&
        row.s_void_former_quantity_num !== undefined)
    ) {
      out += "<split:slots>";
      if (
        row.s_void_former_value_num !== null &&
        row.s_void_former_value_num !== undefined
      ) {
        out += `<slot><slot:key>void-former-value</slot:key><slot:value type="numeric">${xmlEscape(asString(row.s_void_former_value_num))}/${xmlEscape(asString(row.s_void_former_value_den))}</slot:value></slot>`;
      }
      if (
        row.s_void_former_quantity_num !== null &&
        row.s_void_former_quantity_num !== undefined
      ) {
        out += `<slot><slot:key>void-former-amount</slot:key><slot:value type="numeric">${xmlEscape(asString(row.s_void_former_quantity_num))}/${xmlEscape(asString(row.s_void_former_quantity_den))}</slot:value></slot>`;
      }
      out += "</split:slots>";
    }
    out += "</trn:split>";
    return out;
  }

  override *serializeChunks(): Generator<string> {
    const FLUSH = 64 * 1024;
    const meta = this.query<{
      v2_attributes: string;
      book_attributes: string;
    }>(
      "SELECT v2_attributes, book_attributes FROM gcw_lb_meta WHERE book_id = ? LIMIT 1",
      this.metaBookId,
    )[0];
    const v2AttributesRaw = parseAttributes(meta?.v2_attributes ?? "");
    const v2Attributes =
      Object.keys(v2AttributesRaw).length > 0 ? v2AttributesRaw : DEFAULT_V2_ATTRIBUTES;
    const bookAttributesRaw = parseAttributes(meta?.book_attributes ?? "");
    const bookAttributes =
      Object.keys(bookAttributesRaw).length > 0
        ? bookAttributesRaw
        : { version: "2.0.0" };

    let buffer = '<?xml version="1.0" encoding="utf-8" ?>\n';
    buffer += `<gnc-v2${serializeAttributes(v2Attributes)}>\n`;
    buffer += '<gnc:count-data cd:type="book">1</gnc:count-data>\n';
    buffer += `<gnc:book${serializeAttributes(bookAttributes)}>\n`;
    const commodityCount = Number(
      this.query<{ n: number }>(
        "SELECT count(*) AS n FROM gcw_lb_commodities WHERE book_id = ?",
        this.bookId,
      )[0]?.n ?? 0,
    );
    const accountCount = Number(
      this.query<{ n: number }>(
        "SELECT count(*) AS n FROM gcw_lb_accounts WHERE book_id = ?",
        this.bookId,
      )[0]?.n ?? 0,
    );
    const transactionCount = Number(
      this.query<{ n: number }>(
        "SELECT count(*) AS n FROM gcw_lb_transactions WHERE book_id = ?",
        this.bookId,
      )[0]?.n ?? 0,
    );
    buffer += `<book:id type="guid">${xmlEscape(this.bookGuid())}</book:id>\n`;
    buffer += `<gnc:count-data cd:type="commodity">${commodityCount}</gnc:count-data>\n`;
    buffer += `<gnc:count-data cd:type="account">${accountCount}</gnc:count-data>\n`;
    buffer += `<gnc:count-data cd:type="transaction">${transactionCount}</gnc:count-data>\n`;
    if (buffer.length >= FLUSH) {
      yield buffer;
      buffer = "";
    }

    for (const row of this.query<{
      space: string;
      id: string;
      name: string | null;
      fraction: number | null;
      xcode: string | null;
      quote_source: string | null;
      quote_tz: string | null;
      get_quotes: number;
      field_order: string;
    }>(
      "SELECT space, id, name, fraction, xcode, quote_source, quote_tz, get_quotes, field_order FROM gcw_lb_commodities WHERE book_id = ? ORDER BY ord",
      this.bookId,
    )) {
      buffer += this.serializeCommodity(row);
      if (buffer.length >= FLUSH) {
        yield buffer;
        buffer = "";
      }
    }

    const priceRows = this.query<PriceRow>(
      `SELECT ${PRICE_COLUMNS} FROM gcw_lb_prices WHERE book_id = ? ORDER BY ord`,
      this.bookId,
    );
    if (priceRows.length > 0) {
      buffer += '<gnc:pricedb version="1">';
      for (const price of priceRows) {
        buffer += "<price>";
        buffer += `<price:id type="guid">${xmlEscape(price.guid)}</price:id>`;
        buffer += `<price:commodity>${xmlLeaf("cmdty:space", price.commodity_space)}${xmlLeaf("cmdty:id", price.commodity_id)}</price:commodity>`;
        buffer += `<price:currency>${xmlLeaf("cmdty:space", price.currency_space)}${xmlLeaf("cmdty:id", price.currency_id)}</price:currency>`;
        buffer += `<price:time><ts:date>${xmlEscape(price.time)}</ts:date></price:time>`;
        buffer += xmlLeaf("price:source", price.source);
        if (price.type) buffer += xmlLeaf("price:type", price.type);
        buffer += `<price:value>${xmlEscape(price.value_num)}/${xmlEscape(price.value_den)}</price:value>`;
        buffer += "</price>";
      }
      buffer += "</gnc:pricedb>\n";
      if (buffer.length >= FLUSH) {
        yield buffer;
        buffer = "";
      }
    }

    for (const row of this.query<AccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM gcw_lb_accounts WHERE book_id = ? ORDER BY ord`,
      this.bookId,
    )) {
      buffer += this.serializeAccount(row);
      if (buffer.length >= FLUSH) {
        yield buffer;
        buffer = "";
      }
    }

    const txQuery = this.sql.exec(
      `SELECT
         t.guid AS t_guid, t.currency_space AS t_currency_space, t.currency_id AS t_currency_id,
         t.num AS t_num, t.date_posted AS t_date_posted, t.date_entered AS t_date_entered,
         t.description AS t_description, t.notes AS t_notes, t.doc_link AS t_doc_link,
         t.statement_guid AS t_statement_guid, t.simplefin_id AS t_simplefin_id,
         t.closing AS t_closing, t.voided AS t_voided, t.void_reason AS t_void_reason,
         t.void_time AS t_void_time, t.void_former_notes AS t_void_former_notes,
         t.reversed_by AS t_reversed_by, t.splits_wrapped AS t_splits_wrapped,
         s.guid AS s_guid, s.account_guid AS s_account_guid, s.memo AS s_memo,
         s.action AS s_action, s.reconcile_state AS s_reconcile_state,
         s.reconcile_date AS s_reconcile_date, s.value_num AS s_value_num,
         s.value_den AS s_value_den, s.quantity_num AS s_quantity_num,
         s.quantity_den AS s_quantity_den, s.lot_guid AS s_lot_guid,
         s.void_former_value_num AS s_void_former_value_num,
         s.void_former_value_den AS s_void_former_value_den,
         s.void_former_quantity_num AS s_void_former_quantity_num,
         s.void_former_quantity_den AS s_void_former_quantity_den
       FROM gcw_lb_transactions t
       LEFT JOIN gcw_lb_splits s
         ON s.book_id = t.book_id AND s.tx_guid = t.guid
       WHERE t.book_id = ?
       ORDER BY t.ord ASC, s.ord ASC`,
      this.bookId,
    );
    let currentGuid: string | null = null;
    let currentHeader = "";
    let currentSplits = "";
    const flushTransaction = (): void => {
      if (currentGuid === null) return;
      const wrapped = currentWrapped;
      buffer += currentHeader;
      if (wrapped) buffer += `<trn:splits>${currentSplits}</trn:splits>`;
      else buffer += currentSplits;
      buffer += "</gnc:transaction>\n";
      currentGuid = null;
      currentHeader = "";
      currentSplits = "";
    };
    let currentWrapped = true;
    for (const row of iterateCursor(txQuery)) {
      const txGuid = asString(row.t_guid);
      if (currentGuid !== null && txGuid !== currentGuid) {
        flushTransaction();
        if (buffer.length >= FLUSH) {
          yield buffer;
          buffer = "";
        }
      }
      if (txGuid !== currentGuid) {
        currentGuid = txGuid;
        currentWrapped = asBool(row.t_splits_wrapped);
        const metaRow = {
          notes: asNullableString(row.t_notes),
          doc_link: asNullableString(row.t_doc_link),
          statement_guid: asNullableString(row.t_statement_guid),
          simplefin_id: asNullableString(row.t_simplefin_id),
          closing: Number(row.t_closing ?? 0),
          voided: Number(row.t_voided ?? 0),
          void_reason: asNullableString(row.t_void_reason),
          void_time: asNullableString(row.t_void_time),
          void_former_notes: asNullableString(row.t_void_former_notes),
          reversed_by: asNullableString(row.t_reversed_by),
        };
        currentHeader = '<gnc:transaction version="2.0.0">';
        currentHeader += `<trn:id type="guid">${xmlEscape(txGuid)}</trn:id>`;
        if (row.t_currency_space !== null && row.t_currency_id !== null) {
          currentHeader += `<trn:currency>${xmlLeaf("cmdty:space", asString(row.t_currency_space))}${xmlLeaf("cmdty:id", asString(row.t_currency_id))}</trn:currency>`;
        }
        if (asString(row.t_num))
          currentHeader += xmlLeaf("trn:num", asString(row.t_num));
        currentHeader += `<trn:date-posted><ts:date>${xmlEscape(asString(row.t_date_posted))}</ts:date></trn:date-posted>`;
        currentHeader += `<trn:date-entered><ts:date>${xmlEscape(asString(row.t_date_entered))}</ts:date></trn:date-entered>`;
        currentHeader += xmlLeaf("trn:description", asString(row.t_description));
        currentHeader += this.transactionSlots(metaRow);
        currentSplits = "";
      }
      if (row.s_guid !== null && row.s_guid !== undefined && row.s_guid !== "") {
        currentSplits += this.renderSplit(row);
      }
    }
    flushTransaction();
    if (buffer.length >= FLUSH) {
      yield buffer;
      buffer = "";
    }
    buffer += "</gnc:book>\n</gnc-v2>\n";
    yield buffer;
  }
}
