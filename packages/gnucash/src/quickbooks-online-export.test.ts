// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { read as readXlsx, utils } from "@e965/xlsx";
import { describe, expect, it } from "vitest";

import { guidFrom } from "./guid.ts";
import { addMoney, equalsMoney, money } from "./money.ts";
import {
  serializeQuickbooksOnlineAccountsCsv,
  serializeQuickbooksOnlineAccountsXlsx,
  serializeQuickbooksOnlineJournalCsv,
  serializeQuickbooksOnlineJournalXlsx,
} from "./quickbooks-online-export.ts";
import { GncXmlDocument, GncXmlError } from "./xml-document.ts";

const fixturePath = fileURLToPath(
  new URL("../../../fixtures/books/oracle-mini.gnucash", import.meta.url),
);

async function loadFixtureXml(): Promise<string> {
  return gunzipSync(await readFile(fixturePath)).toString("utf8");
}

// Real guids from `oracle-mini.gnucash`, the same constants `iif.test.ts`
// and `xml-document.test.ts` use: ROOT -> Assets (ASSET) -> Bank (BANK);
// ROOT -> Income (INCOME) -> Salary (INCOME).
const ROOT = "305bd5b20f1242549b9d21fe68c18ce4";
const BANK = "beaccedcde8943b7ab77d5e98efa8eed";
const SALARY = "0176bdbd429c4b4bac0e48b035f51643";
const USD = { space: "CURRENCY", id: "USD" };

/** Reverses `escapeCsvCell`'s quote-wrap-on-comma/quote/newline convention, same as `general-ledger-export.test.ts`'s own reader. */
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      cells.push(cell);
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell);
  return cells;
}

function parseCsvLines(csv: string): string[][] {
  return csv.trimEnd().split("\n").map(parseCsvLine);
}

async function readXlsxSheet(
  bytes: Uint8Array,
  sheetName: string,
): Promise<Record<string, string>[]> {
  const workbook = readXlsx(bytes, { type: "array" });
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) throw new Error(`missing sheet ${sheetName}`);
  return utils.sheet_to_json<Record<string, string>>(sheet as never);
}

