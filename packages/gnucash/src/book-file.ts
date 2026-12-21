// SPDX-License-Identifier: AGPL-3.0-only

import { type Money, money } from "./money.ts";

export type BookFormat = "sqlite" | "xml";

export interface SnapshotAccount {
  readonly guid: string;
  readonly name: string;
  readonly type: string;
  readonly parentGuid: string | null;
  readonly commodityCode: string | null;
  readonly code: string;
  readonly description: string;
  readonly hidden?: boolean;
  readonly placeholder?: boolean;
  /**
   * Desktop GnuCash's "Income Tax Info": the flat `tax-related` flag and
   * every entry of the `tax-US` KVP frame (`code`, `payer-name-source`,
   * `copy-number`), carried through as-is so importing a book never drops
   * a tax-line mapping -- see `tax-lines.ts` for the schema.
   */
  readonly taxRelated?: boolean;
  readonly taxUs?: readonly SnapshotSlotEntry[];
}

/** One plain (non-frame) KVP entry, kept verbatim: key, `type` attribute and text. */
export interface SnapshotSlotEntry {
  readonly key: string;
  readonly type: string;
  readonly text: string;
}

export interface SnapshotSplit {
  readonly guid?: string | undefined;
  readonly accountGuid: string;
  readonly value: Money;
}

export interface SnapshotTransaction {
  readonly guid: string;
  readonly date: string;
  readonly description: string;
  readonly currencyCode: string | null;
  readonly splits: readonly SnapshotSplit[];
}

export interface BookSnapshot {
  readonly bookGuid: string;
  readonly currencyCode: string | null;
  readonly fraction: number | null;
  readonly accounts: readonly SnapshotAccount[];
  readonly transactions: readonly SnapshotTransaction[];
  readonly templateRootGuid?: string | null;
}

export class BookFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BookFormatError";
  }
}

/**
 * A book whose XML text is larger than the caller's `maxXmlBytes` limit
 * (see `memory-budget.ts`). A {@linkcode BookFormatError} subclass, so a
 * caller that only knows "unreadable book" still refuses it; a caller that
 * can say "too large" checks for this first.
 */
export class BookTooLargeError extends BookFormatError {
  constructor(readonly limitBytes: number) {
    super(`the book's XML is larger than ${limitBytes} bytes`);
    this.name = "BookTooLargeError";
  }
}

/** Options for reading a whole book file. */
export interface ReadBookOptions {
  /**
   * The most bytes of XML text the book may expand to -- decompressed, for
   * a gzip XML file, or converted, for a SQLite one -- checked before any
   * of it is parsed. Gzip is read as a stream and stopped as soon as it
   * passes this, so a small upload that would expand to far more is
   * refused without ever being held in memory whole. Omitted: no limit.
   */
  readonly maxXmlBytes?: number;
}

const SQLITE_HEADER = new TextEncoder().encode("SQLite format 3\u0000");

function isGzip(prefix: Uint8Array): boolean {
  return prefix.length >= 2 && prefix[0] === 0x1f && prefix[1] === 0x8b;
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.length < prefix.length) return false;
  return prefix.every((byte, index) => bytes[index] === byte);
}

function gunzipStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip"));
}

/**
 * Decompresses `bytes`, stopping once more than `limit` bytes have come out
 * (`stopAt: "limit"` returns what was read so far -- enough to sniff a
 * header; `stopAt: "error"` throws {@linkcode BookTooLargeError}).
 */
async function gunzip(
  bytes: Uint8Array,
  limit = Number.POSITIVE_INFINITY,
  stopAt: "limit" | "error" = "error",
): Promise<Uint8Array> {
  const reader = gunzipStream(bytes).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total > limit) {
        if (stopAt === "error") throw new BookTooLargeError(limit);
        break;
      }
    }
  } finally {
    // Stops the decompressor rather than letting it run on unread.
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** UTF-8 byte length of `text`, without encoding a copy of it. */
export function utf8ByteLength(text: string): number {
  let length = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) length += 1;
    else if (code < 0x800) length += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 4;
        index++;
      } else {
        length += 3;
      }
    } else length += 3;
  }
  return length;
}

/** GnuCash 5.x sniffs bytes, never extensions. XML may be gzip-compressed. */
export async function detectBookFormat(bytes: Uint8Array): Promise<BookFormat> {
  if (startsWith(bytes, SQLITE_HEADER)) return "sqlite";
  if (isGzip(bytes)) {
    // Only the start is needed to sniff the format, so only the start is
    // decompressed -- never the whole book a second time.
    const attempt = new TextDecoder().decode(
      await gunzip(bytes, 64, "limit").catch(() => new Uint8Array()),
    );
    if (
      attempt.startsWith("<?xml") ||
      attempt.startsWith("<gnc-v2") ||
      attempt.startsWith("<")
    ) {
      return "xml";
    }
    throw new BookFormatError("gzip is not a GnuCash XML book");
  }
  const text = new TextDecoder().decode(bytes.subarray(0, 64));
  if (text.startsWith("<?xml") || text.startsWith("<gnc-v2")) return "xml";
  throw new BookFormatError("unknown book format");
}

