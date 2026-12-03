// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * セクション実測の色（ADR-0056 Amendment 15）: 根の `background-color` を `layout_info.background`
 * に、見出し・本文の computed `color` を `typeScale.*.color` に書く。ページ由来の文字列なので
 * `rgb()` / `rgba()` の許可リスト・64 文字・共通の清掃で検証し、透明（alpha 0）は書かない。
 * 帯・分割断片・統合したセクションは根の色を持たない。色の無い古い行もそのまま読める。
 *
 * Section colours (ADR-0056 Amendment 15): the root's `background-color` goes to
 * `layout_info.background`, the computed heading / body `color` to `typeScale.*.color`. They are
 * page-provided strings, so they pass the `rgb()` / `rgba()` allowlist, the 64-char cap and the
 * shared cleaner; transparent (alpha 0) is never written. Bands, split fragments and merged sections
 * carry no root colour. Older rows without colours still parse.
 */
import { describe, expect, it } from "vitest";
import { readTypeScale } from "../../../src/services/section/section-geometry-extras";
import {
  SECTION_COLOR_MAX_CHARS,
  cleanCssColor,
  cleanVisibleColor,
} from "../../../src/services/section/section-geometry-values";
import {
  bandLayoutGeometry,
  buildSectionLayoutInfoKeys,
  cleanBackgroundColor,
  fragmentLayoutGeometry,
  parseSectionGeometryPayload,
  sectionLayoutGeometryFor,
  unionLayoutGeometry,
  type SectionLayoutGeometry,
} from "../../../src/services/section/section-geometry";

const PAD = ["0px", "0px", "0px", "0px", "0px", "0px"];
const POSITION = { startY: 0, endY: 400, height: 400 };

/** 1 要素の実測（style 行に背景色、extras 行に色付きの文字）/ One measured element */
function measured(background: unknown, headingColor: unknown, bodyColor: unknown) {
  return parseSectionGeometryPayload({
    vw: 1440,
    vh: 900,
    docH: 2000,
    rows: [[7, 0, 0, 1440, 400]],
    styles: [[7, "block", "none", "normal", "row", ...PAD, "static", background]],
    extras: [
      [
        7,
        [[2, "32px", "40px", "700", "Arial", headingColor]],
        ["16px", "24px", "400", "Arial", bodyColor],
        [],
        "left",
        "normal",
        "normal",
      ],
    ],
  });
}

describe("cleanVisibleColor", () => {
  it.each([
    ["rgb(255, 255, 255)", "rgb(255, 255, 255)"],
    ["RGBA(12, 34, 56, 0.5)", "rgba(12, 34, 56, 0.5)"],
    ["rgba(0, 0, 0, 1)", "rgba(0, 0, 0, 1)"],
    ["rgba(0, 0, 0, .25)", "rgba(0, 0, 0, .25)"],
  ])("keeps %s", (raw, expected) => {
    expect(cleanVisibleColor(raw)).toBe(expected);
  });

  it.each([
    ["transparent rgba", "rgba(0, 0, 0, 0)"],
    ["transparent rgba 0.0", "rgba(255, 255, 255, 0.0)"],
    ["url(", "url(//evil.example/x.png)"],
    ["var(", "var(--brand)"],
    ["hex", "#ffffff"],
    ["keyword", "transparent"],
    ["injection", 'rgb(1, 2, 3)"><img>'],
    ["declaration", "rgb(1, 2, 3); background: url(x)"],
    ["slash syntax", "rgb(1 2 3 / 50%)"],
    ["too long", `rgba(${"1, ".repeat(25)}1)`],
    ["two components", "rgb(1, 2)"],
    ["rgb with alpha", "rgb(1, 2, 3, 4)"],
    ["rgba without alpha", "rgba(1, 2, 3)"],
    ["broken number", "rgb(1..2, 3, 4)"],
    ["empty", ""],
    ["non string", 0x123456],
    ["null", null],
  ])("drops %s", (_name, raw) => {
    expect(cleanVisibleColor(raw)).toBeUndefined();
  });

  it("rejects anything longer than the cap, and never returns control characters", () => {
    const long = `rgb(${"0".repeat(SECTION_COLOR_MAX_CHARS)}, 0, 0)`;
    expect(cleanCssColor(long)).toBeUndefined();
    expect(cleanVisibleColor(long)).toBeUndefined();
    const cleaned = cleanVisibleColor("rgb(1,\u0000 2,\u001F 3)");
    expect(cleaned).toBe("rgb(1, 2, 3)");
    // eslint-disable-next-line no-control-regex -- asserting control characters are absent
    expect(cleaned).not.toMatch(/[\u0000-\u001F\u007F]/);
  });

  it("is stricter than the detector's background check (which keeps transparent)", () => {
    expect(cleanBackgroundColor("rgba(0, 0, 0, 0)")).toBe("rgba(0, 0, 0, 0)");
    expect(cleanVisibleColor("rgba(0, 0, 0, 0)")).toBeUndefined();
  });
});

