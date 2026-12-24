// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MCP_TOOL_DEFINITIONS } from "../apps/web/src/mcp-tools.ts";

const read = (path: string): string =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("documentation stays aligned with the shipped MCP/web surface", () => {
  it("tells the plugin directory about bank access, and that it is read-only", () => {
    const listing = JSON.parse(read("marketplace/openai/saldima/plugin.json"));
    const { longDescription, capabilities } =
      listing.extensions["com.openai"].interface;
    expect(longDescription).toContain("the bank connection is read-only");
    expect(longDescription).not.toMatch(/not connect to (any )?banks?/i);
    expect(capabilities.join()).toContain("bank accounts (read-only)");
  });

  it("keeps every doc's tool count equal to the actual MCP tool definitions", () => {
    const count = MCP_TOOL_DEFINITIONS.length;
    const toolNames = new Set(MCP_TOOL_DEFINITIONS.map((tool) => tool.name));
    for (const path of [
      "README.md",
      "docs/plans/STATUS.md",
      "docs/plans/gnucash-parity.md",
      "docs/plans/MCP-GTM.md",
      "docs/architecture/TECHNICAL-DESIGN.md",
      "docs/spec/SPEC.md",
      "docs/spec/DESIGN.md",
      "docs/spec/INTERFACE.md",
      "docs/environments.md",
      "marketplace/openai/README.md",
      "marketplace/openai/saldima/plugin.json",
    ]) {
      const text = read(path);
      expect(text, path).toContain(String(count));
    }
    const parity = read("docs/plans/gnucash-parity.md");
    // Every backticked snake_case tool-like name in the parity matrix must
    // be a real MCP tool definition (options/params like dry_run are exempt).
    const exempt = new Set([
      "dry_run",
      "allow_overpayment",
      "as_of",
      "include_closing",
      "include_voided",
      "include_subaccounts",
      "book_closing",
      "assoc_uri",
      "doc_link",
      "account_id",
      "min_amount",
      "max_amount",
      "reconcile_state",
      "owner_id",
      "owner_type",
      "has_doc_link",
      "payment_type",
      "chargeback_owner_type",
      "chargeback_owner_id",
      "charge_amount",
      "invoice_number",
      "bill_number",
      "job_number",
      "line_id",
      "rate",
      "use_split_action_for_number",
      "accumulate_splits",
      "days_ahead",
      "report_id",
    ]);
    for (const match of parity.matchAll(/`([a-z][a-z0-9_]+)`/g)) {
      const name = match[1] ?? "";
      if (!name.includes("_") || exempt.has(name)) continue;
      expect(toolNames.has(name), `unknown tool ${name}`).toBe(true);
    }
  });

  it("points agents at the companion spec and MCP, never at a separate app API", () => {
    const claude = read("CLAUDE.md");
    expect(claude).toContain("docs/companion/SPEC.md");
    expect(claude).toContain("MCP is the only app interface");
    expect(claude).not.toContain("/api/v1");
    // The older documents keep their /api/v1 design as history, marked as such.
    for (const path of ["docs/spec/DESIGN.md", "docs/plans/mobile-parity.md"]) {
      const text = read(path);
      const notice = text.indexOf("Superseded (`/api/v1`)");
      expect(notice, path).toBeGreaterThan(-1);
      expect(notice, path).toBeLessThan(2500);
      expect(text, path).toContain("docs/companion/SPEC.md");
    }
  });

  it("keeps markdown parity matrix rows well-formed", () => {
    for (const line of read("docs/plans/gnucash-parity.md").split("\n")) {
      if (!line.trim().startsWith("|")) continue;
      expect(line.split("|").length - 2).toBeGreaterThanOrEqual(4);
    }
  });

  it("documents every MCP tool in the MCP-GTM inventory with matching totals", () => {
    const text = read("docs/plans/MCP-GTM.md");
    const start = text.indexOf(`- ${MCP_TOOL_DEFINITIONS.length} tools`);
    expect(start).toBeGreaterThan(-1);
    const end = text.indexOf("- Read/write tools", start);
    const section = text.slice(start, end);
    const documented = new Set(
      [...section.matchAll(/`([a-z][a-z0-9_]+)`/g)]
        .map((match) => match[1] ?? "")
        .filter((name) => name.includes("_") && name !== "dry_run"),
    );
    expect(documented.size).toBe(MCP_TOOL_DEFINITIONS.length);
    for (const tool of MCP_TOOL_DEFINITIONS) {
      expect(documented.has(tool.name), tool.name).toBe(true);
    }
    const readCount = MCP_TOOL_DEFINITIONS.filter(
      (tool) => tool.annotations.readOnlyHint,
    ).length;
    expect(text).toContain(`read/query (${readCount})`);
    expect(text).toContain(`write/action (${MCP_TOOL_DEFINITIONS.length - readCount})`);
  });

  it("names Gemini alongside Claude and ChatGPT in the public guide/landing copy", () => {
    const guide = read("apps/web/src/guide.ts");
    const landing = read("apps/web/src/mcp-landing.ts");
    for (const [path, text] of [
      ["apps/web/src/guide.ts", guide],
      ["apps/web/src/mcp-landing.ts", landing],
    ] as const) {
      expect(text, path).toContain("Gemini");
    }
    expect(guide).not.toContain("Claude or ChatGPT");
    expect(landing).not.toContain("Connect Saldima to Claude or ChatGPT");
  });
});
