// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure helpers for GnuCash's "Get Quotes" workflow (Price Database -> online
 * quote download). The Book DO performs the actual fixed-provider HTTP fetch
 * through its injectable Fetch port; this module validates ticker symbols,
 * builds the fixed Yahoo Finance chart URL, and parses the response into an
 * exact rational `Money` price -- never a JavaScript `number` for money.
 */

import { type Money, parseDecimal } from "./money.ts";

export interface ParsedQuote {
  readonly symbol: string;
  readonly currency: string;
  readonly price: Money;
  /** Unix seconds reported by the provider, or null when absent. */
  readonly marketTimeSeconds: number | null;
}

/** GnuCash's own quote symbols are short ticker identifiers (AAPL, BRK-B, ^GSPC, ...). */
const SYMBOL = /^[A-Za-z0-9.^=_-]{1,24}$/;

export function validateQuoteSymbol(raw: string): string {
  const symbol = raw.trim();
  if (!symbol || !SYMBOL.test(symbol)) {
    throw new Error(
      `"${raw}" is not a valid quote symbol (use a ticker like AAPL or BRK-B)`,
    );
  }
  return symbol.toUpperCase();
}

/**
 * Fixed Yahoo Finance chart endpoint for one symbol. Symbol validation keeps
 * callers from injecting URL components; the URL itself is never user-supplied,
 * so quote fetching cannot be turned into SSRF.
 */
export function quoteFetchUrl(symbol: string): string {
  const safe = validateQuoteSymbol(symbol);
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(safe)}?range=1d&interval=1d`;
}

function extractRawNumber(body: string, key: string): string | null {
  const pattern = new RegExp(`"${key}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)`);
  const match = pattern.exec(body);
  return match?.[1] ?? null;
}

function extractRawString(body: string, key: string): string | null {
  const pattern = new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`);
  const match = pattern.exec(body);
  return match?.[1] ?? null;
}

/**
 * Parses the chart JSON response for one symbol. Extracts the price token as
 * raw decimal text so the exact rational round-trip never passes through a
 * floating-point `number` (matching the money AST invariants); throws a
 * clear error on error responses or missing fields.
 */
export function parseYahooQuoteResponse(symbol: string, body: string): ParsedQuote {
  const safeSymbol = validateQuoteSymbol(symbol);
  let parsedError: string | null = null;
  try {
    const json = JSON.parse(body) as {
      chart?: {
        result?: unknown;
        error?: { code?: string; description?: string } | null;
      };
    };
    if (json.chart?.error) {
      parsedError =
        json.chart.error.description ??
        json.chart.error.code ??
        "provider returned an error";
    } else if (!Array.isArray(json.chart?.result) || json.chart.result.length === 0) {
      parsedError = "provider returned no result";
    }
  } catch {
    parsedError = "provider returned invalid JSON";
  }
  if (parsedError) {
    throw new Error(`No quote found for ${safeSymbol}: ${parsedError}`);
  }
  const priceText = extractRawNumber(body, "regularMarketPrice");
  if (priceText === null) {
    throw new Error(`No quote found for ${safeSymbol}: missing regularMarketPrice`);
  }
  let price: Money;
  try {
    price = parseDecimal(priceText);
  } catch {
    throw new Error(`No quote found for ${safeSymbol}: invalid price "${priceText}"`);
  }
  const currency = extractRawString(body, "currency") || "USD";
  const reportedSymbol = extractRawString(body, "symbol") || safeSymbol;
  const timeText = extractRawNumber(body, "regularMarketTime");
  let marketTimeSeconds: number | null = null;
  if (timeText !== null && /^\d+$/.test(timeText)) {
    const parsed = Number.parseInt(timeText, 10);
    if (Number.isSafeInteger(parsed)) marketTimeSeconds = parsed;
  }
  return {
    symbol: reportedSymbol,
    currency: currency.toUpperCase(),
    price,
    marketTimeSeconds,
  };
}
