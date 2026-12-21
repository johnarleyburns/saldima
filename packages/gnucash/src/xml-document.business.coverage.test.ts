// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";

import { guidFrom } from "./guid.ts";
import { money } from "./money.ts";
import { GncXmlDocument, GncXmlError } from "./xml-document.ts";

const ROOT = "1".repeat(32);
const BANK = "2".repeat(32);
const INCOME = "3".repeat(32);
const BOOK = "0".repeat(32);
const USD = { space: "CURRENCY", id: "USD" };
const guid = (hex: string) => guidFrom(hex.padStart(32, "0").slice(-32));
const NS =
  'xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:act="http://www.gnucash.org/XML/act" xmlns:book="http://www.gnucash.org/XML/book" xmlns:cmdty="http://www.gnucash.org/XML/cmdty" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:split="http://www.gnucash.org/XML/split" xmlns:slot="http://www.gnucash.org/XML/slot" xmlns:ts="http://www.gnucash.org/XML/ts" xmlns:sx="http://www.gnucash.org/XML/sx" xmlns:recurrence="http://www.gnucash.org/XML/recurrence" xmlns:gncLot="http://www.gnucash.org/XML/lot" xmlns:bgt="http://www.gnucash.org/XML/bgt" xmlns:price="http://www.gnucash.org/XML/price" xmlns:invoice="http://www.gnucash.org/XML/invoice" xmlns:cust="http://www.gnucash.org/XML/cust" xmlns:vendor="http://www.gnucash.org/XML/vendor" xmlns:employee="http://www.gnucash.org/XML/employee" xmlns:job="http://www.gnucash.org/XML/job" xmlns:entry="http://www.gnucash.org/XML/entry" xmlns:billterm="http://www.gnucash.org/XML/billterm" xmlns:bt-days="http://www.gnucash.org/XML/bt/days" xmlns:bt-prox="http://www.gnucash.org/XML/bt/prox" xmlns:taxtable="http://www.gnucash.org/XML/taxtable" xmlns:owner="http://www.gnucash.org/XML/owner" xmlns:lot="http://www.gnucash.org/XML/lot" xmlns:addr="http://www.gnucash.org/XML/addr" xmlns:tte="http://www.gnucash.org/XML/tte"';

function accountXml(
  guidValue: string,
  name: string,
  type: string,
  parent: string | null,
  extra = "",
): string {
  return `<gnc:account version="2.0.0">
  <act:name>${name}</act:name><act:id type="guid">${guidValue}</act:id><act:type>${type}</act:type>
  <act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity>
  <act:commodity-scu>100</act:commodity-scu>
  ${parent ? `<act:parent type="guid">${parent}</act:parent>` : ""}
  <act:code/><act:description/>${extra}
</gnc:account>`;
}

function xml(
  options: {
    readonly commodities?: string;
    readonly accounts?: string;
    readonly extra?: string;
    readonly bookId?: string;
  } = {},
): string {
  return `<?xml version="1.0" encoding="utf-8" ?>
<gnc-v2 ${NS}>
<gnc:book version="2.0.0">
${options.bookId === undefined ? `<book:id type="guid">${BOOK}</book:id>` : options.bookId}
${options.commodities ?? `<gnc:commodity version="2.0.0"><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id><cmdty:fraction>100</cmdty:fraction></gnc:commodity>`}
${options.accounts ?? `${accountXml(ROOT, "Root", "ROOT", null)}${accountXml(BANK, "Bank", "BANK", ROOT)}${accountXml(INCOME, "Income", "INCOME", ROOT)}`}
${options.extra ?? ""}
</gnc:book>
</gnc-v2>`;
}

function parsed(options: Parameters<typeof xml>[0] = {}): GncXmlDocument {
  return GncXmlDocument.parse(xml(options));
}

function frameSlot(key: string, valueType: string, value: string): string {
  return `<slot><slot:key>${key}</slot:key><slot:value type="${valueType}">${value}</slot:value></slot>`;
}

function splitFrame(entries: Record<string, string>): string {
  const slots = Object.entries(entries)
    .map(([key, value]) =>
      frameSlot(
        key,
        key === "account" ? "guid" : key.endsWith("numeric") ? "numeric" : "string",
        value,
      ),
    )
    .join("");
  return `<split:slots><slot><slot:key>sched-xaction</slot:key><slot:value type="frame">${slots}</slot:value></slot></split:slots>`;
}