/** Reads either backend. SQLite needs the Durable Object's binding; callers pass it. */
export async function readBookSnapshot(
  bytes: Uint8Array,
  readSqlite?: (bytes: Uint8Array) => Promise<BookSnapshot>,
): Promise<BookSnapshot> {
  const format = await detectBookFormat(bytes);
  if (format === "sqlite") {
    if (!readSqlite) {
      throw new BookFormatError(
        "SQLite books are read through the book Durable Object",
      );
    }
    return readSqlite(bytes);
  }
  return parseGnuCashXml(await decodeXmlBook(bytes));
}

async function decodeXmlBook(
  bytes: Uint8Array,
  maxXmlBytes = Number.POSITIVE_INFINITY,
): Promise<string> {
  if (isGzip(bytes)) {
    return new TextDecoder().decode(await gunzip(bytes, maxXmlBytes));
  }
  if (bytes.byteLength > maxXmlBytes) throw new BookTooLargeError(maxXmlBytes);
  return new TextDecoder().decode(bytes);
}

/**
 * The full XML text of an XML book file (plain or gzip-compressed), with
 * nothing dropped -- for callers that keep the whole document rather than
 * a {@linkcode BookSnapshot} projection. Rejects SQLite books, which have
 * no XML text to return.
 */
/**
 * Yields a GnuCash XML file's text in bounded chunks (plain or gzip),
 * enforcing `maxXmlBytes` as decompressed bytes arrive so an oversized
 * upload is rejected without ever holding the whole XML text. This is the
 * ingestion path `GncXmlDocument.parseAsyncChunks` streams directly into
 * compact columns.
 */
export async function* readBookXmlChunks(
  bytes: Uint8Array,
  options: ReadBookOptions = {},
): AsyncGenerator<string> {
  if ((await detectBookFormat(bytes)) === "sqlite") {
    throw new BookFormatError("SQLite books have no XML text");
  }
  const limit = options.maxXmlBytes ?? Number.POSITIVE_INFINITY;
  const decoder = new TextDecoder();
  if (isGzip(bytes)) {
    const reader = gunzipStream(bytes).getReader();
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) throw new BookTooLargeError(limit);
        const text = decoder.decode(value, { stream: true });
        if (text) yield text;
      }
      const tail = decoder.decode();
      if (tail) yield tail;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return;
  }
  if (bytes.byteLength > limit) throw new BookTooLargeError(limit);
  const CHUNK = 64 * 1024;
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
    const end = Math.min(bytes.byteLength, offset + CHUNK);
    const text = decoder.decode(bytes.subarray(offset, end), {
      stream: end < bytes.byteLength,
    });
    if (text) yield text;
  }
  const tail = decoder.decode();
  if (tail) yield tail;
}

export async function readBookXmlText(
  bytes: Uint8Array,
  options: ReadBookOptions = {},
): Promise<string> {
  if ((await detectBookFormat(bytes)) === "sqlite") {
    throw new BookFormatError("SQLite books have no XML text");
  }
  return decodeXmlBook(bytes, options.maxXmlBytes);
}

export interface XmlNode {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: XmlNode[];
  text: string;
}

/**
 * A deliberately small parser for GnuCash's machine-generated XML. It handles
 * elements, attributes, self-closing tags, comments and processing
 * instructions; GnuCash writes no DTD or CDATA in books.
 */
export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: "#document", attributes: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  const top = (): XmlNode => {
    const node = stack[stack.length - 1];
    if (!node) throw new BookFormatError("unbalanced XML");
    return node;
  };
  let index = 0;

  while (index < xml.length) {
    const open = xml.indexOf("<", index);
    if (open === -1) {
      top().text += xml.slice(index);
      break;
    }
    if (open > index) {
      top().text += xml.slice(index, open);
    }
    if (xml.startsWith("<!--", open)) {
      const end = xml.indexOf("-->", open + 4);
      if (end === -1) throw new BookFormatError("unterminated comment");
      index = end + 3;
      continue;
    }
    if (xml.startsWith("<?", open)) {
      const end = xml.indexOf("?>", open + 2);
      if (end === -1) throw new BookFormatError("unterminated processing instruction");
      index = end + 2;
      continue;
    }
    const close = xml.indexOf(">", open + 1);
    if (close === -1) throw new BookFormatError("unterminated tag");
    const body = xml.slice(open + 1, close).trim();
    index = close + 1;

    if (body.startsWith("/")) {
      const name = body.slice(1).trim();
      const node = stack.pop();
      if (!node || node.name !== name) {
        throw new BookFormatError(`mismatched closing tag ${name}`);
      }
      continue;
    }

    const selfClosing = body.endsWith("/");
    const content = selfClosing ? body.slice(0, -1).trim() : body;
    const space = content.search(/\s/);
    const name = space === -1 ? content : content.slice(0, space);
    const attributes: Record<string, string> = {};
    if (space !== -1) {
      const pattern = /([\w:.-]+)\s*=\s*"([^"]*)"/g;
      const rest = content.slice(space + 1);
      for (const match of rest.matchAll(pattern)) {
        const key = match[1];
        const value = match[2];
        if (key !== undefined && value !== undefined) attributes[key] = value;
      }
    }
    const node: XmlNode = { name, attributes, children: [], text: "" };
    const parent = stack[stack.length - 1];
    if (!parent) throw new BookFormatError("unbalanced XML");
    parent.children.push(node);
    if (!selfClosing) stack.push(node);
  }

  if (stack.length !== 1) throw new BookFormatError("unbalanced XML");
  return root;
}

