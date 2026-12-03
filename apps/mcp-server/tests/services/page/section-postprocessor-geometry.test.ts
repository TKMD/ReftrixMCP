// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 後処理（Rule 1-4）が実測と推定を混ぜないこと（ADR-0056、TDA M-2）。
 * The post-processor never mixes measured and estimated geometry (ADR-0056, TDA M-2):
 * - Rule 3 の統合（実測は帯が重なるときだけ、Rule 1 は実測の群に適用しない）は全員が実測のときだけ実測を残す（bbox は和、grid / spacing は捨てる）
 * - Rule 2 の吸収は実測の範囲を推定の位置で広げない
 * - Rule 4 の分割: 等分は実測の範囲の部分なので bbox を残し（grid / spacing は捨てる）、
 *   HTML 比の分割は位置が推定なので実測を外す
 */
import { describe, expect, it } from "vitest";
import {
  postProcessSections,
  type PostProcessableSection,
} from "../../../src/services/page/section-postprocessor.service";
import { buildSectionLayoutInfoKeys } from "../../../src/services/section/section-geometry";

const VIEWPORT = { width: 1440, height: 900 };
const LONG_TEXT = "This section has enough text content to not be empty at all.";

function measured(
  id: string,
  type: string,
  startY: number,
  height: number,
  extra: Partial<PostProcessableSection> = {}
): PostProcessableSection {
  return {
    id,
    type,
    positionIndex: 0,
    confidence: 0.8,
    htmlSnippet: `<section><p>${LONG_TEXT}</p></section>`,
    position: { startY, endY: startY + height, height },
    layoutGeometry: {
      bbox: { x: 10, y: startY, width: 1400, height },
      viewport: VIEWPORT,
      grid: { display: "grid", columns: 3, gap: 24 },
      spacing: { paddingTop: 40 },
    },
    ...extra,
  };
}

function estimated(
  id: string,
  type: string,
  startY: number,
  height: number,
  extra: Partial<PostProcessableSection> = {}
): PostProcessableSection {
  return {
    id,
    type,
    positionIndex: 0,
    confidence: 0.8,
    htmlSnippet: `<section><p>${LONG_TEXT}</p></section>`,
    position: { startY, endY: startY + height, height },
    ...extra,
  };
}

function keysOf(
  section: PostProcessableSection | undefined
): ReturnType<typeof buildSectionLayoutInfoKeys> {
  return buildSectionLayoutInfoKeys(section?.position, section?.layoutGeometry);
}

// Rule 1 は実測のある群には適用しない（ADR-0056 Amendment 5）。実測の統合は、帯が重なる同名の
// Rule 3 だけが起こす / Rule 1 skips measured groups (ADR-0056 Amendment 5); a measured merge now only
// comes from Rule 3 on overlapping same-heading bands
describe("Rule 3 merge with measured geometry", () => {
  it("keeps a measured union bbox (no grid / spacing) when every member is measured", () => {
    const { sections } = postProcessSections([
      measured("a", "feature", 0, 600, { heading: "Same" }),
      measured("b", "feature", 200, 600, {
        heading: "Same",
        layoutGeometry: {
          bbox: { x: 0, y: 200, width: 1440, height: 600 },
          viewport: VIEWPORT,
        },
      }),
    ]);
    expect(sections).toHaveLength(1);
    const keys = keysOf(sections[0]);
    expect(keys.measured).toBe(true);
    expect(keys.bbox).toEqual({ x: 0, y: 0, width: 1440, height: 800 });
    expect(keys.measuredGrid).toBeUndefined();
    expect(keys.spacing).toBeUndefined();
  });

  it("marks the merged section unmeasured when any member is estimated", () => {
    const { sections } = postProcessSections([
      measured("a", "feature", 0, 600, { heading: "Same" }),
      estimated("b", "feature", 200, 600, { heading: "Same" }),
    ]);
    expect(sections).toHaveLength(1);
    expect(keysOf(sections[0])).toEqual({ measured: false });
  });
});

