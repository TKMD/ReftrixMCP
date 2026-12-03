// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * section-geometry のユニットテスト: ブラウザが返した実測の Node 側検証と layout_info の key。
 * Unit tests for section geometry: Node-side validation of the browser payload and the
 * additive layout_info keys.
 */
import { describe, expect, it } from "vitest";
import {
  SECTION_MIN_HEIGHT_PX as DETECTOR_MIN_HEIGHT_PX,
  SECTION_MIN_WIDTH_RATIO as DETECTOR_MIN_WIDTH_RATIO,
} from "@reftrixmcp/webdesign-core";
import {
  SECTION_ROOT_MIN_HEIGHT_PX,
  SECTION_ROOT_MIN_WIDTH_RATIO,
  SECTION_GEOMETRY_MAX_COORD,
  SECTION_STYLE_MAX_CHARS,
  SECTION_BACKGROUND_MAX_CHARS,
  cleanBackgroundColor,
  bandLayoutGeometry,
  buildSectionLayoutInfoKeys,
  cleanStyleString,
  countGridColumns,
  parsePx,
  parseSectionGeometryPayload,
  sectionLayoutGeometryFor,
} from "../../../src/services/section/section-geometry";

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    vw: 1440,
    vh: 900,
    docH: 3000,
    rows: [
      [0, 0, 0, 1440, 80],
      [1, 0, 80, 1440, 720],
      [2, 0, 2800, 1440, 200],
    ],
    styles: [
      [
        1,
        "grid",
        "480px 480px 480px",
        "24px",
        "row",
        "64px",
        "32px",
        "64px",
        "32px",
        "0px",
        "16px",
      ],
      [2, "flex", "none", "normal", "column", "40px", "0px", "40px", "0px", "0px", "0px"],
    ],
    ...overrides,
  };
}

