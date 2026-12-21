// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { guidFrom } from "./guid.ts";
import {
  decodeParsedIif,
  encodeParsedIif,
  IifParseError,
  parseIif,
  serializeIif,
} from "./iif.ts";
import { addMoney, equalsMoney, money } from "./money.ts";
import { GncXmlDocument, GncXmlError } from "./xml-document.ts";

const fixturePath = fileURLToPath(
  new URL("../../../fixtures/books/oracle-mini.gnucash", import.meta.url),
);

async function loadFixtureXml(): Promise<string> {
  return gunzipSync(await readFile(fixturePath)).toString("utf8");
}

// Real guids from `oracle-mini.gnucash`, confirmed against the fixture
// itself (same constants `xml-document.test.ts` uses): ROOT -> Assets
// (ASSET) -> Bank (BANK); ROOT -> Income (INCOME) -> Salary (INCOME).
const ROOT = "305bd5b20f1242549b9d21fe68c18ce4";
const BANK = "beaccedcde8943b7ab77d5e98efa8eed";
const SALARY = "0176bdbd429c4b4bac0e48b035f51643";
const USD = { space: "CURRENCY", id: "USD" };

/** Parses `serializeIif`'s own tab-delimited, CRLF-terminated output into rows of cells. */
function parseIifRows(iif: string): string[][] {
  expect(iif.endsWith("\r\n")).toBe(true);
  return iif
    .slice(0, -2)
    .split("\r\n")
    .map((line) => line.split("\t"));
}

