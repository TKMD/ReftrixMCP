// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 再生成可能率の定義のユニットテスト / Unit tests for the regenerable-rate definition
 */
import { describe, expect, it } from "vitest";
import type { SectionLayoutInfoKeys } from "../../../src/services/section/section-geometry";
import {
  countRegenerable,
  isRegenerable,
  isRegenerableWithHeading,
  regenerableRate,
} from "./regenerable";

const full: SectionLayoutInfoKeys = {
  measured: true,
  bbox: { x: 0, y: 0, width: 1, height: 1 },
  viewport: { width: 1, height: 1 },
  measuredGrid: { display: "block" },
  spacing: { paddingTop: 1 },
  typeScale: { headings: [{ level: 1, fontSize: 40 }], body: { fontSize: 16 } },
};

describe("isRegenerable", () => {
  it("needs bbox, grid, spacing and typeScale together", () => {
    expect(isRegenerable(full)).toBe(true);
    for (const key of ["bbox", "measuredGrid", "spacing", "typeScale"] as const) {
      const copy = { ...full };
      delete copy[key];
      expect(isRegenerable(copy), key).toBe(false);
    }
  });

  it("is false for an unmeasured row", () => {
    expect(isRegenerable({ measured: false })).toBe(false);
  });

  it("the heading variant also needs a heading style", () => {
    expect(isRegenerableWithHeading(full)).toBe(true);
    expect(
      isRegenerableWithHeading({ ...full, typeScale: { headings: [], body: { fontSize: 16 } } })
    ).toBe(false);
  });
});

describe("countRegenerable / regenerableRate", () => {
  it("counts per page and weights by sections across pages", () => {
    const a = countRegenerable([full, full, { measured: false }]);
    const b = countRegenerable([full]);
    expect(a).toEqual({ total: 3, ready: 2, withHeading: 2 });
    const rate = regenerableRate([a, b]);
    expect(rate).toMatchObject({ total: 4, ready: 3, withHeading: 3 });
    expect(rate?.rate).toBeCloseTo(0.75);
  });

  it("returns null with no sections", () => {
    expect(regenerableRate([])).toBeNull();
    expect(regenerableRate([countRegenerable([])])).toBeNull();
  });
});
