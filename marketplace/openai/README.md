<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# OpenAI ChatGPT/Codex plugin package

Source for the Saldima plugin package prepared for submission at
`https://platform.openai.com/plugins` (the owner uploads the ZIP and submits in
the portal). Rebuild the ZIP after any `plugin.json` metadata edit.

- `saldima/plugin.json` — portable Agent Plugins manifest with OpenAI listing
  metadata, five positive + three negative review test cases, commerce
  declaration and release notes.
- `saldima/mcp.json` — remote MCP server declaration for
  `https://mcp.saldima.com/mcp` using OAuth + Dynamic Client Registration.
- `saldima/assets/` — square SVG icons for the composer and listing.

Build the upload ZIP (root contains `plugin.json`, `mcp.json`, `assets/`):

```sh
cd marketplace/openai/saldima
zip -r ~/saldima-openai-plugin-1.0.0.zip plugin.json mcp.json assets
```

Current plugin metadata covers the 120-tool MCP surface (see `plugin.json` release notes). The submission portal will also require a reviewer-accessible demo recording
URL and reviewer credentials in **Review details**; never put credentials in the
ZIP. For the dedicated reviewer tenant use `https://reviewer-demo.saldima.com`
and the login details stored locally in `~/.saldima-reviewer-demo.txt` (leave
TOTP blank on the `mcp.saldima.com` sign-in screen).

## Recording the demo walkthrough

The Playwright recording test drives the public demo book and then the Saldima
custom plugin in a local ChatGPT browser session:

```sh
pnpm record:demo
```

- Launches your normal Google Chrome binary with a **dedicated** profile at
  `~/.config/saldima-recording-chrome` and a local debugging port (Chrome 152
  blocks automation on the default profile). The first run opens that normal
  Chrome window and waits up to 5 minutes for you to sign in to ChatGPT there;
  Playwright then copies the signed-in session into a temporary recorded
  context. Later runs reuse the dedicated profile's login.
- Requires the Saldima custom MCP plugin to be installed in ChatGPT; the
  default name is `Saldima Demo` (override with `SALDIMA_PLUGIN_NAME`, e.g.
  `SALDIMA_PLUGIN_NAME=Saldima`). The signed-in session is also cached at
  `~/.config/saldima-recording-chrome/chatgpt-storage-state.json` (mode 600)
  so later runs do not need to sign in again unless the session expires.
- Uses the shared public one-click demo book (`https://demo.saldima.com/app/demo`)
  (synthetic sample data only; no credentials appear in the recording). For the
  dry-run prompt the recorder clicks ChatGPT's one-time **Allow once** approval
  on the Saldima dry-run card (never "Always allow"), and the prompt asks for a
  `dry_run` preview, so no book changes occur.
- Writes `~/Videos/saldima-demo-walkthrough.webm` and, when `ffmpeg` is
  available, `~/Videos/saldima-demo-walkthrough.mp4`. Override the path with
  `DEMO_VIDEO_PATH`; `RECORD_DEMO_WEB_ONLY=1` records just the demo-book intro
  (useful for testing the setup), and `RECORD_DEMO_SKIP_WEB_INTRO=1` skips the
  web intro and records only the ChatGPT conversation.
