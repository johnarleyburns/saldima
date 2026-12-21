// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Chunked, callback-based tokenizer for GnuCash's machine-generated XML.
 * It emits structural events without building a DOM or requiring the whole
 * XML string to be resident, and avoids allocating an attribute object/text
 * slice for every tag: handlers receive buffer ranges and only parse/copy
 * the small subset they actually need to retain.
 */

import { BookFormatError } from "./book-file.ts";

export interface XmlStreamHandler {
  open(
    name: string,
    xml: string,
    attributeStart: number,
    attributeEnd: number,
    selfClosing: boolean,
  ): void;
  close(name: string): void;
  text(xml: string, start: number, end: number): void;
}

/** Parses the `key="value"` attribute pairs in `xml[start..end)` (same semantics as parseXml). */
export function parseXmlAttributes(
  xml: string,
  start: number,
  end: number,
): Record<string, string> {
  const attributes: Record<string, string> = {};
  let index = start;
  while (index < end) {
    while (index < end && xml.charCodeAt(index) <= 32) index++;
    if (index >= end) break;
    const keyStart = index;
    while (index < end) {
      const code = xml.charCodeAt(index);
      if (code <= 32 || code === 61) break;
      index++;
    }
    const key = xml.slice(keyStart, index);
    while (index < end && xml.charCodeAt(index) <= 32) index++;
    if (index >= end || xml.charCodeAt(index) !== 61) break;
    index++;
    while (index < end && xml.charCodeAt(index) <= 32) index++;
    if (index >= end || xml.charCodeAt(index) !== 34) break;
    index++;
    const valueStart = index;
    while (index < end && xml.charCodeAt(index) !== 34) index++;
    const value = xml.slice(valueStart, index);
    if (index < end) index++;
    attributes[key] = value;
  }
  return attributes;
}

const STANDARD_TX_VERSION = 'version="2.0.0"';

/** Cheap check for the overwhelmingly common `<gnc:transaction version="2.0.0">`. */
export function isStandardTransactionVersion(
  xml: string,
  start: number,
  end: number,
): boolean {
  let left = start;
  let right = end;
  while (left < right && xml.charCodeAt(left) <= 32) left++;
  while (right > left && xml.charCodeAt(right - 1) <= 32) right--;
  if (right - left !== STANDARD_TX_VERSION.length) return false;
  for (let i = 0; i < STANDARD_TX_VERSION.length; i++) {
    if (xml.charCodeAt(left + i) !== STANDARD_TX_VERSION.charCodeAt(i)) return false;
  }
  return true;
}

function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

export class StreamingXmlParser {
  private buffer = "";
  private stack: string[] = [];
  private handler: XmlStreamHandler;

  constructor(handler: XmlStreamHandler) {
    this.handler = handler;
  }

  feed(chunk: string): void {
    this.buffer += chunk;
    this.process(false);
  }

  end(): void {
    this.process(true);
    if (this.buffer.length > 0) {
      this.handler.text(this.buffer, 0, this.buffer.length);
      this.buffer = "";
    }
    if (this.stack.length !== 0) {
      throw new BookFormatError("unbalanced XML");
    }
  }

  private process(final: boolean): void {
    let index = 0;
    const xml = this.buffer;
    const length = xml.length;
    while (index < length) {
      const open = xml.indexOf("<", index);
      if (open === -1) {
        if (final && index < length) this.handler.text(xml, index, length);
        break;
      }
      if (open > index) {
        this.handler.text(xml, index, open);
        index = open;
      }
      const afterOpen = open + 1;
      if (afterOpen >= length) break;
      const first = xml.charCodeAt(afterOpen);
      if (first === 33) {
        // Comment or declaration/CDATA (GnuCash writes only comments/PIs).
        if (xml.startsWith("<!--", open)) {
          const end = xml.indexOf("-->", open + 4);
          if (end === -1) {
            if (!final) break;
            throw new BookFormatError("unterminated comment");
          }
          index = end + 3;
          continue;
        }
        const end = xml.indexOf(">", afterOpen);
        if (end === -1) {
          if (!final) break;
          throw new BookFormatError("unterminated tag");
        }
        index = end + 1;
        continue;
      }
      if (first === 63) {
        const end = xml.indexOf("?>", open + 2);
        if (end === -1) {
          if (!final) break;
          throw new BookFormatError("unterminated processing instruction");
        }
        index = end + 2;
        continue;
      }
      if (first === 47) {
        const close = xml.indexOf(">", afterOpen + 1);
        if (close === -1) {
          if (!final) break;
          throw new BookFormatError("unterminated tag");
        }
        let nameStart = afterOpen + 1;
        let nameEnd = close;
        while (nameStart < nameEnd && isSpace(xml.charCodeAt(nameStart))) nameStart++;
        while (nameEnd > nameStart && isSpace(xml.charCodeAt(nameEnd - 1))) nameEnd--;
        const expected = this.stack.pop();
        if (expected === undefined) {
          throw new BookFormatError(
            `mismatched closing tag ${xml.slice(nameStart, nameEnd)}`,
          );
        }
        let matches = nameEnd - nameStart === expected.length;
        if (matches) {
          for (let i = 0; i < expected.length; i++) {
            if (xml.charCodeAt(nameStart + i) !== expected.charCodeAt(i)) {
              matches = false;
              break;
            }
          }
        }
        if (!matches) {
          throw new BookFormatError(
            `mismatched closing tag ${xml.slice(nameStart, nameEnd)}`,
          );
        }
        this.handler.close(expected);
        index = close + 1;
        continue;
      }
      // Opening tag: find '>' and scan name/attributes without slicing the body.
      const close = xml.indexOf(">", afterOpen);
      if (close === -1) {
        if (!final) break;
        throw new BookFormatError("unterminated tag");
      }
      let tagEnd = close;
      while (tagEnd > afterOpen && isSpace(xml.charCodeAt(tagEnd - 1))) tagEnd--;
      let selfClosing = false;
      if (tagEnd > afterOpen && xml.charCodeAt(tagEnd - 1) === 47) {
        selfClosing = true;
        tagEnd--;
        while (tagEnd > afterOpen && isSpace(xml.charCodeAt(tagEnd - 1))) tagEnd--;
      }
      let nameStart = afterOpen;
      while (nameStart < tagEnd && isSpace(xml.charCodeAt(nameStart))) nameStart++;
      let nameEnd = nameStart;
      while (nameEnd < tagEnd) {
        const code = xml.charCodeAt(nameEnd);
        if (code <= 32 || code === 47) break;
        nameEnd++;
      }
      if (nameEnd === nameStart) throw new BookFormatError("unterminated tag");
      const name = xml.slice(nameStart, nameEnd);
      if (!selfClosing) this.stack.push(name);
      this.handler.open(name, xml, nameEnd, tagEnd, selfClosing);
      if (selfClosing) this.handler.close(name);
      index = close + 1;
    }
    this.buffer = final ? "" : xml.slice(index);
  }
}