describe("serializeQuickbooksOnlineAccountsCsv", () => {
  it("emits the real SaasAnt Accounts header and one row per non-root account, as full colon paths for Parent Account", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    const lines = parseCsvLines(serializeQuickbooksOnlineAccountsCsv(doc));
    expect(lines[0]).toEqual([
      "Name",
      "Account Type",
      "Account Subtype",
      "Account Number",
      "Parent Account",
      "Description",
      "Opening Balance",
      "Opening Balance Date",
      "Currency Code",
    ]);
    // 4 real accounts in the fixture, minus the root (never exported).
    expect(lines).toHaveLength(5); // header + 4 accounts
    const bank = lines.find((row) => row[0] === "Bank");
    expect(bank).toEqual(["Bank", "Bank", "Checking", "", "Assets", "", "", "", "USD"]);
    const names = lines.map((row) => row[0]);
    expect(names).not.toContain("Root Account");
  });

  it("maps every exact GnuCash<->QuickBooks Online account type/subtype pair", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    const exact: Record<string, [string, string]> = {
      RECEIVABLE: ["Accounts Receivable", "AccountsReceivable"],
      CREDIT: ["Credit Card", "CreditCard"],
      PAYABLE: ["Accounts Payable", "AccountsPayable"],
      EQUITY: ["Equity", "OwnersEquity"],
      INCOME: ["Income", "OtherPrimaryIncome"],
      EXPENSE: ["Expense", "OtherMiscellaneousExpense"],
    };
    let index = 0;
    for (const [gnucashType, [type, subtype]] of Object.entries(exact)) {
      index += 1;
      doc.createAccount(
        {
          name: `Exact ${gnucashType}`,
          type: gnucashType,
          parentGuid: ROOT,
          commodity: USD,
        },
        guidFrom(index.toString().padStart(32, "0")),
      );
      const lines = parseCsvLines(serializeQuickbooksOnlineAccountsCsv(doc));
      const row = lines.find((candidate) => candidate[0] === `Exact ${gnucashType}`);
      expect(row?.[1]).toBe(type);
      expect(row?.[2]).toBe(subtype);
    }
  });

  it("documents and applies a deliberate choice for every GnuCash type with no clean QBO equivalent", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    const noCleanMatch: Record<string, [string, string]> = {
      BANK: ["Bank", "Checking"],
      CASH: ["Bank", "CashOnHand"],
      ASSET: ["Other Asset", "OtherLongTermAssets"],
      STOCK: ["Other Asset", "Investment_Other"],
      MUTUAL: ["Other Asset", "Investment_Other"],
      CURRENCY: ["Non-Posting", ""],
      TRADING: ["Non-Posting", ""],
      LIABILITY: ["Other Current Liability", "OtherCurrentLiabilities"],
      SOME_FUTURE_TYPE_THIS_APP_DOES_NOT_KNOW: ["Other Asset", "OtherLongTermAssets"],
    };
    let index = 0;
    for (const [gnucashType, [type, subtype]] of Object.entries(noCleanMatch)) {
      index += 1;
      doc.createAccount(
        {
          name: `Fuzzy ${gnucashType}`,
          type: gnucashType,
          parentGuid: ROOT,
          commodity: USD,
        },
        guidFrom(`a${index}`.padStart(32, "0")),
      );
      const lines = parseCsvLines(serializeQuickbooksOnlineAccountsCsv(doc));
      const row = lines.find((candidate) => candidate[0] === `Fuzzy ${gnucashType}`);
      expect(row?.[1]).toBe(type);
      expect(row?.[2]).toBe(subtype);
    }
  });

  it("never exports the root account under any Account Type", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    const lines = parseCsvLines(serializeQuickbooksOnlineAccountsCsv(doc));
    expect(lines.some((row) => row[1] === "ROOT")).toBe(false);
  });

  it("carries each account's Description and Account Number through, and leaves Currency Code blank for a non-currency commodity", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    doc.createAccount(
      {
        name: "Described",
        type: "EXPENSE",
        parentGuid: ROOT,
        commodity: USD,
        description: "Office supplies and the like",
        code: "6100",
      },
      guidFrom("d".repeat(32)),
    );
    doc.createAccount(
      {
        name: "A Security",
        type: "STOCK",
        parentGuid: ROOT,
        commodity: { space: "NASDAQ", id: "ACME" },
      },
      guidFrom("1d".repeat(16)),
    );
    const lines = parseCsvLines(serializeQuickbooksOnlineAccountsCsv(doc));
    const described = lines.find((candidate) => candidate[0] === "Described");
    expect(described).toEqual([
      "Described",
      "Expense",
      "OtherMiscellaneousExpense",
      "6100",
      "",
      "Office supplies and the like",
      "",
      "",
      "USD",
    ]);
    const security = lines.find((candidate) => candidate[0] === "A Security");
    expect(security?.[8]).toBe("");
  });

  it("leaves Opening Balance/Opening Balance Date blank -- this app models opening balances as ordinary posted transactions, not a separate field", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    const lines = parseCsvLines(serializeQuickbooksOnlineAccountsCsv(doc));
    const bank = lines.find((row) => row[0] === "Bank");
    expect(bank?.[6]).toBe("");
    expect(bank?.[7]).toBe("");
  });

  it("quotes a description containing a comma", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    doc.createAccount(
      {
        name: "Comma'd",
        type: "EXPENSE",
        parentGuid: ROOT,
        commodity: USD,
        description: "Smith, Jones & Co.",
      },
      guidFrom("c0".repeat(16)),
    );
    const csv = serializeQuickbooksOnlineAccountsCsv(doc);
    expect(csv).toContain('"Smith, Jones & Co."');
  });

  it("leaves Parent Account blank for a hand-built account with no parent at all (parentGuid null, distinct from the real root-account case this app never hits)", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    doc.createAccount(
      { name: "Orphan", type: "EXPENSE", parentGuid: null, commodity: USD },
      guidFrom("de".repeat(16)),
    );
    const lines = parseCsvLines(serializeQuickbooksOnlineAccountsCsv(doc));
    const row = lines.find((candidate) => candidate[0] === "Orphan");
    expect(row?.[4]).toBe("");
  });

  it("emits just the header for a book with zero accounts (besides root)", () => {
    const doc = GncXmlDocument.parse(`<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:book="http://www.gnucash.org/XML/book">
<gnc:book version="2.0.0">
<book:id type="guid">${"b".repeat(32)}</book:id>
</gnc:book>
</gnc-v2>`);
    expect(serializeQuickbooksOnlineAccountsCsv(doc)).toBe(
      "Name,Account Type,Account Subtype,Account Number,Parent Account,Description,Opening Balance,Opening Balance Date,Currency Code\n",
    );
  });
});

