// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  companionContract,
  contractTool,
  expectMatchesContract,
  expectMatchesContractError,
  expectMatchesSchema,
} from "./companion-contract.ts";

describe("the companion contract", () => {
  it.each(companionContract.tools.map((tool) => [tool.name, tool] as const))(
    "%s: its own example satisfies its schemas",
    (name, tool) => {
      expectMatchesSchema(`${name} input`, tool.inputSchema, tool.example.arguments);
      expectMatchesContract(name, tool.example.structuredContent);
    },
  );

  it("accepts the documented error and rejects an unknown code", () => {
    expectMatchesContractError(companionContract.errorExample);
    expect(() =>
      expectMatchesContractError({
        error: { code: "oops", message: "No.", retryable: false },
      }),
    ).toThrow(/breaks the contract/);
  });

  it("rejects a result with a missing field or money sent as a number", () => {
    const overview = contractTool("get_overview").example.structuredContent;
    const { totals: _totals, ...withoutTotals } = overview;
    expect(() => expectMatchesContract("get_overview", withoutTotals)).toThrow(
      /totals/,
    );
    expect(() =>
      expectMatchesContract("get_overview", {
        ...overview,
        totals: { ...(overview.totals as object), net_worth: 12.5 },
      }),
    ).toThrow(/net_worth/);
  });

  it("names a tool the contract does not have", () => {
    expect(() => contractTool("no_such_tool")).toThrow(/no_such_tool/);
  });
});
