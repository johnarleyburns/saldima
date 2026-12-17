// SPDX-License-Identifier: AGPL-3.0-only

import type { R2BucketLike } from "./ports/cloudflare-r2.ts";
import { epochMsOf, isoFromEpochMs } from "./time/system-clock.ts";

/** How many daily backup folders the regular rotating bucket keeps. */
export const REGULAR_BACKUP_RETENTION_DAYS = 30;

const BACKUP_CONTENT_TYPE = "application/octet-stream";
const BOOK_VERSION_KEY =
  /^tenants\/([^/]+)\/books\/([^/]+)\/([^/]+)_[0-9a-f-]+\.gnucash\.gz\.enc$/;
const DAILY_BACKUP_KEY = /^daily\/(\d{4}-\d{2}-\d{2})\//;

/**
 * The write-only surface the app is allowed to hold for backup buckets.
 * There is deliberately no get/list/delete here: the main app writes copies
 * and has no code path to read or erase them. The monthly archive bucket is
 * bound through this interface only, so archive objects cannot be enumerated,
 * read back, or deleted by the application.
 */
export interface WriteOnlyR2BucketLike {
  put(
    key: string,
    value: Uint8Array,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
}

/**
 * Narrows a real binding to exactly `{ put }` at the application boundary.
 * Even though Cloudflare's R2 binding object has other methods at runtime,
 * callers handed this adapter have no read/list/delete method to call.
 */
export function writeOnlyBucket(bucket: WriteOnlyR2BucketLike): WriteOnlyR2BucketLike {
  return {
    put: (key, value, options) => bucket.put(key, value, options),
  };
}

/** The regular rotating bucket is explicitly erasable so its size stays bounded. */
export interface ErasableBackupBucketLike extends WriteOnlyR2BucketLike {
  list(options: { prefix: string; cursor?: string }): Promise<{
    objects: Array<{ key: string }>;
    truncated?: boolean;
    cursor?: string;
  }>;
  delete(key: string): Promise<void>;
}

export interface BookBackupMirror {
  saveBook(
    tenantId: string,
    bookId: string,
    encrypted: Uint8Array,
    now: string,
  ): Promise<void>;
}

export interface BackupRunResult {
  readonly books: number;
  readonly written: number;
  readonly deleted: number;
}

interface LatestBookVersion {
  readonly tenantId: string;
  readonly bookId: string;
  readonly key: string;
}

function isoDate(value: string | number): string {
  const ms = typeof value === "number" ? value : epochMsOf(value);
  if (!Number.isFinite(ms)) {
    throw new RangeError("invalid backup timestamp");
  }
  return isoFromEpochMs(ms);
}

function backupDay(value: string | number): string {
  return isoDate(value).slice(0, 10);
}

function backupMonth(value: string | number): string {
  return isoDate(value).slice(0, 7);
}

function previousDay(day: string, days: number): string {
  const ms = epochMsOf(`${day}T00:00:00.000Z`) - days * 24 * 60 * 60 * 1000;
  return isoFromEpochMs(ms).slice(0, 10);
}

export function dailyBackupKey(tenantId: string, bookId: string, day: string): string {
  return `daily/${day}/tenants/${tenantId}/books/${bookId}/book.gnucash.gz.enc`;
}

export function monthlyArchiveKey(
  tenantId: string,
  bookId: string,
  month: string,
): string {
  return `monthly/${month}/tenants/${tenantId}/books/${bookId}/book.gnucash.gz.enc`;
}

/**
 * Writes the latest encrypted book bytes into the regular rotating bucket.
 * A fixed per-day key means multiple saves on the same day overwrite that
 * day's backup instead of growing the bucket; the scheduled rotation keeps
 * at most `REGULAR_BACKUP_RETENTION_DAYS` day folders.
 */
export class BookBackupWriter implements BookBackupMirror {
  constructor(private readonly backup: WriteOnlyR2BucketLike) {}

