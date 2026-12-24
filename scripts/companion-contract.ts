// SPDX-License-Identifier: AGPL-3.0-only
//
// Writes `fixtures/companion/contract.json`: what this server really offers the
// iPhone app, taken from the running code. The iPhone repo pins a commit and
// builds against the file. A change that would break an app already on people's
// phones is refused unless `contractVersion` goes up.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { APP_TOOL_DEFINITIONS } from "../apps/web/src/mcp-app-tools.ts";
import { MCP_TOOL_DEFINITIONS } from "../apps/web/src/mcp-tools.ts";
import { companionContract } from "../packages/testkit/src/companion-contract.ts";

export const CONTRACT_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "../fixtures/companion/contract.json",
);

type Schema = Readonly<Record<string, unknown>>;

export interface FrozenTool {
  readonly name: string;
  readonly visibility: "public" | "app";
  readonly inputSchema: Schema;
  readonly outputSchema: Schema;
}

export interface FrozenContract {
  readonly contractVersion: number;
  readonly errorSchema: Schema;
  readonly tools: readonly FrozenTool[];
}

export function buildContract(): FrozenContract {
  const tools = companionContract.tools.map(({ name, visibility }): FrozenTool => {
    const offered = visibility === "app" ? APP_TOOL_DEFINITIONS : MCP_TOOL_DEFINITIONS;
    const tool = offered.find((candidate) => candidate.name === name);
    if (!tool?.outputSchema) throw new Error(`the server does not offer ${name}`);
    return {
      name,
      visibility,
      inputSchema: tool.inputSchema as unknown as Schema,
      outputSchema: tool.outputSchema as unknown as Schema,
    };
  });
  const { contractVersion, errorSchema } = companionContract;
  return { contractVersion, errorSchema, tools };
}

/** Everything that would break an app built from `before`. */
export function breakingChanges(
  before: FrozenContract,
  after: FrozenContract,
): readonly string[] {
  const found: string[] = [];
  for (const old of before.tools) {
    const now = after.tools.find((tool) => tool.name === old.name);
    if (!now) {
      found.push(`${old.name}: removed`);
      continue;
    }
    compare(`${old.name} input`, old.inputSchema, now.inputSchema, "input", found);
    compare(`${old.name} output`, old.outputSchema, now.outputSchema, "output", found);
  }
  compare("error", before.errorSchema, after.errorSchema, "output", found);
  return found;
}

const NOTES = new Set(["description", "title", "examples", "$comment"]);
const record = (value: unknown): Schema => (value ?? {}) as Schema;
const names = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.map(String) : [];

/**
 * Only additions the app cannot notice are allowed: a new optional input, or a
 * new output field. Any other difference is reported, even one that might be
 * harmless, because a person should decide that.
 */
function compare(
  path: string,
  before: Schema,
  after: Schema,
  side: "input" | "output",
  found: string[],
): void {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (NOTES.has(key)) continue;
    if (key === "properties") {
      const then = record(before.properties);
      const now = record(after.properties);
      for (const [name, schema] of Object.entries(then)) {
        if (!(name in now)) found.push(`${path}.${name}: removed`);
        else compare(`${path}.${name}`, record(schema), record(now[name]), side, found);
      }
    } else if (key === "required") {
      const [then, now] = [names(before.required), names(after.required)];
      for (const name of then) {
        if (side === "output" && !now.includes(name)) {
          found.push(`${path}.${name}: no longer always there`);
        }
      }
      for (const name of now) {
        if (side === "input" && !then.includes(name)) {
          found.push(`${path}.${name}: now required`);
        }
      }
    } else if (key === "items") {
      compare(`${path}[]`, record(before.items), record(after.items), side, found);
    } else if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      found.push(`${path}: ${key} changed`);
    }
  }
}

export const contractText = (contract: FrozenContract): string =>
  `${JSON.stringify(contract, null, 2)}\n`;

function main(): void {
  const next = buildContract();
  if (existsSync(CONTRACT_FILE)) {
    const frozen = JSON.parse(readFileSync(CONTRACT_FILE, "utf8")) as FrozenContract;
    const broken = breakingChanges(frozen, next);
    if (broken.length > 0 && next.contractVersion <= frozen.contractVersion) {
      console.error(
        `This would break apps already installed. Undo it, or raise contractVersion:\n${broken.join("\n")}`,
      );
      process.exit(1);
    }
  }
  mkdirSync(dirname(CONTRACT_FILE), { recursive: true });
  writeFileSync(CONTRACT_FILE, contractText(next));
  console.log(`wrote ${next.tools.length} tools`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
