// SPDX-License-Identifier: AGPL-3.0-only

import {
  addMoney,
  equalsMoney,
  isZeroMoney,
  type Money,
  money,
  multiplyMoney,
  negateMoney,
  parseDecimal,
  subtractMoney,
} from "@saldima/gnucash";

import { parseImportAmount } from "./amount.ts";
import { type ImportDateFormat, parseImportDate } from "./date.ts";
import { ImportFormatError } from "./types.ts";

export type InvestmentAction =
  | "buy"
  | "sell"
  | "dividend"
  | "interest"
  | "capital-gain"
  | "income"
  | "return-of-capital"
  | "reinvest-dividend"
  | "transfer-in"
  | "transfer-out"
  | "fee"
  | "cash-in"
  | "cash-out"
  | "stock-split";

export interface InvestmentImportRow {
  readonly date: string;
  readonly action: InvestmentAction;
  /** Original QIF action or OFX transaction type, for provenance/descriptions. */
  readonly actionLabel: string;
  /** Ticker / commodity id, or "" for pure cash rows. */
  readonly symbol: string;
  /** Long security name from QIF Y or OFX SECNAME. */
  readonly securityName: string;
  readonly payee: string;
  readonly memo: string;
  readonly reference: string;
  /** QIF L category or a generated label for OFX income/fee/transfer rows. */
  readonly category: string;
  /** Always a non-negative magnitude; zero when the action has no cash amount. */
  readonly amount: Money;
  /** Non-negative number of shares. */
  readonly quantity: Money;
  /** Non-negative per-share price, or null when absent. */
  readonly price: Money | null;
  /** Non-negative commission/fees. */
  readonly commission: Money;
  /** Only for stock-split rows: new shares per old share. */
  readonly ratio: Money | null;
}

export type InvestmentImportSource = "qif-investment" | "ofx-investment";

export interface InvestmentImportResult {
  readonly source: InvestmentImportSource;
  readonly rows: readonly InvestmentImportRow[];
  readonly warnings: readonly string[];
}

const ZERO = money(0n);
const ONE = money(1n);

export function investmentSecurityKey(row: {
  readonly symbol: string;
  readonly securityName: string;
}): string {
  return (row.symbol || row.securityName).trim().toLowerCase();
}

export function isInvestmentQif(text: string): boolean {
  return /(^|\n)\s*!Type:\s*(Invst|Port)\b/i.test(text);
}

export function isInvestmentOfx(text: string): boolean {
  return /<(?:INVSTMTRS|INVTRANLIST|BUYSTMT|BUYSTOCK|BUYMF|BUYOPT|BUYDEBT|SELLSTMT|SELLSTOCK|SELLMF|SELLOPT|SELLDEBT|REINVEST|INCOME|TRANSFER|SPLIT|MARGININTEREST|JRNLSEC|JRNLFUND|INVBANKTRAN|INVBUY|INVSELL)\b/i.test(
    text.slice(0, 16384),
  );
}

export function detectInvestmentImportSource(
  _fileName: string,
  text: string,
): InvestmentImportSource | null {
  if (isInvestmentQif(text)) return "qif-investment";
  if (isInvestmentOfx(text)) return "ofx-investment";
  return null;
}

function positiveDecimal(
  raw: string | null,
  label: string,
  warnings: string[],
  rowNumber: number,
): Money | null {
  if (raw === null || raw.trim() === "") return null;
  try {
    const value = parseDecimal(raw.trim());
    return value.num < 0n ? negateMoney(value) : value;
  } catch {
    warnings.push(`record ${rowNumber}: ${label} ignored (invalid decimal)`);
    return null;
  }
}

function positiveAmount(raw: string | null): Money | null {
  if (raw === null || raw.trim() === "") return null;
  const amount = parseImportAmount(raw);
  if (!amount) return null;
  return amount.num < 0n ? negateMoney(amount) : amount;
}

function defaultCategory(label: string, fallback: string): string {
  return label.trim() || fallback;
}

