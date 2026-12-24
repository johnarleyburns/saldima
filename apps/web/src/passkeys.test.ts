// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { isLastWayIn, NO_PASSWORD, passkeyName, passkeyRpId } from "./passkeys.ts";

describe("the site a passkey belongs to", () => {
  it("is shared only under the configured domain", () => {
    expect(passkeyRpId("acme.saldima.com", "saldima.com")).toBe("saldima.com");
    expect(passkeyRpId("SALDIMA.com", "saldima.com")).toBe("saldima.com");
    expect(passkeyRpId("notsaldima.com", "saldima.com")).toBe("notsaldima.com");
    expect(passkeyRpId("acme.localhost", undefined)).toBe("acme.localhost");
    expect(passkeyRpId("books.example.org", "")).toBe("books.example.org");
  });
});

describe("removing a passkey", () => {
  it("is refused only when nothing else signs this person in", () => {
    expect(isLastWayIn(1, "pbkdf2$hash", true)).toBe(false);
    expect(isLastWayIn(1, "pbkdf2$hash", false)).toBe(true);
    expect(isLastWayIn(1, NO_PASSWORD, true)).toBe(true);
    expect(isLastWayIn(2, NO_PASSWORD, false)).toBe(false);
  });
});

it("always has a name to show", () => {
  expect(passkeyName("  My iPhone ")).toBe("My iPhone");
  expect(passkeyName("x".repeat(99))).toHaveLength(60);
  for (const empty of ["", "  ", undefined, 7])
    expect(passkeyName(empty)).toBe("Passkey");
});
