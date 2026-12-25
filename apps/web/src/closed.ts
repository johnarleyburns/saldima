// SPDX-License-Identifier: AGPL-3.0-only
import { type FeatureFlagEnv, featureEnabled } from "./feature-flags.ts";

/**
 * Turns the hosted service off without touching what it stored. While
 * `SITE_CLOSED` is `on`, no request and no nightly job reaches the app, a book
 * or a bucket. Remove the switch and everything is as it was.
 */

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Saldima online has closed</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 1.0625rem/1.6 system-ui, sans-serif; max-width: 34rem; margin: 0 auto; padding: 4rem 1.25rem; }
  h1 { font-size: 1.75rem; line-height: 1.25; }
  h2 { font-size: 1.125rem; margin-top: 2rem; }
</style>
</head>
<body>
<h1>Saldima online has closed</h1>
<p>Saldima is becoming an iPhone app that keeps your books on your phone, in a file that works with GnuCash. It is not in the App Store yet.</p>
<p>You can no longer sign in here, and the connection for ChatGPT and Claude is off. If you had a book here and need a copy, write to <a href="mailto:contact@parso.guru">contact@parso.guru</a>.</p>
<h2>Privacy</h2>
<p>This page sets no cookies and has no analytics. Our host, Cloudflare, keeps technical logs of visits for up to 7 days. Books that were stored here stay encrypted and closed until they are deleted.</p>
<p><a href="https://github.com/johnarleyburns/saldima">Source code</a></p>
</body>
</html>
`;

const HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex",
};

function closedAnswer(request: Request): Response {
  const { hostname, pathname } = new URL(request.url);
  if (pathname === "/health") {
    return Response.json({ status: "ok", closed: true }, { headers: HEADERS });
  }
  const isForMachines =
    hostname.startsWith("mcp.") ||
    pathname === "/mcp" ||
    pathname.startsWith("/.well-known/") ||
    pathname.startsWith("/api/");
  if (isForMachines) {
    return Response.json(
      { error: "gone", error_description: "Saldima online has closed." },
      { status: 410, headers: HEADERS },
    );
  }
  return new Response(PAGE, {
    status: pathname === "/" || pathname === "/privacy" ? 200 : 410,
    headers: { ...HEADERS, "content-type": "text/html; charset=utf-8" },
  });
}

/** The two ways into the Worker, both behind the switch. */
export function closable<Env extends FeatureFlagEnv, Context, Controller>(worker: {
  fetch(request: Request, env: Env, context: Context): Response | Promise<Response>;
  scheduled(controller: Controller, env: Env): Promise<void>;
}) {
  return {
    async fetch(request: Request, env: Env, context: Context): Promise<Response> {
      if (featureEnabled(env, "SITE_CLOSED")) return closedAnswer(request);
      return worker.fetch(request, env, context);
    },
    async scheduled(controller: Controller, env: Env): Promise<void> {
      if (featureEnabled(env, "SITE_CLOSED")) return;
      await worker.scheduled(controller, env);
    },
  };
}
