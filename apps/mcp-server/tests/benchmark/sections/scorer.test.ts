// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * セクション検出の採点器のユニットテスト / Unit tests for the section-detection scorer
 */
import { describe, expect, it } from "vitest";
import {
  aggregateScores,
  matchSections,
  scorePage,
  structuralViolations,
  verticalIoU,
  type EvalSection,
} from "./scorer";

const s = (type: string, yStart: number, yEnd: number): EvalSection => ({ type, yStart, yEnd });

describe("verticalIoU", () => {
  it("should return 1 for identical bands", () => {
    expect(verticalIoU(s("hero", 0, 100), s("hero", 0, 100))).toBe(1);
  });

  it("should return 0 for disjoint or touching bands", () => {
    expect(verticalIoU(s("a", 0, 100), s("b", 100, 200))).toBe(0);
    expect(verticalIoU(s("a", 0, 100), s("b", 300, 400))).toBe(0);
  });

  it("should compute intersection over union for partial overlap", () => {
    // inter 50, union 150
    expect(verticalIoU(s("a", 0, 100), s("b", 50, 150))).toBeCloseTo(1 / 3, 10);
  });

  it("should return 0 when both bands are empty", () => {
    expect(verticalIoU(s("a", 10, 10), s("b", 10, 10))).toBe(0);
  });
});

describe("matchSections", () => {
  it("should match one-to-one, preferring the highest IoU", () => {
    // Arrange: two predictions overlap the same label; the closer one wins
    const predicted = [s("feature", 0, 140), s("feature", 0, 100)];
    const labels = [s("feature", 0, 100)];
    // Act
    const pairs = matchSections(predicted, labels);
    // Assert
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ predictedIndex: 1, labelIndex: 0, iou: 1 });
  });

  it("should not match one prediction to two labels", () => {
    // Arrange: one prediction has IoU >= 0.5 with both labels
    const predicted = [s("feature", 0, 100)];
    const labels = [s("feature", 0, 100), s("feature", 0, 60)];
    // Act
    const pairs = matchSections(predicted, labels);
    // Assert
    expect(pairs).toEqual([
      { predictedIndex: 0, labelIndex: 0, iou: 1, predictedType: "feature", labelType: "feature" },
    ]);
  });

  it("should not match below the IoU threshold", () => {
    const pairs = matchSections([s("a", 0, 100)], [s("a", 60, 200)]);
    expect(pairs).toHaveLength(0);
  });

  it("should accept a match exactly at IoU 0.5", () => {
    const pairs = matchSections([s("a", 0, 100)], [s("a", 0, 50)]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.iou).toBe(0.5);
  });

  it("should break IoU ties by predicted order", () => {
    // Two identical predictions; the earlier one is taken
    const pairs = matchSections([s("feature", 0, 100), s("hero", 0, 100)], [s("hero", 0, 100)]);
    expect(pairs).toEqual([
      { predictedIndex: 0, labelIndex: 0, iou: 1, predictedType: "feature", labelType: "hero" },
    ]);
  });

  it("should break IoU ties by label order", () => {
    // One prediction spanning two labels evenly (IoU 0.5 with each); the earlier label is taken
    const pairs = matchSections([s("feature", 0, 100)], [s("hero", 0, 50), s("about", 50, 100)]);
    expect(pairs).toEqual([
      { predictedIndex: 0, labelIndex: 0, iou: 0.5, predictedType: "feature", labelType: "hero" },
    ]);
  });

  it("should find the maximum number of pairs where greedy IoU-descending matching stops short", () => {
    // Arrange: the known case. p0 spans both labels evenly (IoU 0.5 with each) and p1 is the
    // top half of l0 (IoU 0.5). All three candidates tie at 0.5, so greedy takes p0-l0 first and
    // then neither p0-l1 nor p1-l0 is free: 1 pair. The maximum is 2 (p1-l0, p0-l1).
    const predicted = [s("feature", 0, 100), s("hero", 0, 25)];
    const labels = [s("hero", 0, 50), s("about", 50, 100)];
    // Act
    const pairs = matchSections(predicted, labels);
    // Assert
    expect(pairs).toEqual([
      { predictedIndex: 1, labelIndex: 0, iou: 0.5, predictedType: "hero", labelType: "hero" },
      { predictedIndex: 0, labelIndex: 1, iou: 0.5, predictedType: "feature", labelType: "about" },
    ]);
  });

  it("should keep the greedy pairs when they are already maximal", () => {
    // Each label keeps its best prediction; no swap is made
    const predicted = [s("feature", 0, 90), s("hero", 0, 100), s("about", 100, 190)];
    const labels = [s("hero", 0, 100), s("about", 100, 200)];
    expect(matchSections(predicted, labels).map((p) => [p.predictedIndex, p.labelIndex])).toEqual([
      [1, 0],
      [2, 1],
    ]);
  });

  it("should not let a whole-page wrapper consume the matches of its children", () => {
    // A wrapper spanning both labels has IoU 0.5 with each, the exact children have IoU 1
    const predicted = [s("footer", 0, 200), s("hero", 0, 100), s("feature", 100, 200)];
    const labels = [s("hero", 0, 100), s("feature", 100, 200)];
    const pairs = matchSections(predicted, labels);
    expect(pairs.map((p) => p.predictedIndex)).toEqual([1, 2]);
  });
});