function mapQifAction(raw: string): { action: InvestmentAction; label: string } | null {
  const key = raw.trim().toLowerCase();
  const map: Readonly<Record<string, InvestmentAction>> = {
    buy: "buy",
    buyx: "buy",
    cvrshrt: "buy",
    cvrshrtx: "buy",
    kauf: "buy",
    kaufx: "buy",
    sell: "sell",
    sellx: "sell",
    shtsell: "sell",
    shtsellx: "sell",
    verkauf: "sell",
    verkaufx: "sell",
    div: "dividend",
    divx: "dividend",
    int: "interest",
    intx: "interest",
    intinc: "interest",
    intincx: "interest",
    cglong: "capital-gain",
    cglongx: "capital-gain",
    cgmid: "capital-gain",
    cgmidx: "capital-gain",
    cgshort: "capital-gain",
    cgshortx: "capital-gain",
    rtrncap: "return-of-capital",
    rtrncapx: "return-of-capital",
    reinvdiv: "reinvest-dividend",
    reinvint: "reinvest-dividend",
    reinvzin: "reinvest-dividend",
    reinvlg: "reinvest-dividend",
    reinvkur: "reinvest-dividend",
    reinvsh: "reinvest-dividend",
    reinvmd: "reinvest-dividend",
    reinvsg: "reinvest-dividend",
    reinvksp: "reinvest-dividend",
    xin: "transfer-in",
    contribx: "transfer-in",
    shrsin: "transfer-in",
    aktzu: "transfer-in",
    xout: "transfer-out",
    withdrwx: "transfer-out",
    shrsout: "transfer-out",
    aktab: "transfer-out",
    miscexp: "fee",
    miscexpx: "fee",
    margint: "fee",
    margintx: "fee",
    miscinc: "cash-in",
    miscincx: "cash-in",
    cash: "cash-in",
    stksplit: "stock-split",
    aktsplit: "stock-split",
  };
  const action = map[key];
  if (!action) return null;
  const labels: Record<InvestmentAction, string> = {
    buy: "Buy",
    sell: "Sell",
    dividend: "Dividend",
    interest: "Interest",
    "capital-gain": "Capital Gain",
    income: "Income",
    "return-of-capital": "Return of Capital",
    "reinvest-dividend": "Reinvest Dividend",
    "transfer-in": "Transfer In",
    "transfer-out": "Transfer Out",
    fee: "Commission",
    "cash-in": "Cash In",
    "cash-out": "Cash Out",
    "stock-split": "Stock Split",
  };
  return { action, label: labels[action] };
}

function defaultCategoryLabel(action: InvestmentAction): string {
  switch (action) {
    case "dividend":
      return "Dividend";
    case "interest":
      return "Interest";
    case "capital-gain":
      return "Capital Gain";
    case "return-of-capital":
      return "Return of Capital";
    case "reinvest-dividend":
      return "Reinvest Dividend";
    case "income":
      return "Income";
    case "fee":
      return "Commission";
    case "cash-in":
    case "cash-out":
      return "Cash Transfer";
    case "transfer-in":
    case "transfer-out":
      return "Transfer";
    default:
      return "";
  }
}

