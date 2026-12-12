// SPDX-License-Identifier: AGPL-3.0-only
import { formatMoney } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";

import {
  claimSetupToken,
  decodeSetupToken,
  fetchSimplefinAccounts,
  guessDateRangeCapDays,
  isPrivateOrLoopbackHost,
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

  it("rejects a claim URL that isn't https (blind SSRF)", () => {
    expect(() => decodeSetupToken(btoa("http://bridge.simplefin.org/claim"))).toThrow(
      SimplefinError,
    );
  });

  it("rejects a claim URL targeting a private, loopback or link-local address", () => {
    for (const host of [
      "localhost",
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.5",
      "192.168.1.1",
      "169.254.1.1",
      "[::1]",
      "[fe80::1]",
      "[fc00::1]",
    ]) {
      expect(
        () => decodeSetupToken(btoa(`https://${host}/claim`)),
        `expected ${host} to be rejected`,
      ).toThrow(SimplefinError);
    }
  });

  it("still accepts a normal public https claim URL", () => {
    expect(decodeSetupToken(btoa("https://bridge.simplefin.org/claim"))).toBe(
      "https://bridge.simplefin.org/claim",
    );
  });

  it("allowInsecureLocalTargets opts back into a private/loopback http target -- only ever set for ENVIRONMENT === local, see book.ts", () => {
    expect(decodeSetupToken(btoa("http://127.0.0.1:4000/claim"), true)).toBe(
      "http://127.0.0.1:4000/claim",
    );
  });
});

