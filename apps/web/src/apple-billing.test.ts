// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import {
  APPLE_STATUSES,
  appleGrantsAccess,
  appleStatus,
  hasAccess,
} from "./apple-billing.ts";
import { subscriptionGrantsAccess } from "./billing.ts";

const STRIPE = [
  "active",
  "trialing",
  "past_due",
  "unpaid",
  "canceled",
  "incomplete",
  "incomplete_expired",
  "paused",
  "something_new",
];

describe("who may use a book", () => {
  it("opens for either source, across the whole table", () => {
    for (const stripe of [null, ...STRIPE]) {
      for (const apple of [null, ...APPLE_STATUSES]) {
        const paid =
          (stripe !== null && ["active", "trialing", "past_due"].includes(stripe)) ||
          (apple !== null && ["active", "grace"].includes(apple));
        const neverSold = stripe === null && apple === null;
        expect(
          hasAccess(
            stripe === null ? null : { status: stripe },
            apple === null ? null : { status: apple },
          ),
          `stripe ${stripe}, apple ${apple}`,
        ).toBe(paid || neverSold);
      }
    }
  });

  it("changes nothing for a Stripe customer", () => {
    for (const status of STRIPE) {
      expect(hasAccess({ status }, null)).toBe(subscriptionGrantsAccess(status));
    }
  });

  it("refuses an account that has signed up and not paid", () => {
    expect(hasAccess(null, { status: "pending" })).toBe(false);
  });
});

it("reads Apple's status numbers, and no others", () => {
  expect([1, 2, 3, 4, 5].map(appleStatus)).toEqual([
    "active",
    "expired",
    "retry",
    "grace",
    "revoked",
  ]);
  for (const code of [0, 6, "1", null, undefined]) expect(appleStatus(code)).toBeNull();
  expect(APPLE_STATUSES.filter(appleGrantsAccess)).toEqual(["active", "grace"]);
});
