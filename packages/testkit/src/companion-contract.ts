// SPDX-License-Identifier: AGPL-3.0-only
import { type Schema, Validator } from "@cfworker/json-schema";
import contractFile from "../../../docs/companion/contract/tools.v1.json" with {
  type: "json",
};

export interface ContractTool {
  readonly name: string;
  readonly visibility: "public" | "app";
  readonly billing_exempt: boolean;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
  readonly example: {
    readonly arguments: Record<string, unknown>;
    readonly structuredContent: Record<string, unknown>;
  };
}

/** The tool contract the iPhone app is built against (`docs/companion/contract/`). */
export const companionContract = contractFile as unknown as {
  readonly contractVersion: number;
  readonly errorSchema: Record<string, unknown>;
  readonly errorExample: Record<string, unknown>;
  readonly tools: readonly ContractTool[];
};

export function contractTool(name: string): ContractTool {
  const tool = companionContract.tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`the companion contract has no tool "${name}"`);
  return tool;
}

/** Throws, naming every mismatch, unless `value` satisfies `schema`. */
export function expectMatchesSchema(
  label: string,
  schema: Record<string, unknown>,
  value: unknown,
): void {
  const result = new Validator(schema as Schema, "2020-12", false).validate(value);
  if (result.valid) return;
  const reasons = result.errors.map(
    (error) => `${error.instanceLocation}: ${error.error}`,
  );
  throw new Error(`${label} breaks the contract:\n${reasons.join("\n")}`);
}

/** Checks a tool's `structuredContent` against its contract `outputSchema`. */
export function expectMatchesContract(name: string, structuredContent: unknown): void {
  expectMatchesSchema(name, contractTool(name).outputSchema, structuredContent);
}

/** Checks a failed call's `structuredContent` against the contract's error shape. */
export function expectMatchesContractError(structuredContent: unknown): void {
  expectMatchesSchema("error", companionContract.errorSchema, structuredContent);
}
