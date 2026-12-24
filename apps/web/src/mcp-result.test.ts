// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { toolSuccessResult } from "./mcp-result.ts";

describe("toolSuccessResult", () => {
  it("adds structuredContent for a plain object and leaves the text block as it was", () => {
    const value = { books: [{ id: "a" }], current: "a" };
    expect(toolSuccessResult(value)).toEqual({
      content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
      structuredContent: value,
    });
  });

  it("never sends structuredContent that is not a JSON object", () => {
    for (const value of [[1, 2], "text", 3, null, true]) {
      const result = toolSuccessResult(value);
      expect(result).not.toHaveProperty("structuredContent");
      expect(result.content[0]?.text).toBe(JSON.stringify(value, null, 2));
    }
  });
});
