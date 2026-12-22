// SPDX-License-Identifier: AGPL-3.0-only

/**
 * GnuCash check-format files (`.chk`) and the built-in check layouts.
 * Follows the public GnuCash manual Appendix B `*.chk` format: INI-style
 * `[Top]`, optional `[Check Positions]` and `[Check Items]` groups; item
 * coordinates are in 72-point-per-inch print units from the page origin.
 * Parsing/validation here is original code written from the documented
 * format, not copied from GnuCash.
 */

import { GncXmlError } from "@saldima/gnucash";

export type CheckItemAlign = "left" | "center" | "right";

export interface CheckFormatItem {
  readonly number: number;
  readonly type: string;
  readonly coords: readonly number[];
  readonly align: CheckItemAlign;
  readonly blockingChars: boolean;
  readonly dateFormat: boolean;
  readonly font: string | null;
  readonly text: string | null;
}

export interface CheckFormat {
  readonly guid: string;
  readonly title: string;
  readonly rotation: number;
  readonly translation: readonly [number, number];
  readonly font: string | null;
  readonly showGrid: boolean;
  readonly showBoxes: boolean;
  /** Height of one check when multi-check per page, else null (single check). */
  readonly checkHeight: number | null;
  /** Named positions on a multi-check sheet; empty for a single check format. */
  readonly positions: readonly string[];
  readonly items: readonly CheckFormatItem[];
  readonly builtIn?: boolean;
}

const CHECK_ITEM_TYPES = new Set([
  "PAYEE",
  "DATE",
  "NOTES",
  "CHECK_NUMBER",
  "MEMO",
  "ACTION",
  "AMOUNT_WORDS",
  "AMOUNT_NUMBER",
  "ADDRESS",
  "SPLITS_ACCOUNT",
  "SPLITS_AMOUNT",
  "SPLITS_MEMO",
  "TEXT",
]);

function parseNumberList(raw: string): number[] {
  return raw
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => Number(part));
}

function parseBoolean(raw: string, fallback = false): boolean {
  const value = raw.trim().toLowerCase();
  if (value === "true" || value === "1" || value === "yes") return true;
  if (value === "false" || value === "0" || value === "no") return false;
  return fallback;
}

/** Parses one GnuCash `.chk` check-format file, rejecting malformed definitions. */
export function parseCheckFormat(text: string): CheckFormat {
  const sections = new Map<string, Array<[string, string]>>();
  let current: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[(.+)]$/.exec(line);
    if (header) {
      current = (header[1] ?? "").trim().toLowerCase();
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    const equals = line.indexOf("=");
    if (equals === -1 || current === null) {
      throw new GncXmlError(`Malformed check format line: ${line}`);
    }
    const key = line.slice(0, equals).trim().toLowerCase();
    const value = line.slice(equals + 1).trim();
    sections.get(current)?.push([key, value]);
  }
  const get = (section: string, key: string): string | undefined =>
    sections.get(section)?.find(([candidate]) => candidate === key)?.[1];
  const top = sections.get("top");
  if (!top) throw new GncXmlError("Check format has no [Top] section.");
  const guid = get("top", "guid")?.trim() ?? "";
  const title = get("top", "title")?.trim() ?? "";
  if (!guid) throw new GncXmlError("Check format needs a Guid in [Top].");
  if (!title) throw new GncXmlError("Check format needs a Title in [Top].");
  const rotation = Number(get("top", "rotation") ?? "0");
  const translation = parseNumberList(get("top", "translation") ?? "0;0");
  if (!Number.isFinite(rotation)) {
    throw new GncXmlError("Check format Rotation must be a number.");
  }
  if (
    translation.length !== 2 ||
    translation.some((value) => !Number.isFinite(value))
  ) {
    throw new GncXmlError(
      "Check format Translation must be two numbers separated by ';'.",
    );
  }
  const checkHeightRaw = get("check positions", "height");
  const checkHeight = checkHeightRaw === undefined ? null : Number(checkHeightRaw);
  if (checkHeight !== null && (!Number.isFinite(checkHeight) || checkHeight <= 0)) {
    throw new GncXmlError("Check Positions Height must be a positive number.");
  }
  const namesRaw = get("check positions", "names");
  const positions =
    namesRaw === undefined
      ? []
      : namesRaw
          .split(";")
          .map((name) => name.trim())
          .filter(Boolean);
  if (positions.length > 0 && checkHeight === null) {
    throw new GncXmlError(
      "Multi-check formats need [Check Positions] Height and Names.",
    );
  }
  const itemValues = new Map<string, string>();
  for (const [key, value] of sections.get("check items") ?? []) {
    itemValues.set(key, value);
  }
  const items: CheckFormatItem[] = [];
  for (let number = 1; ; number += 1) {
    const typeRaw = itemValues.get(`type_${number}`);
    if (typeRaw === undefined) break;
    const type = typeRaw.toUpperCase();
    if (!CHECK_ITEM_TYPES.has(type)) {
      throw new GncXmlError(`Unknown check item type "${typeRaw}".`);
    }
    const coords = parseNumberList(itemValues.get(`coords_${number}`) ?? "");
    if (coords.length !== 2 && coords.length !== 4) {
      throw new GncXmlError(`Check item ${number} needs two or four Coords values.`);
    }
    if (coords.some((value) => !Number.isFinite(value))) {
      throw new GncXmlError(`Check item ${number} has non-numeric Coords.`);
    }
    const alignRaw = (itemValues.get(`align_${number}`) ?? "left").toLowerCase();
    const align: CheckItemAlign =
      alignRaw === "center" || alignRaw === "right" ? alignRaw : "left";
    items.push({
      number,
      type,
      coords,
      align,
      blockingChars: parseBoolean(
        itemValues.get(`blocking_chars_${number}`) ?? "",
        false,
      ),
      dateFormat: parseBoolean(itemValues.get(`dateformat_${number}`) ?? "", false),
      font: itemValues.get(`font_${number}`) ?? null,
      text: itemValues.get(`text_${number}`) ?? null,
    });
  }
  if (items.length === 0) {
    throw new GncXmlError("Check format has no [Check Items].");
  }
  return {
    guid,
    title,
    rotation,
    translation: [translation[0] as number, translation[1] as number],
    font: get("top", "font") ?? null,
    showGrid: parseBoolean(get("top", "show_grid") ?? "", false),
    showBoxes: parseBoolean(get("top", "show_boxes") ?? "", false),
    checkHeight,
    positions,
    items,
  };
}

