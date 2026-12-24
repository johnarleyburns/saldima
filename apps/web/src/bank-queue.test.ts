// SPDX-License-Identifier: AGPL-3.0-only
import { money } from "@saldima/gnucash";
import type { ImportRow } from "@saldima/importers";
import { describe, expect, it } from "vitest";
import { toFetchedBankRows, toImportRow } from "./bank-queue.ts";

const row = (reference: string, cents: bigint, payee = "Coffee"): ImportRow => ({
  date: "2026-01-02",
  amount: money(cents, 100n),
  payee,
  memo: "",
  reference,
  category: "",
  splits: [],
});

describe("bank queue rows", () => {
  it("keeps money exact through the queue and back", () => {
    for (const cents of [-8417n, 5n, 0n, 123456789012345678n]) {
      const [fetched] = toFetchedBankRows([row("t1", cents)]);
      if (!fetched) throw new Error("no row");
      const back = toImportRow({
        ...fetched,
        id: "1",
        bookId: "b",
        linkId: "l",
        status: "pending",
        transactionGuid: null,
        firstSeenAt: "",
        resolvedAt: null,
      });
      expect(back.amount.num * 100n).toBe(cents * back.amount.denom);
      expect(back.reference).toBe("t1");
    }
  });

  it("tells apart rows from a bank that sends no ids, the same way every time", () => {
    const rows = [row("", -500n), row("", -500n), row("", -700n)];
    const ids = toFetchedBankRows(rows).map((fetched) => fetched.simplefinId);
    expect(new Set(ids).size).toBe(3);
    expect(toFetchedBankRows(rows).map((fetched) => fetched.simplefinId)).toEqual(ids);
  });
});
