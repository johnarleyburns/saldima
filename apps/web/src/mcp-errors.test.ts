// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { GncXmlError } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { TOOL_ERROR_CODES, ToolError, toolErrorResult } from "./mcp-errors.ts";

describe("toolErrorResult", () => {
  it("gives a ToolError the contract's exact shape", () => {
    expect(
      toolErrorResult(new ToolError("bank_unreachable", "Your bank didn't respond.")),
    ).toEqual({
      isError: true,
      content: [{ type: "text", text: "Error: Your bank didn't respond." }],
      structuredContent: {
        error: {
          code: "bank_unreachable",
          message: "Your bank didn't respond.",
          retryable: true,
        },
      },
    });
  });

  it("reports this codebase's own validation errors as invalid_argument", () => {
    expect(
      toolErrorResult(new GncXmlError('missing required argument "name"'))
        .structuredContent,
    ).toEqual({
      error: {
        code: "invalid_argument",
        message: 'missing required argument "name"',
        retryable: false,
      },
    });
  });

  it("leaks nothing from an ordinary throw", () => {
    for (const thrown of [
      new Error("SQLITE_CONSTRAINT: gcw_users.email owner@example.test"),
      new TypeError("Cannot read properties of undefined"),
      "a bare string with a secret",
    ]) {
      const result = toolErrorResult(thrown);
      expect(result.structuredContent).toEqual({
        error: {
          code: "internal",
          message: "Internal error processing this tool call.",
          retryable: true,
        },
      });
      expect(JSON.stringify(result)).not.toMatch(/SQLITE|undefined|secret/);
    }
  });

  it("knows exactly the codes the contract lists", () => {
    const contract = JSON.parse(
      readFileSync(
        new URL("../../../docs/companion/contract/tools.v1.json", import.meta.url),
        "utf8",
      ),
    );
    expect(TOOL_ERROR_CODES).toEqual(
      contract.errorSchema.properties.error.properties.code.enum,
    );
  });
});
