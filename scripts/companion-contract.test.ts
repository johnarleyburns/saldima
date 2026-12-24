// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  expectMatchesContract,
  expectMatchesContractError,
} from "../packages/testkit/src/companion-contract.ts";
import {
  breakingChanges,
  buildContract,
  CONTRACT_FILE,
  type FrozenContract,
} from "./companion-contract.ts";

const read = (file: string | URL) => JSON.parse(readFileSync(file, "utf8"));
// biome-ignore lint/suspicious/noExplicitAny: the tests edit schemas freely.
type Loose = any;
const changed = (edit: (tool: Loose, contract: Loose) => void) => {
  const copy = structuredClone(buildContract()) as Loose;
  const overview = copy.tools.find((tool: Loose) => tool.name === "get_overview");
  edit(overview, copy);
  return breakingChanges(buildContract(), copy as FrozenContract);
};

describe("the frozen companion contract", () => {
  it("is what the server offers now", () => {
    // If this fails on purpose: `pnpm companion:contract`, then read the difference.
    expect(buildContract()).toEqual(read(CONTRACT_FILE));
  });

  it("allows what an installed app cannot notice", () => {
    expect(breakingChanges(buildContract(), buildContract())).toEqual([]);
    expect(
      changed((tool, contract) => {
        tool.outputSchema.properties.extra = { type: "string" };
        tool.outputSchema.required.push("extra");
        tool.inputSchema.properties.extra = { type: "string" };
        tool.outputSchema.properties.as_of.description = "Reworded";
        contract.tools.push({ ...tool, name: "brand_new" });
      }),
    ).toEqual([]);
  });

  it("refuses what would break one", () => {
    const cases: ReadonlyArray<[string, (tool: Loose, contract: Loose) => void]> = [
      ["get_overview: removed", (_tool, contract) => void contract.tools.shift()],
      [
        "get_overview output.totals: removed",
        (tool) => void delete tool.outputSchema.properties.totals,
      ],
      [
        "get_overview output.accounts[].balance: type changed",
        (tool) => {
          const { items } = tool.outputSchema.properties.accounts;
          items.properties.balance.type = "number";
        },
      ],
      [
        "get_overview output.bank: no longer always there",
        (tool) => {
          const { required } = tool.outputSchema;
          required.splice(required.indexOf("bank"), 1);
        },
      ],
      [
        "get_overview input.extra: now required",
        (tool) => {
          tool.inputSchema.properties.extra = { type: "string" };
          tool.inputSchema.required = ["extra"];
        },
      ],
    ];
    for (const [message, edit] of cases) expect(changed(edit)).toContain(message);
  });

  it("has a recorded reply for every tool, each on the contract", () => {
    const { replies } = read(
      new URL("../fixtures/companion/replies.json", import.meta.url),
    ) as {
      replies: Array<{ tool: string; isError?: true; structuredContent: unknown }>;
    };
    for (const { tool, isError, structuredContent } of replies) {
      if (isError) expectMatchesContractError(structuredContent);
      else expectMatchesContract(tool, structuredContent);
    }
    const answered = new Set(
      replies.filter((reply) => !reply.isError).map((reply) => reply.tool),
    );
    expect([...answered].sort()).toEqual(
      buildContract()
        .tools.map((tool) => tool.name)
        .sort(),
    );
  });
});
