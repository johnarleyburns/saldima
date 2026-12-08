// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { InMemoryKeyValueStore } from "../../../packages/testkit/src/storage/memory-kv.ts";
import {
  bookAddressEmailText,
  hostsForEmail,
  indexEmailForHost,
} from "./email-lookup.ts";

describe("email -> book address index", () => {
  it("returns no hosts for an email that was never indexed", async () => {
    const kv = new InMemoryKeyValueStore();
    expect(await hostsForEmail(kv, "nobody@example.test")).toEqual([]);
  });

  it("finds a host indexed for an email, case-insensitively", async () => {
    const kv = new InMemoryKeyValueStore();
    await indexEmailForHost(kv, "Owner@Example.test", "acme-dev.saldima.com");
    expect(await hostsForEmail(kv, "owner@example.test")).toEqual([
      "acme-dev.saldima.com",
    ]);
    expect(await hostsForEmail(kv, "OWNER@EXAMPLE.TEST")).toEqual([
      "acme-dev.saldima.com",
    ]);
  });

  it("accumulates multiple hosts for the same email without duplicating one already recorded", async () => {
    const kv = new InMemoryKeyValueStore();
    await indexEmailForHost(kv, "owner@example.test", "acme-dev.saldima.com");
    await indexEmailForHost(kv, "owner@example.test", "beta-dev.saldima.com");
    await indexEmailForHost(kv, "owner@example.test", "acme-dev.saldima.com");
    expect(await hostsForEmail(kv, "owner@example.test")).toEqual([
      "acme-dev.saldima.com",
      "beta-dev.saldima.com",
    ]);
  });

  it("keeps separate emails' hosts separate", async () => {
    const kv = new InMemoryKeyValueStore();
    await indexEmailForHost(kv, "alice@example.test", "alice-dev.saldima.com");
    await indexEmailForHost(kv, "bob@example.test", "bob-dev.saldima.com");
    expect(await hostsForEmail(kv, "alice@example.test")).toEqual([
      "alice-dev.saldima.com",
    ]);
    expect(await hostsForEmail(kv, "bob@example.test")).toEqual([
      "bob-dev.saldima.com",
    ]);
  });

  it("tolerates a corrupted index value instead of throwing", async () => {
    const kv = new InMemoryKeyValueStore();
    await kv.put("email:owner@example.test", "not json");
    expect(await hostsForEmail(kv, "owner@example.test")).toEqual([]);
  });
});

describe("bookAddressEmailText", () => {
  it("writes a single address plainly", () => {
    const text = bookAddressEmailText(["acme-dev.saldima.com"]);
    expect(text).toContain("https://acme-dev.saldima.com");
    expect(text).not.toContain("addresses");
  });

  it("lists every address for an email with more than one book", () => {
    const text = bookAddressEmailText(["acme-dev.saldima.com", "beta-dev.saldima.com"]);
    expect(text).toContain("https://acme-dev.saldima.com");
    expect(text).toContain("https://beta-dev.saldima.com");
    expect(text).toContain("addresses");
  });
});
