// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";

import { BookFormatError } from "./book-file.ts";
import {
  parseXmlAttributes,
  StreamingXmlParser,
  type XmlStreamHandler,
} from "./xml-stream.ts";

function collect(chunks: readonly string[]): string[] {
  const events: string[] = [];
  const handler: XmlStreamHandler = {
    open(name, _xml, _start, _end, selfClosing) {
      events.push(`open:${name}:${selfClosing}`);
    },
    close(name) {
      events.push(`close:${name}`);
    },
    text(_xml, start, end) {
      events.push(`text:${_xml.slice(start, end)}`);
    },
  };
  const parser = new StreamingXmlParser(handler);
  for (const chunk of chunks) parser.feed(chunk);
  parser.end();
  return events;
}

describe("xml stream edge cases", () => {
  it("parses malformed or truncated attribute lists without hanging", () => {
    const text = '  a="1"   ';
    expect(parseXmlAttributes(text, 0, text.length)).toEqual({ a: "1" });
    expect(parseXmlAttributes(' a="1" b = "2" c="3"', 0, 22)).toEqual({
      a: "1",
      b: "2",
      c: "3",
    });
    expect(parseXmlAttributes(' a="1" b = "2" c="3"', 0, 16)).toEqual({
      a: "1",
      b: "2",
    });
    expect(parseXmlAttributes("<x a>", 2, 4)).toEqual({});
    expect(parseXmlAttributes("<x a=unquoted>", 2, 14)).toEqual({});
    expect(parseXmlAttributes('<x a="unterminated', 2, 19)).toEqual({
      a: "unterminated",
    });
    expect(parseXmlAttributes("   ", 0, 3)).toEqual({});
    // An attribute with an unclosed quote still records the partial value.
    expect(parseXmlAttributes('a="value', 0, 9)).toEqual({ a: "value" });
  });

  it("handles trailing text and self-closing tags split across chunks", () => {
    expect(collect(["a<b/>c"])).toEqual(["text:a", "open:b:true", "close:b", "text:c"]);
    const events: string[] = [];
    const handler: XmlStreamHandler = {
      open(name) {
        events.push(name);
      },
      close(name) {
        events.push(`/${name}`);
      },
      text(_xml, start, end) {
        events.push(_xml.slice(start, end));
      },
    };
    const parser = new StreamingXmlParser(handler);
    parser.feed("hello ");
    parser.feed("<a ");
    parser.feed("/>");
    parser.feed("bye");
    parser.end();
    expect(events).toEqual(["hello ", "a", "/a", "bye"]);
  });

  it("rejects unterminated comments, declarations, PIs, closing and opening tags", () => {
    expect(() => collect(["<!-- open"])).toThrow(BookFormatError);
    expect(() => collect(["<!DOCTYPE ]"])).toThrow(BookFormatError);
    expect(() => collect(["<?xml "])).toThrow(BookFormatError);
    expect(() => collect(["<a></a"])).toThrow(BookFormatError);
    expect(() => collect(["<a"])).toThrow(BookFormatError);
    expect(() => collect(["</a>"])).toThrow(BookFormatError);
    expect(() => collect(["<a></b>"])).toThrow(BookFormatError);
    expect(() => collect(["<ab></cd>"])).toThrow(BookFormatError);
    expect(() => collect(["<>"])).toThrow(BookFormatError);
    expect(() => collect(["< />"])).toThrow(BookFormatError);
  });

  it("ignores declarations and PIs while handling whitespace in closing tags", () => {
    expect(collect(["<!DOCTYPE x><a>x</ a >"])).toEqual([
      "open:a:false",
      "text:x",
      "close:a",
    ]);
    expect(collect(["<?pi doSomething?>tail"])).toEqual(["text:tail"]);
  });
});
