// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 合成 fixture のラベルのまとめ（`data-eval-group`、ADR-0056 Amendment 11）。
 * Grouped labels for synthetic fixtures (`data-eval-group`, ADR-0056 Amendment 11).
 */
import { describe, expect, it } from "vitest";
import { mergeLabelGroups } from "./label-groups";

describe("mergeLabelGroups", () => {
  it("merges the members of one group into a single label span", () => {
    expect(
      mergeLabelGroups([
        { type: "hero", yStart: 0, yEnd: 700 },
        { type: "footer", yStart: 1900, yEnd: 2420, group: "f" },
        { type: "footer", yStart: 2420, yEnd: 2540, group: "f" },
        { type: "footer", yStart: 2540, yEnd: 2590, group: "f" },
      ])
    ).toEqual([
      { type: "hero", yStart: 0, yEnd: 700 },
      { type: "footer", yStart: 1900, yEnd: 2590 },
    ]);
  });

  it("keeps labels without a group, and different groups, apart", () => {
    expect(
      mergeLabelGroups([
        { type: "feature", yStart: 900, yEnd: 1200, group: "a" },
        { type: "feature", yStart: 1200, yEnd: 1500, group: "b" },
        { type: "feature", yStart: 1500, yEnd: 1800 },
        { type: "feature", yStart: 0, yEnd: 900, group: "" },
      ])
    ).toEqual([
      { type: "feature", yStart: 0, yEnd: 900 },
      { type: "feature", yStart: 900, yEnd: 1200 },
      { type: "feature", yStart: 1200, yEnd: 1500 },
      { type: "feature", yStart: 1500, yEnd: 1800 },
    ]);
  });

  it("spans members given out of y order", () => {
    expect(
      mergeLabelGroups([
        { type: "footer", yStart: 2540, yEnd: 2590, group: "f" },
        { type: "footer", yStart: 1900, yEnd: 2420, group: "f" },
      ])
    ).toEqual([{ type: "footer", yStart: 1900, yEnd: 2590 }]);
  });

  it("rejects a group whose members have different types", () => {
    expect(() =>
      mergeLabelGroups([
        { type: "footer", yStart: 0, yEnd: 10, group: "f" },
        { type: "cta", yStart: 10, yEnd: 20, group: "f" },
      ])
    ).toThrow(/mixes types footer and cta/);
  });
});
