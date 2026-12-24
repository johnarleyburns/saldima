// SPDX-License-Identifier: AGPL-3.0-only

import {
  APPLE_STATUSES,
  type AppleBillingState,
  type AppleStatus,
} from "../apple-billing.ts";

interface SqlLike {
  exec(
    query: string,
    ...bindings: Array<string | number | null>
  ): { toArray(): Array<Record<string, unknown>> };
}

/** One row, `id = 1`. No row means the book has never involved the App Store. */
export const CREATE_APPLE_BILLING_TABLE = `CREATE TABLE IF NOT EXISTS gcw_billing_apple (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  original_transaction_id TEXT,
  product_id TEXT,
  status TEXT NOT NULL,
  expires_at TEXT,
  will_renew INTEGER NOT NULL DEFAULT 0,
  environment TEXT,
  app_account_token TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

export function readAppleBilling(sql: SqlLike): AppleBillingState | null {
  const row = sql
    .exec(
      `SELECT original_transaction_id, product_id, status, expires_at, will_renew,
              environment, app_account_token
       FROM gcw_billing_apple WHERE id = 1`,
    )
    .toArray()[0];
  if (!row) return null;
  const status = APPLE_STATUSES.find((known) => known === row.status);
  const environment = text(row.environment);
  return {
    originalTransactionId: text(row.original_transaction_id),
    productId: text(row.product_id),
    // A status this version does not know must never open the book.
    status: status ?? ("expired" satisfies AppleStatus),
    expiresAt: text(row.expires_at),
    willRenew: Number(row.will_renew) === 1,
    environment:
      environment === "Production" || environment === "Sandbox" ? environment : null,
    appAccountToken: String(row.app_account_token),
  };
}

export function writeAppleBilling(
  sql: SqlLike,
  state: AppleBillingState,
  now: string,
): void {
  sql.exec(
    `INSERT INTO gcw_billing_apple
       (id, original_transaction_id, product_id, status, expires_at, will_renew,
        environment, app_account_token, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       original_transaction_id = excluded.original_transaction_id,
       product_id = excluded.product_id,
       status = excluded.status,
       expires_at = excluded.expires_at,
       will_renew = excluded.will_renew,
       environment = excluded.environment,
       app_account_token = excluded.app_account_token,
       updated_at = excluded.updated_at`,
    state.originalTransactionId,
    state.productId,
    state.status,
    state.expiresAt,
    state.willRenew ? 1 : 0,
    state.environment,
    state.appAccountToken,
    now,
  );
}

/** When Apple was last asked, or a purchase last saved. */
export function appleCheckedAt(sql: SqlLike): string | null {
  const row = sql
    .exec("SELECT updated_at FROM gcw_billing_apple WHERE id = 1")
    .toArray()[0];
  return text(row?.updated_at);
}

export function touchAppleBilling(sql: SqlLike, now: string): void {
  sql.exec("UPDATE gcw_billing_apple SET updated_at = ? WHERE id = 1", now);
}

/**
 * The name this book is reached by, noted at sign-up. KV also has it, but can lag
 * a minute behind a brand-new book, which is just when people subscribe.
 */
export const ADD_APPLE_TENANT_COLUMN =
  "ALTER TABLE gcw_billing_apple ADD COLUMN tenant_id TEXT";

export function noteTenantId(sql: SqlLike, tenantId: string): void {
  sql.exec("UPDATE gcw_billing_apple SET tenant_id = ? WHERE id = 1", tenantId);
}

export function notedTenantId(sql: SqlLike): string | null {
  const row = sql
    .exec("SELECT tenant_id FROM gcw_billing_apple WHERE id = 1")
    .toArray()[0];
  return text(row?.tenant_id);
}
