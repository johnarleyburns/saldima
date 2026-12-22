// SPDX-License-Identifier: AGPL-3.0-only
//
// The /app/help/connect-ai page body: a step-by-step guide to adding this
// book's built-in MCP connector to Claude, ChatGPT or Gemini. Kept framework-free
// and pure (plain string in, HTML string out) so book.ts only has to supply
// the real `/mcp` address -- built from the request's own origin exactly the
// way `appPage()`'s nav popovers already build it -- and wrap it in the app
// shell.
//
// Two kinds of step live here, and the copy keeps them apart on purpose:
//
// - Saldima's own side (the sign-in page, the 6-digit code, the "Approve MCP
//   access" page, Settings -> MCP connections) is this app's own UI, so it is
//   described exactly.
// - Claude's and ChatGPT's own settings screens are outside this app and
//   change without notice. Those steps name what to look for and say plainly
//   that the labels may differ, rather than presenting a menu path as
//   guaranteed.

import { escapeHtml } from "./auth.ts";

export function connectAiGuideBody(mcpUrl: string): string {
  const address = `<code>${escapeHtml(mcpUrl)}</code>`;
  return `<h1>Connect an AI assistant</h1>
<p class="muted">Every Saldima book includes a connector that lets Claude, ChatGPT or Gemini read your accounts and reports, and, when you ask, record transactions for you. It uses the open Model Context Protocol (MCP), so other MCP-compatible assistants work too. It's included in your plan.</p>

<div class="card" style="margin-bottom:1rem">
<h2 id="address" style="margin-top:0">Saldima connector address</h2>
<p>${address}</p>
<p class="muted">This is the one Saldima connector address for every book. Paste it into Claude, ChatGPT or Gemini below, then sign in with your Saldima email, password and 6-digit code and choose this book. You don't need a client ID or secret: the assistant registers itself.</p>
</div>

<div class="card" style="margin-bottom:1rem">
<h2 style="margin-top:0">Before you start</h2>
<ul>
<li>You need an account whose plan allows custom connectors (for Claude, ChatGPT or Gemini). Not every plan does. If you can't find the option described below, check your plan with that provider.</li>
<li>Have your Saldima email, password and authenticator app ready. You'll sign in to Saldima once, during setup; if your email has more than one book, enter this book's address too.</li>
<li>Your assistant's menu names change from time to time. The steps below say what to look for. If a label looks different, look for <strong>Connectors</strong> (or <strong>Apps</strong>) and an option to add a <strong>custom</strong> connector.</li>
</ul>
</div>

<div class="card" style="margin-bottom:1rem">
<h2 id="claude" style="margin-top:0">Claude</h2>
<ol>
<li>Go to <a href="https://claude.ai" target="_blank" rel="noopener noreferrer">claude.ai</a> (or open the Claude desktop app) and sign in.</li>
<li>Open <strong>Settings</strong>, then <strong>Connectors</strong>.</li>
<li>Choose <strong>Add custom connector</strong>.</li>
<li>For the name, enter <strong>Saldima</strong>. For the URL, paste <a href="#address">your connector address</a> from the top of this page. Leave any advanced or OAuth fields empty.</li>
<li>Click <strong>Add</strong>, then <strong>Connect</strong> next to Saldima. A Saldima sign-in window opens: follow <a href="#approve">Approve on Saldima</a> below.</li>
<li>Back in Claude, start a chat. Open the tools or connectors menu in the message box and check that <strong>Saldima</strong> is turned on.</li>
</ol>
</div>

<div class="card" style="margin-bottom:1rem">
<h2 id="chatgpt" style="margin-top:0">ChatGPT</h2>
<ol>
<li>Go to <a href="https://chatgpt.com" target="_blank" rel="noopener noreferrer">chatgpt.com</a> and sign in.</li>
<li>Open <strong>Settings</strong>, then <strong>Apps &amp; Connectors</strong> (on some versions just <strong>Connectors</strong> or <strong>Apps</strong>).</li>
<li>If adding your own connector isn't offered, open <strong>Advanced settings</strong> and turn on <strong>Developer mode</strong>. Some plans require it for custom connectors.</li>
<li>Choose <strong>Create</strong> (or <strong>Add custom connector</strong>).</li>
<li>For the name, enter <strong>Saldima</strong>. For the MCP server URL, paste <a href="#address">your connector address</a> from the top of this page. For authentication, choose <strong>OAuth</strong>. Confirm that you trust this connector.</li>
<li>Click <strong>Create</strong>. A Saldima sign-in window opens: follow <a href="#approve">Approve on Saldima</a> below.</li>
<li>Start a new chat, open the <strong>+</strong> or tools menu in the message box, and choose <strong>Saldima</strong>.</li>
</ol>
</div>

<div class="card" style="margin-bottom:1rem">
<h2 id="gemini" style="margin-top:0">Gemini</h2>
<ol>
<li>Go to <a href="https://gemini.google.com" target="_blank" rel="noopener noreferrer">gemini.google.com</a> and sign in.</li>
<li>Open <strong>Settings</strong>, then <strong>Connected apps</strong>.</li>
<li>Choose the option to connect a custom third-party MCP server, name it <strong>Saldima</strong>, and paste <a href="#address">your connector address</a> from the top of this page. Confirm that you trust this server.</li>
<li>A Saldima sign-in window opens: follow <a href="#approve">Approve on Saldima</a> below.</li>
</ol>
</div>

<div class="card" style="margin-bottom:1rem">
<h2 id="approve" style="margin-top:0">Approve on Saldima</h2>
<p class="muted">This part is the same for every assistant, and it's how you stay in control: nothing can reach your book until you approve it here.</p>
<ol>
<li>Sign in with your Saldima email and password.</li>
<li>Enter the 6-digit code from your authenticator app.</li>
<li>On Saldima's <strong>Approve MCP access</strong> page, check the assistant's name and where it will send you back (for example <strong>claude.ai</strong> or <strong>chatgpt.com</strong>), then click <strong>Approve</strong>. Click <strong>Deny</strong> if anything looks wrong.</li>
</ol>
<p class="muted">You're sent back to the assistant, which is now connected.</p>
</div>

<div class="card" style="margin-bottom:1rem">
<h2 style="margin-top:0">Things to ask</h2>
<ul>
<li>"What's my checking account balance today?"</li>
<li>"Show me this year's income statement."</li>
<li>"List my transactions at the hardware store last month."</li>
<li>"Record a $42.50 lunch on May 3, paid from checking, as Meals." The assistant can write to your book. Write tools support dry-run previews where available, but whether each write needs your approval depends on your assistant's settings, so review what it proposes before allowing it.</li>
</ul>
</div>

<div class="card" style="margin-bottom:1rem">
<h2 style="margin-top:0">If you have more than one book</h2>
<p class="muted">An assistant starts on your first book, not necessarily the one you have open here, and its choice can reset when the connection refreshes. Ask it to "list my books" and "switch to" the one you want. If in doubt, ask which book it's using.</p>
</div>

<div class="card" style="margin-bottom:1rem">
<h2 style="margin-top:0">Disconnecting</h2>
<p class="muted">See and revoke every approved assistant in <a href="/app/settings/mcp-connections">Settings → MCP connections</a>. Revoking works immediately. Changing your password does not disconnect assistants, so if you think someone else connected one, revoke it there too.</p>
</div>

<div class="card" style="margin-bottom:1rem">
<h2 style="margin-top:0">If something goes wrong</h2>
<ul>
<li><strong>"Unknown MCP client or redirect address."</strong> Remove Saldima from the assistant and add it again.</li>
<li><strong>Too many incorrect codes.</strong> Wait 15 minutes, then try again with a fresh code.</li>
<li><strong>The assistant says it can't reach Saldima.</strong> Check that the URL is exactly <a href="#address">the Saldima connector address</a>, with nothing added or missing.</li>
<li><strong>It answers about the wrong book.</strong> See "If you have more than one book" above.</li>
</ul>
</div>
<p><a href="/app/help">Back to Help</a></p>`;
}
