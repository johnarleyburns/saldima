// SPDX-License-Identifier: AGPL-3.0-only

import { type CsvColumnMap, parseCsv } from "./csv.ts";
import type { ImportDateFormat } from "./date.ts";
import { isMt940, parseMt940 } from "./mt940.ts";
import { isOfx, parseOfx } from "./ofx.ts";
import { parseQif } from "./qif.ts";
import type { ImportResult, ImportSource } from "./types.ts";

export function detectImportSource(fileName: string, text: string): ImportSource {
  const head = text.slice(0, 4096);
  if (isOfx(head)) return "ofx";
  if (isMt940(text)) return "mt940";
  if (/(^|\n)\s*!Type:/i.test(text)) return "qif";
  if (/(^|\n)\^(\r?\n|$)/.test(text) && /(^|\n)(D\s*\d|T\s*[-+(]?\d)/.test(text)) {
    return "qif";
  }
  const extension = fileName.toLowerCase().split(".").pop() ?? "";
  if (extension === "ofx" || extension === "qfx") return "ofx";
  if (extension === "sta" || extension === "mt940" || extension === "mt") {
    return "mt940";
  }
  return "csv";
}

export interface ParseImportFileOptions {
  readonly dateFormat?: ImportDateFormat;
  readonly csvMap?: CsvColumnMap;
}

export function parseImportFile(
  fileName: string,
  text: string,
  options: ParseImportFileOptions = {},
): ImportResult {
  const source = detectImportSource(fileName, text);
  const dateFormat = options.dateFormat ?? "auto";
  if (source === "qif") return parseQif(text, dateFormat);
  if (source === "ofx") return parseOfx(text, dateFormat);
  if (source === "mt940") return parseMt940(text);
  return parseCsv(text, options.csvMap, dateFormat);
}
