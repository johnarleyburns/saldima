// SPDX-License-Identifier: AGPL-3.0-only

import type { BookSnapshot } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import {
  DAILY_BACKUP_CRON,
  MONTHLY_ARCHIVE_CRON,
  runScheduledBackup,
} from "./backup-schedule.ts";
import {
  BookBackupWriter,
  type ErasableBackupBucketLike,
  monthlyArchiveKey,
  REGULAR_BACKUP_RETENTION_DAYS,
  runDailyRotatingBackups,
  runMonthlyArchiveBackup,
  type WriteOnlyR2BucketLike,
  writeOnlyBucket,
} from "./book-backups.ts";
import { BookXmlStore } from "./book-xml-store.ts";
import type { R2BucketLike, R2ObjectLike } from "./ports/cloudflare-r2.ts";

const MASTER_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";

class FakeR2Bucket implements R2BucketLike {
  readonly objects = new Map<string, Uint8Array>();
  readonly deleted: string[] = [];

  async put(key: string, value: Uint8Array): Promise<R2ObjectLike | null> {
    this.objects.set(key, value.slice());
    return this.get(key);
  }

  async get(key: string): Promise<R2ObjectLike | null> {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return {
      etag: "fake",
      async arrayBuffer() {
        return bytes.slice().buffer;
      },
    };
  }

  async delete(key: string): Promise<void> {
    this.deleted.push(key);
    this.objects.delete(key);
  }

  async list(options: {
    prefix: string;
  }): Promise<{ objects: Array<{ key: string }> }> {
    return {
      objects: [...this.objects.keys()]
        .filter((key) => key.startsWith(options.prefix))
        .map((key) => ({ key })),
    };
  }
}

class FakeWriteOnlyBucket implements WriteOnlyR2BucketLike {
  readonly objects = new Map<string, Uint8Array>();
  readonly puts: string[] = [];

  async put(key: string, value: Uint8Array): Promise<{ key: string }> {
    this.puts.push(key);
    this.objects.set(key, value.slice());
    return { key };
  }
}

