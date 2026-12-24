// SPDX-License-Identifier: AGPL-3.0-only
import { type Schema, Validator } from "@cfworker/json-schema";
import contract from "../../../docs/companion/contract/tools.v1.json";
import { ToolError } from "./mcp-errors.ts";
import type { McpToolDefinition } from "./mcp-tools.ts";

/**
 * The tools whose shapes are promised to the iPhone app. Name, description,
 * annotations and schemas are read from the contract file itself, so what the
 * server advertises and what the app was built against cannot drift. A tool
 * goes live by getting a title here and a case in `Book.callMcpTool`.
 */
const LIVE_TOOL_TITLES: Readonly<Record<string, string>> = {
  list_bank_links: "List linked bank accounts",
  sync_bank_links: "Refresh linked bank accounts",
  list_pending_bank_transactions: "List bank transactions to review",
  commit_pending_bank_transactions: "Record reviewed bank transactions",
};

interface ContractTool {
  readonly name: string;
  readonly visibility: string;
  readonly description: string;
  readonly annotations: McpToolDefinition["annotations"];
  readonly inputSchema: McpToolDefinition["inputSchema"];
  readonly outputSchema: Readonly<Record<string, unknown>>;
}

const LIVE_TOOLS = (contract.tools as unknown as readonly ContractTool[]).filter(
  (tool) => LIVE_TOOL_TITLES[tool.name] !== undefined,
);

const INPUT_VALIDATORS = new Map(
  LIVE_TOOLS.map((tool) => [
    tool.name,
    new Validator(tool.inputSchema as Schema, "2020-12", false),
  ]),
);

export function companionToolDefinitions(
  visibility: "public" | "app",
): readonly McpToolDefinition[] {
  return LIVE_TOOLS.filter((tool) => tool.visibility === visibility).map((tool) => ({
    name: tool.name,
    title: LIVE_TOOL_TITLES[tool.name] ?? tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
  }));
}

/** Refuses arguments the contract does not allow. Does nothing for other tools. */
export function checkCompanionArguments(
  name: string,
  args: Readonly<Record<string, unknown>>,
): void {
  const result = INPUT_VALIDATORS.get(name)?.validate(args);
  if (!result || result.valid) return;
  // The last error is the most specific one; the first only says "properties".
  const error = result.errors.at(-1);
  const where = (error?.instanceLocation ?? "#").replace(/^#\/?/, "") || "arguments";
  throw new ToolError(
    "invalid_argument",
    `Check "${where}": ${error?.error ?? "not valid."}`,
  );
}
