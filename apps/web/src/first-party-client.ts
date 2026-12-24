// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The iPhone app's place in the sign-in flow. The app is a fixed OAuth client
 * whose id is public; what protects it is that its one redirect only opens an
 * app signed by our Apple team, plus PKCE. See `docs/companion/SPEC.md` 7.1.
 */

import { FIRST_PARTY_CLIENT_ID } from "./mcp-gateway-shared.ts";

export const FIRST_PARTY_CLIENT_NAME = "Saldima for iPhone";
const APP_BUNDLE_ID = "guru.parso.saldima";
const REDIRECT = "https://saldima.com/ios/callback";
const LOCAL_REDIRECT = "http://127.0.0.1:4321/callback";

export function firstPartyClient(environment: string | undefined): {
  readonly client_id: string;
  readonly client_name: string;
  readonly redirectUris: readonly string[];
} {
  return {
    client_id: FIRST_PARTY_CLIENT_ID,
    client_name: FIRST_PARTY_CLIENT_NAME,
    redirectUris: environment === "local" ? [REDIRECT, LOCAL_REDIRECT] : [REDIRECT],
  };
}

const lettersOnly = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}]/gu, "");

/** Whether a client registering itself is trying to pass as the app. */
export function isReservedClientName(name: string): boolean {
  return lettersOnly(name).includes(lettersOnly(FIRST_PARTY_CLIENT_NAME));
}

export const RESERVED_CLIENT_NAME_ERROR = {
  error: "invalid_client_metadata",
  error_description: "That client name is reserved. Choose another.",
} as const;

/** The file that lets Apple hand our redirect to the app, once a team id is set. */
export function appleAppSiteAssociation(teamId: string | undefined): string | null {
  if (!teamId || !/^[A-Z0-9]{10}$/.test(teamId)) return null;
  return JSON.stringify({ webcredentials: { apps: [`${teamId}.${APP_BUNDLE_ID}`] } });
}

/** Shown only if a browser ends up at the redirect. Never reads the request. */
export const IOS_CALLBACK_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Return to the Saldima app</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;line-height:1.5}</style>
</head><body><main><h1>Return to the Saldima app</h1>
<p>Open Saldima on your iPhone and sign in again from there. You can close this page.</p>
</main></body></html>`;
