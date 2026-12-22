// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Desktop GnuCash's File -> Import CSV assistants beyond bank statements:
 * Import Accounts from CSV (the inverse of Export Account Tree to CSV),
 * Import Prices from CSV, and Import Customers and Vendors from CSV.
 * Written from the GnuCash manual's import descriptions and the exported
 * CSV columns; no GnuCash code was copied.
 *
 * All three are strictly additive: existing accounts / customers /
 * vendors are skipped (never overwritten or deleted), and every row that
 * cannot be imported is reported in `skipped_rows` with its reason.
 */

import {
  ACCOUNT_TYPES,
  type AccountType,
  type CommodityRef,
  equalsMoney,
  formatRational,
  type GncXmlDocument,
  GncXmlError,
  type Guid,
  gncTimestamp,
  money,
  newGuid,
  parseDecimal,
  type TaxIncludedMode,
} from "@saldima/gnucash";
import { parseCsvTable, parseImportDate } from "@saldima/importers";

function normaliseHeader(value: string): string {
  return value
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function cell(row: readonly string[], index: number | null | undefined): string {
  return index === null || index === undefined ? "" : (row[index] ?? "").trim();
}

type HeaderIndex = Record<string, number | null>;

function findColumnIndex(
  header: readonly string[],
  aliases: readonly string[],
  claimed: Set<number>,
): number | null {
  const normalised = header.map(normaliseHeader);
  const exact = normalised.findIndex(
    (value, index) => !claimed.has(index) && aliases.includes(value),
  );
  if (exact >= 0) {
    claimed.add(exact);
    return exact;
  }
  const partial = normalised.findIndex(
    (value, index) =>
      !claimed.has(index) && aliases.some((alias) => value.includes(alias)),
  );
  if (partial >= 0) {
    claimed.add(partial);
    return partial;
  }
  return null;
}

function mapColumns(
  header: readonly string[],
  columns: Readonly<Record<string, readonly string[]>>,
): HeaderIndex {
  const claimed = new Set<number>();
  const result: Record<string, number | null> = {};
  // Check longer/more-specific aliases first so e.g. "shippingaddressline1"
  // cannot be claimed by "addressline1".
  const entries = Object.entries(columns).sort(
    (left, right) =>
      Math.max(...right[1].map((alias) => alias.length)) -
      Math.max(...left[1].map((alias) => alias.length)),
  );
  for (const [key, aliases] of entries) {
    result[key] = findColumnIndex(header, aliases, claimed);
  }
  return result;
}

function parseBool(value: string, fallback: boolean): boolean {
  const text = value.trim().toLowerCase();
  if (!text) return fallback;
  if (["t", "true", "1", "y", "yes"].includes(text)) return true;
  if (["f", "false", "0", "n", "no"].includes(text)) return false;
  return fallback;
}

function parseBooleanStrict(value: string): boolean | null {
  const text = value.trim().toLowerCase();
  if (!text) return null;
  if (["t", "true", "1", "y", "yes"].includes(text)) return true;
  if (["f", "false", "0", "n", "no"].includes(text)) return false;
  return null;
}

function ensureCommodity(
  document: GncXmlDocument,
  ref: CommodityRef,
  created: Array<{ space: string; id: string }>,
): void {
  if (
    document
      .commodities()
      .some((item) => item.space === ref.space && item.id === ref.id)
  ) {
    return;
  }
  document.createCommodity({
    space: ref.space,
    id: ref.id,
    name: ref.id,
    fraction: ref.space === "CURRENCY" ? 100 : 10000,
  });
  created.push(ref);
}

// MARK: - Import Accounts from CSV

export interface ImportAccountsResult {
  readonly created: Array<{ account_id: string; path: string; type: string }>;
  readonly skipped_existing: string[];
  readonly skipped_rows: Array<{ line: number; reason: string }>;
  readonly created_commodities: Array<{ space: string; id: string }>;
}

export interface ImportCsvOptions {
  readonly nextGuid?: () => Guid;
  readonly defaultCurrency?: string;
}

function fullPathOf(
  accounts: ReturnType<GncXmlDocument["accounts"]>,
  account: ReturnType<GncXmlDocument["account"]>,
): string {
  const byGuid = new Map(accounts.map((item) => [item.guid, item]));
  const names: string[] = [];
  let current = account;
  const seen = new Set<string>();
  while (current && current.type !== "ROOT") {
    if (seen.has(current.guid)) break;
    seen.add(current.guid);
    names.unshift(current.name);
    current = current.parentGuid ? byGuid.get(current.parentGuid) : undefined;
  }
  return names.join(":");
}

/**
 * Desktop GnuCash's File -> Import -> Import Accounts from CSV: accepts
 * the same Type / Full Account Name / Account Name / Code / Description /
 * Account Color / Notes / Symbol / Namespace / Hidden / Tax Info /
 * Placeholder columns its Export Account Tree to CSV writes. Additive:
 * existing paths are skipped, missing commodities are created, and rows
 * whose parent is not present are skipped with a clear reason.
 */
export function importAccountsCsv(
  document: GncXmlDocument,
  csv: string,
  options: ImportCsvOptions = {},
): ImportAccountsResult {
  const table = parseCsvTable(csv);
  if (table.header.length === 0) {
    throw new GncXmlError("The CSV file is empty.");
  }
  const cols = mapColumns(table.header, {
    type: ["type"],
    fullname: ["fullaccountname", "fullname", "accountpath"],
    name: ["accountname", "name"],
    code: ["accountcode", "code"],
    description: ["description"],
    color: ["accountcolor", "color"],
    notes: ["notes"],
    symbol: ["symbol"],
    namespace: ["namespace"],
    hidden: ["hidden"],
    taxInfo: ["taxinfo", "taxrelated"],
    placeholder: ["placeholder"],
  });
  if (cols.type == null || (cols.fullname == null && cols.name == null)) {
    throw new GncXmlError(
      "Account CSV needs at least Type and Full Account Name (or Account Name) columns.",
    );
  }
  const nextGuid = options.nextGuid ?? newGuid;
  const defaultCurrency = options.defaultCurrency ?? "USD";
  const accounts = document.accounts();
  const root = accounts.find((account) => account.type === "ROOT");
  const pathToGuid = new Map<string, string>();
  for (const account of accounts) {
    if (account.type === "ROOT") continue;
    pathToGuid.set(fullPathOf(accounts, account), account.guid);
  }
  const createdCommodities: Array<{ space: string; id: string }> = [];
  const rows = table.rows
    .map((row, index) => ({ row, line: index + 2 }))
    .map((entry) => ({
      ...entry,
      type: cell(entry.row, cols.type).toUpperCase(),
      fullName: cell(entry.row, cols.fullname) || cell(entry.row, cols.name) || "",
    }))
    .sort((left, right) => {
      const depth = left.fullName.split(":").length - right.fullName.split(":").length;
      return depth !== 0 ? depth : left.line - right.line;
    });
  const result: ImportAccountsResult = {
    created: [],
    skipped_existing: [],
    skipped_rows: [],
    created_commodities: createdCommodities,
  };
  for (const { row, line, type, fullName } of rows) {
    if (!type || type === "ROOT") continue;
    if (!ACCOUNT_TYPES.includes(type as AccountType)) {
      result.skipped_rows.push({ line, reason: `unknown account type "${type}"` });
      continue;
    }
    const segments = fullName
      .split(":")
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);
    const name = cell(row, cols.name) || segments.at(-1) || "";
    if (!name || name.length > 200) {
      result.skipped_rows.push({ line, reason: "missing account name" });
      continue;
    }
    if (segments.length === 0) segments.push(name);
    const path = segments.join(":");
    if (pathToGuid.has(path)) {
      result.skipped_existing.push(path);
      continue;
    }
    const parentPath = segments.slice(0, -1).join(":");
    const parentGuid = parentPath
      ? (pathToGuid.get(parentPath) ?? null)
      : (root?.guid ?? null);
    if (parentPath && !parentGuid) {
      result.skipped_rows.push({
        line,
        reason: `parent account "${parentPath}" not found`,
      });
      continue;
    }
    const symbol = cell(row, cols.symbol);
    const namespace = cell(row, cols.namespace) || (symbol ? "CURRENCY" : "");
    const commodity: CommodityRef =
      symbol && namespace
        ? { space: namespace, id: symbol }
        : { space: "CURRENCY", id: defaultCurrency };
    try {
      ensureCommodity(document, commodity, createdCommodities);
      const fraction =
        document
          .commodities()
          .find((item) => item.space === commodity.space && item.id === commodity.id)
          ?.fraction ?? 100;
      const account = document.createAccount(
        {
          name: segments.at(-1) ?? name,
          type,
          parentGuid,
          commodity,
          commodityScu: fraction,
          ...(cell(row, cols.code) ? { code: cell(row, cols.code) } : {}),
          ...(cell(row, cols.description)
            ? { description: cell(row, cols.description) }
            : {}),
          ...(cell(row, cols.notes) ? { notes: cell(row, cols.notes) } : {}),
          ...(cell(row, cols.color) ? { color: cell(row, cols.color) } : {}),
          hidden: parseBool(cell(row, cols.hidden), false),
          placeholder: parseBool(cell(row, cols.placeholder), false),
          taxRelated: parseBool(cell(row, cols.taxInfo), false),
        },
        nextGuid(),
      );
      pathToGuid.set(path, account.guid);
      result.created.push({ account_id: account.guid, path, type });
    } catch (error) {
      result.skipped_rows.push({
        line,
        reason: error instanceof Error ? error.message : "could not create account",
      });
    }
  }
  return result;
}

