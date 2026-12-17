// SPDX-License-Identifier: AGPL-3.0-only
import { createApp } from "./app.ts";
import { Book } from "./book.ts";
import {
  type ErasableBackupBucketLike,
  runDailyRotatingBackups,
  runMonthlyArchiveBackup,
  type WriteOnlyR2BucketLike,
  writeOnlyBucket,
} from "./book-backups.ts";
import { McpGateway } from "./mcp-gateway.ts";
import type { R2BucketLike } from "./ports/cloudflare-r2.ts";

export { Book, McpGateway };

/** Daily rotating backup: 03:00 UTC every day. */
export const DAILY_BACKUP_CRON = "0 3 * * *";
/** Monthly write-only archive: 04:00 UTC on the first of each month. */
export const MONTHLY_ARCHIVE_CRON = "0 4 1 * *";

export interface ScheduledEnv {
  R2: R2BucketLike;
  BOOK_BACKUPS?: ErasableBackupBucketLike;
  BOOK_ARCHIVE?: WriteOnlyR2BucketLike;
}

export interface ScheduledControllerLike {
  readonly cron: string;
  readonly scheduledTime: number;
}

async function runScheduledBackup(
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
}

export default {
  fetch: createApp().fetch,
  scheduled(controller: ScheduledControllerLike, env: ScheduledEnv): Promise<void> {
    return runScheduledBackup(controller, env);
  },
};

export { runScheduledBackup };
