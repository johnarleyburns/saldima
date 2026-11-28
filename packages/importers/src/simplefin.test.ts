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
});

describe("fetching SimpleFIN accounts", () => {
  it("GETs <accessUrl>/accounts?version=2 and returns the accounts", async () => {
    let calledUrl = "";
    const fetchImpl = fakeFetch((url) => {
      calledUrl = url;
      return Response.json({
        accounts: [
          { id: "acct-1", name: "Checking", balance: "100.00", transactions: [] },
        ],
      });
    });
    const accounts = await fetchSimplefinAccounts(fetchImpl, ACCESS_URL);
    expect(calledUrl).toBe(`${ACCESS_URL}/accounts?version=2`);
    expect(accounts).toEqual([
      { id: "acct-1", name: "Checking", balance: "100.00", transactions: [] },
    ]);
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
});
