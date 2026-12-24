// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "@playwright/test";

/**
 * What the server really answered during the simulated app's journey. The iPhone
 * repo decodes this file in its own tests.
 */
const FILE = fileURLToPath(
  new URL("../fixtures/companion/replies.json", import.meta.url),
);
const DAY = 24 * 60 * 60 * 1000;
/** The day the recording pretends to have been made. */
const RECORDED_DAY = Date.parse("2026-01-15T00:00:00.000Z");
const RECORDED_TIME = "2026-01-15T12:00:00.000Z";

export interface RecordedReply {
  readonly tool: string;
  readonly isError?: true;
  readonly structuredContent: unknown;
}

/** Ids, dates and tokens differ every time; their shape and sameness do not. */
function steady(replies: readonly RecordedReply[], startedAt: Date): unknown {
  const ids = new Map<string, string>();
  const nth = (id: string) => {
    if (!ids.has(id)) ids.set(id, String(ids.size + 1));
    return ids.get(id) ?? "";
  };
  const today = Math.floor(startedAt.getTime() / DAY) * DAY;
  const text = JSON.stringify(replies)
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, RECORDED_TIME)
    .replace(/(?<=")\d{4}-\d{2}-\d{2}(?=")/g, (day) =>
      new Date(RECORDED_DAY + Date.parse(day) - today).toISOString().slice(0, 10),
    )
    .replace(/http:\/\/[^/"]+(\/app\/export\/once\/)[\w-]+/g, "https://book.example$1x")
    .replace(
      /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g,
      (id) => `00000000-0000-4000-8000-${nth(id).padStart(12, "0")}`,
    )
    .replace(/(?<=["])[0-9a-f]{32}(?=")/g, (id) => nth(id).padStart(32, "0"));
  return JSON.parse(text);
}

/** Compares with the recording, or makes it when `COMPANION_RECORD` is set. */
export function checkReplies(replies: readonly RecordedReply[], startedAt: Date): void {
  const now = { replies: steady(replies, startedAt) };
  if (process.env.COMPANION_RECORD) {
    mkdirSync(dirname(FILE), { recursive: true });
    writeFileSync(FILE, `${JSON.stringify(now, null, 2)}\n`);
    return;
  }
  expect(
    now,
    "replies changed: run `pnpm companion:contract` and read the difference",
  ).toEqual(JSON.parse(readFileSync(FILE, "utf8")));
}
