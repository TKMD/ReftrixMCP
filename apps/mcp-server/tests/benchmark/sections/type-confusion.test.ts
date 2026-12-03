// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 型の取り違えの内訳のユニットテスト（ADR-0056 Amendment 10）
 * Unit tests for the type-confusion breakdown (ADR-0056 Amendment 10)
 */
import { describe, expect, it } from "vitest";
import { scorePage, type EvalSection } from "./scorer";
import type { PageResult } from "./summary";
import { formatTypeConfusion, typeConfusionBySplit } from "./type-confusion";

const s = (type: string, yStart: number, yEnd: number): EvalSection => ({ type, yStart, yEnd });

const row = (
  name: string,
  predicted: EvalSection[],
  labels: EvalSection[],
  extra: Partial<PageResult> = {}
): PageResult => ({
  name,
  kind: "site",
  stale: false,
  measured: predicted.length,
  predicted,
  labels,
  score: scorePage(predicted, labels, 1080),
  ...extra,
});

const labels = [s("hero", 0, 1000), s("feature", 1000, 2000), s("footer", 2000, 2500)];

describe("typeConfusionBySplit", () => {
  it("should count matched pairs into a label × predicted table and list each mismatch with its band", () => {
    // Arrange: feature predicted as about; an unmatched extra prediction is ignored
    const predicted = [
      s("hero", 0, 1000),
      s("about", 1000, 2000),
      s("footer", 2000, 2500),
      s("cta", 2600, 2700),
    ];
    // Act
    const [dev] = typeConfusionBySplit([row("a", predicted, labels)], { includeHoldout: false });
    // Assert
    expect(dev).toEqual({
      split: "development",
      matched: 3,
      correct: 2,
      matrix: { hero: { hero: 1 }, feature: { about: 1 }, footer: { footer: 1 } },
      mismatches: [
        {
          page: "a",
          stale: false,
          labelType: "feature",
          predictedType: "about",
          yStart: 1000,
          yEnd: 2000,
        },
      ],
    });
  });

  it("should leave holdout pages out unless includeHoldout is set", () => {
    const pages = [
      row("dev", labels, labels),
      row("held", [s("about", 0, 1000)], [s("hero", 0, 1000)], { split: "holdout" }),
    ];
    // Act
    const normal = typeConfusionBySplit(pages, { includeHoldout: false });
    const judgement = typeConfusionBySplit(pages, { includeHoldout: true });
    // Assert: a normal run shows no holdout pair at all
    expect(normal.map((c) => c.split)).toEqual(["development"]);
    expect(JSON.stringify(normal)).not.toContain("held");
    expect(judgement.map((c) => c.split)).toEqual(["development", "holdout"]);
    expect(judgement[1]?.mismatches.map((m) => m.page)).toEqual(["held"]);
  });

  it("should skip error rows, keep stale pages marked, and omit a split with no matched pair", () => {
    const pages = [
      row("stale", [s("about", 0, 1000)], [s("hero", 0, 1000)], { stale: true }),
      row("broken", [s("about", 0, 1000)], [s("hero", 0, 1000)], { error: "boom" }),
      row("nomatch", [s("hero", 0, 100)], [s("hero", 500, 2000)], { split: "holdout" }),
    ];
    // Act
    const out = typeConfusionBySplit(pages, { includeHoldout: true });
    // Assert
    expect(out).toHaveLength(1);
    expect(out[0]?.mismatches).toEqual([
      {
        page: "stale",
        stale: true,
        labelType: "hero",
        predictedType: "about",
        yStart: 0,
        yEnd: 1000,
      },
    ]);
  });
});

describe("formatTypeConfusion", () => {
  it("should print the table with the diagonal in bold, dots for zero, and one line per mismatch", () => {
    const predicted = [s("hero", 0, 1000), s("about", 1000, 2000), s("footer", 2000, 2500)];
    const [dev] = typeConfusionBySplit([row("a", predicted, labels, { stale: true })], {
      includeHoldout: false,
    });
    // Act
    const lines = formatTypeConfusion(dev!);
    // Assert
    expect(lines).toContain("| label \\ predicted | about | footer | hero |");
    expect(lines).toContain("| feature | 1 | . | . |");
    expect(lines).toContain("| hero | . | . | **1** |");
    expect(lines).toContain("  a (stale): label feature, predicted about, y 1000-2000");
    expect(lines.some((l) => l.includes("correct 2 / 3"))).toBe(true);
  });
});