// MARK: - Import Prices from CSV

export interface ImportPricesResult {
  readonly created: Array<{
    price_id: string;
    commodity: string;
    currency: string;
    date: string;
    price: string;
  }>;
  skipped_duplicates: number;
  readonly skipped_rows: Array<{ line: number; reason: string }>;
  readonly created_commodities: Array<{ space: string; id: string }>;
}

/**
 * Desktop GnuCash's File -> Import -> Import Prices from CSV: reads rows
 * of Date, Namespace, Symbol, Currency, Price (optionally Type and
 * Source), resolves or creates the commodities, and inserts prices into
 * the Price Database with exact rational values. Exact duplicates are
 * skipped rather than duplicated.
 */
export function importPricesCsv(
  document: GncXmlDocument,
  csv: string,
  options: ImportCsvOptions = {},
): ImportPricesResult {
  const table = parseCsvTable(csv);
  if (table.header.length === 0) {
    throw new GncXmlError("The CSV file is empty.");
  }
  const cols = mapColumns(table.header, {
    date: ["date", "pricedate"],
    namespace: ["namespace", "commoditynamespace", "space"],
    symbol: ["symbol", "commodity", "commoditysymbol", "mnemonic", "ticker"],
    currency: ["currency", "currencyid", "currencymnemonic"],
    currencyNamespace: ["currencynamespace", "currencyspace"],
    price: ["price", "amount", "value", "pricevalue"],
    type: ["type", "pricetype"],
    source: ["source", "pricesource"],
  });
  if (cols.date == null || cols.symbol == null || cols.price == null) {
    throw new GncXmlError(
      "Price CSV needs Date, Symbol (or Commodity) and Price columns.",
    );
  }
  const nextGuid = options.nextGuid ?? newGuid;
  const defaultCurrency = options.defaultCurrency ?? "USD";
  const createdCommodities: Array<{ space: string; id: string }> = [];
  const result: ImportPricesResult = {
    created: [],
    skipped_duplicates: 0,
    skipped_rows: [],
    created_commodities: createdCommodities,
  };
  for (const [index, row] of table.rows.entries()) {
    const line = index + 2;
    const date = parseImportDate(cell(row, cols.date));
    if (!date) {
      result.skipped_rows.push({ line, reason: "invalid or missing date" });
      continue;
    }
    const symbol = cell(row, cols.symbol);
    if (!symbol) {
      result.skipped_rows.push({ line, reason: "missing symbol" });
      continue;
    }
    const namespace = cell(row, cols.namespace) || "CURRENCY";
    const currencyId = cell(row, cols.currency) || defaultCurrency;
    const currencyNamespace = cell(row, cols.currencyNamespace) || "CURRENCY";
    const rawPrice = cell(row, cols.price);
    let price: ReturnType<typeof parseDecimal>;
    try {
      price = parseDecimal(rawPrice);
    } catch {
      result.skipped_rows.push({ line, reason: `invalid price "${rawPrice}"` });
      continue;
    }
    if (price.num <= 0n) {
      result.skipped_rows.push({ line, reason: "price must be greater than zero" });
      continue;
    }
    const type = cell(row, cols.type) || "last";
    const source = cell(row, cols.source) || "user:price-editor";
    const commodityRef = { space: namespace, id: symbol };
    const currencyRef = { space: currencyNamespace, id: currencyId };
    const time = gncTimestamp(date);
    const duplicate = document
      .prices()
      .some(
        (existing) =>
          existing.commodity.space === commodityRef.space &&
          existing.commodity.id === commodityRef.id &&
          existing.currency.space === currencyRef.space &&
          existing.currency.id === currencyRef.id &&
          existing.time === time &&
          existing.type === type &&
          existing.source === source &&
          equalsMoney(existing.value, price),
      );
    if (duplicate) {
      result.skipped_duplicates += 1;
      continue;
    }
    try {
      ensureCommodity(document, commodityRef, createdCommodities);
      ensureCommodity(document, currencyRef, createdCommodities);
      const created = document.createPrice(
        {
          commodity: commodityRef,
          currency: currencyRef,
          time,
          type,
          source,
          value: price,
        },
        nextGuid(),
      );
      result.created.push({
        price_id: created.guid,
        commodity: `${commodityRef.space}:${commodityRef.id}`,
        currency: `${currencyRef.space}:${currencyRef.id}`,
        date,
        price: formatRational(price),
      });
    } catch (error) {
      result.skipped_rows.push({
        line,
        reason: error instanceof Error ? error.message : "could not create price",
      });
    }
  }
  return result;
}

