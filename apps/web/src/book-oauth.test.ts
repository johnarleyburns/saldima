// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import {
  isAllowedOauthRedirectUri,
  oauthContinueTarget,
  oauthErrorRedirect,
} from "./book.ts";

describe("oauthContinueTarget", () => {
  it("accepts only a same-host /oauth/authorize?... path", () => {
    expect(oauthContinueTarget("/oauth/authorize?client_id=abc&state=1")).toBe(
      "/oauth/authorize?client_id=abc&state=1",
    );
  });

  it("rejects anything that is not exactly that prefix", () => {
    expect(oauthContinueTarget(undefined)).toBe("");
    expect(oauthContinueTarget(null)).toBe("");
    expect(oauthContinueTarget("")).toBe("");
    expect(oauthContinueTarget("/app/books")).toBe("");
    expect(oauthContinueTarget("https://evil.example/oauth/authorize?x=1")).toBe("");
    expect(oauthContinueTarget("/oauth/authorize")).toBe("");
    // Defends against header/log injection through the stored value too.
    expect(oauthContinueTarget("/oauth/authorize?x=1\nSet-Cookie: pwned=1")).toBe("");
  });
});

describe("isAllowedOauthRedirectUri", () => {
  it("allows https redirect URIs", () => {
    expect(isAllowedOauthRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(
      true,
    );
  });

  it("allows http only on loopback hosts", () => {
    expect(isAllowedOauthRedirectUri("http://localhost:33418/callback")).toBe(true);
    expect(isAllowedOauthRedirectUri("http://127.0.0.1:33418/callback")).toBe(true);
    expect(isAllowedOauthRedirectUri("http://[::1]:33418/callback")).toBe(true);
  });

  it("rejects http on a non-loopback host, and any unsafe scheme", () => {
    expect(isAllowedOauthRedirectUri("http://evil.example/callback")).toBe(false);
    expect(isAllowedOauthRedirectUri("javascript:alert(1)")).toBe(false);
    expect(isAllowedOauthRedirectUri("not a url")).toBe(false);
  });
});

describe("oauthErrorRedirect", () => {
  it("builds an RFC 6749 error redirect, carrying state through", () => {
    const url = oauthErrorRedirect(
      "https://claude.ai/callback",
      "access_denied",
      "xyz",
    );
    expect(url).toBe("https://claude.ai/callback?error=access_denied&state=xyz");
  });

  it("omits state when absent and includes error_description when given", () => {
    const url = oauthErrorRedirect(
      "https://claude.ai/callback",
      "invalid_request",
      null,
      "PKCE with S256 is required.",
    );
    expect(url).toBe(
      "https://claude.ai/callback?error=invalid_request&error_description=PKCE+with+S256+is+required.",
    );
  });

  it("returns null for a redirect_uri that is not a valid absolute URL", () => {
    expect(oauthErrorRedirect("not a url", "access_denied", null)).toBeNull();
  });
});
