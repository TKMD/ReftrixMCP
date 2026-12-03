// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * セクション実測の追加 key（typeScale / media / alignment）の検証（ADR-0056 Amendment 3）。
 * ブラウザが返す値は信用せず Node 側で型・範囲・キーワード・文字数を検証し直す。
 *
 * Validation of the extra section-geometry keys (typeScale / media / alignment; ADR-0056
 * Amendment 3). Browser values are untrusted and re-validated in Node (type, range, keyword, length).
 */
import { describe, expect, it } from "vitest";
import {
  SECTION_FONT_FAMILY_MAX_CHARS,
  SECTION_MEDIA_MAX_ITEMS,
  cleanFontFamily,
  cleanFontWeight,
  deriveAlignment,
  readMedia,
  readTypeScale,
} from "../../../src/services/section/section-geometry-extras";
import {
  SECTION_GEOMETRY_MAX_COORD,
  SECTION_GEOMETRY_MAX_ELEMENTS,
  buildSectionLayoutInfoKeys,
  fragmentLayoutGeometry,
  parseSectionGeometryPayload,
  sectionLayoutGeometryFor,
  unionLayoutGeometry,
  type SectionLayoutGeometry,
} from "../../../src/services/section/section-geometry";

describe("cleanFontFamily", () => {
  it.each([
    ['"Noto Sans JP", sans-serif', "Noto Sans JP"],
    ["'Helvetica Neue', Arial", "Helvetica Neue"],
    ["Arial, sans-serif", "Arial"],
    ["游ゴシック体, YuGothic, sans-serif", "游ゴシック体"],
    ["system-ui", "system-ui"],
  ])("keeps only the first name of %s", (raw, expected) => {
    expect(cleanFontFamily(raw)).toBe(expected);
  });

  it.each([
    ["css injection", 'Arial"; } body { background: url(//x) }'],
    ["braces", "Fo{o}"],
    ["angle brackets", "<script>"],
    ["semicolon", "Foo; bar"],
    ["backslash", "Foo\\bar"],
    ["empty", ""],
    ["non string", 12],
    ["too long", "a".repeat(SECTION_FONT_FAMILY_MAX_CHARS + 1)],
  ])("drops %s", (_name, raw) => {
    expect(cleanFontFamily(raw)).toBeUndefined();
  });
});

describe("cleanFontWeight", () => {
  it.each([
    ["400", 400],
    ["700", 700],
    ["1", 1],
    ["1000", 1000],
  ])("%s -> %s", (raw, expected) => {
    expect(cleanFontWeight(raw)).toBe(expected);
  });

  it.each(["0", "1001", "bold", "-400", "400.5", "", 400, "99999"])("drops %s", (raw) => {
    expect(cleanFontWeight(raw)).toBeUndefined();
  });
});

