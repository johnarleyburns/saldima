// SPDX-License-Identifier: AGPL-3.0-only

import { equalsMoney, money } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { fetchQuotes } from "./quote-fetch.ts";

describe("online quote fetching", () => {
  it("fetches, parses and deduplicates symbols while reporting per-symbol failures", async () => {
    const requested: string[] = [];
    const fakeFetch = async (url: string): Promise<Response> => {
      requested.push(url);
      if (url.includes("BAD")) return new Response("no", { status: 404 });
      if (url.includes("BROKEN")) return new Response("not json", { status: 200 });
      const symbol = url.includes("BRK-B") ? "BRK-B" : "AAPL";
      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: {
                  currency: "USD",
                  symbol,
                  regularMarketPrice: symbol === "AAPL" ? 182.64 : 410.1,
                  regularMarketTime: 1767225540,
                },
              },
            ],
            error: null,
          },
        }),
        { status: 200 },
      );
    };
    const result = await fetchQuotes(fakeFetch, [
      "AAPL",
      "aapl",
      "bad",
      "BAD",
      "BROKEN",
      "BRK-B",
    ]);
    expect(requested).toHaveLength(4);
    expect(result.failed.map((item) => item.symbol).sort()).toEqual(["BAD", "BROKEN"]);
    expect(result.quotes.map((quote) => quote.symbol).sort()).toEqual([
      "AAPL",
      "BRK-B",
    ]);
    const aapl = result.quotes.find((quote) => quote.symbol === "AAPL");
    expect(equalsMoney(aapl?.price ?? money(1n), money(18264n, 100n))).toBe(true);
    await expect(fetchQuotes(fakeFetch, ["not a symbol"])).rejects.toThrow(/symbol/i);
  });
});
