// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Removes the monthly archive copies of accounts that were deleted. This is a
 * Worker of its own so that the main app never holds the right to delete from
 * the archive (`docs/companion/SPEC.md` section 9).
 *
 * It acts only on `erase:<storage id>` records, which the main app writes when
 * it has purged an account, and checks each one for itself.
 */

const PREFIX = "erase:";
const STORAGE_ID = /^[0-9a-f]{64}$/;
const MONTH = /^monthly\/\d{4}-\d{2}\/$/;
const WAIT_MS = 7 * 24 * 60 * 60 * 1000;
/** What R2 takes in one request. */
const DELETE_BATCH = 1000;

interface Listing {
  readonly objects: ReadonlyArray<{ readonly key: string }>;
  readonly delimitedPrefixes?: readonly string[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

export interface ArchiveBucket {
  list(options: {
    prefix: string;
    delimiter?: string;
    cursor?: string;
  }): Promise<Listing>;
  delete(keys: string[]): Promise<void>;
}

export interface EraseRecords {
  get(key: string): Promise<string | null>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    readonly keys: ReadonlyArray<{ readonly name: string }>;
    readonly list_complete: boolean;
    readonly cursor?: string;
  }>;
}

export interface EraserEnv {
  readonly BOOK_ARCHIVE: ArchiveBucket;
  readonly KV: EraseRecords;
}

/** Why a record may not be acted on, or null if it may. */
export function refusal(
  storageId: string,
  raw: string | null,
  nowMs: number,
): string | null {
  if (!STORAGE_ID.test(storageId)) return "not a storage id";
  let requestedAt: unknown;
  try {
    requestedAt = (JSON.parse(raw ?? "") as { requestedAt?: unknown } | null)
      ?.requestedAt;
  } catch {
    return "the record cannot be read";
  }
  const requestedMs = typeof requestedAt === "string" ? Date.parse(requestedAt) : NaN;
  if (!Number.isFinite(requestedMs)) return "the record has no date";
  return nowMs - requestedMs < WAIT_MS ? "asked for less than seven days ago" : null;
}

/** One bad record, or one failure, never stops the others. */
export async function eraseDeletedAccounts(
  env: EraserEnv,
  nowMs: number,
): Promise<{ readonly accounts: number; readonly files: number }> {
  let accounts = 0;
  let files = 0;
  let months: readonly string[] | undefined;
  for (const name of await recordNames(env.KV)) {
    const storageId = name.slice(PREFIX.length);
    try {
      const refused = refusal(storageId, await env.KV.get(name), nowMs);
      if (refused) throw new Error(refused);
      months ??= await archiveMonths(env.BOOK_ARCHIVE);
      for (const month of months) {
        files += await eraseUnder(env.BOOK_ARCHIVE, `${month}tenants/${storageId}/`);
      }
      // Last, so a crash before this repeats the whole account.
      await env.KV.delete(name);
      accounts += 1;
    } catch (error) {
      console.error("archive_erase_failed", storageId, error);
    }
  }
  return { accounts, files };
}

async function recordNames(kv: EraseRecords): Promise<readonly string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: PREFIX, ...(cursor && { cursor }) });
    names.push(...page.keys.map((key) => key.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return names;
}

async function archiveMonths(bucket: ArchiveBucket): Promise<readonly string[]> {
  const months: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({
      prefix: "monthly/",
      delimiter: "/",
      ...(cursor && { cursor }),
    });
    months.push(...(page.delimitedPrefixes ?? []).filter((path) => MONTH.test(path)));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return months;
}

async function eraseUnder(bucket: ArchiveBucket, prefix: string): Promise<number> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, ...(cursor && { cursor }) });
    for (const { key } of page.objects) if (key.startsWith(prefix)) keys.push(key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  for (let start = 0; start < keys.length; start += DELETE_BATCH) {
    await bucket.delete(keys.slice(start, start + DELETE_BATCH));
  }
  return keys.length;
}
