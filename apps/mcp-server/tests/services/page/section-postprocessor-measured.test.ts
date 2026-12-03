// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 実測のあるページの後処理（ADR-0056 Amendment 5、tracked-issues §51 (b)）。
 * Post-processing on measured pages (ADR-0056 Amendment 5, tracked-issues §51 (b)):
 * - Rule 1（同型 3+ 連続の統合）は実測のあるセクションを 1 つでも含む群には適用しない。
 *   実測の無い群は従来どおり統合する。
 * - Rule 3（同型・同見出し 2+）は、実測のあるセクションは帯が重なるときだけ統合する。
 *   実測の無い群は従来どおり。
 * - Rule 2・Rule 4 は変えない（Rule 4 の断片は Rule 1・3 の対象外のまま）。
 *
 * - Rule 1 (3+ consecutive same type) never applies to a group that holds a measured section;
 *   groups with no measured section merge as before.
 * - Rule 3 (same type + same heading) merges measured sections only when their bands overlap;
 *   unmeasured groups behave as before.
 * - Rules 2 and 4 are unchanged (Rule 4 fragments stay excluded from Rules 1 and 3).
 */
import { describe, expect, it } from "vitest";
import { BAND_OVERLAP_RATIO } from "@reftrixmcp/webdesign-core";
import {
  MEASURED_BAND_OVERLAP_RATIO,
  postProcessSections,
  type PostProcessableSection,
} from "../../../src/services/page/section-postprocessor.service";

const VIEWPORT = { width: 1440, height: 900 };
const LONG_TEXT = "This section has enough text content to not be empty at all.";

/** 見出しがあるセクションの snippet は自分の h2 を持つ / A headed section's snippet carries its own h2 */
function snippetFor(heading: string | undefined): string {
  return heading
    ? `<section><h2>${heading}</h2><p>${LONG_TEXT}</p></section>`
    : `<section><p>${LONG_TEXT}</p></section>`;
}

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
    htmlSnippet: snippetFor(extra.heading),
    position: { startY, endY: startY + height, height },
    layoutGeometry: {
      bbox: { x: 0, y: startY, width: 1440, height },
      viewport: VIEWPORT,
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
    htmlSnippet: snippetFor(extra.heading),
    position: { startY, endY: startY + height, height },
    ...extra,
  };
}

