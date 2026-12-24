// SPDX-License-Identifier: AGPL-3.0-only
import { companionToolDefinitions } from "./mcp-companion-tools.ts";
import type { McpToolDefinition } from "./mcp-tools.ts";

/**
 * Tools for the Saldima iPhone app alone, kept apart from the public
 * `MCP_TOOL_DEFINITIONS` that ChatGPT, Claude and other clients see. Listed
 * and callable only for the first-party client; see `docs/companion/SPEC.md`
 * section 4.
 */
export const APP_TOOL_DEFINITIONS: readonly McpToolDefinition[] =
  companionToolDefinitions("app");