describe("parseSectionGeometryPayload", () => {
  it("keeps finite rects, the viewport and the document height", () => {
    const g = parseSectionGeometryPayload(payload())!;
    expect(g.viewport).toEqual({ width: 1440, height: 900 });
    expect(g.documentHeight).toBe(3000);
    expect(g.elements.get(1)).toMatchObject({ x: 0, y: 80, width: 1440, height: 720 });
    expect(g.elements.size).toBe(3);
  });

  it("reads grid / flex layout and spacing of section roots", () => {
    const g = parseSectionGeometryPayload(payload())!;
    expect(g.elements.get(1)?.grid).toEqual({
      display: "grid",
      template: "480px 480px 480px",
      columns: 3,
      gap: 24,
    });
    expect(g.elements.get(1)?.spacing).toEqual({
      paddingTop: 64,
      paddingRight: 32,
      paddingBottom: 64,
      paddingLeft: 32,
      marginTop: 0,
      marginBottom: 16,
    });
    // flex: gap "normal" は数値でないので省く / flex: "normal" gap is not a number
    expect(g.elements.get(2)?.grid).toEqual({ display: "flex", direction: "column" });
    expect(g.elements.get(0)?.grid).toBeUndefined();
  });

  it.each([
    ["NaN y", [5, 0, Number.NaN, 100, 100]],
    ["Infinity width", [5, 0, 0, Number.POSITIVE_INFINITY, 100]],
    ["negative y", [5, 0, -10, 100, 100]],
    ["negative height", [5, 0, 10, 100, -1]],
    ["zero width", [5, 0, 10, 0, 100]],
    ["oversize x", [5, SECTION_GEOMETRY_MAX_COORD + 1, 10, 100, 100]],
    ["non-integer pid", [5.5, 0, 10, 100, 100]],
    ["negative pid", [-1, 0, 10, 100, 100]],
    ["string coord", [5, "0", 10, 100, 100]],
    ["wrong arity", [5, 0, 10, 100]],
  ])("rejects a row with %s", (_label, row) => {
    const g = parseSectionGeometryPayload(payload({ rows: [[0, 0, 0, 1440, 80], row] }))!;
    expect(g.elements.has(5)).toBe(false);
    expect(g.elements.has(5.5)).toBe(false);
    expect(g.elements.has(-1)).toBe(false);
    expect(g.elements.size).toBe(1);
  });

  it("keeps a negative x (full-bleed layouts)", () => {
    const g = parseSectionGeometryPayload(payload({ rows: [[7, -16, 0, 1472, 400]] }))!;
    expect(g.elements.get(7)?.x).toBe(-16);
  });

  it.each([
    ["not an object", null],
    ["an array", []],
    ["NaN viewport", payload({ vw: Number.NaN })],
    ["zero viewport height", payload({ vh: 0 })],
    ["Infinity document height", payload({ docH: Number.POSITIVE_INFINITY })],
    ["negative document height", payload({ docH: -1 })],
    ["no rows", payload({ rows: [] })],
    ["rows not an array", payload({ rows: "x" })],
    ["only invalid rows", payload({ rows: [[1, 0, Number.NaN, 1, 1]] })],
  ])("returns null (fail-open) for %s", (_label, raw) => {
    expect(parseSectionGeometryPayload(raw)).toBeNull();
  });

  it("returns null when the element count exceeds the cap", () => {
    expect(parseSectionGeometryPayload(payload(), new Set(), 2)).toBeNull();
  });

  it("drops pids that occur twice in the payload or in the serialized HTML", () => {
    const g = parseSectionGeometryPayload(
      payload({
        rows: [
          [0, 0, 0, 100, 100],
          [1, 0, 100, 100, 100],
          [1, 0, 900, 100, 100],
          [2, 0, 200, 100, 100],
        ],
      }),
      new Set([2])
    )!;
    expect([...g.elements.keys()]).toEqual([0]);
  });

  it("cuts and cleans page-provided style strings", () => {
    const long = "1px ".repeat(SECTION_STYLE_MAX_CHARS);
    const g = parseSectionGeometryPayload(
      payload({
        rows: [[1, 0, 0, 1440, 400]],
        styles: [[1, "gr\u0000id", long, "8px", "row", "1e9px", "-4px", "x", "", "0px", "0px"]],
      })
    )!;
    const grid = g.elements.get(1)?.grid;
    expect(grid?.display).toBe("grid");
    expect(grid?.template?.length).toBeLessThanOrEqual(SECTION_STYLE_MAX_CHARS);
    // 負の padding と px でない値は捨てる / negative padding and non-px values are dropped
    expect(g.elements.get(1)?.spacing).toEqual({ marginTop: 0, marginBottom: 0 });
  });

  it("ignores style rows for unknown pids or of the wrong arity", () => {
    const g = parseSectionGeometryPayload(
      payload({
        rows: [[1, 0, 0, 1440, 400]],
        styles: [[9, "grid"], [1, "block"], "x"],
      })
    )!;
    expect(g.elements.get(1)?.grid).toBeUndefined();
  });

  // TDA L-1: ページ由来の文字列は許可したキーワードと文字だけを残す
  // TDA L-1: page strings keep only allow-listed keywords and characters
  function gridOf(style: unknown[]): unknown {
    const g = parseSectionGeometryPayload(
      payload({ rows: [[1, 0, 0, 1440, 400]], styles: [[1, ...style]] })
    )!;
    return g.elements.get(1)?.grid;
  }
  const PAD = ["0px", "0px", "0px", "0px", "0px", "0px"];

  it("drops the grid info when display is not an allow-listed keyword", () => {
    expect(gridOf(["grid; background:url(x)", "100px", "8px", "row", ...PAD])).toBeUndefined();
    expect(gridOf(["<script>", "none", "normal", "row", ...PAD])).toBeUndefined();
    expect(gridOf(["inline-grid", "100px", "8px", "row", ...PAD])).toMatchObject({
      display: "inline-grid",
    });
    expect(gridOf(["block flow-root", "none", "normal", "row", ...PAD])).toEqual({
      display: "block flow-root",
    });
  });

  it("keeps flex-direction only for its keywords", () => {
    expect(gridOf(["flex", "none", "normal", "column-reverse", ...PAD])).toEqual({
      display: "flex",
      direction: "column-reverse",
    });
    expect(gridOf(["flex", "none", "normal", 'sideways"><img>', ...PAD])).toEqual({
      display: "flex",
    });
  });

  it("drops line names and unsafe characters from grid-template-columns", () => {
    expect(
      gridOf([
        "grid",
        "[full-start] 100px [content-start] minmax(0px, 1fr) [end]",
        "8px",
        "row",
        ...PAD,
      ])
    ).toEqual({ display: "grid", template: "100px minmax(0px, 1fr)", columns: 2, gap: 8 });
    expect(gridOf(["grid", "url(javascript:alert(1)) 100px", "8px", "row", ...PAD])).toEqual({
      display: "grid",
      gap: 8,
    });
    expect(gridOf(["grid", '100px "200px"', "8px", "row", ...PAD])).toEqual({
      display: "grid",
      gap: 8,
    });
  });
});

