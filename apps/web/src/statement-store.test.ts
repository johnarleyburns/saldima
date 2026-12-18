// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import type { R2BucketLike, R2ObjectLike } from "./ports/cloudflare-r2.ts";
import { StatementStore } from "./statement-store.ts";

const MASTER_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";

class FakeR2Bucket implements R2BucketLike {
  private readonly objects = new Map<string, Uint8Array>();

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

describe("StatementStore", () => {
  it("saves and loads a statement round-trip", async () => {
    const bucket = new FakeR2Bucket();
    const store = new StatementStore(bucket, "tenant-1", MASTER_KEY);
    const bytes = new TextEncoder().encode("!Type:Bank\nT100.00\nPChecking\n^\n");

    const relativePath = await store.save("book-1", bytes, "qif");
    expect(relativePath).toMatch(/^statements\/.+\.qif$/);
    expect(await store.load("book-1", relativePath)).toEqual(bytes);
  });

  it("never stores statement bytes in plaintext", async () => {
    const bucket = new FakeR2Bucket();
    const store = new StatementStore(bucket, "tenant-1", MASTER_KEY);
    const bytes = new TextEncoder().encode("P Private payroll payment 9876.54");

    await store.save("book-1", bytes, "qif");
    const listing = await bucket.list({ prefix: "tenants/tenant-1/" });
    for (const { key } of listing.objects) {
      const object = await bucket.get(key);
      if (!object) throw new Error(`missing object ${key}`);
      const stored = new Uint8Array(await object.arrayBuffer());
      const text = new TextDecoder("utf-8", { fatal: false }).decode(stored);
      expect(text).not.toContain("Private payroll payment");
    }
  });

  it("keeps other books and tenants isolated and returns null for missing files", async () => {
    const bucket = new FakeR2Bucket();
    const store = new StatementStore(bucket, "tenant-1", MASTER_KEY);
    const otherTenant = new StatementStore(bucket, "tenant-2", MASTER_KEY);
    const path = await store.save("book-1", new Uint8Array([1, 2, 3]), "csv");

    expect(await store.load("book-2", path)).toBeNull();
    expect(await otherTenant.load("book-1", path)).toBeNull();
    expect(await store.load("book-1", "statements/missing.csv")).toBeNull();
    expect(await store.load("book-1", path)).toEqual(new Uint8Array([1, 2, 3]));
  });
});