describe("structuralViolations", () => {
  it("should report nothing for a well-formed page", () => {
    const page = [
      s("navigation", 0, 80),
      s("hero", 80, 900),
      s("feature", 900, 1600),
      s("footer", 1600, 1900),
    ];
    expect(structuralViolations(page, 1080)).toEqual([]);
  });

  it("should report too many heroes, footers and navigations", () => {
    const page = [
      s("navigation", 0, 50),
      s("navigation", 50, 80),
      s("navigation", 80, 100),
      s("hero", 100, 500),
      s("hero", 500, 900),
      s("footer", 900, 1000),
      s("footer", 1000, 1100),
    ];
    expect(structuralViolations(page, 1080)).toEqual([
      { kind: "hero-count", detail: "hero=2 (max 1)" },
      { kind: "footer-count", detail: "footer=2 (max 1)" },
      { kind: "navigation-count", detail: "navigation=3 (max 2)" },
    ]);
  });

  it("should allow exactly the limit of each type", () => {
    const page = [
      s("navigation", 0, 50),
      s("navigation", 50, 80),
      s("hero", 80, 900),
      s("footer", 900, 1000),
    ];
    expect(structuralViolations(page, 1080)).toEqual([]);
  });

  it("should not count a prediction nested inside the footer as after it", () => {
    // The copyright line inside the footer band starts later than the footer itself
    const page = [s("hero", 0, 800), s("footer", 1600, 1900), s("unknown", 1850, 1900)];
    expect(structuralViolations(page, 1080)).toEqual([]);
  });

  it("should count a prediction nested inside the footer even when it touches both footer edges", () => {
    const page = [s("hero", 0, 800), s("footer", 1600, 1900), s("cta", 1600, 1900)];
    expect(structuralViolations(page, 1080)).toEqual([]);
  });

  it("should report a prediction that starts inside the footer but runs past its end", () => {
    const page = [s("hero", 0, 800), s("footer", 1600, 1900), s("unknown", 1850, 1950)];
    expect(structuralViolations(page, 1080)).toEqual([
      { kind: "footer-not-last", detail: "last section is unknown" },
    ]);
  });

  it("should judge a shared yStart by yEnd, independent of array order", () => {
    // Same top as the footer, longer: it is not inside the footer and ends after it
    const a = [s("hero", 0, 800), s("footer", 1600, 1900), s("unknown", 1600, 2000)];
    const b = [s("hero", 0, 800), s("unknown", 1600, 2000), s("footer", 1600, 1900)];
    const expected = [{ kind: "footer-not-last", detail: "last section is unknown" }];
    expect(structuralViolations(a, 1080)).toEqual(expected);
    expect(structuralViolations(b, 1080)).toEqual(expected);
  });

  it("should report a hero that starts exactly at the viewport height, not one pixel above", () => {
    expect(structuralViolations([s("hero", 1080, 1500)], 1080)).toEqual([
      { kind: "hero-below-first-viewport", detail: "hero starts at y=1080 (viewport 1080)" },
    ]);
    expect(structuralViolations([s("hero", 1079, 1500)], 1080)).toEqual([]);
  });

  it("should report a footer that is not the last section", () => {
    const page = [s("hero", 0, 800), s("footer", 800, 1000), s("feature", 1000, 1400)];
    const violations = structuralViolations(page, 1080);
    expect(violations).toEqual([{ kind: "footer-not-last", detail: "last section is feature" }]);
  });

  it("should use document order by yStart, not array order, to find the last section", () => {
    const page = [s("footer", 1600, 1900), s("hero", 0, 800)];
    expect(structuralViolations(page, 1080)).toEqual([]);
  });

  it("should report a hero that starts below the first viewport", () => {
    const page = [s("navigation", 0, 80), s("hero", 1200, 1800)];
    const violations = structuralViolations(page, 1080);
    expect(violations.map((v) => v.kind)).toEqual(["hero-below-first-viewport"]);
  });
});

