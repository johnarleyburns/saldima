// SPDX-License-Identifier: AGPL-3.0-only
import {
  type FeatureFlag,
  type FeatureFlagEnv,
  featureEnabled,
} from "./feature-flags.ts";
import { companionToolDefinitions } from "./mcp-companion-tools.ts";
import type { McpToolDefinition } from "./mcp-tools.ts";

/**
 * Tools for the Saldima iPhone app alone, kept apart from the public
 * `MCP_TOOL_DEFINITIONS` that ChatGPT, Claude and other clients see. Listed
 * and callable only for the first-party client; see `docs/companion/SPEC.md`
 * section 4.
 */
export const APP_TOOL_DEFINITIONS: readonly McpToolDefinition[] =
  companionToolDefinitions("app");

/** Finished tools that stay hidden until the owner turns their feature on. */
const FLAGGED_TOOLS: Readonly<Record<string, FeatureFlag>> = {
  get_subscription: "APPLE_BILLING",
  redeem_app_store_purchase: "APPLE_BILLING",
  delete_saldima_account: "ACCOUNT_DELETION",
};

export function appToolsFor(env: FeatureFlagEnv): readonly McpToolDefinition[] {
  return APP_TOOL_DEFINITIONS.filter((tool) => {
    const flag = FLAGGED_TOOLS[tool.name];
    return flag === undefined || featureEnabled(env, flag);
  });
}