export function parseInvestmentQif(
  text: string,
  dateFormat: ImportDateFormat = "auto",
): InvestmentImportResult {
  if (!isInvestmentQif(text)) {
    throw new ImportFormatError("No investment QIF records found.");
  }
  const rows: InvestmentImportRow[] = [];
  const warnings: string[] = [];
  let record = {
    date: "",
    action: "",
    payee: "",
    memo: "",
    securityName: "",
    price: null as string | null,
    quantity: null as string | null,
    amount: null as string | null,
    amountSmall: null as string | null,
    commission: null as string | null,
    reference: "",
    category: "",
  };
  let recordNumber = 1;
  let inInvestmentSection = false;
  const finish = (): void => {
    if (
      !record.date &&
      !record.action &&
      !record.payee &&
      !record.securityName &&
      record.amount === null
    ) {
      record = {
        date: "",
        action: "",
        payee: "",
        memo: "",
        securityName: "",
        price: null,
        quantity: null,
        amount: null,
        amountSmall: null,
        commission: null,
        reference: "",
        category: "",
      };
      return;
    }
    const date = parseImportDate(record.date, dateFormat);
    if (!date) {
      warnings.push(`record ${recordNumber}: skipped (invalid date)`);
      recordNumber += 1;
      record = {
        date: "",
        action: "",
        payee: "",
        memo: "",
        securityName: "",
        price: null,
        quantity: null,
        amount: null,
        amountSmall: null,
        commission: null,
        reference: "",
        category: "",
      };
      return;
    }
    const mapped = mapQifAction(record.action);
    if (!mapped) {
      warnings.push(
        `record ${recordNumber}: skipped (unrecognised investment action "${record.action || "(missing)"}")`,
      );
      recordNumber += 1;
      record = {
        date: "",
        action: "",
        payee: "",
        memo: "",
        securityName: "",
        price: null,
        quantity: null,
        amount: null,
        amountSmall: null,
        commission: null,
        reference: "",
        category: "",
      };
      return;
    }
    const price = positiveDecimal(record.price, "price", warnings, recordNumber);
    const quantity = positiveDecimal(
      record.quantity,
      "quantity",
      warnings,
      recordNumber,
    );
    const commission =
      positiveDecimal(record.commission, "commission", warnings, recordNumber) ?? ZERO;
    const rawAmount = positiveAmount(record.amount ?? record.amountSmall);
    const rawQuantity = quantity ?? ZERO;
    let amount = rawAmount ?? ZERO;
    if (mapped.action === "stock-split" && rawQuantity.num > 0n) {
      // GnuCash's QIF parser treats the StkSplit Q field as ratio x 10.
      const ratio = {
        num: rawQuantity.num,
        denom: rawQuantity.denom * 10n,
      };
      rows.push({
        date,
        action: mapped.action,
        actionLabel: mapped.label,
        symbol: record.securityName.trim(),
        securityName: record.securityName.trim(),
        payee: record.payee.trim(),
        memo: record.memo.trim(),
        reference: record.reference.trim(),
        category: defaultCategoryLabel(mapped.action),
        amount: ZERO,
        quantity: ZERO,
        price: null,
        commission: ZERO,
        ratio,
      });
      recordNumber += 1;
      record = {
        date: "",
        action: "",
        payee: "",
        memo: "",
        securityName: "",
        price: null,
        quantity: null,
        amount: null,
        amountSmall: null,
        commission: null,
        reference: "",
        category: "",
      };
      return;
    }
    if (amount.num === 0n && rawQuantity.num > 0n && price && price.num > 0n) {
      amount = multiplyMoney(rawQuantity, price);
    }
    if (
      (mapped.action === "buy" ||
        mapped.action === "sell" ||
        mapped.action === "reinvest-dividend" ||
        mapped.action === "transfer-in" ||
        mapped.action === "transfer-out") &&
      !record.securityName.trim()
    ) {
      warnings.push(`record ${recordNumber}: skipped (missing security name)`);
      recordNumber += 1;
      record = {
        date: "",
        action: "",
        payee: "",
        memo: "",
        securityName: "",
        price: null,
        quantity: null,
        amount: null,
        amountSmall: null,
        commission: null,
        reference: "",
        category: "",
      };
      return;
    }
    rows.push({
      date,
      action: mapped.action,
      actionLabel: mapped.label,
      symbol: record.securityName.trim(),
      securityName: record.securityName.trim(),
      payee: record.payee.trim(),
      memo: record.memo.trim(),
      reference: record.reference.trim(),
      category: defaultCategory(record.category, defaultCategoryLabel(mapped.action)),
      amount,
      quantity: rawQuantity,
      price,
      commission,
      ratio: null,
    });
    recordNumber += 1;
    record = {
      date: "",
      action: "",
      payee: "",
      memo: "",
      securityName: "",
      price: null,
      quantity: null,
      amount: null,
      amountSmall: null,
      commission: null,
      reference: "",
      category: "",
    };
  };
  for (const raw of text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n")) {
    const code = raw.charAt(0);
    const value = raw.slice(1).trim();
    if (code === "!") {
      inInvestmentSection = /^!Type:\s*(Invst|Port)\b/i.test(raw.trim());
      continue;
    }
    if (!inInvestmentSection || raw.trim() === "") continue;
    if (code === "^") {
      finish();
      continue;
    }
    if (code === "D") record.date = value;
    else if (code === "N") record.action = value;
    else if (code === "P") record.payee = value;
    else if (code === "M") record.memo = value;
    else if (code === "Y") record.securityName = value;
    else if (code === "I") record.price = value;
    else if (code === "Q") record.quantity = value;
    else if (code === "T") record.amount = value;
    else if (code === "U") record.amountSmall = value;
    else if (code === "O") record.commission = value;
    else if (code === "L") record.category = value;
    else if (code === "$") {
      // Split amounts in an investment QIF are handled through the action's
      // own security/cash fields; keeping this warning avoids silent loss.
      warnings.push(`record ${recordNumber}: ignored stray split amount "${value}"`);
    }
  }
  finish();
  if (rows.length === 0) {
    throw new ImportFormatError("No usable investment QIF transactions found.");
  }
  return { source: "qif-investment", rows, warnings };
}