  async saveBook(
    tenantId: string,
    bookId: string,
    encrypted: Uint8Array,
    now: string,
  ): Promise<void> {
    const day = backupDay(now);
    await this.backup.put(dailyBackupKey(tenantId, bookId, day), encrypted, {
      httpMetadata: { contentType: BACKUP_CONTENT_TYPE },
    });
  }
}

async function listAllKeys(
  bucket: { list: R2BucketLike["list"] },
  prefix: string,
): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list(cursor ? { prefix, cursor } : { prefix });
    for (const object of page.objects) keys.push(object.key);
    if (!page.truncated || !page.cursor) break;
    cursor = page.cursor;
  }
  return keys;
}

/**
 * Finds one latest encrypted book-version key per tenant/book. Non-version
 * objects sharing the prefix (receipts, vault snapshots) are ignored exactly
 * like `BookXmlStore`.
 */
async function latestBookVersions(primary: R2BucketLike): Promise<LatestBookVersion[]> {
  const keys = (await listAllKeys(primary, "tenants/")).sort();
  const latest = new Map<string, LatestBookVersion>();
  for (const key of keys) {
    const match = BOOK_VERSION_KEY.exec(key);
    if (!match) continue;
    const tenantId = match[1];
    const bookId = match[2];
    if (!tenantId || !bookId) continue;
    latest.set(`${tenantId}\u0000${bookId}`, { tenantId, bookId, key });
  }
  return [...latest.values()].sort((left, right) =>
    left.tenantId === right.tenantId
      ? left.bookId.localeCompare(right.bookId)
      : left.tenantId.localeCompare(right.tenantId),
  );
}

async function copyLatestBooks(
  primary: R2BucketLike,
  write: (book: LatestBookVersion, bytes: Uint8Array) => Promise<void>,
): Promise<{ books: number; written: number }> {
  const books = await latestBookVersions(primary);
  let written = 0;
  for (const book of books) {
    const object = await primary.get(book.key);
    if (!object) continue;
    const bytes = new Uint8Array(await object.arrayBuffer());
    await write(book, bytes);
    written += 1;
  }
  return { books: books.length, written };
}

/** Copies every book's latest encrypted version into the regular rotating bucket. */
export async function runDailyRotatingBackups(
  primary: R2BucketLike,
  backup: ErasableBackupBucketLike,
  now: string | number,
): Promise<BackupRunResult> {
  const day = backupDay(now);
  const { books, written } = await copyLatestBooks(primary, async (book, bytes) => {
    await backup.put(dailyBackupKey(book.tenantId, book.bookId, day), bytes, {
      httpMetadata: { contentType: BACKUP_CONTENT_TYPE },
    });
  });
  const deleted = await pruneRotatingBackups(backup, day);
  return { books, written, deleted };
}

/**
 * Deletes daily backup folders older than the retention window. Only the
 * rotating bucket is ever pruned; primary R2 versions are never touched.
 */
export async function pruneRotatingBackups(
  backup: ErasableBackupBucketLike,
  currentDay: string,
): Promise<number> {
  const cutoff = previousDay(currentDay, REGULAR_BACKUP_RETENTION_DAYS - 1);
  const keys = await listAllKeys(backup, "daily/");
  let deleted = 0;
  for (const key of keys) {
    const match = DAILY_BACKUP_KEY.exec(key);
    const day = match?.[1];
    if (!day || day >= cutoff) continue;
    await backup.delete(key);
    deleted += 1;
  }
  return deleted;
}

/** Copies each book's latest encrypted version into the monthly archive bucket. */
export async function runMonthlyArchiveBackup(
  primary: R2BucketLike,
  archive: WriteOnlyR2BucketLike,
  now: string | number,
): Promise<BackupRunResult> {
  const month = backupMonth(now);
  const { books, written } = await copyLatestBooks(primary, async (book, bytes) => {
    await archive.put(monthlyArchiveKey(book.tenantId, book.bookId, month), bytes, {
      httpMetadata: { contentType: BACKUP_CONTENT_TYPE },
    });
  });
  return { books, written, deleted: 0 };
}