describe("xml-document scheduled transaction coverage", () => {
  const templateAccount = "4".repeat(32);
  const templateSx = "5".repeat(32);

  function scheduledXml(): string {
    return `
<gnc:template-transactions>
  <gnc:account version="2.0.0"><act:name>Template Root</act:name><act:id type="guid">${"6".repeat(32)}</act:id><act:type>ROOT</act:type></gnc:account>
  <gnc:transaction version="2.0.0">
    <trn:id type="guid">${"7".repeat(32)}</trn:id>
    <trn:description>No currency template</trn:description>
    <trn:split>
      <split:id type="guid">${"8".repeat(32)}</split:id>
      <split:account type="guid">${templateAccount}</split:account>
      <split:slots><slot><slot:key>sched-xaction</slot:key><slot:value type="frame"><slot><slot:key>lonely</slot:key></slot>${frameSlot("account", "guid", BANK)}${frameSlot("debit-numeric", "numeric", "10/1")}</slot:value></slot></split:slots>
    </trn:split>
    <trn:split>
      <split:id type="guid">${"9".repeat(32)}</split:id>
      <split:account type="guid">${templateAccount}</split:account>
      ${splitFrame({ account: INCOME })}
    </trn:split>
    <trn:split>
      <split:id type="guid">${"f".repeat(32)}</split:id>
      <split:account type="guid">${templateAccount}</split:account>
      <split:slots><slot><slot:key>sched-xaction</slot:key><slot:value type="frame"><slot><slot:key>lonely</slot:key></slot></slot:value></slot></split:slots>
    </trn:split>
    <trn:split>
      <split:id type="guid">${"a".repeat(32)}</split:id>
      <split:account type="guid">${templateAccount}</split:account>
      ${splitFrame({ account: BANK, "debit-numeric": "0/1", "credit-numeric": "0/1" })}
    </trn:split>
    <trn:split>
      <split:id type="guid">${"b".repeat(32)}</split:id>
      <split:account type="guid">${templateAccount}</split:account>
      ${splitFrame({ account: INCOME, "debit-numeric": "0/1", "credit-numeric": "50/100" })}
    </trn:split>
    <trn:split>
      <split:id type="guid">${"c".repeat(32)}</split:id>
      <split:account type="guid">${templateAccount}</split:account>
      ${splitFrame({ account: INCOME, "debit-formula": "-5" })}
    </trn:split>
    <trn:split>
      <split:id type="guid">${"d".repeat(32)}</split:id>
      <split:account type="guid">${templateAccount}</split:account>
      ${splitFrame({ account: INCOME, "credit-formula": "-(2+3)" })}
    </trn:split>
  </gnc:transaction>
</gnc:template-transactions>
<gnc:schedxaction version="2.0.0">
  <sx:id type="guid">${templateSx}</sx:id>
  <sx:name>Crafted</sx:name>
  <sx:enabled>y</sx:enabled>
  <sx:autoCreate>n</sx:autoCreate>
  <sx:autoCreateNotify>y</sx:autoCreateNotify>
  <sx:start><gdate>2026-01-01</gdate></sx:start>
  <sx:last><gdate>2026-02-01</gdate></sx:last>
  <sx:end><gdate>2026-12-31</gdate></sx:end>
  <sx:templ-acct type="guid">${templateAccount}</sx:templ-acct>
  <sx:schedule>
    <gnc:recurrence version="1.0.0">
      <recurrence:period_type>decade</recurrence:period_type>
      <recurrence:start/>
    </gnc:recurrence>
  </sx:schedule>
</gnc:schedxaction>`;
  }

  it("reads malformed scheduled template frames and split formulas", () => {
    const doc = parsed({ extra: scheduledXml() });
    const sx = doc.scheduledTransaction(templateSx);
    expect(sx).toMatchObject({
      name: "Crafted",
      description: "No currency template",
      currency: USD,
      enabled: true,
      autoCreate: false,
      autoCreateNotify: true,
      advanceCreateDays: 0,
      advanceRemindDays: 0,
      instanceCount: 0,
      start: "2026-01-01",
      lastOccurred: "2026-02-01",
      end: { date: "2026-12-31" },
      recurrence: {
        periodType: "once",
        multiplier: 1,
        start: "2026-01-01",
        weekendAdjust: "none",
      },
    });
    expect(sx?.templateSplits).toHaveLength(6);
    expect(sx?.templateSplits[0]).toEqual({
      accountGuid: BANK,
      value: money(10n),
    });
    expect(sx?.templateSplits[1]).toEqual({
      accountGuid: INCOME,
      value: money(0n, 1n),
    });
    expect(sx?.templateSplits[2]).toEqual({
      accountGuid: BANK,
      value: money(0n, 1n),
    });
    expect(sx?.templateSplits[3]).toEqual({
      accountGuid: INCOME,
      value: money(-50n, 100n),
    });
    expect(sx?.templateSplits[4]).toEqual({
      accountGuid: INCOME,
      value: money(5n, 1n),
    });
    expect(sx?.templateSplits[5]).toEqual({
      accountGuid: INCOME,
      value: money(-5n, 1n),
      formula: "-(2+3)",
    });
    expect(doc.scheduledTransaction("missing")).toBeUndefined();
  });

  it("creates, validates and updates scheduled transactions with missing template nodes", () => {
    const doc = parsed({
      extra: `
<gnc:schedxaction version="2.0.0">
  <sx:id type="guid">${templateSx}</sx:id>
  <sx:name>Bare</sx:name>
  <sx:start><gdate>2026-01-01</gdate></sx:start>
  <sx:slots><slot><slot:key>keep</slot:key><slot:value type="string">x</slot:value></slot></sx:slots>
</gnc:schedxaction>

<gnc:template-transactions>
  <gnc:account version="2.0.0"><act:id type="guid">${"4".repeat(32)}</act:id><act:type>BANK</act:type></gnc:account>
  <gnc:transaction version="2.0.0">
    <trn:id type="guid">${"7".repeat(32)}</trn:id>
    <trn:description>Direct splits</trn:description>
    <trn:date-posted><ts:date>2026-01-01 00:00:00 +0000</ts:date></trn:date-posted>
    <trn:split>
      <split:id type="guid">${"8".repeat(32)}</split:id>
      <split:account type="guid">${"4".repeat(32)}</split:account>
      ${splitFrame({ account: BANK, "debit-numeric": "10/1" })}
    </trn:split>
  </gnc:transaction>
</gnc:template-transactions>
<gnc:schedxaction version="2.0.0">
  <sx:id type="guid">${"e".repeat(32)}</sx:id>
  <sx:name>With direct template</sx:name>
  <sx:start><gdate>2026-01-01</gdate></sx:start>
  <sx:templ-acct type="guid">${"4".repeat(32)}</sx:templ-acct>
  <sx:schedule><gnc:recurrence version="1.0.0"><recurrence:mult>1</recurrence:mult><recurrence:period_type>month</recurrence:period_type><recurrence:start><gdate>2026-01-01</gdate></recurrence:start></gnc:recurrence></sx:schedule>
</gnc:schedxaction>`,
    });
    expect(() =>
      doc.updateScheduledTransaction(templateSx, { description: "nope" }),
    ).toThrow(/no template transaction/);
    expect(() =>
      doc.updateScheduledTransaction(templateSx, { start: "not-a-date" }),
    ).toThrow(/start must be/);
    expect(() =>
      doc.updateScheduledTransaction(templateSx, { periodType: "decade" as never }),
    ).toThrow(/unknown period_type/);
    expect(() =>
      doc.updateScheduledTransaction(templateSx, {
        multiplier: 0,
      }),
    ).toThrow(/multiplier/);
    expect(() =>
      doc.updateScheduledTransaction(templateSx, {
        weekendAdjust: "sideways" as never,
      }),
    ).toThrow(/weekend_adjust/);
    expect(() =>
      doc.updateScheduledTransaction(templateSx, { end: { occurrences: 0 } }),
    ).toThrow(/occurrences/);
    expect(() =>
      doc.updateScheduledTransaction(templateSx, { end: { date: "nope" } }),
    ).toThrow(/end date/);
    expect(() =>
      doc.updateScheduledTransaction(templateSx, { end: {} as never }),
    ).toThrow(/end must be/);
    expect(() =>
      doc.updateScheduledTransaction(templateSx, {
        currency: { space: " ", id: "USD" },
      }),
    ).toThrow(/no template transaction/);

    const updated = doc.updateScheduledTransaction(templateSx, {
      name: "Renamed",
      enabled: false,
      autoCreate: true,
      autoCreateNotify: false,
      advanceCreateDays: 3,
      advanceRemindDays: 4,
      start: "2026-02-02",
      periodType: "month",
      multiplier: 2,
      weekendAdjust: "back",
      end: { occurrences: 6 },
    });
    expect(updated).toMatchObject({
      name: "Renamed",
      enabled: false,
      autoCreate: true,
      autoCreateNotify: false,
      advanceCreateDays: 3,
      advanceRemindDays: 4,
      start: "2026-02-02",
      recurrence: {
        periodType: "month",
        multiplier: 2,
        start: "2026-02-02",
        weekendAdjust: "back",
      },
      end: { occurrences: 6 },
    });
    const updatedAgain = doc.updateScheduledTransaction(templateSx, {
      periodType: "day",
    });
    expect(updatedAgain.recurrence.periodType).toBe("day");
    doc.updateScheduledTransaction(templateSx, { end: { date: "2027-01-01" } });
    expect(doc.scheduledTransaction(templateSx)?.end).toEqual({ date: "2027-01-01" });
    doc.updateScheduledTransaction(templateSx, { end: null });
    expect(doc.scheduledTransaction(templateSx)?.end).toBeNull();

    const sxGuid = guidFrom(templateSx);
    const ids = {
      scheduledTransaction: guid("10"),
      templateAccount: guid("11"),
      templateTransaction: guid("12"),
      templateSplits: [guid("13"), guid("14"), guid("15")],
      templateRoot: guid("16"),
    };
    expect(() =>
      doc.createScheduledTransaction(
        {
          name: "Bad",
          description: "bad",
          currency: USD,
          start: "2026-01-01",
          recurrence: {
            periodType: "month",
            multiplier: 1,
            start: "2026-01-01",
            weekendAdjust: "none",
          },
          templateSplits: [
            { accountGuid: BANK, value: money(1n) },
            { accountGuid: INCOME, value: money(-1n) },
          ],
        },
        { ...ids, templateSplits: [guid("17")] },
      ),
    ).toThrow(/one split id/);
    expect(() =>
      doc.createScheduledTransaction(
        {
          name: "Bad",
          description: "bad",
          currency: { space: "CURRENCY", id: "USD" },
          start: "2026-01-01",
          recurrence: {
            periodType: "month",
            multiplier: 1,
            start: "2026-01-01",
            weekendAdjust: "none",
          },
          templateSplits: [
            { accountGuid: BANK, value: money(1n) },
            { accountGuid: INCOME, value: money(-1n) },
          ],
        },
        { ...ids, templateSplits: [guid("17"), undefined as never] },
      ),
    ).toThrow(/missing template split id/);

    const withDirect = parsed({
      extra: `
<gnc:template-transactions>
  <gnc:account version="2.0.0"><act:id type="guid">${"4".repeat(32)}</act:id><act:type>BANK</act:type></gnc:account>
  <gnc:transaction version="2.0.0">
    <trn:id type="guid">${"7".repeat(32)}</trn:id>
    <trn:description>Direct</trn:description>
    <trn:date-posted><ts:date>2026-01-01 00:00:00 +0000</ts:date></trn:date-posted>
    <trn:split>
      <split:id type="guid">${"8".repeat(32)}</split:id>
      <split:account type="guid">${"4".repeat(32)}</split:account>
      ${splitFrame({ account: BANK, "debit-numeric": "10/1" })}
    </trn:split>
  </gnc:transaction>
</gnc:template-transactions>
<gnc:schedxaction version="2.0.0">
  <sx:id type="guid">${"e".repeat(32)}</sx:id>
  <sx:name>Direct</sx:name>
  <sx:start><gdate>2026-01-01</gdate></sx:start>
  <sx:templ-acct type="guid">${"4".repeat(32)}</sx:templ-acct>
  <sx:schedule><gnc:recurrence version="1.0.0"><recurrence:period_type>month</recurrence:period_type><recurrence:start><gdate>2026-01-01</gdate></recurrence:start></gnc:recurrence></sx:schedule>
</gnc:schedxaction>`,
    });
    const directGuid = "e".repeat(32);
    expect(() =>
      withDirect.updateScheduledTransaction(directGuid, {
        currency: { space: " ", id: "USD" },
      }),
    ).toThrow(/currency space and id/);
    expect(() =>
      withDirect.updateScheduledTransaction(directGuid, {
        description: "changed",
        currency: { space: "CURRENCY", id: "EUR" },
        start: "2026-03-03",
        templateSplits: [
          { accountGuid: BANK, value: money(5n) },
          { accountGuid: INCOME, value: money(-5n) },
        ],
      }),
    ).toThrow(/one split id/);
    expect(() =>
      withDirect.updateScheduledTransaction(
        directGuid,
        {
          templateSplits: [
            { accountGuid: BANK, value: money(5n) },
            { accountGuid: INCOME, value: money(-5n) },
          ],
        },
        { templateSplits: [guid("20"), guid("21")] },
      ),
    ).not.toThrow();
    const after = withDirect.updateScheduledTransaction(
      directGuid,
      {
        description: "changed",
        currency: { space: "CURRENCY", id: "EUR" },
        start: "2026-03-03",
        templateSplits: [
          { accountGuid: BANK, value: money(5n), formula: "-5" },
          { accountGuid: INCOME, value: money(-10n) },
          { accountGuid: INCOME, value: money(5n) },
        ],
      },
      { templateSplits: [guid("20"), guid("21"), guid("22")] },
    );
    expect(after.templateSplits).toHaveLength(3);
    expect(after.templateSplits[0]).toMatchObject({
      accountGuid: BANK,
      value: money(5n),
    });
    const trimmed = withDirect.updateScheduledTransaction(directGuid, {
      templateSplits: [
        { accountGuid: BANK, value: money(3n) },
        { accountGuid: INCOME, value: money(-3n) },
      ],
    });
    expect(trimmed.templateSplits).toHaveLength(2);
    expect(withDirect.serialize()).toContain("Direct");
    expect(withDirect.serialize()).toContain("<trn:split>");
    expect(withDirect.scheduledTransaction(directGuid)?.currency).toEqual({
      space: "CURRENCY",
      id: "EUR",
    });
    expect(withDirect.deleteScheduledTransaction("unknown")).toBeUndefined();
    withDirect.deleteScheduledTransaction(directGuid);
    expect(withDirect.scheduledTransaction(directGuid)).toBeUndefined();
    doc.deleteScheduledTransaction("missing");
    expect(sxGuid).toBeDefined();
  });

  it("handles scheduled due instances, postponing, skipping and deleting", () => {
    const doc = parsed({
      extra: `
<gnc:schedxaction version="2.0.0">
  <sx:id type="guid">${"a".repeat(32)}</sx:id>
  <sx:name>Once done</sx:name>
  <sx:enabled>y</sx:enabled>
  <sx:autoCreate>y</sx:autoCreate>
  <sx:start><gdate>2026-01-01</gdate></sx:start>
  <sx:last><gdate>2026-01-01</gdate></sx:last>
  <sx:schedule><gnc:recurrence version="1.0.0"><recurrence:mult>1</recurrence:mult><recurrence:period_type>once</recurrence:period_type><recurrence:start><gdate>2026-01-01</gdate></recurrence:start></gnc:recurrence></sx:schedule>
</gnc:schedxaction>
<gnc:schedxaction version="2.0.0">
  <sx:id type="guid">${"b".repeat(32)}</sx:id>
  <sx:name>No start</sx:name>
  <sx:enabled>y</sx:enabled>
  <sx:start><gdate>2026-01-01</gdate></sx:start>
  <sx:rem-occur/>
  <sx:slots><slot><slot:key>keep</slot:key><slot:value type="string">x</slot:value></slot></sx:slots>
</gnc:schedxaction>`,
    });
    expect(doc.dueScheduledInstances("2026-02-01")).toEqual([
      expect.objectContaining({ name: "No start", date: "2026-01-01" }),
    ]);
    expect(() => doc.postponeScheduledInstance("missing", "2026-01-01")).toThrow(
      /unknown scheduled/,
    );
    expect(() => doc.postponeScheduledInstance("b".repeat(32), "bad")).toThrow(
      /date must be/,
    );
    expect(() => doc.skipScheduledInstance("missing", "2026-01-01")).toThrow(
      /unknown scheduled/,
    );
    doc.postponeScheduledInstance("b".repeat(32), "2026-01-01");
    doc.skipScheduledInstance("b".repeat(32), "2026-01-01");
    expect(doc.scheduledTransaction("b".repeat(32))?.lastOccurred).toBe("2026-01-01");
    expect(doc.serialize()).toContain("<slot:key>keep</slot:key>");

    const bare = parsed({
      extra: `<gnc:schedxaction version="2.0.0"><sx:id type="guid">${"c".repeat(32)}</sx:id><sx:name>Bare</sx:name><sx:enabled>y</sx:enabled><sx:start><gdate>2026-01-01</gdate></sx:start><sx:schedule><gnc:recurrence version="1.0.0"><recurrence:mult>1</recurrence:mult><recurrence:period_type>day</recurrence:period_type><recurrence:start><gdate>2026-01-01</gdate></recurrence:start></gnc:recurrence></sx:schedule></gnc:schedxaction>`,
    });
    bare.skipScheduledInstance("c".repeat(32), "2026-01-02");
    expect(bare.scheduledTransaction("c".repeat(32))).toMatchObject({
      lastOccurred: "2026-01-02",
      instanceCount: 1,
    });

    const due = parsed();
    due.createScheduledTransaction(
      {
        name: "Rent",
        description: "Rent",
        currency: USD,
        autoCreate: true,
        start: "2026-01-01",
        recurrence: {
          periodType: "month",
          multiplier: 1,
          start: "2026-01-01",
          weekendAdjust: "none",
        },
        templateSplits: [
          { accountGuid: BANK, value: money(100n) },
          { accountGuid: INCOME, value: money(-100n) },
        ],
      },
      {
        scheduledTransaction: guid("40"),
        templateAccount: guid("41"),
        templateTransaction: guid("42"),
        templateSplits: [guid("43"), guid("44")],
        templateRoot: guid("45"),
      },
    );
    due.postponeScheduledInstance(guid("40"), "2026-01-01");
    expect(due.dueScheduledInstances("2026-01-01")).toEqual([
      expect.objectContaining({ date: "2026-01-01", action: "needsApproval" }),
    ]);
    due.postScheduledInstance(guid("40"), "2026-01-01", {
      transaction: guid("46"),
      splits: [guid("47"), guid("48")],
    });
    expect(due.serialize()).not.toContain("saldima/postponed/2026-01-01");
    expect(due.scheduledTransaction(guid("40"))?.instanceCount).toBe(1);
  });
});

