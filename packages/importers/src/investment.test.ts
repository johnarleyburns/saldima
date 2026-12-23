// SPDX-License-Identifier: AGPL-3.0-only

import { equalsMoney, formatMoney, money } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  decodeInvestmentRows,
  detectInvestmentImportSource,
  encodeInvestmentRows,
  type InvestmentImportRow,
  investmentSecurityKey,
  parseInvestmentFile,
  parseInvestmentOfx,
  parseInvestmentQif,
  planInvestmentImport,
} from "./investment.ts";
import { serializeQif } from "./qif.ts";

const QIF_INVESTMENT = `!Type:Invst
D01/15/2024
NBuy
YACME
I10.00
Q10
T-100.00
O9.00
PBroker
MBuy shares
^
D02/20/2024
NSell
YACME
I12.00
Q2
T24.00
O1.00
PSale
^
D03/01/2024
NDiv
YACME
T5.00
LInterest
^
D03/15/2024
NReinvDiv
YACME
I10.00
Q0.5
T5.00
^
D04/01/2024
NStkSplit
YACME
Q20
^
D05/01/2024
NShrsIn
YACME
I10.00
Q5
T50.00
L[Opening]
^
`;

const OFX_INVESTMENT = `OFXHEADER:100
<OFX><INVSTMTMSGSRSV1><INVSTMTTRNRS><INVSTMTRS><INVTRANLIST>
<BUYMF><INVTRAN><FITID>b1<DTTRADE>20240115120000<MEMO>Buy fund</INVTRAN>
<SECID><UNIQUEID>ACME</UNIQUEID><UNIQUEIDTYPE>TICKER</UNIQUEIDTYPE></SECID>
<INVBUY><UNITS>10<UNITPRICE>10.00<TOTAL>-100.00<COMMISSION>2.00</COMMISSION></INVBUY>
</BUYMF>
<SELLMF><INVTRAN><FITID>s1<DTTRADE>20240220</DTTRADE></INVTRAN>
<SECID><UNIQUEID>ACME</UNIQUEID></SECID>
<INVSELL><UNITS>-2<UNITPRICE>12.00<TOTAL>24.00<COMMISSION>1.00</COMMISSION></INVSELL>
</SELLMF>
<INCOME><INVTRAN><FITID>d1<DTTRADE>20240301</DTTRADE></INVTRAN>
<SECID><UNIQUEID>ACME</UNIQUEID></SECID>
<INCOMETYPE>DIV</INCOMETYPE><TOTAL>5.00</TOTAL>
</INCOME>
<SPLIT><INVTRAN><FITID>sp1<DTTRADE>20240401</DTTRADE></INVTRAN>
<SECID><UNIQUEID>ACME</UNIQUEID></SECID>
<NUMERATOR>2</NUMERATOR><DENOMINATOR>1</DENOMINATOR>
</SPLIT>
<INVBANKTRAN><STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20240501<TRNAMT>100.00<FITID>c1<NAME>Cash sweep</STMTTRN></INVBANKTRAN>
</INVTRANLIST></INVSTMTRS></INVSTMTTRNRS></INVSTMTMSGSRSV1></OFX>`;

const mapping = {
  cashAccountGuid: "cash",
  securityAccounts: { acme: "stock" },
  categoryAccounts: {
    Interest: "income-int",
    Commission: "exp-fee",
    Opening: "equity-open",
  },
  defaultAccountGuid: "income-default",
  capitalizeFees: false,
};

function moneyText(value: { num: bigint; denom: bigint }): string {
  return formatMoney(value, 100n);
}

