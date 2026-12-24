// SPDX-License-Identifier: AGPL-3.0-only

interface SqlLike {
  exec(
    query: string,
    ...bindings: Array<string | number | null>
  ): { toArray(): unknown[] };
}

export const CREATE_SIGNUP_TABLES = [
  // One unfinished sign-up. Ids are filled in as they are decided and kept.
  `CREATE TABLE IF NOT EXISTS mcp_gateway_signups (
    flow_hash TEXT PRIMARY KEY,
    search TEXT NOT NULL,
    email TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    book_name TEXT,
    template TEXT,
    user_handle TEXT,
    tenant_id TEXT,
    user_id TEXT,
    billing_token TEXT,
    address TEXT,
    expires_at INTEGER NOT NULL
  )`,
  // Our own copy of each book made here, because KV lags behind its writes.
  `CREATE TABLE IF NOT EXISTS mcp_gateway_new_tenants (
    tenant_id TEXT PRIMARY KEY,
    host TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
] as const;

export interface SignupRow {
  readonly flowHash: string;
  readonly search: string;
  readonly email: string;
  readonly verified: boolean;
  readonly bookName: string | null;
  readonly template: string | null;
  readonly userHandle: string | null;
  readonly tenantId: string | null;
  readonly userId: string | null;
  readonly billingToken: string | null;
  readonly address: string | null;
}

export function insertSignup(
  sql: SqlLike,
  flowHash: string,
  search: string,
  email: string,
  nowMs: number,
  expiresAt: number,
): void {
  sql.exec("DELETE FROM mcp_gateway_signups WHERE expires_at < ?", nowMs);
  sql.exec(
    `INSERT INTO mcp_gateway_signups (flow_hash, search, email, expires_at)
     VALUES (?, ?, ?, ?)`,
    flowHash,
    search,
    email,
    expiresAt,
  );
}

export function readSignup(
  sql: SqlLike,
  flowHash: string,
  nowMs: number,
): SignupRow | null {
  const row = sql
    .exec(
      `SELECT search, email, verified, book_name, template, user_handle, tenant_id,
              user_id, billing_token, address
       FROM mcp_gateway_signups WHERE flow_hash = ? AND expires_at > ?`,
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
    bookName: text(row.book_name),
    template: text(row.template),
    userHandle: text(row.user_handle),
    tenantId: text(row.tenant_id),
    userId: text(row.user_id),
    billingToken: text(row.billing_token),
    address: text(row.address),
  };
}

type Changes = Partial<
  Record<
    | "book_name"
    | "template"
    | "user_handle"
    | "tenant_id"
    | "user_id"
    | "billing_token"
    | "address",
    string
  > & { verified: 1 }
>;

export function updateSignup(sql: SqlLike, flowHash: string, changes: Changes): void {
  // Column names come from the type above, never from a request.
  for (const [column, value] of Object.entries(changes)) {
    sql.exec(
      `UPDATE mcp_gateway_signups SET ${column} = ? WHERE flow_hash = ?`,
      value,
      flowHash,
    );
  }
}

export function deleteSignup(sql: SqlLike, flowHash: string): void {
  sql.exec("DELETE FROM mcp_gateway_signups WHERE flow_hash = ?", flowHash);
}

export interface NewTenant {
  readonly tenantId: string;
  readonly host: string;
  readonly name: string;
  readonly email: string;
}

export function rememberTenant(sql: SqlLike, tenant: NewTenant, nowMs: number): void {
  sql.exec(
    `INSERT INTO mcp_gateway_new_tenants (tenant_id, host, name, email, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id) DO UPDATE SET host = excluded.host`,
    tenant.tenantId,
    tenant.host,
    tenant.name,
    tenant.email,
    nowMs,
  );
}

export function rememberedTenant(sql: SqlLike, tenantId: string): NewTenant | null {
  const row = sql
    .exec(
      "SELECT host, name, email FROM mcp_gateway_new_tenants WHERE tenant_id = ?",
      tenantId,
    )
    .toArray()[0] as { host: string; name: string; email: string } | undefined;
  return row ? { tenantId, ...row } : null;
}

export function tenantsWithEmail(sql: SqlLike, email: string): readonly string[] {
  const rows = sql
    .exec("SELECT tenant_id FROM mcp_gateway_new_tenants WHERE email = ?", email)
    .toArray() as Array<{ tenant_id: string }>;
  return rows.map((row) => row.tenant_id);
}
