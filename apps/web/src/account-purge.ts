// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The only code that removes a customer's data (`docs/companion/SPEC.md`
 * section 9). The daily job runs it, behind `ACCOUNT_PURGE`, for an account
 * whose own book says the seven days are over.
 *
 * A crash anywhere is safe: every step may be repeated, and the book, which
 * knows what there is to remove, goes last. Shared entries are removed only if
 * they still point at this account.
 *
 * Files are kept under the book object's own id (`storageId`), not under the
 * tenant id that KV uses.
 */

import { type DeletionMarker, deletionKey, type WipeNote } from "./account-deletion.ts";
import { sha256Hex } from "./auth.ts";
import type { ErasableBackupBucketLike } from "./book-backups.ts";
import type { DeletionRow } from "./data-access/account-deletion.ts";
import { hostsForEmail, removeHostFromEmail } from "./email-lookup.ts";
import type { KvNamespaceLike } from "./ports/cloudflare-kv.ts";
import type { ProvisionBookEnv, ProvisionEmail } from "./provision.ts";
import { epochMsOf, isoFromEpochMs } from "./time/system-clock.ts";

/** After this long, a last email that cannot be sent is given up on. */
const LAST_EMAIL_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** What R2 takes in one request. */
const DELETE_BATCH = 1000;
const STORAGE_ID = /^[0-9a-f]{64}$/;

/** Tells the separate archive eraser which files to remove. */
export const eraseKey = (storageId: string): string => `erase:${storageId}`;

type Namespace = ProvisionBookEnv["BOOK"];

export interface PurgeableBucket {
  list: ErasableBackupBucketLike["list"];
  delete(keys: string[]): Promise<void>;
}

export interface PurgeDeps {
  readonly primary: PurgeableBucket;
  readonly backups: PurgeableBucket;
  readonly kv: KvNamespaceLike;
  readonly books: Namespace;
  readonly gateway: Namespace;
  readonly email: ProvisionEmail | undefined;
  readonly secret: string;
  readonly nowMs: number;
}

/** What only the book knows about where else it is mentioned. */
export interface PurgeFacts {
  readonly storageId: string;
  readonly email: string;
  readonly requestedAt: string;
  readonly applePays: boolean;
  readonly emails: readonly string[];
  readonly passkeyHandles: readonly string[];
  readonly stripeCustomerId: string | null;
  readonly appleTransactionId: string | null;
}

/** Whether the book lets go: it was asked, it was undoable, and time is up. */
export function purgeDue(row: DeletionRow | null, now: string): row is DeletionRow {
  return row !== null && row.emailSent && row.stripeCancelled && row.purgeAfter <= now;
}

export async function purgeAccount(
  deps: PurgeDeps,
  tenantId: string,
  marker: DeletionMarker,
): Promise<void> {
  const wipe = marker.wipe ?? (await removeAround(deps, tenantId, marker.host));
  await ask(deps, deps.books, tenantId, "/internal/purge/wipe", {});
  await finish(deps, tenantId, wipe);
}

