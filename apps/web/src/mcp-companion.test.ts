// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from "node:fs/promises";
import {
  GncXmlDocument,
  money,
  newGuid,
  parseMoney,
  readBookXmlText,
  subtractMoney,
  writeGnuCashXml,
} from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { expectMatchesContract } from "../../../packages/testkit/src/companion-contract.ts";
import { freshness } from "./freshness.ts";
import { accountActivity, overview } from "./mcp-companion.ts";
import { toolBalanceSheet } from "./mcp-tools.ts";

const USD = { space: "CURRENCY", id: "USD" };
const EUR = { space: "CURRENCY", id: "EUR" };

function book() {
  const document = GncXmlDocument.parse(
    writeGnuCashXml({
      bookGuid: "d".repeat(32),
      currencyCode: "USD",
      fraction: 100,
      accounts: [],
      transactions: [],
    }),
  );
  const root = document.accounts().find((account) => account.type === "ROOT");
  if (!root) throw new Error("missing root");
  const make = (name: string, type: string, parent = root.guid, commodity = USD) =>
    document.createAccount({ name, type, parentGuid: parent, commodity }, newGuid())
      .guid;
  const post = (
    date: string,
    description: string,
    splits: ReadonlyArray<readonly [string, string, string?]>,
  ) => {
    const guid = newGuid();
    document.postTransaction(
      {
        currency: USD,
        datePosted: `${date} 10:59:00 +0000`,
        dateEntered: `${date} 10:59:00 +0000`,
        description,
        splits: splits.map(([accountGuid, value, quantity]) => ({
          accountGuid,
          value: parseMoney(value, 100n),
          ...(quantity !== undefined ? { quantity: parseMoney(quantity, 100n) } : {}),
        })),
      },
      { transaction: guid, splits: splits.map(() => newGuid()) },
    );
    return guid;
  };
  return { document, make, post };
}

function rows(document: GncXmlDocument) {
  return document
    .accounts()
    .filter((account) => account.type !== "ROOT")
    .map((account) => ({
      guid: account.guid,
      name: account.name,
      account_type: account.type,
      parent_guid: account.parentGuid,
      placeholder: account.placeholder,
      hidden: account.hidden,
      commodity: account.commodity,
    }));
}

function fresh(document: GncXmlDocument) {
  const none = new Map<string, string>();
  const { byAccount, book } = freshness([], document.lastReconciled(), none, none);
  return { byAccount, book: { ...book, changed_at: null, closed_through: null } };
}

/** What income and expense accounts moved since January 1, 2026. */
function thisYear(document: GncXmlDocument) {
  return new Map(
    rows(document).map(({ guid }) => [
      guid,
      subtractMoney(
        document.accountBalanceAsOf(guid, "2026-06-30"),
        document.accountBalanceAsOf(guid, "2025-12-31"),
      ),
    ]),
  );
}

function read(document: GncXmlDocument, linked: readonly string[] = []) {
  const result = overview(document, rows(document), {
    book: { id: "book-1", name: "Test", currency: "USD" },
    today: "2026-06-30",
    generatedAt: "2026-06-30T12:00:00.000Z",
    linkedAccounts: new Set(linked),
    bank: { links: linked.length, pending: 0, last_synced_at: null },
    freshness: fresh(document),
    income: { from: "2026-01-01", byAccount: thisYear(document) },
  });
  expectMatchesContract("get_overview", result);
  return result;
}