describe("investment QIF / OFX import", () => {
  it("parses QIF investment actions, quantities, prices, commissions and splits", () => {
    const result = parseInvestmentFile("brokerage.qif", QIF_INVESTMENT);
    expect(result.source).toBe("qif-investment");
    expect(result.rows).toHaveLength(6);
    expect(result.rows[0]).toMatchObject({
      date: "2024-01-15",
      action: "buy",
      symbol: "ACME",
      payee: "Broker",
      memo: "Buy shares",
    });
    expect(moneyText(result.rows[0]!.amount)).toBe("100.00");
    expect(moneyText(result.rows[0]!.quantity)).toBe("10.00");
    expect(moneyText(result.rows[0]!.price!)).toBe("10.00");
    expect(moneyText(result.rows[0]!.commission)).toBe("9.00");
    expect(result.rows[2]).toMatchObject({ action: "dividend", category: "Interest" });
    expect(result.rows[3]?.action).toBe("reinvest-dividend");
    expect(result.rows[4]?.action).toBe("stock-split");
    expect(equalsMoney(result.rows[4]!.ratio!, money(2n))).toBe(true);
    expect(result.rows[5]?.action).toBe("transfer-in");
    expect(result.rows[5]?.category).toBe("[Opening]");
    expect(investmentSecurityKey(result.rows[0]!)).toBe("acme");
  });

  it("rejects bank QIF as investment and preserves the bank parser's rejection", () => {
    expect(() => parseInvestmentFile("bank.qif", serializeQif([]))).toThrow(
      /No investment QIF|No usable investment/i,
    );
    expect(() => parseInvestmentQif("!Type:Bank\nD01/01/2024\nT1\n^\n")).toThrow(
      /No investment QIF/i,
    );
  });

  it("parses OFX investment transactions including reinvest/income/split/cash entries", () => {
    const result = parseInvestmentOfx(OFX_INVESTMENT);
    expect(result.source).toBe("ofx-investment");
    expect(result.rows).toHaveLength(5);
    expect(result.rows[0]).toMatchObject({
      date: "2024-01-15",
      action: "buy",
      symbol: "ACME",
      memo: "Buy fund",
      reference: "b1",
    });
    expect(moneyText(result.rows[0]!.commission)).toBe("2.00");
    expect(result.rows[1]).toMatchObject({ action: "sell", date: "2024-02-20" });
    expect(moneyText(result.rows[1]!.quantity)).toBe("2.00");
    expect(result.rows[2]).toMatchObject({
      action: "dividend",
      category: "Dividend",
    });
    expect(equalsMoney(result.rows[2]!.amount, money(5n))).toBe(true);
    expect(equalsMoney(result.rows[3]!.ratio!, money(2n))).toBe(true);
    expect(result.rows[4]).toMatchObject({
      action: "cash-in",
      category: "Cash Transfer",
    });
    expect(equalsMoney(result.rows[4]!.amount, money(100n))).toBe(true);
  });

  it("plans balanced buy/sell/dividend/reinvest/split/transfer transactions", () => {
    const qifRows = parseInvestmentQif(QIF_INVESTMENT).rows;
    const planned = planInvestmentImport(qifRows, mapping, {
      existingSharesByAccount: { stock: money(0n) },
    });
    expect(planned).toHaveLength(6);
    const buy = planned[0]!;
    expect(buy.description).toBe("Broker");
    expect(
      buy.splits.map((split) => [split.accountGuid, moneyText(split.value)]),
    ).toEqual([
      ["stock", "91.00"],
      ["exp-fee", "9.00"],
      ["cash", "-100.00"],
    ]);
    expect(moneyText(buy.splits[0]!.quantity!)).toBe("10.00");
    const sell = planned[1]!;
    expect(
      sell.splits.map((split) => [split.accountGuid, moneyText(split.value)]),
    ).toEqual([
      ["stock", "-25.00"],
      ["exp-fee", "1.00"],
      ["cash", "24.00"],
    ]);
    const dividend = planned[2]!;
    expect(
      dividend.splits.map((split) => [split.accountGuid, moneyText(split.value)]),
    ).toEqual([
      ["cash", "5.00"],
      ["income-int", "-5.00"],
    ]);
    const reinvest = planned[3]!;
    expect(reinvest.splits[0]?.accountGuid).toBe("stock");
    expect(equalsMoney(reinvest.splits[0]!.quantity!, money(1n, 2n))).toBe(true);
    const split = planned[4]!;
    expect(split.allowSingleZeroSplit).toBe(true);
    expect(split.splits).toHaveLength(1);
    expect(split.splits[0]).toMatchObject({
      accountGuid: "stock",
      splitType: "stock-split",
    });
    // After buy 10 - sell 2 + reinvest 0.5 = 8.5 shares, a 2:1 split adds 8.5.
    expect(equalsMoney(split.splits[0]!.quantity!, money(17n, 2n))).toBe(true);
    const transfer = planned[5]!;
    expect(transfer.splits.map((s) => [s.accountGuid, moneyText(s.value)])).toEqual([
      ["stock", "50.00"],
      ["income-default", "-50.00"],
    ]);
    for (const tx of planned) {
      const total = tx.splits.reduce(
        (sum, s) => ({
          num: sum.num * s.value.denom + s.value.num * sum.denom,
          denom: sum.denom * s.value.denom,
        }),
        { num: 0n, denom: 1n },
      );
      expect(total.num).toBe(0n);
    }
  });

  it("encodes and decodes staged investment rows exactly", () => {
    const rows = parseInvestmentQif(QIF_INVESTMENT).rows;
    const decoded = decodeInvestmentRows(encodeInvestmentRows(rows));
    expect(decoded).toEqual(rows);
  });

  it("rejects unknown security account mapping instead of silently misposting", () => {
    const rows = parseInvestmentOfx(OFX_INVESTMENT).rows;
    expect(() =>
      planInvestmentImport(rows, { ...mapping, securityAccounts: {} }),
    ).toThrow(/no account mapped/);
  });
});