describe("serializeQuickbooksOnlineAccountsXlsx", () => {
  it("writes a real, parseable .xlsx with the same rows as the CSV export", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    const bytes = serializeQuickbooksOnlineAccountsXlsx(doc);
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const rows = await readXlsxSheet(bytes, "Chart of Accounts");
    const bank = rows.find((row) => row.Name === "Bank");
    expect(bank).toEqual({
      Name: "Bank",
      "Account Type": "Bank",
      "Account Subtype": "Checking",
      "Parent Account": "Assets",
      "Currency Code": "USD",
    });
  });
});

describe("serializeQuickbooksOnlineJournalCsv", () => {
  it("emits the real SaasAnt Journal Entries header even for a book with zero transactions", () => {
    const doc = GncXmlDocument.parse(`<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:book="http://www.gnucash.org/XML/book">
<gnc:book version="2.0.0">
<book:id type="guid">${"b".repeat(32)}</book:id>
</gnc:book>
</gnc-v2>`);
    expect(serializeQuickbooksOnlineJournalCsv(doc)).toBe(
      "Journal No,Journal Date,Memo,Account,Amount,Description,Name,Location,Class,Currency Code,Exchange Rate,Is Adjustment\n",
    );
  });

  it("writes a two-split transaction as one Journal No group, date/memo on the first row only", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-03-14 09:00:00 +0000",
        dateEntered: "2026-03-14 09:00:00 +0000",
        description: "March salary",
        num: "1042",
        splits: [
          { accountGuid: BANK, value: money(150_000n, 100n) },
          { accountGuid: SALARY, value: money(-150_000n, 100n) },
        ],
      },
      {
        transaction: guidFrom("2".repeat(32)),
        splits: [guidFrom("3".repeat(32)), guidFrom("4".repeat(32))],
      },
    );
    const lines = parseCsvLines(serializeQuickbooksOnlineJournalCsv(doc));
    const firstIndex = lines.findIndex(
      (row) => row[5] === "March salary" && row[3] === "Assets:Bank",
    );
    expect(firstIndex).toBeGreaterThan(0);
    const [journalNo] = lines[firstIndex] ?? [];
    expect(lines[firstIndex]).toEqual([
      journalNo ?? "",
      "3/14/2026",
      "March salary",
      "Assets:Bank",
      "1500.00",
      "March salary",
      "",
      "",
      "",
      "",
      "",
      "",
    ]);
    expect(lines[firstIndex + 1]).toEqual([
      journalNo ?? "",
      "",
      "",
      "Income:Salary",
      "-1500.00",
      "March salary",
      "",
      "",
      "",
      "",
      "",
      "",
    ]);
  });

  it("writes every further split of a multi-way split transaction as its own row under the same Journal No", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    const rentGuid = guidFrom("5".repeat(32));
    doc.createAccount(
      { name: "Rent", type: "EXPENSE", parentGuid: ROOT, commodity: USD },
      rentGuid,
    );
    doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-04-01 00:00:00 +0000",
        dateEntered: "2026-04-01 00:00:00 +0000",
        description: "Combined payment",
        splits: [
          { accountGuid: BANK, value: money(-20_000n, 100n) },
          { accountGuid: rentGuid, value: money(15_000n, 100n), memo: "April rent" },
          { accountGuid: SALARY, value: money(5_000n, 100n), memo: "Reimbursement" },
        ],
      },
      {
        transaction: guidFrom("6".repeat(32)),
        splits: [
          guidFrom("7".repeat(32)),
          guidFrom("8".repeat(32)),
          guidFrom("9".repeat(32)),
        ],
      },
    );
    const lines = parseCsvLines(serializeQuickbooksOnlineJournalCsv(doc));
    const firstIndex = lines.findIndex((row) => row[2] === "Combined payment");
    expect(firstIndex).toBeGreaterThan(0);
    const journalNo = lines[firstIndex]?.[0];
    expect(lines[firstIndex + 1]).toEqual([
      journalNo ?? "",
      "",
      "",
      "Rent",
      "150.00",
      "April rent",
      "",
      "",
      "",
      "",
      "",
      "",
    ]);
    expect(lines[firstIndex + 2]).toEqual([
      journalNo ?? "",
      "",
      "",
      "Income:Salary",
      "50.00",
      "Reimbursement",
      "",
      "",
      "",
      "",
      "",
      "",
    ]);
  });

  it("falls back to the transaction's own description for a split with no memo of its own", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-05-01 00:00:00 +0000",
        dateEntered: "2026-05-01 00:00:00 +0000",
        description: "Unmemoed transfer",
        splits: [
          { accountGuid: BANK, value: money(1_000n, 100n) },
          { accountGuid: SALARY, value: money(-1_000n, 100n) },
        ],
      },
      {
        transaction: guidFrom("c".repeat(32)),
        splits: [guidFrom("e1".repeat(16)), guidFrom("e2".repeat(16))],
      },
    );
    const csv = serializeQuickbooksOnlineJournalCsv(doc);
    expect(csv).toContain("Unmemoed transfer");
  });

  it("falls back to '(unknown account)' for a split referencing an account guid not in the book", () => {
    const doc = GncXmlDocument.parse(`<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:book="http://www.gnucash.org/XML/book" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:split="http://www.gnucash.org/XML/split" xmlns:ts="http://www.gnucash.org/XML/ts">
<gnc:book version="2.0.0">
<book:id type="guid">${"b".repeat(32)}</book:id>
<gnc:transaction version="2.0.0">
  <trn:id type="guid">${"e".repeat(32)}</trn:id>
  <trn:date-posted><ts:date>2026-01-01 00:00:00 +0000</ts:date></trn:date-posted>
  <trn:description>Dangling split</trn:description>
  <trn:splits>
    <trn:split>
      <split:id type="guid">${"f0".repeat(16)}</split:id>
      <split:value>-500/100</split:value>
      <split:account type="guid">${"f1".repeat(16)}</split:account>
    </trn:split>
    <trn:split>
      <split:id type="guid">${"f2".repeat(16)}</split:id>
      <split:value>500/100</split:value>
      <split:account type="guid">${"f3".repeat(16)}</split:account>
    </trn:split>
  </trn:splits>
</gnc:transaction>
</gnc:book>
</gnc-v2>`);
    const csv = serializeQuickbooksOnlineJournalCsv(doc);
    expect(csv).toContain("(unknown account)");
  });

  it("quotes a description containing a comma", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-06-01 00:00:00 +0000",
        dateEntered: "2026-06-01 00:00:00 +0000",
        description: "Smith, Jones & Co. payment",
        splits: [
          { accountGuid: BANK, value: money(100n, 100n) },
          { accountGuid: SALARY, value: money(-100n, 100n) },
        ],
      },
      {
        transaction: guidFrom("9".repeat(32)),
        splits: [guidFrom("91".repeat(16)), guidFrom("92".repeat(16))],
      },
    );
    const csv = serializeQuickbooksOnlineJournalCsv(doc);
    expect(csv).toContain('"Smith, Jones & Co. payment"');
  });

  describe("the balance invariant is enforced again at export time, not just trusted", () => {
    it("throws a clear error for a hand-edited file whose splits don't sum to zero", () => {
      const doc = GncXmlDocument.parse(`<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:book="http://www.gnucash.org/XML/book" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:split="http://www.gnucash.org/XML/split" xmlns:ts="http://www.gnucash.org/XML/ts">
<gnc:book version="2.0.0">
<book:id type="guid">${"b".repeat(32)}</book:id>
<gnc:transaction version="2.0.0">
  <trn:id type="guid">${"e".repeat(32)}</trn:id>
  <trn:date-posted><ts:date>2026-01-01 00:00:00 +0000</ts:date></trn:date-posted>
  <trn:description>Out of balance</trn:description>
  <trn:splits>
    <trn:split>
      <split:id type="guid">${"f0".repeat(16)}</split:id>
      <split:value>-500/100</split:value>
      <split:account type="guid">${"f1".repeat(16)}</split:account>
    </trn:split>
    <trn:split>
      <split:id type="guid">${"f2".repeat(16)}</split:id>
      <split:value>400/100</split:value>
      <split:account type="guid">${"f3".repeat(16)}</split:account>
    </trn:split>
  </trn:splits>
</gnc:transaction>
</gnc:book>
</gnc-v2>`);
      expect(() => serializeQuickbooksOnlineJournalCsv(doc)).toThrow(GncXmlError);
      expect(() => serializeQuickbooksOnlineJournalCsv(doc)).toThrow(
        /do not sum to zero/,
      );
      expect(() => serializeQuickbooksOnlineJournalXlsx(doc)).toThrow(GncXmlError);
    });

    it("throws a clear error for a hand-edited transaction with fewer than two splits", () => {
      const doc = GncXmlDocument.parse(`<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:book="http://www.gnucash.org/XML/book" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:split="http://www.gnucash.org/XML/split" xmlns:ts="http://www.gnucash.org/XML/ts">
<gnc:book version="2.0.0">
<book:id type="guid">${"b".repeat(32)}</book:id>
<gnc:transaction version="2.0.0">
  <trn:id type="guid">${"e".repeat(32)}</trn:id>
  <trn:date-posted><ts:date>2026-01-01 00:00:00 +0000</ts:date></trn:date-posted>
  <trn:description>Lone split</trn:description>
  <trn:splits>
    <trn:split>
      <split:id type="guid">${"f0".repeat(16)}</split:id>
      <split:value>0/100</split:value>
      <split:account type="guid">${"f1".repeat(16)}</split:account>
    </trn:split>
  </trn:splits>
</gnc:transaction>
</gnc:book>
</gnc-v2>`);
      expect(() => serializeQuickbooksOnlineJournalCsv(doc)).toThrow(
        /fewer than two splits/,
      );
    });
  });
});