describe("xml-document budget and budget-note coverage", () => {
  const budgetGuid = "b".repeat(32);

  it("reads and updates sparse budgets, amounts, notes and default budget", () => {
    const doc = parsed({
      extra: `
<gnc:budget version="2.0.0">
  <bgt:id type="guid">${budgetGuid}</bgt:id>
  <bgt:name>Bare</bgt:name>
  <bgt:slots>
    <slot><slot:key>${BANK}</slot:key></slot>
    <slot><slot:key>notes</slot:key></slot>
  </bgt:slots>
</gnc:budget>`,
    });
    expect(doc.budget(budgetGuid)).toMatchObject({ periodCount: 0, description: "" });
    expect(doc.budget("missing")).toBeUndefined();
    const recurrence = {
      periodType: "month" as const,
      multiplier: 1,
      start: "2026-01-01",
      weekendAdjust: "none" as const,
    };
    expect(doc.updateBudget(budgetGuid, { recurrence }).recurrence.periodType).toBe(
      "month",
    );
    expect(
      doc.updateBudget(budgetGuid, { recurrence: { ...recurrence, periodType: "day" } })
        .recurrence.periodType,
    ).toBe("day");
    expect(() => doc.budgetNote("missing", BANK, 0)).toThrow(GncXmlError);
    expect(() => doc.budgetNote(budgetGuid, BANK, -1)).toThrow(/periodIndex/);
    expect(() => doc.setBudgetNote("missing", BANK, 0, "x")).toThrow(GncXmlError);
    expect(() => doc.setBudgetNote(budgetGuid, BANK, -1, "x")).toThrow(/periodIndex/);
    expect(doc.budgetNote(budgetGuid, BANK, 0)).toBeNull();
    doc.setBudgetNote(budgetGuid, BANK, 0, "first");
    expect(doc.budgetNote(budgetGuid, BANK, 0)).toBe("first");
    doc.setBudgetNote(budgetGuid, BANK, 0, "second");
    expect(doc.budgetNote(budgetGuid, BANK, 0)).toBe("second");
    doc.setBudgetNote(budgetGuid, BANK, 0, null);
    expect(doc.budgetNote(budgetGuid, BANK, 0)).toBeNull();
    expect(() => doc.setBudgetAmount(budgetGuid, BANK, 0, money(1n))).toThrow(
      /corrupt budget account frame/,
    );
    expect(doc.budgetAmount(budgetGuid, BANK, 0)).toBeNull();
    expect(() => doc.setBudgetAmount(budgetGuid, BANK, -1, money(1n))).toThrow(
      /periodIndex/,
    );
    expect(() => doc.setBudgetAmount(budgetGuid, BANK, 0, null)).not.toThrow();
    expect(() => doc.setDefaultBudget("missing")).toThrow(GncXmlError);
    doc.setDefaultBudget(budgetGuid);
    expect(doc.defaultBudgetGuid()).toBe(budgetGuid);
    doc.setDefaultBudget(budgetGuid);
    expect(doc.defaultBudgetGuid()).toBe(budgetGuid);
    doc.setDefaultBudget(null);
    expect(doc.defaultBudgetGuid()).toBeNull();

    const notesWithoutValue = parsed({
      extra: `<gnc:budget version="2.0.0"><bgt:id type="guid">${"c".repeat(32)}</bgt:id><bgt:name>N</bgt:name><bgt:slots><slot><slot:key>notes</slot:key><slot:value type="frame"><slot><slot:key>${BANK}</slot:key><slot:value type="frame"><slot><slot:key>0</slot:key></slot></slot:value></slot></slot:value></slot></bgt:slots></gnc:budget>`,
    });
    expect(notesWithoutValue.budgetNote("c".repeat(32), BANK, 0)).toBeNull();
    notesWithoutValue.setBudgetNote("c".repeat(32), BANK, 0, "set");
    expect(notesWithoutValue.budgetNote("c".repeat(32), BANK, 0)).toBe("set");
    notesWithoutValue.setBudgetNote("c".repeat(32), BANK, 0, "updated");
    expect(notesWithoutValue.budgetNote("c".repeat(32), BANK, 0)).toBe("updated");

    const bookSlots = parsed({
      extra: `<slots><slot><slot:key>default-budget</slot:key></slot></slots>`,
    });
    expect(bookSlots.defaultBudgetGuid()).toBeNull();
  });
});

