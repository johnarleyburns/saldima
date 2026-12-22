// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Customer/vendor/employee/job Owner Report shaping: desktop GnuCash's
 * Customer/Vendor/Employee/Job Reports list each posted invoice/bill and its linked payments from the
 * real GnuCash lot assignments, carrying a running balance, with the same
 * aging summary embedded. Pure and DO-free so both the web page and the MCP
 * tool render the exact same numbers.
 */

import {
  addMoney,
  businessDueDate,
  type GncXmlDocument,
  GncXmlError,
  type Money,
  money,
  negateMoney,
  type XmlBill,
  type XmlEmployee,
  type XmlInvoice,
  type XmlJob,
  type XmlTransaction,
} from "@saldima/gnucash";
import { type AgingItemInput, type AgingReport, agingReport } from "./report-extras.ts";

export interface OwnerReportEvent {
  readonly date: string;
  readonly type: "Invoice" | "Credit Note" | "Bill" | "Vendor Credit" | "Payment";
  readonly documentGuid: string | null;
  readonly transactionGuid: string | null;
  readonly number: string;
  readonly description: string;
  readonly amount: Money;
  readonly runningBalance: Money;
}

export type OwnerReportKind = "customer" | "vendor" | "employee" | "job";

/**
 * Book-wide A/R or A/P aging as of `asOf`: merges each owner's as-of Owner
 * Report aging so future-dated documents and payments received after the
 * as-of date are excluded consistently with Owner Report.
 */
export function documentAgingReport(
  document: GncXmlDocument,
  kind: "receivable" | "payable",
  asOf: string,
): AgingReport {
  requireIsoDate(asOf, "as_of");
  const calls: Array<[OwnerReportKind, string]> =
    kind === "receivable"
      ? [
          ...document
            .customers()
            .map((customer): [OwnerReportKind, string] => ["customer", customer.guid]),
          ...document
            .jobs()
            .filter((job) => job.ownerType !== "gncVendor")
            .map((job): [OwnerReportKind, string] => ["job", job.guid]),
        ]
      : [
          ...document
            .vendors()
            .map((vendor): [OwnerReportKind, string] => ["vendor", vendor.guid]),
          ...document
            .employees()
            .map((employee): [OwnerReportKind, string] => ["employee", employee.guid]),
          ...document
            .jobs()
            .filter((job) => job.ownerType === "gncVendor")
            .map((job): [OwnerReportKind, string] => ["job", job.guid]),
        ];
  const items: AgingItemInput[] = [];
  for (const [ownerKind, ownerGuid] of calls) {
    const report = ownerReport(document, ownerKind, ownerGuid, asOf);
    for (const row of report.aging.rows) {
      items.push({
        guid: row.guid,
        kind: row.kind,
        number: row.number,
        party: row.party,
        date: row.date,
        dueDate: row.dueDate,
        total: row.total,
        outstanding: row.outstanding,
      });
    }
  }
  return agingReport(items, kind, asOf);
}

export interface OwnerReport {
  readonly kind: OwnerReportKind;
  readonly asOf: string;
  readonly owner: {
    readonly guid: string;
    readonly name: string;
    readonly number: string;
    readonly email: string;
    readonly phone: string;
    readonly address: string;
  };
  readonly events: readonly OwnerReportEvent[];
  readonly totals: {
    readonly charged: Money;
    readonly paid: Money;
    readonly outstanding: Money;
  };
  readonly aging: AgingReport;
}

const ZERO = money(0n);

function requireIsoDate(value: string, label: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new GncXmlError(`${label} must be YYYY-MM-DD`);
  }
}

function invoiceTotal(document: GncXmlDocument, invoice: XmlInvoice): Money {
  return document
    .invoiceEntries(invoice.guid)
    .reduce(
      (total, entry) => addMoney(total, document.calculateEntryTotals(entry).total),
      ZERO,
    );
}

function billTotal(document: GncXmlDocument, bill: XmlBill): Money {
  return document
    .billEntries(bill.guid)
    .reduce(
      (total, entry) => addMoney(total, document.calculateEntryTotals(entry).total),
      ZERO,
    );
}

function sortedTransactions(
  document: GncXmlDocument,
  accountGuid: string,
): readonly XmlTransaction[] {
  return document.transactionsMatching({ accountGuid }).transactions;
}

/**
 * One customer/vendor/employee/job's posted invoice/bill and payment history
 * through `asOf` (inclusive), signed so charges are positive, credit notes
 * are negative, and payments are negative reductions of the running balance.
 */