function stripTags(value: string): string {
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function ofxField(block: string, name: string): string {
  const closed = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(block);
  if (closed?.[1] !== undefined) return stripTags(closed[1]);
  const open = new RegExp(`<${name}\\b[^>]*>([^<\\r\\n]*)`, "i").exec(block);
  return open?.[1] ? stripTags(open[1]) : "";
}

function ofxBlocks(text: string): Array<{ tag: string; block: string }> {
  const tags =
    "BUYSTMT|BUYSTOCK|BUYMF|BUYOPT|BUYDEBT|SELLSTMT|SELLSTOCK|SELLMF|SELLOPT|SELLDEBT|REINVEST|INCOME|TRANSFER|SPLIT|INVBANKTRAN|MARGININTEREST|JRNLFUND|JRNLSEC";
  const marker = new RegExp(`<(${tags})\\b[^>]*>`, "gi");
  const matches: Array<{ tag: string; start: number; end: number }> = [];
  let match = marker.exec(text);
  while (match) {
    matches.push({
      tag: (match[1] ?? "").toUpperCase(),
      start: match.index,
      end: match.index + match[0].length,
    });
    match = marker.exec(text);
  }
  return matches.map((entry, index) => ({
    tag: entry.tag,
    block: text
      .slice(entry.end, matches[index + 1]?.start ?? text.length)
      .replace(new RegExp(`</${entry.tag}>`, "i"), ""),
  }));
}

function parseOptionalDecimal(raw: string): Money | null {
  if (!raw.trim()) return null;
  try {
    const value = parseDecimal(raw.trim());
    return value.num < 0n ? negateMoney(value) : value;
  } catch {
    return null;
  }
}

export function parseInvestmentOfx(
  text: string,
  dateFormat: ImportDateFormat = "auto",
): InvestmentImportResult {
  if (!isInvestmentOfx(text)) {
    throw new ImportFormatError("No investment OFX transmissions found.");
  }
  const rows: InvestmentImportRow[] = [];
  const warnings: string[] = [];
  const blocks = ofxBlocks(text);
  blocks.forEach(({ tag, block }, index) => {
    const recordNumber = index + 1;
    if (tag === "JRNLSEC") {
      warnings.push(
        `record ${recordNumber}: skipped (journal security entry not supported)`,
      );
      return;
    }
    const rawDate =
      ofxField(block, "DTTRADE") ||
      ofxField(block, "DTPOSTED") ||
      ofxField(block, "DTSETTLE") ||
      ofxField(block, "DTSELL") ||
      ofxField(block, "DTACCTUP");
    const date = parseImportDate(rawDate, dateFormat);
    if (!date) {
      warnings.push(`record ${recordNumber}: skipped (invalid date)`);
      return;
    }
    const uniqueId = ofxField(block, "UNIQUEID") || ofxField(block, "TICKER");
    const secName = ofxField(block, "SECNAME") || uniqueId;
    const units = parseOptionalDecimal(ofxField(block, "UNITS")) ?? ZERO;
    const unitPrice = parseOptionalDecimal(ofxField(block, "UNITPRICE"));
    const commission = addMoney(
      parseOptionalDecimal(ofxField(block, "COMMISSION")) ?? ZERO,
      parseOptionalDecimal(ofxField(block, "FEES")) ?? ZERO,
    );
    const total =
      positiveAmount(ofxField(block, "TOTAL")) ??
      positiveAmount(ofxField(block, "TRNAMT")) ??
      ZERO;
    const incomeType = ofxField(block, "INCOMETYPE").toUpperCase();
    const memo = ofxField(block, "MEMO");
    const reference = ofxField(block, "FITID") || ofxField(block, "CHECKNUM");
    const payee = ofxField(block, "NAME") || ofxField(block, "PAYEE") || "";
    let action: InvestmentAction | null = null;
    let category = "";
    let ratio: Money | null = null;
    let actionLabel = "";
    if (tag.startsWith("BUY")) {
      action = "buy";
      actionLabel = "Buy";
    } else if (tag.startsWith("SELL")) {
      action = "sell";
      actionLabel = "Sell";
    } else if (tag === "REINVEST") {
      action = "reinvest-dividend";
      actionLabel = "Reinvest";
      category = incomeType.includes("INT")
        ? "Interest"
        : incomeType.includes("CG")
          ? "Capital Gain"
          : "Dividend";
    } else if (tag === "INCOME") {
      if (incomeType.includes("INT")) {
        action = "interest";
        actionLabel = "Interest";
        category = "Interest";
      } else if (incomeType.includes("CG")) {
        action = "capital-gain";
        actionLabel = "Capital Gain";
        category = "Capital Gain";
      } else {
        action = "dividend";
        actionLabel = "Dividend";
        category = "Dividend";
      }
    } else if (tag === "TRANSFER") {
      const direction = ofxField(block, "TFERACTION").toUpperCase();
      action = direction === "OUT" ? "transfer-out" : "transfer-in";
      actionLabel = action === "transfer-out" ? "Transfer Out" : "Transfer In";
      category = "Transfer";
    } else if (tag === "SPLIT") {
      action = "stock-split";
      actionLabel = "Stock Split";
      const numerator = parseOptionalDecimal(ofxField(block, "NUMERATOR"));
      const denominator = parseOptionalDecimal(ofxField(block, "DENOMINATOR"));
      if (numerator && denominator && numerator.num > 0n && denominator.num > 0n) {
        // Exact rational numerator / denominator.
        ratio = {
          num: numerator.num * denominator.denom,
          denom: numerator.denom * denominator.num,
        };
      } else {
        warnings.push(`record ${recordNumber}: skipped (invalid split ratio)`);
        return;
      }
    } else if (tag === "INVBANKTRAN" || tag === "JRNLFUND") {
      const trnamtText = ofxField(block, "TRNAMT");
      const signed = parseImportAmount(trnamtText);
      if (!signed) {
        warnings.push(`record ${recordNumber}: skipped (invalid cash amount)`);
        return;
      }
      action = signed.num >= 0n ? "cash-in" : "cash-out";
      actionLabel = action === "cash-in" ? "Cash In" : "Cash Out";
      category = "Cash Transfer";
    } else if (tag === "MARGININTEREST") {
      action = "fee";
      actionLabel = "Margin Interest";
      category = "Commission";
    }
    if (!action) {
      warnings.push(
        `record ${recordNumber}: skipped (unrecognised investment statement entry)`,
      );
      return;
    }
    if (
      action !== "cash-in" &&
      action !== "cash-out" &&
      action !== "fee" &&
      !uniqueId.trim()
    ) {
      warnings.push(`record ${recordNumber}: skipped (missing security id)`);
      return;
    }
    const quantity = action === "stock-split" ? ZERO : units;
    const amount = action === "stock-split" ? ZERO : total;
    if (
      action !== "stock-split" &&
      amount.num === 0n &&
      quantity.num > 0n &&
      unitPrice &&
      unitPrice.num > 0n
    ) {
      rows.push({
        date,
        action,
        actionLabel,
        symbol: uniqueId.trim(),
        securityName: secName.trim(),
        payee: payee.trim(),
        memo: memo.trim(),
        reference: reference.trim(),
        category: category || defaultCategoryLabel(action),
        amount: multiplyMoney(quantity, unitPrice),
        quantity,
        price: unitPrice,
        commission,
        ratio,
      });
      return;
    }
    rows.push({
      date,
      action,
      actionLabel,
      symbol: uniqueId.trim(),
      securityName: (secName || uniqueId).trim(),
      payee: payee.trim(),
      memo: memo.trim(),
      reference: reference.trim(),
      category: category || defaultCategoryLabel(action),
      amount,
      quantity,
      price: unitPrice,
      commission,
      ratio,
    });
  });
  if (rows.length === 0) {
    throw new ImportFormatError("No usable investment OFX transactions found.");
  }
  return { source: "ofx-investment", rows, warnings };
}

export function parseInvestmentFile(
  fileName: string,
  text: string,
  options: { readonly dateFormat?: ImportDateFormat } = {},
): InvestmentImportResult {
  const source = detectInvestmentImportSource(fileName, text);
  const dateFormat = options.dateFormat ?? "auto";
  if (source === "qif-investment") return parseInvestmentQif(text, dateFormat);
  if (source === "ofx-investment") return parseInvestmentOfx(text, dateFormat);
  throw new ImportFormatError("No investment QIF or OFX transactions found.");
}

// MARK: - Staging encode/decode

function ratioText(value: Money): string {
  return `${value.num.toString()}/${value.denom.toString()}`;
}

function parseRatioText(value: unknown): Money {
  if (typeof value !== "string") throw new ImportFormatError("invalid money");
  const match = /^(-?\d+)\/(\d+)$/.exec(value);
  if (!match?.[1] || !match[2]) throw new ImportFormatError("invalid money");
  const denom = BigInt(match[2]);
  if (denom <= 0n) throw new ImportFormatError("invalid money");
  return { num: BigInt(match[1]), denom };
}

export function encodeInvestmentRows(rows: readonly InvestmentImportRow[]): string {
  return JSON.stringify(
    rows.map((row) => ({
      date: row.date,
      action: row.action,
      actionLabel: row.actionLabel,
      symbol: row.symbol,
      securityName: row.securityName,
      payee: row.payee,
      memo: row.memo,
      reference: row.reference,
      category: row.category,
      amount: ratioText(row.amount),
      quantity: ratioText(row.quantity),
      price: row.price ? ratioText(row.price) : null,
      commission: ratioText(row.commission),
      ratio: row.ratio ? ratioText(row.ratio) : null,
    })),
  );
}

export function decodeInvestmentRows(payload: string): InvestmentImportRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new ImportFormatError("staged investment import is not readable");
  }
  if (!Array.isArray(parsed)) {
    throw new ImportFormatError("staged investment import is not a list");
  }
  return parsed.map((item: unknown): InvestmentImportRow => {
    if (!item || typeof item !== "object") {
      throw new ImportFormatError("staged investment row is not readable");
    }
    const row = item as Record<string, unknown>;
    const text = (key: string): string =>
      typeof row[key] === "string" ? row[key] : "";
    const action = text("action") as InvestmentAction;
    return {
      date: text("date"),
      action,
      actionLabel: text("actionLabel"),
      symbol: text("symbol"),
      securityName: text("securityName"),
      payee: text("payee"),
      memo: text("memo"),
      reference: text("reference"),
      category: text("category"),
      amount: parseRatioText(row.amount),
      quantity: parseRatioText(row.quantity),
      price: row.price === null ? null : parseRatioText(row.price),
      commission: parseRatioText(row.commission),
      ratio: row.ratio === null ? null : parseRatioText(row.ratio),
    };
  });
}

