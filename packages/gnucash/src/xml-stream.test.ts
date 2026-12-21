// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { BookFormatError } from "./book-file.ts";
import { guidFrom } from "./guid.ts";
import { GncXmlDocument } from "./xml-document.ts";
import {
  isStandardTransactionVersion,
  parseXmlAttributes,
  StreamingXmlParser,
  type XmlStreamHandler,
} from "./xml-stream.ts";

interface Event {
  readonly kind: "open" | "close" | "text";
  readonly name?: string;
  readonly attributes?: Record<string, string>;
  readonly selfClosing?: boolean;
  readonly text?: string;
}

function parseEvents(chunks: readonly string[]): Event[] {
  const events: Event[] = [];
  const handler: XmlStreamHandler = {
    open(name, xml, attrStart, attrEnd, selfClosing) {
      events.push({
        kind: "open",
        name,
        attributes: parseXmlAttributes(xml, attrStart, attrEnd),
        selfClosing,
      });
    },
    close(name) {
      events.push({ kind: "close", name });
    },
    text(xml, start, end) {
      events.push({ kind: "text", text: xml.slice(start, end) });
    },
  };
  const parser = new StreamingXmlParser(handler);
  for (const chunk of chunks) parser.feed(chunk);
  parser.end();
  return events;
}

function splitEvery(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += size) {
    chunks.push(text.slice(offset, offset + size));
  }
  return chunks;
}

describe("StreamingXmlParser", () => {
  const sample = `<?xml version="1.0"?>
<!-- leading comment -->
<gnc-v2 xmlns:gnc="urn:gnc">
  <gnc:book version="2.0.0">
    <empty/>
    <leaf attr="a b">  hello &amp; world  </leaf>
  </gnc:book>
</gnc-v2>`;

  it("emits identical events for every chunk size", () => {
    const whole = parseEvents([sample]);
    expect(whole).toContainEqual({
      kind: "open",
      name: "gnc-v2",
      attributes: { "xmlns:gnc": "urn:gnc" },
      selfClosing: false,
    });
    expect(whole).toContainEqual({
      kind: "open",
      name: "empty",
      attributes: {},
      selfClosing: true,
    });
    expect(whole).toContainEqual({ kind: "close", name: "empty" });
    expect(whole).toContainEqual({
      kind: "open",
      name: "leaf",
      attributes: { attr: "a b" },
      selfClosing: false,
    });
    expect(
      whole.some((event) => event.kind === "text" && event.text?.includes("hello")),
    ).toBe(true);
    for (const size of [1, 2, 3, 7, 31]) {
      expect(parseEvents(splitEvery(sample, size))).toEqual(whole);
    }
  });

  it("rejects mismatched or unbalanced tags", () => {
    expect(() => parseEvents(["<a></b>"])).toThrow(BookFormatError);
    expect(() => parseEvents(["<a><b></b>"])).toThrow(BookFormatError);
    expect(() => parseEvents(["<a"])).toThrow(BookFormatError);
    expect(() => parseEvents(["<!-- unterminated"])).toThrow(BookFormatError);
  });

  it("parses attributes and recognizes only the standard transaction header", () => {
    expect(parseXmlAttributes(`<x a="1"  b = "two words" />`, 2, 30)).toEqual({
      a: "1",
      b: "two words",
    });
    const standard = `<gnc:transaction version="2.0.0">`;
    expect(isStandardTransactionVersion(standard, 16, standard.length - 1)).toBe(true);
    const extended = `<gnc:transaction version="2.0.0" x="1">`;
    expect(isStandardTransactionVersion(extended, 16, extended.length - 1)).toBe(false);
    const otherVersion = `<gnc:transaction version="3.0.0">`;
    expect(
      isStandardTransactionVersion(otherVersion, 16, otherVersion.length - 1),
    ).toBe(false);
  });
});

