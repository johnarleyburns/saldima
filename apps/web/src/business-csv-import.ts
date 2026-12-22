// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Desktop GnuCash's File -> Import -> Import Bills & Invoices from CSV:
 * a tabular CSV where each row is a line on a draft invoice or bill,
 * grouped by document type and number. Header fields repeat on the first
 * row (or any row of the document). Additive only: existing documents keep
 * their numbers (duplicate document numbers are skipped, never overwritten)
 * and every rejected row/document is reported with its reason.
 */

import {
  type CommodityRef,
  type GncXmlDocument,
  GncXmlError,
  type Guid,
  type Money,
  money,
  newGuid,
  parseDecimal,
} from "@saldima/gnucash";
import { parseCsvTable, parseImportDate } from "@saldima/importers";

function normalizeHeader(value: string): string {
  return value
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function findColumn(
  header: readonly string[],
  aliases: readonly string[],
): number | null {
  const normalised = header.map(normalizeHeader);
  return normalised.findIndex((value) => aliases.includes(value)) >= 0
    ? normalised.findIndex((value) => aliases.includes(value))
    : null;
}

function cell(row: readonly string[], index: number | null): string {
  return index === null ? "" : (row[index] ?? "").trim();
}

function parseBooleanCell(value: string): boolean | null {
  const text = value.trim().toLowerCase();
  if (!text) return null;
  if (["t", "true", "1", "y", "yes"].includes(text)) return true;
  if (["f", "false", "0", "n", "no"].includes(text)) return false;
  return null;
}

function parseMoneyCell(label: string, value: string, fallback?: Money): Money {
  if (!value) {
    if (fallback) return fallback;
    throw new GncXmlError(`Missing ${label}.`);
  }
  try {
    return parseDecimal(value);
  } catch {
    throw new GncXmlError(`Invalid ${label} "${value}".`);
  }
}

function parseDateCell(label: string, value: string): string {
  const parsed = parseImportDate(value);
  if (!parsed) throw new GncXmlError(`Invalid ${label} "${value}".`);
  return parsed;
}

function fullPathOf(
  accounts: ReturnType<GncXmlDocument["accounts"]>,
  account: NonNullable<ReturnType<GncXmlDocument["account"]>>,
): string {
  const byGuid = new Map(accounts.map((item) => [item.guid, item]));
  const names: string[] = [];
  let current: typeof account | undefined = account;
  const seen = new Set<string>();
  while (current && current.type !== "ROOT") {
    if (seen.has(current.guid)) break;
    seen.add(current.guid);
    names.unshift(current.name);
    current = current.parentGuid ? byGuid.get(current.parentGuid) : undefined;
  }
  return names.join(":");
}

export interface ImportBillsInvoicesOptions {
  readonly defaultCurrency?: string;
  readonly nextGuid?: () => Guid;
}

export interface ImportBillsInvoicesResult {
  readonly created: Array<{
    readonly document_type: "invoice" | "bill";
    readonly document_id: string;
    readonly number: string;
    readonly lines: number;
  }>;
  readonly skipped_rows: Array<{ readonly line: number; readonly reason: string }>;
}

interface HeaderFields {
  readonly type: "invoice" | "bill";
  readonly number: string;
  readonly dateOpened: string;
  readonly ownerName: string;
  readonly currency: string;
  readonly termsName: string;
  readonly billingId: string;
  readonly notes: string;
  readonly date: string;
  readonly description: string;
  readonly quantity: string;
  readonly unitPrice: string;
  readonly accountPath: string;
  readonly taxable: string;
  readonly taxIncluded: string;
  readonly taxTableName: string;
  readonly discount: string;
  readonly discountType: string;
  readonly discountHow: string;
}

/**
 * Parses/imports the CSV. Every document is created only after all of its
 * rows validate, so an invalid row never leaves a half-created document.
 */
export function importBillsInvoicesCsv(
  document: GncXmlDocument,
  csv: string,
  options: ImportBillsInvoicesOptions = {},
): ImportBillsInvoicesResult {
  const table = parseCsvTable(csv);
  if (table.header.length === 0) {
    throw new GncXmlError("The CSV file is empty.");
  }
  const cols = {
    type: findColumn(table.header, ["type", "documenttype"]),
    number: findColumn(table.header, ["number", "invoicenumber", "billnumber", "id"]),
    dateOpened: findColumn(table.header, ["dateopened", "date", "opened"]),
    owner: findColumn(table.header, ["owner", "customer", "vendor", "ownername"]),
    currency: findColumn(table.header, ["currency"]),
    terms: findColumn(table.header, ["terms", "billingterms", "term"]),
    billingId: findColumn(table.header, ["billingid", "billing_id", "reference"]),
    notes: findColumn(table.header, ["notes", "memo"]),
    lineDate: findColumn(table.header, ["linedate", "line_date"]),
    description: findColumn(table.header, [
      "description",
      "linedescription",
      "line_description",
    ]),
    quantity: findColumn(table.header, ["quantity", "qty", "linequantity"]),
    unitPrice: findColumn(table.header, ["unitprice", "price", "lineunitprice"]),
    account: findColumn(table.header, [
      "account",
      "lineaccount",
      "expenseaccount",
      "incomeaccount",
    ]),
    taxable: findColumn(table.header, ["taxable", "linetaxable"]),
    taxIncluded: findColumn(table.header, [
      "taxincluded",
      "tax_included",
      "linetaxincluded",
    ]),
    taxTable: findColumn(table.header, ["taxtable", "linetaxtable"]),
    discount: findColumn(table.header, ["discount", "linediscount"]),
    discountType: findColumn(table.header, ["discounttype", "discount_type"]),
    discountHow: findColumn(table.header, ["discounthow", "discount_how"]),
  };
  if (cols.type === null) {
    throw new GncXmlError('Bills/Invoices CSV needs a "Type" column.');
  }
  if (cols.owner === null) {
    throw new GncXmlError("Bills/Invoices CSV needs an Owner/Customer/Vendor column.");
  }
  const nextGuid = options.nextGuid ?? newGuid;
  const defaultCurrency = options.defaultCurrency ?? "USD";
  const accounts = document.accounts();
  const pathByGuid = new Map(
    accounts.map((account) => [account.guid, fullPathOf(accounts, account)]),
  );
  const accountByPath = new Map<string, string>();
  for (const account of accounts) {
    if (account.type === "ROOT") continue;
    const path = pathByGuid.get(account.guid) ?? account.name;
    accountByPath.set(path, account.guid);
    accountByPath.set(path.toLowerCase(), account.guid);
  }
  const existingNumbers = new Set<string>([
    ...document.invoices().map((invoice) => `invoice:${invoice.invoiceNumber}`),
    ...document.bills().map((bill) => `bill:${bill.billNumber}`),
  ]);
  const result: ImportBillsInvoicesResult = { created: [], skipped_rows: [] };

  interface Group {
    readonly key: string;
    readonly type: "invoice" | "bill";
    readonly number: string;
    readonly firstLine: number;
    readonly first: HeaderFields;
    readonly rows: Array<{ readonly line: number; readonly fields: HeaderFields }>;
  }
  const groups = new Map<string, Group>();
  let autoNumberCounter = 0;
  table.rows.forEach((row, index) => {
    const line = index + 2;
    const typeText = cell(row, cols.type).toLowerCase();
    if (!typeText && !cell(row, cols.number) && !cell(row, cols.description)) return;
    if (typeText !== "invoice" && typeText !== "bill") {
      result.skipped_rows.push({
        line,
        reason: `Type must be "Invoice" or "Bill", got "${cell(row, cols.type)}".`,
      });
      return;
    }
    const fields: HeaderFields = {
      type: typeText,
      number: cell(row, cols.number),
      dateOpened: cell(row, cols.dateOpened),
      ownerName: cell(row, cols.owner),
      currency: cell(row, cols.currency).toUpperCase(),
      termsName: cell(row, cols.terms),
      billingId: cell(row, cols.billingId),
      notes: cell(row, cols.notes),
      date: cell(row, cols.lineDate) || cell(row, cols.dateOpened),
      description: cell(row, cols.description),
      quantity: cell(row, cols.quantity),
      unitPrice: cell(row, cols.unitPrice),
      accountPath: cell(row, cols.account),
      taxable: cell(row, cols.taxable),
      taxIncluded: cell(row, cols.taxIncluded),
      taxTableName: cell(row, cols.taxTable),
      discount: cell(row, cols.discount),
      discountType: cell(row, cols.discountType),
      discountHow: cell(row, cols.discountHow),
    };
    const numberForGroup =
      fields.number || `${typeText.toUpperCase()}-AUTO-${++autoNumberCounter}`;
    const key = `${fields.type}:${numberForGroup}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        type: fields.type,
        number: numberForGroup,
        firstLine: line,
        first: fields,
        rows: [],
      };
      groups.set(key, group);
    }
    group.rows.push({ line, fields });
  });

  for (const group of groups.values()) {
    const first = group.first;
    const number = group.number;
    if (group.first.number === "") {
      // Blank numbers use the real GnuCash counter; only consumed on success.
    }
    if (existingNumbers.has(`${group.type}:${number}`)) {
      result.skipped_rows.push({
        line: group.firstLine,
        reason: `A ${group.type} numbered "${number}" already exists; skipped without overwriting.`,
      });
      continue;
    }
    try {
      const dateOpened = parseDateCell(
        "Date Opened",
        first.dateOpened || group.rows[0]?.fields.date || "",
      );
      const currency = first.currency || defaultCurrency;
      if (!/^[A-Z]{3}$/.test(currency)) {
        throw new GncXmlError(`Invalid currency "${first.currency}".`);
      }
      const currencyRef: CommodityRef = { space: "CURRENCY", id: currency };
      const ownerName = first.ownerName;
      if (!ownerName) throw new GncXmlError("Missing owner.");
      let termsGuid: string | null = null;
      if (first.termsName) {
        const term = document
          .billTerms()
          .find((item) => item.name.toLowerCase() === first.termsName.toLowerCase());
        if (!term) throw new GncXmlError(`Unknown billing terms "${first.termsName}".`);
        termsGuid = term.guid;
      }
      const lines: Array<{
        line: number;
        fields: HeaderFields;
        date: string;
        quantity: Money;
        unitPrice: Money;
        accountGuid: string;
        taxable: boolean;
        taxIncluded: boolean;
        taxTableGuid: string | null;
        discount: Money | undefined;
        discountType: "PERCENT" | "AMOUNT";
        discountHow: "PRETAX" | "POSTTAX";
      }> = [];
      for (const { line, fields } of group.rows) {
        if (
          !fields.description &&
          !fields.quantity &&
          !fields.unitPrice &&
          !fields.accountPath
        ) {
          continue;
        }
        if (!fields.description) {
          throw new GncXmlError(`Line ${line}: missing description.`);
        }
        const date = parseDateCell("Line Date", fields.date || dateOpened);
        const quantity = parseMoneyCell("quantity", fields.quantity, money(1n));
        if (quantity.num <= 0n) {
          throw new GncXmlError(`Line ${line}: quantity must be positive.`);
        }
        const unitPrice = parseMoneyCell("unit price", fields.unitPrice);
        const accountPath = fields.accountPath;
        if (!accountPath) throw new GncXmlError(`Line ${line}: missing account.`);
        const accountGuid =
          accountByPath.get(accountPath) ??
          accountByPath.get(accountPath.toLowerCase());
        if (!accountGuid) {
          throw new GncXmlError(`Line ${line}: unknown account "${accountPath}".`);
        }
        const account = document.account(accountGuid);
        if (!account || account.placeholder) {
          throw new GncXmlError(
            `Line ${line}: account "${accountPath}" cannot receive postings.`,
          );
        }
        let taxTableGuid: string | null = null;
        if (fields.taxTableName) {
          const taxTable = document
            .taxTables()
            .find(
              (item) => item.name.toLowerCase() === fields.taxTableName.toLowerCase(),
            );
          if (!taxTable) {
            throw new GncXmlError(
              `Line ${line}: unknown tax table "${fields.taxTableName}".`,
            );
          }
          taxTableGuid = taxTable.guid;
        }
        const taxable = parseBooleanCell(fields.taxable) ?? false;
        const taxIncluded = parseBooleanCell(fields.taxIncluded) ?? false;
        const discount = fields.discount
          ? parseMoneyCell("discount", fields.discount)
          : undefined;
        const discountTypeRaw = fields.discountType.toUpperCase();
        if (
          discountTypeRaw &&
          discountTypeRaw !== "PERCENT" &&
          discountTypeRaw !== "AMOUNT"
        ) {
          throw new GncXmlError(
            `Line ${line}: discount type must be PERCENT or AMOUNT.`,
          );
        }
        const discountHowRaw = fields.discountHow.toUpperCase();
        if (
          discountHowRaw &&
          discountHowRaw !== "PRETAX" &&
          discountHowRaw !== "POSTTAX"
        ) {
          throw new GncXmlError(
            `Line ${line}: discount how must be PRETAX or POSTTAX.`,
          );
        }
        lines.push({
          line,
          fields,
          date,
          quantity,
          unitPrice,
          accountGuid,
          taxable,
          taxIncluded,
          taxTableGuid,
          discount,
          discountType: discountTypeRaw === "AMOUNT" ? "AMOUNT" : "PERCENT",
          discountHow: discountHowRaw === "POSTTAX" ? "POSTTAX" : "PRETAX",
        });
      }
      if (lines.length === 0) {
        throw new GncXmlError("No line rows with description/amount/account.");
      }
      if (group.type === "invoice") {
        const customer = document
          .customers()
          .find(
            (item) =>
              item.name.toLowerCase() === ownerName.toLowerCase() ||
              item.customerNumber === ownerName,
          );
        if (!customer) throw new GncXmlError(`Unknown customer "${ownerName}".`);
        const invoice = document.createInvoice(
          {
            customerGuid: customer.guid,
            invoiceNumber: number,
            dateOpened,
            currency: currencyRef,
            ...(termsGuid ? { termsGuid } : {}),
            ...(first.billingId ? { billingId: first.billingId } : {}),
            ...(first.notes ? { notes: first.notes } : {}),
          },
          nextGuid(),
        );
        for (const line of lines) {
          document.addInvoiceEntry(
            {
              invoiceGuid: invoice.guid,
              date: line.date,
              description: line.fields.description,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              incomeAccountGuid: line.accountGuid,
              taxable: line.taxable,
              taxIncluded: line.taxIncluded,
              taxTableGuid: line.taxTableGuid,
              ...(line.discount ? { discount: line.discount } : {}),
              discountType: line.discountType,
              discountHow: line.discountHow,
            },
            nextGuid(),
          );
        }
        result.created.push({
          document_type: "invoice",
          document_id: invoice.guid,
          number: invoice.invoiceNumber,
          lines: lines.length,
        });
      } else {
        const vendor = document
          .vendors()
          .find(
            (item) =>
              item.name.toLowerCase() === ownerName.toLowerCase() ||
              item.vendorNumber === ownerName,
          );
        if (!vendor) throw new GncXmlError(`Unknown vendor "${ownerName}".`);
        const bill = document.createBill(
          {
            vendorGuid: vendor.guid,
            billNumber: number,
            dateOpened,
            currency: currencyRef,
            ...(termsGuid ? { termsGuid } : {}),
            ...(first.billingId ? { billingId: first.billingId } : {}),
            ...(first.notes ? { notes: first.notes } : {}),
          },
          nextGuid(),
        );
        for (const line of lines) {
          document.addBillEntry(
            {
              billGuid: bill.guid,
              date: line.date,
              description: line.fields.description,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              expenseAccountGuid: line.accountGuid,
              taxable: line.taxable,
              taxIncluded: line.taxIncluded,
              taxTableGuid: line.taxTableGuid,
              ...(line.discount ? { discount: line.discount } : {}),
              discountType: line.discountType,
              discountHow: line.discountHow,
            },
            nextGuid(),
          );
        }
        result.created.push({
          document_type: "bill",
          document_id: bill.guid,
          number: bill.billNumber,
          lines: lines.length,
        });
      }
      existingNumbers.add(`${group.type}:${number}`);
    } catch (error) {
      result.skipped_rows.push({
        line: group.firstLine,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
