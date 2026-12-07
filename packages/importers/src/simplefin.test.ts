// SPDX-License-Identifier: AGPL-3.0-only
import { formatMoney } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";

import {
  claimSetupToken,
  decodeSetupToken,
  fetchSimplefinAccounts,
  mapSimplefinTransactionsToImportRows,
  type SimplefinAccount,
  SimplefinError,
} from "./simplefin.ts";

const CLAIM_URL = "https://bridge.simplefin.org/simplefin/claim/abc123";
const ACCESS_URL = "https://user:pass@bridge.simplefin.org/simplefin";
const SETUP_TOKEN = btoa(CLAIM_URL);

function fakeFetch(
  handler: (url: string, init: RequestInit | undefined) => Response,
): typeof fetch {
  return (async (url: string, init?: RequestInit) =>
    handler(url, init)) as typeof fetch;
}

describe("SimpleFIN setup token", () => {
  it("decodes a base64 setup token to its claim URL", () => {
    expect(decodeSetupToken(SETUP_TOKEN)).toBe(CLAIM_URL);
  });

  it("rejects a token that is not base64 or does not decode to a URL", () => {
    expect(() => decodeSetupToken("not valid base64!!")).toThrow(SimplefinError);
    expect(() => decodeSetupToken(btoa("not a url"))).toThrow(SimplefinError);
  });
});

describe("claiming a setup token", () => {
  it("POSTs the decoded claim URL and returns the Access URL", async () => {
    let calledUrl = "";
    let calledMethod = "";
    const fetchImpl = fakeFetch((url, init) => {
      calledUrl = url;
      calledMethod = init?.method ?? "";
      return new Response(ACCESS_URL);
    });
    await expect(claimSetupToken(fetchImpl, SETUP_TOKEN)).resolves.toBe(ACCESS_URL);
    expect(calledUrl).toBe(CLAIM_URL);
    expect(calledMethod).toBe("POST");
  });

  it("surfaces a SimpleFIN error on a non-OK claim response", async () => {
    const fetchImpl = fakeFetch(() => new Response("gone", { status: 410 }));
    await expect(claimSetupToken(fetchImpl, SETUP_TOKEN)).rejects.toThrow(
      SimplefinError,
    );
  });

  it("rejects a response that is not a usable Access URL", async () => {
    const fetchImpl = fakeFetch(() => new Response("not a url"));
    await expect(claimSetupToken(fetchImpl, SETUP_TOKEN)).rejects.toThrow(
      SimplefinError,
    );
  });

  it("surfaces the real underlying failure's detail when the claim request itself fails", async () => {
    const fetchImpl = fakeFetch(() => {
      throw new TypeError("fetch failed: getaddrinfo ENOTFOUND");
    });
    await expect(claimSetupToken(fetchImpl, SETUP_TOKEN)).rejects.toThrow(/ENOTFOUND/);
  });
});

describe("fetching SimpleFIN accounts", () => {
  it("strips the Access URL's embedded Basic-Auth credentials into an Authorization header, GETs the credential-free <url>/accounts?version=2, and returns the accounts", async () => {
    // Real `fetch()` -- in Node, workerd and browsers alike -- throws a
    // TypeError before any network call when handed a URL with embedded
    // userinfo (verified directly against this Node runtime), so a URL
    // with credentials still in it reaching this handler would itself be
    // the production bug: SimpleFIN setup tokens worked for "claim" (no
    // credentials in that URL) but always failed listing accounts.
    let calledUrl = "";
    let calledHeaders: Headers | undefined;
    const fetchImpl = fakeFetch((url, init) => {
      if (/:[^/@]*@/.test(url)) {
        throw new TypeError(
          `Request cannot be constructed from a URL that includes credentials: ${url}`,
        );
      }
      calledUrl = url;
      calledHeaders = new Headers(init?.headers);
      return Response.json({
        accounts: [
          { id: "acct-1", name: "Checking", balance: "100.00", transactions: [] },
        ],
      });
    });
    const accounts = await fetchSimplefinAccounts(fetchImpl, ACCESS_URL);
    expect(calledUrl).toBe("https://bridge.simplefin.org/simplefin/accounts?version=2");
    expect(calledHeaders?.get("Authorization")).toBe(`Basic ${btoa("user:pass")}`);
    expect(accounts).toEqual([
      { id: "acct-1", name: "Checking", balance: "100.00", transactions: [] },
    ]);
  });

  it("sends no Authorization header when the Access URL carries no credentials", async () => {
    let calledHeaders: Headers | undefined;
    const fetchImpl = fakeFetch((_url, init) => {
      calledHeaders = new Headers(init?.headers);
      return Response.json({ accounts: [] });
    });
    await fetchSimplefinAccounts(fetchImpl, "https://bridge.simplefin.org/simplefin");
    expect(calledHeaders?.has("Authorization")).toBe(false);
  });

  it("rejects an Access URL that isn't a valid URL", async () => {
    const fetchImpl = fakeFetch(() => new Response("unreachable"));
    await expect(fetchSimplefinAccounts(fetchImpl, "not a url")).rejects.toThrow(
      SimplefinError,
    );
  });

  it("surfaces a SimpleFIN error on a non-OK accounts response", async () => {
    const fetchImpl = fakeFetch(() => new Response("nope", { status: 500 }));
    await expect(fetchSimplefinAccounts(fetchImpl, ACCESS_URL)).rejects.toThrow(
      SimplefinError,
    );
  });

  it("rejects an unexpected response shape", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ notAccounts: true }));
    await expect(fetchSimplefinAccounts(fetchImpl, ACCESS_URL)).rejects.toThrow(
      SimplefinError,
    );
  });

  it("surfaces the real underlying failure's detail, not a generic message, when the network request itself fails", async () => {
    const fetchImpl = fakeFetch(() => {
      throw new TypeError("fetch failed: ECONNRESET");
    });
    await expect(fetchSimplefinAccounts(fetchImpl, ACCESS_URL)).rejects.toThrow(
      /ECONNRESET/,
    );
  });

  it("rejects an account with an unexpected shape (missing id/name) instead of returning it uncaught", async () => {
    const fetchImpl = fakeFetch(() =>
      Response.json({ accounts: [{ balance: "1.00", transactions: [] }] }),
    );
    await expect(fetchSimplefinAccounts(fetchImpl, ACCESS_URL)).rejects.toThrow(
      SimplefinError,
    );
  });

  it("sends no start-date when none is given (the real bug: real bridges then return no transaction history)", async () => {
    let calledUrl = "";
    const fetchImpl = fakeFetch((url) => {
      calledUrl = url;
      return Response.json({ accounts: [] });
    });
    await fetchSimplefinAccounts(fetchImpl, ACCESS_URL);
    expect(calledUrl).toBe("https://bridge.simplefin.org/simplefin/accounts?version=2");
  });

  it("sends the real SimpleFIN `start-date` query parameter when given, as whole Unix seconds", async () => {
    let calledUrl = "";
    const fetchImpl = fakeFetch((url) => {
      calledUrl = url;
      return Response.json({ accounts: [] });
    });
    await fetchSimplefinAccounts(fetchImpl, ACCESS_URL, 1_700_000_000.9);
    expect(calledUrl).toBe(
      "https://bridge.simplefin.org/simplefin/accounts?version=2&start-date=1700000000",
    );
  });
});