describe("GncXmlDocument chunked parsing and serialization", () => {
  function bookWithTransactions(count: number): string {
    const bank = "b".repeat(32);
    const income = "c".repeat(32);
    const root = "a".repeat(32);
    const transactions: string[] = [];
    for (let i = 0; i < count; i++) {
      const tx = i.toString(16).padStart(32, "0");
      const s1 = (i * 2 + 1).toString(16).padStart(32, "0");
      const s2 = (i * 2 + 2).toString(16).padStart(32, "0");
      transactions.push(`<gnc:transaction version="2.0.0">
<trn:id type="guid">${tx}</trn:id>
<trn:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></trn:currency>
<trn:date-posted><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-posted>
<trn:date-entered><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-entered>
<trn:description>Entry ${i}</trn:description>
<trn:splits><trn:split>
<split:id type="guid">${s1}</split:id>
<split:reconciled-state>n</split:reconciled-state>
<split:value>100/100</split:value>
<split:quantity>100/100</split:quantity>
<split:account type="guid">${bank}</split:account>
</trn:split><trn:split>
<split:id type="guid">${s2}</split:id>
<split:reconciled-state>n</split:reconciled-state>
<split:value>-100/100</split:value>
<split:quantity>-100/100</split:quantity>
<split:account type="guid">${income}</split:account>
</trn:split></trn:splits>
</gnc:transaction>`);
    }
    return `<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:act="http://www.gnucash.org/XML/act" xmlns:book="http://www.gnucash.org/XML/book" xmlns:cmdty="http://www.gnucash.org/XML/cmdty" xmlns:split="http://www.gnucash.org/XML/split" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:ts="http://www.gnucash.org/XML/ts">
<gnc:book version="2.0.0">
<book:id type="guid">${"d".repeat(32)}</book:id>
<gnc:commodity version="2.0.0"><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id><cmdty:fraction>100</cmdty:fraction></gnc:commodity>
<gnc:account version="2.0.0"><act:name>Root</act:name><act:id type="guid">${root}</act:id><act:type>ROOT</act:type><act:code/><act:description/></gnc:account>
<gnc:account version="2.0.0"><act:name>Bank</act:name><act:id type="guid">${bank}</act:id><act:type>BANK</act:type><act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity><act:commodity-scu>100</act:commodity-scu><act:parent type="guid">${root}</act:parent><act:code/><act:description/></gnc:account>
<gnc:account version="2.0.0"><act:name>Income</act:name><act:id type="guid">${income}</act:id><act:type>INCOME</act:type><act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity><act:commodity-scu>100</act:commodity-scu><act:parent type="guid">${root}</act:parent><act:code/><act:description/></gnc:account>
${transactions.join("\n")}
</gnc:book>
</gnc-v2>`;
  }

  it("matches whole-string parse for tiny chunks and async chunks", async () => {
    const xml = bookWithTransactions(30);
    const whole = GncXmlDocument.parse(xml);
    const chunked = GncXmlDocument.parseChunks(splitEvery(xml, 7));
    const asyncChunked = await GncXmlDocument.parseAsyncChunks(
      (async function* () {
        for (const chunk of splitEvery(xml, 11)) yield chunk;
      })(),
    );
    expect(chunked.serialize()).toBe(whole.serialize());
    expect(asyncChunked.serialize()).toBe(whole.serialize());
    expect(chunked.transactions()).toHaveLength(30);
    expect(chunked.transactions().every((tx) => tx.splits.length === 2)).toBe(true);
  });

  it("serializeChunks yields multiple bounded chunks whose join equals serialize()", () => {
    const document = GncXmlDocument.parse(bookWithTransactions(600));
    const chunks = [...document.serializeChunks()];
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(document.serialize());
    expect([...document.transactionGuids()]).toHaveLength(600);
  });

  it("round-trips a transaction with extras through streaming parse/serialize", () => {
    const xml = `<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:book="http://www.gnucash.org/XML/book" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:split="http://www.gnucash.org/XML/split" xmlns:slot="http://www.gnucash.org/XML/slot" xmlns:ts="http://www.gnucash.org/XML/ts">
<gnc:book version="2.0.0">
<book:id type="guid">${"d".repeat(32)}</book:id>
<gnc:transaction version="2.0.0">
  <trn:id type="guid">${"e".repeat(32)}</trn:id>
  <trn:date-posted><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-posted>
  <trn:date-entered><ts:date>2026-01-02 00:00:00 +0000</ts:date></trn:date-entered>
  <trn:description>Has slot</trn:description>
  <trn:slots><slot><slot:key>notes</slot:key><slot:value type="string">keep me</slot:value></slot></trn:slots>
  <trn:splits><trn:split>
    <split:id type="guid">${"f0".repeat(16)}</split:id>
    <split:value>-100/100</split:value>
    <split:account type="guid">${"f1".repeat(16)}</split:account>
  </trn:split><trn:split>
    <split:id type="guid">${"f2".repeat(16)}</split:id>
    <split:value>100/100</split:value>
    <split:account type="guid">${"f3".repeat(16)}</split:account>
  </trn:split></trn:splits>
</gnc:transaction>
</gnc:book>
</gnc-v2>`;
    const document = GncXmlDocument.parseChunks(splitEvery(xml, 5));
    const serialized = [...document.serializeChunks()].join("");
    expect(serialized).toContain("<slot:key>notes</slot:key>");
    expect(serialized).toContain("keep me");
    expect(
      GncXmlDocument.parse(serialized).transaction("e".repeat(32))?.description,
    ).toBe("Has slot");
    const guid = guidFrom("e".repeat(32));
    expect(document.transaction(guid)?.guid).toBe(guid);
  });
});
