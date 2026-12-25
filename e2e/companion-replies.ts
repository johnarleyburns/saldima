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
    // Days, also in GnuCash's own "2026-01-12 10:59:00 +0000".
    .replace(/(?<=")\d{4}-\d{2}-\d{2}(?="| \d\d:)/g, (day) =>
      new Date(RECORDED_DAY + Date.parse(day) - today).toISOString().slice(0, 10),
    )
    // The one date that does not move with the day of the test.
    .replace(/(?<="income_from":")[\d-]+/g, "2026-01-01")
    .replace(/http:\/\/[^/"]+(\/app\/export\/once\/)[\w-]+/g, "https://book.example$1x")
    .replace(
      /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g,
      (id) => `00000000-0000-4000-8000-${nth(id).padStart(12, "0")}`,
    )
    .replace(/(?<=["])[0-9a-f]{32}(?=")/g, (id) => nth(id).padStart(32, "0"));
  return JSON.parse(text);
}

/**
 * The journey's purchases are a few days old. In the first week of January they
 * can be last year's, and then this year's figures are not the recorded ones.
 */
function withoutThisYear(replies: unknown): unknown {
  return JSON.parse(JSON.stringify(replies), (key, value) =>
    ["income", "expenses", "net_profit"].includes(key) ? "0.00" : value,
  );
}

/** Compares with the recording, or makes it when `COMPANION_RECORD` is set. */
export function checkReplies(replies: readonly RecordedReply[], startedAt: Date): void {
  const now = { replies: steady(replies, startedAt) };
  if (process.env.COMPANION_RECORD) {
    mkdirSync(dirname(FILE), { recursive: true });
    writeFileSync(FILE, `${JSON.stringify(now, null, 2)}\n`);
    return;
  }
  const newYear = startedAt.getUTCMonth() === 0 && startedAt.getUTCDate() <= 7;
  const compared = newYear ? withoutThisYear : (replies: unknown) => replies;
  expect(
    compared(now),
    "replies changed: run `pnpm companion:contract` and read the difference",
  ).toEqual(compared(JSON.parse(readFileSync(FILE, "utf8"))));
}