describe("overview", () => {
  it("agrees with the balance sheet and lists parents first", () => {
    const { document, make, post } = book();
    const assets = make("Assets", "ASSET");
    const checking = make("Checking", "BANK", assets);
    const savings = make("Savings", "BANK", assets);
    const card = make("Card", "CREDIT", make("Liabilities", "LIABILITY"));
    const sales = make("Sales", "INCOME");
    const rent = make("Rent", "EXPENSE");
    post("2026-01-02", "Sale", [
      [checking, "1000.00"],
      [sales, "-1000.00"],
    ]);
    post("2026-01-03", "Save", [
      [savings, "250.00"],
      [checking, "-250.00"],
    ]);
    post("2026-01-04", "Rent", [
      [rent, "99.99"],
      [card, "-99.99"],
    ]);

    const result = read(document, [checking]);
    const accounts = rows(document);
    const sheet = toolBalanceSheet(
      accounts,
      new Map(accounts.map((row) => [row.guid, document.accountBalanceAsOf(row.guid)])),
    );
    expect(result.totals).toEqual({
      assets: sheet.assets,
      liabilities: sheet.liabilities,
      net_worth: "900.01",
      complete: true,
    });
    const seen = new Set<string>();
    for (const account of result.accounts) {
      if (account.parent_id !== null) expect(seen.has(account.parent_id)).toBe(true);
      seen.add(account.id);
    }
    const find = (id: string) => result.accounts.find((account) => account.id === id);
    expect(find(assets)).toMatchObject({
      balance: "0.00",
      total: "1000.00",
      parent_id: null,
    });
    expect(find(checking)).toMatchObject({
      path: "Assets:Checking",
      balance: "750.00",
      bank_linked: true,
      credit_normal: false,
    });
    expect(find(card)).toMatchObject({ balance: "-99.99", credit_normal: true });
    expect(find(sales)).toMatchObject({ credit_normal: true });
    expect(find(rent)).toMatchObject({ credit_normal: false });
  });

  it("says so when a foreign balance has no price, and counts it once it has one", () => {
    const { document, make, post } = book();
    const checking = make("Checking", "BANK");
    const euros = make("Euros", "BANK", undefined, EUR);
    const sales = make("Sales", "INCOME");
    post("2026-01-02", "Sale", [
      [checking, "500.00"],
      [sales, "-500.00"],
    ]);
    post("2026-01-03", "Exchange", [
      [euros, "110.00", "100.00"],
      [checking, "-110.00"],
    ]);
    const unpriced = read(document);
    expect(unpriced.totals).toMatchObject({ assets: "390.00", complete: false });
    expect(unpriced.accounts.find((account) => account.id === euros)).toMatchObject({
      currency: "EUR",
      balance: "100.00",
      total: "100.00",
    });

    document.createPrice(
      {
        commodity: EUR,
        currency: USD,
        time: "2026-06-01 10:59:00 +0000",
        value: money(12n, 10n),
      },
      newGuid(),
    );
    expect(read(document).totals).toMatchObject({ assets: "510.00", complete: true });
  });

  it("sums up the main groups the way people read them", () => {
    const { document, make, post } = book();
    const bank = make("Checking", "BANK", make("Assets", "ASSET"));
    const card = make("Card", "CREDIT", make("Liabilities", "LIABILITY"));
    const owner = make("Owner", "EQUITY", make("Equity", "EQUITY"));
    const sales = make("Sales", "INCOME", make("Income", "INCOME"));
    const rent = make("Rent", "EXPENSE", make("Expenses", "EXPENSE"));
    const imbalance = make("Imbalance-USD", "BANK");
    const pair = (into: string, from: string, amount: string) =>
      post("2026-01-02", "Entry", [
        [into, amount],
        [from, `-${amount}`],
      ]);
    pair(bank, owner, "500.00");
    pair(bank, sales, "1000.00");
    pair(rent, card, "300.00");
    pair(bank, imbalance, "12.50");
    // Last year's sale is in the bank, but it is not this year's income.
    post("2025-12-31", "Old", [
      [bank, "80.00"],
      [sales, "-80.00"],
    ]);
    const { summary, totals } = read(document);
    expect(summary).toEqual({
      assets: "1592.50",
      liabilities: "300.00",
      equity: "500.00",
      income: "1000.00",
      expenses: "300.00",
      net_profit: "700.00",
      income_from: "2026-01-01",
      imbalance: "-12.50",
    });
    // Net worth still counts it, as the website does.
    expect(totals).toMatchObject({ assets: "1580.00", net_worth: "1280.00" });
  });

  it("finds an imbalance kept under equity too, but not in a name that only begins like one", () => {
    const { document, make, post } = book();
    const bank = make("Checking", "BANK");
    const loose = make("Imbalance", "EQUITY");
    const named = make("Imbalance fees", "EXPENSE", make("Expenses", "EXPENSE"));
    post("2026-01-02", "Unknown", [
      [bank, "40.00"],
      [loose, "-40.00"],
    ]);
    post("2026-01-03", "Fee", [
      [named, "5.00"],
      [bank, "-5.00"],
    ]);
    expect(read(document).summary).toMatchObject({
      assets: "35.00",
      equity: "0.00",
      expenses: "5.00",
      imbalance: "-40.00",
    });
  });

  // Opening this very large book takes seconds; the overview itself, milliseconds.
  it("answers for a large real-shaped ledger", async () => {
    const document = GncXmlDocument.parse(
      await readBookXmlText(
        new Uint8Array(
          await readFile(
            new URL(
              "../../../fixtures/books/gronewald-gl-full.gnucash",
              import.meta.url,
            ),
          ),
        ),
      ),
    );
    const result = overview(document, rows(document), {
      book: { id: "book-1", name: "Gronewald", currency: "EUR" },
      today: "2026-06-30",
      generatedAt: "2026-06-30T12:00:00.000Z",
      linkedAccounts: new Set(),
      bank: { links: 0, pending: 0, last_synced_at: null },
      freshness: fresh(document),
      income: { from: "2026-01-01", byAccount: thisYear(document) },
    });
    expectMatchesContract("get_overview", result);
    expect(result.accounts.length).toBeGreaterThan(20);
    expect(result.totals.complete).toBe(true);
  }, 60_000);
});

