// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ラベルの形式・骨格ハッシュ・合成 fixture のユニットテスト
 * Unit tests for the label format, the skeleton hash and the synthetic fixtures
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SectionTypeSchema } from "@reftrixmcp/webdesign-core";
import {
  HTML_HASH_VERSION,
  defaultLabelsDir,
  htmlSkeleton,
  htmlSkeletonSha256,
  isStale,
  labelBandProblems,
  loadLabels,
  sectionLabelFileSchema,
  type SectionLabelFile,
} from "./labels";

const validLabel = (): SectionLabelFile => ({
  url: "https://example.com/",
  fetchedAt: "2026-11-10T00:00:00.000Z",
  viewport: { width: 1920, height: 1080 },
  documentHeight: 2000,
  htmlHash: { version: HTML_HASH_VERSION, sha256: "a".repeat(64) },
  split: "development",
  sections: [
    { type: "navigation", yStart: 0, yEnd: 80 },
    { type: "hero", yStart: 80, yEnd: 900, selectorHint: "section.hero" },
    { type: "footer", yStart: 1700, yEnd: 2000 },
  ],
});

describe("sectionLabelFileSchema", () => {
  it("should accept a valid label", () => {
    expect(sectionLabelFileSchema.safeParse(validLabel()).success).toBe(true);
  });

  it("should reject a type outside the detector vocabulary", () => {
    const label = validLabel() as unknown as { sections: { type: string }[] };
    label.sections[0]!.type = "header";
    expect(sectionLabelFileSchema.safeParse(label).success).toBe(false);
  });

  it("should reject a band whose end is not after its start", () => {
    const label = validLabel();
    label.sections[1] = { type: "hero", yStart: 900, yEnd: 900 };
    expect(sectionLabelFileSchema.safeParse(label).success).toBe(false);
  });

  it("should reject sections that are not sorted by yStart", () => {
    const label = validLabel();
    label.sections.reverse();
    expect(sectionLabelFileSchema.safeParse(label).success).toBe(false);
  });

  it("should reject a malformed hash", () => {
    const label = validLabel();
    label.htmlHash.sha256 = "xyz";
    expect(sectionLabelFileSchema.safeParse(label).success).toBe(false);
  });
  it("should default the split to development and accept holdout", () => {
    // Arrange
    const holdout = { ...validLabel(), split: "holdout" };
    const withoutSplit: Partial<SectionLabelFile> = validLabel();
    delete withoutSplit.split;
    // Act
    const defaulted = sectionLabelFileSchema.parse(withoutSplit);
    const parsed = sectionLabelFileSchema.parse(holdout);
    // Assert
    expect(defaulted.split).toBe("development");
    expect(parsed.split).toBe("holdout");
  });

  it("should reject an unknown split", () => {
    const label = { ...validLabel(), split: "test" };
    expect(sectionLabelFileSchema.safeParse(label).success).toBe(false);
  });
});

describe("htmlSkeleton", () => {
  it("should ignore text, scripts, pids and state-like classes", () => {
    // Arrange: same structure, different text / script / pid / slider state
    const a =
      '<body><div class="hero is-active" data-reftrix-pid="3"><h1>Hello</h1><script>var t=1</script></div>' +
      '<div class="slide swiper-slide-active slide2">x</div></body>';
    const b =
      '<body><div class="hero" data-reftrix-pid="9"><h1>Goodbye</h1><script>var t=2</script></div>' +
      '<div class="slide">y</div></body>';
    // Act / Assert
    expect(htmlSkeleton(a)).toBe(htmlSkeleton(b));
    expect(htmlSkeletonSha256(a)).toBe(htmlSkeletonSha256(b));
  });

  it("should change when the element structure changes", () => {
    const a = '<body><section class="hero"><h1>x</h1></section></body>';
    const b = '<body><section class="hero"><h2>x</h2></section></body>';
    expect(htmlSkeletonSha256(a)).not.toBe(htmlSkeletonSha256(b));
  });

  it("should include depth so moved elements change the hash", () => {
    const a = "<body><div><p>x</p></div><p>y</p></body>";
    const b = "<body><div><p>x</p><p>y</p></div></body>";
    expect(htmlSkeleton(a)).not.toBe(htmlSkeleton(b));
  });
});