// MARK: - Import Customers and Vendors from CSV

export type BusinessImportKind = "customer" | "vendor";

export interface ImportBusinessResult {
  readonly kind: BusinessImportKind;
  readonly created: Array<{ id: string; name: string; number: string }>;
  readonly skipped_existing: string[];
  readonly skipped_rows: Array<{ line: number; reason: string }>;
}

const BUSINESS_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  shippingAddressLine4: ["shippingaddressline4", "shippingaddress4", "shipaddr4"],
  shippingAddressLine3: ["shippingaddressline3", "shippingaddress3", "shipaddr3"],
  shippingAddressLine2: ["shippingaddressline2", "shippingaddress2", "shipaddr2"],
  shippingAddressLine1: ["shippingaddressline1", "shippingaddress1", "shipaddr1"],
  shippingAddressName: ["shippingaddressname", "shippingname", "shipaddrname"],
  shippingPhone: ["shippingphone", "shipphone"],
  shippingFax: ["shippingfax", "shipfax"],
  shippingEmail: ["shippingemail", "shipemail"],
  addressLine4: ["addressline4", "address4", "addr4"],
  addressLine3: ["addressline3", "address3", "addr3"],
  addressLine2: ["addressline2", "address2", "addr2"],
  addressLine1: ["addressline1", "address1", "addr1"],
  addressName: ["addressname", "addrname"],
  creditLimit: ["creditlimit", "credit"],
  taxIncluded: ["taxincluded", "taxinc", "taxincludedpricing"],
  taxOverride: ["taxoverride", "usett", "usetaxtable"],
  taxTable: ["taxtable", "taxtableid"],
  terms: ["terms", "termsid", "billingterms", "billingterm"],
  discount: ["discount", "discountpercent", "discountpercentage"],
  number: ["customernumber", "vendornumber", "number", "id"],
  name: ["customername", "vendorname", "name"],
  currency: ["currency", "currencyid"],
  active: ["active"],
  phone: ["phone", "addrphone"],
  fax: ["fax", "addr_fax"],
  email: ["email", "addremail"],
  notes: ["notes", "note"],
};

