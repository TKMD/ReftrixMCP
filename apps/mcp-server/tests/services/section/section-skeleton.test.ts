// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 実測のレイアウトからの骨格スタイル（ADR-0056 Amendment 3）。
 * layout_info は DB の JSON なので、検証を通った数値とキーワードだけが CSS に出る。
 *
 * Skeleton styles from measured layout (ADR-0056 Amendment 3). `layout_info` is DB JSON, so only
 * validated numbers and keywords reach the CSS.
 */
import { describe, expect, it } from "vitest";
import {
  SKELETON_MAX_COLUMNS,
  buildSectionSkeleton,
  toCssText,
  toReactStyleAttr,
  toStyleAttr,
} from "../../../src/services/section/section-skeleton";

const measured = {
  measured: true,
  bbox: { x: 0, y: 100, width: 1280, height: 600 },
  measuredGrid: { display: "grid", columns: 3, gap: 24 },
  spacing: {
    paddingTop: 48,
    paddingRight: 32,
    paddingBottom: 64,
    paddingLeft: 32,
    marginTop: 20,
    marginBottom: 0,
  },
  typeScale: {
    headings: [
      { level: 2, fontSize: 32, lineHeight: 40, fontWeight: 700 },
      { level: 3, fontSize: 20 },
    ],
    body: { fontSize: 16, lineHeight: 24, fontWeight: 400 },
  },
  alignment: "center",
};

describe("buildSectionSkeleton", () => {
  it("derives columns, gap, padding, alignment and heading sizes", () => {
    const sk = buildSectionSkeleton(measured);
    expect(sk).not.toBeNull();
    expect(toCssText(sk!.section)).toBe(
      [
        "display: grid",
        "grid-template-columns: repeat(3, minmax(0, 1fr))",
        "column-gap: 24px",
        "padding-top: 48px",
        "padding-right: 32px",
        "padding-bottom: 64px",
        "padding-left: 32px",
        "margin-top: 20px",
        "text-align: center",
      ].join("; ")
    );
    expect(sk!.headingLevel).toBe(2);
    expect(toCssText(sk!.headings[2]!)).toBe(
      "font-size: 32px; line-height: 40px; font-weight: 700"
    );
    expect(toCssText(sk!.headings[3]!)).toBe("font-size: 20px");
    expect(toCssText(sk!.body)).toBe("font-size: 16px; line-height: 24px; font-weight: 400");
  });

  it("handles flex with direction and gap", () => {
    const sk = buildSectionSkeleton({
      measured: true,
      measuredGrid: { display: "flex", direction: "column", gap: 16 },
    });
    expect(toCssText(sk!.section)).toBe("display: flex; flex-direction: column; column-gap: 16px");
    expect(sk!.headingLevel).toBe(2);
  });

  it("writes no display for a block root", () => {
    const sk = buildSectionSkeleton({
      measured: true,
      measuredGrid: { display: "block" },
      spacing: { paddingTop: 10 },
    });
    expect(toCssText(sk!.section)).toBe("padding-top: 10px");
  });

  it.each([
    ["unmeasured", { ...measured, measured: false }],
    ["measured missing", { measuredGrid: measured.measuredGrid }],
    ["not measured:true", { ...measured, measured: "true" }],
    ["null", null],
    ["array", []],
    ["string", "x"],
    ["nothing usable", { measured: true, measuredGrid: { display: "block" } }],
  ])("returns null for %s (the previous skeleton is kept)", (_name, info) => {
    expect(buildSectionSkeleton(info)).toBeNull();
  });

  it.each([
    ["column count 0", { display: "grid", columns: 0, gap: 8 }, "display: grid; column-gap: 8px"],
    [
      "column count over the ceiling",
      { display: "grid", columns: SKELETON_MAX_COLUMNS + 1 },
      "display: grid",
    ],
    ["NaN columns", { display: "grid", columns: Number.NaN }, "display: grid"],
    ["string columns", { display: "grid", columns: "3; x" }, "display: grid"],
    [
      "negative gap",
      { display: "grid", columns: 2, gap: -4 },
      "display: grid; grid-template-columns: repeat(2, minmax(0, 1fr))",
    ],
    ["css in gap", { display: "grid", gap: "1px; background:url(x)" }, "display: grid"],
    [
      "css in direction",
      { display: "flex", direction: "row; x:y", gap: 1 },
      "display: flex; column-gap: 1px",
    ],
    ["junk display", { display: "grid; x: y" }, ""],
  ])("validates the grid: %s", (_name, grid, expected) => {
    const sk = buildSectionSkeleton({
      measured: true,
      measuredGrid: grid,
      spacing: { paddingTop: 1 },
    });
    const css = toCssText(sk!.section.filter(([p]) => !p.startsWith("padding")));
    expect(css).toBe(expected);
  });

  it("never writes a value that did not pass validation", () => {
    const sk = buildSectionSkeleton({
      measured: true,
      measuredGrid: { display: "grid", columns: 2, gap: 8 },
      spacing: {
        paddingTop: "1px; x: y",
        paddingRight: Number.POSITIVE_INFINITY,
        paddingBottom: -5,
        paddingLeft: 4,
        marginTop: -3,
      },
      typeScale: {
        headings: [
          { level: 1, fontSize: "100px; x: y" },
          { level: 9, fontSize: 20 },
          { level: 1.5, fontSize: 20 },
          { level: 2, fontSize: 5000 },
          { level: 4, fontSize: 18, lineHeight: "normal", fontWeight: 99999 },
        ],
        body: { fontSize: Number.NaN },
      },
      alignment: "center; x: y",
    });
    expect(toCssText(sk!.section)).toBe(
      "display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 8px; padding-left: 4px; margin-top: -3px"
    );
    expect(Object.keys(sk!.headings)).toEqual(["4"]);
    expect(toCssText(sk!.headings[4]!)).toBe("font-size: 18px");
    expect(sk!.body).toEqual([]);
    expect(sk!.headingLevel).toBe(4);
    const all = [
      toCssText(sk!.section),
      ...Object.values(sk!.headings).map((d) => toCssText(d ?? [])),
    ].join(" ");
    expect(all).not.toMatch(/[{}<>"'\\]|x: y|url\(/);
  });

  it("uses the lowest heading level for the skeleton heading", () => {
    const sk = buildSectionSkeleton({
      measured: true,
      typeScale: {
        headings: [
          { level: 3, fontSize: 20 },
          { level: 1, fontSize: 40 },
        ],
      },
    });
    expect(sk!.headingLevel).toBe(1);
  });

  it("ignores a repeated level and caps the rows read", () => {
    const sk = buildSectionSkeleton({
      measured: true,
      typeScale: {
        headings: [
          { level: 2, fontSize: 30 },
          { level: 2, fontSize: 99 },
        ],
      },
    });
    expect(toCssText(sk!.headings[2]!)).toBe("font-size: 30px");
  });
});

describe("style attribute helpers", () => {
  const decls = [
    ["padding-top", "48px"],
    ["column-gap", "24px"],
  ] as const;

  it("builds an HTML style attribute (empty when nothing)", () => {
    expect(toStyleAttr(decls)).toBe(' style="padding-top: 48px; column-gap: 24px"');
    expect(toStyleAttr([])).toBe("");
  });

  it("builds a React style object attribute with camelCase keys", () => {
    expect(toReactStyleAttr(decls)).toBe(" style={{ paddingTop: '48px', columnGap: '24px' }}");
    expect(toReactStyleAttr([])).toBe("");
  });
});