describe("SimpleFIN transaction -> ImportRow mapping", () => {
  it("maps a clean posted transaction, amount sign preserved", () => {
    const account: SimplefinAccount = {
      id: "acct-1",
      name: "Checking",
      balance: "100.00",
      transactions: [
        {
          id: "txn-1",
          posted: 1705320000,
          amount: "-42.50",
          description: "Coffee shop",
        },
        { id: "txn-2", posted: 1705320000, amount: "100.00", description: "Paycheck" },
      ],
    };
    const rows = mapSimplefinTransactionsToImportRows(account);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      date: "2024-01-15",
      amount: { num: -4250n, denom: 100n },
      payee: "Coffee shop",
      memo: "",
      reference: "txn-1",
      category: "",
      splits: [],
    });
    expect(formatMoney(rows[1]?.amount ?? { num: 0n, denom: 1n }, 100n)).toBe("100.00");
  });

  it("skips pending transactions (posted === 0)", () => {
    const account: SimplefinAccount = {
      id: "acct-1",
      name: "Checking",
      balance: "100.00",
      transactions: [
        {
          id: "txn-pending",
          posted: 0,
          amount: "-5.00",
          description: "Pending charge",
        },
      ],
    };
    expect(mapSimplefinTransactionsToImportRows(account)).toEqual([]);
  });

  it("treats a real bridge omitting `transactions` entirely (an optional field per the SimpleFIN protocol spec) as none, not a crash", () => {
    // Real production bug, reproduced with a real stack trace before this
    // fix: `for (const transaction of account.transactions)` threw
    // "TypeError: account.transactions is not iterable" and crashed the
    // whole sync request with an uncaught exception when a real bridge
    // sent no `transactions` key at all.
    const account = {
      id: "acct-1",
      name: "Checking",
      balance: "100.00",
    } as unknown as SimplefinAccount;
    expect(mapSimplefinTransactionsToImportRows(account)).toEqual([]);
  });

  it("rejects a non-array `transactions` field with a SimplefinError, not an uncaught exception", () => {
    const account = {
      id: "acct-1",
      name: "Checking",
      balance: "100.00",
      transactions: "not an array",
    } as unknown as SimplefinAccount;
    expect(() => mapSimplefinTransactionsToImportRows(account)).toThrow(SimplefinError);
  });

  it("rejects a transaction with an unexpected shape with a SimplefinError, not an uncaught exception", () => {
    const account = {
      id: "acct-1",
      name: "Checking",
      balance: "100.00",
      transactions: [{ id: "txn-1", posted: 1705320000 }],
    } as unknown as SimplefinAccount;
    expect(() => mapSimplefinTransactionsToImportRows(account)).toThrow(SimplefinError);
  });

  it("rejects a transaction with an unparsable amount with a SimplefinError, not an uncaught exception", () => {
    const account: SimplefinAccount = {
      id: "acct-1",
      name: "Checking",
      balance: "100.00",
      transactions: [
        { id: "txn-1", posted: 1705320000, amount: "not a number", description: "x" },
      ],
    };
    expect(() => mapSimplefinTransactionsToImportRows(account)).toThrow(SimplefinError);
  });
});
