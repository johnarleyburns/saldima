// SPDX-License-Identifier: AGPL-3.0-only

interface SqlLike {
  exec(
    query: string,
    ...bindings: Array<string | number | null>
  ): { toArray(): unknown[] };
}

export const CREATE_RECOVERY_TABLE = `CREATE TABLE IF NOT EXISTS mcp_gateway_recoveries (
  flow_hash TEXT PRIMARY KEY,
  search TEXT NOT NULL,
  email TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  tenant_id TEXT,
  user_id TEXT,
  user_handle TEXT,
  proof TEXT,
  expires_at INTEGER NOT NULL
)`;

export interface RecoveryRow {
  readonly flowHash: string;
  readonly search: string;
  readonly email: string;
  readonly verified: boolean;
  /** The four below are set together, once the book agrees to go on. */
  readonly tenantId: string | null;
  readonly userId: string | null;
  readonly userHandle: string | null;
  readonly proof: string | null;
}

export function insertRecovery(
  sql: SqlLike,
  flowHash: string,
  search: string,
  email: string,
  nowMs: number,
  expiresAt: number,
): void {
  sql.exec("DELETE FROM mcp_gateway_recoveries WHERE expires_at < ?", nowMs);
  sql.exec(
    `INSERT INTO mcp_gateway_recoveries (flow_hash, search, email, expires_at)
     VALUES (?, ?, ?, ?)`,
    flowHash,
    search,
    email,
    expiresAt,
  );
}

export function readRecovery(
  sql: SqlLike,
  flowHash: string,
  nowMs: number,
): RecoveryRow | null {
  const row = sql
    .exec(
      `SELECT search, email, verified, tenant_id, user_id, user_handle, proof
       FROM mcp_gateway_recoveries WHERE flow_hash = ? AND expires_at > ?`,
      flowHash,
      nowMs,
    )
    .toArray()[0] as Record<string, string | number | null> | undefined;
  if (!row) return null;
  const text = (value: string | number | null | undefined) =>
    typeof value === "string" ? value : null;
  return {
    flowHash,
    search: String(row.search),
    email: String(row.email),
    verified: row.verified === 1,
    tenantId: text(row.tenant_id),
    userId: text(row.user_id),
    userHandle: text(row.user_handle),
    proof: text(row.proof),
  };
}

export function markRecoveryVerified(sql: SqlLike, flowHash: string): void {
  sql.exec(
    "UPDATE mcp_gateway_recoveries SET verified = 1 WHERE flow_hash = ?",
    flowHash,
  );
}

export function allowRecovery(
  sql: SqlLike,
  flowHash: string,
  granted: {
    readonly tenantId: string;
    readonly userId: string;
    readonly userHandle: string;
    readonly proof: string;
  },
): void {
  sql.exec(
    `UPDATE mcp_gateway_recoveries
     SET tenant_id = ?, user_id = ?, user_handle = ?, proof = ? WHERE flow_hash = ?`,
    granted.tenantId,
    granted.userId,
    granted.userHandle,
    granted.proof,
    flowHash,
  );
}

export function deleteRecovery(sql: SqlLike, flowHash: string): void {
  sql.exec("DELETE FROM mcp_gateway_recoveries WHERE flow_hash = ?", flowHash);
}
