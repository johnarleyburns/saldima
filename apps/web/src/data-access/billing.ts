// SPDX-License-Identifier: AGPL-3.0-only

import type { BillingState } from "../billing.ts";

interface SqlLike {
  exec(
    query: string,
    ...bindings: Array<string | number | null>
  ): { toArray(): Array<Record<string, unknown>> };
}

/**
 * The tenant's single subscription record (`gcw_billing`, one row, `id =
 * 1`), written only from the Stripe webhook via `/internal/billing`. No row
 * means "never billed through Stripe" (local dev, self-hosted, or a tenant
 * that predates this table) and is never gated -- see `billing.ts`.
 */
export const CREATE_BILLING_TABLE = `CREATE TABLE IF NOT EXISTS gcw_billing (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  customer_id TEXT,
  subscription_id TEXT,
  status TEXT NOT NULL,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  cancel_at INTEGER,
  event_created INTEGER NOT NULL,
  updated_at TEXT NOT NULL
)`;

export function readBillingState(sql: SqlLike): BillingState | null {
  const row = sql
    .exec(
      `SELECT customer_id, subscription_id, status, cancel_at_period_end, cancel_at,
              event_created
       FROM gcw_billing WHERE id = 1`,
    )
    .toArray()[0];
  if (!row) return null;
  return {
    customerId: typeof row.customer_id === "string" ? row.customer_id : null,
    subscriptionId:
      typeof row.subscription_id === "string" ? row.subscription_id : null,
    status: String(row.status),
    cancelAtPeriodEnd: Number(row.cancel_at_period_end) === 1,
    cancelAt: typeof row.cancel_at === "number" ? row.cancel_at : null,
    eventCreated: Number(row.event_created),
  };
}

export function writeBillingState(
  sql: SqlLike,
  state: BillingState,
  now: string,
): void {
  sql.exec(
    `INSERT INTO gcw_billing
       (id, customer_id, subscription_id, status, cancel_at_period_end, cancel_at,
        event_created, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       customer_id = excluded.customer_id,
       subscription_id = excluded.subscription_id,
       status = excluded.status,
       cancel_at_period_end = excluded.cancel_at_period_end,
       cancel_at = excluded.cancel_at,
       event_created = excluded.event_created,
       updated_at = excluded.updated_at`,
    state.customerId,
    state.subscriptionId,
    state.status,
    state.cancelAtPeriodEnd ? 1 : 0,
    state.cancelAt,
    state.eventCreated,
    now,
  );
}