describe("positioning and unrendered elements (ADR-0056 Amendment 2)", () => {
  const PAD = ["0px", "0px", "0px", "0px", "0px", "0px"];
  function positioningOf(position: unknown): unknown {
    const g = parseSectionGeometryPayload(
      payload({
        rows: [[1, 0, 0, 1440, 400]],
        styles: [[1, "block", "none", "normal", "row", ...PAD, position]],
      })
    )!;
    return g.elements.get(1)?.positioning;
  }

  it("records only fixed and sticky from the computed position", () => {
    expect(positioningOf("fixed")).toBe("fixed");
    expect(positioningOf("sticky")).toBe("sticky");
    expect(positioningOf("STICKY")).toBe("sticky");
    expect(positioningOf("static")).toBeUndefined();
    expect(positioningOf("absolute")).toBeUndefined();
    expect(positioningOf('fixed"><img>')).toBeUndefined();
    expect(positioningOf(42)).toBeUndefined();
  });

  it("still reads style rows of the older shape (without position)", () => {
    const g = parseSectionGeometryPayload(
      payload({
        rows: [[1, 0, 0, 1440, 400]],
        styles: [[1, "grid", "none", "8px", "row", ...PAD]],
      })
    )!;
    expect(g.elements.get(1)?.grid).toMatchObject({ display: "grid" });
    expect(g.elements.get(1)?.positioning).toBeUndefined();
  });

  it("still reads style rows with position but without background colour (12 items)", () => {
    const g = parseSectionGeometryPayload(
      payload({
        rows: [[1, 0, 0, 1440, 400]],
        styles: [[1, "block", "none", "normal", "row", ...PAD, "sticky"]],
      })
    )!;
    expect(g.elements.get(1)?.positioning).toBe("sticky");
    expect(g.elements.get(1)?.backgroundColor).toBeUndefined();
  });

  it("keeps the numbers of unrendered elements, except measured, duplicated or invalid ones", () => {
    const g = parseSectionGeometryPayload(
      payload({ hidden: [7, 8, 8, 1, -3, 1.5, "9", 10] }),
      new Set([10])
    )!;
    expect([...(g.hiddenPids ?? [])].sort((a, b) => a - b)).toEqual([7]);
  });

  it("ignores a hidden list that is not an array or is over the cap", () => {
    expect(parseSectionGeometryPayload(payload({ hidden: "7" }))!.hiddenPids?.size).toBe(0);
    expect(
      parseSectionGeometryPayload(payload({ hidden: [5, 6, 7, 8] }), new Set(), 3)!.hiddenPids?.size
    ).toBe(0);
  });
});