function invRow(overrides: Partial<InvestmentImportRow> = {}): InvestmentImportRow {
  return {
    date: "2026-01-05",
    action: "buy",
    actionLabel: "",
    symbol: "AAA",
    securityName: "Alpha",
    payee: "",
    memo: "",
    reference: "",
    category: "",
    amount: money(0n),
    quantity: money(0n),
    price: null,
    commission: money(0n),
    ratio: null,
    ...overrides,
  };
}

describe("investment import edge coverage", () => {
  it("covers all QIF investment actions, warnings and section switching", () => {
    const qif = `!Type:Bank
D01/01/2026
T100
^
!Type:Port
Dbad
NBuy
YAAA
I10
Q1
T10
^
D01/02/2026
NUnknownX
YAAA
^
D01/03/2026
NSell
YAAA
I-10
Q2
U20
L[Broker]
$20
^
D01/04/2026
NDiv
YAAA
Ibad
Tbad
LDiv
^
D01/05/2026
NSell
Q2
^
D01/06/2026
NSell
YAAA
I10
Q2
^
D01/07/2026
NInt
YAAA
T5
^
D01/08/2026
NReinvInt
YAAA
T2
Q1
I2
^
D01/09/2026
NCGLong
YAAA
T3
^
D01/10/2026
NRtrnCap
YAAA
T4
^
D01/11/2026
NMiscExp
YAAA
T1
^
D01/12/2026
NMiscInc
YAAA
T2
^
D01/13/2026
NXIn
YAAA
Q1
T5
L[Opening]
^
D01/14/2026
NXOut
YAAA
Q1
T5
L[Opening]
^
D01/15/2026
NStkSplit
YAAA
Q15
^
D01/16/2026
YAAA
T1
^
`;
    const result = parseInvestmentQif(qif);
    expect(result.source).toBe("qif-investment");
    expect(result.rows.length).toBe(12);
    expect(result.warnings.join(" ")).toContain("ignored stray split amount");
    expect(result.warnings.join(" ")).toContain("invalid date");
    expect(result.warnings.join(" ")).toContain("unrecognised investment action");
    expect(result.warnings.join(" ")).toContain("invalid decimal");
    expect(result.warnings.join(" ")).toContain("missing security name");
    expect(result.rows.find((row) => row.action === "sell")?.amount).toMatchObject(
      money(20n),
    );
    expect(
      equalsMoney(
        result.rows.find((row) => row.action === "stock-split")?.ratio ?? money(0n),
        money(3n, 2n),
      ),
    ).toBe(true);
    expect(
      result.rows.find((row) => row.memo === "" && row.action === "reinvest-dividend")
        ?.category,
    ).toBe("Reinvest Dividend");
    expect(investmentSecurityKey({ symbol: "", securityName: " Alpha " })).toBe(
      "alpha",
    );
    expect(parseInvestmentFile("brokerage.qif", qif).rows.length).toBe(12);
  });

  it("rejects empty investment QIF and unknown files clearly", () => {
    expect(() => parseInvestmentQif("!Type:Invst\n")).toThrow(
      /No usable investment QIF/,
    );
    expect(() => parseInvestmentQif("not a qif")).toThrow(/No investment QIF/);
    expect(() => parseInvestmentFile("x.csv", "hello")).toThrow(
      /No investment QIF or OFX/,
    );
  });

  it("parses every OFX investment family and malformed rows with warnings", () => {
    const ofx = `<OFX><INVSTMTRS><INVTRANLIST>
<REINVEST><INVTRAN><FITID>r1<DTTRADE>20260101</INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><INCOMETYPE>INT</INCOMETYPE><TOTAL>1</TOTAL></REINVEST>
<REINVEST><INVTRAN><FITID>r2<DTTRADE>20260101</INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><INCOMETYPE>CG</INCOMETYPE><TOTAL>1</TOTAL></REINVEST>
<REINVEST><INVTRAN><FITID>r3<DTTRADE>20260101</INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><INCOMETYPE>DIV</INCOMETYPE><TOTAL>1</TOTAL></REINVEST>
<INCOME><INVTRAN><FITID>i1<DTSELL>20260102</INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><INCOMETYPE>INT</INCOMETYPE><TOTAL>2</TOTAL></INCOME>
<INCOME><INVTRAN><FITID>i2<DTSETTLE>20260102</DTSETTLE></INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><INCOMETYPE>CG</INCOMETYPE><TOTAL>2</TOTAL></INCOME>
<INCOME><INVTRAN><FITID>i3<DTPOSTED>20260102</DTPOSTED></INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><INCOMETYPE>DIV</INCOMETYPE><TOTAL>2</TOTAL></INCOME>
<TRANSFER><INVTRAN><FITID>t1<DTACCTUP>20260103</DTACCTUP></INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><TFERACTION>OUT<TOTAL>10</TOTAL><UNITS>2<UNITPRICE>5</UNITPRICE></TRANSFER>
<TRANSFER><INVTRAN><FITID>t2<DTTRADE>20260103</DTTRADE></INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><TFERACTION>IN<UNITS>1<UNITPRICE>5</UNITPRICE></TRANSFER>
<SPLIT><INVTRAN><FITID>sp1<DTSETTLE>20260104</DTSETTLE></INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><NUMERATOR>3</NUMERATOR><DENOMINATOR>2</DENOMINATOR><NAME>SplitCo</NAME><CHECKNUM>chk-split</CHECKNUM></SPLIT>
<SPLIT><INVTRAN><FITID>sp2<DTTRADE>20260104</DTTRADE></INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><NUMERATOR>0</NUMERATOR><DENOMINATOR>2</DENOMINATOR></SPLIT>
<SPLIT><INVTRAN><FITID>sp3<DTTRADE>20260104</DTTRADE></INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><NUMERATOR>2</NUMERATOR><DENOMINATOR>0</DENOMINATOR></SPLIT>
<INVBANKTRAN><STMTTRN><DTPOSTED>20260105<TRNAMT>-25<FITID>c1<PAYEE>Card</PAYEE></STMTTRN></INVBANKTRAN>
<INVBANKTRAN><STMTTRN><DTPOSTED>20260106<TRNAMT>10<CHECKNUM>chk-bank</CHECKNUM><NAME>Bank</NAME></STMTTRN></INVBANKTRAN>
<INVBANKTRAN><STMTTRN><DTPOSTED>20260106<TRNAMT>bad</TRNAMT></STMTTRN></INVBANKTRAN>
<JRNLFUND><INVTRAN><FITID>j1<DTTRADE>20260107</DTTRADE></INVTRAN><TRNAMT>7</TRNAMT></JRNLFUND>
<MARGININTEREST><INVTRAN><FITID>m1<DTTRADE>20260108</DTTRADE></INVTRAN><TOTAL>4</TOTAL></MARGININTEREST>
<JRNLSEC><INVTRAN><FITID>js1<DTTRADE>20260108</DTTRADE></INVTRAN></JRNLSEC>
<BUYMF><INVTRAN><FITID>b1</FITID></INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><INVBUY><UNITS>2</UNITS><UNITPRICE>10</UNITPRICE><TOTAL>0</TOTAL></INVBUY></BUYMF>
<BUYSTOCK><INVTRAN><FITID>b2<DTTRADE>20260109</DTTRADE></INVTRAN><INVBUY><UNITS>2</UNITS><UNITPRICE>10</UNITPRICE><TOTAL>0</TOTAL></INVBUY></BUYSTOCK>
<BUYSTOCK><INVTRAN><FITID>b3<DTTRADE>20260110</DTTRADE></INVTRAN><SECID><TICKER>AAA</TICKER><SECNAME>Alpha Fund</SECNAME></SECID><INVBUY><UNITS>2</UNITS><UNITPRICE>10</UNITPRICE><TOTAL>0</TOTAL></INVBUY></BUYSTOCK>
<BUYMF><INVTRAN><FITID>b4<DTTRADE>20260110</DTTRADE></INVTRAN><SECID><UNIQUEID>AAA</UNIQUEID></SECID><INVBUY><UNITS>0</UNITS><UNITPRICE>0</UNITPRICE><TOTAL>0</TOTAL></INVBUY></BUYMF>
<SELLSTOCK><INVTRAN><DTSELL>20260111</DTSELL><CHECKNUM>chk-sell</CHECKNUM></INVTRAN><SECID><UNIQUEID>BBB</UNIQUEID><SECNAME>Beta</SECNAME></SECID><UNITS>-1<UNITPRICE>5<COMMISSION>1<FEES>0.5<MEMO>sell memo<NAME>Broker</SELLSTOCK>
<SELLSTOCK><INVTRAN><FITID>s2<DTTRADE>20260112</DTTRADE></INVTRAN><SECID><UNIQUEID>BBB</UNIQUEID></SECID><UNITS>-1<UNITPRICE>5<TOTAL>5</TOTAL><COMMISSION>0.5</COMMISSION><FEES>0.5</FEES><PAYEE>Broker2</PAYEE></SELLSTOCK>
</INVTRANLIST></INVSTMTRS></OFX>`;
    expect(detectInvestmentImportSource("broker.ofx", ofx)).toBe("ofx-investment");
    const result = parseInvestmentOfx(ofx);
    expect(result.source).toBe("ofx-investment");
    expect(result.rows).toHaveLength(17);
    expect(result.rows.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        "reinvest-dividend",
        "interest",
        "capital-gain",
        "dividend",
        "transfer-out",
        "transfer-in",
        "stock-split",
        "cash-out",
        "cash-in",
        "fee",
        "buy",
        "sell",
      ]),
    );
    expect(result.rows.find((row) => row.action === "stock-split")?.ratio).toEqual(
      money(3n, 2n),
    );
    expect(result.warnings.join(" ")).toContain("journal security entry not supported");
    expect(result.warnings.join(" ")).toContain("invalid split ratio");
    expect(result.warnings.join(" ")).toContain("invalid cash amount");
    expect(result.warnings.join(" ")).toContain("invalid date");
    expect(result.warnings.join(" ")).toContain("missing security id");
    expect(parseInvestmentFile("broker.ofx", ofx).source).toBe("ofx-investment");
    expect(() => parseInvestmentOfx("<OFX></OFX>")).toThrow(/No investment OFX/);
  });

  it("plans every investment action with and without memo and capitalized fees", () => {
    const mapping = {
      cashAccountGuid: "cash",
      securityAccounts: { aaa: "stock" },
      categoryAccounts: {
        Dividend: "inc-div",
        Interest: "inc-int",
        "Capital Gain": "inc-cg",
        "Return of Capital": "inc-roc",
        "Reinvest Dividend": "inc-reinv",
        Transfer: "equity-transfer",
        Commission: "exp-fee",
        "Cash Transfer": "exp-cash",
      },
      defaultAccountGuid: "income-default",
      capitalizeFees: false,
    };
    for (const memo of ["note", ""]) {
      const rows: InvestmentImportRow[] = [
        invRow({
          action: "buy",
          actionLabel: "Buy",
          amount: money(100n),
          quantity: money(10n),
          price: money(10n),
          commission: money(2n),
          memo,
        }),
        invRow({
          date: "2026-01-06",
          action: "sell",
          actionLabel: "Sell",
          amount: money(90n),
          quantity: money(5n),
          price: money(18n),
          commission: money(1n),
          memo,
        }),
        invRow({
          action: "dividend",
          actionLabel: "Dividend",
          amount: money(5n),
          memo,
        }),
        invRow({
          action: "interest",
          actionLabel: "Interest",
          amount: money(3n),
          memo,
        }),
        invRow({
          action: "capital-gain",
          actionLabel: "Capital Gain",
          amount: money(2n),
          memo,
        }),
        invRow({
          action: "return-of-capital",
          actionLabel: "Return of Capital",
          amount: money(1n),
          memo,
        }),
        invRow({
          action: "reinvest-dividend",
          actionLabel: "Reinvest",
          amount: money(4n),
          quantity: money(1n),
          memo,
        }),
        invRow({
          action: "transfer-in",
          actionLabel: "Transfer In",
          amount: money(10n),
          quantity: money(1n),
          category: "Transfer",
          memo,
        }),
        invRow({
          action: "transfer-out",
          actionLabel: "Transfer Out",
          amount: money(10n),
          quantity: money(1n),
          memo,
        }),
        invRow({ action: "fee", actionLabel: "Fee", amount: money(1n), memo }),
        invRow({
          action: "cash-out",
          actionLabel: "Cash Out",
          amount: money(2n),
          memo,
        }),
        invRow({ action: "cash-in", actionLabel: "Cash In", amount: money(3n), memo }),
        invRow({ action: "income", actionLabel: "Income", amount: money(1n), memo }),
        invRow({
          action: "stock-split",
          actionLabel: "Split",
          quantity: money(0n),
          ratio: money(2n),
          memo,
        }),
      ];
      const planned = planInvestmentImport(rows, mapping, {
        existingSharesByAccount: { stock: money(2n) },
      });
      expect(planned).toHaveLength(14);
      for (const tx of planned) {
        const total = tx.splits.reduce(
          (sum, split) => addMoneyForTest(sum, split.value),
          { num: 0n, denom: 1n },
        );
        expect(total.num).toBe(0n);
      }
      const capitalized = planInvestmentImport(rows.slice(0, 2), {
        ...mapping,
        capitalizeFees: true,
      });
      expect(capitalized).toHaveLength(2);
      expect(capitalized[0]?.splits).toHaveLength(2);
      expect(capitalized[1]?.splits).toHaveLength(2);
      const noCommission = planInvestmentImport(
        [
          invRow({
            action: "buy",
            amount: money(10n),
            quantity: money(1n),
            commission: money(0n),
            memo,
          }),
          invRow({
            action: "sell",
            amount: money(10n),
            quantity: money(1n),
            commission: money(0n),
            memo,
          }),
        ],
        mapping,
      );
      expect(noCommission).toHaveLength(2);
    }
  });

  it("uses quantity*price fallbacks, skips zero actions and reports invalid plans", () => {
    const mapping = {
      cashAccountGuid: "cash",
      securityAccounts: { aaa: "stock" },
      categoryAccounts: {},
      defaultAccountGuid: "income-default",
    };
    const fallbackPlanned = planInvestmentImport(
      [
        invRow({
          action: "buy",
          amount: money(0n),
          quantity: money(1n),
          price: money(10n),
        }),
        invRow({
          action: "sell",
          amount: money(0n),
          quantity: money(1n),
          price: money(10n),
          symbol: "",
          securityName: "AAA",
          payee: "",
        }),
        invRow({ action: "dividend", amount: money(0n) }),
        invRow({ action: "fee", amount: money(0n) }),
        invRow({ action: "cash-out", amount: money(0n) }),
        invRow({
          action: "transfer-in",
          amount: money(0n),
          quantity: money(1n),
          price: money(10n),
        }),
        invRow({
          action: "transfer-out",
          amount: money(0n),
          quantity: money(1n),
          price: money(10n),
        }),
        invRow({
          action: "buy",
          amount: money(0n),
          quantity: money(1n),
          price: null,
          memo: "",
        }),
        invRow({
          action: "sell",
          amount: money(0n),
          quantity: money(1n),
          price: null,
        }),
        invRow({
          action: "reinvest-dividend",
          amount: money(0n),
          quantity: money(0n),
        }),
        invRow({
          action: "dividend",
          actionLabel: "",
          symbol: "",
          securityName: "",
          amount: money(1n),
        }),
        invRow({ action: "stock-split", ratio: money(1n) }),
      ],
      mapping,
    );
    // Zero dividends/fees/cash-out are skipped; the stock split with no
    // shares held is skipped as a no-op.
    expect(fallbackPlanned).toHaveLength(8);
    expect(fallbackPlanned.some((tx) => tx.description === "dividend")).toBe(true);
    expect(() =>
      planInvestmentImport([invRow({ action: "buy", quantity: money(0n) })], mapping),
    ).toThrow(/needs a share quantity/);
    expect(() =>
      planInvestmentImport([invRow({ action: "sell", quantity: money(0n) })], mapping),
    ).toThrow(/needs a share quantity/);
    expect(() =>
      planInvestmentImport(
        [invRow({ action: "transfer-in", quantity: money(0n) })],
        mapping,
      ),
    ).toThrow(/needs a share quantity/);
    expect(() =>
      planInvestmentImport(
        [invRow({ action: "transfer-out", quantity: money(0n) })],
        mapping,
      ),
    ).toThrow(/needs a share quantity/);
    expect(() =>
      planInvestmentImport([invRow({ action: "stock-split", ratio: null })], mapping),
    ).toThrow(/no ratio/);
    expect(() =>
      planInvestmentImport(
        [invRow({ action: "stock-split", ratio: money(0n) })],
        mapping,
      ),
    ).toThrow(/no ratio/);
    expect(() =>
      planInvestmentImport(
        [invRow({ action: "stock-split", ratio: money(2n) })],
        mapping,
      ),
    ).not.toThrow();
    expect(() =>
      planInvestmentImport(
        [
          invRow({
            action: "buy",
            quantity: money(1n),
            symbol: "MISSING",
            securityName: "Missing",
          }),
        ],
        mapping,
      ),
    ).toThrow(/no account mapped/);
  });

  it("rejects malformed staged investment payloads", () => {
    expect(() => decodeInvestmentRows("{")).toThrow(/not readable/);
    expect(() => decodeInvestmentRows("{}")).toThrow(/not a list/);
    expect(() => decodeInvestmentRows("[null]")).toThrow(/row is not readable/);
    const decodedMinimal = decodeInvestmentRows(
      JSON.stringify([
        {
          amount: "1/1",
          quantity: "0/1",
          commission: "0/1",
          price: null,
          ratio: null,
        },
      ]),
    );
    expect(decodedMinimal[0]).toMatchObject({
      action: "",
      symbol: "",
      price: null,
      ratio: null,
    });
    const base = JSON.parse(
      encodeInvestmentRows([
        invRow({
          amount: money(1n),
          quantity: money(1n),
          price: money(1n),
          ratio: money(2n),
          commission: money(1n),
        }),
      ]),
    ) as Array<Record<string, unknown>>;
    const corrupt = (patch: Record<string, unknown>) =>
      JSON.stringify([{ ...base[0], ...patch }]);
    expect(() => decodeInvestmentRows(corrupt({ amount: 1 }))).toThrow(/invalid money/);
    expect(() => decodeInvestmentRows(corrupt({ amount: "bad" }))).toThrow(
      /invalid money/,
    );
    expect(() => decodeInvestmentRows(corrupt({ amount: "1/0" }))).toThrow(
      /invalid money/,
    );
    expect(() => decodeInvestmentRows(corrupt({ quantity: "bad" }))).toThrow(
      /invalid money/,
    );
    expect(() => decodeInvestmentRows(corrupt({ price: "bad" }))).toThrow(
      /invalid money/,
    );
    expect(() => decodeInvestmentRows(corrupt({ commission: "bad" }))).toThrow(
      /invalid money/,
    );
    expect(() => decodeInvestmentRows(corrupt({ ratio: "bad" }))).toThrow(
      /invalid money/,
    );
    expect(() => decodeInvestmentRows(corrupt({ ratio: null }))).not.toThrow();
  });
});

function addMoneyForTest(
  left: { num: bigint; denom: bigint },
  right: { num: bigint; denom: bigint },
): { num: bigint; denom: bigint } {
  return {
    num: left.num * right.denom + right.num * left.denom,
    denom: left.denom * right.denom,
  };
}
