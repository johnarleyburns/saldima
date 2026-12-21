// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Online quote fetching (Price Database -> Get Quotes) against a single
 * fixed provider (Yahoo Finance's public chart endpoint), with ticker
 * validation and exact-rational parsing from `@saldima/gnucash/quotes`.
 * The HTTP client is injected so tests (and the Book DO's `FETCH` override)
 * never touch the real network.
 */

import {
  type Money,
  parseYahooQuoteResponse,
  quoteFetchUrl,
  validateQuoteSymbol,
} from "@saldima/gnucash";

export interface FetchedQuote {
  readonly symbol: string;
  readonly currency: string;
  readonly price: Money;
  readonly marketTimeSeconds: number | null;
}

export interface FailedQuote {
  readonly symbol: string;
  readonly error: string;
}

export interface FetchQuotesResult {
  readonly quotes: readonly FetchedQuote[];
  readonly failed: readonly FailedQuote[];
}

export type QuoteFetch = (url: string, init?: RequestInit) => Promise<Response>;

export async function fetchQuotes(
  fetchImpl: QuoteFetch,
  rawSymbols: readonly string[],
): Promise<FetchQuotesResult> {
  const unique: string[] = [];
  for (const raw of rawSymbols) {
    const symbol = validateQuoteSymbol(raw);
    if (!unique.includes(symbol)) unique.push(symbol);
  }
  if (unique.length === 0) throw new Error("Enter at least one ticker symbol.");
  const results = await Promise.all(
    unique.map(async (symbol): Promise<FetchedQuote | FailedQuote> => {
      try {
        const response = await fetchImpl(quoteFetchUrl(symbol), {
          headers: {
            accept: "application/json",
            "user-agent": "Saldima/1.0 (compatible with GnuCash; quote fetch)",
          },
        });
        if (!response.ok) {
          return { symbol, error: `provider returned HTTP ${response.status}` };
        }
        const body = await response.text();
        return parseYahooQuoteResponse(symbol, body);
      } catch (error) {
        return {
          symbol,
          error: error instanceof Error ? error.message : "quote fetch failed",
        };
      }
    }),
  );
  const quotes: FetchedQuote[] = [];
  const failed: FailedQuote[] = [];
  for (const result of results) {
    if ("price" in result) quotes.push(result);
    else failed.push(result);
  }
  return { quotes, failed };
}
