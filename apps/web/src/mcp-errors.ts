// SPDX-License-Identifier: AGPL-3.0-only
import { GncXmlError } from "@saldima/gnucash";
import type { McpToolResult } from "./mcp-result.ts";

/**
 * Every error code a contract tool can answer with, and whether trying the
 * same call again can help. `docs/companion/MCP-CONTRACT.md` is the readable
 * list; `contract/tools.v1.json` is what the iPhone app decodes.
 */
const RETRYABLE = {
  invalid_argument: false,
  not_found: false,
  conflict: false,
  rate_limited: true,
  too_large: false,
  subscription_required: false,
  app_only: false,
  bank_unreachable: true,
  bank_token_used: false,
  purchase_not_found: true,
  purchase_belongs_elsewhere: false,
  apple_unreachable: true,
  internal: true,
} as const;

export type ToolErrorCode = keyof typeof RETRYABLE;

export const TOOL_ERROR_CODES = Object.keys(RETRYABLE) as ToolErrorCode[];

/** An expected failure. `message` is a plain sentence, shown to the person as is. */
export class ToolError extends Error {
  readonly code: ToolErrorCode;

  constructor(code: ToolErrorCode, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

/** True for failures whose own message was written for the caller to read. */
export function isExpectedToolError(error: unknown): boolean {
  return error instanceof ToolError || error instanceof GncXmlError;
}

/**
 * What `tools/call`'s catch-all shows an MCP client for a thrown error.
 * `ToolError` and `GncXmlError` are this codebase's own typed, intentional
 * errors -- every argument check and domain rule a tool applies throws one of
 * them -- so their `.message` is always safe and useful to show verbatim.
 * Anything else reaching the catch (a decrypt failure, a raw SQLite error, a
 * bug) is internal detail that stays in the server log.
 */
export function mcpToolErrorMessage(error: unknown): string {
  if (isExpectedToolError(error)) return (error as Error).message;
  return "Internal error processing this tool call.";
}

function codeOf(error: unknown): ToolErrorCode {
  if (error instanceof ToolError) return error.code;
  return error instanceof GncXmlError ? "invalid_argument" : "internal";
}

/** A failed `tools/call` result: the text older clients read, plus the contract's shape. */
export function toolErrorResult(error: unknown): McpToolResult {
  const code = codeOf(error);
  const message = mcpToolErrorMessage(error);
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    structuredContent: { error: { code, message, retryable: RETRYABLE[code] } },
    isError: true,
  };
}
