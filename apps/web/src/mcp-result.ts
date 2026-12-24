// SPDX-License-Identifier: AGPL-3.0-only

export interface McpToolResult {
  readonly content: ReadonlyArray<Record<string, unknown>>;
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: true;
}

/** A tool value that also carries a picture, sent as an MCP image block. */
export class ToolValueWithImage {
  constructor(
    readonly value: Record<string, unknown>,
    readonly image: { readonly mimeType: string; readonly base64: string },
  ) {}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A successful `tools/call` result. MCP allows `structuredContent` to be a
 * JSON object only, so other values keep just the text block. The text block
 * never changes: older clients parse it.
 */
export function toolSuccessResult(value: unknown): McpToolResult {
  if (value instanceof ToolValueWithImage) {
    const result = toolSuccessResult(value.value);
    const { base64, mimeType } = value.image;
    return {
      ...result,
      content: [...result.content, { type: "image", data: base64, mimeType }],
    };
  }
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    ...(isPlainObject(value) ? { structuredContent: value } : {}),
  };
}