describe("serializeIif", () => {
  it("emits the !ACCNT header and one ACCNT row per non-root account, as full colon paths", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    const rows = parseIifRows(serializeIif(doc));
    expect(rows[0]).toEqual(["!ACCNT", "NAME", "ACCNTTYPE", "DESC", "ACCNUM"]);

    const accountRows = rows.filter((row) => row[0] === "ACCNT");
    // 4 real accounts in the fixture, minus the root (never exported).
    expect(accountRows).toHaveLength(4);
    const names = accountRows.map((row) => row[1]);
    expect(names).toContain("Assets");
    expect(names).toContain("Assets:Bank");
    expect(names).toContain("Income");
    expect(names).toContain("Income:Salary");
    expect(names).not.toContain("Root Account");
  });

  it("maps every exact GnuCash<->QuickBooks account type", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    const exact: Record<string, string> = {
      BANK: "BANK",
      RECEIVABLE: "AR",
      CREDIT: "CCARD",
      PAYABLE: "AP",
      EQUITY: "EQUITY",
      INCOME: "INC",
      EXPENSE: "EXP",
    };
    let index = 0;
    for (const [gnucashType, expectedAccntType] of Object.entries(exact)) {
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
      const rows = parseIifRows(serializeIif(doc));
      const row = rows.find((candidate) => candidate[1] === `Exact ${gnucashType}`);
      expect(row?.[2]).toBe(expectedAccntType);
    }
  });

  it("documents and applies a deliberate choice for every GnuCash type with no clean QuickBooks equivalent", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    // CASH collapses into BANK (QuickBooks Desktop has no distinct petty-cash
    // type); ASSET/STOCK/MUTUAL collapse into OASSET ("Other Asset", the
    // generic catch-all); LIABILITY maps to OCLIAB ("Other Current
    // Liability", the common-case default); CURRENCY/TRADING (GnuCash's own
    // internal bookkeeping types) map to NONPOSTING; a wholly unrecognised
    // type falls back to the same OASSET catch-all rather than guessing.
    const noCleanMatch: Record<string, string> = {
      CASH: "BANK",
      ASSET: "OASSET",
      LIABILITY: "OCLIAB",
      STOCK: "OASSET",
      MUTUAL: "OASSET",
      CURRENCY: "NONPOSTING",
      TRADING: "NONPOSTING",
      SOME_FUTURE_TYPE_THIS_APP_DOES_NOT_KNOW: "OASSET",
    };
    let index = 0;
    for (const [gnucashType, expectedAccntType] of Object.entries(noCleanMatch)) {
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
      const rows = parseIifRows(serializeIif(doc));
      const row = rows.find((candidate) => candidate[1] === `Fuzzy ${gnucashType}`);
      expect(row?.[2]).toBe(expectedAccntType);
    }
  });

  it("never exports the root account under any ACCNTTYPE", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    const rows = parseIifRows(serializeIif(doc));
    const accountRows = rows.filter((row) => row[0] === "ACCNT");
    expect(accountRows.some((row) => row[2] === "ROOT")).toBe(false);
  });

  it("carries each account's DESC and ACCNUM through", async () => {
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
    const rows = parseIifRows(serializeIif(doc));
    const row = rows.find((candidate) => candidate[1] === "Described");
    expect(row).toEqual([
      "ACCNT",
      "Described",
      "EXP",
      "Office supplies and the like",
      "6100",
    ]);
  });

  it("emits the !TRNS/!SPL/!ENDTRNS header trio even for a book with zero transactions", async () => {
    const doc = GncXmlDocument.parse(`<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:book="http://www.gnucash.org/XML/book">
<gnc:book version="2.0.0">
<book:id type="guid">${"b".repeat(32)}</book:id>
</gnc:book>
</gnc-v2>`);
    const rows = parseIifRows(serializeIif(doc));
    expect(rows).toEqual([
      ["!ACCNT", "NAME", "ACCNTTYPE", "DESC", "ACCNUM"],
      [
        "!TRNS",
        "TRNSID",
        "TRNSTYPE",
        "DATE",
        "ACCNT",
        "AMOUNT",
        "DOCNUM",
        "MEMO",
        "CLEAR",
      ],
      [
        "!SPL",
        "SPLID",
        "TRNSTYPE",
        "DATE",
        "ACCNT",
        "AMOUNT",
        "DOCNUM",
        "MEMO",
        "CLEAR",
      ],
      ["!ENDTRNS"],
    ]);
  });

  it("writes a two-split transaction as one TRNS row, one SPL row, then ENDTRNS -- balanced, dated, and signed like GnuCash's own convention", async () => {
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
    const rows = parseIifRows(serializeIif(doc));
    const trnsIndex = rows.findIndex((row) => row[0] === "TRNS" && row[6] === "1042");
    expect(trnsIndex).toBeGreaterThanOrEqual(0);
    expect(rows[trnsIndex]).toEqual([
      "TRNS",
      "",
      "GENERAL JOURNAL",
      "3/14/2026",
      "Assets:Bank",
      "1500.00",
      "1042",
      "March salary",
      "N",
    ]);
    expect(rows[trnsIndex + 1]).toEqual([
      "SPL",
      "",
      "GENERAL JOURNAL",
      "3/14/2026",
      "Income:Salary",
      "-1500.00",
      "1042",
      "March salary",
      "N",
    ]);
    expect(rows[trnsIndex + 2]).toEqual(["ENDTRNS"]);
  });

  it("writes every further split as its own SPL row for a multi-way split transaction", async () => {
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
    const rows = parseIifRows(serializeIif(doc));
    const trnsIndex = rows.findIndex(
      (row) => row[0] === "TRNS" && row[7] === "Combined payment",
    );
    expect(rows[trnsIndex]?.[0]).toBe("TRNS");
    expect(rows[trnsIndex + 1]).toEqual([
      "SPL",
      "",
      "GENERAL JOURNAL",
      "4/1/2026",
      "Rent",
      "150.00",
      "",
      "April rent",
      "N",
    ]);
    expect(rows[trnsIndex + 2]).toEqual([
      "SPL",
      "",
      "GENERAL JOURNAL",
      "4/1/2026",
      "Income:Salary",
      "50.00",
      "",
      "Reimbursement",
      "N",
    ]);
    expect(rows[trnsIndex + 3]).toEqual(["ENDTRNS"]);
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
    const iif = serializeIif(doc);
    expect(iif).toContain("Unmemoed transfer");
  });

  it("maps a reconciled split's CLEAR to Y and leaves not-reconciled/cleared as N", async () => {
    const doc = GncXmlDocument.parse(await loadFixtureXml());
    const txId = guidFrom("1".repeat(32));
    const splitIds = [guidFrom("2".repeat(32)), guidFrom("3".repeat(32))];
    doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-06-01 00:00:00 +0000",
        dateEntered: "2026-06-01 00:00:00 +0000",
        description: "Reconciled test",
        splits: [
          { accountGuid: BANK, value: money(100n, 100n) },
          { accountGuid: SALARY, value: money(-100n, 100n) },
        ],
      },
      { transaction: txId, splits: splitIds },
    );
    const [bankSplitId] = splitIds;
    if (!bankSplitId) throw new Error("expected a split id");
    doc.setSplitReconcileState(txId, bankSplitId, "y", "2026-06-05 00:00:00 +0000");
    const rows = parseIifRows(serializeIif(doc));
    const trnsIndex = rows.findIndex(
      (row) => row[0] === "TRNS" && row[7] === "Reconciled test",
    );
    expect(rows[trnsIndex]?.[8]).toBe("Y");
    expect(rows[trnsIndex + 1]?.[8]).toBe("N");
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
    const iif = serializeIif(doc);
    expect(iif).toContain("(unknown account)");
  });

  describe("tab/newline escaping -- IIF has no CSV-style quoting", () => {
    it("replaces an embedded tab/newline in an account name, description and code with a space, never corrupting the column count", async () => {
      const doc = GncXmlDocument.parse(await loadFixtureXml());
      doc.createAccount(
        {
          name: "Weird\tName\nWith\r\nControl Chars",
          type: "EXPENSE",
          parentGuid: ROOT,
          commodity: USD,
          description: "Has a\ttab and a\nnewline",
          code: "7\t7",
        },
        guidFrom("1".repeat(32)),
      );
      const rows = parseIifRows(serializeIif(doc));
      const accountRows = rows.filter((row) => row[0] === "ACCNT");
      const row = accountRows.find((candidate) => candidate[1]?.startsWith("Weird"));
      expect(row).toBeDefined();
      // Exactly 5 cells (ACCNT, NAME, ACCNTTYPE, DESC, ACCNUM) -- an
      // unescaped tab would have split this into more.
      expect(row).toHaveLength(5);
      expect(row?.[1]).toBe("Weird Name With Control Chars");
      expect(row?.[3]).toBe("Has a tab and a newline");
      expect(row?.[4]).toBe("7 7");
    });

    it("replaces an embedded tab/newline in a transaction description and split memo the same way", async () => {
      const doc = GncXmlDocument.parse(await loadFixtureXml());
      doc.postTransaction(
        {
          currency: USD,
          datePosted: "2026-07-01 00:00:00 +0000",
          dateEntered: "2026-07-01 00:00:00 +0000",
          description: "Multi\tline\ndescription",
          splits: [
            { accountGuid: BANK, value: money(100n, 100n), memo: "memo\twith\ttabs" },
            { accountGuid: SALARY, value: money(-100n, 100n) },
          ],
        },
        {
          transaction: guidFrom("a".repeat(32)),
          splits: [guidFrom("b".repeat(32)), guidFrom("c".repeat(32))],
        },
      );
      const rows = parseIifRows(serializeIif(doc));
      const trnsIndex = rows.findIndex(
        (row) => row[0] === "TRNS" && row[3] === "7/1/2026",
      );
      expect(trnsIndex).toBeGreaterThanOrEqual(0);
      // TRNS is the BANK split, which carries its own (tab-laden) memo, so
      // that -- not the transaction description -- is what's escaped here.
      expect(rows[trnsIndex]).toHaveLength(9);
      expect(rows[trnsIndex]?.[7]).toBe("memo with tabs");
      // SPL is the SALARY split, which has no memo of its own, so it falls
      // back to the (also tab/newline-laden) transaction description.
      expect(rows[trnsIndex + 1]).toHaveLength(9);
      expect(rows[trnsIndex + 1]?.[7]).toBe("Multi line description");
    });
  });

  describe("the balance invariant is enforced again at export time, not just trusted", () => {
    it("throws a clear error for a hand-edited file whose splits don't sum to zero", () => {
      // `postTransaction` itself refuses to create this (see
      // `xml-document.test.ts`), so this has to be a raw, hand-written
      // fixture to simulate a foreign/hand-edited .gnucash file that
      // bypassed that check entirely.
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
      expect(() => serializeIif(doc)).toThrow(GncXmlError);
      expect(() => serializeIif(doc)).toThrow(/do not sum to zero/);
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
      expect(() => serializeIif(doc)).toThrow(/fewer than two splits/);
    });
  });
});

