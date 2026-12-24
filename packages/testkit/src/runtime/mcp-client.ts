// SPDX-License-Identifier: AGPL-3.0-only
import { expect } from "vitest";
import {
  expectMatchesContract,
  expectMatchesContractError,
} from "../companion-contract.ts";
import { request } from "./bank-helpers.ts";

/** One MCP content block as it arrives over the wire. */
interface ContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

interface CallResult {
  // biome-ignore lint/suspicious/noExplicitAny: each tool's shape differs; the contract checks it.
  readonly structuredContent: any;
  readonly content: readonly ContentBlock[];
  readonly isError?: true;
}

/** Calls contract tools over the real `/mcp` endpoint, checking every reply. */
export function mcpClient(
  stub: { fetch(request: Request): Promise<Response> },
  token: string,
) {
  const call = async (
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<CallResult> => {
    const response = await request(stub, "/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const { result } = (await response.json()) as { result: CallResult };
    return result;
  };
  return {
    call,
    ok: async (name: string, args: Record<string, unknown> = {}) => {
      const result = await call(name, args);
      expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined();
      expectMatchesContract(name, result.structuredContent);
      return result.structuredContent;
    },
    refused: async (name: string, args: Record<string, unknown> = {}) => {
      const result = await call(name, args);
      expect(result.isError, JSON.stringify(result.structuredContent)).toBe(true);
      expectMatchesContractError(result.structuredContent);
      return result.structuredContent.error;
    },
  };
}
