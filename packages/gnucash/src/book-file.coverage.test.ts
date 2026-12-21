// SPDX-License-Identifier: AGPL-3.0-only

import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import {
  BookFormatError,
  BookTooLargeError,
  parseGnuCashXml,
  parseXml,
  readBookSnapshot,
  readBookXmlChunks,
  readBookXmlText,
} from "./book-file.ts";

const MINIMAL_BOOK = `<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:book="http://www.gnucash.org/XML/book" xmlns:act="http://www.gnucash.org/XML/act" xmlns:slot="http://www.gnucash.org/XML/slot">
<gnc:book version="2.0.0">
<book:id type="guid">${"a".repeat(32)}</book:id>
<gnc:account version="2.0.0">
  <act:name>Root</act:name>
  <act:id type="guid">${"b".repeat(32)}</act:id>
  <act:type>ROOT</act:type>
  <act:slots>
    <slot><slot:key>tax-related</slot:key><slot:value type="string">1</slot:value></slot>
    <slot><slot:key>tax-US</slot:key><slot:value type="frame">
      <slot><slot:key>code</slot:key><slot:value type="string">N293</slot:value></slot>
      <slot><slot:key>nested</slot:key><slot:value type="frame"></slot:value></slot>
    </slot:value></slot>
  </act:slots>
</gnc:account>
<gnc:account><act:name>Child</act:name><act:id type="guid">${"c".repeat(32)}</act:id><act:type>BANK</act:type></gnc:account>
<gnc:transaction version="2.0.0"><trn:id type="guid">${"d".repeat(32)}</trn:id><trn:description>No currency</trn:description></gnc:transaction>
</gnc:book>
</gnc-v2>`;

describe("book-file coverage edge cases", () => {
  it("defaults optional snapshot fields for sparse accounts and transactions", () => {
    const snapshot = parseGnuCashXml(MINIMAL_BOOK);
    expect(snapshot.currencyCode).toBeNull();
    expect(snapshot.fraction).toBeNull();
    const root = snapshot.accounts.find((account) => account.name === "Root");
    expect(root?.taxRelated).toBe(true);
    expect(root?.taxUs).toEqual([{ key: "code", type: "string", text: "N293" }]);
    expect(snapshot.transactions[0]).toMatchObject({
      description: "No currency",
      date: "",
      currencyCode: null,
    });
  });

  it("rejects malformed XML terminals and unparsable declaration attributes", () => {
    expect(() => parseXml("<!-- open")).toThrow(BookFormatError);
    expect(() => parseXml("<?open")).toThrow(BookFormatError);
    expect(() => parseXml("<a")).toThrow(BookFormatError);
    expect(() => parseXml("<a></b>")).toThrow(BookFormatError);
    expect(() => parseXml("<a>text")).toThrow(BookFormatError);
    expect(() => parseXml('<a x="1"/>')).not.toThrow();
  });

  it("streams plain and gzip books in chunks and enforces size limits", async () => {
    const plain = new TextEncoder().encode(MINIMAL_BOOK);
    const chunks: string[] = [];
    for await (const chunk of readBookXmlChunks(plain)) chunks.push(chunk);
    expect(chunks.join("")).toBe(MINIMAL_BOOK);

    const zipped = new Uint8Array(gzipSync(plain));
    const gzipChunks: string[] = [];
    for await (const chunk of readBookXmlChunks(zipped, {
      maxXmlBytes: plain.byteLength,
    })) {
      gzipChunks.push(chunk);
    }
    expect(gzipChunks.join("")).toBe(MINIMAL_BOOK);

    await expect(
      (async () => {
        for await (const _chunk of readBookXmlChunks(plain, {
          maxXmlBytes: plain.byteLength - 1,
        })) {
          // consume
        }
      })(),
    ).rejects.toBeInstanceOf(BookTooLargeError);
    await expect(
      (async () => {
        for await (const _chunk of readBookXmlChunks(zipped, {
          maxXmlBytes: plain.byteLength - 1,
        })) {
          // consume
        }
      })(),
    ).rejects.toBeInstanceOf(BookTooLargeError);

    const sqliteHeader = new TextEncoder().encode("SQLite format 3\u0000");
    await expect(
      (async () => {
        for await (const _chunk of readBookXmlChunks(sqliteHeader)) {
          // consume
        }
      })(),
    ).rejects.toBeInstanceOf(BookFormatError);
    await expect(readBookXmlText(sqliteHeader)).rejects.toBeInstanceOf(BookFormatError);
  });

  it("rejects a gzipped payload that is not XML and malformed rationals", async () => {
    const zipped = new Uint8Array(gzipSync(Buffer.from("plain text")));
    await expect(readBookSnapshot(zipped)).rejects.toBeInstanceOf(BookFormatError);
    expect(() =>
      parseGnuCashXml(
        `<gnc-v2><gnc:book><book:id>x</book:id><gnc:account><act:id>a</act:id></gnc:account><gnc:transaction><trn:id>t</trn:id><trn:split><split:value>oops</split:value></trn:split></gnc:transaction></gnc:book></gnc-v2>`,
      ),
    ).toThrow(BookFormatError);
  });
});