describe("xml-document lots, bill terms and tax tables coverage", () => {
  const lotAccountExtra = `<act:lots>
  <gnc:lot version="2.0.0"><lot:id type="guid">L1</lot:id></gnc:lot>
  <gnc:lot version="2.0.0"><lot:id type="guid">L2</lot:id><lot:slots>
    <slot><slot:key>title</slot:key></slot>
    <slot><slot:key>gncInvoice</slot:key></slot>
    <slot><slot:key>notes</slot:key><slot:value type="string">note</slot:value></slot>
  </lot:slots></gnc:lot>
  <gnc:lot version="2.0.0"><lot:id type="guid">L3</lot:id><lot:slots>
    <slot><slot:key>gncInvoice</slot:key><slot:value type="frame"><slot><slot:key>invoice-guid</slot:key></slot></slot:value></slot>
  </lot:slots></gnc:lot>
  <gnc:lot version="2.0.0"><lot:id type="guid">L4</lot:id><lot:slots>
    <slot><slot:key>gncInvoice</slot:key><slot:value type="frame">${frameSlot("invoice-guid", "guid", "INVX")}</slot:value></slot>
  </lot:slots></gnc:lot>
</act:lots>`;

  it("reads sparse lots and creates/looks up/assigns them", () => {
    const doc = parsed({
      accounts: `${accountXml(ROOT, "Root", "ROOT", null)}${accountXml(BANK, "Bank", "BANK", ROOT, lotAccountExtra)}${accountXml(INCOME, "Income", "INCOME", ROOT)}`,
    });
    const lots = doc.lots();
    expect(lots).toHaveLength(4);
    expect(lots[0]).toEqual({
      guid: "L1",
      accountGuid: BANK,
      title: "",
      notes: "",
      invoiceGuid: null,
    });
    expect(lots[1]).toMatchObject({ title: "", notes: "note", invoiceGuid: null });
    expect(lots[2]).toMatchObject({ invoiceGuid: null });
    expect(lots[3]).toMatchObject({ invoiceGuid: "INVX" });
    expect(doc.lot("missing")).toBeUndefined();

    const made = doc.createLot(BANK, "L5", {
      title: "Lot 5",
      notes: "notes",
      invoiceGuid: "INV",
    });
    expect(made).toMatchObject({
      guid: "L5",
      title: "Lot 5",
      notes: "notes",
      invoiceGuid: "INV",
    });
    expect(doc.createLot(BANK, "L5", { title: "ignored" })).toEqual(made);
    expect(doc.createLot(BANK, "L6")).toMatchObject({ title: "", notes: "" });
    expect(doc.createLot(BANK, "L7", { notes: "only notes" }).notes).toBe("only notes");
    expect(() => doc.createLot("missing", "L8")).toThrow(GncXmlError);

    const txId = guid("50");
    doc.postTransaction(
      {
        currency: USD,
        datePosted: "2026-01-01 00:00:00 +0000",
        dateEntered: "2026-01-01 00:00:00 +0000",
        description: "x",
        splits: [
          { accountGuid: BANK, value: money(10n) },
          { accountGuid: INCOME, value: money(-10n) },
        ],
      },
      { transaction: txId, splits: [guid("51"), guid("52")] },
    );
    doc.setSplitLot(txId, guid("51"), "L5");
    expect(doc.transaction(txId)?.splits[0]?.lotGuid).toBe("L5");
    doc.setSplitLot(txId, guid("51"), null);
    expect(doc.transaction(txId)?.splits[0]?.lotGuid).toBeNull();
    expect(() => doc.setSplitLot("missing", guid("51"), "L5")).toThrow(GncXmlError);
    expect(() => doc.setSplitLot(txId, "missing", "L5")).toThrow(GncXmlError);
    expect(() => doc.setSplitLot(txId, guid("51"), "L5")).not.toThrow();
  });

  it("handles bill term parsing, creation, updates and in-use checks", () => {
    const doc = parsed({
      extra: `
<gnc:GncBillTerm version="2.0.0">
  <billterm:guid type="guid">BT1</billterm:guid><billterm:name>Empty</billterm:name>
  <billterm:days><bt-days:due-days/><bt-days:disc-days>5</bt-days:disc-days></billterm:days>
</gnc:GncBillTerm>
<gnc:GncBillTerm version="2.0.0">
  <billterm:guid type="guid">BT2</billterm:guid><billterm:name>Proximo</billterm:name><billterm:invisible>1</billterm:invisible>
  <billterm:proximo><bt-prox:cutoff-day>25</bt-prox:cutoff-day><bt-prox:due-day>15</bt-prox:due-day></billterm:proximo>
</gnc:GncBillTerm>
<gnc:GncCustomer version="2.0.0"><cust:guid type="guid">${guid("60")}</cust:guid><cust:name>C1</cust:name><cust:terms guid="BT1"/></gnc:GncCustomer>
<gnc:GncVendor version="2.0.0"><vendor:guid type="guid">${guid("61")}</vendor:guid><vendor:name>V1</vendor:name><vendor:terms type="guid">BT2</vendor:terms></gnc:GncVendor>`,
    });
    expect(doc.billTerm("BT1")).toMatchObject({
      dueDays: null,
      discountDays: 5,
      discount: null,
      cutoffDay: null,
      dueDay: null,
    });
    expect(doc.billTerm("BT2")).toMatchObject({
      invisible: true,
      cutoffDay: 25,
      dueDay: 15,
    });
    expect(doc.billTerm("missing")).toBeUndefined();
    expect(() => doc.createBillTerm({ name: "  " }, guid("62"))).toThrow(GncXmlError);
    expect(doc.createBillTerm({ name: "Bare" }, guid("63"))).toMatchObject({
      dueDays: null,
      discountDays: null,
      discount: null,
    });
    expect(doc.createBillTerm({ name: "Due", dueDays: 10 }, guid("64"))).toMatchObject({
      dueDays: 10,
    });
    expect(
      doc.createBillTerm({ name: "DiscDays", discountDays: 2 }, guid("65")),
    ).toMatchObject({ discountDays: 2 });
    expect(
      doc.createBillTerm({ name: "Disc", discount: money(2n) }, guid("66")),
    ).toMatchObject({ discount: money(2n) });
    expect(() =>
      doc.createBillTerm({ name: "Half", cutoffDay: 5 }, guid("67")),
    ).toThrow(/both cutoffDay and dueDay/);
    expect(() => doc.createBillTerm({ name: "Half2", dueDay: 5 }, guid("68"))).toThrow(
      /both cutoffDay and dueDay/,
    );
    expect(
      doc.createBillTerm({ name: "Both", cutoffDay: 5, dueDay: 10 }, guid("69")),
    ).toMatchObject({ cutoffDay: 5, dueDay: 10 });
    expect(() => doc.createBillTerm({ name: "Dup" }, guid("63"))).toThrow(
      /duplicate billing/,
    );
    expect(() => doc.updateBillTerm("missing", { name: "x" })).toThrow(GncXmlError);
    expect(() => doc.updateBillTerm("BT1", { name: " " })).toThrow(GncXmlError);
    expect(
      doc.updateBillTerm("BT1", {
        name: "Renamed",
        description: "desc",
        discountDays: 3,
      }),
    ).toMatchObject({ name: "Renamed", description: "desc", discountDays: 3 });
    expect(() => doc.updateBillTerm("BT1", { cutoffDay: 4 })).toThrow(
      /both cutoffDay and dueDay/,
    );
    expect(
      doc.updateBillTerm("BT1", {
        dueDays: 15,
        discountDays: 2,
        discount: money(1n),
      }),
    ).toMatchObject({
      dueDays: 15,
      discountDays: 2,
      discount: money(1n),
    });
    expect(
      doc.updateBillTerm("BT1", {
        cutoffDay: 25,
        dueDay: 10,
      }),
    ).toMatchObject({ cutoffDay: 25, dueDay: 10, dueDays: null });
    expect(doc.billTermInUse("BT1")).toBe(true);
    expect(doc.billTermInUse("BT2")).toBe(true);
    expect(doc.billTermInUse("unused")).toBe(false);
    doc.deleteBillTerm("unused");
    doc.deleteBillTerm("BT1");
    expect(doc.billTerm("BT1")).toBeUndefined();
    doc.deleteBillTerm("BT1");
  });

  it("handles malformed tax tables, duplicates and updates", () => {
    const doc = parsed({
      extra: `
<gnc:GncTaxTable version="2.0.0"><taxtable:guid type="guid">TT1</taxtable:guid><taxtable:name>No entries</taxtable:name></gnc:GncTaxTable>
<gnc:GncTaxTable version="2.0.0"><taxtable:guid type="guid">TT2</taxtable:guid><taxtable:name>Malformed</taxtable:name>
  <taxtable:entries>
    <gnc:GncTaxTableEntry><tte:acct type="guid">${INCOME}</tte:acct></gnc:GncTaxTableEntry>
    <gnc:GncTaxTableEntry><tte:amount>1/1</tte:amount></gnc:GncTaxTableEntry>
  </taxtable:entries>
</gnc:GncTaxTable>`,
    });
    expect(doc.taxTable("TT1")?.entries).toEqual([]);
    expect(doc.taxTable("TT2")?.entries).toEqual([]);
    expect(doc.taxTable("missing")).toBeUndefined();
    expect(() => doc.createTaxTable({ name: " ", entries: [] }, guid("70"))).toThrow(
      GncXmlError,
    );
    expect(doc.createTaxTable({ name: "New", entries: [] }, guid("71")).name).toBe(
      "New",
    );
    expect(() => doc.createTaxTable({ name: "New2", entries: [] }, guid("71"))).toThrow(
      /duplicate tax table/,
    );
    const updated = doc.updateTaxTable("TT1", {
      name: "Renamed",
      entries: [{ accountGuid: INCOME, amount: money(1n), type: "VALUE" }],
    });
    expect(updated.name).toBe("Renamed");
    expect(updated.entries).toHaveLength(1);
    expect(() => doc.updateTaxTable("missing", { name: "x" })).toThrow(GncXmlError);
    expect(() => doc.updateTaxTable("TT1", { name: " " })).toThrow(GncXmlError);
    expect(
      doc.updateTaxTable("TT1", {
        entries: [{ accountGuid: INCOME, amount: money(2n), type: "PERCENT" }],
      }).entries[0],
    ).toMatchObject({ type: "PERCENT", amount: money(2n) });
    doc.deleteTaxTable("missing");
    doc.deleteTaxTable("TT1");
  });
});