function copyItemsWithOffset(
  items: readonly CheckFormatItem[],
  offsetY: number,
  prefix: string,
): CheckFormatItem[] {
  return items.map((item, index) => ({
    ...item,
    number: index + 1,
    coords:
      item.coords.length >= 2
        ? [
            item.coords[0] as number,
            (item.coords[1] as number) + offsetY,
            ...item.coords.slice(2),
          ]
        : item.coords,
    text: item.text === null ? null : `${prefix}${item.text}`,
  }));
}

const SINGLE_ITEMS: readonly CheckFormatItem[] = [
  {
    number: 1,
    type: "PAYEE",
    coords: [90, 102],
    align: "left",
    blockingChars: false,
    dateFormat: false,
    font: null,
    text: null,
  },
  {
    number: 2,
    type: "AMOUNT_WORDS",
    coords: [90, 132],
    align: "left",
    blockingChars: false,
    dateFormat: false,
    font: null,
    text: null,
  },
  {
    number: 3,
    type: "AMOUNT_NUMBER",
    coords: [500, 102],
    align: "left",
    blockingChars: true,
    dateFormat: false,
    font: null,
    text: null,
  },
  {
    number: 4,
    type: "DATE",
    coords: [500, 67],
    align: "left",
    blockingChars: false,
    dateFormat: false,
    font: null,
    text: null,
  },
  {
    number: 5,
    type: "NOTES",
    coords: [50, 212],
    align: "left",
    blockingChars: false,
    dateFormat: false,
    font: null,
    text: null,
  },
];

/**
 * The built-in layouts: Saldima's single US-Letter check and a three-per-page
 * Top/Middle/Bottom sheet (each position repeats the same check items offset
 * by the check height, like GnuCash's `quicken_3part.chk` three-check sheet).
 */
export function builtInCheckFormats(): readonly CheckFormat[] {
  const checkHeight = 252;
  const positions = ["Top", "Middle", "Bottom"] as const;
  const threePartItems = positions.flatMap((_position, index) =>
    copyItemsWithOffset(SINGLE_ITEMS, index * checkHeight, ""),
  );
  return [
    {
      guid: "saldima-quicken-single",
      title: "Quicken/QuickBooks US-Letter (single check)",
      rotation: 0,
      translation: [0, 4],
      font: null,
      showGrid: false,
      showBoxes: false,
      checkHeight: null,
      positions: [],
      items: SINGLE_ITEMS,
      builtIn: true,
    },
    {
      guid: "saldima-quicken-3part",
      title: "Quicken/QuickBooks US-Letter 3-part (Top/Middle/Bottom)",
      rotation: 0,
      translation: [0, 4],
      font: null,
      showGrid: false,
      showBoxes: false,
      checkHeight,
      positions,
      items: threePartItems,
      builtIn: true,
    },
  ];
}

/** Vertical offset applied to items when printing the selected position. */
export function checkPositionOffset(
  format: CheckFormat,
  position: string | undefined,
): number {
  if (format.positions.length === 0) return 0;
  const index = position ? format.positions.indexOf(position) : 0;
  if (index < 0) {
    throw new GncXmlError(`Unknown check position "${position ?? ""}".`);
  }
  return index * (format.checkHeight ?? 0);
}