describe("style helpers", () => {
  it("parsePx accepts px values only", () => {
    expect(parsePx("12px")).toBe(12);
    expect(parsePx("-8.5px")).toBe(-8.5);
    expect(parsePx("normal")).toBeUndefined();
    expect(parsePx("1em")).toBeUndefined();
    expect(parsePx(12)).toBeUndefined();
  });

  it("countGridColumns ignores line names and none", () => {
    expect(countGridColumns("[full-start] 100px [content-start] 200px 100px [end]")).toBe(3);
    expect(countGridColumns("none")).toBeUndefined();
    expect(countGridColumns("100px minmax(0px, 1fr) fit-content(40%)")).toBe(3);
  });

  it("cleanStyleString removes control characters and empty values", () => {
    expect(cleanStyleString("a\u0001b")).toBe("ab");
    expect(cleanStyleString("   ")).toBeUndefined();
    expect(cleanStyleString(1)).toBeUndefined();
  });
});

describe("background colour (ADR-0056 Amendment 6, style row of 13 items)", () => {
  const PAD = ["0px", "0px", "0px", "0px", "0px", "0px"];
  function backgroundOf(value: unknown): unknown {
    const g = parseSectionGeometryPayload(
      payload({
        rows: [[1, 0, 0, 1440, 400]],
        styles: [[1, "block", "none", "normal", "row", ...PAD, "static", value]],
      })
    )!;
    return g.elements.get(1)?.backgroundColor;
  }

  it("keeps rgb() and rgba() values, lower-cased", () => {
    expect(backgroundOf("rgb(255, 255, 255)")).toBe("rgb(255, 255, 255)");
    expect(backgroundOf("rgba(0, 0, 0, 0)")).toBe("rgba(0, 0, 0, 0)");
    expect(backgroundOf("RGBA(12, 34, 56, 0.5)")).toBe("rgba(12, 34, 56, 0.5)");
  });

  it("drops anything outside the allowlist", () => {
    expect(backgroundOf("red")).toBeUndefined();
    expect(backgroundOf("#fff")).toBeUndefined();
    expect(backgroundOf("rgb(1, 2, 3); background: url(x)")).toBeUndefined();
    expect(backgroundOf("rgb(1 2 3 / 50%)")).toBeUndefined();
    expect(backgroundOf('rgb(1,2,3)"><img>')).toBeUndefined();
    expect(backgroundOf("url(https://evil.example/x.png)")).toBeUndefined();
    expect(backgroundOf(42)).toBeUndefined();
    expect(backgroundOf(null)).toBeUndefined();
    expect(backgroundOf("")).toBeUndefined();
  });

  it("strips control characters through the shared cleaner and drops values over the cap", () => {
    expect(backgroundOf("rgb(1,\u0000 2, 3)")).toBe("rgb(1, 2, 3)");
    expect(backgroundOf(`rgba(${"1, ".repeat(40)}1)`)).toBeUndefined();
    expect(cleanBackgroundColor("rgba(1, 1, 1, 1)")).toBe("rgba(1, 1, 1, 1)");
    expect(SECTION_BACKGROUND_MAX_CHARS).toBeLessThan(SECTION_STYLE_MAX_CHARS);
  });

  // ADR-0056 Amendment 15: 透明でない値は `background` として書く（`backgroundColor` の key は書かない）
  // Amendment 15: a non-transparent value is written as `background` (never as `backgroundColor`)
  it("is written into layout_info only as `background`, never as `backgroundColor`", () => {
    const g = parseSectionGeometryPayload(
      payload({
        rows: [[1, 0, 0, 1440, 400]],
        styles: [[1, "block", "none", "normal", "row", ...PAD, "static", "rgb(1, 2, 3)"]],
      })
    )!;
    expect(g.elements.get(1)?.backgroundColor).toBe("rgb(1, 2, 3)");
    const lg = sectionLayoutGeometryFor(g, 1)!;
    expect(lg.background).toBe("rgb(1, 2, 3)");
    const keys = buildSectionLayoutInfoKeys({ startY: 0, endY: 400, height: 400 }, lg);
    expect(keys.background).toBe("rgb(1, 2, 3)");
    expect(Object.keys(keys)).not.toContain("backgroundColor");
  });
});