describe("scorePage", () => {
  it("should compute precision, recall, F1 and type accuracy", () => {
    // Arrange: 3 labels, 4 predictions; 2 match by position, 1 of them has the right type
    const labels = [s("navigation", 0, 100), s("hero", 100, 1000), s("footer", 1000, 1300)];
    const predicted = [
      s("navigation", 0, 100),
      s("feature", 100, 1000),
      s("navigation", 1000, 1050),
      s("unknown", 1050, 1100),
    ];
    // Act
    const score = scorePage(predicted, labels, 1080);
    // Assert
    expect(score.matchedCount).toBe(2);
    expect(score.precision).toBe(0.5);
    expect(score.recall).toBeCloseTo(2 / 3, 10);
    expect(score.f1).toBeCloseTo((2 * 0.5 * (2 / 3)) / (0.5 + 2 / 3), 10);
    expect(score.typeCorrect).toBe(1);
    expect(score.typeAccuracy).toBe(0.5);
  });

  it("should give zeros and a null type accuracy when nothing is predicted", () => {
    const score = scorePage([], [s("hero", 0, 100)], 1080);
    expect(score).toMatchObject({ precision: 0, recall: 0, f1: 0, typeAccuracy: null });
  });
});

describe("aggregateScores", () => {
  it("should pool counts for micro and average pages for macro", () => {
    const a = scorePage([s("hero", 0, 100)], [s("hero", 0, 100)], 1080); // P=R=1, type 1
    const b = scorePage([s("feature", 0, 100), s("feature", 100, 200)], [s("hero", 0, 100)], 1080); // P=0.5, R=1, type 0
    const agg = aggregateScores([a, b]);
    expect(agg).toMatchObject({ pages: 2, predictedCount: 3, labelCount: 2, matchedCount: 2 });
    expect(agg.micro.precision).toBeCloseTo(2 / 3, 10);
    expect(agg.micro.recall).toBe(1);
    expect(agg.micro.typeAccuracy).toBe(0.5);
    expect(agg.macro.precision).toBe(0.75);
    expect(agg.macro.typeAccuracy).toBe(0.5);
    expect(agg.violations).toBe(0);
  });

  it("should return null type accuracy when no page has a match", () => {
    const agg = aggregateScores([scorePage([], [s("hero", 0, 1)], 1080)]);
    expect(agg.micro.typeAccuracy).toBeNull();
    expect(agg.macro.typeAccuracy).toBeNull();
  });
});