describe("Rule 1 on measured pages", () => {
  it("does not merge 3 consecutive measured feature sections", () => {
    const result = postProcessSections([
      measured("a", "feature", 0, 600, { heading: "Plan" }),
      measured("b", "feature", 600, 600, { heading: "Work" }),
      measured("c", "feature", 1200, 600, { heading: "Keep" }),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(result.stats.mergedGroups).toBe(0);
  });

  it("recognises a measured section by position.measured too", () => {
    const flagged = (id: string, startY: number): PostProcessableSection =>
      estimated(id, "feature", startY, 600, {
        heading: `Heading ${id}`,
        position: { startY, endY: startY + 600, height: 600, measured: true },
      });
    const result = postProcessSections([flagged("a", 0), flagged("b", 600), flagged("c", 1200)]);
    expect(result.sections.map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(result.stats.mergedGroups).toBe(0);
  });

  it("still merges 3 consecutive unmeasured feature sections", () => {
    const result = postProcessSections([
      estimated("a", "feature", 0, 600),
      estimated("b", "feature", 600, 600),
      estimated("c", "feature", 1200, 600),
    ]);
    expect(result.sections).toHaveLength(1);
    expect(result.stats.mergedGroups).toBe(1);
  });

  it("does not merge a mixed group (one measured section is enough)", () => {
    const result = postProcessSections([
      estimated("a", "feature", 0, 600, { heading: "Plan" }),
      measured("b", "feature", 600, 600, { heading: "Work" }),
      estimated("c", "feature", 1200, 600, { heading: "Keep" }),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(result.stats.mergedGroups).toBe(0);
  });

  it("keeps merging an unmeasured group that sits next to a measured section of another type", () => {
    const result = postProcessSections([
      measured("hero", "hero", 0, 800),
      estimated("a", "feature", 800, 600),
      estimated("b", "feature", 1400, 600),
      estimated("c", "feature", 2000, 600),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["hero", "a"]);
    expect(result.stats.mergedGroups).toBe(1);
  });

  it("keeps Rule 4 fragments excluded from Rule 1 (unmeasured and measured alike)", () => {
    const { sections, stats } = postProcessSections([
      measured("big", "feature", 0, 24_000, { htmlSnippet: `<div><p>${LONG_TEXT}</p></div>` }),
    ]);
    expect(sections.length).toBeGreaterThanOrEqual(2);
    expect(stats.splitCount).toBe(1);
    expect(stats.mergedGroups).toBe(0);
    expect(sections.map((s) => s.id)).toEqual(sections.map((_, i) => `big-split-${i}`));
  });
});

// 実測のある群でも、見出しの無い（または空の）同型の後続は、直前のセクションの続きとして付ける
// (ADR-0056 Amendment 5)。見出し・背景・DOM の判断は持ち込まない最小の条件
// In a measured group a same-type successor with no heading (or empty content) is attached to the
// preceding section as its continuation (ADR-0056 Amendment 5); no background or DOM logic
describe("Rule 1 on measured pages: heading-less successors", () => {
  const headless = (id: string, startY: number, height: number): PostProcessableSection =>
    measured(id, "stories", startY, height);

  it("attaches heading-less same-type successors to the preceding section", () => {
    const result = postProcessSections([
      measured("a", "stories", 0, 1200, { heading: "Cross talk" }),
      headless("b", 1200, 1100),
      headless("c", 2300, 1200),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["a"]);
    expect(result.sections[0]?.position).toEqual({ startY: 0, endY: 3500, height: 3500 });
    expect(result.sections[0]?.heading).toBe("Cross talk");
    expect(result.stats.mergedGroups).toBe(1);
  });

  it("attaches a successor whose heading comes only from card titles (h4), not its own h1-h3", () => {
    const cards = (id: string, startY: number, title: string): PostProcessableSection =>
      measured(id, "stories", startY, 1100, {
        heading: title,
        htmlSnippet: `<section><div><h4>${title}</h4><p>${LONG_TEXT}</p></div></section>`,
      });
    const result = postProcessSections([
      measured("a", "stories", 0, 1200, { heading: "Cross talk" }),
      cards("b", 1200, "Team lunch"),
      cards("c", 2300, "Mentors"),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["a"]);
    expect(result.sections[0]?.position).toEqual({ startY: 0, endY: 3400, height: 3400 });
  });

  it("keeps a successor that has its own h1-h3 as a separate section", () => {
    const result = postProcessSections([
      measured("a", "stories", 0, 1200, { heading: "Cross talk" }),
      measured("b", "stories", 1200, 1100, {
        heading: "Blog",
        htmlSnippet: `<section><h3>Blog</h3><p>${LONG_TEXT}</p></section>`,
      }),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("attaches an empty spacer section (no heading, no text) too", () => {
    const spacer = measured("spacer", "stories", 1200, 300, {
      htmlSnippet: "<section></section>",
    });
    const result = postProcessSections([
      measured("a", "stories", 0, 1200, { heading: "Cross talk" }),
      spacer,
      headless("c", 1500, 1100),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["a"]);
    expect(result.sections[0]?.position).toEqual({ startY: 0, endY: 2600, height: 2600 });
  });

  it("keeps a successor that has its own heading as a separate section", () => {
    const result = postProcessSections([
      measured("a", "stories", 0, 1200, { heading: "News" }),
      headless("b", 1200, 1100),
      measured("c", "stories", 2300, 1200, { heading: "Blog" }),
      headless("d", 3500, 900),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["a", "c"]);
    expect(result.sections[0]?.position).toEqual({ startY: 0, endY: 2300, height: 2300 });
    expect(result.sections[1]?.position).toEqual({ startY: 2300, endY: 4400, height: 2100 });
  });

  it("never attaches the first section of a run to a section before it", () => {
    const result = postProcessSections([
      measured("hero", "hero", 0, 800, { heading: "Welcome" }),
      headless("a", 800, 600),
      measured("b", "stories", 1400, 600, { heading: "Blog" }),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["hero", "a", "b"]);
  });

  it("does not attach for types that never merge (hero, footer)", () => {
    const result = postProcessSections([
      measured("hero", "hero", 0, 800, { heading: "Welcome" }),
      measured("hero2", "hero", 800, 800),
      measured("f1", "footer", 1600, 300, { heading: "Footer" }),
      measured("f2", "footer", 1900, 300),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["hero", "hero2", "f1", "f2"]);
  });

  it("keeps the measured union when every member is measured", () => {
    const result = postProcessSections([
      measured("a", "stories", 0, 1200, { heading: "Cross talk" }),
      headless("b", 1200, 1100),
    ]);
    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]?.layoutGeometry?.bbox).toEqual({
      x: 0,
      y: 0,
      width: 1440,
      height: 2300,
    });
  });

  it("leaves two unmeasured heading-less sections alone (below the Rule 1 threshold)", () => {
    const result = postProcessSections([
      estimated("a", "stories", 0, 600, { heading: "News" }),
      estimated("b", "stories", 600, 600),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["a", "b"]);
  });
});

describe("Rule 3 on measured pages", () => {
  const heading = "Our services";

  it("merges measured same-heading sections whose bands overlap (a duplicated box)", () => {
    const result = postProcessSections([
      measured("container", "feature", 0, 600, { heading }),
      measured("slide", "feature", 40, 520, { heading }),
    ]);
    expect(result.sections).toHaveLength(1);
    expect(result.stats.sameHeadingMergedCount).toBe(1);
  });

  it("does not merge measured same-heading sections whose bands are apart", () => {
    const result = postProcessSections([
      measured("a", "feature", 0, 600, { heading }),
      measured("b", "feature", 600, 600, { heading }),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["a", "b"]);
    expect(result.stats.sameHeadingMergedCount).toBe(0);
  });

  it("does not merge a mixed same-heading pair whose bands are apart", () => {
    const result = postProcessSections([
      estimated("a", "feature", 0, 600, { heading }),
      measured("b", "feature", 600, 600, { heading }),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["a", "b"]);
    expect(result.stats.sameHeadingMergedCount).toBe(0);
  });

  it("still merges unmeasured same-heading sections regardless of position", () => {
    const result = postProcessSections([
      estimated("a", "feature", 0, 600, { heading }),
      estimated("b", "feature", 600, 600, { heading }),
    ]);
    expect(result.sections).toHaveLength(1);
    expect(result.stats.sameHeadingMergedCount).toBe(1);
  });

  // 重なりの判定（`>`、小さい方の高さの 50% 超）と、群の「最後の」要素との比較
  // The overlap test is strict (`>` 50% of the smaller height) and compares with the group's last member
  it("does not merge when the overlap is exactly half of the smaller band", () => {
    const result = postProcessSections([
      measured("a", "feature", 0, 600, { heading }),
      measured("b", "feature", 300, 600, { heading }),
    ]);
    expect(result.sections.map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("does not merge measured sections that have no position or a zero height", () => {
    const noPosition = measured("a", "feature", 0, 600, { heading });
    delete noPosition.position;
    const zeroHeight = measured("c", "feature", 0, 0, { heading });
    expect(
      postProcessSections([noPosition, measured("b", "feature", 0, 600, { heading })]).sections
    ).toHaveLength(2);
    expect(
      postProcessSections([measured("b", "feature", 0, 600, { heading }), zeroHeight]).sections
    ).toHaveLength(2);
  });

  it("chains through the group's last member (A-B and B-C overlap, A-C do not: all three merge)", () => {
    const result = postProcessSections([
      measured("a", "feature", 0, 600, { heading }),
      measured("b", "feature", 200, 600, { heading }),
      measured("c", "feature", 400, 600, { heading }),
    ]);
    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]?.position).toEqual({ startY: 0, endY: 1000, height: 1000 });
    expect(result.stats.sameHeadingMergedCount).toBe(1);
  });

  it("keeps Rule 4 fragments excluded from Rule 3", () => {
    const html =
      "<div>" +
      ["One", "Two", "Three"]
        .map((h) => `<section><h2>${h}</h2><p>${LONG_TEXT}</p></section>`)
        .join("") +
      "</div>";
    const { sections, stats } = postProcessSections([
      measured("big", "feature", 0, 24_000, { htmlSnippet: html, heading }),
    ]);
    expect(sections.length).toBeGreaterThanOrEqual(2);
    expect(stats.sameHeadingMergedCount).toBe(0);
  });
});

// Rule 3 の重なり判定は検出器の bandsOverlap と同じ割合を使う
// Rule 3's overlap test uses the same share as the detector's bandsOverlap
describe("band overlap ratio", () => {
  it("matches the detector's BAND_OVERLAP_RATIO", () => {
    expect(MEASURED_BAND_OVERLAP_RATIO).toBe(BAND_OVERLAP_RATIO);
  });
});

describe("continuation folds in the stats (tracked-issues §51 L-5)", () => {
  it("reports type, position and count of a heading-less continuation folded on a measured group", () => {
    const result = postProcessSections([
      measured("a", "feature", 0, 600, { heading: "Plan" }),
      measured("b", "feature", 600, 400),
      measured("c", "feature", 1000, 300),
    ]);
    expect(result.sections).toHaveLength(1);
    expect(result.stats.continuationFolds).toEqual([
      { type: "feature", startY: 0, endY: 1300, count: 3 },
    ]);
  });

  it("reports nothing when every measured section keeps its own heading", () => {
    const result = postProcessSections([
      measured("a", "feature", 0, 600, { heading: "Plan" }),
      measured("b", "feature", 600, 600, { heading: "Work" }),
    ]);
    expect(result.stats.continuationFolds).toEqual([]);
  });

  it("does not report the Rule 1 merge of an unmeasured group as a continuation fold", () => {
    const result = postProcessSections([
      estimated("a", "feature", 0, 600, { heading: "Plan" }),
      estimated("b", "feature", 600, 600, { heading: "Work" }),
      estimated("c", "feature", 1200, 600, { heading: "Keep" }),
    ]);
    expect(result.stats.mergedGroups).toBe(1);
    expect(result.stats.continuationFolds).toEqual([]);
  });

  it("carries an empty list when post-processing is skipped", () => {
    const result = postProcessSections([]);
    expect(result.stats.continuationFolds).toEqual([]);
  });
});
