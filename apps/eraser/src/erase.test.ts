// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { eraseKey } from "../../web/src/account-purge.ts";
import { monthlyArchiveKey } from "../../web/src/book-backups.ts";
import { type EraserEnv, eraseDeletedAccounts, refusal } from "./erase.ts";
import worker from "./index.ts";

const NOW = Date.parse("2026-12-24T05:00:00.000Z");
const OLD = JSON.stringify({ requestedAt: "2026-12-17T05:00:00.000Z" });
const RECENT = JSON.stringify({ requestedAt: "2026-12-17T05:00:00.001Z" });
const id = (letter: string) => letter.repeat(64);

/** Lists two at a time, the way R2 and KV page a long list. */
function page<T>(all: readonly T[], cursor: string | undefined) {
  const start = Number(cursor ?? 0);
  const end = start + 2;
  return { items: all.slice(start, end), more: end < all.length, cursor: String(end) };
}

function setUp(files: readonly string[], records: Record<string, string>) {
  const archive = new Set(files);
  const kv = new Map(Object.entries(records));
  const fault = { deletes: Number.POSITIVE_INFINITY };
  const env: EraserEnv = {
    BOOK_ARCHIVE: {
      list: async ({ prefix, delimiter, cursor }) => {
        const keys = [...archive].filter((key) => key.startsWith(prefix)).sort();
        const names = delimiter
          ? [
              ...new Set(
                keys.map((key) =>
                  key.slice(0, key.indexOf(delimiter, prefix.length) + 1),
                ),
              ),
            ]
          : keys;
        const { items, more, cursor: next } = page(names, cursor);
        return {
          objects: delimiter ? [] : items.map((key) => ({ key })),
          delimitedPrefixes: delimiter ? items : [],
          truncated: more,
          ...(more && { cursor: next }),
        };
      },
      delete: async (keys) => {
        if (fault.deletes-- <= 0) throw new Error("crash");
        for (const key of keys) archive.delete(key);
      },
    },
    KV: {
      get: async (key) => kv.get(key) ?? null,
      delete: async (key) => void kv.delete(key),
      list: async ({ prefix, cursor }) => {
        const names = [...kv.keys()].filter((key) => key.startsWith(prefix)).sort();
        const { items, more, cursor: next } = page(names, cursor);
        return {
          keys: items.map((name) => ({ name })),
          list_complete: !more,
          ...(more && { cursor: next }),
        };
      },
    },
  };
  return { env, archive, kv, fault };
}

const MONTHS = ["2026-09", "2026-10", "2026-11", "2026-12"];
const archived = (storageId: string, books = ["x", "y", "z"]) =>
  MONTHS.flatMap((month) =>
    books.map((book) => monthlyArchiveKey(storageId, book, month)),
  );

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("the archive eraser", () => {
  it("removes every month of the listed accounts and nothing else", async () => {
    const kept = [...archived(id("b")), "monthly/readme.txt", "other/file"];
    const t = setUp([...archived(id("a")), ...archived(id("c")), ...kept], {
      [eraseKey(id("a"))]: OLD,
      [eraseKey(id("c"))]: OLD,
      [`tenant:${id("b")}`]: OLD,
    });
    expect(await eraseDeletedAccounts(t.env, NOW)).toEqual({ accounts: 2, files: 24 });
    expect([...t.archive].sort()).toEqual([...kept].sort());
    expect([...t.kv.keys()]).toEqual([`tenant:${id("b")}`]);
  });

  it("refuses ids and records it cannot be sure of, and keeps going", async () => {
    const strange = {
      "erase:": OLD,
      "erase:tenant-0123456789abcdef0123456789abcdef": OLD,
      [`erase:${id("A")}`]: OLD,
      [`erase:${id("a")}/`]: OLD,
      [`erase:${id("a").slice(1)}`]: OLD,
      [`erase:${id("d")}`]: RECENT,
      [`erase:${id("e")}`]: "{}",
      [`erase:${id("f")}`]: "not json",
    };
    const files = ["a", "d", "e", "f"].flatMap((letter) => archived(id(letter)));
    const t = setUp([...files, ...archived(id("9"))], {
      ...strange,
      [eraseKey(id("9"))]: OLD,
    });
    expect(await eraseDeletedAccounts(t.env, NOW)).toEqual({ accounts: 1, files: 12 });
    expect([...t.archive].sort()).toEqual([...files].sort());
    expect(Object.fromEntries(t.kv)).toEqual(strange);
  });

  it("waits exactly seven days", () => {
    expect(refusal(id("a"), OLD, NOW)).toBeNull();
    expect(refusal(id("a"), RECENT, NOW)).toContain("seven days");
    expect(refusal(id("a"), null, NOW)).toContain("cannot be read");
    expect(refusal(id("a"), "null", NOW)).toContain("no date");
  });

  it("keeps the record until every file is gone", async () => {
    const t = setUp(archived(id("a")), { [eraseKey(id("a"))]: OLD });
    t.fault.deletes = 2;
    await eraseDeletedAccounts(t.env, NOW);
    expect(t.archive.size).toBe(6);
    expect(t.kv.size).toBe(1);
    t.fault.deletes = Number.POSITIVE_INFINITY;
    await worker.scheduled({ scheduledTime: NOW }, t.env);
    expect(t.archive.size).toBe(0);
    expect(t.kv.size).toBe(0);
  });
});

describe("what it is allowed to reach", () => {
  const config = (path: string) =>
    JSON.parse(
      readFileSync(new URL(path, import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, ""),
    );

  it("has the archive, the records, and no address", () => {
    const eraser = config("../wrangler.jsonc");
    const { production } = config("../../../wrangler.jsonc").env;
    const archive = production.r2_buckets.find(
      (bucket: { binding: string }) => bucket.binding === "BOOK_ARCHIVE",
    );
    expect(eraser.r2_buckets).toEqual([archive]);
    expect(eraser.kv_namespaces).toEqual(production.kv_namespaces);
    expect(eraser).toMatchObject({ workers_dev: false, preview_urls: false });
    for (const key of ["routes", "route", "durable_objects", "services", "vars"]) {
      expect(eraser).not.toHaveProperty(key);
    }
    expect(Object.keys(worker)).toEqual(["scheduled"]);
  });
});
