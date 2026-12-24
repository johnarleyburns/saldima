// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { FEATURE_FLAGS, featureEnabled } from "./feature-flags.ts";

describe("feature flags", () => {
  it("are off unless the value is exactly on", () => {
    for (const flag of FEATURE_FLAGS) {
      expect(featureEnabled({}, flag)).toBe(false);
      for (const value of ["", "On", "ON", " on", "true", "1", "yes", "off"]) {
        expect(featureEnabled({ [flag]: value }, flag), `${flag}=${value}`).toBe(false);
      }
      expect(featureEnabled({ [flag]: "on" }, flag)).toBe(true);
    }
  });

  it("do not leak from one flag to another", () => {
    expect(featureEnabled({ APP_SIGNUP: "on" }, "ACCOUNT_PURGE")).toBe(false);
  });
});