/** Everything except the book itself. */
async function removeAround(
  deps: PurgeDeps,
  tenantId: string,
  markerHost: string,
): Promise<WipeNote> {
  const facts = (await (
    await ask(deps, deps.books, tenantId, "/internal/purge/facts", {})
  ).json()) as PurgeFacts;
  const { storageId } = facts;
  // The files are found by this id alone, so it has to be beyond doubt.
  if (
    !STORAGE_ID.test(storageId) ||
    storageId !== String(deps.books.idFromName(tenantId))
  ) {
    throw new Error("the book gave an id that is not its own");
  }

  await removeFiles(
    deps.primary,
    `tenants/${storageId}/`,
    new RegExp(`^tenants/${storageId}/`),
  );
  await removeFiles(
    deps.backups,
    "daily/",
    new RegExp(`^daily/\\d{4}-\\d{2}-\\d{2}/tenants/${storageId}/`),
  );

  const record = parse(await deps.kv.get(`tenant:${tenantId}`));
  const hosts = distinct([markerHost, record.host]);
  for (const email of distinct([facts.email, record.email, ...facts.emails])) {
    for (const host of hosts) {
      const listed = (await hostsForEmail(deps.kv, email)).includes(host);
      if (listed && (await isFreeOrOurs(deps, `host:${host}`, tenantId))) {
        await removeHostFromEmail(deps.kv, email, host);
      }
    }
  }
  for (const handle of facts.passkeyHandles) {
    const key = `passkey:${handle}`;
    if (parse(await deps.kv.get(key)).tenantId === tenantId) await deps.kv.delete(key);
  }
  for (const key of [
    facts.stripeCustomerId && `stripe:customer:${facts.stripeCustomerId}`,
    facts.appleTransactionId && `apple:otid:${facts.appleTransactionId}`,
    ...hosts.map((host) => `host:${host}`),
  ]) {
    if (key && (await deps.kv.get(key)) === tenantId) await deps.kv.delete(key);
  }
  for (const host of hosts) {
    await ask(deps, deps.books, `claim:${host}`, "/internal/purge/release-claim", {
      tenantId,
    });
  }
  await ask(deps, deps.gateway, "global", "/internal/purge/gateway", { tenantId });
  // Last of these: the addresses above are read from it.
  await deps.kv.delete(`tenant:${tenantId}`);

  const wipe: WipeNote = {
    storageId,
    email: facts.email,
    requestedAt: facts.requestedAt,
    startedAt: isoFromEpochMs(deps.nowMs),
    applePays: facts.applePays,
  };
  await deps.kv.put(
    eraseKey(storageId),
    JSON.stringify({ requestedAt: facts.requestedAt, purgedAt: wipe.startedAt }),
  );
  // Once the book is empty it can answer nothing, so this is noted first.
  await deps.kv.put(
    deletionKey(tenantId),
    JSON.stringify({ host: markerHost, wipe } satisfies DeletionMarker),
  );
  return wipe;
}

/** The book is empty: say so, keep only the day, and forget the address. */
async function finish(
  deps: PurgeDeps,
  tenantId: string,
  wipe: WipeNote,
): Promise<void> {
  const hash = await sha256Hex(`saldima-deleted:${deps.secret}:${tenantId}`);
  await deps.kv.put(`deleted:${hash}`, wipe.startedAt.slice(0, 10));
  try {
    if (!deps.email) throw new Error("no email sender is configured");
    await deps.email.send({ to: wipe.email, ...purgedEmail(wipe.applePays) });
  } catch (error) {
    if (deps.nowMs - epochMsOf(wipe.startedAt) < LAST_EMAIL_DAYS * DAY_MS) throw error;
    console.error("purge_email_given_up", error);
  }
  await deps.kv.delete(deletionKey(tenantId));
}

export function purgedEmail(applePays: boolean): { subject: string; text: string } {
  return {
    subject: "Your Saldima account has been deleted",
    text: [
      "Your Saldima account, its companies, receipts and settings have been deleted, along with our daily backups of them. This can't be undone.",
      "",
      "Encrypted monthly archive copies are erased separately after this.",
      ...(applePays
        ? [
            "",
            "Apple may still be billing you for Saldima, and only you can stop that: https://apps.apple.com/account/subscriptions",
          ]
        : []),
    ].join("\n"),
  };
}

async function ask(
  deps: PurgeDeps,
  namespace: Namespace,
  name: string,
  path: string,
  body: object,
): Promise<Response> {
  const response = await namespace.get(namespace.idFromName(name)).fetch(
    new Request(`https://book.internal${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${deps.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return response;
}

/** `mine` is checked against every key, whatever the listing returned. */
async function removeFiles(
  bucket: PurgeableBucket,
  prefix: string,
  mine: RegExp,
): Promise<void> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, ...(cursor && { cursor }) });
    for (const { key } of page.objects) if (mine.test(key)) keys.push(key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  for (let start = 0; start < keys.length; start += DELETE_BATCH) {
    await bucket.delete(keys.slice(start, start + DELETE_BATCH));
  }
}

async function isFreeOrOurs(
  deps: PurgeDeps,
  key: string,
  tenantId: string,
): Promise<boolean> {
  const holder = await deps.kv.get(key);
  return holder === null || holder === tenantId;
}

function parse(raw: string | null): Readonly<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(raw ?? "{}");
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function distinct(values: readonly unknown[]): readonly string[] {
  const texts = values.filter((value): value is string => typeof value === "string");
  return [...new Set(texts.map((text) => text.trim().toLowerCase()).filter(Boolean))];
}
