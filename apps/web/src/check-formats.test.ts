// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
  builtInCheckFormats,
  checkPositionOffset,
  parseCheckFormat,
} from "./check-formats.ts";

const SAMPLE = `[Top]
Guid = 11111111-2222-3333-4444-555555555555
Title = Test Checks
Rotation = 0.0
Translation = 0.0;4.0
Font = Sans 10

[Check Positions]
Height = 252.0
Names = Top;Middle;Bottom

[Check Items]
Type_1 = PAYEE
Coords_1 = 90.0;102.0;400.0;20.0

Type_2 = AMOUNT_WORDS
Coords_2 = 90.0;132.0

Type_3 = TEXT
Coords_3 = 50.0;200.0
Text_3 = VOID
Align_3 = right
`;

describe("GnuCash check formats", () => {
  it("parses a .chk file with multiple check positions and item fields", () => {
    const format = parseCheckFormat(SAMPLE);
    expect(format).toMatchObject({
      guid: "11111111-2222-3333-4444-555555555555",
      title: "Test Checks",
      rotation: 0,
      translation: [0, 4],
      font: "Sans 10",
      checkHeight: 252,
      positions: ["Top", "Middle", "Bottom"],
    });
    expect(format.items).toHaveLength(3);
    expect(format.items[0]).toMatchObject({
      type: "PAYEE",
      coords: [90, 102, 400, 20],
      align: "left",
    });
    expect(format.items[2]).toMatchObject({
      type: "TEXT",
      text: "VOID",
      align: "right",
    });
    expect(checkPositionOffset(format, "Top")).toBe(0);
    expect(checkPositionOffset(format, "Middle")).toBe(252);
    expect(checkPositionOffset(format, "Bottom")).toBe(504);
    expect(() => checkPositionOffset(format, "Fourth")).toThrow(
      /Unknown check position/,
    );
  });

  it("rejects malformed check formats", () => {
    expect(() => parseCheckFormat("[Top]\nGuid = x\nTitle = y\n")).toThrow(
      /no \[Check Items\]/,
    );
    expect(() =>
      parseCheckFormat(
        `[Top]\nGuid = g\nTitle = t\n\n[Check Items]\nType_1 = BOGUS\nCoords_1 = 1;2\n`,
      ),
    ).toThrow(/Unknown check item type/);
    expect(() =>
      parseCheckFormat(
        `[Top]\nGuid = g\nTitle = t\n\n[Check Items]\nType_1 = PAYEE\nCoords_1 = 1\n`,
      ),
    ).toThrow(/two or four Coords/);
    expect(() =>
      parseCheckFormat(
        `[Top]\nGuid = g\nTitle = t\n\n[Check Positions]\nNames = Top\n\n[Check Items]\nType_1 = PAYEE\nCoords_1 = 1;2\n`,
      ),
    ).toThrow(/Height and Names/);
  });

  it("provides built-in single-check and 3-part multi-check sheet layouts", () => {
    const formats = builtInCheckFormats();
    expect(formats.map((format) => format.guid)).toEqual([
      "saldima-quicken-single",
      "saldima-quicken-3part",
    ]);
    const single = formats[0];
    const threePart = formats[1];
    expect(single?.positions).toEqual([]);
    expect(threePart?.positions).toEqual(["Top", "Middle", "Bottom"]);
    expect(threePart?.items).toHaveLength(15);
    expect(threePart?.items[5]?.coords).toEqual(
      single?.items[0]?.coords.map((value, index) =>
        index === 1 ? value + 252 : value,
      ),
    );
  });
});
