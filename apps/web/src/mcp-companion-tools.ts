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
  get_overview: "Get the whole-book overview",
  get_account_activity: "Get an account's recent activity",
  get_receipt: "Get a transaction's receipt image",
  create_receipt: "Record a receipt",
  attach_receipt: "Attach a receipt photo",
  claim_simplefin_token: "Connect SimpleFIN",
  create_bank_link: "Link a bank account",
  delete_bank_link: "Unlink a bank account",
  get_subscription: "Get the subscription",
  redeem_app_store_purchase: "Redeem an App Store purchase",
  create_export_link: "Get a download link for the book",
  delete_saldima_account: "Delete the Saldima account",
};

interface ContractTool {
  readonly name: string;
  readonly visibility: string;
  readonly billing_exempt: boolean;
  readonly description: string;
  readonly annotations: McpToolDefinition["annotations"];
  readonly inputSchema: McpToolDefinition["inputSchema"];
  readonly outputSchema: Readonly<Record<string, unknown>>;
}

const LIVE_TOOLS = (contract.tools as unknown as readonly ContractTool[]).filter(
  (tool) => LIVE_TOOL_TITLES[tool.name] !== undefined,
);

/** Tools that work before paying, so that paying, exporting and leaving can. */
export const BILLING_EXEMPT_TOOLS: ReadonlySet<string> = new Set(
  (contract.tools as unknown as readonly ContractTool[])
    .filter((tool) => tool.billing_exempt)
    .map((tool) => tool.name),
);

const INPUT_VALIDATORS = new Map(
  LIVE_TOOLS.map((tool) => [
    tool.name,
    new Validator(tool.inputSchema as Schema, "2020-12", false),
  ]),
);

/**
 * The output schema the contract freezes for a tool that already existed, so
 * its definition elsewhere stays the source of everything else.
 */
export function frozenOutputSchema(
  name: string,
): { outputSchema: Readonly<Record<string, unknown>> } | undefined {
  const tool = (
    contract.tools as unknown as ReadonlyArray<
      ContractTool & { readonly status: string }
    >
  ).find((candidate) => candidate.name === name && candidate.status === "existing");
  return tool ? { outputSchema: tool.outputSchema } : undefined;
}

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
