// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import {
  base32Decode,
  base32Encode,
  base64UrlToBytes,
  bearerSecretMatches,
  bytesToBase64Url,
  clearedSessionCookie,
  decryptSimplefinAccessUrl,
  decryptTotpSecret,
  dummyPasswordHash,
  encryptSimplefinAccessUrl,
  encryptTotpSecret,
  hashPassword,
  InvalidMasterKeyError,
  isSameOrigin,
  isValidMasterKey,
  MASTER_KEY_MIN_BYTES,
  masterKeyBytes,
  newTotpSecret,
  PASSWORD_ITERATIONS,
  readCookie,
  sessionCookie,
  sha256Base64Url,
  sha256Hex,
  totpCode,
  totpMatchedCounter,
  totpUri,
  verifyPassword,
  verifyTotp,
} from "./auth.ts";

describe("password hashing", () => {
  it("stays within Cloudflare WebCrypto's PBKDF2 limit", () => {
    expect(PASSWORD_ITERATIONS).toBeLessThanOrEqual(100_000);
  });
  it("verifies only the right password", async () => {
    const stored = await hashPassword("correct horse battery staple", 1_000);
    expect(stored.startsWith("pbkdf2$1000$")).toBe(true);
    await expect(verifyPassword("correct horse battery staple", stored)).resolves.toBe(
      true,
    );
    await expect(verifyPassword("wrong", stored)).resolves.toBe(false);
  });

  it("rejects malformed stored hashes", async () => {
    await expect(verifyPassword("x", "not-a-hash")).resolves.toBe(false);
    await expect(verifyPassword("x", "pbkdf2$0$a$b")).resolves.toBe(false);
    await expect(verifyPassword("x", "pbkdf2$1000$!!!$b")).resolves.toBe(false);
  });

  it("builds a dummy hash that never verifies but costs the same as a real one", async () => {
    // A low iteration count here keeps this test fast; the critical
    // property under test is the *default* below, not this value.
    const dummy = await dummyPasswordHash(1_000);
    expect(dummy.startsWith("pbkdf2$1000$")).toBe(true);
    await expect(verifyPassword("anything at all", dummy)).resolves.toBe(false);
    await expect(verifyPassword("", dummy)).resolves.toBe(false);
  });

  it("defaults to the real production iteration count, not a cheaper shortcut", async () => {
    // This is the property that actually closes the login timing-oracle
    // finding: `login()` runs this for an unknown email instead of
    // skipping straight to the error page, and it must cost exactly what
    // a real `verifyPassword` call against a real user costs -- a lower
    // default here would silently reopen a smaller version of the same
    // gap.
    const dummy = await dummyPasswordHash();
    expect(dummy.startsWith(`pbkdf2$${PASSWORD_ITERATIONS}$`)).toBe(true);
  });
});

describe("base32 and TOTP", () => {
  const rfcSecret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  it("round-trips base32", () => {
    expect(base32Encode(new TextEncoder().encode("hello"))).toBe("NBSWY3DP");
    expect(new TextDecoder().decode(base32Decode("NBSWY3DP"))).toBe("hello");
  });

  it("matches the RFC 6238 SHA-1 vector", async () => {
    // T = 59 seconds -> counter 1, 6-digit code.
    await expect(totpCode(rfcSecret, 59_000)).resolves.toBe("287082");
    await expect(verifyTotp(rfcSecret, "287082", 59_000)).resolves.toBe(true);
  });

  it("accepts one period of clock drift and rejects bad codes", async () => {
    const code = await totpCode(rfcSecret, 59_000);
    await expect(verifyTotp(rfcSecret, code, 89_000)).resolves.toBe(true);
    await expect(verifyTotp(rfcSecret, code, 119_000)).resolves.toBe(false);
    await expect(verifyTotp(rfcSecret, code, 150_000)).resolves.toBe(false);
    await expect(verifyTotp(rfcSecret, "000000", 59_000)).resolves.toBe(false);
    await expect(verifyTotp(rfcSecret, "12345", 59_000)).resolves.toBe(false);
  });

  it("exposes which counter a valid code matched, for replay detection", async () => {
    // T = 59s -> counter 1 (see the RFC vector above).
    await expect(totpMatchedCounter(rfcSecret, "287082", 59_000)).resolves.toBe(1);
    // A code offered a step early still matches, at its own counter.
    await expect(totpMatchedCounter(rfcSecret, "287082", 89_000)).resolves.toBe(1);
    await expect(totpMatchedCounter(rfcSecret, "000000", 59_000)).resolves.toBeNull();
    await expect(totpMatchedCounter(rfcSecret, "12345", 59_000)).resolves.toBeNull();
  });

  it("builds a secret and otpauth URI", () => {
    const secret = newTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(totpUri(secret, "owner@example.test")).toContain("otpauth://totp/Saldima:");
  });
});

describe("TOTP secret encryption", () => {
  const master = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));

  it("round-trips for the same tenant only", async () => {
    const payload = await encryptTotpSecret(master, "tenant-alice", "JBSWY3DPEHPK3PXP");
    await expect(decryptTotpSecret(master, "tenant-alice", payload)).resolves.toBe(
      "JBSWY3DPEHPK3PXP",
    );
    await expect(decryptTotpSecret(master, "tenant-bob", payload)).rejects.toThrow();
  });

  it("rejects malformed payloads", async () => {
    await expect(decryptTotpSecret(master, "t", "nope")).rejects.toThrow();
  });
});