describe("isPrivateOrLoopbackHost", () => {
  it("flags every private/loopback/link-local/unique-local range it documents", () => {
    for (const host of [
      "localhost",
      "sub.localhost",
      "127.0.0.1",
      "127.255.255.255",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "169.254.1.1",
      "0.0.0.0",
      "[::1]",
      "[::]",
      "[fe80::1]",
      "[febf::1]",
      "[fc00::1]",
      "[fd12::1]",
    ]) {
      expect(isPrivateOrLoopbackHost(host), `expected ${host} to be flagged`).toBe(
        true,
      );
    }
  });

  it("allows a normal public hostname, a public IPv4 literal and a public IPv6 literal", () => {
    for (const host of [
      "bridge.simplefin.org",
      "8.8.8.8",
      "172.32.0.1", // just outside the 172.16.0.0/12 private range
      "[2001:4860:4860::8888]",
    ]) {
      expect(isPrivateOrLoopbackHost(host), `expected ${host} to be allowed`).toBe(
        false,
      );
    }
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
    const result = await fetchSimplefinAccounts(fetchImpl, ACCESS_URL);
    expect(calledUrl).toBe("https://bridge.simplefin.org/simplefin/accounts?version=2");
    expect(calledHeaders?.get("Authorization")).toBe(`Basic ${btoa("user:pass")}`);
    expect(result.accounts).toEqual([
      { id: "acct-1", name: "Checking", balance: "100.00", transactions: [] },
    ]);
    expect(result.errlist).toEqual([]);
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

  it("rejects an Access URL that isn't https (blind SSRF)", async () => {
    const fetchImpl = fakeFetch(() => new Response("unreachable"));
    await expect(
      fetchSimplefinAccounts(
        fetchImpl,
        "http://user:pass@bridge.simplefin.org/simplefin",
      ),
    ).rejects.toThrow(SimplefinError);
  });

  it("rejects an Access URL targeting a private, loopback or link-local address -- the real risk: SimpleFIN's own claim response could hand back any Access URL it likes", async () => {
    const fetchImpl = fakeFetch(() => new Response("unreachable"));
    for (const host of ["localhost", "127.0.0.1", "10.0.0.5", "169.254.169.254"]) {
      await expect(
        fetchSimplefinAccounts(fetchImpl, `https://user:pass@${host}/simplefin`),
        `expected ${host} to be rejected`,
      ).rejects.toThrow(SimplefinError);
    }
  });

  it("allowInsecureLocalTargets opts back into a private/loopback http Access URL -- only ever set for ENVIRONMENT === local, see book.ts", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ accounts: [] }));
    await expect(
      fetchSimplefinAccounts(
        fetchImpl,
        "http://e2euser:e2epass@127.0.0.1:4000/simplefin",
        undefined,
        undefined,
        true,
      ),
    ).resolves.toMatchObject({ accounts: [] });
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

  // Added for the chunked backfill feature (a real owner's bank bridge
  // reported "Requested date range exceeds limit of 90 days and was
  // capped." for a single wide start-date-only request): pairing every
  // request with an explicit `end-date` lets a caller bound a single
  // request's *width* regardless of how far in the past it sits.
  it("sends the real SimpleFIN `end-date` query parameter when given, alongside start-date, as whole Unix seconds", async () => {
    let calledUrl = "";
    const fetchImpl = fakeFetch((url) => {
      calledUrl = url;
      return Response.json({ accounts: [] });
    });
    await fetchSimplefinAccounts(fetchImpl, ACCESS_URL, 1_700_000_000, 1_700_100_000.9);
    expect(calledUrl).toBe(
      "https://bridge.simplefin.org/simplefin/accounts?version=2&start-date=1700000000&end-date=1700100000",
    );
  });

  it("sends no end-date when only a start-date is given", async () => {
    let calledUrl = "";
    const fetchImpl = fakeFetch((url) => {
      calledUrl = url;
      return Response.json({ accounts: [] });
    });
    await fetchSimplefinAccounts(fetchImpl, ACCESS_URL, 1_700_000_000);
    expect(calledUrl).toBe(
      "https://bridge.simplefin.org/simplefin/accounts?version=2&start-date=1700000000",
    );
  });

  // The real incident this guards against: the owner resynced 365 days of
  // history on a real, live SimpleFIN-linked account and got back only 50
  // transactions, all recent. Our own `start-date` wiring and parsing were
  // both confirmed correct by other tests in this file; these tests cover
  // the one real, fixable gap found investigating it -- a real bridge's own
  // documented channel for saying "that's not all of it" (`errlist`,
  // simplefin.org/protocol.html v2.0.0) was being fetched and silently
  // discarded. `.accounts` alone cannot distinguish "no more history exists"
  // from "the bridge has more but didn't send it and said so."
  it("parses a real `errlist` entry, including its account/connection scoping", async () => {
    const fetchImpl = fakeFetch(() =>
      Response.json({
        accounts: [
          { id: "acct-1", name: "Checking", balance: "100.00", transactions: [] },
        ],
        errlist: [
          {
            code: "act.missingdata",
            msg: "Incomplete transaction listing. Try again later.",
            account_id: "acct-1",
          },
          { code: "con.auth", msg: "Reauthorize this connection.", conn_id: "conn-1" },
        ],
      }),
    );
    const result = await fetchSimplefinAccounts(fetchImpl, ACCESS_URL);
    expect(result.errlist).toEqual([
      {
        code: "act.missingdata",
        msg: "Incomplete transaction listing. Try again later.",
        accountId: "acct-1",
      },
      { code: "con.auth", msg: "Reauthorize this connection.", connId: "conn-1" },
    ]);
  });

  it("falls back to the deprecated `errors` (plain strings) only when `errlist` itself is absent", async () => {
    const fetchImpl = fakeFetch(() =>
      Response.json({ accounts: [], errors: ["Something went wrong."] }),
    );
    const result = await fetchSimplefinAccounts(fetchImpl, ACCESS_URL);
    expect(result.errlist).toEqual([{ code: "gen.", msg: "Something went wrong." }]);
  });

  it("ignores a malformed errlist entry instead of failing the whole fetch -- errlist is advisory, not load-bearing", async () => {
    const fetchImpl = fakeFetch(() =>
      Response.json({
        accounts: [
          { id: "acct-1", name: "Checking", balance: "100.00", transactions: [] },
        ],
        errlist: [
          { code: "act.missingdata" }, // missing msg
          "not even an object",
          { code: "act.failed", msg: "Failed to get account information." },
        ],
      }),
    );
    const result = await fetchSimplefinAccounts(fetchImpl, ACCESS_URL);
    expect(result.errlist).toEqual([
      { code: "act.failed", msg: "Failed to get account information." },
    ]);
  });

  it("returns an empty errlist, never undefined, when the response has neither errlist nor errors", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ accounts: [] }));
    const result = await fetchSimplefinAccounts(fetchImpl, ACCESS_URL);
    expect(result.errlist).toEqual([]);
  });

  // Dug into for the "Adv Plus Banking" zero-leading-months investigation:
  // the real protocol (simplefin.org/protocol.html v2.0.0) also returns a
  // top-level `connections` array (Connection objects: `conn_id`, `name`,
  // `org_id`, `org_url`, `sfin_url` -- it deprecated the older Organization
  // object), which `fetchSimplefinAccounts` previously read nowhere at all
  // and silently dropped on the floor. The spec documents no "connection
  // established" timestamp on it, so this can't itself prove when a bridge
  // connection started, but it's still real signal this app was throwing
  // away entirely with zero visibility -- parsed the same lenient way as
  // `errlist` (a malformed entry is skipped, never fails the whole fetch),
  // since it's diagnostic, not load-bearing.
  it("parses the real `connections` array (Connection objects), never undefined even when absent", async () => {
    const fetchImpl = fakeFetch(() =>
      Response.json({
        accounts: [
          { id: "acct-1", name: "Checking", balance: "100.00", transactions: [] },
        ],
        connections: [
          {
            conn_id: "conn-1",
            name: "Example Bank",
            org_id: "org-1",
            org_url: "https://bank.example.com",
            sfin_url: "https://bridge.simplefin.org/simplefin",
          },
        ],
      }),
    );
    const result = await fetchSimplefinAccounts(fetchImpl, ACCESS_URL);
    expect(result.connections).toEqual([
      {
        connId: "conn-1",
        name: "Example Bank",
        orgId: "org-1",
        orgUrl: "https://bank.example.com",
        sfinUrl: "https://bridge.simplefin.org/simplefin",
      },
    ]);
  });

  it("returns an empty connections list, never undefined, when the response has none", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ accounts: [] }));
    const result = await fetchSimplefinAccounts(fetchImpl, ACCESS_URL);
    expect(result.connections).toEqual([]);
  });

  it("ignores a malformed connections entry instead of failing the whole fetch", async () => {
    const fetchImpl = fakeFetch(() =>
      Response.json({
        accounts: [],
        connections: [
          { conn_id: "conn-1" }, // missing name -- dropped
          "not even an object",
          { conn_id: "conn-2", name: "Example Bank" },
        ],
      }),
    );
    const result = await fetchSimplefinAccounts(fetchImpl, ACCESS_URL);
    expect(result.connections).toEqual([{ connId: "conn-2", name: "Example Bank" }]);
  });
});