describe("layout_info keys", () => {
  const g = parseSectionGeometryPayload(payload())!;

  it("are marked unmeasured without a measurement", () => {
    expect(buildSectionLayoutInfoKeys({ startY: 0, endY: 50, height: 50 }, undefined)).toEqual({
      measured: false,
    });
    expect(sectionLayoutGeometryFor(g, undefined)).toBeUndefined();
    expect(sectionLayoutGeometryFor(g, 42)).toBeUndefined();
  });

  it("take bbox y and height from the persisted position", () => {
    const lg = sectionLayoutGeometryFor(g, 1)!;
    const keys = buildSectionLayoutInfoKeys({ startY: 80, endY: 800, height: 720 }, lg);
    expect(keys).toEqual({
      measured: true,
      bbox: { x: 0, y: 80, width: 1440, height: 720 },
      viewport: { width: 1440, height: 900 },
      measuredGrid: { display: "grid", template: "480px 480px 480px", columns: 3, gap: 24 },
      spacing: {
        paddingTop: 64,
        paddingRight: 32,
        paddingBottom: 64,
        paddingLeft: 32,
        marginTop: 0,
        marginBottom: 16,
      },
    });
    // 後処理で位置が伸びても bbox は位置に揃う / bbox follows a post-processed position
    const merged = buildSectionLayoutInfoKeys({ startY: 80, endY: 2000, height: 1920 }, lg);
    expect(merged.bbox).toEqual({ x: 0, y: 80, width: 1440, height: 1920 });
  });

  it("are unmeasured when the position is not finite", () => {
    const lg = sectionLayoutGeometryFor(g, 1)!;
    expect(
      buildSectionLayoutInfoKeys({ startY: Number.NaN, endY: 1, height: 1 }, lg).measured
    ).toBe(false);
  });
});

describe("bandLayoutGeometry (ADR-0056 Amendment 6)", () => {
  const g = parseSectionGeometryPayload(payload())!;
  const root = sectionLayoutGeometryFor(g, 1)!;

  it("keeps the root x / width with the band's y / height and drops the root layout", () => {
    const band = bandLayoutGeometry(root, { index: 2, of: 3 }, { startY: 300, height: 400 })!;
    expect(band.bbox).toEqual({ x: 0, y: 300, width: 1440, height: 400 });
    expect(band.band).toEqual({ index: 2, of: 3 });
    expect(band.viewport).toEqual({ width: 1440, height: 900 });
    expect(band.grid).toBeUndefined();
    expect(band.spacing).toBeUndefined();
  });

  it("is undefined without a root measurement or with a non-finite position", () => {
    expect(
      bandLayoutGeometry(undefined, { index: 1, of: 2 }, { startY: 0, height: 1 })
    ).toBeUndefined();
    expect(bandLayoutGeometry(root, { index: 1, of: 2 }, undefined)).toBeUndefined();
    expect(
      bandLayoutGeometry(root, { index: 1, of: 2 }, { startY: Number.NaN, height: 1 })
    ).toBeUndefined();
  });

  it("does not put band into the layout_info keys", () => {
    const band = bandLayoutGeometry(root, { index: 1, of: 2 }, { startY: 80, height: 400 })!;
    const keys = buildSectionLayoutInfoKeys({ startY: 80, endY: 480, height: 400 }, band);
    expect(Object.keys(keys)).not.toContain("band");
    expect(keys.bbox).toEqual({ x: 0, y: 80, width: 1440, height: 400 });
  });
});

// TDA L-4: 測定（Phase 0）と検出器のセクションの根の大きさの下限は同じ値でなければならない
// TDA L-4: the section-root size floors of the measurement and the detector must stay equal
describe("section-root size floors (TDA L-4)", () => {
  it("match the detector's floors", () => {
    expect(SECTION_ROOT_MIN_WIDTH_RATIO).toBe(DETECTOR_MIN_WIDTH_RATIO);
    expect(SECTION_ROOT_MIN_HEIGHT_PX).toBe(DETECTOR_MIN_HEIGHT_PX);
  });
});
