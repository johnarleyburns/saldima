// SPDX-License-Identifier: AGPL-3.0-only

interface SqlLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

/**
 * Removes everything the shared gateway holds about one account. Sign-up and
 * recovery rows that name no account yet are short-lived; the expired ones, of
 * whoever, go too, so an address typed there does not outlast the account.
 */
export function purgeGatewayTenant(
  sql: SqlLike,
  tenantId: string,
  nowMs: number,
  dayAgoMs: number,
): void {
  for (const table of [
    "mcp_gateway_pending_authorizations",
    "mcp_gateway_codes",
    "mcp_gateway_new_tenants",
    "mcp_gateway_signups",
    "mcp_gateway_recoveries",
  ]) {
    sql.exec(`DELETE FROM ${table} WHERE tenant_id = ?`, tenantId);
  }
  for (const table of [
    "mcp_gateway_signups",
    "mcp_gateway_recoveries",
    "mcp_gateway_email_codes",
  ]) {
    sql.exec(`DELETE FROM ${table} WHERE expires_at < ?`, nowMs);
  }
  sql.exec("DELETE FROM mcp_gateway_code_sends WHERE sent_at < ?", dayAgoMs);
}