describe("xml-document employee, job and price coverage", () => {
  const emp1 = guid("80");
  const emp2 = guid("81");
  const emp3 = guid("82");

  it("reads and updates sparse employees, ccard variants and employee-in-use", () => {
    const doc = parsed({
      extra: `
<gnc:GncEmployee version="2.0.0"><employee:guid type="guid">${emp1}</employee:guid><employee:username>e1</employee:username><employee:ccard guid="CC1"/></gnc:GncEmployee>
<gnc:GncEmployee version="2.0.0"><employee:guid type="guid">${emp2}</employee:guid><employee:username>e2</employee:username><employee:ccard>CC2</employee:ccard></gnc:GncEmployee>
<gnc:GncEmployee version="2.0.0"><employee:guid type="guid">${emp3}</employee:guid><employee:username>e3</employee:username><employee:ccard/></gnc:GncEmployee>
<gnc:GncInvoice version="2.0.0"><invoice:guid type="guid">INV1</invoice:guid><invoice:id>I1</invoice:id><invoice:owner><owner:type>gncCustomer</owner:type><owner:id>${emp1}</owner:id></invoice:owner></gnc:GncInvoice>
<gnc:GncInvoice version="2.0.0"><invoice:guid type="guid">INV2</invoice:guid><invoice:id>I2</invoice:id></gnc:GncInvoice>`,
    });
    expect(doc.employee(emp1)).toMatchObject({
      username: "e1",
      employeeId: "",
      addressName: "",
      language: "en",
      acl: "all",
      active: true,
      workday: { num: 8n, denom: 1n },
      rate: { num: 0n, denom: 1n },
      currency: null,
      ccardGuid: "CC1",
    });
    expect(doc.employee(emp2)?.ccardGuid).toBe("CC2");
    expect(doc.employee(emp3)?.ccardGuid).toBeNull();
    expect(doc.employee("missing")).toBeUndefined();
    expect(doc.employeeInUse(emp1)).toBe(true);
    expect(doc.employeeInUse(emp3)).toBe(false);

    expect(() =>
      doc.createEmployee({ username: " ", currency: USD }, guid("83")),
    ).toThrow(GncXmlError);
    const created = doc.createEmployee({ username: "new", currency: USD }, guid("84"));
    expect(created).toMatchObject({
      username: "new",
      employeeId: "",
      active: true,
      ccardGuid: null,
    });
    expect(() =>
      doc.createEmployee({ username: "new2", currency: USD }, guid("84")),
    ).toThrow(/duplicate employee/);
    const withCard = doc.createEmployee(
      { username: "card", active: false, ccardGuid: "CC3", currency: USD },
      guid("85"),
    );
    expect(withCard).toMatchObject({ active: false, ccardGuid: "CC3" });
    expect(() => doc.updateEmployee("missing", { username: "x" })).toThrow(GncXmlError);
    expect(() => doc.updateEmployee(guid("84"), { username: " " })).toThrow(
      GncXmlError,
    );
    expect(
      doc.updateEmployee(guid("84"), {
        username: "renamed",
        employeeId: "E9",
        language: "",
        acl: "",
        active: false,
        workday: money(6n),
        rate: money(20n),
        currency: { space: "CURRENCY", id: "EUR" },
      }),
    ).toMatchObject({
      username: "renamed",
      employeeId: "E9",
      language: "en",
      acl: "all",
      active: false,
      workday: money(6n),
      rate: money(20n),
      currency: { space: "CURRENCY", id: "EUR" },
    });
    expect(
      doc.updateEmployee(guid("84"), {
        language: "fr",
        acl: "none",
        active: true,
        ccardGuid: "CC4",
      }),
    ).toMatchObject({
      language: "fr",
      acl: "none",
      active: true,
      ccardGuid: "CC4",
    });
    expect(doc.updateEmployee(guid("84"), { ccardGuid: null }).ccardGuid).toBeNull();
    expect(doc.updateEmployee(guid("84"), { ccardGuid: "CC5" }).ccardGuid).toBe("CC5");
    expect(
      doc.updateEmployee(emp1, {
        addressName: "A",
        addressLine1: "L1",
        addressLine2: "L2",
        phone: "P",
        email: "E@x",
      }),
    ).toMatchObject({
      addressName: "A",
      addressLine1: "L1",
      addressLine2: "L2",
      phone: "P",
      email: "E@x",
    });
    expect(
      doc.updateEmployee(guid("84"), {
        addressName: "B",
        phone: "Q",
      }).addressName,
    ).toBe("B");
    doc.deleteEmployee("missing");
    doc.deleteEmployee(guid("84"));
    expect(doc.employee(guid("84"))).toBeUndefined();
  });

  it("reads and updates sparse jobs, owner variants and deletes", () => {
    const doc = parsed({
      extra: `<gnc:GncJob version="2.0.0"><job:guid type="guid">${guid("90")}</job:guid><job:id>J1</job:id><job:name>No owner</job:name><job:active>0</job:active></gnc:GncJob>`,
    });
    expect(doc.job(guid("90"))).toMatchObject({
      jobNumber: "J1",
      ownerType: "",
      ownerGuid: "",
      active: false,
    });
    expect(doc.job("missing")).toBeUndefined();
    expect(() => doc.createJob({ jobNumber: "J2", name: " " }, guid("91"))).toThrow(
      GncXmlError,
    );
    expect(
      doc.createJob({ jobNumber: "J2", name: "Bare", active: false }, guid("92")),
    ).toMatchObject({ ownerType: "", ownerGuid: "", active: false });
    expect(() =>
      doc.createJob({ jobNumber: "J2b", name: "Bare2" }, guid("92")),
    ).toThrow(/duplicate job/);
    const owned = doc.createJob(
      {
        jobNumber: "J3",
        name: "Owned",
        reference: "R",
        ownerType: "gncVendor",
        ownerGuid: guid("93"),
      },
      guid("94"),
    );
    expect(owned).toMatchObject({
      ownerType: "gncVendor",
      ownerGuid: guid("93"),
      reference: "R",
    });
    expect(() => doc.updateJob("missing", { name: "x" })).toThrow(GncXmlError);
    expect(() => doc.updateJob(guid("94"), { name: " " })).toThrow(GncXmlError);
    expect(
      doc.updateJob(guid("94"), {
        jobNumber: "J4",
        name: "Renamed",
        reference: "R2",
        active: false,
      }),
    ).toMatchObject({
      jobNumber: "J4",
      name: "Renamed",
      reference: "R2",
      active: false,
    });
    expect(doc.updateJob(guid("94"), { active: true }).active).toBe(true);
    expect(
      doc.updateJob(guid("94"), {
        ownerType: "gncCustomer",
      }),
    ).toMatchObject({ ownerType: "gncCustomer", ownerGuid: guid("93") });
    expect(
      doc.updateJob(guid("94"), {
        ownerGuid: guid("95"),
      }),
    ).toMatchObject({ ownerType: "gncCustomer", ownerGuid: guid("95") });
    expect(doc.updateJob(guid("94"), { ownerGuid: "" })).toMatchObject({
      ownerType: "",
      ownerGuid: "",
    });
    expect(
      doc.updateJob(guid("94"), {
        ownerType: "gncVendor",
        ownerGuid: guid("96"),
      }).ownerType,
    ).toBe("gncVendor");
    expect(
      doc.updateJob(guid("94"), {
        ownerType: "",
        ownerGuid: guid("97"),
      }).ownerType,
    ).toBe("gncCustomer");
    expect(
      doc.updateJob(guid("90"), {
        ownerType: "gncVendor",
      }),
    ).toMatchObject({ ownerType: "", ownerGuid: "" });
    doc.deleteJob("missing");
    doc.deleteJob(guid("94"));
    expect(doc.job(guid("94"))).toBeUndefined();
  });

  it("creates and deletes prices in sparse price databases", () => {
    const doc = parsed({ commodities: "" });
    const p1 = doc.createPrice(
      {
        commodity: { space: "STOCK", id: "XYZ" },
        currency: USD,
        time: "2026-01-01 00:00:00 +0000",
        value: money(2n),
      },
      guid("100"),
    );
    expect(p1).toMatchObject({
      guid: guid("100"),
      type: "",
      source: "user:price-editor",
      value: money(2n),
    });
    const p2 = doc.createPrice(
      {
        commodity: { space: "STOCK", id: "XYZ" },
        currency: USD,
        time: "2026-01-02 00:00:00 +0000",
        type: "bid",
        value: money(3n),
      },
      guid("101"),
    );
    expect(p2.type).toBe("bid");
    doc.deletePrice("missing");
    doc.deletePrice(guid("100"));
    expect(doc.price(guid("100"))).toBeUndefined();
    expect(doc.serialize()).toContain("<gnc:pricedb");
    doc.deletePrice(guid("101"));
    expect(doc.serialize()).not.toContain("<gnc:pricedb");

    const noBookId = GncXmlDocument.parse(
      `<gnc-v2><gnc:book version="2.0.0">${accountXml(ROOT, "Root", "ROOT", null)}</gnc:book></gnc-v2>`,
    );
    const p3 = noBookId.createPrice(
      {
        commodity: { space: "STOCK", id: "ABC" },
        currency: USD,
        time: "2026-01-01",
        value: money(1n),
      },
      guid("102"),
    );
    noBookId.updatePrice(p3.guid, { time: "2026-02-01" });
    noBookId.updatePrice(p3.guid, { type: "last", value: money(4n) });
    noBookId.updatePrice(p3.guid, { type: "" });
    expect(noBookId.price(p3.guid)?.type).toBe("");
  });
});

