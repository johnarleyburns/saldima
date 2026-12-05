// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import {
  bookCookie,
  bookExportFilename,
  clearedBookCookie,
  normaliseCurrency,
  resolveBookId,
  signInBookName,
  validateBookInput,
} from "./books.ts";

describe("book scope", () => {
  it("prefers a known cookie and falls back to the first book", () => {
    expect(resolveBookId("b", ["a", "b"])).toBe("b");
    expect(resolveBookId("zzz", ["a", "b"])).toBe("a");
    expect(resolveBookId(null, ["a", "b"])).toBe("a");
    expect(resolveBookId("main", [])).toBe("main");
  });

  it("sets and clears a scoped book cookie", () => {
    expect(bookCookie("abc", false)).toContain("book=abc");
    expect(bookCookie("abc", true)).toContain("Secure");
    expect(clearedBookCookie(false)).toContain("Max-Age=0");
  });

  it("builds a portable export filename", () => {
    expect(bookExportFilename("My book")).toBe("My-book.gnucash");
    expect(bookExportFilename("  Acme / Ltd  ")).toBe("Acme-Ltd.gnucash");
    expect(bookExportFilename("")).toBe("book.gnucash");
  });

  it("accepts only three-letter currency codes", () => {
    expect(normaliseCurrency(" eur ")).toBe("EUR");
    expect(normaliseCurrency("US")).toBeNull();
    expect(normaliseCurrency("")).toBeNull();
  });

  it("shows the book's own name on the sign-in page, not the tenant id", () => {
    expect(signInBookName("Acme Ltd", "tenant-abc123")).toBe("Acme Ltd");
    expect(signInBookName("  My book  ", "tenant-abc123")).toBe("My book");
  });

  it("falls back to the tenant id when no book name can be resolved", () => {
    expect(signInBookName("", "tenant-abc123")).toBe("tenant-abc123");
    expect(signInBookName("   ", "tenant-abc123")).toBe("tenant-abc123");
    expect(signInBookName(null, "tenant-abc123")).toBe("tenant-abc123");
    expect(signInBookName(undefined, "tenant-abc123")).toBe("tenant-abc123");
  });

  it("validates new-book input the same way for the web form and the MCP tool", () => {
    expect(validateBookInput("Acme Ltd", "small-business", "eur")).toEqual({
      name: "Acme Ltd",
      template: "small-business",
      currency: "EUR",
    });
    expect(validateBookInput("", "personal", "USD")).toEqual({
      error: "Enter a company name.",
    });
    expect(validateBookInput("a".repeat(201), "personal", "USD")).toEqual({
      error: "Enter a company name.",
    });
    expect(validateBookInput("Acme Ltd", "not-a-template", "USD")).toEqual({
      error: "Choose a chart of accounts.",
    });
    expect(validateBookInput("Acme Ltd", "personal", "dollars")).toEqual({
      error: "Choose a three-letter currency.",
    });
  });
});