export function local(name: string): string {
  const colon = name.lastIndexOf(":");
  return colon === -1 ? name : name.slice(colon + 1);
}

export function children(node: XmlNode, localName: string): XmlNode[] {
  return node.children.filter((child) => local(child.name) === localName);
}

export function first(node: XmlNode, localName: string): XmlNode | undefined {
  return children(node, localName)[0];
}

export function findNode(
  nodes: readonly XmlNode[],
  localName: string,
): XmlNode | undefined {
  for (const node of nodes) {
    if (local(node.name) === localName) return node;
    const found = findNode(node.children, localName);
    if (found) return found;
  }
  return undefined;
}

export function text(node: XmlNode | undefined): string {
  return (node?.text ?? "").trim();
}

export function rational(value: string): Money {
  const parts = value.split("/");
  if (parts.length !== 2) throw new BookFormatError(`bad rational ${value}`);
  const [num, denom] = parts;
  if (!num || !denom || !/^-?\d+$/.test(num) || !/^-?\d+$/.test(denom)) {
    throw new BookFormatError(`bad rational ${value}`);
  }
  let numerator: bigint;
  let denominator: bigint;
  try {
    numerator = BigInt(num);
    denominator = BigInt(denom);
  } catch {
    throw new BookFormatError(`bad rational ${value}`);
  }
  try {
    return money(numerator, denominator);
  } catch {
    throw new BookFormatError(`bad rational ${value}`);
  }
}

export function parseGnuCashXml(xml: string): BookSnapshot {
  const document = parseXml(xml);
  const book = findNode(document.children, "book");
  if (!book) throw new BookFormatError("missing gnc:book");

  const bookGuid = text(first(book, "id"));
  if (!bookGuid) throw new BookFormatError("missing book GUID");

  const commodities = children(book, "commodity");
  const currency = commodities.find(
    (commodity) => text(first(commodity, "space")) === "CURRENCY",
  );

  const accounts: SnapshotAccount[] = children(book, "account").map((account) => {
    const commodity = first(account, "commodity");
    const flags = { hidden: false, placeholder: false, taxRelated: false };
    const taxUs: SnapshotSlotEntry[] = [];
    const slots = first(account, "slots");
    for (const slot of slots ? children(slots, "slot") : []) {
      const key = text(first(slot, "key"));
      const valueNode = first(slot, "value");
      const value = text(valueNode);
      if (key === "hidden") flags.hidden = value === "true";
      else if (key === "placeholder") flags.placeholder = value === "true";
      // Older GnuCash releases stored this flag as an integer 1.
      else if (key === "tax-related")
        flags.taxRelated = value === "true" || value === "1";
      else if (key === "tax-US" && valueNode) {
        for (const entry of children(valueNode, "slot")) {
          const entryValue = first(entry, "value");
          const entryKey = text(first(entry, "key"));
          const entryType = entryValue?.attributes.type ?? "string";
          if (entryKey && entryValue && entryType !== "frame") {
            taxUs.push({ key: entryKey, type: entryType, text: text(entryValue) });
          }
        }
      }
    }
    return {
      guid: text(first(account, "id")),
      name: text(first(account, "name")),
      type: text(first(account, "type")),
      parentGuid: text(first(account, "parent")) || null,
      commodityCode: commodity ? text(first(commodity, "id")) : null,
      code: text(first(account, "code")),
      description: text(first(account, "description")),
      hidden: flags.hidden,
      placeholder: flags.placeholder,
      ...(flags.taxRelated ? { taxRelated: true } : {}),
      ...(taxUs.length > 0 ? { taxUs } : {}),
    };
  });
  if (accounts.length === 0) throw new BookFormatError("book has no accounts");

  const transactions: SnapshotTransaction[] = children(book, "transaction").map(
    (transaction) => {
      const currencyNode = first(transaction, "currency");
      const dateNode = first(transaction, "date-posted");
      const splitContainer = first(transaction, "splits");
      const splits = children(splitContainer ?? transaction, "split").map((split) => ({
        guid: text(first(split, "id")) || undefined,
        accountGuid: text(first(split, "account")),
        value: rational(text(first(split, "value"))),
      }));
      return {
        guid: text(first(transaction, "id")),
        date: text(dateNode ? first(dateNode, "date") : undefined).slice(0, 10),
        description: text(first(transaction, "description")),
        currencyCode: currencyNode ? text(first(currencyNode, "id")) : null,
        splits,
      };
    },
  );

  return {
    bookGuid,
    currencyCode: currency ? text(first(currency, "id")) : null,
    fraction: transactions[0]?.splits[0]
      ? Number(transactions[0].splits[0].value.denom)
      : null,
    accounts,
    transactions,
  };
}
