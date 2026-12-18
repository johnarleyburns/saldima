<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# OpenAI ChatGPT/Codex plugin package

Source for the public Saldima plugin ZIP submitted at
`https://platform.openai.com/plugins`.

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

The submission portal will also require a reviewer-accessible demo recording
URL and reviewer credentials in **Review details**; never put credentials in the
ZIP. For the dedicated reviewer tenant use `https://reviewer-demo.saldima.com`
and the login details stored locally in `~/.saldima-reviewer-demo.txt` (leave
TOTP blank on the `mcp.saldima.com` sign-in screen).