describe("Rule 2 absorption with measured geometry", () => {
  const empty = (id: string, startY: number, height: number, isMeasured: boolean) =>
    (isMeasured ? measured : estimated)(id, "unknown", startY, height, {
      htmlSnippet: "<div></div>",
    });

  it("never extends a measured range with an estimated position", () => {
    const { sections } = postProcessSections([
      measured("hero", "hero", 0, 800),
      empty("e", 800, 2000, false),
    ]);
    expect(sections.map((s) => s.id)).toEqual(["hero"]);
    expect(sections[0]?.position).toEqual({ startY: 0, endY: 800, height: 800 });
    expect(keysOf(sections[0]).bbox).toEqual({ x: 10, y: 0, width: 1400, height: 800 });
  });

  it("extends a measured range with a measured neighbour", () => {
    const { sections } = postProcessSections([
      measured("hero", "hero", 0, 800),
      empty("e", 800, 100, true),
    ]);
    expect(sections[0]?.position).toEqual({ startY: 0, endY: 900, height: 900 });
    const keys = keysOf(sections[0]);
    expect(keys.measured).toBe(true);
    expect(keys.bbox).toEqual({ x: 10, y: 0, width: 1400, height: 900 });
  });

  it("still extends an estimated range as before", () => {
    const { sections } = postProcessSections([
      estimated("hero", "hero", 0, 800),
      empty("e", 800, 100, false),
    ]);
    expect(sections[0]?.position).toEqual({ startY: 0, endY: 900, height: 900 });
    expect(keysOf(sections[0]).measured).toBe(false);
  });
});

describe("Rule 4 split with measured geometry", () => {
  it("equal-split fragments keep a measured bbox inside the measured range, without grid / spacing", () => {
    // 分割点となる見出しが無い → 等分 / no split points → equal division
    const { sections } = postProcessSections([
      measured("big", "feature", 0, 24_000, { htmlSnippet: `<div><p>${LONG_TEXT}</p></div>` }),
    ]);
    expect(sections.length).toBeGreaterThanOrEqual(2);
    let expectedY = 0;
    for (const fragment of sections) {
      const keys = keysOf(fragment);
      expect(keys.measured).toBe(true);
      expect(keys.bbox?.y).toBe(expectedY);
      expect(keys.bbox?.x).toBe(10);
      expect(keys.measuredGrid).toBeUndefined();
      expect(keys.spacing).toBeUndefined();
      expectedY += fragment.position!.height;
    }
    expect(expectedY).toBe(24_000);
  });

  it("HTML-ratio fragments are marked unmeasured (their positions are estimates)", () => {
    const html =
      "<div>" +
      ["One", "Two", "Three"]
        .map((h) => `<section><h2>${h}</h2><p>${LONG_TEXT}</p></section>`)
        .join("") +
      "</div>";
    const { sections } = postProcessSections([
      measured("big", "feature", 0, 24_000, { htmlSnippet: html }),
    ]);
    expect(sections.length).toBeGreaterThanOrEqual(2);
    for (const fragment of sections) {
      expect(keysOf(fragment)).toEqual({ measured: false });
    }
  });
});

describe("Rule 4 fragment types (ADR-0056 Amendment 2)", () => {
  // 分割は埋め込みの縦横比のため。最初の断片だけが元の型を持ち、残りは unknown
  // The split exists for embedding aspect ratios: only the first fragment keeps the type
  it("equal-split fragments after the first are typed unknown", () => {
    const { sections } = postProcessSections([
      measured("big", "about", 0, 24_000, { htmlSnippet: `<div><p>${LONG_TEXT}</p></div>` }),
    ]);
    expect(sections.length).toBeGreaterThanOrEqual(2);
    expect(sections[0]!.type).toBe("about");
    for (const fragment of sections.slice(1)) {
      expect(fragment.type).toBe("unknown");
    }
  });

  it("HTML-ratio fragments after the first are typed unknown", () => {
    const html =
      "<div>" +
      ["One", "Two", "Three"]
        .map((h) => `<section><h2>${h}</h2><p>${LONG_TEXT}</p></section>`)
        .join("") +
      "</div>";
    const { sections } = postProcessSections([
      measured("big", "feature", 0, 24_000, { htmlSnippet: html }),
    ]);
    expect(sections.length).toBeGreaterThanOrEqual(2);
    expect(sections[0]!.type).toBe("feature");
    expect(sections.slice(1).map((s) => s.type)).toEqual(
      new Array(sections.length - 1).fill("unknown")
    );
  });
});