function resolveTaxIncluded(value: string, fallback: TaxIncludedMode): TaxIncludedMode {
  const text = value.trim().toUpperCase();
  if (text === "YES" || text === "NO" || text === "USEGLOBAL") return text;
  if (text) {
    const parsed = parseBooleanStrict(text);
    if (parsed !== null) return parsed ? "YES" : "NO";
  }
  return fallback;
}

/**
 * Desktop GnuCash's File -> Import -> Import Customers and Vendors from a
 * text CSV: creates customers or vendors additively from the common
 * contact/address/terms/tax/discount/credit-limit columns. Existing
 * records (matching customer/vendor id or case-insensitive name) are
 * skipped, and terms/tax tables may be referenced by guid or name.
 */
export function importCustomersVendorsCsv(
  document: GncXmlDocument,
  kind: BusinessImportKind,
  csv: string,
  options: ImportCsvOptions = {},
): ImportBusinessResult {
  const table = parseCsvTable(csv);
  if (table.header.length === 0) {
    throw new GncXmlError("The CSV file is empty.");
  }
  const cols = mapColumns(table.header, BUSINESS_COLUMNS);
  if (cols.name == null) {
    throw new GncXmlError(
      `The ${kind} CSV needs a Name (or ${kind === "customer" ? "Customer Name" : "Vendor Name"}) column.`,
    );
  }
  const nextGuid = options.nextGuid ?? newGuid;
  const defaultCurrency = options.defaultCurrency ?? "USD";
  const existing = (
    kind === "customer" ? document.customers() : document.vendors()
  ).map((party) => ({
    guid: party.guid,
    name: party.name.trim().toLowerCase(),
    number:
      kind === "customer"
        ? (party as { readonly customerNumber: string }).customerNumber
            .trim()
            .toLowerCase()
        : (party as { readonly vendorNumber: string }).vendorNumber
            .trim()
            .toLowerCase(),
  }));
  const result: ImportBusinessResult = {
    kind,
    created: [],
    skipped_existing: [],
    skipped_rows: [],
  };
  const resolveTerms = (value: string): string | null | "missing" => {
    const text = value.trim();
    if (!text) return null;
    const byGuid = document.billTerm(text);
    if (byGuid) return byGuid.guid;
    const byName = document
      .billTerms()
      .find((term) => term.name.trim().toLowerCase() === text.toLowerCase());
    return byName ? byName.guid : "missing";
  };
  const resolveTaxTable = (value: string): string | null | "missing" => {
    const text = value.trim();
    if (!text) return null;
    const byGuid = document.taxTable(text);
    if (byGuid) return byGuid.guid;
    const byName = document
      .taxTables()
      .find((table_) => table_.name.trim().toLowerCase() === text.toLowerCase());
    return byName ? byName.guid : "missing";
  };
  for (const [index, row] of table.rows.entries()) {
    const line = index + 2;
    const name = cell(row, cols.name);
    if (!name || name.length > 200) {
      result.skipped_rows.push({ line, reason: "missing name" });
      continue;
    }
    const number = cell(row, cols.number);
    const duplicate = existing.some(
      (party) =>
        (number && party.number === number.toLowerCase()) ||
        party.name === name.toLowerCase(),
    );
    if (duplicate) {
      result.skipped_existing.push(number || name);
      continue;
    }
    const terms = resolveTerms(cell(row, cols.terms));
    if (terms === "missing") {
      result.skipped_rows.push({ line, reason: "unknown billing term" });
      continue;
    }
    const taxTable = resolveTaxTable(cell(row, cols.taxTable));
    if (taxTable === "missing") {
      result.skipped_rows.push({ line, reason: "unknown tax table" });
      continue;
    }
    const currency = cell(row, cols.currency) || defaultCurrency;
    let discount = money(0n);
    if (cols.discount != null && cell(row, cols.discount)) {
      try {
        discount = parseDecimal(cell(row, cols.discount));
      } catch {
        result.skipped_rows.push({ line, reason: "invalid discount percentage" });
        continue;
      }
      if (discount.num < 0n || discount.num > discount.denom * 100n) {
        result.skipped_rows.push({
          line,
          reason: "discount must be between 0 and 100",
        });
        continue;
      }
    }
    let creditLimit = money(0n);
    if (cols.creditLimit != null && cell(row, cols.creditLimit)) {
      try {
        creditLimit = parseDecimal(cell(row, cols.creditLimit));
      } catch {
        result.skipped_rows.push({ line, reason: "invalid credit limit" });
        continue;
      }
      if (creditLimit.num < 0n) {
        result.skipped_rows.push({ line, reason: "credit limit cannot be negative" });
        continue;
      }
    }
    const activeRaw = cell(row, cols.active);
    const active = activeRaw ? parseBooleanStrict(activeRaw) : true;
    if (active === null) {
      result.skipped_rows.push({ line, reason: "invalid active flag" });
      continue;
    }
    const taxIncluded = resolveTaxIncluded(
      cell(row, cols.taxIncluded),
      kind === "customer" ? "USEGLOBAL" : "YES",
    );
    const taxOverride = parseBool(cell(row, cols.taxOverride), false);
    const addressName = cell(row, cols.addressName);
    const addressLine1 = cell(row, cols.addressLine1);
    const addressLine2 = cell(row, cols.addressLine2);
    const addressLine3 = cell(row, cols.addressLine3);
    const addressLine4 = cell(row, cols.addressLine4);
    const phone = cell(row, cols.phone);
    const fax = cell(row, cols.fax);
    const email = cell(row, cols.email);
    const notes = cell(row, cols.notes);
    try {
      if (kind === "customer") {
        const created = document.createCustomer(
          {
            name,
            ...(number ? { customerNumber: number } : {}),
            ...(addressName ? { addressName } : {}),
            ...(addressLine1 ? { addressLine1 } : {}),
            ...(addressLine2 ? { addressLine2 } : {}),
            ...(addressLine3 ? { addressLine3 } : {}),
            ...(addressLine4 ? { addressLine4 } : {}),
            ...(phone ? { phone } : {}),
            ...(fax ? { fax } : {}),
            ...(email ? { email } : {}),
            ...(notes ? { notes } : {}),
            ...(cell(row, cols.shippingAddressName)
              ? { shippingAddressName: cell(row, cols.shippingAddressName) }
              : {}),
            ...(cell(row, cols.shippingAddressLine1)
              ? { shippingAddressLine1: cell(row, cols.shippingAddressLine1) }
              : {}),
            ...(cell(row, cols.shippingAddressLine2)
              ? { shippingAddressLine2: cell(row, cols.shippingAddressLine2) }
              : {}),
            ...(cell(row, cols.shippingAddressLine3)
              ? { shippingAddressLine3: cell(row, cols.shippingAddressLine3) }
              : {}),
            ...(cell(row, cols.shippingAddressLine4)
              ? { shippingAddressLine4: cell(row, cols.shippingAddressLine4) }
              : {}),
            ...(cell(row, cols.shippingPhone)
              ? { shippingPhone: cell(row, cols.shippingPhone) }
              : {}),
            ...(cell(row, cols.shippingFax)
              ? { shippingFax: cell(row, cols.shippingFax) }
              : {}),
            ...(cell(row, cols.shippingEmail)
              ? { shippingEmail: cell(row, cols.shippingEmail) }
              : {}),
            termsGuid: terms,
            taxIncluded,
            taxOverride,
            taxTableGuid: taxTable,
            discount,
            creditLimit,
            currency: { space: "CURRENCY", id: currency },
          },
          nextGuid(),
        );
        const finalCustomer =
          active === false
            ? document.updateCustomer(created.guid, { active: false })
            : created;
        existing.push({
          guid: finalCustomer.guid,
          name: finalCustomer.name.toLowerCase(),
          number: finalCustomer.customerNumber.toLowerCase(),
        });
        result.created.push({
          id: finalCustomer.guid,
          name: finalCustomer.name,
          number: finalCustomer.customerNumber,
        });
      } else {
        const created = document.createVendor(
          {
            name,
            ...(number ? { vendorNumber: number } : {}),
            ...(addressName ? { addressName } : {}),
            ...(addressLine1 ? { addressLine1 } : {}),
            ...(addressLine2 ? { addressLine2 } : {}),
            ...(addressLine3 ? { addressLine3 } : {}),
            ...(addressLine4 ? { addressLine4 } : {}),
            ...(phone ? { phone } : {}),
            ...(fax ? { fax } : {}),
            ...(email ? { email } : {}),
            ...(notes ? { notes } : {}),
            termsGuid: terms,
            taxIncluded,
            taxOverride,
            taxTableGuid: taxTable,
            currency: { space: "CURRENCY", id: currency },
          },
          nextGuid(),
        );
        const finalVendor =
          active === false
            ? document.updateVendor(created.guid, { active: false })
            : created;
        existing.push({
          guid: finalVendor.guid,
          name: finalVendor.name.toLowerCase(),
          number: finalVendor.vendorNumber.toLowerCase(),
        });
        result.created.push({
          id: finalVendor.guid,
          name: finalVendor.name,
          number: finalVendor.vendorNumber,
        });
      }
    } catch (error) {
      result.skipped_rows.push({
        line,
        reason: error instanceof Error ? error.message : `could not create ${kind}`,
      });
    }
  }
  return result;
}