describe("typeScale colours", () => {
  it("records the heading and body colour when present", () => {
    const scale = readTypeScale(
      [[1, "48px", "56px", "700", "Arial", "rgb(17, 17, 17)"]],
      ["16px", "24px", "400", "Arial", "rgba(51, 51, 51, 0.9)"]
    );
    expect(scale?.headings[0]?.color).toBe("rgb(17, 17, 17)");
    expect(scale?.body?.color).toBe("rgba(51, 51, 51, 0.9)");
  });

  it("drops an invalid or transparent colour but keeps the rest of the style", () => {
    const scale = readTypeScale(
      [[1, "48px", "56px", "700", "Arial", "url(//x)"]],
      ["16px", "24px", "400", "Arial", "rgba(0, 0, 0, 0)"]
    );
    expect(scale?.headings[0]).toEqual({
      level: 1,
      fontSize: 48,
      lineHeight: 56,
      fontWeight: 700,
      fontFamily: "Arial",
    });
    expect(scale?.body).toEqual({
      fontSize: 16,
      lineHeight: 24,
      fontWeight: 400,
      fontFamily: "Arial",
    });
  });

  it("still reads older rows without a colour cell", () => {
    const scale = readTypeScale(
      [[2, "32px", "40px", "700", "Arial"]],
      ["16px", "24px", "400", "Arial"]
    );
    expect(scale?.headings[0]).toEqual({
      level: 2,
      fontSize: 32,
      lineHeight: 40,
      fontWeight: 700,
      fontFamily: "Arial",
    });
    expect(scale?.body?.fontSize).toBe(16);
    expect(scale?.body?.color).toBeUndefined();
  });

  it("ignores rows of any other length", () => {
    expect(
      readTypeScale([[2, "32px", "40px", "700", "Arial", "rgb(1, 2, 3)", "extra"]], [])
    ).toBeUndefined();
    expect(
      readTypeScale([], ["16px", "24px", "400", "Arial", "rgb(1, 2, 3)", "x"])
    ).toBeUndefined();
  });
});

describe("layout_info colour keys", () => {
  it("writes the root background and the heading / body colours", () => {
    const geometry = measured("rgb(250, 250, 250)", "rgb(17, 17, 17)", "rgb(68, 68, 68)");
    const layout = sectionLayoutGeometryFor(geometry, 7);
    expect(layout?.background).toBe("rgb(250, 250, 250)");
    const keys = buildSectionLayoutInfoKeys(POSITION, layout);
    expect(keys.background).toBe("rgb(250, 250, 250)");
    expect(keys.typeScale?.headings[0]?.color).toBe("rgb(17, 17, 17)");
    expect(keys.typeScale?.body?.color).toBe("rgb(68, 68, 68)");
  });

  it("keeps a transparent root colour for the detector but never writes it", () => {
    const geometry = measured("rgba(0, 0, 0, 0)", undefined, undefined);
    expect(geometry?.elements.get(7)?.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    const layout = sectionLayoutGeometryFor(geometry, 7);
    expect(layout?.background).toBeUndefined();
    const keys = buildSectionLayoutInfoKeys(POSITION, layout);
    expect("background" in keys).toBe(false);
    expect(keys.typeScale?.headings[0]?.color).toBeUndefined();
  });

  it("re-validates the background right before writing", () => {
    const forged = {
      bbox: { x: 0, y: 0, width: 1440, height: 400 },
      viewport: { width: 1440, height: 900 },
      background: "url(//evil.example/x)",
    } as SectionLayoutGeometry;
    expect("background" in buildSectionLayoutInfoKeys(POSITION, forged)).toBe(false);
  });

  it("writes no colour for unmeasured sections", () => {
    expect(buildSectionLayoutInfoKeys(POSITION, undefined)).toEqual({ measured: false });
  });

  it("bands, split fragments and merged sections carry no root colour", () => {
    const layout = sectionLayoutGeometryFor(
      measured("rgb(250, 250, 250)", "rgb(17, 17, 17)", "rgb(68, 68, 68)"),
      7
    );
    const band = bandLayoutGeometry(layout, { index: 1, of: 2 }, { startY: 0, height: 200 });
    const fragment = fragmentLayoutGeometry(layout);
    const union = unionLayoutGeometry([layout, layout]);
    for (const g of [band, fragment, union]) {
      expect(g).toBeDefined();
      const keys = buildSectionLayoutInfoKeys(POSITION, g);
      expect(keys.measured).toBe(true);
      expect(keys.background).toBeUndefined();
      expect(keys.typeScale).toBeUndefined();
      expect(JSON.stringify(keys)).not.toContain("rgb");
    }
  });
});
