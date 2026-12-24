// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";

import { expect, test } from "@playwright/test";

import {
  type E2eClock,
  exchangeCodeForTokens,
  listTools,
  MCP_ORIGIN,
  mcpRequest,
  PASSWORD,
  PORT,
  REDIRECT_URI,
  refreshTokens,
  setUpVerifiedOwner,
  sha256Base64Url,
} from "./helpers.ts";

test.setTimeout(60_000);

// Duplicated per spec file -- see the matching comment in read-tools.spec.ts.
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

// The local redirect stands in for https://saldima.com/ios/callback, which only
// opens on a phone. Nothing listens there: the request itself is the evidence.
test("the iPhone app signs in without a consent page, refreshes, and signs out", async ({
  page,
}, testInfo) => {
  const book = `app-${testInfo.project.name.replace("desktop-", "")}`;
  const owner = await setUpVerifiedOwner(book, `owner-${book}@example.test`, clock);
  const verifier = `${book}-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz`;
  const query = new URLSearchParams({
    response_type: "code",
    client_id: "saldima-ios",
    redirect_uri: REDIRECT_URI,
    state: `state-${book}`,
    code_challenge: sha256Base64Url(verifier),
    code_challenge_method: "S256",
  });
  await page.goto(`${MCP_ORIGIN}/oauth/authorize?${query}`);
  await expect(page.getByText("Saldima for iPhone")).toBeVisible();
  await page.getByLabel("Email", { exact: true }).fill(owner.email);
  await page.getByLabel(/^Book address/).fill(`${book}.localhost`);
  await page.getByLabel("Password").fill(PASSWORD);
  // Codes are single-use, and setup may have just used the current one.
  await page.getByLabel("6-digit code").fill(clock.totp(owner.totpSecret, 1));
  const returned = page.waitForRequest((request) =>
    request.url().startsWith(REDIRECT_URI),
  );
  await page
    .getByRole("button", { name: "Continue", exact: true })
    .click({ noWaitAfter: true });
  const back = new URL((await returned).url());
  expect(back.searchParams.get("state")).toBe(`state-${book}`);

  const first = await exchangeCodeForTokens(
    "saldima-ios",
    back.searchParams.get("code") ?? "",
    verifier,
  );
  const names = (await listTools(book, first.accessToken)).map((tool) => tool.name);
  expect(names).toContain("get_overview");
  expect(names).toContain("create_receipt");

  // The first reply is "lost", so the same refresh token is sent again.
  expect((await refreshTokens("saldima-ios", first.refreshToken)).status).toBe(200);
  const retry = await refreshTokens("saldima-ios", first.refreshToken);
  expect(retry.status).toBe(200);
  const tokens = (await retry.json()) as { access_token: string };
  const ping = () => mcpRequest(book, tokens.access_token, { method: "ping" });
  expect((await ping()).status).toBe(200);

  const out = await fetch(`${MCP_ORIGIN}/oauth/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: tokens.access_token, client_id: "saldima-ios" }),
  });
  expect(out.status).toBe(200);
  expect((await ping()).status).toBe(401);
});

test("the site serves Apple's app file and a callback page that echoes nothing", async ({
  page,
}) => {
  const site = `http://localhost:${PORT}`;
  const file = await page.request.get(
    `${site}/.well-known/apple-app-site-association`,
    { maxRedirects: 0 },
  );
  expect(file.status()).toBe(200);
  expect(file.headers()["content-type"]).toBe("application/json");
  expect(await file.json()).toEqual({
    webcredentials: { apps: ["LOCALTEAM1.guru.parso.saldima"] },
  });
  await page.goto(`${site}/ios/callback?code=secret-code&state=xyz`);
  await expect(
    page.getByRole("heading", { name: "Return to the Saldima app" }),
  ).toBeVisible();
  expect(await page.content()).not.toContain("secret-code");
});
