// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure protocol helpers shared by the universal MCP gateway (`mcp-gateway.ts`)
 * and the per-tenant `Book` DO's internal gateway endpoints. Deliberately
 * imports no accounting/XML/Book code: the gateway must never be able to
 * reach book data directly, only route a tenant-scoped bearer token to that
 * tenant's own `Book` DO.
 */

import { base64UrlToBytes, bytesToBase64Url } from "./auth.ts";

export const GATEWAY_TOKEN_PREFIX = "saldima-mcp-gateway:";
export const GATEWAY_TOKEN_VERSION = "smp1";
export const GATEWAY_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const GATEWAY_PENDING_AUTHORIZATION_SECONDS = 10 * 60;
export const GATEWAY_CODE_SECONDS = 60;
export const GATEWAY_SCOPES_SUPPORTED = [
  "mcp",
  "openid",
  "email",
  "offline_access",
] as const;
export const GATEWAY_DEFAULT_SCOPE = "mcp openid email";

const TENANT_ID = /^tenant-[a-zA-Z0-9-]{1,100}$/;

/** The tenant-side OAuth client id derived from a gateway DCR client id. */
/** The iPhone app's fixed OAuth client; see `docs/companion/SPEC.md` section 7.1. */
export const FIRST_PARTY_CLIENT_ID = "saldima-ios";

export function tenantGatewayClientId(gatewayClientId: string): string {
  return `${GATEWAY_TOKEN_PREFIX}${gatewayClientId}`.slice(0, 200);
}

/**
 * Encodes a tenant's own opaque token behind a tenant-id prefix for the
 * universal gateway. The tenant id is routing metadata (the same public
 * value used in the old book hostnames), not the secret; the tenant `Book`
 * DO remains the sole verifier/revoker of the actual token hash and only
 * accepts its own tokens.
 */
export function encodeGatewayToken(tenantId: string, tenantToken: string): string {
  if (!TENANT_ID.test(tenantId)) {
    throw new RangeError("invalid tenant id for gateway token");
  }
  if (!tenantToken) throw new RangeError("tenant token must be non-empty");
  const encodedTenant = bytesToBase64Url(new TextEncoder().encode(tenantId));
  return `${GATEWAY_TOKEN_VERSION}.${encodedTenant}.${tenantToken}`;
}

export interface DecodedGatewayToken {
  readonly tenantId: string;
  readonly tenantToken: string;
}

export function decodeGatewayToken(token: string): DecodedGatewayToken | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== GATEWAY_TOKEN_VERSION) return null;
  const encodedTenant = parts[1] ?? "";
  const tenantToken = parts[2] ?? "";
  if (!encodedTenant || !tenantToken) return null;
  let tenantId: string;
  try {
    tenantId = new TextDecoder().decode(base64UrlToBytes(encodedTenant));
  } catch {
    return null;
  }
  if (!TENANT_ID.test(tenantId)) return null;
  return { tenantId, tenantToken };
}

/** MCP/OAuth public clients: https always, loopback http for local tools only. */
export function isAllowedOauthRedirectUri(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  return (
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]"
  );
}
