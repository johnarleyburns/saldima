// SPDX-License-Identifier: AGPL-3.0-only

/**
 * How old the numbers are. A bank feed often stops without an error, so when it
 * last answered is not enough: the newest transaction and the oldest one still
 * waiting for review show how far the book really reaches.
 */

/** One time a bank account's data arrived. `at` is null if it never did. */
export interface BankSource {
  readonly accountGuid: string;
  readonly at: string | null;
  readonly by: "simplefin" | "statement";
}

export interface Freshness {
  readonly bank_updated_at: string | null;
  readonly bank_updated_by: "simplefin" | "statement" | null;
  /** `YYYY-MM-DD` */
  readonly reconciled_on: string | null;
  /** `YYYY-MM-DD`, never later than today. */
  readonly latest_transaction_on: string | null;
  /** `YYYY-MM-DD` of the oldest bank transaction nobody has reviewed yet. */
  readonly waiting_since: string | null;
}

export interface BookFreshness extends Freshness {
  readonly changed_at: string | null;
  /** `YYYY-MM-DD` */
  readonly closed_through: string | null;
}

export const NEVER: Freshness = {
  bank_updated_at: null,
  bank_updated_by: null,
  reconciled_on: null,
  latest_transaction_on: null,
  waiting_since: null,
};

function later(left: string | null, right: string | null): string | null {
  return (left ?? "") > (right ?? "") ? left : right;
}

function earlier(left: string | null, right: string | null): string | null {
  if (left === null || right === null) return left ?? right;
  return left < right ? left : right;
}

function merge(left: Freshness, right: Freshness): Freshness {
  const bank =
    (left.bank_updated_at ?? "") >= (right.bank_updated_at ?? "") ? left : right;
  return {
    bank_updated_at: bank.bank_updated_at,
    bank_updated_by: bank.bank_updated_by,
    reconciled_on: later(left.reconciled_on, right.reconciled_on),
    latest_transaction_on: later(
      left.latest_transaction_on,
      right.latest_transaction_on,
    ),
    waiting_since: earlier(left.waiting_since, right.waiting_since),
  };
}

/** Each map is from account guid to `YYYY-MM-DD`. */
export function freshness(
  sources: readonly BankSource[],
  reconciled: ReadonlyMap<string, string>,
  latestTransaction: ReadonlyMap<string, string>,
  waitingSince: ReadonlyMap<string, string>,
): { byAccount: ReadonlyMap<string, Freshness>; book: Freshness } {
  const byAccount = new Map<string, Freshness>();
  const add = (accountGuid: string, found: Partial<Freshness>): void => {
    const known = byAccount.get(accountGuid) ?? NEVER;
    byAccount.set(accountGuid, merge(known, { ...NEVER, ...found }));
  };
  for (const { accountGuid, at, by } of sources) {
    add(accountGuid, at === null ? {} : { bank_updated_at: at, bank_updated_by: by });
  }
  for (const [guid, day] of reconciled) add(guid, { reconciled_on: day });
  for (const [guid, day] of latestTransaction)
    add(guid, { latest_transaction_on: day });
  for (const [guid, day] of waitingSince) add(guid, { waiting_since: day });
  return { byAccount, book: [...byAccount.values()].reduce(merge, NEVER) };
}

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

function dayText(day: string): string {
  const [year, month, date] = day.slice(0, 10).split("-").map(Number);
  return `${MONTHS[(month ?? 1) - 1]} ${date}, ${year}`;
}

/** In UTC, which `/local-time.js` turns into the reader's own time. */
function moment(at: string): string {
  return `<time datetime="${at}" data-local>${dayText(at)}, ${at.slice(11, 16)} UTC</time>`;
}

function dayOrNever(day: string | null): string {
  return day ? `<time datetime="${day}">${dayText(day)}</time>` : "never";
}

function bankText(fresh: Freshness): string {
  if (!fresh.bank_updated_at) return "never";
  const by = fresh.bank_updated_by === "statement" ? "statement" : "SimpleFIN";
  return `${moment(fresh.bank_updated_at)} (${by})`;
}

/** Under the title of the Accounts page. */
export function freshnessLine(book: BookFreshness, now: string): string {
  const facts = [
    `As of ${moment(now)}`,
    `Last change: ${book.changed_at ? moment(book.changed_at) : "never"}`,
    `Last bank update: ${bankText(book)}`,
    `Newest transaction: ${dayOrNever(book.latest_transaction_on)}`,
    `Last reconciled: ${dayOrNever(book.reconciled_on)}`,
    ...(book.waiting_since
      ? [`Bank items waiting since: ${dayOrNever(book.waiting_since)}`]
      : []),
    ...(book.closed_through
      ? [`Books closed through: ${dayOrNever(book.closed_through)}`]
      : []),
  ];
  return `<p class="muted freshness">${facts.map((fact) => `<span>${fact}</span>`).join(" ")}</p>
<script type="module" src="/local-time.js"></script>`;
}

/** Beside one account, or nothing for one that is not kept against a bank. */
export function accountFreshness(fresh: Freshness | undefined): string {
  if (!fresh || !(fresh.bank_updated_at || fresh.reconciled_on)) return "";
  const facts = [
    `Bank: ${bankText(fresh)}`,
    `Newest: ${dayOrNever(fresh.latest_transaction_on)}`,
    `Reconciled: ${dayOrNever(fresh.reconciled_on)}`,
    ...(fresh.waiting_since
      ? [`Waiting since: ${dayOrNever(fresh.waiting_since)}`]
      : []),
  ];
  return `<span class="muted freshness">${facts.map((fact) => `<span>${fact}</span>`).join(" ")}</span>`;
}