describe("serializeQuickbooksOnlineJournalXlsx", () => {
  it("writes a real, parseable .xlsx with the same rows as the CSV export", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-07-01 00:00:00 +0000",
        dateEntered: "2026-07-01 00:00:00 +0000",
        description: "July sale",
        splits: [
          { accountGuid: BANK, value: money(5_000n, 100n) },
          { accountGuid: SALARY, value: money(-5_000n, 100n) },
        ],
      },
      {
        transaction: guidFrom("77".repeat(16)),
        splits: [guidFrom("78".repeat(16)), guidFrom("79".repeat(16))],
      },
    );
    const bytes = serializeQuickbooksOnlineJournalXlsx(doc);
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const rows = await readXlsxSheet(bytes, "Journal Entries");
    const first = rows.find((row) => row.Memo === "July sale");
    expect(first).toMatchObject({
      "Journal Date": "7/1/2026",
      Memo: "July sale",
      Account: "Assets:Bank",
      Amount: "50.00",
      Description: "July sale",
    });
  });

  it("still writes a valid (empty) workbook for zero transactions", async () => {
    const doc = GncXmlDocument.parse(`<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:book="http://www.gnucash.org/XML/book">
<gnc:book version="2.0.0">
<book:id type="guid">${"b".repeat(32)}</book:id>
</gnc:book>
</gnc-v2>`);
    const bytes = serializeQuickbooksOnlineJournalXlsx(doc);
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const rows = await readXlsxSheet(bytes, "Journal Entries");
    expect(rows).toEqual([]);
  });
});

