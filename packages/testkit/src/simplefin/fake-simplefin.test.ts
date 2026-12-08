// SPDX-License-Identifier: AGPL-3.0-only
import { claimSetupToken, fetchSimplefinAccounts } from "@saldima/importers";
import { describe, expect, it } from "vitest";

import { FaultInjector } from "../faults.ts";
import { FakeSimplefin } from "./fake-simplefin.ts";

const ACCOUNT = {
  id: "acct-1",
  name: "Checking",
  balance: "100.00",
  transactions: [
    { id: "txn-1", posted: 1_700_000_000, amount: "-10.00", description: "Coffee" },
  ],
};

describe("FakeSimplefin", () => {
  it("claims a setup token once and then serves that connection's accounts", async () => {
    const fake = new FakeSimplefin();
    const { setupToken, accessUrl } = fake.addConnection([ACCOUNT]);

    await expect(claimSetupToken(fake.fetch, setupToken)).resolves.toBe(accessUrl);
    expect(fake.claims).toHaveLength(1);

    const result = await fetchSimplefinAccounts(fake.fetch, accessUrl, 0);
    expect(result.accounts).toEqual([ACCOUNT]);
    expect(result.errlist).toEqual([]);
    expect(fake.accountFetches).toContain(accessUrl);
    expect(fake.accountFetchUrls.at(-1)).toContain("start-date=0");
  });

  it("models the real bug this fake exists to catch: without a `start-date`, a real bridge returns no transaction history, even for an account with real history", async () => {
    const fake = new FakeSimplefin();
    const { accessUrl } = fake.addConnection([ACCOUNT]);
    const result = await fetchSimplefinAccounts(fake.fetch, accessUrl);
    expect(result.accounts).toEqual([{ ...ACCOUNT, transactions: [] }]);
  });

  it("filters transactions by `start-date`, always keeping pending (posted === 0) ones", async () => {
    const fake = new FakeSimplefin();
    const account = {
      id: "acct-1",
      name: "Checking",
      balance: "100.00",
      transactions: [
        { id: "txn-old", posted: 1_000, amount: "-1.00", description: "Old" },
        { id: "txn-new", posted: 2_000, amount: "-2.00", description: "New" },
        { id: "txn-pending", posted: 0, amount: "-3.00", description: "Pending" },
      ],
    };
    const { accessUrl } = fake.addConnection([account]);
    const result = await fetchSimplefinAccounts(fake.fetch, accessUrl, 1_500);
    expect(result.accounts[0]?.transactions.map((t) => t.id)).toEqual([
      "txn-new",
      "txn-pending",
    ]);
  });

  // Closes the "mocks may not drift from reality" gap this incident exposed
  // (CLAUDE.md): before this, the fake had no way to model a real bridge
  // either (a) capping the transactions it returns regardless of how wide a
  // `start-date` was requested -- a genuine external constraint some real
  // bridges are reported to have, with no pagination mechanism in the
  // protocol to work around it -- or (b) reporting that same situation
  // honestly through `errlist`'s `act.missingdata`. Both are now
  // independently scriptable so a regression test can cover either shape
  // of "the bridge returned less than asked for."
  it("setTransactionCap truncates to the most-recently-posted N regardless of start-date or registered history, exempting pending transactions", async () => {
    const fake = new FakeSimplefin();
    const account = {
      id: "acct-1",
      name: "Checking",
      balance: "100.00",
      transactions: [
        { id: "txn-oldest", posted: 1_000, amount: "-1.00", description: "Oldest" },
        { id: "txn-mid", posted: 2_000, amount: "-2.00", description: "Mid" },
        { id: "txn-newest", posted: 3_000, amount: "-3.00", description: "Newest" },
        { id: "txn-pending", posted: 0, amount: "-4.00", description: "Pending" },
      ],
    };
    const { accessUrl } = fake.addConnection([account]);
    fake.setTransactionCap(accessUrl, 2);
    const result = await fetchSimplefinAccounts(fake.fetch, accessUrl, 0);
    expect(result.accounts[0]?.transactions.map((t) => t.id)).toEqual([
      "txn-pending",
      "txn-mid",
      "txn-newest",
    ]);
  });

  it("setErrlist makes every subsequent response for that Access URL carry the given errlist entries, including account/connection scoping", async () => {
    const fake = new FakeSimplefin();
    const { accessUrl } = fake.addConnection([ACCOUNT]);
    fake.setErrlist(accessUrl, [
      {
        code: "act.missingdata",
        msg: "Incomplete transaction listing. Try again later.",
        accountId: "acct-1",
      },
    ]);
    const result = await fetchSimplefinAccounts(fake.fetch, accessUrl, 0);
    expect(result.errlist).toEqual([
      {
        code: "act.missingdata",
        msg: "Incomplete transaction listing. Try again later.",
        accountId: "acct-1",
      },
    ]);
  });

  it("rejects claiming the same setup token twice, matching SimpleFIN's one-time semantics", async () => {
    const fake = new FakeSimplefin();
    const { setupToken } = fake.addConnection([ACCOUNT]);
    await claimSetupToken(fake.fetch, setupToken);
    await expect(claimSetupToken(fake.fetch, setupToken)).rejects.toThrow();
  });

  it("rejects fetching accounts for an unknown Access URL", async () => {
    const fake = new FakeSimplefin();
    await expect(
      fetchSimplefinAccounts(fake.fetch, "https://u:p@nope.test/simplefin"),
    ).rejects.toThrow();
  });

  it("lets setAccounts change what an already-claimed connection returns next sync", async () => {
    const fake = new FakeSimplefin();
    const { accessUrl } = fake.addConnection([ACCOUNT]);
    const updated = { ...ACCOUNT, transactions: [] };
    fake.setAccounts(accessUrl, [updated]);
    const result = await fetchSimplefinAccounts(fake.fetch, accessUrl);
    expect(result.accounts).toEqual([updated]);
  });

  it("keeps two concurrent connections distinct, never confusing one's accounts or credentials for the other's", async () => {
    const fake = new FakeSimplefin();
    const first = fake.addConnection([
      { id: "acct-first", name: "First Bank", balance: "1.00", transactions: [] },
    ]);
    const second = fake.addConnection([
      { id: "acct-second", name: "Second Bank", balance: "2.00", transactions: [] },
    ]);
    expect(first.accessUrl).not.toBe(second.accessUrl);

    const firstResult = await fetchSimplefinAccounts(fake.fetch, first.accessUrl, 0);
    expect(firstResult.accounts.map((account) => account.name)).toEqual(["First Bank"]);
    const secondResult = await fetchSimplefinAccounts(fake.fetch, second.accessUrl, 0);
    expect(secondResult.accounts.map((account) => account.name)).toEqual([
      "Second Bank",
    ]);
  });

  it("can fail on demand like every other testkit fake", async () => {
    const faults = new FaultInjector();
    const fake = new FakeSimplefin(faults);
    const { setupToken } = fake.addConnection([ACCOUNT]);
    faults.failNext("simplefin.fetch", new Error("network down"));
    await expect(claimSetupToken(fake.fetch, setupToken)).rejects.toThrow(
      "network down",
    );
  });
});