// Real-fixture regression check, the same fixture and tie-out discipline
// `general-ledger-export.test.ts` (PR #219) and `xml-document.test.ts`
// already apply to the Gronewald December 2024 slice (22 accounts, 2429
// transactions) -- large enough that a bug only visible at real-world
// scale (deep hierarchy, thousands of splits) can't hide behind a tidy
// hand-built fixture.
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

describe("serializeIif against the real Gronewald fixture", () => {
  it("emits one ACCNT row for every non-root account", async () => {
    const doc = await loadGronewald();
    const nonRootAccounts = doc.accounts().filter((account) => account.type !== "ROOT");
    expect(nonRootAccounts.length).toBeGreaterThan(15);
    const rows = parseIifRows(serializeIif(doc));
    const accountRows = rows.filter((row) => row[0] === "ACCNT");
    expect(accountRows).toHaveLength(nonRootAccounts.length);
  });

  it("emits a balanced TRNS/SPL*/ENDTRNS block for every transaction, with no unknown-account fallback", async () => {
    const doc = await loadGronewald();
    const transactions = doc.transactions();
    expect(transactions.length).toBeGreaterThan(2000);
    const iif = serializeIif(doc);
    expect(iif).not.toContain("(unknown account)");

    const rows = parseIifRows(iif);
    const trnsCount = rows.filter((row) => row[0] === "TRNS").length;
    const endTrnsCount = rows.filter((row) => row[0] === "ENDTRNS").length;
    expect(trnsCount).toBe(transactions.length);
    expect(endTrnsCount).toBe(transactions.length);

    // Every transaction's own TRNS + SPL* amounts sum to zero -- walk the
    // real blocks out of the parsed rows rather than trusting
    // `serializeIif` not to have thrown (it already would have, per the
    // balance-invariant tests above, but this additionally confirms the
    // *written* amounts -- not just that no exception fired -- actually
    // tie out at real-world scale).
    let index = rows.findIndex((row) => row[0] === "!ENDTRNS") + 1;
    let blocksChecked = 0;
    while (index < rows.length) {
      let total = money(0n);
      while (rows[index]?.[0] !== "ENDTRNS") {
        const amount = rows[index]?.[5];
        if (amount === undefined) throw new Error(`malformed row at index ${index}`);
        const cents = BigInt(Math.round(Number(amount) * 100));
        total = addMoney(total, money(cents, 100n));
        index += 1;
      }
      expect(equalsMoney(total, money(0n))).toBe(true);
      blocksChecked += 1;
      index += 1; // past ENDTRNS
    }
    expect(blocksChecked).toBe(transactions.length);
  });
});

