// SPDX-License-Identifier: AGPL-3.0-only

import { isTemplateId, type TemplateId } from "@saldima/gnucash";

export const BOOK_COOKIE = "book";
export const DEFAULT_BOOK_ID = "main";
export const DEFAULT_BOOK_NAME = "My book";

export const BOOK_CURRENCIES = ["USD", "EUR", "GBP"] as const;
export type BookCurrency = (typeof BOOK_CURRENCIES)[number];

const BOOK_COOKIE_SECONDS = 365 * 24 * 60 * 60;

/**
 * The cookie wins only when it names a book that still exists; otherwise the
 * oldest book is the safe fallback. A cookie can never point at another tenant
 * because book ids are resolved inside this tenant's Durable Object.
 */
export function resolveBookId(
  cookieValue: string | null,
  bookIds: readonly string[],
): string {
  if (cookieValue && bookIds.includes(cookieValue)) return cookieValue;
  return bookIds[0] ?? DEFAULT_BOOK_ID;
}

/**
 * The sign-in page shows the book's own name instead of the raw internal
 * tenant id, with the id itself kept behind a reveal for support/debugging.
 * A blank, missing or unresolvable name falls back to the tenant id so the
 * page still renders something useful rather than an empty label or an
 * error.
 */
export function signInBookName(
  name: string | null | undefined,
  tenantId: string,
): string {
  const trimmed = name?.trim() ?? "";
  return trimmed || tenantId;
}

export function bookCookie(id: string, secure: boolean): string {
  const attributes = [
    `${BOOK_COOKIE}=${id}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${BOOK_COOKIE_SECONDS}`,
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

export function clearedBookCookie(secure: boolean): string {
  const attributes = [
    `${BOOK_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

/** A filename GnuCash users can recognise, safe for Content-Disposition. */
export function bookExportFilename(name: string): string {
  const safe = name
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${safe || "book"}.gnucash`;
}

export function normaliseCurrency(value: string): string | null {
  const currency = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(currency) ? currency : null;
}

export type BookInputResult =
  | { readonly error: string }
  | { readonly name: string; readonly template: TemplateId; readonly currency: string };

/**
 * The one validation a new book's name/template/currency must pass, shared
 * by the web `/app/books` POST handler (`createBook`) and the MCP
 * `create_book` tool so there is a single implementation of "what makes
 * book input valid," not a second one that can silently drift from it.
 */
export function validateBookInput(
  name: string,
  template: string,
  currencyRaw: string,
): BookInputResult {
  if (!name || name.length > 200) return { error: "Enter a company name." };
  if (!isTemplateId(template)) return { error: "Choose a chart of accounts." };
  const currency = normaliseCurrency(currencyRaw);
  if (!currency) return { error: "Choose a three-letter currency." };
  return { name, template, currency };
}
