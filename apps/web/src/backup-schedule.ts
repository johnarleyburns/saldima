// SPDX-License-Identifier: AGPL-3.0-only
import { type DeletionMarker, deletionKey } from "./account-deletion.ts";
import { type PurgeableBucket, type PurgeDeps, purgeAccount } from "./account-purge.ts";
import {
  type ErasableBackupBucketLike,
  runDailyRotatingBackups,
  runMonthlyArchiveBackup,
  type WriteOnlyR2BucketLike,
  writeOnlyBucket,
} from "./book-backups.ts";
import { type EmailEnv, smtpEmailPort } from "./email/port.ts";
import { type FeatureFlagEnv, featureEnabled } from "./feature-flags.ts";
import type { KvNamespaceLike } from "./ports/cloudflare-kv.ts";
import type { R2BucketLike } from "./ports/cloudflare-r2.ts";
import type { ProvisionBookEnv } from "./provision.ts";
import { epochMs } from "./time/system-clock.ts";

/** Daily rotating backup: 03:00 UTC every day. */
export const DAILY_BACKUP_CRON = "0 3 * * *";
/** Monthly write-only archive: 04:00 UTC on the first of each month. */
export const MONTHLY_ARCHIVE_CRON = "0 4 1 * *";

export interface ScheduledEnv extends FeatureFlagEnv, EmailEnv {
  R2: R2BucketLike;
  BOOK_BACKUPS?: ErasableBackupBucketLike;
  BOOK_ARCHIVE?: WriteOnlyR2BucketLike;
  KV?: KvNamespaceLike;
  BOOK?: ProvisionBookEnv["BOOK"];
  MCP_GATEWAY?: ProvisionBookEnv["BOOK"];
  PROVISION_SECRET?: string;
}

export interface ScheduledControllerLike {
  readonly cron: string;
  readonly scheduledTime: number;
}

/**
 * All of these or nothing: a purge that cannot reach one of the places would
 * leave data behind that nothing else looks for.
 */
function purgeDeps(env: ScheduledEnv): PurgeDeps {
  const { R2, BOOK_BACKUPS, KV: kv, BOOK: books, MCP_GATEWAY: gateway } = env;
  const secret = env.PROVISION_SECRET;
  if (!R2 || !BOOK_BACKUPS || !kv || !books || !gateway || !secret) {
    throw new Error("a binding the purge needs is missing");
  }
  return {
    // Real R2 buckets take a list of keys; the port only says one.
    primary: R2 as unknown as PurgeableBucket,
    backups: BOOK_BACKUPS as unknown as PurgeableBucket,
    kv,
    books,
    gateway,
    email: smtpEmailPort(env),
    secret,
    nowMs: epochMs(),
  };
}

/**
 * Tries again whatever a delete request could not finish: the email with the
 * undo link, or ending a card subscription. Then removes the accounts whose
 * seven days are over, if `ACCOUNT_PURGE` is on. One account's trouble never
 * stops the others.
 */
export async function runDeletionFollowUps(env: ScheduledEnv): Promise<void> {
  const { KV: kv, BOOK: books, PROVISION_SECRET: secret } = env;
  if (!kv || !books || !secret) return;
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: deletionKey(""), ...(cursor && { cursor }) });
    for (const { name } of page.keys) {
      const tenantId = name.slice(deletionKey("").length);
      try {
        const raw = (await kv.get(name)) ?? "{}";
        const marker = JSON.parse(raw) as DeletionMarker;
        const purging = featureEnabled(env, "ACCOUNT_PURGE");
        if (marker.wipe) {
          if (purging) await purgeAccount(purgeDeps(env), tenantId, marker);
          continue;
        }
        const response = await books.get(books.idFromName(tenantId)).fetch(
          new Request("https://book.internal/internal/deletion/tick", {
            method: "POST",
            headers: { authorization: `Bearer ${secret}` },
            body: raw,
          }),
        );
        if (!response.ok) throw new Error(`status ${response.status}`);
        const { waiting, due } = (await response.json()) as {
          waiting: boolean;
          due?: boolean;
        };
        // Undone, but its marker could not be removed at the time.
        if (!waiting) await kv.delete(name);
        else if (due && purging) {
          await purgeAccount(purgeDeps(env), tenantId, marker);
        }
      } catch (error) {
        console.error("deletion_follow_up_failed", tenantId, error);
      }
    }
    cursor = page.list_complete === false ? page.cursor : undefined;
  } while (cursor);
}

export async function runScheduledBackup(
  controller: ScheduledControllerLike,
  env: ScheduledEnv,
): Promise<void> {
  if (controller.cron === MONTHLY_ARCHIVE_CRON) {
    if (!env.BOOK_ARCHIVE) {
      throw new Error("BOOK_ARCHIVE binding is required for monthly archive backups");
    }
    await runMonthlyArchiveBackup(
      env.R2,
      writeOnlyBucket(env.BOOK_ARCHIVE),
      controller.scheduledTime,
    );
    return;
  }
  if (!env.BOOK_BACKUPS) {
    throw new Error("BOOK_BACKUPS binding is required for daily rotating backups");
  }
  await runDailyRotatingBackups(env.R2, env.BOOK_BACKUPS, controller.scheduledTime);
  await runDeletionFollowUps(env);
}