class FakeRotatingBucket
  extends FakeWriteOnlyBucket
  implements ErasableBackupBucketLike
{
  async list(options: {
    prefix: string;
  }): Promise<{ objects: Array<{ key: string }> }> {
    return {
      objects: [...this.objects.keys()]
        .filter((key) => key.startsWith(options.prefix))
        .map((key) => ({ key })),
    };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

function snapshot(): BookSnapshot {
  return {
    bookGuid: "a".repeat(32),
    currencyCode: "USD",
    fraction: 100,
    accounts: [
      {
        guid: "b".repeat(32),
        name: "Bank",
        type: "BANK",
        parentGuid: null,
        commodityCode: "USD",
        code: "",
        description: "",
      },
      {
        guid: "c".repeat(32),
        name: "Salary",
        type: "INCOME",
        parentGuid: null,
        commodityCode: "USD",
        code: "",
        description: "",
      },
    ],
    transactions: [],
  };
}

async function seedPrimaryBook(
  bucket: FakeR2Bucket,
  tenantId: string,
  bookId: string,
  timestamp: string,
  marker: string,
): Promise<string> {
  const key = `tenants/${tenantId}/books/${bookId}/${timestamp}_00000000-0000-4000-8000-000000000000.gnucash.gz.enc`;
  await bucket.put(key, new TextEncoder().encode(marker));
  return key;
}

describe("book backup writers", () => {
  it("writes one stable daily key per book so repeated saves that day do not grow the bucket", async () => {
    const backup = new FakeWriteOnlyBucket();
    const writer = new BookBackupWriter(backup);
    await writer.saveBook(
      "tenant-1",
      "book-1",
      new Uint8Array([1, 2, 3]),
      "2026-12-17T01:00:00.000Z",
    );
    await writer.saveBook(
      "tenant-1",
      "book-1",
      new Uint8Array([4, 5, 6]),
      "2026-12-17T20:00:00.000Z",
    );
    expect(backup.puts).toEqual([
      "daily/2026-12-17/tenants/tenant-1/books/book-1/book.gnucash.gz.enc",
      "daily/2026-12-17/tenants/tenant-1/books/book-1/book.gnucash.gz.enc",
    ]);
    expect(backup.objects.size).toBe(1);
    expect(
      backup.objects.get(
        "daily/2026-12-17/tenants/tenant-1/books/book-1/book.gnucash.gz.enc",
      ),
    ).toEqual(new Uint8Array([4, 5, 6]));
  });

  it("builds monthly archive keys per book and month", () => {
    expect(monthlyArchiveKey("tenant-1", "book-1", "2026-12")).toBe(
      "monthly/2026-12/tenants/tenant-1/books/book-1/book.gnucash.gz.enc",
    );
  });

  it("narrows a full bucket binding to only put for write-only callers", async () => {
    const fullBucket = new FakeRotatingBucket();
    const narrowed = writeOnlyBucket(fullBucket);
    expect(Object.keys(narrowed)).toEqual(["put"]);
    await narrowed.put("archive-key", new Uint8Array([9]));
    expect(fullBucket.objects.has("archive-key")).toBe(true);
  });
});

describe("BookXmlStore backup mirror", () => {
  it("mirrors the encrypted bytes written to primary R2, not plaintext", async () => {
    const primary = new FakeR2Bucket();
    const backup = new FakeWriteOnlyBucket();
    const store = new BookXmlStore(
      primary,
      "tenant-1",
      MASTER_KEY,
      new BookBackupWriter(backup),
    );
    await store.replace("book-1", snapshot(), "2026-12-17T12:00:00.000Z");

    expect(primary.objects.size).toBe(1);
    expect(backup.objects.size).toBe(1);
    const mirrored = backup.objects.get(
      "daily/2026-12-17/tenants/tenant-1/books/book-1/book.gnucash.gz.enc",
    );
    const primaryBytes = [...primary.objects.values()][0];
    expect(mirrored).toEqual(primaryBytes);
    const text = new TextDecoder("utf-8", { fatal: false }).decode(mirrored);
    expect(text).not.toContain("gnc-v2");
  });

  it("still persists the primary save when the backup mirror fails", async () => {
    const primary = new FakeR2Bucket();
    const failingBackup: WriteOnlyR2BucketLike = {
      async put() {
        throw new Error("backup down");
      },
    };
    const store = new BookXmlStore(
      primary,
      "tenant-1",
      MASTER_KEY,
      new BookBackupWriter(failingBackup),
    );
    await expect(
      store.replace("book-1", snapshot(), "2026-12-17T12:00:00.000Z"),
    ).resolves.toBeDefined();
    expect(primary.objects.size).toBe(1);
    expect(await store.get("book-1")).not.toBeNull();
  });
});

describe("daily rotating backups", () => {
  it("copies only the latest version of each book and ignores receipts/vault objects", async () => {
    const primary = new FakeR2Bucket();
    const backup = new FakeRotatingBucket();
    const oldKey = await seedPrimaryBook(
      primary,
      "tenant-1",
      "book-1",
      "2026-12-15T00:00:00.000Z",
      "old",
    );
    const latestKey = await seedPrimaryBook(
      primary,
      "tenant-1",
      "book-1",
      "2026-12-16T00:00:00.000Z",
      "latest",
    );
    await seedPrimaryBook(
      primary,
      "tenant-1",
      "book-2",
      "2026-12-16T00:00:00.000Z",
      "book2",
    );
    await primary.put(
      "tenants/tenant-1/books/book-1/receipts/receipt.jpg",
      new TextEncoder().encode("receipt"),
    );
    await primary.put(
      "tenants/tenant-1/books/book-1/vault-snapshots/x.enc",
      new TextEncoder().encode("vault"),
    );

    const result = await runDailyRotatingBackups(
      primary,
      backup,
      "2026-12-17T03:00:00.000Z",
    );
    expect(result.books).toBe(2);
    expect(result.written).toBe(2);
    expect(
      new TextDecoder().decode(
        backup.objects.get(
          "daily/2026-12-17/tenants/tenant-1/books/book-1/book.gnucash.gz.enc",
        ),
      ),
    ).toBe("latest");
    expect(
      new TextDecoder().decode(
        backup.objects.get(
          "daily/2026-12-17/tenants/tenant-1/books/book-2/book.gnucash.gz.enc",
        ),
      ),
    ).toBe("book2");
    expect(backup.objects.size).toBe(2);
    // Old primary version is not copied and is never deleted from primary.
    expect(primary.objects.has(oldKey)).toBe(true);
    expect(primary.objects.has(latestKey)).toBe(true);
    expect(primary.deleted).toEqual([]);
  });

  it("rotates daily folders older than the retention window and keeps the boundary day", async () => {
    const primary = new FakeR2Bucket();
    const backup = new FakeRotatingBucket();
    await seedPrimaryBook(
      primary,
      "tenant-1",
      "book-1",
      "2026-12-16T00:00:00.000Z",
      "latest",
    );
    const cutoff = new Date("2026-12-17T00:00:00.000Z");
    cutoff.setUTCDate(cutoff.getUTCDate() - (REGULAR_BACKUP_RETENTION_DAYS - 1));
    const boundaryDay = cutoff.toISOString().slice(0, 10);
    const tooOld = new Date(cutoff);
    tooOld.setUTCDate(tooOld.getUTCDate() - 1);
    const tooOldDay = tooOld.toISOString().slice(0, 10);
    const keepKey = `daily/${boundaryDay}/tenants/t/books/b/book.gnucash.gz.enc`;
    const deleteKey = `daily/${tooOldDay}/tenants/t/books/b/book.gnucash.gz.enc`;
    await backup.put(keepKey, new Uint8Array([1]));
    await backup.put(deleteKey, new Uint8Array([2]));

    const result = await runDailyRotatingBackups(
      primary,
      backup,
      "2026-12-17T03:00:00.000Z",
    );
    expect(result.deleted).toBe(1);
    expect(backup.objects.has(keepKey)).toBe(true);
    expect(backup.objects.has(deleteKey)).toBe(false);
  });
});

describe("monthly archive backup", () => {
  it("writes each book's latest encrypted version into the write-only archive bucket", async () => {
    const primary = new FakeR2Bucket();
    const archive = new FakeWriteOnlyBucket();
    await seedPrimaryBook(
      primary,
      "tenant-1",
      "book-1",
      "2026-12-01T00:00:00.000Z",
      "old",
    );
    await seedPrimaryBook(
      primary,
      "tenant-1",
      "book-1",
      "2026-12-16T00:00:00.000Z",
      "latest",
    );

    const result = await runMonthlyArchiveBackup(
      primary,
      archive,
      "2026-12-17T04:00:00.000Z",
    );
    expect(result.books).toBe(1);
    expect(result.written).toBe(1);
    expect(archive.puts).toEqual([
      "monthly/2026-12/tenants/tenant-1/books/book-1/book.gnucash.gz.enc",
    ]);
    expect(
      new TextDecoder().decode(
        archive.objects.get(
          "monthly/2026-12/tenants/tenant-1/books/book-1/book.gnucash.gz.enc",
        ),
      ),
    ).toBe("latest");
  });
});

describe("scheduled worker dispatch", () => {
  it("routes the daily cron to rotating backups and the monthly cron to the archive", async () => {
    const primary = new FakeR2Bucket();
    const backup = new FakeRotatingBucket();
    const archive = new FakeWriteOnlyBucket();
    await seedPrimaryBook(
      primary,
      "tenant-1",
      "book-1",
      "2026-12-16T00:00:00.000Z",
      "latest",
    );
    await runScheduledBackup(
      {
        cron: DAILY_BACKUP_CRON,
        scheduledTime: Date.parse("2026-12-17T03:00:00.000Z"),
      },
      { R2: primary, BOOK_BACKUPS: backup, BOOK_ARCHIVE: archive },
    );
    expect(backup.objects.size).toBe(1);
    expect(archive.objects.size).toBe(0);

    await runScheduledBackup(
      {
        cron: MONTHLY_ARCHIVE_CRON,
        scheduledTime: Date.parse("2027-01-01T04:00:00.000Z"),
      },
      { R2: primary, BOOK_BACKUPS: backup, BOOK_ARCHIVE: archive },
    );
    expect(archive.objects.size).toBe(1);
    expect(
      archive.objects.has(
        "monthly/2027-01/tenants/tenant-1/books/book-1/book.gnucash.gz.enc",
      ),
    ).toBe(true);
  });

  it("fails loudly if the binding required by a cron is missing", async () => {
    const primary = new FakeR2Bucket();
    await expect(
      runScheduledBackup(
        {
          cron: DAILY_BACKUP_CRON,
          scheduledTime: Date.parse("2026-12-17T03:00:00.000Z"),
        },
        { R2: primary },
      ),
    ).rejects.toThrow("BOOK_BACKUPS");
    await expect(
      runScheduledBackup(
        {
          cron: MONTHLY_ARCHIVE_CRON,
          scheduledTime: Date.parse("2027-01-01T04:00:00.000Z"),
        },
        { R2: primary },
      ),
    ).rejects.toThrow("BOOK_ARCHIVE");
  });
});