describe("isStale", () => {
  it("should be false only when version and hash both match", () => {
    const label = validLabel();
    expect(isStale(label, "a".repeat(64))).toBe(false);
    expect(isStale(label, "b".repeat(64))).toBe(true);
    label.htmlHash.version = HTML_HASH_VERSION + 1;
    expect(isStale(label, "a".repeat(64))).toBe(true);
  });
});

describe("label files", () => {
  it("should validate every label file in the labels directory (none is fine)", () => {
    const repoRoot = path.resolve(__dirname, "..", "..", "..", "..", "..");
    const labels = loadLabels(defaultLabelsDir(repoRoot));
    for (const { label } of labels) {
      expect(label.viewport).toEqual({ width: 1920, height: 1080 });
      expect(label.sections.every((s) => s.yEnd <= label.documentHeight)).toBe(true);
    }
  });

  it("should have non-overlapping bands inside the document in every label file", () => {
    const repoRoot = path.resolve(__dirname, "..", "..", "..", "..", "..");
    const problems = loadLabels(defaultLabelsDir(repoRoot)).flatMap(({ file, label }) =>
      labelBandProblems(label).map((p) => `${path.basename(file)}: ${p}`)
    );
    expect(problems).toEqual([]);
  });
});

describe("labelBandProblems", () => {
  it("should accept bands that touch (yEnd equals the next yStart) and end at the page end", () => {
    const label = validLabel();
    label.sections = [
      { type: "navigation", yStart: 0, yEnd: 80 },
      { type: "hero", yStart: 80, yEnd: 2000 },
    ];
    expect(labelBandProblems(label)).toEqual([]);
  });

  it("should report a band that ends after the next one starts", () => {
    const label = validLabel();
    label.sections = [
      { type: "navigation", yStart: 0, yEnd: 81 },
      { type: "hero", yStart: 80, yEnd: 900 },
    ];
    expect(labelBandProblems(label)).toEqual(["[0] navigation ends at 81 after [1] starts at 80"]);
  });

  it("should report a band that ends past the document height", () => {
    const label = validLabel();
    label.sections = [{ type: "footer", yStart: 1700, yEnd: 2001 }];
    expect(labelBandProblems(label)).toEqual(["[0] footer ends at 2001 past documentHeight 2000"]);
  });
});

describe("synthetic fixtures", () => {
  const dir = path.resolve(__dirname, "..", "..", "fixtures", "section-eval");
  const files = readdirSync(dir).filter((n) => n.endsWith(".html"));

  it("should have the twenty-four failure-type fixtures", () => {
    expect(files.sort()).toEqual([
      "banner-not-hero.html",
      "carousel-run.html",
      "consecutive-features.html",
      "fixed-header-wrapped-footer.html",
      "footer-sitemap-copyright.html",
      "footer-wrapper-copyright.html",
      "header-over-hero.html",
      "heading-title-not-label.html",
      "image-grid-labelled-or-bare.html",
      "inner-band-background.html",
      "inner-band-card-grid.html",
      "inner-band-h2-h3-list.html",
      "inner-band-heading-rows.html",
      "multiple-nav-blocks.html",
      "nested-wrapper-header.html",
      "short-carousel-hero.html",
      "short-main-wrapper.html",
      "side-by-side-rows.html",
      "slider-hero.html",
      "tall-section.html",
      "titled-card-list.html",
      "titled-h2-sections.html",
      "titled-uneven-sections.html",
      "wrapped-flat-heading-rows.html",
    ]);
  });

  it.each(files)("%s should label at least 3 elements with detector types", (name) => {
    const html = readFileSync(path.join(dir, name), "utf8");
    const types = [...html.matchAll(/data-eval-label="([^"]+)"/g)].map((m) => m[1]);
    expect(types.length).toBeGreaterThanOrEqual(3);
    for (const type of types) {
      expect(SectionTypeSchema.safeParse(type).success, type).toBe(true);
    }
    expect(types).toContain("footer");
  });
});
