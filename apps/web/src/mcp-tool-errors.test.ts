// SPDX-License-Identifier: AGPL-3.0-only

import { GncXmlError } from "@saldima/gnucash";
import { describe, expect, it } from "vitest";
import { mcpToolErrorMessage } from "./mcp-errors.ts";

// `tools/call`'s catch-all used to show an MCP client *any* thrown
// error's raw `.message` -- not just this codebase's own typed,
// intentional validation errors -- which could leak something like a
// crypto-decrypt failure string (a corrupted or wrong-tenant R2 object)
// or a raw SQLite error. mcpToolErrorMessage() is the one place that
// decision is made, so it's unit-tested directly here rather than only
// through the full MCP wire protocol.
describe("mcpToolErrorMessage", () => {
  it("passes through GncXmlError's own message verbatim", () => {
    expect(mcpToolErrorMessage(new GncXmlError('unknown book_id "nope"'))).toBe(
      'unknown book_id "nope"',
    );
  });

  it("never passes through a plain Error's message", () => {
    expect(mcpToolErrorMessage(new Error("decryption failed: bad auth tag"))).toBe(
      "Internal error processing this tool call.",
    );
  });

  it("never passes through a RangeError's message (e.g. a MASTER_KEY failure)", () => {
    expect(
      mcpToolErrorMessage(
        new RangeError("MASTER_KEY is missing, malformed, or decodes to fewer than 32"),
      ),
    ).toBe("Internal error processing this tool call.");
  });

  it("never passes through a TypeError's message", () => {
    expect(
      mcpToolErrorMessage(new TypeError("Cannot read properties of undefined")),
    ).toBe("Internal error processing this tool call.");
  });

  it("never passes through a non-Error throw", () => {
    expect(mcpToolErrorMessage("a bare string throw")).toBe(
      "Internal error processing this tool call.",
    );
    expect(mcpToolErrorMessage({ message: "looks like an error but isn't one" })).toBe(
      "Internal error processing this tool call.",
    );
  });
});
