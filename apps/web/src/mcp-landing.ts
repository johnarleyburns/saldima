// SPDX-License-Identifier: AGPL-3.0-only

import { escapeHtml } from "./auth.ts";

/** Public, self-hosted marketing/docs page for the universal MCP connector. */
export function mcpLandingPage(mcpUrl: string, demoUrl?: string | null): string {
  const url = escapeHtml(mcpUrl);
  const demoLink = demoUrl
    ? `<a class="cta secondary" href="${escapeHtml(demoUrl)}">Open the demo Saldima book</a>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect Saldima to Claude, ChatGPT or Gemini</title>
<style>
body{margin:0;min-height:100vh;background:#f6f6fb;color:#17171d;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;line-height:1.55}
main{width:min(44rem,calc(100% - 2rem));margin:2rem auto;background:#fff;border:1px solid rgba(23,23,29,.10);border-radius:16px;padding:1.75rem;box-shadow:0 10px 30px rgba(24,24,40,.08)}
h1{margin-top:0;font-size:1.7rem}h2{margin-top:1.6rem;font-size:1.15rem}
code{background:#f1f1f8;padding:.15rem .35rem;border-radius:6px}
.muted{color:#5d5d6b}.cta{display:inline-block;margin:.5rem .5rem .5rem 0;padding:.55rem .9rem;border-radius:9px;background:#4f46e5;color:#fff;text-decoration:none}
.cta.secondary{background:#eef0ff;color:#17171d}
</style></head><body><main>
<p class="muted"><a href="https://saldima.com/">Saldima</a></p>
<h1>Connect Saldima to Claude, ChatGPT, Gemini or another MCP assistant</h1>
<p>Ask your AI assistant about your Saldima books: account balances, reports, transactions, budgets, customers, invoices, bills, prices, schedules and reconciliation — and, when you ask, have it preview or record bookkeeping entries. Write tools support dry-run previews where available and every change is recorded in Saldima's audit log; whether each tool call needs your approval depends on your AI assistant's own settings. Your books stay yours: export a <code>.gnucash</code> file any time.</p>
<p><strong>One connector address for every Saldima book:</strong> <code>${url}</code></p>
<a class="cta" href="https://saldima.com/signup">Start a Saldima book</a>
<a class="cta secondary" href="https://saldima.com/signin">Sign in to your book</a>
${demoLink}
${demoUrl ? `<p class="muted">Just trying it out? <a href="${escapeHtml(demoUrl)}">Open the demo Saldima book</a>, or choose <strong>Try the demo book</strong> on the Saldima sign-in screen when your assistant connects to <code>${url}</code> — no account or password needed.</p>` : ""}
<h2>Claude</h2>
<ol>
<li>Open Claude's Settings → Connectors.</li>
<li>Choose Add custom connector, name it Saldima, and paste <code>${url}</code>.</li>
<li>Choose Connect, then sign in on Saldima with your email, password and 6-digit code and pick your book. Approve the connection.</li>
</ol>
<h2>ChatGPT / Codex</h2>
<ol>
<li>Open ChatGPT's Settings → Apps &amp; Connectors (Developer mode may be needed to add a custom connector).</li>
<li>Create a connector named Saldima with MCP server URL <code>${url}</code> and authentication OAuth.</li>
<li>Sign in on Saldima with your email, password and 6-digit code, pick your book, and approve the connection.</li>
</ol>
<h2>Gemini</h2>
<ol>
<li>Open Gemini's Settings → Connected apps.</li>
<li>Connect a custom third-party MCP server named Saldima with the URL <code>${url}</code> and confirm that you trust it.</li>
<li>Sign in on Saldima with your email, password and 6-digit code, pick your book, and approve the connection.</li>
</ol>
<h2>Things to ask</h2>
<ul>
<li>"What's my checking account balance today?"</li>
<li>"Show me this year's income statement."</li>
<li>"List transactions at the hardware store last month."</li>
<li>"Record a $42.50 lunch on May 3 from checking to Meals." (Ask for a dry-run preview to check the proposed entry before it is posted.)</li>
</ul>
<h2>Privacy, isolation and backups</h2>
<p class="muted">Each Saldima account lives in its own isolated book store. Signing in on the universal connector resolves your account after authentication; the connector routes only tokens scoped to that account to its isolated store. An assistant you approve can access the books in that account (ask it to <code>list_books</code> and <code>switch_book</code>). You can revoke any approved assistant at any time in your book under Settings → MCP connections. Books are encrypted at rest and backed up automatically: the 30 most recent versions per company stay available for rollback, encrypted daily copies rotate in a separate bucket for 30 days, and a separate write-only archive keeps one encrypted copy per book per month indefinitely. See our <a href="https://saldima.com/privacy">Privacy Policy</a> and <a href="https://saldima.com/terms">Terms</a>.</p>
</main></body></html>`;
}

export function llmsTxt(): string {
  return `# Saldima
Saldima is a hosted, GnuCash-compatible accounting app. Canonical book files are GnuCash XML; download your .gnucash file any time.

## Connect an AI assistant (MCP)
- Universal MCP endpoint: https://mcp.saldima.com/mcp
- Connect as a custom remote MCP connector in Claude, ChatGPT or Gemini using OAuth.
- Sign in with your Saldima email, password and 6-digit code; if your email has more than one book, enter the book address. Approve access for your chosen book.
- Documentation: https://saldima.com/mcp
- Sign up: https://saldima.com/signup
- Sign in: https://saldima.com/signin
- Privacy: https://saldima.com/privacy
- Terms: https://saldima.com/terms
`;
}