// The real incident, step 3: once `errlist` itself reached the UI (PR
// #163), the owner's own next request was "a way to query say one month
// at a time and track what months we've imported" -- a chunked backfill.
// Deciding how wide to make the *next* chunk after a bridge reports a cap
// benefits from reading the cap it actually reported, when the wording
// allows it; `guessDateRangeCapDays` is that best-effort reading.
describe("guessDateRangeCapDays", () => {
  it("reads the exact real-world wording a live bank bridge reported", () => {
    expect(
      guessDateRangeCapDays(
        "Requested date range exceeds limit of 90 days and was capped.",
      ),
    ).toBe(90);
  });

  it("reads a differently-worded cap from a different bridge", () => {
    expect(guessDateRangeCapDays("Date range too wide; limited to 45 days.")).toBe(45);
    expect(guessDateRangeCapDays("1 day maximum per request")).toBe(1);
  });

  it("returns null for a message with no day count, rather than guessing", () => {
    expect(
      guessDateRangeCapDays("Incomplete transaction listing. Try again later."),
    ).toBe(null);
    expect(guessDateRangeCapDays("")).toBe(null);
  });

  it("returns null for a non-positive or non-integer-looking number", () => {
    expect(guessDateRangeCapDays("capped at 0 days")).toBe(null);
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
