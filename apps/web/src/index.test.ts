// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("Worker entry module exports", () => {
  it("exports only the Durable Object classes and default handler (no extra value exports that workerd rejects)", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const valueExports = [
      ...source.matchAll(/^export\s+(?!type\b|interface\b)(.+)$/gm),
    ].map((match) => match[1]?.trim() ?? "");
    expect(valueExports).toEqual(["{ Book, McpGateway };", "default {"]);
  });
});
