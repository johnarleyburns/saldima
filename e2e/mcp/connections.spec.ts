// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";

import { expect, type TestInfo, test } from "@playwright/test";

import {
  authorizeAndApprove,
  bookOrigin,
  type E2eClock,
  exchangeCodeForTokens,
  MCP_ORIGIN,
  mcpRequest,
  registerClient,
  setUpVerifiedOwner,
  sha256Base64Url,
} from "./helpers.ts";

test.setTimeout(60_000);

// Real HTTP/JSON-RPC checks, same device-skip convention as
// oauth-and-protocol.spec.ts -- running this once is enough.
// biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring first parameter (its own fixture-detection check), even when this test uses no fixtures.
test.beforeEach(({}, testInfo: TestInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium");
});

function book(prefix: string, testInfo: TestInfo): string {
  return `${prefix}-${testInfo.project.name.replace("desktop-", "")}`.toLowerCase();
}

// Duplicated per spec file, matching this directory's own convention (see
// oauth-and-protocol.spec.ts's identical comment).
function base32Decode(secret: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = secret.toUpperCase().replace(/=+$/, "");
  const bytes: number[] = [];
  let value = 0;
  let bits = 0;
  for (const character of clean) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error(`invalid base32 character ${character}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function totp(secret: string, steps = 0): string {
  const counter = Math.floor(Date.now() / 1000 / 30) + steps;
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, "0");
}

const clock: E2eClock = {
  totp,
  nowSeconds: () => Math.floor(Date.now() / 1000),
};

test("MCP connections settings page lists a real approval and genuinely revokes it", async ({
  page,
  context,
}, testInfo) => {
  const b = book("mcp-connections", testInfo);
  const email = `owner-${b}@example.test`;

  // Real DCR -> login/TOTP -> consent -> code exchange, exactly like
  // oauth-and-protocol.spec.ts, over the real network.
  const owner = await setUpVerifiedOwner(b, email, clock);
  const clientId = await registerClient(undefined, "Playwright MCP Client");
  const verifier = "mcp-connections-e2e-verifier-0123456789abcdefghijklmno";
  const challenge = sha256Base64Url(verifier);
  const code = await authorizeAndApprove(owner, clock, clientId, challenge, "s1");
  const { accessToken, refreshToken } = await exchangeCodeForTokens(
    clientId,
    code,
    verifier,
  );

  // The token genuinely works before revocation.
  const before = await mcpRequest(b, accessToken, { method: "initialize", params: {} });
  expect(before.status).toBe(200);

  // Drive the real Settings UI, in a real browser, using the same session
  // cookie the HTTP flow above authenticated: the owner's own browser
  // session, not a fabricated one.
  const [cookieName, cookieValue] = owner.cookie.split("=");
  await context.addCookies([
    {
      name: cookieName ?? "",
      value: cookieValue ?? "",
      domain: `${b}.localhost`,
      path: "/",
    },
  ]);
  await page.goto(`${bookOrigin(b)}/app/settings/mcp-connections`);
  await expect(page.getByRole("heading", { name: "MCP connections" })).toBeVisible();
  await expect(page.getByText("Playwright MCP Client")).toBeVisible();

  await page.getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("Connection revoked.")).toBeVisible();
  await expect(
    page.getByText("No MCP connections are currently approved."),
  ).toBeVisible();

  // The real proof: the old access token now genuinely 401s on a real
  // subsequent /mcp call, and the refresh token can't mint a new one either
  // -- not just "removed from a list".
  const after = await mcpRequest(b, accessToken, { method: "initialize", params: {} });
  expect(after.status).toBe(401);

  const refreshAttempt = await fetch(`${MCP_ORIGIN}/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      Origin: MCP_ORIGIN,
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    }),
  });
  expect(refreshAttempt.status).toBe(400);
});
