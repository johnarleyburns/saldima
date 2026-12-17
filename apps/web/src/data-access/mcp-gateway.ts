// SPDX-License-Identifier: AGPL-3.0-only

interface ExecLike {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

/** Gateway OAuth rows are ephemeral coordination state, never book data. */
export function deleteGatewayPendingAuthorization(
  sql: ExecLike,
  handleHash: string,
): void {
  sql.exec(
    "DELETE FROM mcp_gateway_pending_authorizations WHERE handle_hash = ?",
    handleHash,
  );
}

export function deleteGatewayCode(sql: ExecLike, codeHash: string): void {
  sql.exec("DELETE FROM mcp_gateway_codes WHERE code_hash = ?", codeHash);
}