// MARK: - Planning into balanced ledger transactions

export interface InvestmentImportMapping {
  readonly cashAccountGuid: string;
  /** By {@linkcode investmentSecurityKey}. */
  readonly securityAccounts: Readonly<Record<string, string>>;
  readonly categoryAccounts: Readonly<Record<string, string>>;
  readonly defaultAccountGuid: string;
  readonly capitalizeFees?: boolean;
}

export interface PlannedInvestmentSplit {
  readonly accountGuid: string;
  readonly value: Money;
  readonly quantity?: Money;
  readonly action?: string;
  readonly memo?: string;
  readonly splitType?: "stock-split";
}

export interface PlannedInvestmentTransaction {
  readonly date: string;
  readonly description: string;
  readonly reference: string;
  readonly currency?: string;
  readonly splits: readonly PlannedInvestmentSplit[];
  readonly allowSingleZeroSplit?: boolean;
}

function securityAccountFor(
  row: InvestmentImportRow,
  mapping: InvestmentImportMapping,
): string {
  const key = investmentSecurityKey(row);
  const guid = mapping.securityAccounts[key];
  if (!guid) {
    throw new RangeError(
      `no account mapped for investment security "${row.symbol || row.securityName}"`,
    );
  }
  return guid;
}

function categoryAccountFor(
  row: InvestmentImportRow,
  mapping: InvestmentImportMapping,
  explicitCategory?: string,
): string {
  const category = explicitCategory ?? row.category;
  return mapping.categoryAccounts[category] ?? mapping.defaultAccountGuid;
}