export function ownerReport(
  document: GncXmlDocument,
  kind: OwnerReportKind,
  ownerGuid: string,
  asOf: string,
): OwnerReport {
  requireIsoDate(asOf, "as_of");
  const customer = kind === "customer" ? document.customer(ownerGuid) : undefined;
  const vendor = kind === "vendor" ? document.vendor(ownerGuid) : undefined;
  const employee = kind === "employee" ? document.employee(ownerGuid) : undefined;
  const job = kind === "job" ? document.job(ownerGuid) : undefined;
  const ownerRecord = customer ?? vendor ?? employee ?? job;
  if (!ownerRecord) {
    throw new GncXmlError(`unknown ${kind}_id "${ownerGuid}"`);
  }
  const jobIsCustomerJob =
    job !== undefined && (job as XmlJob).ownerType !== "gncVendor";
  const isCustomer = kind === "customer" || (kind === "job" && jobIsCustomerJob);
  const ownerName =
    customer?.name ??
    vendor?.name ??
    (employee as XmlEmployee | undefined)?.username ??
    (job as XmlJob | undefined)?.name ??
    "";
  const ownerType =
    kind === "customer"
      ? "gncCustomer"
      : kind === "vendor"
        ? "gncVendor"
        : kind === "employee"
          ? "gncEmployee"
          : "gncJob";
  const sourceDocuments: ReadonlyArray<XmlInvoice | XmlBill> = isCustomer
    ? (document.invoices() as Array<XmlInvoice | XmlBill>)
    : (document.bills() as Array<XmlInvoice | XmlBill>);
  const documents = sourceDocuments.filter((entry) => {
    if (entry.ownerType !== ownerType) return false;
    if (entry.ownerGuid === ownerGuid) return true;
    if (kind === "customer" && "customerGuid" in entry) {
      return (entry as XmlInvoice).customerGuid === ownerGuid;
    }
    if (kind === "vendor" && "vendorGuid" in entry) {
      return (entry as XmlBill).vendorGuid === ownerGuid;
    }
    return false;
  });

  const events: OwnerReportEvent[] = [];
  const outstandingByDocument = new Map<string, Money>();
  const agingItems: AgingItemInput[] = [];
  const transactionCache = new Map<string, readonly XmlTransaction[]>();

  for (const entry of documents) {
    if (!entry.datePosted) continue; // drafts are not part of the ledger report
    const day = entry.datePosted.slice(0, 10);
    if (day > asOf) continue;
    const invoice = entry as XmlInvoice;
    const bill = entry as XmlBill;
    const number = isCustomer ? invoice.invoiceNumber : bill.billNumber;
    const rawTotal = isCustomer
      ? invoiceTotal(document, invoice)
      : billTotal(document, bill);
    const isCredit = entry.isCreditNote || rawTotal.num < 0n;
    const total = isCredit ? negateMoney(rawTotal) : rawTotal;
    const ledgerAccountGuid = isCustomer
      ? (invoice.receivableAccountGuid ?? null)
      : (bill.payableAccountGuid ?? null);
    const lotGuid = entry.postLotGuid ?? null;
    const postedTransactionGuid = entry.postedTransactionGuid ?? null;
    const type: OwnerReportEvent["type"] = isCustomer
      ? isCredit
        ? "Credit Note"
        : "Invoice"
      : isCredit
        ? "Vendor Credit"
        : "Bill";
    events.push({
      date: day,
      type,
      documentGuid: entry.guid,
      transactionGuid: postedTransactionGuid,
      number,
      description: entry.notes || `${type} ${number}`,
      amount: total,
      runningBalance: ZERO,
    });
    outstandingByDocument.set(entry.guid, addMoney(ZERO, total));

    if (ledgerAccountGuid && lotGuid) {
      let transactions = transactionCache.get(ledgerAccountGuid);
      if (!transactions) {
        transactions = sortedTransactions(document, ledgerAccountGuid);
        transactionCache.set(ledgerAccountGuid, transactions);
      }
      for (const transaction of transactions) {
        if (transaction.guid === postedTransactionGuid) continue;
        const txDay = transaction.datePosted.slice(0, 10);
        if (txDay > asOf) continue;
        for (const split of transaction.splits) {
          if (
            split.accountGuid !== ledgerAccountGuid ||
            split.lotGuid !== lotGuid ||
            split.value.num === 0n
          ) {
            continue;
          }
          const amount = isCustomer ? split.value : negateMoney(split.value);
          events.push({
            date: txDay,
            type: "Payment",
            documentGuid: entry.guid,
            transactionGuid: transaction.guid,
            number: document.transactionDisplayNumber(
              transaction.guid,
              ledgerAccountGuid,
            ),
            description: transaction.description,
            amount,
            runningBalance: ZERO,
          });
          outstandingByDocument.set(
            entry.guid,
            addMoney(outstandingByDocument.get(entry.guid) ?? ZERO, amount),
          );
        }
      }
    }

    const fallbackTermsGuid = (() => {
      if (entry.ownerType === "gncCustomer") {
        return document.customer(entry.ownerGuid)?.termsGuid ?? null;
      }
      if (entry.ownerType === "gncVendor") {
        return document.vendor(entry.ownerGuid)?.termsGuid ?? null;
      }
      if (entry.ownerType === "gncEmployee") {
        return document.employee(entry.ownerGuid)?.termsGuid ?? null;
      }
      if (entry.ownerType === "gncJob") {
        const ownerJob = document.job(entry.ownerGuid);
        if (!ownerJob) return null;
        if (ownerJob.ownerType === "gncCustomer") {
          return document.customer(ownerJob.ownerGuid)?.termsGuid ?? null;
        }
        if (ownerJob.ownerType === "gncVendor") {
          return document.vendor(ownerJob.ownerGuid)?.termsGuid ?? null;
        }
        if (ownerJob.ownerType === "gncEmployee") {
          return document.employee(ownerJob.ownerGuid)?.termsGuid ?? null;
        }
      }
      return null;
    })();
    const termsGuid = entry.termsGuid ?? fallbackTermsGuid;
    const terms = termsGuid ? document.billTerm(termsGuid) : undefined;
    const dueDate = businessDueDate(terms, day);
    const outstanding = outstandingByDocument.get(entry.guid) ?? ZERO;
    if (!isCredit) {
      agingItems.push({
        guid: entry.guid,
        kind: isCustomer ? "invoice" : "bill",
        number,
        party: ownerName,
        date: day,
        dueDate,
        total: rawTotal,
        outstanding,
      });
    }
  }

  events.sort((left, right) => {
    if (left.date !== right.date) return left.date < right.date ? -1 : 1;
    const leftKey = `${left.transactionGuid ?? ""}:${left.documentGuid ?? ""}:${left.type}`;
    const rightKey = `${right.transactionGuid ?? ""}:${right.documentGuid ?? ""}:${right.type}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  let running = ZERO;
  let charged = ZERO;
  let paid = ZERO;
  const withRunning: OwnerReportEvent[] = events.map((event) => {
    running = addMoney(running, event.amount);
    if (event.type === "Payment") {
      paid = addMoney(paid, event.amount);
    } else {
      charged = addMoney(charged, event.amount);
    }
    return { ...event, runningBalance: running };
  });

  const addressParts =
    customer !== undefined
      ? [
          customer.addressName,
          customer.addressLine1,
          customer.addressLine2,
          customer.addressLine3,
          customer.addressLine4,
        ]
      : vendor !== undefined
        ? [
            vendor.addressName,
            vendor.addressLine1,
            vendor.addressLine2,
            vendor.addressLine3,
            vendor.addressLine4,
          ]
        : employee !== undefined
          ? [
              (employee as XmlEmployee).addressName,
              (employee as XmlEmployee).addressLine1,
              (employee as XmlEmployee).addressLine2,
            ]
          : [];
  const address = addressParts
    .map((part) => part.trim())
    .filter(Boolean)
    .join(", ");
  return {
    kind,
    asOf,
    owner: {
      guid: ownerRecord.guid,
      name: ownerName,
      number:
        customer?.customerNumber ??
        vendor?.vendorNumber ??
        (employee as XmlEmployee | undefined)?.employeeId ??
        (job as XmlJob | undefined)?.jobNumber ??
        "",
      email:
        customer?.email ??
        vendor?.email ??
        (employee as XmlEmployee | undefined)?.email ??
        "",
      phone:
        customer?.phone ??
        vendor?.phone ??
        (employee as XmlEmployee | undefined)?.phone ??
        "",
      address,
    },
    events: withRunning,
    totals: {
      charged,
      paid: negateMoney(paid),
      outstanding: running,
    },
    aging: agingReport(agingItems, isCustomer ? "receivable" : "payable", asOf),
  };
}