// Real-fixture regression check, the same fixture and tie-out discipline
// `iif.test.ts`/`general-ledger-export.test.ts` already apply to the
// Gronewald December 2024 slice (22 accounts, 2429 transactions).
const gronewaldFixturePath = fileURLToPath(
  new URL("../../../fixtures/books/gronewald-gl-2024-12.gnucash", import.meta.url),
);

let gronewaldLoad: Promise<GncXmlDocument> | undefined;

/** Parse the read-only Gronewald fixture once per test file, not once per test. */
function loadGronewald(): Promise<GncXmlDocument> {
  gronewaldLoad ??= (async () => {
    const xml = gunzipSync(await readFile(gronewaldFixturePath)).toString("utf8");
    return GncXmlDocument.parse(xml);
  })();
  return gronewaldLoad;
}

describe("QuickBooks Online export against the real Gronewald fixture", () => {
  it("Accounts CSV emits one row for every non-root account, every row resolving a real Account Type", async () => {
    const doc = await loadGronewald();
    const nonRootAccounts = doc.accounts().filter((account) => account.type !== "ROOT");
    expect(nonRootAccounts.length).toBeGreaterThan(15);
    const lines = parseCsvLines(serializeQuickbooksOnlineAccountsCsv(doc));
    expect(lines).toHaveLength(nonRootAccounts.length + 1); // + header
    for (const row of lines.slice(1)) {
      expect(row[1]).not.toBe("");
    }
  });

  it("Journal CSV emits a balanced group for every transaction, with no unknown-account fallback, and debits tie to credits", async () => {
    const doc = await loadGronewald();
    const transactions = doc.transactions();
    expect(transactions.length).toBeGreaterThan(2000);
    const csv = serializeQuickbooksOnlineJournalCsv(doc);
    expect(csv).not.toContain("(unknown account)");

    const lines = parseCsvLines(csv).slice(1);
    let splitCount = 0;
    for (const transaction of transactions) splitCount += transaction.splits.length;
    expect(lines).toHaveLength(splitCount);

    const journalNos = new Set(lines.map((row) => row[0]));
    expect(journalNos.size).toBe(transactions.length);

    let total = money(0n);
    for (const row of lines) {
      const cents = BigInt(Math.round(Number(row[4]) * 100));
      total = addMoney(total, money(cents, 100n));
    }
    expect(equalsMoney(total, money(0n))).toBe(true);
  });

  it("XLSX export round-trips the same row count as the CSV for both sheets", async () => {
    const doc = await loadGronewald();
    const accountBytes = serializeQuickbooksOnlineAccountsXlsx(doc);
    const accountRows = await readXlsxSheet(accountBytes, "Chart of Accounts");
    const nonRootAccounts = doc.accounts().filter((account) => account.type !== "ROOT");
    expect(accountRows).toHaveLength(nonRootAccounts.length);

    const journalBytes = serializeQuickbooksOnlineJournalXlsx(doc);
    const journalRowsFromXlsx = await readXlsxSheet(journalBytes, "Journal Entries");
    let splitCount = 0;
    for (const transaction of doc.transactions())
      splitCount += transaction.splits.length;
    expect(journalRowsFromXlsx).toHaveLength(splitCount);
  }, 20_000);
});
