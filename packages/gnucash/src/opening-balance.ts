// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Desktop GnuCash's `gnc_account_create_opening_balance` /
 * `gnc_find_or_create_equity_account` behaviour, expressed over this app's
 * canonical `GncXmlDocument`:
 *
 * - refuses accounts whose commodity is not a currency;
 * - finds (or creates under the root) one EQUITY account per currency
 *   carrying GnuCash's `equity-type: opening-balance` slot, named
 *   "Opening Balances" for the book's default currency or
 *   "Opening Balances - <CUR>" for any other;
 * - posts one balanced transaction dated as chosen with the target account
 *   at the supplied signed balance and the equity account at its negation,
 *   description "Opening Balance" unless overridden.
 */

import { gncTimestamp } from "./gnc-date.ts";
import type { Guid } from "./guid.ts";
import type { Money } from "./money.ts";
import { negateMoney } from "./money.ts";
import type { GncXmlDocument } from "./xml-document.ts";
import { GncXmlError } from "./xml-document.ts";

export interface CreateOpeningBalanceInput {
  readonly accountGuid: string;
  /** `YYYY-MM-DD`. */
  readonly date: string;
  /** Signed balance in the target account's currency (positive = debit). */
  readonly amount: Money;
  /** Defaults to GnuCash's own "Opening Balance". */
  readonly description?: string;
}

export interface CreateOpeningBalanceIds {
  readonly transaction: Guid;
  readonly targetSplit: Guid;
  readonly equitySplit: Guid;
  /** Used only when a new equity account must be created. */
  readonly equityAccount: Guid;
}

export interface CreateOpeningBalanceResult {
  readonly transactionGuid: string;
  readonly equityAccountGuid: string;
  readonly equityAccountName: string;
  readonly createdEquityAccount: boolean;
}

const OPENING_TYPE = "opening-balance";

/**
 * Posts the opening-balance transaction exactly the way GnuCash's own
 * `gnc_account_create_opening_balance` does. `ids` supplies every GUID so
 * the caller (web route or MCP tool) keeps deterministic GUID generation
 * through `IdGenerator`/`newGuid()`; this pure engine helper never
 * generates ids or touches clocks itself.
 */
export function createOpeningBalance(
  document: GncXmlDocument,
  input: CreateOpeningBalanceInput,
  ids: CreateOpeningBalanceIds,
): CreateOpeningBalanceResult {
  const account = document.account(input.accountGuid);
  if (!account) {
    throw new GncXmlError(`unknown account ${input.accountGuid}`);
  }
  if (account.type === "ROOT") {
    throw new GncXmlError("Cannot post an opening balance to the root account.");
  }
  if (account.placeholder) {
    throw new GncXmlError("Cannot post an opening balance to a placeholder account.");
  }
  if (!account.commodity || account.commodity.space !== "CURRENCY") {
    throw new GncXmlError(
      "Opening balances require a currency account (not a stock, fund or other commodity).",
    );
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
    throw new GncXmlError("date must be YYYY-MM-DD");
  }
  const commodity = account.commodity;
  // GnuCash's book file has no single explicit "default currency" field in
  // the slots this app models; pick the currency most accounts use (the
  // book's working currency), falling back to the first declared currency.
  const currencyCounts = new Map<string, number>();
  for (const entry of document.accounts()) {
    if (entry.type === "ROOT" || entry.type === "TRADING") continue;
    if (!entry.commodity || entry.commodity.space !== "CURRENCY") continue;
    const name = entry.commodity.id;
    currencyCounts.set(name, (currencyCounts.get(name) ?? 0) + 1);
  }
  const defaultCurrency =
    [...currencyCounts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] ??
    document.commodities().find((entry) => entry.space === "CURRENCY")?.id ??
    commodity.id;
  const desiredName =
    commodity.id === defaultCurrency
      ? "Opening Balances"
      : `Opening Balances - ${commodity.id}`;
  const root = document.accounts().find((entry) => entry.type === "ROOT");

  let equityAccount = document
    .accounts()
    .find(
      (entry) =>
        entry.type === "EQUITY" &&
        entry.equityType === OPENING_TYPE &&
        entry.commodity?.space === commodity.space &&
        entry.commodity?.id === commodity.id,
    );
  let createdEquityAccount = false;
  if (!equityAccount) {
    // Reuse a template-created plain "Opening Balances" equity account for
    // this currency if one already exists, marking it with the real slot
    // rather than creating a duplicate same-named sibling.
    const existingPlain = document
      .accounts()
      .find(
        (entry) =>
          entry.type === "EQUITY" &&
          entry.name.trim().toLowerCase() === desiredName.toLowerCase() &&
          entry.commodity?.space === commodity.space &&
          entry.commodity?.id === commodity.id,
      );
    if (existingPlain) {
      equityAccount = document.updateAccount(existingPlain.guid, {
        equityType: OPENING_TYPE,
      });
    } else {
      const fraction = document
        .commodities()
        .find(
          (entry) => entry.space === commodity.space && entry.id === commodity.id,
        )?.fraction;
      equityAccount = document.createAccount(
        {
          name: desiredName,
          type: "EQUITY",
          parentGuid: root?.guid ?? null,
          commodity,
          ...(fraction !== undefined && fraction !== null
            ? { commodityScu: fraction }
            : {}),
          equityType: OPENING_TYPE,
        },
        ids.equityAccount,
      );
      createdEquityAccount = true;
    }
  }

  const timestamp = gncTimestamp(input.date);
  document.postTransaction(
    {
      currency: commodity,
      datePosted: timestamp,
      dateEntered: timestamp,
      description: input.description?.trim() || "Opening Balance",
      splits: [
        { accountGuid: account.guid, value: input.amount },
        { accountGuid: equityAccount.guid, value: negateMoney(input.amount) },
      ],
    },
    { transaction: ids.transaction, splits: [ids.targetSplit, ids.equitySplit] },
  );

  return {
    transactionGuid: ids.transaction,
    equityAccountGuid: equityAccount.guid,
    equityAccountName: equityAccount.name,
    createdEquityAccount,
  };
}
