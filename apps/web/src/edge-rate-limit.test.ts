// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { InMemoryKeyValueStore } from "../../../packages/testkit/src/storage/memory-kv.ts";
import { tryConsumeRateLimit } from "./edge-rate-limit.ts";

describe("tryConsumeRateLimit", () => {
  it("allows up to the cap within one window, then blocks", async () => {
    const kv = new InMemoryKeyValueStore();
    const nowMs = 1_000_000_000_000;
    for (let i = 0; i < 3; i += 1) {
      expect(await tryConsumeRateLimit(kv, "k", 3, 3600, nowMs)).toBe(true);
    }
    expect(await tryConsumeRateLimit(kv, "k", 3, 3600, nowMs)).toBe(false);
    // A later request still within the same window stays blocked too.
    expect(await tryConsumeRateLimit(kv, "k", 3, 3600, nowMs + 10_000)).toBe(false);
  });

  it("resets once the window has fully elapsed", async () => {
    const kv = new InMemoryKeyValueStore();
    const nowMs = 1_000_000_000_000;
    expect(await tryConsumeRateLimit(kv, "k", 1, 60, nowMs)).toBe(true);
    expect(await tryConsumeRateLimit(kv, "k", 1, 60, nowMs)).toBe(false);
    // 60s window, 61s later: a fresh window, allowed again.
    expect(await tryConsumeRateLimit(kv, "k", 1, 60, nowMs + 61_000)).toBe(true);
  });

  it("tracks independent keys independently", async () => {
    const kv = new InMemoryKeyValueStore();
    const nowMs = 1_000_000_000_000;
    expect(await tryConsumeRateLimit(kv, "email:a@example.test", 1, 3600, nowMs)).toBe(
      true,
    );
    expect(await tryConsumeRateLimit(kv, "email:a@example.test", 1, 3600, nowMs)).toBe(
      false,
    );
    // A different key's budget is untouched by the first key's cap.
    expect(await tryConsumeRateLimit(kv, "email:b@example.test", 1, 3600, nowMs)).toBe(
      true,
    );
  });

  it("gives the KV entry a TTL a little past the window, so an idle key expires on its own", async () => {
    const puts: Array<{
      key: string;
      options: { expirationTtl?: number } | undefined;
    }> = [];
    const kv = new InMemoryKeyValueStore();
    const spyKv = {
      get: (key: string) => kv.get(key),
      put: (key: string, value: string, options?: { expirationTtl?: number }) => {
        puts.push({ key, options });
        return kv.put(key, value);
      },
    };
    await tryConsumeRateLimit(spyKv, "k", 5, 3600, 1_000_000_000_000);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.options?.expirationTtl).toBe(3600 + 60);
  });
});