// A short or malformed MASTER_KEY must be refused exactly like a missing
// one, everywhere it's actually consumed -- never silently used to derive
// a weaker-than-intended AES-256-GCM key.
describe("MASTER_KEY validation", () => {
  const validKey = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const shortKey = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));

  it("accepts a key that decodes to at least 32 bytes", () => {
    expect(() => masterKeyBytes(validKey)).not.toThrow();
    expect(masterKeyBytes(validKey)).toHaveLength(MASTER_KEY_MIN_BYTES);
    expect(isValidMasterKey(validKey)).toBe(true);
  });

  it("rejects a missing key the same way as a too-short one", () => {
    expect(() => masterKeyBytes("")).toThrow(InvalidMasterKeyError);
    expect(isValidMasterKey("")).toBe(false);
    expect(isValidMasterKey(undefined)).toBe(false);
  });

  it("rejects a key that decodes to fewer than 32 bytes", () => {
    expect(() => masterKeyBytes(shortKey)).toThrow(InvalidMasterKeyError);
    expect(isValidMasterKey(shortKey)).toBe(false);
  });

  it("rejects a malformed (non-base64url) key", () => {
    expect(() => masterKeyBytes("not valid base64url!!!")).toThrow(
      InvalidMasterKeyError,
    );
    expect(isValidMasterKey("not valid base64url!!!")).toBe(false);
  });

  it("refuses to derive a TOTP-secret key from a too-short MASTER_KEY", async () => {
    await expect(
      encryptTotpSecret(shortKey, "tenant-alice", "JBSWY3DPEHPK3PXP"),
    ).rejects.toThrow(InvalidMasterKeyError);
  });

  it("refuses to derive a SimpleFIN-access-URL key from a too-short MASTER_KEY", async () => {
    await expect(
      encryptSimplefinAccessUrl(
        shortKey,
        "tenant-alice",
        "https://bridge.simplefin.org",
      ),
    ).rejects.toThrow(InvalidMasterKeyError);
  });
});

describe("SimpleFIN access URL encryption", () => {
  const master = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const accessUrl = "https://user:pass@bridge.simplefin.org/simplefin";

  it("round-trips for the same tenant only", async () => {
    const payload = await encryptSimplefinAccessUrl(master, "tenant-alice", accessUrl);
    await expect(
      decryptSimplefinAccessUrl(master, "tenant-alice", payload),
    ).resolves.toBe(accessUrl);
    await expect(
      decryptSimplefinAccessUrl(master, "tenant-bob", payload),
    ).rejects.toThrow();
  });

  it("rejects malformed payloads", async () => {
    await expect(decryptSimplefinAccessUrl(master, "t", "nope")).rejects.toThrow();
  });

  it("derives a key distinct from the TOTP secret key", async () => {
    const totpPayload = await encryptTotpSecret(master, "tenant-alice", accessUrl);
    await expect(
      decryptSimplefinAccessUrl(master, "tenant-alice", totpPayload),
    ).rejects.toThrow();
  });
});

describe("tokens and cookies", () => {
  it("hashes deterministically", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("derives the RFC 7636 S256 PKCE code_challenge deterministically", async () => {
    expect(await sha256Base64Url("abc")).toBe(
      "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0",
    );
    expect(await sha256Base64Url("abc")).not.toContain("=");
  });

  it("encodes base64url without padding", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect(bytesToBase64Url(bytes)).not.toContain("=");
    expect(base64UrlToBytes(bytesToBase64Url(bytes))).toEqual(bytes);
  });

  it("writes and reads secure cookies", () => {
    const cookie = sessionCookie("__Host-saldima_session", "token", true);
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("HttpOnly");
    expect(
      readCookie("a=1; __Host-saldima_session=token", "__Host-saldima_session"),
    ).toBe("token");
    expect(clearedSessionCookie("__Host-saldima_session", true)).toContain("Max-Age=0");
  });

  it("checks the Origin against the request host", () => {
    const same = new Request("https://alice.example/app/login", {
      method: "POST",
      headers: { Origin: "https://alice.example" },
    });
    const cross = new Request("https://alice.example/app/login", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    expect(isSameOrigin(same)).toBe(true);
    expect(isSameOrigin(cross)).toBe(false);
  });
});

// `PROVISION_SECRET` guards /internal/* and the /mcp test-support hook. Those
// checks used to be a plain `!==` against `Bearer ${secret}` -- a
// short-circuiting compare against attacker-supplied input. This helper is
// the one constant-time replacement every one of those call sites uses.
describe("bearerSecretMatches", () => {
  it("accepts exactly `Bearer <secret>`", () => {
    expect(bearerSecretMatches("Bearer s3cret-value", "s3cret-value")).toBe(true);
  });

  it("rejects a wrong, truncated, extended or differently-schemed value", () => {
    expect(bearerSecretMatches("Bearer s3cret-valuX", "s3cret-value")).toBe(false);
    expect(bearerSecretMatches("Bearer s3cret-valu", "s3cret-value")).toBe(false);
    expect(bearerSecretMatches("Bearer s3cret-value2", "s3cret-value")).toBe(false);
    expect(bearerSecretMatches("Basic s3cret-value", "s3cret-value")).toBe(false);
    expect(bearerSecretMatches("s3cret-value", "s3cret-value")).toBe(false);
  });

  it("rejects everything when no secret is configured", () => {
    expect(bearerSecretMatches("Bearer ", "")).toBe(false);
    expect(bearerSecretMatches("Bearer undefined", undefined)).toBe(false);
    expect(bearerSecretMatches(undefined, undefined)).toBe(false);
  });

  it("rejects a missing header", () => {
    expect(bearerSecretMatches(undefined, "s3cret-value")).toBe(false);
  });
});
