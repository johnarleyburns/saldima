// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Customer/vendor Owner Report shaping: desktop GnuCash's Customer/Vendor
 * Report lists each posted invoice/bill and its linked payments from the
 * real GnuCash lot assignments, carrying a running balance, with the same
 * aging summary embedded. Pure and DO-free so both the web page and the MCP
 * tool render the exact same numbers.
 */

import {
  addDays,
  addMoney,
  type GncXmlDocument,
  GncXmlError,
  type Money,
  money,
  multiplyMoney,
  negateMoney,
  type XmlBill,
  type XmlInvoice,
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

export interface OwnerReport {
  readonly kind: "customer" | "vendor";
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
      (total, entry) => addMoney(total, multiplyMoney(entry.quantity, entry.unitPrice)),
      ZERO,
    );
}

function billTotal(document: GncXmlDocument, bill: XmlBill): Money {
  return document
    .billEntries(bill.guid)
    .reduce(
      (total, entry) => addMoney(total, multiplyMoney(entry.quantity, entry.unitPrice)),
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
 * One customer or vendor's posted invoice/bill and payment history through
 * `asOf` (inclusive), signed so charges are positive, credit notes are
 * negative, and payments are negative reductions of the running balance.
 */
export function ownerReport(
  document: GncXmlDocument,
  kind: "customer" | "vendor",
  ownerGuid: string,
  asOf: string,
): OwnerReport {
  requireIsoDate(asOf, "as_of");
  const customer = kind === "customer" ? document.customer(ownerGuid) : undefined;
  const vendor = kind === "vendor" ? document.vendor(ownerGuid) : undefined;
  const ownerRecord = customer ?? vendor;
  if (!ownerRecord) {
    throw new GncXmlError(
      `unknown ${kind === "customer" ? "customer_id" : "vendor_id"} "${ownerGuid}"`,
    );
  }
  const isCustomer = kind === "customer";
  const documents = isCustomer
    ? (document.invoices() as Array<XmlInvoice | XmlBill>).filter(
        (entry): entry is XmlInvoice =>
          "customerGuid" in entry && entry.customerGuid === ownerGuid,
      )
    : (document.bills() as Array<XmlInvoice | XmlBill>).filter(
        (entry): entry is XmlBill =>
          "vendorGuid" in entry && entry.vendorGuid === ownerGuid,
      );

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
    const total = isCustomer
      ? invoiceTotal(document, invoice)
      : billTotal(document, bill);
    const ledgerAccountGuid = isCustomer
      ? (invoice.receivableAccountGuid ?? null)
      : (bill.payableAccountGuid ?? null);
    const lotGuid = entry.postLotGuid ?? null;
    const postedTransactionGuid = entry.postedTransactionGuid ?? null;
    const type: OwnerReportEvent["type"] = isCustomer
      ? total.num < 0n
        ? "Credit Note"
        : "Invoice"
      : total.num < 0n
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
            number: transaction.num,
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

    const terms = entry.termsGuid ? document.billTerm(entry.termsGuid) : undefined;
    const dueDate =
      terms?.dueDays !== null && terms?.dueDays !== undefined
        ? addDays(day, terms.dueDays)
        : day;
    const outstanding = outstandingByDocument.get(entry.guid) ?? ZERO;
    agingItems.push({
      guid: entry.guid,
      kind: isCustomer ? "invoice" : "bill",
      number,
      party: ownerRecord.name,
      date: day,
      dueDate,
      total,
      outstanding,
    });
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

  const address = (
    isCustomer && customer
      ? [customer.addressName, customer.addressLine1, customer.addressLine2]
      : [vendor?.addressLine1 ?? ""]
  )
    .map((part) => part.trim())
    .filter(Boolean)
    .join(", ");
  return {
    kind,
    asOf,
    owner: {
      guid: ownerRecord.guid,
      name: ownerRecord.name,
      number: isCustomer
        ? (customer?.customerNumber ?? "")
        : (vendor?.vendorNumber ?? ""),
      email: ownerRecord.email,
      phone: ownerRecord.phone,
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
