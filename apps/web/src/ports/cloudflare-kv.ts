// SPDX-License-Identifier: AGPL-3.0-only
import type { KeyValueStore } from "../../../../packages/testkit/src/ports.ts";

export interface KvPutOptions {
  /** Seconds until this key expires on its own -- Cloudflare KV's own
   * `expirationTtl`. Used for entries that are only ever meant to be
   * read for a bounded window (e.g. a one-time checkout confirmation
   * link), so a forgotten entry doesn't sit in KV forever. */
  readonly expirationTtl?: number;
}

export interface KvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: KvPutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    keys: Array<{ name: string }>;
    list_complete?: boolean;
    cursor?: string;
  }>;
}

export function cloudflareKv(namespace: KvNamespaceLike): KeyValueStore {
  return {
    get: (key) => namespace.get(key),
    put: (key, value) => namespace.put(key, value),
    delete: (key) => namespace.delete(key),
    list: async (prefix) =>
      (await namespace.list({ prefix })).keys.map((key) => key.name).sort(),
  };
}