/** A small, hand-built, structurally valid IIF file -- two accounts, one balanced two-split transaction. */
const VALID_IIF = [
  "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
  "ACCNT\tAssets:Bank\tBANK\tChecking\t1000",
  "ACCNT\tIncome:Salary\tINC\t\t",
  "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
  "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
  "!ENDTRNS",
  "TRNS\t\tGENERAL JOURNAL\t3/14/2026\tAssets:Bank\t1500.00\t1042\tMarch salary\tN",
  "SPL\t\tGENERAL JOURNAL\t3/14/2026\tIncome:Salary\t-1500.00\t1042\tMarch salary\tN",
  "ENDTRNS",
  "",
].join("\r\n");

describe("parseIif", () => {
  describe("happy path", () => {
    it("parses the chart of accounts and a balanced transaction", () => {
      const parsed = parseIif(VALID_IIF);
      expect(parsed.accounts).toEqual([
        {
          line: 2,
          name: "Assets:Bank",
          type: "BANK",
          description: "Checking",
          code: "1000",
        },
        { line: 3, name: "Income:Salary", type: "INC", description: "", code: "" },
      ]);
      expect(parsed.transactions).toHaveLength(1);
      const [transaction] = parsed.transactions;
      expect(transaction?.line).toBe(7);
      expect(transaction?.date).toBe("2026-03-14");
      expect(transaction?.num).toBe("1042");
      expect(transaction?.description).toBe("March salary");
      expect(transaction?.splits).toEqual([
        {
          line: 7,
          accountPath: "Assets:Bank",
          amount: money(150_000n, 100n),
          memo: "March salary",
          clear: "N",
        },
        {
          line: 8,
          accountPath: "Income:Salary",
          amount: money(-150_000n, 100n),
          memo: "March salary",
          clear: "N",
        },
      ]);
      expect(parsed.skippedSections).toEqual([]);
    });

    it("accepts single-digit month/day dates, matching serializeIif's own output", () => {
      const text = VALID_IIF.replace("3/14/2026", "3/4/2026");
      const parsed = parseIif(text);
      expect(parsed.transactions[0]?.date).toBe("2026-03-04");
    });

    it("tolerates blank lines", () => {
      const text = `\n${VALID_IIF}\n\n`;
      const parsed = parseIif(text);
      expect(parsed.accounts).toHaveLength(2);
      expect(parsed.transactions).toHaveLength(1);
    });

    it("parses a multi-way split transaction (one TRNS, two SPL rows)", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "ACCNT\tAssets:Bank\tBANK\t\t",
        "ACCNT\tExpenses:Rent\tEXP\t\t",
        "ACCNT\tIncome:Salary\tINC\t\t",
        "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!ENDTRNS",
        "TRNS\t\tGENERAL JOURNAL\t4/1/2026\tAssets:Bank\t-200.00\t\tCombined\tN",
        "SPL\t\tGENERAL JOURNAL\t4/1/2026\tExpenses:Rent\t150.00\t\tApril rent\tN",
        "SPL\t\tGENERAL JOURNAL\t4/1/2026\tIncome:Salary\t50.00\t\tReimbursement\tN",
        "ENDTRNS",
      ].join("\r\n");
      const parsed = parseIif(text);
      expect(parsed.transactions[0]?.splits).toHaveLength(3);
      expect(parsed.transactions[0]?.splits[1]?.memo).toBe("April rent");
      expect(parsed.transactions[0]?.splits[2]?.memo).toBe("Reimbursement");
    });

    it("counts rows under an unsupported section (e.g. CLASS) as skipped, never thrown away unreported", () => {
      const text = [
        "!CLASS\tNAME",
        "CLASS\tDivision A",
        "CLASS\tDivision B",
        VALID_IIF,
      ].join("\r\n");
      const parsed = parseIif(text);
      expect(parsed.skippedSections).toEqual([{ keyword: "CLASS", rowCount: 2 }]);
      // The real accounts/transactions after the unsupported section still parse.
      expect(parsed.accounts).toHaveLength(2);
      expect(parsed.transactions).toHaveLength(1);
    });
  });

  describe("malformed structure is rejected with a clear line reference, never silently coerced", () => {
    it("rejects an SPL row with no preceding TRNS", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!ENDTRNS",
        "SPL\t\tGENERAL JOURNAL\t1/1/2026\tAssets:Bank\t1.00\t\t\tN",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(IifParseError);
      expect(() => parseIif(text)).toThrow(/line 5.*no open transaction/);
    });

    it("rejects a second TRNS row before the first one's ENDTRNS", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!ENDTRNS",
        "TRNS\t\tGENERAL JOURNAL\t1/1/2026\tAssets:Bank\t1.00\t\t\tN",
        "TRNS\t\tGENERAL JOURNAL\t1/2/2026\tAssets:Bank\t2.00\t\t\tN",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(
        /line 6.*starting at line 5.*missing ENDTRNS/,
      );
    });

    it("rejects an ENDTRNS row with no open transaction", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!ENDTRNS",
        "ENDTRNS",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(/line 5.*no open transaction/);
    });

    it("rejects an ENDTRNS row with no preceding !ENDTRNS header", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "TRNS\t\tGENERAL JOURNAL\t1/1/2026\tAssets:Bank\t1.00\t\t\tN",
        "ENDTRNS",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(/line 5.*no preceding "!ENDTRNS" header/);
    });

    it("rejects an unterminated transaction (missing ENDTRNS at end of file)", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!ENDTRNS",
        "TRNS\t\tGENERAL JOURNAL\t1/1/2026\tAssets:Bank\t1.00\t\t\tN",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(/line 5.*no ENDTRNS/);
    });

    it("rejects a TRNS row with no preceding !TRNS header", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "ACCNT\tAssets:Bank\tBANK\t\t",
        "TRNS\t\tGENERAL JOURNAL\t1/1/2026\tAssets:Bank\t1.00\t\t\tN",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(/line 3.*no preceding "!TRNS" header/);
    });

    it("rejects an ACCNT row with no preceding !ACCNT header", () => {
      const text = [
        "!TRNS\tTRNSID\tDATE\tACCNT\tAMOUNT",
        "ACCNT\tAssets:Bank\tBANK",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(/line 2.*no preceding "!ACCNT" header/);
    });

    it("rejects an ACCNT row with a blank NAME", () => {
      const text = ["!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM", "ACCNT\t\tBANK\t\t"].join(
        "\r\n",
      );
      expect(() => parseIif(text)).toThrow(/line 2.*no NAME/);
    });

    it("rejects a TRNS row with no ACCNT", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!ENDTRNS",
        "TRNS\t\tGENERAL JOURNAL\t1/1/2026\t\t1.00\t\t\tN",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(/line 5.*no ACCNT/);
    });

    it("rejects an SPL row with no preceding !SPL header", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!ENDTRNS",
        "TRNS\t\tGENERAL JOURNAL\t1/1/2026\tAssets:Bank\t1.00\t\t\tN",
        "SPL\t\tGENERAL JOURNAL\t1/1/2026\tIncome:Salary\t-1.00\t\t\tN",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(/line 5.*no preceding "!SPL" header/);
    });

    it("rejects an SPL row with no ACCNT", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!ENDTRNS",
        "TRNS\t\tGENERAL JOURNAL\t1/1/2026\tAssets:Bank\t1.00\t\t\tN",
        "SPL\t\tGENERAL JOURNAL\t1/1/2026\t\t-1.00\t\t\tN",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(/line 6.*no ACCNT/);
    });

    it("rejects an unparsable AMOUNT on an SPL row too", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!ENDTRNS",
        "TRNS\t\tGENERAL JOURNAL\t1/1/2026\tAssets:Bank\t1.00\t\t\tN",
        "SPL\t\tGENERAL JOURNAL\t1/1/2026\tIncome:Salary\tnot-a-number\t\t\tN",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(/line 6.*not a valid decimal amount/);
    });

    it("rejects an unparsable AMOUNT (e.g. a thousands separator)", () => {
      const text = [
        "!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM",
        "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tCLEAR",
        "!ENDTRNS",
        "TRNS\t\tGENERAL JOURNAL\t1/1/2026\tAssets:Bank\t1,500.00\t\t\tN",
      ].join("\r\n");
      expect(() => parseIif(text)).toThrow(/line 5.*not a valid decimal amount/);
    });

    it("rejects a two-digit year rather than guessing a pivot century", () => {
      const text = VALID_IIF.replace("3/14/2026", "3/14/26");
      expect(() => parseIif(text)).toThrow(/four-digit year/);
    });

    it("rejects a date that isn't a real calendar day rather than writing it into the book", () => {
      for (const bad of [
        "2/30/2026",
        "13/01/2026",
        "0/10/2026",
        "4/31/2026",
        "2/29/2025",
      ]) {
        const text = VALID_IIF.replace("3/14/2026", bad);
        expect(() => parseIif(text)).toThrow(/line 7.*not a real calendar date/);
      }
      // A real leap day still parses.
      const leap = parseIif(VALID_IIF.replace("3/14/2026", "2/29/2028"));
      expect(leap.transactions[0]?.date).toBe("2028-02-29");
    });

    it("rejects an account path with an empty segment rather than creating a nameless account", () => {
      for (const bad of ["Assets::Bank", "Assets:", ":Assets", "Assets: :Bank"]) {
        const accountText = VALID_IIF.replace(
          "ACCNT\tAssets:Bank\t",
          `ACCNT\t${bad}\t`,
        );
        expect(() => parseIif(accountText)).toThrow(/line 2.*empty account name/);
        const splitText = VALID_IIF.replace(
          "3/14/2026\tIncome:Salary",
          `3/14/2026\t${bad}`,
        );
        expect(() => parseIif(splitText)).toThrow(/line 8.*empty account name/);
      }
    });

    it("rejects a data row before any header at all (not an IIF file)", () => {
      expect(() => parseIif("just,some,csv,text\nmore,data,here")).toThrow(
        /does not look like an IIF file/,
      );
    });

    it("rejects an empty/unrecognisable file with a clear top-level message", () => {
      expect(() => parseIif("!CLASS\tNAME\nCLASS\tOnly a class section")).toThrow(
        /no ACCNT or TRNS data found/,
      );
    });
  });

  describe("round-trips serializeIif's own escaping inverse", () => {
    it("reads back a tab/newline-squashed account name, description and code as the single-spaced form serializeIif wrote", async () => {
      const doc = GncXmlDocument.parse(await loadFixtureXml());
      doc.createAccount(
        {
          name: "Weird\tName\nWith\r\nControl Chars",
          type: "EXPENSE",
          parentGuid: ROOT,
          commodity: USD,
          description: "Has a\ttab and a\nnewline",
          code: "7\t7",
        },
        guidFrom("1".repeat(32)),
      );
      const parsed = parseIif(serializeIif(doc));
      const account = parsed.accounts.find((row) => row.name.startsWith("Weird"));
      expect(account).toEqual({
        line: expect.any(Number),
        name: "Weird Name With Control Chars",
        type: "EXP",
        description: "Has a tab and a newline",
        code: "7 7",
      });
    });

    it("reads back a tab/newline-squashed transaction memo the same way", async () => {
      const doc = GncXmlDocument.parse(await loadFixtureXml());
      doc.postTransaction(
        {
          currency: USD,
          datePosted: "2026-07-01 00:00:00 +0000",
          dateEntered: "2026-07-01 00:00:00 +0000",
          description: "Multi\tline\ndescription",
          splits: [
            { accountGuid: BANK, value: money(100n, 100n), memo: "memo\twith\ttabs" },
            { accountGuid: SALARY, value: money(-100n, 100n) },
          ],
        },
        {
          transaction: guidFrom("a".repeat(32)),
          splits: [guidFrom("b".repeat(32)), guidFrom("c".repeat(32))],
        },
      );
      const parsed = parseIif(serializeIif(doc));
      const transaction = parsed.transactions.find(
        (candidate) => candidate.date === "2026-07-01",
      );
      expect(transaction?.splits[0]?.memo).toBe("memo with tabs");
      // The SALARY split had no memo of its own, so `serializeIif` fell back
      // to the (also tab/newline-laden) transaction description -- which is
      // exactly the string parseIif reads back as this split's own memo.
      expect(transaction?.splits[1]?.memo).toBe("Multi line description");
      // `description` is defined as the first split's (the TRNS row's) own
      // memo -- which here is the BANK split's own "memo with tabs", not
      // the transaction-level description that only the *second* split
      // fell back to.
      expect(transaction?.description).toBe("memo with tabs");
    });
  });

  describe("round-trips serializeIif's real output structurally", () => {
    it("parses its own serialized small fixture back to the same accounts and a balanced transaction", async () => {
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
      const parsed = parseIif(serializeIif(doc));
      expect(parsed.accounts.map((row) => row.name).sort()).toEqual([
        "Assets",
        "Assets:Bank",
        "Income",
        "Income:Salary",
      ]);
      const transaction = parsed.transactions.find(
        (candidate) => candidate.num === "1042",
      );
      expect(transaction?.date).toBe("2026-03-14");
      expect(transaction?.splits.map((split) => split.accountPath)).toEqual([
        "Assets:Bank",
        "Income:Salary",
      ]);
      expect(transaction?.splits.every((split) => split.amount !== undefined)).toBe(
        true,
      );
    });

    it("parses the real Gronewald fixture's full serialized export with no data loss", async () => {
      const doc = await loadGronewald();
      const parsed = parseIif(serializeIif(doc));
      const realAccounts = doc.accounts().filter((account) => account.type !== "ROOT");
      const realTransactions = doc.transactions();
      expect(parsed.accounts).toHaveLength(realAccounts.length);
      expect(parsed.transactions).toHaveLength(realTransactions.length);
      expect(parsed.skippedSections).toEqual([]);

      // Every parsed transaction still balances to exactly zero, in the
      // exact decimal precision the file carries (not rounded to cents
      // first) -- the same invariant `buildIifImportPlan` re-checks before
      // staging anything.
      for (const transaction of parsed.transactions) {
        let total = money(0n);
        for (const split of transaction.splits) total = addMoney(total, split.amount);
        expect(equalsMoney(total, money(0n))).toBe(true);
        expect(transaction.splits.length).toBeGreaterThanOrEqual(2);
      }

      // Every real account's full path round-trips through the IIF file
      // and back out, under the same account type this app itself wrote.
      const realPaths = new Set(
        realAccounts.map((account) => accountFullPath(doc, account.guid)),
      );
      const parsedPaths = new Set(parsed.accounts.map((row) => row.name));
      expect(parsedPaths).toEqual(realPaths);
    }, 20_000);
  });

  describe("encodeParsedIif / decodeParsedIif", () => {
    it("round-trips a parsed file exactly, including exact (non-cents) Money precision", () => {
      const parsed = parseIif(VALID_IIF);
      const decoded = decodeParsedIif(encodeParsedIif(parsed));
      expect(decoded).toEqual(parsed);
    });

    it("round-trips a third-decimal-place amount exactly (not rounded to cents)", () => {
      const text = VALID_IIF.replace("1500.00", "1500.125").replace(
        "-1500.00",
        "-1500.125",
      );
      const parsed = parseIif(text);
      const decoded = decodeParsedIif(encodeParsedIif(parsed));
      expect(decoded.transactions[0]?.splits[0]?.amount).toEqual(
        parsed.transactions[0]?.splits[0]?.amount,
      );
    });

    it("rejects unreadable staged JSON", () => {
      expect(() => decodeParsedIif("not json")).toThrow(IifParseError);
      expect(() => decodeParsedIif("{}")).not.toThrow(); // empty object decodes to empty lists
      expect(decodeParsedIif("{}")).toEqual({
        accounts: [],
        transactions: [],
        skippedSections: [],
      });
      expect(() =>
        decodeParsedIif('{"transactions":[{"splits":[{"amount":"nope"}]}]}'),
      ).toThrow(IifParseError);
    });

    it("rejects a non-object top-level payload (a JSON number, string, or null)", () => {
      expect(() => decodeParsedIif("42")).toThrow(IifParseError);
      expect(() => decodeParsedIif('"a string"')).toThrow(IifParseError);
      expect(() => decodeParsedIif("null")).toThrow(IifParseError);
    });

    it("rejects an amount whose denominator is zero or not a number", () => {
      expect(() =>
        decodeParsedIif('{"transactions":[{"splits":[{"amount":{"n":"1","d":"0"}}]}]}'),
      ).toThrow(IifParseError);
      expect(() =>
        decodeParsedIif(
          '{"transactions":[{"splits":[{"amount":{"n":"abc","d":"1"}}]}]}',
        ),
      ).toThrow(IifParseError);
    });

    it("rejects a non-object entry in each of accounts/transactions/splits/skippedSections", () => {
      expect(() => decodeParsedIif('{"accounts":[null]}')).toThrow(IifParseError);
      expect(() => decodeParsedIif('{"transactions":[null]}')).toThrow(IifParseError);
      expect(() => decodeParsedIif('{"transactions":[{"splits":[null]}]}')).toThrow(
        IifParseError,
      );
      expect(() => decodeParsedIif('{"skippedSections":[null]}')).toThrow(
        IifParseError,
      );
    });

    it("round-trips real skippedSections entries too", () => {
      const text = [
        "!CLASS\tNAME",
        "CLASS\tDivision A",
        "CLASS\tDivision B",
        VALID_IIF,
      ].join("\r\n");
      const parsed = parseIif(text);
      const decoded = decodeParsedIif(encodeParsedIif(parsed));
      expect(decoded.skippedSections).toEqual([{ keyword: "CLASS", rowCount: 2 }]);
    });
  });
});

function accountFullPath(doc: GncXmlDocument, guid: string): string {
  const account = doc.account(guid);
  if (!account) return "(unknown account)";
  const names: string[] = [account.name];
  let parentGuid = account.parentGuid;
  const seen = new Set<string>([account.guid]);
  while (parentGuid) {
    const parent = doc.account(parentGuid);
    if (!parent || seen.has(parent.guid) || parent.type === "ROOT") break;
    seen.add(parent.guid);
    names.unshift(parent.name);
    parentGuid = parent.parentGuid;
  }
  return names.join(":");
}
