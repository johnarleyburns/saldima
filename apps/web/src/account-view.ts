// SPDX-License-Identifier: AGPL-3.0-only

import type { GncXmlDocument, XmlAccount } from "@saldima/gnucash";

/**
 * An account shaped for API/tool consumption: the same fields the `/app/accounts`
 * page already has (via `Book`'s own `AccountRow`), plus the full colon-path
 * desktop GnuCash shows in its account picker -- useful off the register page,
 * where a bare name is ambiguous between e.g. two "Checking" accounts.
 */
export interface AccountView {
  readonly guid: string;
  readonly name: string;
  readonly path: string;
  readonly type: string;
  readonly code: string;
  readonly description: string;
  readonly placeholder: boolean;
  readonly hidden: boolean;
  readonly currency: string | null;
}

/** `"Assets:Bank:Checking"`-style full path, the way desktop GnuCash's account picker shows it. */
export function accountPath(document: GncXmlDocument, account: XmlAccount): string {
  const names: string[] = [account.name];
  let parentGuid = account.parentGuid;
  const seen = new Set<string>([account.guid]);
  while (parentGuid) {
    const parent = document.account(parentGuid);
    if (!parent || seen.has(parent.guid)) break;
    seen.add(parent.guid);
    if (parent.parentGuid !== null) names.unshift(parent.name);
    parentGuid = parent.parentGuid;
  }
  return names.join(":");
}

/** The account's full path, or its bare guid if it no longer exists (never throws). */
export function accountPathOrGuid(
  document: GncXmlDocument,
  accountGuid: string,
): string {
  const account = document.account(accountGuid);
  return account ? accountPath(document, account) : accountGuid;
}

export function toAccountView(
  document: GncXmlDocument,
  account: XmlAccount,
): AccountView {
  return {
    guid: account.guid,
    name: account.name,
    path: accountPath(document, account),
    type: account.type,
    code: account.code,
    description: account.description,
    placeholder: account.placeholder,
    hidden: account.hidden,
    currency: account.commodity?.id ?? null,
  };
}