describe("readTypeScale", () => {
  it("reads headings (first per level, in level order) and the body", () => {
    const scale = readTypeScale(
      [
        [2, "32px", "40px", "700", '"Noto Sans JP", sans-serif'],
        [1, "48px", "normal", "700", "Arial"],
        [2, "20px", "28px", "400", "Arial"], // 2 つ目の h2 は使わない / second h2 ignored
      ],
      ["16px", "24px", "400", "system-ui"]
    );
    expect(scale).toEqual({
      headings: [
        { level: 1, fontSize: 48, fontWeight: 700, fontFamily: "Arial" },
        { level: 2, fontSize: 32, lineHeight: 40, fontWeight: 700, fontFamily: "Noto Sans JP" },
      ],
      body: { fontSize: 16, lineHeight: 24, fontWeight: 400, fontFamily: "system-ui" },
    });
  });

  it("returns undefined when nothing is readable", () => {
    expect(readTypeScale([], null)).toBeUndefined();
    expect(readTypeScale("x", 5)).toBeUndefined();
    expect(readTypeScale([[1, "1em", "", "", ""]], ["", "", "", ""])).toBeUndefined();
  });

  it.each([
    ["level 0", [0, "20px", "", "", ""]],
    ["level 7", [7, "20px", "", "", ""]],
    ["fractional level", [1.5, "20px", "", "", ""]],
    ["string level", ["1", "20px", "", "", ""]],
    ["NaN size", [1, "NaNpx", "", "", ""]],
    ["negative size", [1, "-4px", "", "", ""]],
    ["zero size", [1, "0px", "", "", ""]],
    ["huge size", [1, "5000px", "", "", ""]],
    ["relative unit", [1, "2em", "", "", ""]],
    ["wrong length", [1, "20px", "", ""]],
    ["not an array", { level: 1 }],
  ])("drops a heading row with %s", (_name, row) => {
    expect(readTypeScale([row], null)).toBeUndefined();
  });

  it("keeps a valid style but omits invalid optional parts", () => {
    const scale = readTypeScale([[3, "24px", "normal", "bold", "Foo; bar"]], null);
    expect(scale).toEqual({ headings: [{ level: 3, fontSize: 24 }] });
  });

  it("reads a body without headings", () => {
    expect(readTypeScale([], ["18px", "normal", "300", "Georgia"])).toEqual({
      headings: [],
      body: { fontSize: 18, fontWeight: 300, fontFamily: "Georgia" },
    });
  });

  it("caps the headings to the six levels", () => {
    const rows = [1, 2, 3, 4, 5, 6].map((level) => [level, `${40 - level}px`, "", "", ""]);
    const scale = readTypeScale([...rows, ...rows], null);
    expect(scale?.headings.map((h) => h.level)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("readMedia", () => {
  it("keeps the largest items first and caps at the maximum", () => {
    const rows = Array.from({ length: SECTION_MEDIA_MAX_ITEMS + 3 }, (_, i) => [
      "img",
      0,
      i * 10,
      100 + i,
      100,
    ]);
    const media = readMedia(rows);
    expect(media).toHaveLength(SECTION_MEDIA_MAX_ITEMS);
    expect(media?.[0]?.bbox.width).toBe(100 + SECTION_MEDIA_MAX_ITEMS + 2);
    const areas = (media ?? []).map((m) => m.bbox.width * m.bbox.height);
    expect([...areas].sort((a, b) => b - a)).toEqual(areas);
  });

  it("keeps document order on equal areas", () => {
    const media = readMedia([
      ["video", 0, 10, 50, 50],
      ["img", 0, 400, 50, 50],
    ]);
    expect(media?.map((m) => m.kind)).toEqual(["video", "img"]);
  });

  it("accepts every recorded kind", () => {
    const media = readMedia(
      ["img", "video", "svg", "canvas", "bg"].map((k, i) => [k, 0, i * 100, 80, 80])
    );
    expect(media?.map((m) => m.kind)).toEqual(["img", "video", "svg", "canvas", "bg"]);
  });

  it.each([
    ["unknown kind", ["iframe", 0, 0, 100, 100]],
    ["script kind", ["<script>", 0, 0, 100, 100]],
    ["non string kind", [1, 0, 0, 100, 100]],
    ["zero width", ["img", 0, 0, 0, 100]],
    ["negative height", ["img", 0, 0, 100, -5]],
    ["negative y", ["img", 0, -1, 100, 100]],
    ["NaN", ["img", Number.NaN, 0, 100, 100]],
    ["Infinity", ["img", 0, 0, Number.POSITIVE_INFINITY, 100]],
    ["oversize", ["img", SECTION_GEOMETRY_MAX_COORD + 1, 0, 100, 100]],
    ["wrong length", ["img", 0, 0, 100]],
    ["extra field (a URL)", ["img", 0, 0, 100, 100, "https://example.com/a.png"]],
  ])("drops a row with %s", (_name, row) => {
    expect(readMedia([row])).toBeUndefined();
  });

  it("allows a negative x (full-bleed decoration) and returns undefined for non arrays", () => {
    expect(readMedia([["img", -20, 5, 100, 100]])?.[0]?.bbox).toEqual({
      x: -20,
      y: 5,
      width: 100,
      height: 100,
    });
    expect(readMedia("img")).toBeUndefined();
    expect(readMedia([])).toBeUndefined();
  });
});

describe("deriveAlignment", () => {
  it.each([
    ["block", undefined, "center", "normal", "normal", "center"],
    ["block", undefined, "right", "normal", "normal", "right"],
    ["block", undefined, "end", "normal", "normal", "right"],
    ["block", undefined, "start", "normal", "normal", "left"],
    ["block", undefined, "justify", "normal", "normal", "left"],
    ["block", undefined, "left", "center", "center", "left"], // block は flex 軸を見ない
    ["flex", "row", "start", "center", "normal", "center"],
    ["flex", "row", "start", "flex-end", "normal", "right"],
    ["flex", "row", "start", "space-between", "center", "left"],
    ["flex", "column", "start", "center", "center", "center"],
    ["flex", "column", "start", "center", "flex-end", "right"],
    ["flex", "column", "start", "center", "normal", "left"],
    ["grid", undefined, "start", "center", "normal", "center"],
    ["flex", "row", "center", "flex-start", "normal", "center"], // text-align が優先 / text-align wins
  ])("%s %s text-align:%s jc:%s ai:%s -> %s", (display, dir, ta, jc, ai, expected) => {
    expect(deriveAlignment(display, dir, ta, jc, ai)).toBe(expected);
  });

  it("returns undefined for unknown keywords and non strings", () => {
    expect(deriveAlignment("block", undefined, "<b>", "x", "y")).toBeUndefined();
    expect(deriveAlignment(undefined, undefined, 5, null, undefined)).toBeUndefined();
  });
});

describe("parseSectionGeometryPayload extras", () => {
  const base = {
    vw: 1280,
    vh: 800,
    docH: 2000,
    rows: [[7, 0, 100, 1280, 600]],
    styles: [
      [7, "grid", "1fr 1fr", "24px", "row", "48px", "32px", "64px", "32px", "0px", "0px", "static"],
    ],
    hidden: [],
  };
  const extrasRow = [
    7,
    [[1, "48px", "56px", "700", '"Noto Sans JP", sans-serif']],
    ["16px", "24px", "400", "Arial"],
    [["img", 100, 150, 600, 400]],
    "center",
    "normal",
    "normal",
  ];

  it("applies extras to the measured element", () => {
    const geometry = parseSectionGeometryPayload({ ...base, extras: [extrasRow] });
    const el = geometry?.elements.get(7);
    expect(el?.typeScale?.headings[0]).toEqual({
      level: 1,
      fontSize: 48,
      lineHeight: 56,
      fontWeight: 700,
      fontFamily: "Noto Sans JP",
    });
    expect(el?.typeScale?.body).toEqual({
      fontSize: 16,
      lineHeight: 24,
      fontWeight: 400,
      fontFamily: "Arial",
    });
    expect(el?.media).toEqual([{ kind: "img", bbox: { x: 100, y: 150, width: 600, height: 400 } }]);
    expect(el?.alignment).toBe("center");
  });

  it("still parses a payload without extras (older shape)", () => {
    const geometry = parseSectionGeometryPayload(base);
    expect(geometry?.elements.get(7)?.grid?.columns).toBe(2);
    expect(geometry?.elements.get(7)?.typeScale).toBeUndefined();
  });

  it.each([
    ["not an array", { a: 1 }],
    ["short row", [[7, [], null]]],
    ["string pid", [["7", [], null, [], "left", "", ""]]],
    ["unmeasured pid", [[99, [], ["16px", "", "", ""], [], "center", "", ""]]],
    ["garbage cells", [[7, "x", 5, {}, [], null, undefined]]],
  ])("ignores malformed extras: %s", (_name, extras) => {
    const geometry = parseSectionGeometryPayload({ ...base, extras });
    expect(geometry).not.toBeNull();
    const el = geometry?.elements.get(7);
    expect(el?.typeScale).toBeUndefined();
    expect(el?.media).toBeUndefined();
    expect(el?.alignment).toBeUndefined();
  });

  it("reads no more extras rows than the element cap (the page's array length is untrusted)", () => {
    const filler = Array.from({ length: SECTION_GEOMETRY_MAX_ELEMENTS }, () => "x");
    const beyond = [7, [], ["30px", "", "", ""], [], "right", "", ""];
    const geometry = parseSectionGeometryPayload({ ...base, extras: [...filler, beyond] });
    expect(geometry?.elements.get(7)?.alignment).toBeUndefined();
    const within = parseSectionGeometryPayload({
      ...base,
      extras: [...filler.slice(1), extrasRow],
    });
    expect(within?.elements.get(7)?.alignment).toBe("center");
  });

  it("uses only the first extras row per pid", () => {
    const second = [7, [], ["30px", "", "", ""], [], "right", "", ""];
    const geometry = parseSectionGeometryPayload({ ...base, extras: [extrasRow, second] });
    expect(geometry?.elements.get(7)?.alignment).toBe("center");
    expect(geometry?.elements.get(7)?.typeScale?.body?.fontSize).toBe(16);
  });

  it("uses the flex direction of the same element for alignment", () => {
    const flexBase = {
      ...base,
      styles: [
        [7, "flex", "none", "8px", "column", "0px", "0px", "0px", "0px", "0px", "0px", "static"],
      ],
    };
    const row = [7, [], null, [], "start", "normal", "center"];
    const geometry = parseSectionGeometryPayload({ ...flexBase, extras: [row] });
    expect(geometry?.elements.get(7)?.alignment).toBe("center");
  });
});

describe("layout_info keys with extras", () => {
  const layoutGeometry: SectionLayoutGeometry = {
    bbox: { x: 0, y: 100, width: 1280, height: 600 },
    viewport: { width: 1280, height: 800 },
    grid: { display: "grid", columns: 3, gap: 24 },
    spacing: { paddingTop: 48 },
    typeScale: { headings: [{ level: 1, fontSize: 48 }], body: { fontSize: 16 } },
    media: [{ kind: "img", bbox: { x: 0, y: 120, width: 300, height: 200 } }],
    alignment: "center",
  };
  const position = { startY: 100, endY: 700, height: 600 };

  it("writes typeScale / media / alignment as additive keys, next to measuredGrid", () => {
    const keys = buildSectionLayoutInfoKeys(position, layoutGeometry);
    expect(keys.measured).toBe(true);
    expect(keys.measuredGrid).toEqual({ display: "grid", columns: 3, gap: 24 });
    expect(keys.typeScale).toEqual(layoutGeometry.typeScale);
    expect(keys.media).toEqual(layoutGeometry.media);
    expect(keys.alignment).toBe("center");
    // 既存の grid key には書かない（TDA M-1）/ never the legacy `grid` key
    expect(keys).not.toHaveProperty("grid");
  });

  it("copies by value so later edits do not leak into the measurement", () => {
    const keys = buildSectionLayoutInfoKeys(position, layoutGeometry);
    keys.typeScale!.headings[0]!.fontSize = 1;
    keys.media![0]!.bbox.width = 1;
    expect(layoutGeometry.typeScale!.headings[0]!.fontSize).toBe(48);
    expect(layoutGeometry.media![0]!.bbox.width).toBe(300);
  });

  it("carries the extras from the measurement of a pid", () => {
    const geometry = parseSectionGeometryPayload({
      vw: 1280,
      vh: 800,
      docH: 2000,
      rows: [[7, 0, 100, 1280, 600]],
      styles: [],
      extras: [[7, [[2, "30px", "", "", ""]], null, [], "right", "", ""]],
      hidden: [],
    });
    const out = sectionLayoutGeometryFor(geometry, 7);
    expect(out?.typeScale?.headings[0]?.fontSize).toBe(30);
    expect(out?.alignment).toBe("right");
  });

  it("drops extras from fragments and unions (they describe one root only)", () => {
    const fragment = fragmentLayoutGeometry(layoutGeometry);
    expect(fragment).not.toHaveProperty("typeScale");
    expect(fragment).not.toHaveProperty("media");
    expect(fragment).not.toHaveProperty("alignment");
    const union = unionLayoutGeometry([layoutGeometry, layoutGeometry]);
    expect(union).not.toHaveProperty("typeScale");
    expect(union).not.toHaveProperty("media");
    expect(union).not.toHaveProperty("alignment");
  });

  it("writes only measured:false when there is no measurement", () => {
    expect(buildSectionLayoutInfoKeys(position, undefined)).toEqual({ measured: false });
  });
});