describe("xml-document statement, customer, invoice and vendor coverage", () => {
  it("handles statement defaults, updates, deletes and unknown filters", () => {
    const doc = parsed({
      accounts: `${accountXml(ROOT, "Root", "ROOT", null)}${accountXml(BANK, "Bank", "BANK", ROOT, `<act:slots><slot><slot:key>saldima/statement/${guid("110")}</slot:key><slot:value type="frame"/></slot></act:slots>`)}`,
    });
    expect(doc.statements("unknown")).toEqual([]);
    expect(doc.statements(BANK)).toEqual([
      {
        guid: guid("110"),
        accountGuid: BANK,
        periodStart: "",
        periodEnd: "",
        beginningBalance: money(0n, 1n),
        endingBalance: money(0n, 1n),
        source: "",
        createdAt: "",
        reconciledAt: null,
      },
    ]);
    const updated = doc.updateStatement(guid("110"), {
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      beginningBalance: money(100n, 100n),
      endingBalance: money(200n, 100n),
      source: "mcp",
      reconciledAt: "2026-02-01T00:00:00Z",
    });
    expect(updated).toMatchObject({
      periodStart: "2026-01-01",
      reconciledAt: "2026-02-01T00:00:00Z",
    });
    expect(
      doc.updateStatement(guid("110"), { reconciledAt: null }).reconciledAt,
    ).toBeNull();
    doc.deleteStatement("missing");
    doc.deleteStatement(guid("110"));
    expect(doc.statements()).toEqual([]);
    const created = doc.createStatement(
      {
        accountGuid: BANK,
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        beginningBalance: money(0n),
        endingBalance: money(0n),
        source: "manual",
        createdAt: "2026-02-01",
      },
      guid("111"),
    );
    expect(created.source).toBe("manual");
  });

  it("handles customers without addresses, active flags and use checks", () => {
    const doc = parsed({
      extra: `<gnc:GncCustomer version="2.0.0"><cust:guid type="guid">${guid("120")}</cust:guid><cust:name>NoAddr</cust:name><cust:active>0</cust:active></gnc:GncCustomer>`,
    });
    expect(doc.customer(guid("120"))).toMatchObject({
      name: "NoAddr",
      customerNumber: "",
      addressName: "",
      active: false,
      notes: "",
    });
    expect(doc.customer("missing")).toBeUndefined();
    expect(
      doc.createCustomer(
        {
          name: "Minimal",
          currency: USD,
        },
        guid("121"),
      ),
    ).toMatchObject({
      name: "Minimal",
      customerNumber: "",
      active: true,
    });
    expect(() =>
      doc.createCustomer({ name: "Dup", currency: USD }, guid("121")),
    ).toThrow(/duplicate customer/);
    expect(
      doc.updateCustomer(guid("121"), {
        name: "Updated",
        customerNumber: "C1",
        notes: "n",
        active: false,
        addressName: "A",
        addressLine1: "L1",
        addressLine2: "L2",
        phone: "P",
        email: "E",
      }),
    ).toMatchObject({
      name: "Updated",
      customerNumber: "C1",
      notes: "n",
      active: false,
      addressName: "A",
      addressLine2: "L2",
    });
    expect(
      doc.updateCustomer(guid("120"), {
        phone: "555",
        addressName: "Created",
      }),
    ).toMatchObject({ phone: "555", addressName: "Created" });
    expect(() => doc.updateCustomer("missing", { name: "x" })).toThrow(GncXmlError);
    expect(doc.customerInUse(guid("121"))).toBe(false);
    doc.deleteCustomer("missing");
    doc.deleteCustomer(guid("121"));
    expect(doc.customer(guid("121"))).toBeUndefined();
  });

  it("handles malformed invoices, terms variants, entries and posting fallbacks", () => {
    const invAttr = guid("130");
    const invEmpty = guid("131");
    const invOwnerless = guid("132");
    const billGuid = guid("133");
    const doc = parsed({
      extra: `
<gnc:GncInvoice version="2.0.0">
  <invoice:guid type="guid">${invAttr}</invoice:guid><invoice:id>I-ATTR</invoice:id>
  <invoice:owner><owner:type>gncCustomer</owner:type><owner:id>${guid("134")}</owner:id></invoice:owner>
  <invoice:terms type="guid" guid="${guid("135")}">ignored</invoice:terms>
  <invoice:opened><ts:date>2026-01-01 00:00:00 +0000</ts:date></invoice:opened>
  <invoice:posted><ts:date>2026-01-02 00:00:00 +0000</ts:date></invoice:posted>
  <invoice:posttxn type="guid">${guid("136")}</invoice:posttxn>
  <invoice:postacc type="guid">${guid("137")}</invoice:postacc>
  <invoice:postlot type="guid">${guid("138")}</invoice:postlot>
</gnc:GncInvoice>
<gnc:GncInvoice version="2.0.0">
  <invoice:guid type="guid">${invEmpty}</invoice:guid><invoice:id>I-EMPTY</invoice:id>
  <invoice:owner><owner:type>gncCustomer</owner:type><owner:id>${guid("134")}</owner:id></invoice:owner>
  <invoice:terms type="guid"/>
</gnc:GncInvoice>
<gnc:GncInvoice version="2.0.0">
  <invoice:guid type="guid">${invOwnerless}</invoice:guid><invoice:id>I-NOOWNER</invoice:id>
</gnc:GncInvoice>
<gnc:GncInvoice version="2.0.0">
  <invoice:guid type="guid">${billGuid}</invoice:guid><invoice:id>B-NOOWNER</invoice:id>
  <invoice:owner><owner:type>gncVendor</owner:type></invoice:owner>
</gnc:GncInvoice>
<gnc:GncInvoice version="2.0.0">
  <invoice:guid type="guid">${guid("139")}</invoice:guid><invoice:id>I-VENDOR</invoice:id>
  <invoice:owner><owner:type>gncVendor</owner:type><owner:id>${guid("140")}</owner:id></invoice:owner>
</gnc:GncInvoice>
<gnc:GncInvoice version="2.0.0">
  <invoice:guid type="guid">${guid("141")}</invoice:guid><invoice:id>B-ATTR</invoice:id>
  <invoice:owner><owner:type>gncVendor</owner:type><owner:id>${guid("142")}</owner:id></invoice:owner>
  <invoice:terms type="guid" guid="${guid("143")}">ignored</invoice:terms>
  <invoice:posted><ts:date>2026-01-02 00:00:00 +0000</ts:date></invoice:posted>
</gnc:GncInvoice>
<gnc:GncInvoice version="2.0.0">
  <invoice:guid type="guid">${guid("144")}</invoice:guid><invoice:id>B-EMPTYTERMS</invoice:id>
  <invoice:owner><owner:type>gncVendor</owner:type><owner:id>${guid("142")}</owner:id></invoice:owner>
  <invoice:terms type="guid"/>
</gnc:GncInvoice>
<gnc:GncEntry version="2.0.0"><entry:guid type="guid">${guid("150")}</entry:guid><entry:invoice type="guid">${invAttr}</entry:invoice><entry:i-acct type="guid">${INCOME}</entry:i-acct><entry:date><ts:date>2026-01-01</ts:date></entry:date><entry:qty>1/1</entry:qty><entry:i-price>10/1</entry:i-price></gnc:GncEntry>
<gnc:GncEntry version="2.0.0"><entry:guid type="guid">${guid("151")}</entry:guid><entry:invoice type="guid">${invAttr}</entry:invoice><entry:i-acct type="guid">${INCOME}</entry:i-acct><entry:date><ts:date>2026-01-01</ts:date></entry:date><entry:qty>1/1</entry:qty><entry:i-price>5/1</entry:i-price></gnc:GncEntry>
<gnc:GncEntry version="2.0.0"><entry:guid type="guid">${guid("152")}</entry:guid><entry:invoice type="guid">${invAttr}</entry:invoice><entry:date><ts:date>2026-01-01</ts:date></entry:date></gnc:GncEntry>
<gnc:GncEntry version="2.0.0"><entry:guid type="guid">${guid("153")}</entry:guid><entry:bill type="guid">${billGuid}</entry:bill><entry:b-acct type="guid">${INCOME}</entry:b-acct><entry:date><ts:date>2026-01-01</ts:date></entry:date><entry:qty>1/1</entry:qty><entry:b-price>7/1</entry:b-price></gnc:GncEntry>
<gnc:GncEntry version="2.0.0"><entry:guid type="guid">${guid("154")}</entry:guid><entry:bill type="guid">${billGuid}</entry:bill><entry:b-acct type="guid">${INCOME}</entry:b-acct><entry:date><ts:date>2026-01-01</ts:date></entry:date><entry:qty>1/1</entry:qty><entry:b-price>3/1</entry:b-price></gnc:GncEntry>
<gnc:GncEntry version="2.0.0"><entry:guid type="guid">${guid("155")}</entry:guid><entry:bill type="guid">${billGuid}</entry:bill><entry:date><ts:date>2026-01-01</ts:date></entry:date></gnc:GncEntry>`,
    });
    expect(doc.invoice(invAttr)).toMatchObject({
      termsGuid: guid("135"),
      datePosted: "2026-01-02 00:00:00 +0000",
      postedTransactionGuid: guid("136"),
      receivableAccountGuid: guid("137"),
      postLotGuid: guid("138"),
    });
    expect(doc.invoice(invEmpty)?.termsGuid).toBeNull();
    expect(doc.invoice(invOwnerless)).toMatchObject({
      customerGuid: "",
      datePosted: null,
      termsGuid: null,
      notes: "",
      active: true,
    });
    expect(doc.invoice(guid("139"))).toBeUndefined();
    expect(doc.invoices().some((invoice) => invoice.guid === guid("139"))).toBe(false);
    expect(doc.invoiceEntries(invAttr).map((entry) => entry.guid)).toEqual([
      guid("150"),
      guid("151"),
    ]);
    expect(doc.invoiceEntries(invAttr)[0]?.guid).toBe(guid("150"));

    expect(doc.bill(billGuid)).toMatchObject({
      vendorGuid: "",
      datePosted: null,
      payableAccountGuid: null,
      termsGuid: null,
      billingId: "",
    });
    expect(doc.bill(guid("141"))?.termsGuid).toBe(guid("143"));
    expect(doc.bill(guid("144"))?.termsGuid).toBeNull();
    expect(doc.bill(invAttr)).toBeUndefined();
    expect(doc.bills().some((bill) => bill.guid === invAttr)).toBe(false);
    expect(doc.billEntries(billGuid).map((entry) => entry.guid)).toEqual([
      guid("153"),
      guid("154"),
    ]);

    // Creation with optional fields both present and absent.
    expect(
      doc.createInvoice(
        {
          customerGuid: guid("134"),
          invoiceNumber: "INV-NEW",
          dateOpened: "2026-01-01",
          currency: USD,
        },
        guid("160"),
      ),
    ).toMatchObject({ termsGuid: null, billingId: "" });
    expect(
      doc.createInvoice(
        {
          customerGuid: guid("134"),
          invoiceNumber: "INV-NEW2",
          dateOpened: "2026-01-01",
          currency: USD,
          termsGuid: guid("161"),
          billingId: "PO",
        },
        guid("162"),
      ),
    ).toMatchObject({
      termsGuid: guid("161"),
      billingId: "PO",
    });
    expect(() =>
      doc.createInvoice(
        {
          customerGuid: guid("134"),
          invoiceNumber: "DUP",
          dateOpened: "2026-01-01",
          currency: USD,
        },
        guid("162"),
      ),
    ).toThrow(/duplicate invoice/);
    expect(
      doc.createBill(
        {
          vendorGuid: guid("142"),
          billNumber: "BILL-NEW",
          dateOpened: "2026-01-01",
          currency: USD,
        },
        guid("163"),
      ),
    ).toMatchObject({ termsGuid: null, billingId: "" });
    expect(
      doc.createBill(
        {
          vendorGuid: guid("142"),
          billNumber: "BILL-NEW2",
          dateOpened: "2026-01-01",
          currency: USD,
          termsGuid: guid("164"),
          billingId: "REF",
        },
        guid("165"),
      ),
    ).toMatchObject({
      termsGuid: guid("164"),
      billingId: "REF",
    });
    expect(() =>
      doc.createBill(
        {
          vendorGuid: guid("142"),
          billNumber: "DUP",
          dateOpened: "2026-01-01",
          currency: USD,
        },
        guid("165"),
      ),
    ).toThrow(/duplicate bill/);

    const invoice = doc.invoice(invAttr);
    expect(invoice?.guid).toBe(invAttr);
    doc.markInvoicePosted(guid("162"), "2026-01-05", guid("170"), BANK, {
      lotGuid: guid("171"),
    });
    expect(doc.invoice(guid("162"))?.postLotGuid).toBe(guid("171"));
    expect(doc.invoice(guid("162"))?.receivableAccountGuid).toBe(BANK);
    expect(() =>
      doc.markInvoicePosted("missing", "2026-01-05", guid("172"), BANK),
    ).toThrow(GncXmlError);
    doc.markBillPosted(guid("165"), "2026-01-05", guid("173"), BANK, {
      lotGuid: guid("174"),
    });
    expect(doc.bill(guid("165"))?.postLotGuid).toBe(guid("174"));
    expect(() =>
      doc.markBillPosted("missing", "2026-01-05", guid("175"), BANK),
    ).toThrow(GncXmlError);

    doc.deleteInvoiceEntry("missing");
    doc.deleteInvoiceEntry(guid("150"));
    doc.deleteInvoice("missing");
    doc.deleteBillEntry("missing");
    doc.deleteBillEntry(guid("153"));
    doc.deleteBill("missing");
    expect(() => doc.deleteBill(invAttr)).toThrow(/unpost/);
    expect(doc.invoice(invAttr)?.guid).toBe(invAttr);
    doc.deleteBill(invOwnerless);
    expect(doc.invoice(invOwnerless)).toBeUndefined();
  });

  it("handles vendor sparse reads, updates, in-use checks and bill entries", () => {
    const vendorGuid = guid("180");
    const doc = parsed({
      extra: `<gnc:GncVendor version="2.0.0"><vendor:guid type="guid">${vendorGuid}</vendor:guid><vendor:name>NoAddr</vendor:name><vendor:active>0</vendor:active><vendor:terms type="guid">${guid("181")}</vendor:terms></gnc:GncVendor>`,
    });
    expect(doc.vendor(vendorGuid)).toMatchObject({
      name: "NoAddr",
      vendorNumber: "",
      addressLine1: "",
      active: false,
      notes: "",
    });
    expect(doc.vendor("missing")).toBeUndefined();
    expect(
      doc.createVendor({ name: "Minimal", currency: USD }, guid("182")),
    ).toMatchObject({
      name: "Minimal",
      vendorNumber: "",
      active: true,
    });
    expect(() => doc.createVendor({ name: "Dup", currency: USD }, guid("182"))).toThrow(
      /duplicate vendor/,
    );
    expect(
      doc.updateVendor(guid("182"), {
        name: "Renamed",
        vendorNumber: "V1",
        addressLine1: "L1",
        phone: "P",
        email: "E",
        notes: "n",
        active: false,
      }),
    ).toMatchObject({
      name: "Renamed",
      vendorNumber: "V1",
      addressLine1: "L1",
      phone: "P",
      email: "E",
      notes: "n",
      active: false,
    });
    expect(
      doc.updateVendor(vendorGuid, {
        addressLine1: "Created",
      }).addressLine1,
    ).toBe("Created");
    expect(() => doc.updateVendor("missing", { name: "x" })).toThrow(GncXmlError);
    expect(doc.vendorInUse(vendorGuid)).toBe(false);
    doc.createBill(
      {
        vendorGuid,
        billNumber: "B",
        dateOpened: "2026-01-01",
        currency: USD,
      },
      guid("183"),
    );
    expect(doc.vendorInUse(vendorGuid)).toBe(true);
    expect(doc.vendorInUse(guid("182"))).toBe(false);
    doc.deleteVendor("missing");
    doc.deleteVendor(guid("182"));
    expect(doc.vendor(guid("182"))).toBeUndefined();
  });
});