export function planInvestmentImport(
  rows: readonly InvestmentImportRow[],
  mapping: InvestmentImportMapping,
  options: {
    readonly existingSharesByAccount?: Readonly<Record<string, Money>>;
  } = {},
): PlannedInvestmentTransaction[] {
  const shares = new Map(Object.entries(options.existingSharesByAccount ?? {}));
  const transactions: PlannedInvestmentTransaction[] = [];
  const capitalized = mapping.capitalizeFees === true;
  const getShares = (account: string): Money => shares.get(account) ?? ZERO;
  const addShares = (account: string, delta: Money): void => {
    shares.set(account, addMoney(getShares(account), delta));
  };
  const push = (transaction: PlannedInvestmentTransaction): void => {
    if (transaction.splits.length === 0) return;
    const total = transaction.splits.reduce(
      (sum, split) => addMoney(sum, split.value),
      ZERO,
    );
    if (!equalsMoney(total, ZERO)) {
      throw new RangeError(
        `investment transaction on ${transaction.date} does not balance (${total.num}/${total.denom})`,
      );
    }
    transactions.push(transaction);
  };
  for (const row of rows) {
    const memo = row.memo || undefined;
    const reference = row.reference;
    const label = row.actionLabel || row.action;
    const symbol = row.symbol || row.securityName;
    const description = row.payee || `${label}${symbol ? ` ${symbol}` : ""}`;
    const quantity = row.quantity;
    const commission = row.commission;
    const computedTrade =
      quantity.num > 0n && row.price && row.price.num > 0n
        ? multiplyMoney(quantity, row.price)
        : null;
    const rawAmount = row.amount;
    // QIF/OFX/statement amounts are the cash total of the transaction:
    // a buy's amount includes the commission paid, a sell's amount is the
    // net proceeds after commission. Derive the security principal so the
    // commission split can be posted separately (matching desktop GnuCash).
    const tradeValue =
      row.action === "buy"
        ? rawAmount.num > 0n
          ? subtractMoney(rawAmount, commission)
          : (computedTrade ?? ZERO)
        : row.action === "sell"
          ? rawAmount.num > 0n
            ? addMoney(rawAmount, commission)
            : (computedTrade ?? ZERO)
          : rawAmount.num > 0n
            ? rawAmount
            : (computedTrade ?? ZERO);
    if (row.action === "buy" || row.action === "sell") {
      const account = securityAccountFor(row, mapping);
      if (quantity.num <= 0n) {
        throw new RangeError(
          `investment ${row.action} on ${row.date} needs a share quantity`,
        );
      }
      const feeAccount = categoryAccountFor(row, mapping, "Commission");
      if (row.action === "buy") {
        const feePortion = capitalized ? commission : ZERO;
        const securityValue = addMoney(tradeValue, feePortion);
        const cashOut = addMoney(tradeValue, commission);
        const splits: PlannedInvestmentSplit[] = [
          {
            accountGuid: account,
            value: securityValue,
            quantity,
            action: "Buy",
            ...(memo ? { memo } : {}),
          },
          {
            accountGuid: mapping.cashAccountGuid,
            value: negateMoney(cashOut),
            action: "Buy",
            ...(memo ? { memo } : {}),
          },
        ];
        if (commission.num > 0n && !capitalized) {
          splits.splice(1, 0, {
            accountGuid: feeAccount,
            value: commission,
            action: "Commission",
            ...(memo ? { memo } : {}),
          });
        }
        push({
          date: row.date,
          description,
          reference,
          splits,
        });
        addShares(account, quantity);
      } else {
        const cashIn = subtractMoney(tradeValue, commission);
        const securityValue = capitalized
          ? negateMoney(cashIn)
          : negateMoney(tradeValue);
        const splits: PlannedInvestmentSplit[] = [
          {
            accountGuid: account,
            value: securityValue,
            quantity: negateMoney(quantity),
            action: "Sell",
            ...(memo ? { memo } : {}),
          },
          {
            accountGuid: mapping.cashAccountGuid,
            value: cashIn,
            action: "Sell",
            ...(memo ? { memo } : {}),
          },
        ];
        if (commission.num > 0n && !capitalized) {
          splits.splice(1, 0, {
            accountGuid: feeAccount,
            value: commission,
            action: "Commission",
            ...(memo ? { memo } : {}),
          });
        }
        push({
          date: row.date,
          description,
          reference,
          splits,
        });
        addShares(account, negateMoney(quantity));
      }
      continue;
    }
    if (row.action === "stock-split") {
      const account = securityAccountFor(row, mapping);
      const ratio = row.ratio;
      if (!ratio || ratio.num <= 0n) {
        throw new RangeError(`investment stock split on ${row.date} has no ratio`);
      }
      const current = getShares(account);
      const delta = multiplyMoney(current, subtractMoney(ratio, ONE));
      if (isZeroMoney(delta)) continue;
      push({
        date: row.date,
        description,
        reference,
        allowSingleZeroSplit: true,
        splits: [
          {
            accountGuid: account,
            value: ZERO,
            quantity: delta,
            action: "Split",
            splitType: "stock-split",
            ...(memo ? { memo } : {}),
          },
        ],
      });
      addShares(account, delta);
      continue;
    }
    if (row.action === "return-of-capital") {
      const account = securityAccountFor(row, mapping);
      push({
        date: row.date,
        description,
        reference,
        splits: [
          {
            accountGuid: account,
            value: negateMoney(rawAmount),
            quantity: ZERO,
            action: "Return of Capital",
            ...(memo ? { memo } : {}),
          },
          {
            accountGuid: mapping.cashAccountGuid,
            value: rawAmount,
            action: "Return of Capital",
            ...(memo ? { memo } : {}),
          },
        ],
      });
      continue;
    }
    if (row.action === "reinvest-dividend") {
      const account = securityAccountFor(row, mapping);
      const value = tradeValue.num > 0n ? tradeValue : rawAmount;
      push({
        date: row.date,
        description,
        reference,
        splits: [
          {
            accountGuid: account,
            value,
            ...(quantity.num > 0n ? { quantity } : {}),
            action: "Reinvest Dividend",
            ...(memo ? { memo } : {}),
          },
          {
            accountGuid: categoryAccountFor(row, mapping),
            value: negateMoney(value),
            action: "Reinvest Dividend",
            ...(memo ? { memo } : {}),
          },
        ],
      });
      if (quantity.num > 0n) addShares(account, quantity);
      continue;
    }
    if (row.action === "transfer-in" || row.action === "transfer-out") {
      const account = securityAccountFor(row, mapping);
      const value = rawAmount.num > 0n ? rawAmount : tradeValue;
      if (quantity.num <= 0n) {
        throw new RangeError(
          `investment ${row.action} on ${row.date} needs a share quantity`,
        );
      }
      const counter = categoryAccountFor(row, mapping);
      if (row.action === "transfer-in") {
        push({
          date: row.date,
          description,
          reference,
          splits: [
            {
              accountGuid: account,
              value,
              quantity,
              action: "Transfer In",
              ...(memo ? { memo } : {}),
            },
            {
              accountGuid: counter,
              value: negateMoney(value),
              action: "Transfer In",
              ...(memo ? { memo } : {}),
            },
          ],
        });
        addShares(account, quantity);
      } else {
        push({
          date: row.date,
          description,
          reference,
          splits: [
            {
              accountGuid: account,
              value: negateMoney(value),
              quantity: negateMoney(quantity),
              action: "Transfer Out",
              ...(memo ? { memo } : {}),
            },
            {
              accountGuid: counter,
              value,
              action: "Transfer Out",
              ...(memo ? { memo } : {}),
            },
          ],
        });
        addShares(account, negateMoney(quantity));
      }
      continue;
    }
    if (row.action === "fee" || row.action === "cash-out") {
      const amount = rawAmount;
      if (amount.num === 0n) continue;
      push({
        date: row.date,
        description,
        reference,
        splits: [
          {
            accountGuid: categoryAccountFor(row, mapping),
            value: amount,
            action: label,
            ...(memo ? { memo } : {}),
          },
          {
            accountGuid: mapping.cashAccountGuid,
            value: negateMoney(amount),
            action: label,
            ...(memo ? { memo } : {}),
          },
        ],
      });
      continue;
    }
    if (
      row.action === "dividend" ||
      row.action === "interest" ||
      row.action === "capital-gain" ||
      row.action === "cash-in" ||
      row.action === "income"
    ) {
      const amount = rawAmount;
      if (amount.num === 0n) continue;
      push({
        date: row.date,
        description,
        reference,
        splits: [
          {
            accountGuid: mapping.cashAccountGuid,
            value: amount,
            action: label,
            ...(memo ? { memo } : {}),
          },
          {
            accountGuid: categoryAccountFor(row, mapping),
            value: negateMoney(amount),
            action: label,
            ...(memo ? { memo } : {}),
          },
        ],
      });
    }
  }
  return transactions;
}