describe("account activity", () => {
  function walk(
    document: GncXmlDocument,
    account: string,
    limit: number,
    between?: () => void,
  ) {
    const entries: ReturnType<typeof accountActivity>["entries"] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = accountActivity(document, "USD", {
        account_id: account,
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      expectMatchesContract("get_account_activity", page);
      entries.push(...page.entries);
      between?.();
      if (page.next_cursor === null) return entries;
      cursor = page.next_cursor;
    }
  }

  function busyBook() {
    const fixture = book();
    const checking = fixture.make("Checking", "BANK");
    const sales = fixture.make("Sales", "INCOME");
    const fees = fixture.make("Fees", "EXPENSE");
    // Many on one day, so pages must break inside a day.
    for (let index = 0; index < 23; index += 1) {
      fixture.post(index < 15 ? "2026-02-02" : "2026-02-01", `Sale ${index}`, [
        [checking, `${index + 1}.00`],
        [sales, `-${index + 1}.00`],
      ]);
    }
    // Two splits in the account itself, and more than two in all.
    fixture.post("2026-02-03", "Split deposit", [
      [checking, "10.00"],
      [checking, "5.00"],
      [fees, "1.00"],
      [sales, "-16.00"],
    ]);
    return { ...fixture, checking, sales, fees };
  }

  it.each([1, 2, 3, 7, 24, 25, 100])(
    "gives every split once, with a true running balance, %i at a time",
    (limit) => {
      const { document, checking } = busyBook();
      const entries = walk(document, checking, limit);
      expect(entries).toHaveLength(25);
      expect(new Set(entries.map((entry) => entry.split_id)).size).toBe(25);
      const cents = (text: string) => BigInt(text.replace(".", ""));
      expect(entries[0]?.running_balance).toBe("291.00");
      // Reading back down, each balance less its amount is the next balance.
      entries.forEach((entry, index) => {
        expect(cents(entry.running_balance) - cents(entry.amount)).toBe(
          cents(entries[index + 1]?.running_balance ?? "0.00"),
        );
      });
      expect(entries.map((entry) => entry.date)).toEqual(
        entries.map((entry) => entry.date).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)),
      );
    },
  );

  it("keeps one order for a day and repeats nothing when a transaction arrives between pages", () => {
    const { document, checking, sales, post } = busyBook();
    const first = walk(document, checking, 100).map((entry) => entry.split_id);
    expect(walk(document, checking, 4).map((entry) => entry.split_id)).toEqual(first);
    let added = 0;
    const seen = walk(document, checking, 4, () => {
      if (added >= 3) return;
      added += 1;
      post("2026-02-04", `Late ${added}`, [
        [checking, "1.00"],
        [sales, "-1.00"],
      ]);
    }).map((entry) => entry.split_id);
    expect(seen).toEqual(first);
  });

  it("names the other account only when there is exactly one", () => {
    const { document, checking, sales } = busyBook();
    const [split, , sale] = walk(document, checking, 100);
    expect(split?.counter_account).toBeNull();
    expect(sale?.counter_account).toEqual({ id: sales, name: "Sales" });
  });

  it("shows a foreign account in its own currency", () => {
    const { document, make, post } = book();
    const checking = make("Checking", "BANK");
    const euros = make("Euros", "BANK", undefined, EUR);
    post("2026-01-03", "Exchange", [
      [euros, "110.00", "100.00"],
      [checking, "-110.00"],
    ]);
    post("2026-01-04", "Exchange", [
      [euros, "55.00", "50.00"],
      [checking, "-55.00"],
    ]);
    const page = accountActivity(document, "USD", { account_id: euros });
    expect(page).toMatchObject({ currency: "EUR", balance: "150.00" });
    expect(page.entries.map((entry) => entry.running_balance)).toEqual([
      "150.00",
      "100.00",
    ]);
  });

  it("refuses an unknown account and a made-up cursor", () => {
    const { document, checking } = busyBook();
    expect(() =>
      accountActivity(document, "USD", { account_id: "f".repeat(32) }),
    ).toThrow(/no longer in your book/);
    expect(() =>
      accountActivity(document, "USD", { account_id: checking, cursor: "x" }),
    ).toThrow(/no longer available/);
  });
});
